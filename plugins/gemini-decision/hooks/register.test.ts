import { test, expect, mock } from 'claude-code/testing'

const OPTS = { options: { apiKey: 'key1', models: 'm1,m2', dailyRequestBudget: 3, requestsPerMinute: 2, skipCalls: 3 } }
const ok = (decision = { model: 'haiku', effort: 'low' }) => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(decision) }] }, finishReason: 'STOP' }] })
const quota = (quotaId: string) => JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ violations: [{ quotaId }] }] } })

type Req = { url: string; key?: string; body: { contents: { parts: { text: string }[] }[]; generationConfig: { responseMimeType: string } } }

type Extra = { storeGate?: Promise<void>; fetchFails?: boolean }

const setup = (on: any, reply: (req: Req) => { status: number; text: string }, extra: Extra = {}) => {
  mock.env(on, { UTAKATA_ROUTER: 'gemini', UTAKATA_EGRESS: 'gemini' })
  mock.clock(on)
  if (extra.storeGate === undefined) mock.store(on, {})
  else {
    // 使用量の書き込みを、gate が開くまで遅らせる
    const kv = new Map<string, unknown>()
    on('store.get', (_$: unknown, e: { key: string }) => ({ value: kv.get(e.key) }))
    on('store.set', async (_$: unknown, e: { key: string; value: unknown }) => {
      await extra.storeGate
      kv.set(e.key, e.value)
      return { value: { isSet: true, version: 1 } }
    })
  }
  on('command.register', () => ({ value: undefined }))
  on('session.start', (_$: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  const reqs: Req[] = []
  const models: string[] = []
  on('http.fetch', (_$: unknown, e: { url: string; init?: { body?: string; headers?: Record<string, string> } }) => {
    const req = { url: e.url, key: e.init?.headers?.['x-goog-api-key'], body: JSON.parse(e.init!.body!) } as Req
    if (extra.fetchFails) return { deny: 'timeout' }
    reqs.push(req)
    const r = reply(req)
    return { value: { ok: r.status < 300, status: r.status, headers: {}, text: r.text } }
  })
  on('agent.spawn', (_$: unknown, e: { model?: string }) => {
    models.push(e.model ?? '(none)')
    return { agentId: `a${models.length}`, model: e.model ?? 'sonnet' }
  })
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  return { reqs, models }
}

const spawn = ($: any, input: object = {}) => $.agent.spawn({ subagentType: 'Explore', prompt: 'README の場所を探す', description: '探索', ...input })

test('設定がそろうまで通信せず、元の指定のまま起動する', async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 200, text: ok() }))
  await spawn($)
  expect(reqs).toHaveLength(0)
  expect(models).toEqual(['(none)'])
})

test('決定モデルの判断で model を振り分け、API キーをヘッダーで送る', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 200, text: ok() }))
  await spawn($)
  expect(reqs).toHaveLength(1)
  expect(reqs[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/m1:generateContent')
  expect(reqs[0]!.url).not.toContain('key1')
  expect(reqs[0]!.key).toBe('key1')
  expect(reqs[0]!.body.generationConfig.responseMimeType).toBe('application/json')
  expect(reqs[0]!.body.contents[0]!.parts[0]!.text).toContain('README の場所を探す')
  expect(models).toEqual(['haiku'])
})

test('model を明示した起動と fork は対象外', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 200, text: ok() }))
  await spawn($, { model: 'opus' })
  await spawn($, { subagentType: 'fork', parentAgentId: 'x' })
  expect(reqs).toHaveLength(0)
  expect(models[0]).toBe('opus')
})

test('1 分あたりの上限に達したら通信せず、元の指定のまま起動する', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 200, text: ok() }))
  await spawn($)
  await spawn($)
  await spawn($)
  expect(reqs).toHaveLength(2)
  expect(models).toEqual(['haiku', 'haiku', '(none)'])
})

test('1 日の上限に達したら、1 分が過ぎても通信しない', { options: { ...OPTS.options, requestsPerMinute: 60, dailyRequestBudget: 2 } }, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 200, text: ok() }))
  await spawn($)
  await spawn($)
  await spawn($)
  expect(reqs).toHaveLength(2)
  expect(models).toEqual(['haiku', 'haiku', '(none)'])
})

test('1 日の上限の超過 (429) を受けたら、その日はもう呼ばない', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 429, text: quota('GenerateRequestsPerDayPerProjectPerModel-FreeTier') }))
  await spawn($)
  await spawn($)
  expect(reqs).toHaveLength(1)
  expect(models).toEqual(['(none)', '(none)'])
})

test('1 分の上限の超過 (429) は次のモデルへ回し、しばらく飛ばす', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, req => (req.url.includes('/m1:') ? { status: 429, text: quota('GenerateRequestsPerMinutePerProjectPerModel-FreeTier') } : { status: 200, text: ok() }))
  await spawn($)
  expect(reqs.map(r => r.url.split('/').pop()?.split(':')[0])).toEqual(['m1', 'm2'])
  expect(models).toEqual(['haiku'])
})

test('廃止されたモデル (404) は次のモデルへ回し、次の起動では飛ばす', { options: { ...OPTS.options, requestsPerMinute: 60 } }, async ($: any, on: any) => {
  const { reqs } = setup(on, req => (req.url.includes('/m1:') ? { status: 404, text: '' } : { status: 200, text: ok() }))
  await spawn($)
  await spawn($)
  expect(reqs.map(r => r.url.split('/').pop()?.split(':')[0])).toEqual(['m1', 'm2', 'm2'])
})

test('認証に失敗したら、以後このセッションでは呼ばない', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 403, text: '' }))
  await spawn($)
  await spawn($)
  expect(reqs).toHaveLength(1)
  expect(models).toEqual(['(none)', '(none)'])
})

test('不正な応答は採用せず、元の指定のまま起動する', OPTS, async ($: any, on: any) => {
  const { models } = setup(on, () => ({ status: 200, text: ok({ model: 'gpt', effort: 'x' }) }))
  await spawn($)
  expect(models).toEqual(['(none)'])
})

test('/gemini-decision で使用量を表示する', OPTS, async ($: any, on: any) => {
  setup(on, () => ({ status: 200, text: ok() }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await spawn($)
  const r = await $.command.run({ command: 'gemini-decision' })
  expect(r.text).toContain('1 / 3')
  expect(r.text).toContain('成功した判断 1 回')
})

test('同時に起動した SubAgent は 1 分の上限を二重に数えない', { options: { ...OPTS.options, requestsPerMinute: 2, dailyRequestBudget: 10 } }, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 200, text: ok() }))
  await Promise.all([spawn($), spawn($)])
  expect(reqs).toHaveLength(2)
  expect(models).toEqual(['haiku', 'haiku'])
})

test('使用量の書き込みが終わる前に始まった SubAgent も、1 日の上限を超えない', { options: { ...OPTS.options, requestsPerMinute: 60, dailyRequestBudget: 1 } }, async ($: any, on: any) => {
  let release!: () => void
  const storeGate = new Promise<void>(r => (release = r))
  const { reqs, models } = setup(on, () => ({ status: 200, text: ok() }), { storeGate })
  const first = spawn($)
  // 1 つめの応答は届いたが、使用量の書き込みは終わっていない時点で 2 つめを起動する
  await new Promise(r => setTimeout(r, 20))
  const second = spawn($)
  await new Promise(r => setTimeout(r, 20))
  release()
  await Promise.all([first, second])
  expect(reqs).toHaveLength(1)
  expect(models.filter(m => m === 'haiku')).toHaveLength(1)
})

test('応答を受け取れなかったリクエストも、1 日の上限には数える', { options: { ...OPTS.options, requestsPerMinute: 60, dailyRequestBudget: 1, models: 'm1' } }, async ($: any, on: any) => {
  const { models } = setup(on, () => ({ status: 200, text: ok() }), { fetchFails: true })
  await spawn($)
  await spawn($)
  expect(models).toEqual(['(none)', '(none)'])
  const r = await $.command.run({ command: 'gemini-decision' })
  expect(r.text).toContain('1 / 1')
})
