import { test, expect } from 'claude-code/testing'
import { buildBody, buildRequest, classify, endpoint, estimateCost, formatUsage, freshUsage, gate, neurons, parseResponse, pickCandidates, readConfig, readUsage, tick, utcDay } from './policy'

test('設定の既定値と不正値の丸め', () => {
  const d = readConfig({})
  expect(d.ready).toBe(false)
  expect(d.dailyNeuronBudget).toBe(8000)
  expect(d.models[0]).toBe('@cf/meta/llama-3.1-8b-instruct-fp8-fast')

  const c = readConfig({ accountId: ' abc123 ', apiToken: 't', models: ' a , ,b ', dailyNeuronBudget: 99999, timeoutSeconds: 1, skipCalls: 2.9 })
  expect(c).toMatchObject({ accountId: 'abc123', ready: true, models: ['a', 'b'], dailyNeuronBudget: 10000, timeoutMs: 3000, skipCalls: 2 })
  // URL に入る ID は英数字だけ
  expect(readConfig({ accountId: 'a/../b', apiToken: 't' }).ready).toBe(false)
  expect(readConfig({ accountId: 'abc' }).ready).toBe(false)
})

test('エンドポイントはアカウント ID とモデルから作る', () => {
  expect(endpoint('abc', '@cf/meta/llama-3.1-8b-instruct-fp8-fast')).toBe('https://api.cloudflare.com/client/v4/accounts/abc/ai/run/@cf/meta/llama-3.1-8b-instruct-fp8-fast')
})

test('Neurons は価格表から見積もる。価格表にないモデルは多めに数える', () => {
  expect(neurons('@cf/meta/llama-3.1-8b-instruct-fp8-fast', 1_000_000, 0)).toBe(4119)
  expect(neurons('@cf/meta/llama-3.1-8b-instruct-fp8-fast', 0, 1_000_000)).toBe(34868)
  expect(neurons('@cf/unknown/model', 1_000_000, 0)).toBe(26668)
  // 4000 文字のタスクでも、1 回あたりは 1 日の無料枠の 1% 未満
  expect(estimateCost('@cf/meta/llama-3.1-8b-instruct-fp8-fast', 4000)).toBeLessThan(100)
})

test('1 日の使用量は UTC 日で切り替わり、壊れた保存値は空に戻る', () => {
  expect(utcDay(Date.UTC(2026, 11, 11, 23, 59, 59))).toBe('2026-12-11')
  expect(utcDay(Date.UTC(2026, 11, 12, 0, 0, 0))).toBe('2026-12-12')
  const u = { day: '2026-12-11', neurons: 120.5, calls: 7, exhausted: true }
  expect(readUsage(u, '2026-12-11')).toEqual(u)
  expect(readUsage(u, '2026-12-12')).toEqual(freshUsage('2026-12-12'))
  expect(readUsage('x', '2026-12-11')).toEqual(freshUsage('2026-12-11'))
  expect(readUsage({ day: '2026-12-11', neurons: 'many', calls: 1 }, '2026-12-11')).toEqual(freshUsage('2026-12-11'))
})

test('見積りが上限を超える呼び出しと、使い切りの日は通さない', () => {
  const u = { ...freshUsage('d'), neurons: 7990 }
  expect(gate(u, 5, 8000)).toEqual({ ok: true })
  expect(gate(u, 11, 8000)).toEqual({ ok: false, reason: 'budget' })
  expect(gate({ ...freshUsage('d'), exhausted: true }, 1, 8000)).toEqual({ ok: false, reason: 'exhausted' })
})

test('リクエストは JSON スキーマと出力上限を持つ', () => {
  const body = JSON.parse(buildBody(buildRequest({ subagentType: 'Explore', description: 'd', prompt: 'p'.repeat(5000) })))
  expect(body.response_format.type).toBe('json_schema')
  expect(body.response_format.json_schema.required).toEqual(['model', 'effort'])
  expect(body.max_tokens).toBeLessThanOrEqual(64)
  expect(body.temperature).toBe(0)
  expect(body.messages[1].content).toContain('agent type: Explore')
  // prompt は 3000 文字で切る
  expect(body.messages[1].content.length).toBeLessThan(3000 + 800)
})

const ok = (response: unknown, usage?: object) => JSON.stringify({ success: true, errors: [], result: { response, usage } })

test('応答は、オブジェクトでも JSON 文字列でも決定に直せる', () => {
  expect(parseResponse(200, ok({ model: 'sonnet', effort: 'high' }))).toEqual({ ok: true, decision: { model: 'sonnet', effort: 'high' }, usage: undefined })
  const r = parseResponse(200, ok('{"model":"haiku","effort":"low"}', { prompt_tokens: 900, completion_tokens: 12 }))
  expect(r).toEqual({ ok: true, decision: { model: 'haiku', effort: 'low' }, usage: { input: 900, output: 12 } })
})

test('スキーマ外の値・壊れた応答は invalid', () => {
  for (const body of [ok({ model: 'gpt', effort: 'high' }), ok({ model: 'haiku' }), ok('not json'), ok(null), 'not json', JSON.stringify({ success: false, errors: [] })]) {
    expect(parseResponse(200, body)).toEqual({ ok: false, failure: expect.stringMatching(/invalid|http/) })
  }
  expect(parseResponse(200, ok({ model: 'opus', effort: 'ultra' }))).toEqual({ ok: false, failure: 'invalid' })
})

test('HTTP エラーは次の行動に分類する', () => {
  const err = (code: number) => JSON.stringify({ success: false, errors: [{ code }] })
  expect(classify(429, err(3036))).toBe('exhausted')
  expect(classify(429, err(3040))).toBe('busy')
  expect(classify(410, err(5028))).toBe('model')
  expect(classify(400, err(5007))).toBe('model')
  expect(classify(404, '')).toBe('model')
  expect(classify(403, err(5035))).toBe('model')
  expect(classify(401, '')).toBe('auth')
  expect(classify(403, err(10000))).toBe('auth')
  expect(classify(503, '')).toBe('busy')
  expect(classify(400, '')).toBe('http')
  expect(parseResponse(429, err(3036))).toEqual({ ok: false, failure: 'exhausted' })
})

test('失敗したモデルは一定回数飛ばし、全部飛ばす場合は最後を試す', () => {
  const models = ['a', 'b', 'c']
  const cd = new Map<string, number>([['a', 2]])
  expect(pickCandidates(models, cd)).toEqual(['b', 'c'])
  tick(cd)
  expect(pickCandidates(models, cd)).toEqual(['b', 'c'])
  tick(cd)
  expect(pickCandidates(models, cd)).toEqual(models)
  expect(pickCandidates(models, new Map(models.map(m => [m, 3] as const)))).toEqual(['c'])
})

test('状態の表示', () => {
  const cfg = readConfig({ accountId: 'abc', apiToken: 't' })
  expect(formatUsage({ ...freshUsage('2026-12-11'), neurons: 12.34, calls: 3 }, cfg)).toContain('12.3 / 8000 Neurons')
  expect(formatUsage(freshUsage('d'), cfg)).toContain('稼働中')
  expect(formatUsage({ ...freshUsage('d'), exhausted: true }, cfg)).toContain('無料枠の使い切りを受けた')
  expect(formatUsage({ ...freshUsage('d'), neurons: 8000 }, cfg)).toContain('上限に達した')
  expect(formatUsage(freshUsage('d'), readConfig({}))).toContain('未設定')
})
