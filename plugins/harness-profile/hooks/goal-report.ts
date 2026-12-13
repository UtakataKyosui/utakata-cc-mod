import { goalIndex, readGoal } from './goal-state'
import { goalGate } from './goal-state/gate'
import { enabledStatus } from './policy'

const routers: Record<string, string> = {
  ollama: 'subagent-router', localjev: 'agent-router', workers: 'workers-ai-decision', gemini: 'gemini-decision',
}
export async function doctor($: any, timeoutMs: number) {
  const settings = await $.settings.read().catch(() => undefined)
  const active = await $.env.get('UTAKATA_ROUTER').catch(() => undefined) ?? 'ollama'
  const enabled = (name: string) => enabledStatus(settings?.enabledPlugins, name)
  const installed = Object.values(routers).filter(name => enabled(name) === 'ok')
  const lines = ['Goal 診断', 'ルーター: ' + (Object.hasOwn(routers, active) ? active + ' / ' + enabled(routers[active]!) : '無効')]
  if (installed.length > 1) lines.push('複数ルーター有効（選択した1系統のみ使用）: ' + installed.join(', '))
  if (['gemini', 'workers'].includes(active) && await $.env.get('UTAKATA_EGRESS').catch(() => undefined) !== active) lines.push('外部送信は無効')
  for (const name of ['goal-orchestrator', 'task-checkpoint', 'execution-budget', 'verification-gate', 'change-review', 'stack-pr', 'workspace-isolation', 'trust-boundary', 'approval-guard']) {
    lines.push(name + ': ' + enabled(name))
  }
  for (const argv of [['gh', 'stack', '--help'], ['lake', '--version'], ['ael', '--version']]) {
    const r = await $.process.run(argv, { timeoutMs, stdin: '' }).catch(() => undefined)
    lines.push(argv.slice(0, -1).join(' ') + ': ' + (r?.exitCode === 0 ? 'ok' : '利用不可'))
  }
  const response = await $.http.fetch('http://127.0.0.1:8080/v1/systemone', { method: 'GET', timeoutMs }).catch(() => undefined)
  lines.push('LocalJev 既定URL: ' + (response?.ok || response?.status === 405 ? '応答あり（推論未確認）' : '確認不可'))
  return lines.join('\n')
}

export async function goalReport($: any, mode: string) {
  const g = await readGoal($)
  if (!g) {
    const id = (await goalIndex($)).history.at(-1)
    return id ? '再開候補: /goal resume ' + id : 'Goal がありません。/goal で開始してください。'
  }
  const lines = [g.id + ' ' + g.objective, '保存時の工程: ' + g.phase]
  const b = g.budget
  lines.push(b ? '予算: ' + b.status + ' / 起動 ' + b.spawns + ' / 再試行 ' + b.retries : '予算未設定')
  if (mode === 'budget') return lines.join('\n')
  const resume = '再開: /goal resume ' + g.id + ' → /checkpoint show'
  // 再開の案内は検証記録の状態に左右させない。記録が壊れていても再開方法は出す。
  if (mode === 'resume') return [...lines, resume].join('\n')
  const gate = await goalGate($, g)
  lines.push((gate.ok ? '検証済み: ' : '未完了: ') + gate.reason)
  for (const r of gate.results) lines.push(r.id + (r.required ? ' 必須 ' : ' 任意 ') + r.verdict)
  if (mode === 'evidence') lines.push('code: ' + gate.codeHash, 'spec: ' + gate.specHash)
  else {
    for (const t of g.tasks) lines.push(t.id + ' ' + t.status + ' ' + t.title)
    for (const l of g.layers) lines.push(l.id + ' ← ' + l.dependsOn.join(', ') + ' / 担当範囲 ' + l.scope.join(', '))
    for (const w of g.workspaceTasks) lines.push(w.id + ' ' + w.state + ' / 担当範囲 ' + w.scope.join(', '))
    lines.push(resume)
  }
  return lines.join('\n')
}
