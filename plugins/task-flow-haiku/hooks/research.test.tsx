import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'task-flow-haiku',
  component: 'Pane',
  requestId: 'research',
  props: {
    title: '機能調査',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

test('Begin が始めた調査の記録がパネルと Status に出る', async ($, on) => {
  on('ui.status', () => ({ value: undefined }) as never)
  on('tool.register', (_, e) => ({ value: { tool: `mcp__task-flow-haiku__${e.name}` } }))
  on('agent.register', (_, e) => ({ value: { agent: `task-flow-haiku:${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('prompt.submit', () => ({ drop: 'test' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const before = await $.tool.call({ tool: 'mcp__task-flow-haiku__Record', aspect: 'packages', status: 'doing' } as never)
  expect(before.isError).toBe(true)

  const planned = await $.tool.call({ tool: 'mcp__task-flow-haiku__Plan', task: 'CSV を取り込みたい' } as never)
  expect(String(planned.result)).toContain('task-flow-haiku:package-scout')
  // Plan 自体は調査を始めない。計画に判断が要る部品があるときに、メインエージェントが Begin で始める
  const unstarted = await $.tool.call({ tool: 'mcp__task-flow-haiku__Status' } as never)
  expect(String(unstarted.result)).toContain('まだ調査を始めていません')

  const empty = await $.tool.call({ tool: 'mcp__task-flow-haiku__Begin', topic: ' ' } as never)
  expect(empty.isError).toBe(true)
  const begun = await $.tool.call({ tool: 'mcp__task-flow-haiku__Begin', topic: 'CSV 一括インポート（判断する部品: CSV パーサー）' } as never)
  expect(String(begun.result)).toContain('調査を始めた')

  const missing = await $.tool.call({ tool: 'mcp__task-flow-haiku__Record', aspect: 'packages', status: 'done' } as never)
  expect(missing.isError).toBe(true)

  const recorded = await $.tool.call({
    tool: 'mcp__task-flow-haiku__Record',
    aspect: 'packages',
    status: 'done',
    summary: 'papaparse を第一候補にする',
    detail: '| 候補 | ライセンス |\n|---|---|\n| papaparse | MIT |',
  } as never)
  expect(String(recorded.result)).toContain('残りの観点')

  const status = await $.tool.call({ tool: 'mcp__task-flow-haiku__Status' } as never)
  expect(String(status.result)).toContain('papaparse | MIT')

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /papaparse/ }))?.text).toContain('第一候補')
  expect((await ui.find({ type: 'Text', text: /1\/8/ }))?.text).toContain('1/8')
  await ui.unmount()
})
