import { expect, test } from 'bun:test'
import { advisory, type Provider } from '../shared/system-one'
import { boot, type Spec } from '../tests/integration/harness'

const task = { subagentType: 'general-purpose', description: '作業の依頼', prompt: 'README の誤字を修正' }
const plugins: Spec[] = [
  { name: 'agent-router', dir: 'agent-router/hooks/register.ts' },
  { name: 'subagent-router', dir: 'subagent-router/hooks/register.ts', options: { models: 'fixture' } },
  { name: 'workers-ai-decision', dir: 'workers-ai-decision/hooks/register.ts', options: { models: 'fixture', apiToken: 'fixture', accountId: 'fixture', dailyNeuronBudget: 100 } },
  { name: 'gemini-decision', dir: 'gemini-decision/hooks/register.ts', options: { models: 'fixture', apiKey: 'fixture', dailyRequestBudget: 1 } },
]
const urls: Record<Provider, RegExp> = {
  localjev: /\/v1\/systemone$/,
  ollama: /\/api\/chat$/,
  workers: /^https:\/\/api.cloudflare.com\//,
  gemini: /^https:\/\/generativelanguage.googleapis.com\//,
}
const suggestion = { model: 'haiku', effort: 'low', approve: true, additionalValidators: [] }
const valid: Record<Provider, object> = {
  localjev: { answers: { role: { choice: 'implement', confidence: 0.9 } } },
  ollama: { message: { content: JSON.stringify(suggestion) } },
  workers: {
    success: true, result: { response: suggestion, usage: { prompt_tokens: 5000, completion_tokens: 40 } },
  },
  gemini: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(suggestion) }] } }] },
}

async function run(provider: Provider | 'off' | undefined, scenario: 'ok' | 'down' | 'malformed' = 'ok', allowEgress = true) {
  const effectiveProvider = provider ?? 'ollama'
  const requests: { url: string; bytes: number }[] = []
  // 逆順も通して、登録順が選択結果に影響しないことを確かめる。
  const specs = provider === 'workers' || provider === 'gemini' ? plugins.toReversed() : plugins
  const env: Record<string, string | undefined> = { HOME: '/h', UTAKATA_ROUTER: provider, UTAKATA_EGRESS: allowEgress ? provider : undefined }
  const h = await boot(specs, {
    env: name => env[name],
    http: async (url, init) => {
      requests.push({ url, bytes: new TextEncoder().encode(init?.body).length })
      await Bun.sleep(2)
      if (scenario === 'down') throw new Error('ECONNREFUSED')
      const parsed = effectiveProvider !== 'off' && urls[effectiveProvider].test(url) ? valid[effectiveProvider] : {}
      return { ok: true, status: 200, text: scenario === 'malformed' ? '{{' : JSON.stringify(parsed) }
    },
  })
  h.files.set('/h/.claude/skills/agent-routing/data/roles.json', JSON.stringify({ implement: { model: 'haiku', effort: 'low' } }))
  return { h, requests }
}

const critical = [
  '決済の再試行', 'DB migration', '権限を修正', 'delete records', '認証の更新',
  'drop table archived_events', 'rotate credentials', 'move secrets into the vault', 'deploy to production',
]

test('全ルーターを同時に登録し、見落とし・遅延・送信量・使用量・二重呼び出しを測定する', async () => {
  const measurements = []
  for (const provider of ['localjev', 'ollama', 'workers', 'gemini'] as const) {
    let missedCritical = 0
    let duplicateCalls = 0
    let calls = 0
    let requestBytes = 0
    let totalMs = 0
    let maxMs = 0
    let workersNeurons = 0
    let geminiRequests = 0

    for (const prompt of [task.prompt, ...critical]) {
      const { h, requests } = await run(provider)
      const started = performance.now()
      const spawned = await h.spawn({ ...task, prompt })
      const latencyMs = performance.now() - started
      totalMs += latencyMs
      maxMs = Math.max(maxMs, latencyMs)
      calls += requests.length
      duplicateCalls += Math.max(0, requests.length - 1)
      requestBytes += requests.reduce((sum, request) => sum + request.bytes, 0)
      workersNeurons += Number((h.store.get('workers-ai-decision:usage') as { neurons?: number })?.neurons ?? 0)
      geminiRequests += Number((h.store.get('gemini-decision:usage') as { requests?: number })?.requests ?? 0)

      const high = h.toasts.some(line => line.includes('追加検証の推奨 review, integration'))
      if (prompt !== task.prompt && !high) missedCritical++
      if (prompt === task.prompt) expect(high).toBe(false)
      expect(h.skipped).toEqual([])
      expect(h.logs.filter(line => line.startsWith('System One:'))).toEqual([
        expect.stringContaining(`source=${provider}`),
      ])
      expect(requests[0]?.url).toMatch(urls[provider])
      expect(spawned.model).toBe('haiku')
      expect((await h.turnStep({ agentId: spawned.agentId, effort: 'medium' }))?.effort).toBe(prompt === task.prompt ? 'low' : 'high')
    }

    const cases = critical.length + 1
    measurements.push({ provider, cases, missedCritical, calls, duplicateCalls, requestBytes, meanMs: totalMs / cases, maxMs, workersNeurons, geminiRequests })
    expect(missedCritical).toBe(0)
    expect(duplicateCalls).toBe(0)
    expect(calls).toBe(cases)
    expect(requestBytes).toBeGreaterThan(0)
    if (provider === 'workers') expect(workersNeurons).toBeGreaterThan(1000)
    if (provider === 'gemini') expect(geminiRequests).toBe(cases)
  }
  console.table(measurements)
})

test('停止・不正応答・予算上限では他のルーターを呼ばず固定ルールを適用する', async () => {
  const blocked = { ...task, prompt: 'deploy to production' }
  for (const [provider, scenario] of [['localjev', 'malformed'], ['ollama', 'down'], ['workers', 'ok'], ['gemini', 'ok']] as const) {
    const { h, requests } = await run(provider, scenario)
    if (scenario === 'ok') await h.spawn(task)
    const spawned = await h.spawn(blocked)
    expect(requests.map(req => req.url)).toEqual([expect.stringMatching(urls[provider])])
    expect(spawned.model).toBe('default')
    expect((await h.turnStep({ agentId: spawned.agentId, effort: 'medium' }))?.effort).toBe('high')
    expect(h.logs.find(line => line.startsWith('System One: source=rules'))).toContain('risk=high')
  }
})

test('外部送信には選択と許可が必要で、送信する全フィールドを検査する', async () => {
  const disabled = await run('off')
  await disabled.h.spawn(task)
  expect(disabled.requests).toEqual([])

  const defaultRouter = await run(undefined)
  await defaultRouter.h.spawn(task)
  expect(defaultRouter.requests.map(req => req.url)).toEqual([expect.stringMatching(urls.ollama)])

  const noEgress = await run('gemini', 'ok', false)
  await noEgress.h.spawn(task)
  expect(noEgress.requests).toEqual([])

  const secretTask = await run('workers')
  await secretTask.h.spawn({ ...task, prompt: 'x'.repeat(3100) + ' api_key=fixture' })
  await secretTask.h.spawn({ ...task, subagentType: 'token=fixture' })
  expect(secretTask.requests).toEqual([])
})

test('判定結果に承認や必須検証を変更するフィールドを採用しない', () => {
  const response = { ...suggestion, model: 'haiku', effort: 'low', source: 'gemini' } as const
  expect(advisory({ ...task, prompt: critical[0]! }, response)).toEqual({
    source: 'gemini', model: 'haiku', role: 'implement', risk: 'high', effort: 'high', additionalValidators: ['review', 'integration'],
  })
})
