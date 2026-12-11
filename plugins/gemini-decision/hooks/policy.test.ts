import { test, expect } from 'claude-code/testing'
import { buildBody, buildRequest, classify, endpoint, formatUsage, freshUsage, gate, pacificDay, parseResponse, pickCandidates, readConfig, readUsage, tick, withinMinute } from './policy'

test('設定の既定値と不正値の丸め', () => {
  const d = readConfig({})
  expect(d).toMatchObject({ ready: false, dailyRequestBudget: 100, requestsPerMinute: 5, models: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'] })
  const c = readConfig({ apiKey: ' k ', models: ' a.b-1 , ,b/../c, d ', dailyRequestBudget: 99999.9, requestsPerMinute: 0, timeoutSeconds: 1, skipCalls: 2.9 })
  expect(c).toMatchObject({ apiKey: 'k', ready: true, models: ['a.b-1', 'd'], dailyRequestBudget: 10000, requestsPerMinute: 1, timeoutMs: 3000, skipCalls: 2 })
  // URL に入るモデル名に使えない文字しかなければ既定へ戻る
  expect(readConfig({ models: '../x' }).models).toEqual(d.models)
})

test('エンドポイントはモデル名から作る', () => {
  expect(endpoint('gemini-3.5-flash-lite')).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent')
})

test('1 日の区切りは太平洋時間の 0 時', () => {
  // 冬 (UTC-8): 2026-12-11 07:59 UTC はまだ 12-10、08:00 UTC から 12-11
  expect(pacificDay(Date.UTC(2026, 11, 11, 7, 59))).toBe('2026-12-10')
  expect(pacificDay(Date.UTC(2026, 11, 11, 8, 0))).toBe('2026-12-11')
  // 夏 (UTC-7)
  expect(pacificDay(Date.UTC(2026, 6, 1, 6, 59))).toBe('2026-06-30')
  expect(pacificDay(Date.UTC(2026, 6, 1, 7, 0))).toBe('2026-07-01')
})

test('保存値は日が変われば空に戻り、壊れていても空に戻る', () => {
  const u = { day: 'd1', requests: 12, calls: 9, exhausted: true }
  expect(readUsage(u, 'd1')).toEqual(u)
  expect(readUsage(u, 'd2')).toEqual(freshUsage('d2'))
  expect(readUsage(null, 'd1')).toEqual(freshUsage('d1'))
  expect(readUsage({ day: 'd1', requests: 'x', calls: 1 }, 'd1')).toEqual(freshUsage('d1'))
})

test('1 日と 1 分の上限、使い切りの日は通さない', () => {
  const cfg = { dailyRequestBudget: 10, requestsPerMinute: 3 }
  const u = (requests: number, exhausted = false) => ({ ...freshUsage('d'), requests, exhausted })
  expect(gate(u(0), 0, 0, cfg)).toEqual({ ok: true })
  expect(gate(u(9), 0, 0, cfg)).toEqual({ ok: true })
  expect(gate(u(10), 0, 0, cfg)).toEqual({ ok: false, reason: 'daily' })
  expect(gate(u(9), 1, 0, cfg)).toEqual({ ok: false, reason: 'daily' }) // 通信中の分を足す
  expect(gate(u(0), 0, 3, cfg)).toEqual({ ok: false, reason: 'minute' })
  // 通信中の分は送った時刻にすでに入っているので、1 分の上限には足さない
  expect(gate(u(0), 2, 1, cfg)).toEqual({ ok: true })
  expect(gate(u(0), 2, 3, cfg)).toEqual({ ok: false, reason: 'minute' })
  expect(gate(u(0, true), 0, 0, cfg)).toEqual({ ok: false, reason: 'exhausted' })
  expect(withinMinute([0, 30_000, 59_999, 60_000], 60_000)).toEqual([30_000, 59_999, 60_000])
})

test('リクエストは JSON スキーマと出力上限を持ち、プロンプトは切り詰める', () => {
  const body = JSON.parse(buildBody(buildRequest({ subagentType: 'Explore', description: 'd', prompt: 'p'.repeat(5000) })))
  expect(body.generationConfig.responseMimeType).toBe('application/json')
  expect(body.generationConfig.responseSchema.required).toEqual(['model', 'effort'])
  expect(body.generationConfig.temperature).toBe(0)
  expect(body.contents[0].parts[0].text).toContain('agent type: Explore')
  expect(body.contents[0].parts[0].text.length).toBeLessThan(3000 + 800)
})

const reply = (text: string, extra: object = {}) => JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP', ...extra }] })

test('応答の本文を決定に直す。思考の要約は読まない', () => {
  expect(parseResponse(200, reply('{"model":"sonnet","effort":"high"}'))).toEqual({ ok: true, decision: { model: 'sonnet', effort: 'high' } })
  const withThought = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'まず考える', thought: true }, { text: '{"model":"haiku","effort":"low"}' }] }, finishReason: 'STOP' }] })
  expect(parseResponse(200, withThought)).toEqual({ ok: true, decision: { model: 'haiku', effort: 'low' } })
})

test('スキーマ外・途中で切れた・ブロックされた応答は invalid', () => {
  for (const body of [
    reply('{"model":"gpt","effort":"high"}'),
    reply('{"model":"haiku"}'),
    reply('not json'),
    reply('{"model":"haiku","effort":"low"}', { finishReason: 'MAX_TOKENS' }),
    JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }),
    JSON.stringify({ candidates: [] }),
    'not json',
  ]) {
    expect(parseResponse(200, body)).toEqual({ ok: false, failure: 'invalid' })
  }
})

test('HTTP エラーは次の行動に分類する。429 は 1 日の上限と 1 分の上限を分ける', () => {
  const quota = (quotaId: string) => JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ violations: [{ quotaId }] }] } })
  expect(classify(429, quota('GenerateRequestsPerDayPerProjectPerModel-FreeTier'))).toBe('exhausted')
  expect(classify(429, quota('GenerateRequestsPerMinutePerProjectPerModel-FreeTier'))).toBe('busy')
  expect(classify(429, '')).toBe('busy')
  expect(classify(400, JSON.stringify({ error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }))).toBe('auth')
  expect(classify(403, '')).toBe('auth')
  expect(classify(401, '')).toBe('auth')
  expect(classify(404, '')).toBe('model')
  expect(classify(503, '')).toBe('busy')
  expect(classify(400, '')).toBe('http')
  expect(parseResponse(429, quota('RequestsPerDay'))).toEqual({ ok: false, failure: 'exhausted' })
})

test('失敗したモデルは一定回数飛ばし、全部飛ばす場合は最後を試す', () => {
  const models = ['a', 'b', 'c']
  const cd = new Map<string, number>([['a', 2]])
  expect(pickCandidates(models, cd)).toEqual(['b', 'c'])
  tick(cd)
  tick(cd)
  expect(pickCandidates(models, cd)).toEqual(models)
  expect(pickCandidates(models, new Map(models.map(m => [m, 3] as const)))).toEqual(['c'])
})

test('状態の表示', () => {
  const cfg = readConfig({ apiKey: 'k' })
  expect(formatUsage({ ...freshUsage('2026-12-11'), requests: 7, calls: 6 }, cfg)).toContain('7 / 100')
  expect(formatUsage(freshUsage('d'), cfg)).toContain('稼働中')
  expect(formatUsage({ ...freshUsage('d'), exhausted: true }, cfg)).toContain('超過を受けた')
  expect(formatUsage({ ...freshUsage('d'), requests: 100 }, cfg)).toContain('上限に達した')
  expect(formatUsage(freshUsage('d'), readConfig({}))).toContain('未設定')
})
