import { test, expect, mock } from 'claude-code/testing'

const OPTS = { options: { accountId: 'acc1', apiToken: 'tok', models: 'm1,m2', dailyNeuronBudget: 100, skipCalls: 3 } }
const DECIDED = JSON.stringify({ success: true, errors: [], result: { response: { model: 'haiku', effort: 'low' }, usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } } })
const cheap = JSON.stringify({ success: true, errors: [], result: { response: { model: 'haiku', effort: 'low' } } })
const errBody = (code: number) => JSON.stringify({ success: false, errors: [{ code }] })

type Req = { url: string; auth?: string; body: { messages: { content: string }[]; response_format: { type: string } } }

type Extra = { storeGate?: Promise<void>; fetchFails?: boolean }

const setup = (on: any, reply: (req: Req) => { status: number; text: string }, extra: Extra = {}) => {
  mock.env(on, { UTAKATA_ROUTER: 'workers', UTAKATA_EGRESS: 'workers' })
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
    if (extra.fetchFails) return { deny: 'timeout' }
    const req = { url: e.url, auth: e.init?.headers?.authorization, body: JSON.parse(e.init!.body!) } as Req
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
  const { reqs, models } = setup(on, () => ({ status: 200, text: cheap }))
  await spawn($)
  expect(reqs).toHaveLength(0)
  expect(models).toEqual(['(none)'])
})

test('決定モデルの判断で model を振り分け、REST API に認証つきで送る', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 200, text: cheap }))
  await spawn($)
  expect(reqs).toHaveLength(1)
  expect(reqs[0]!.url).toBe('https://api.cloudflare.com/client/v4/accounts/acc1/ai/run/m1')
  expect(reqs[0]!.auth).toBe('Bearer tok')
  expect(reqs[0]!.body.response_format.type).toBe('json_schema')
  expect(reqs[0]!.body.messages[1]!.content).toContain('README の場所を探す')
  expect(models).toEqual(['haiku'])
})

test('model を明示した起動と fork は対象外', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 200, text: cheap }))
  await spawn($, { model: 'opus' })
  await spawn($, { subagentType: 'fork', parentAgentId: 'x' })
  expect(reqs).toHaveLength(0)
  expect(models[0]).toBe('opus')
})

test('1 日の上限に達したら通信せず、元の指定のまま起動する', OPTS, async ($: any, on: any) => {
  // usage が 1,000,000 トークン分 (m1 は価格表にないので 26668 Neurons) として数えられ、上限 100 を超える
  const { reqs, models } = setup(on, () => ({ status: 200, text: DECIDED }))
  await spawn($)
  await spawn($)
  expect(reqs).toHaveLength(1)
  expect(models).toEqual(['haiku', '(none)'])
})

test('無料枠の使い切り (429/3036) を受けたら、その日はもう呼ばない', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 429, text: errBody(3036) }))
  await spawn($)
  await spawn($)
  expect(reqs).toHaveLength(1)
  expect(models).toEqual(['(none)', '(none)'])
})

test('廃止されたモデルは次のモデルへ回し、しばらく飛ばす', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, req => (req.url.endsWith('/m1') ? { status: 410, text: errBody(5028) } : { status: 200, text: cheap }))
  await spawn($)
  expect(reqs.map(r => r.url.split('/').pop())).toEqual(['m1', 'm2'])
  expect(models).toEqual(['haiku'])
  await spawn($)
  expect(reqs.map(r => r.url.split('/').pop())).toEqual(['m1', 'm2', 'm2'])
})

test('認証に失敗したら、以後このセッションでは呼ばない', OPTS, async ($: any, on: any) => {
  const { reqs, models } = setup(on, () => ({ status: 401, text: errBody(10000) }))
  await spawn($)
  await spawn($)
  expect(reqs).toHaveLength(1)
  expect(models).toEqual(['(none)', '(none)'])
})

test('不正な応答は採用せず、元の指定のまま起動する', OPTS, async ($: any, on: any) => {
  const { models } = setup(on, () => ({ status: 200, text: JSON.stringify({ success: true, result: { response: { model: 'gpt', effort: 'x' } } }) }))
  await spawn($)
  expect(models).toEqual(['(none)'])
})

test('/workers-ai-decision で使用量を表示する', OPTS, async ($: any, on: any) => {
  setup(on, () => ({ status: 200, text: cheap }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await spawn($)
  const r = await $.command.run({ command: 'workers-ai-decision' })
  expect(r.text).toContain('Neurons')
  expect(r.text).toContain('成功した呼び出し 1 回')
})

test('使用量の書き込みが終わる前に始まった SubAgent も、1 日の上限を超えない', { options: { ...OPTS.options, dailyNeuronBudget: 100 } }, async ($: any, on: any) => {
  let release!: () => void
  const storeGate = new Promise<void>(r => (release = r))
  // 長いプロンプトの見積りは 1 回およそ 55 Neurons (価格表にないモデル)。予約が残っていれば、2 回分は上限の 100 に収まらない
  const { reqs, models } = setup(on, () => ({ status: 200, text: DECIDED }), { storeGate })
  const long = { prompt: 'あ'.repeat(3000) }
  const first = spawn($, long)
  // 1 つめの応答は届いたが、使用量の書き込みは終わっていない時点で 2 つめを起動する
  await new Promise(r => setTimeout(r, 20))
  const second = spawn($, long)
  await new Promise(r => setTimeout(r, 20))
  release()
  await Promise.all([first, second])
  expect(reqs).toHaveLength(1)
  expect(models.filter(m => m === 'haiku')).toHaveLength(1)
})

test('応答を受け取れなかったリクエストも、見積り分を数える', { options: { ...OPTS.options, dailyNeuronBudget: 100, models: '@cf/meta/llama-3.1-8b-instruct-fp8-fast' } }, async ($: any, on: any) => {
  const { models } = setup(on, () => ({ status: 200, text: cheap }), { fetchFails: true })
  await spawn($)
  const r = await $.command.run({ command: 'workers-ai-decision' })
  expect(models).toEqual(['(none)'])
  expect(r.text).not.toContain('使用量の見積り: 0.0 /')
})
