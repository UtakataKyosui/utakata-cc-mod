import type { Register } from 'claude-code'
import * as git from './git'
import { type Io, type Outcome } from './git'
import { readGoal, updateGoal, type GoalState, type WorkspaceTask } from './goal-state'
import { destructiveGit, guidance, readConfig, type Config, type Task } from './policy'

const PREFIX = 'mcp__workspace-isolation__'

const ioOf = ($: any, goal?: GoalState): Io => ({
  ...(goal ? { goalId: goal.id } : {}),
  run: async (argv, init) => $.process.run(argv, { cwd: await $.session.root(), timeoutMs: 60_000, ...init }),
  read: path => $.fs.read(path),
  write: (path, text) => $.fs.write(path, text),
  exists: path => $.fs.exists(path),
})

const idProp = { id: { type: 'string', description: 'タスク ID。Goal では登録済みの ID を指定する' } }
const idOnly = { type: 'object', properties: idProp, required: ['id'] }

const TOOLS = [
  {
    name: 'workspace_assign',
    description:
      '書き込みを行う並列タスクに専用 git worktree を割り当て、ベースのコミット・担当範囲・開始前のユーザー変更を記録する。mode: read なら worktree を作らず読み取りタスクとして登録する。',
    inputSchema: {
      type: 'object',
      properties: {
        ...idProp,
        mode: { type: 'string', enum: ['write', 'read'], description: '既定は write' },
        scope: { type: 'array', items: { type: 'string' }, description: '担当するパス・ディレクトリ・glob (write では必須)' },
        description: { type: 'string' },
      },
      required: ['id'],
    },
  },
  { name: 'workspace_status', description: '登録済みタスクの状態と、未統合の変更ファイル数を一覧する。', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'workspace_check',
    description: '統合前の確認。担当範囲外の変更、他タスクとの重なり、ユーザー変更との重なり、適用時の競合を検出する。何も書き換えない。',
    inputSchema: idOnly,
  },
  {
    name: 'workspace_integrate',
    description:
      'check を通ったタスクの差分を元の作業ツリーへ適用する。上書き・3-way マージはせず、衝突があれば何も適用しない。commit・push はしない。',
    inputSchema: idOnly,
  },
  {
    name: 'workspace_verify',
    description: '統合済みタスクに対して設定の検証コマンドを作業ツリーで実行し、成功なら完了 (verified) にする。',
    inputSchema: idOnly,
  },
  {
    name: 'workspace_collect',
    description: '未完了タスクの差分をパッチファイルに保存して回収する。id 省略で全件。worktree・ブランチ・変更は削除しない。',
    inputSchema: { type: 'object', properties: idProp },
  },
]

function record(goal: GoalState, task: Task): WorkspaceTask {
  const { id, scope, base, path, branch, state } = task
  if (!path || !branch || state === 'research') throw new Error(`${id}: worktree の記録が不正`)
  const layer = goal.layers.find(l => l.taskIds.includes(id))
  return { id, scope, base, path, branch, state, ...(layer && { layerId: layer.id }) }
}

async function workspaceTool($: any, cfg: Config, name: string, input: git.AssignInput): Promise<Outcome> {
  let goal = await readGoal($)
  const io = ioOf($, goal)
  if (goal && name === 'workspace_assign' && input.mode !== 'read') {
    if (goal.phase === 'done' || !goal.tasks.some(t => t.id === input.id)) throw new Error('進行中の Goal のタスク ID を指定する')
    const previous = goal
    io.reserve = async task => {
      const others = previous.workspaceTasks.filter(t => t.id !== task.id)
      goal = await updateGoal($, previous, { workspaceTasks: [...others, record(previous, task)] })
    }
    io.unreserve = async id => {
      const current = await readGoal($) ?? goal
      if (!current) return
      goal = await updateGoal($, current, { workspaceTasks: current.workspaceTasks.filter(t => t.id !== id) })
    }
  }
  if (goal && (name === 'workspace_integrate' || name === 'workspace_verify')) {
    const task = goal.workspaceTasks.find(t => t.id === input.id)
    if (!task || !(await io.exists(`${task.path}/.git`))) throw new Error('Goal に対応する worktree が見つからない')
    if (task.layerId) {
      const layer = goal.layers.find(l => l.id === task.layerId)
      const ref = await io.run(['git', 'symbolic-ref', 'HEAD'])
      if (!layer || ref.exitCode !== 0 || ref.stdout.trim() !== `refs/heads/${layer.branch}`)
        throw new Error(`${task.layerId} のブランチに移動してから統合・検証する`)
    }
  }
  let r: Outcome
  switch (name) {
    case 'workspace_assign': r = await git.assign(io, cfg, input); break
    case 'workspace_status': r = await git.status(io); break
    case 'workspace_check': r = await git.check(io, input.id); break
    case 'workspace_integrate': r = await git.integrate(io, input.id); break
    case 'workspace_verify': r = await git.verify(io, cfg, input.id); break
    case 'workspace_collect': r = await git.collect(io, input.id); break
    default: throw new Error('不明な workspace 操作')
  }
  // Git 側で保存した直後に中断しても、再開時の status で Goal 側を追いつかせる。
  // 検証コマンドの実行中に他の plugin が Goal を更新していることがあるため読み直す。
  if (goal) goal = await readGoal($) ?? goal
  if (goal && goal.workspaceTasks.length) {
    const tasks = await git.registered(io)
    const workspaceTasks: WorkspaceTask[] = []
    for (const saved of goal.workspaceTasks) {
      const t = tasks.find(t => t.id === saved.id)
      if (!t || (t.state !== 'verified' && !(await io.exists(`${t.path}/.git`)))) {
        workspaceTasks.push({ ...saved, state: 'blocked' })
        r = { ok: false, text: `${r.text}\n${saved.id}: 台帳または worktree が見つからない。復旧後 workspace_status で再確認する` }
      } else {
        // 統合後に worktree が変わったら、Goal 側では未検証として扱い完了を止める。
        const changed = await git.drift(io, t)
        if (changed === undefined) workspaceTasks.push(record(goal, t))
        else {
          workspaceTasks.push({ ...record(goal, t), state: 'blocked' })
          if (!r.text.includes(changed)) r = { ok: r.ok, text: `${r.text}\n${changed}` }
        }
      }
    }
    if (JSON.stringify(workspaceTasks) !== JSON.stringify(goal.workspaceTasks)) await updateGoal($, goal, { workspaceTasks })
  }
  return r
}

export const register: Register = (on, options) => {
  const cfg = readConfig(options)

  on('session.start', async ($, e, next) => {
    for (const t of TOOLS) await $.tool.register(t)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const tool = e.tool as string
    if (cfg.guardDestructive && e.tool === 'Bash' && typeof e.command === 'string') {
      const hit = destructiveGit(e.command)
      if (hit !== undefined)
        return { deny: `${hit} は workspace-isolation が拒否した。未回収の成果を失う恐れがある。workspace_collect で回収し、必要ならユーザーが手動で実行する。` }
    }
    if (!TOOLS.some(t => PREFIX + t.name === tool)) return next(e)
    try {
      const r = await workspaceTool($, cfg, tool.slice(PREFIX.length), e as git.AssignInput)
      return r.ok ? { result: r.text } : { deny: r.text }
    } catch (err) {
      return { deny: `${err}。workspace_status で作業領域と Goal を照合する` }
    }
  })

  on('session.end', async ($, e, next) => {
    if (cfg.autoCollect) {
      try {
        await git.collect(ioOf($, await readGoal($)), undefined)
      } catch {
        // 終了処理を妨げない
      }
    }
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    let pending: string | undefined
    try {
      pending = await git.pendingSummary(ioOf($, await readGoal($)))
    } catch {
      pending = undefined
    }
    const sections = [
      ...composed.sections,
      { id: 'workspace-isolation:guidance', text: guidance(), scope: 'session' as const },
      ...(pending === undefined ? [] : [{ id: 'workspace-isolation:pending', text: pending, scope: 'session' as const }]),
    ]
    return { sections }
  })
}
