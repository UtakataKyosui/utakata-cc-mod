import { expect, test, type TestBody } from 'claude-code/testing'

type On = Parameters<TestBody>[1]
type $ = Parameters<TestBody>[0]

const TOOL = 'mcp__task-flow-haiku__Plan'

type Called = { isError?: boolean; text?: string; result?: unknown }

const plan = async ($: $, task: string) => {
  const res = (await $.tool.call({ tool: TOOL, task } as never)) as Called
  return { text: res.isError ? undefined : String(res.result), deny: res.isError ? res.text : undefined }
}

const engine = (on: On) => {
  const fetches: string[] = []
  const agents: Record<string, unknown>[] = []
  on('http.fetch', (_$, e) => {
    fetches.push(e.url)
    return { value: { status: 500, ok: false, headers: {}, text: '' } } as never
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__task-flow-haiku__${e.name}` } }))
  on('agent.register', (_, e) => {
    agents.push(e as unknown as Record<string, unknown>)
    return { value: { agent: `task-flow-haiku:${e.name}` } }
  })
  on('ui.status', () => ({ value: undefined }) as never)
  return { fetches, agents }
}

test('Plan は Haiku の計画担当に具体化させる進め方を返し、ローカルLLMへは通信しない', async ($, on) => {
  const { fetches } = engine(on)
  const res = await plan($, '設定ファイルを読みたい')

  expect(fetches).toEqual([])
  expect(res.text).toContain('利用者のざっくりしたタスク:\n設定ファイルを読みたい')
  expect(res.text).toContain('task-flow-haiku:task-planner')
  expect(res.text).toContain('model: "haiku"')
  expect(res.text).toContain('機能調査を進めます')
  expect(res.text).toContain('task-flow-haiku:task-reviewer')
  expect(res.text).not.toMatch(/ollama|gemma|clef-flash/i)
})

test('task が空なら断る', async ($, on) => {
  engine(on)
  const res = await plan($, '  ')

  expect(res.deny).toContain('task に')
})

test('計画担当は haiku で、ファイルを変更しない', async ($, on) => {
  const { agents } = engine(on)
  on('ui.open', () => ({ value: { isPlaced: true } }) as never)
  on('prompt.submit', () => ({ drop: 'test' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const planner = agents.find(a => a.name === 'task-planner')
  expect(planner?.model).toBe('haiku')
  expect(planner?.tools).toEqual(['Read', 'Grep', 'Glob'])
  expect(agents.map(a => a.name)).toEqual([
    'prior-art-scout',
    'package-scout',
    'task-planner',
    'task-researcher',
    'task-implementer',
    'task-reviewer',
    'task-specifier',
  ])
})
