import { readGoal, redact, updateGoal, type GoalState, type Layer } from './goal-state'
import { aelConfiguredAt, aelRequired, isAelCheck } from './goal-state/ael'

async function run($: any, argv: string[]): Promise<string> {
  const result = await $.process.run(argv, { cwd: await $.session.root(), timeoutMs: 30_000, stdin: '' })
  if (result.exitCode !== 0) throw new Error(`${argv.slice(0, 2).join(' ')} が失敗 (exit ${result.exitCode})`)
  return result.stdout.trim()
}

const list = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim() !== '') && new Set(value).size === value.length

/** 依存関係の解決順に保存する。ツール入力の head・verified 等は採用しない。 */
export function planLayers(goal: GoalState, input: unknown, base: string): Layer[] {
  if (!Array.isArray(input) || input.length < 2) throw new Error('小規模変更は単一ブランチで進める。Stack は2層以上必要')
  const layers: Layer[] = []
  const owners = new Map<string, string>()
  for (const row of input) {
    const { id, branch, scope, taskIds, dependsOn } = row ?? {}
    if (typeof id !== 'string' || !/^[\w.-]+$/.test(id) || typeof branch !== 'string' || !/^[\w][\w./-]*$/.test(branch)
      || layers.some(l => l.id === id || l.branch === branch)) throw new Error('層 ID とブランチ名は一意に指定する')
    if (!list(taskIds) || !taskIds.length || !list(scope) || !scope.length || scope.some(s => /^(?:\/|:)|(?:^|\/)\.\.(?:\/|$)/.test(s)))
      throw new Error(`${id}: taskIds と相対パスの scope が必要`)
    if (!list(dependsOn) || dependsOn.some(dep => !layers.some(l => l.id === dep))) throw new Error(`${id}: 依存層を先に登録する`)
    for (const taskId of taskIds) {
      const task = goal.tasks.find(t => t.id === taskId)
      if (!task || owners.has(taskId)) throw new Error(`${taskId}: 未登録または重複したタスク`)
      for (const dep of task.deps) {
        // 同じ層のタスクへの依存は層の中で解決する。
        if (taskIds.includes(dep)) continue
        const lower = owners.get(dep)
        if (!lower || !dependsOn.includes(lower)) throw new Error(`${taskId}: ${dep} の層を dependsOn に指定する`)
      }
      owners.set(taskId, id)
    }
    layers.push({ id, branch, scope, taskIds, dependsOn, base, head: '', verified: false })
  }
  return layers
}

/** 変更・欠落したブランチから依存先へ失効を伝播する。 */
export async function refreshLayers($: any, layers: Layer[]): Promise<Layer[]> {
  const stale = new Set<string>()
  for (const layer of layers) {
    if (!layer.verified || layer.dependsOn.some(id => stale.has(id))) stale.add(layer.id)
    else {
      try {
        const sha = await run($, ['git', 'rev-parse', '--verify', `refs/heads/${layer.branch}`])
        if (sha !== layer.head) stale.add(layer.id)
      } catch {
        stale.add(layer.id)
      }
    }
  }
  return layers.map(layer => stale.has(layer.id) && layer.verified ? { ...layer, verified: false } : layer)
}

async function stackAvailable($: any) {
  try {
    await run($, ['gh', 'stack', '--help'])
  } catch {
    throw new Error('gh stack が利用できない。計画は保持し、導入・設定を確認してから stack_verify で再開する')
  }
}

function command(options: Record<string, unknown>, name: string): string[] {
  try {
    const argv = JSON.parse(String(options[name]))
    if (Array.isArray(argv) && argv.every(arg => typeof arg === 'string') && argv[0]?.trim() &&
      redact(argv.join(' ')) === argv.join(' ')) return argv
  } catch {
    // 設定不足も不正な JSON も未検証のままにする。
  }
  throw new Error(`${name} に信頼するビルド・テストコマンドを JSON の argv 配列で設定する`)
}

async function cleanHead($: any, layer: Layer) {
  if (await run($, ['git', 'symbolic-ref', 'HEAD']) !== `refs/heads/${layer.branch}`)
    throw new Error(`${layer.branch} で検証する。自動でブランチを切り替えない`)
  if (await run($, ['git', 'status', '--porcelain', '-uall'])) throw new Error('未コミット変更があるため層を確定できない。既存変更を保護し、commit は明示許可を得る')
  return run($, ['git', 'rev-parse', '--verify', 'HEAD'])
}

async function verify($: any, goal: GoalState, id: unknown, options: Record<string, unknown>) {
  const layer = goal.layers.find(l => l.id === id)
  if (!layer) throw new Error('未登録の層。stack_plan で計画する')
  const lower = goal.layers.filter(l => layer.dependsOn.includes(l.id))
  // gh stack は一直線に積むので、計画順で直下の層の上に載っている。
  const below = goal.layers[goal.layers.indexOf(layer) - 1]
  if (lower.some(l => !l.verified) || (below && !below.verified)) throw new Error('下層を先に再検証する')
  // 再検証が中断しても前回の成功を使い回さない。
  const reset = goal.layers.map(l => l.id === id ? { ...l, verified: false } : l)
  const pending = await updateGoal($, goal, { layers: await refreshLayers($, reset) })
  await stackAvailable($)
  const head = await cleanHead($, layer)
  for (const base of new Set([layer.base, ...lower.map(l => l.head), ...(below ? [below.head] : [])])) {
    try {
      await run($, ['git', 'merge-base', '--is-ancestor', base, head])
    } catch {
      throw new Error(`${base.slice(0, 12)} が ${layer.branch} に含まれていない。trunk に積み直したときは stack_plan に base を渡して再計画する`)
    }
  }
  const base = below?.head ?? layer.base
  const extra = await run($, ['git', 'diff', '--name-only', '--no-renames', base, head, '--', ...layer.scope.map(s => `:(top,exclude)${s}`)])
  if (extra) throw new Error(`担当範囲外の変更がある: ${extra.slice(0, 500)}` +
    (below ? '' : '\n最下層を trunk に積み直したときは、stack_plan に新しい base を渡して再計画する'))
  const commands = ['buildCommand', 'testCommand'].map(name => command(options, name))
  const baseHasAel = await aelConfiguredAt($, base)
  if (baseHasAel || await aelRequired($) || (base !== layer.base && await aelConfiguredAt($, layer.base))) {
    if (commands.every(isAelCheck)) commands.pop()
    else if (!commands.some(isAelCheck)) commands.push(['ael', 'check'])
    if (baseHasAel) commands.push(['ael', 'diff', '--fail-on-breaking', '--base', base, head])
  }
  const checks: NonNullable<Layer['checks']> = []
  for (const argv of commands) {
    const at = new Date().toISOString()
    const { exitCode } = await $.process.run(argv, { cwd: await $.session.root(), stdin: '', timeoutMs: 600_000 })
    checks.push({ argv, at, exitCode })
    if (exitCode !== 0) break
  }
  const passed = checks.every(c => c.exitCode === 0) && await cleanHead($, layer) === head
  const layers = await refreshLayers($, pending.layers.map(l => l.id === id ? { ...l, head, checks, verified: passed } : l))
  await updateGoal($, pending, { layers })
  if (!layers.find(l => l.id === id)?.verified) {
    const last = checks.at(-1)
    const failure = last?.exitCode && last.argv[0] === 'ael'
      ? `ael ${last.argv[1]} が失敗 (exit ${last.exitCode})`
      : 'ビルド・テスト失敗または検証中に変更'
    throw new Error(`${id}: ${failure}。修正後に再検証する`)
  }
  return `${id}: ${head} でビルド・テスト成功`
}

export async function stackTool($: any, name: string, input: { layers?: unknown; id?: unknown; base?: unknown }, options: Record<string, unknown>) {
  const goal = await readGoal($)
  if (!goal || goal.phase === 'done') throw new Error('進行中の Goal が必要')
  if (name === 'stack_plan') {
    if (input.base !== undefined && (typeof input.base !== 'string' || !/^[\w][\w./-]*$/.test(input.base)))
      throw new Error('base はブランチ名かコミットを指定する')
    const base = typeof input.base === 'string'
      ? await run($, ['git', 'rev-parse', '--verify', `${input.base}^{commit}`])
      : goal.layers[0]?.base ?? await run($, ['git', 'rev-parse', '--verify', 'HEAD'])
    const layers = planLayers(goal, input.layers, base)
    for (const l of layers) await run($, ['git', 'check-ref-format', `refs/heads/${l.branch}`])
    const workspaceTasks = goal.workspaceTasks.map(({ layerId: _, ...task }) => {
      const layer = layers.find(l => l.taskIds.includes(task.id))
      return layer ? { ...task, layerId: layer.id } : task
    })
    await updateGoal($, goal, { layers, workspaceTasks })
    await stackAvailable($)
    return '計画を保存した。ブランチ・commit・push・PR 作成・merge は実行していない。下層から stack_verify で検証する'
  }
  const layers = await refreshLayers($, goal.layers)
  const current = layers.some((l, i) => l !== goal.layers[i]) ? await updateGoal($, goal, { layers }) : goal
  if (name === 'stack_verify') return verify($, current, input.id, options)
  return layers.map(l => `${l.id} (${l.branch}): ${l.verified ? l.head : '未検証'} / 依存: ${l.dependsOn.join(', ')}`).join('\n') || '単一ブランチ'
}
