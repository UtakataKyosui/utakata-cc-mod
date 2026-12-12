import type { Register } from 'claude-code'
import { buildPlaybook, mentionsIssue, pickMode, readConfig } from './policy'
import { stackTool } from './stack'

const id = { type: 'string' }
const ids = { type: 'array', items: id }
const layer = {
  type: 'object',
  properties: { id, branch: id, scope: ids, taskIds: ids, dependsOn: ids },
  required: ['id', 'branch', 'scope', 'taskIds', 'dependsOn'],
}
const tools = [
  {
    name: 'stack_plan',
    description: 'Goal の依存タスクを下層から順に計画する。再計画すると層の証跡が失効する。小規模変更には使わない。',
    inputSchema: { type: 'object', properties: { layers: { type: 'array', items: layer } }, required: ['layers'] },
  },
  {
    name: 'stack_verify',
    description: '現在のブランチが指定層であること・下層の統合・担当範囲を確認し、設定したビルドとテストを実行する。',
    inputSchema: { type: 'object', properties: { id }, required: ['id'] },
  },
  {
    name: 'stack_status',
    description: 'Goal 再開時は各層を照合し、変更された層とそれに依存する上層の証跡を失効させる。',
    inputSchema: { type: 'object', properties: {} },
  },
]

export const register: Register = (on, options) => {
  const cfg = readConfig(options)

  on('session.start', async ($, e, next) => {
    for (const tool of tools) await $.tool.register(tool)
    return next(e)
  })

  for (const { name } of tools) {
    on('tool.call', { tool: `mcp__stack-pr__${name}` }, async ($, e) => {
      try {
        return { result: await stackTool($, name, e as { layers?: unknown; id?: unknown }, options) }
      } catch (err) {
        return { deny: String(err) }
      }
    })
  }

  on('prompt.submit', ($, e, next) => {
    if (!mentionsIssue(e.text)) return next(e)

    const mode = pickMode(e.text, cfg.stackPlanningMode)
    $.ui.toast(`stack-pr: 変更範囲の見積もりと Stack PR の手順を添付した (${mode === 'plan' ? '実装前に計画' : '実装後に分割'})`)
    return next({ ...e, context: [...(e.context ?? []), buildPlaybook(cfg, mode)] })
  })
}
