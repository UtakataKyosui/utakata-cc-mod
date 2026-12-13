import { clean, count, gitOid, goalId, type GoalState, PENDING_REVIEW, validGoal } from './schema'
export * from './schema'

type Current = { schema: 1; revision: number; id: string | null; history: string[] }
export async function goalDir($: any): Promise<string> { return `${await $.session.root()}/.claude/goals` }
const recovery = '残作業は未確定。/checkpoint show と /budget status で確認し、競合なら再読込、破損なら .claude/goals の .bak を確認して復旧後に再試行する'
const conflict = () => new Error(`Goal 更新の競合。上書きしない。${recovery}`)

async function load($: any, path: string) {
  try {
    const raw = JSON.parse(await $.fs.read(path))
    if (raw?.schema !== 1) throw new Error('schema')
    return raw
  } catch {
    throw new Error(`${path}: 読取失敗、破損または未知スキーマ。書き込まない。${recovery}`)
  }
}

export async function goalIndex($: any): Promise<Current> {
  const path = `${await goalDir($)}/current.json`
  if (!(await $.fs.exists(path))) return { schema: 1, revision: 0, id: null, history: [] }
  const index = await load($, path)
  if (!count(index.revision) || !Array.isArray(index.history) || !index.history.every(goalId) ||
      !(index.id === null || index.history.includes(index.id))) throw new Error(`Goal 履歴の破損。${recovery}`)
  return index
}

async function readById($: any, id: string): Promise<GoalState> {
  const goal = await load($, `${await goalDir($)}/${id}.json`)
  if (!validGoal(goal, id)) throw new Error(`Goal ${id} の状態が不正。${recovery}`)
  return goal
}

export async function readGoal($: any): Promise<GoalState | undefined> {
  const { id } = await goalIndex($)
  return id === null ? undefined : readById($, id)
}

// 更新前後で同じ世代・内容かを確認。途中で保存に失敗しても直前の状態を退避しておく。
async function save($: any, name: string, prev: Current | GoalState | undefined, next: Current | GoalState) {
  const path = `${await goalDir($)}/${name}.json`
  const value = JSON.stringify(next)
  const expected = JSON.stringify(prev)
  try {
    if (expected) await $.fs.write(`${path}.bak`, expected)
    const before = await $.fs.exists(path) ? await $.fs.read(path) : undefined
    if (before !== expected) throw conflict()
    await $.fs.write(path, value)
    if (await $.fs.read(path) !== value) throw conflict()
  } catch (err) {
    if (String(err).includes('競合')) throw err
    throw new Error(`${path}: 保存失敗。${recovery}`)
  }
}

// 各 Mod は goal-state を同梱するので、モジュールごとの変数ではなく同じプロセス内で共有する待ち行列を使う。
const shared = globalThis as { [key: symbol]: { queue: Promise<unknown> } | undefined }
const QUEUE = Symbol.for('utakata-cc-mod.goal-state.queue')
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const slot = (shared[QUEUE] ??= { queue: Promise.resolve() })
  const run = slot.queue.then(fn, fn)
  slot.queue = run.catch(() => undefined)
  return run
}

/** 選択中かどうかによらず、ID で Goal を読む。 */
export async function readGoalById($: any, id: string): Promise<GoalState | undefined> {
  return (await goalIndex($)).history.includes(id) ? readById($, id) : undefined
}

type Patch = Partial<Omit<GoalState, 'id' | 'schema' | 'revision' | 'objective'>>
/** inactive なら、選択中でない Goal も ID で読み直して更新する (切替前に起動した SubAgent の記録など)。 */
export function updateGoal($: any, goal: GoalState, patch: Patch, opts: { inactive?: boolean } = {}): Promise<GoalState> {
  return serial(async () => {
    const current = opts.inactive ? await readGoalById($, goal.id) : await readGoal($)
    if (current?.id !== goal.id || current.revision !== goal.revision) throw conflict()
    const next = { ...current, ...patch, revision: current.revision + 1 }
    if (!validGoal(next, current.id)) throw new Error(`Goal 更新内容が不正。${recovery}`)
    await save($, current.id, current, next)
    return next
  })
}

export function goalAction(args: string) {
  const arg = args.trim().toLowerCase()
  if (['', 'status', 'off', 'stop'].includes(arg)) return 'ignore'
  if (arg === 'clear') return 'clear'
  if (/^resume(?:\s|$)/.test(arg)) return 'resume'
  return 'start'
}

// 各 Mod は next の前に世代を読み、内側の Mod が処理済みならその ID を再利用する。
export async function runGoalCommand($: any, args: string, next: () => Promise<any>) {
  const action = goalAction(args)
  if (action === 'ignore') return { result: await next(), action }
  const before = await goalIndex($)
  const result = await next()
  const goal = await serial(async () => {
    const index = await goalIndex($)
    if (index.revision !== before.revision) {
      const current = await readGoal($)
      if (action === 'clear' ? current !== undefined : !current || (action === 'start' && current.objective !== clean(args, 1000))) throw conflict()
      return current
    }
    const dir = await goalDir($)
    if (!(await $.fs.exists(`${dir}/.gitignore`))) await $.fs.write(`${dir}/.gitignore`, '*\n')
    const revision = index.revision + 1
    let selected: GoalState | undefined
    let history = index.history
    if (action === 'start') {
      const id = `g-${(await $.clock.now()).toString(36)}-${revision.toString(36)}`
      let reviewBase: string | undefined
      try {
        const head = await $.process.run(['git', 'rev-parse', '--verify', 'HEAD'], {
          cwd: await $.session.root(), stdin: '', timeoutMs: 10_000,
        })
        if (head.exitCode === 0 && gitOid(head.stdout.trim())) reviewBase = head.stdout.trim()
      } catch { /* Git 外で開始した Goal も台帳に残す。 */ }
      selected = {
        schema: 1, id, revision: 1, objective: clean(args, 1000), phase: 'planning',
        conditionRevision: 0, conditions: [], tasks: [], issues: [], workspaceTasks: [], layers: [],
        review: { ...PENDING_REVIEW },
        ...(reviewBase ? { reviewBase } : {}),
      }
      await save($, id, undefined, selected)
      history = [...history, id]
    }
    if (action === 'resume') {
      const id = args.trim().slice(6).trim() || index.history.at(-1)
      if (!id || !index.history.includes(id)) throw new Error('Goal 履歴にない。/checkpoint history で ID を確認する')
      selected = await readById($, id)
      history = [...history.filter(x => x !== id), id]
    }
    await save($, 'current', index.revision ? index : undefined, { schema: 1, id: selected?.id ?? null, revision, history })
    return selected
  })
  return { result, action, goal }
}
