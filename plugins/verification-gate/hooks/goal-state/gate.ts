import { aelRequired, isAelCheck } from './ael'
import { goalDir, type GoalState } from './index'
import { reviewBlock } from './review'

type Condition = GoalState['conditions'][number]
export type Snapshot = { codeHash: string; specHash: string; fingerprint: string; head: string; untracked: string[] }
export const HOST_LIMIT = 'Claude Code の turn.complete は回答を止められません。Goal の完了は checkpoint の判定で制御します。'

async function git($: any, args: string[], stdin = ''): Promise<string> {
  const r = await $.process.run(['git', ...args], { cwd: await $.session.root(), stdin, timeoutMs: 30_000 })
  if (r.exitCode !== 0 || r.isStdoutTruncated || r.stdout.includes('\uFFFD') || r.stdout.length > 90_000) {
    throw new Error('Git の変更状態を取得できません')
  }
  return r.stdout
}

const oid = (s: string) => {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s.trim())) throw new Error('Git のハッシュが不正です')
  return s.trim()
}
const fields = (s: string) => {
  if (s && !s.endsWith('\0')) throw new Error('Git の一覧が途中で切れています')
  return s.split('\0').slice(0, -1)
}

// 仕様と、その実装との対応表。ignore されていても検証結果はこれらに依存する。
const SPEC_FILES = ['.ael', '.claude/lean-spec.json', '.claude/lean-diff.json']

/** 大きなバイナリの差分本文は取得せず、パス、モード、削除、実ファイルの Git オブジェクト ID を比較する。 */
export async function snapshot($: any): Promise<Snapshot | null> {
  try {
    const head = oid(await git($, ['rev-parse', '--verify', 'HEAD']))
    const raw = fields(await git($, ['diff', '--raw', '--no-abbrev', '--no-renames', '-z', 'HEAD', '--']))
    const changes: { path: string; meta: string; hash?: string }[] = []
    for (let i = 0; i < raw.length; i += 2) {
      const meta = raw[i]!
      const path = raw[i + 1]
      if (!path || !/ [ADMT]$/.test(meta)) return null
      changes.push({ path, meta })
    }
    // AEL creates .ael/.gen on demand from the CLI's built-in schema.
    const excludeAelCache = ':(top,exclude).ael/.gen/**'
    const others = fields(await git($, ['ls-files', '--others', '--exclude-standard', '-z', '--', excludeAelCache]))
    // AEL と Lean の設定がローカル専用でも、結果はその内容に依存する。
    const localSpecs = fields(await git($, ['ls-files', '--others', '-z', '--', ...SPEC_FILES, excludeAelCache]))
    for (const path of new Set([...others, ...localSpecs])) {
      changes.push({ path, meta: '?' })
    }
    const files = changes.filter(c => !c.meta.endsWith(' D'))
    if (files.length > 500) return null
    if (files.length) {
      const hashes = (await git($, ['hash-object', '--no-filters', '--', ...files.map(c => c.path)])).trim().split('\n')
      if (hashes.length !== files.length) return null
      files.forEach((c, i) => { c.hash = oid(hashes[i]!) })
    }
    const specs = fields(await git($, ['ls-tree', '-rz', 'HEAD', '--', ...SPEC_FILES]))
    const lean = fields(await git($, ['ls-files', '--stage', '-z', '--', '*.lean', 'lean-toolchain', 'lakefile.toml']))
    const changedSpecs = changes.filter(c => /(^|\/)(\.ael\/|\.claude\/lean-(?:spec|diff)\.json$|lean-toolchain$|lakefile\.toml$)|\.lean$/.test(c.path))
    const digest = async (data: unknown) => oid(await git($, ['hash-object', '--stdin'], JSON.stringify(data)))
    const staged = fields(await git($, ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z', 'HEAD', '--']))
    const codeHash = await digest([head, staged, changes])
    const specHash = await digest([specs, lean, changedSpecs])
    return { codeHash, specHash, fingerprint: `${codeHash}:${specHash}`, head, untracked: changes.filter(c => c.meta === '?').map(c => c.path) }
  } catch {
    return null
  }
}

export type Evidence = {
  goalId: string
  taskId: string
  conditionId: string
  conditionRevision: number
  argv: string[]
  baseline: boolean
  startedAt: string
  endedAt: string
  outcome: 'passed' | 'failed' | 'timeout' | 'error' | 'changed'
  exitCode: number | null
  codeHash: string | null
  specHash: string | null
}

async function evidencePath($: any, goal: GoalState) {
  return `${await goalDir($)}/${goal.id}.verification.json`
}

export async function readEvidence($: any, goal: GoalState): Promise<Evidence[]> {
  const path = await evidencePath($, goal)
  if (!(await $.fs.exists(path))) return []
  try {
    const data = JSON.parse(await $.fs.read(path))
    if (data?.schema === 1 && Array.isArray(data.runs) && data.runs.every((e: unknown) => e && typeof e === 'object')) return data.runs
  } catch { /* ファイルの本文や JSON の抜粋は診断に含めない。 */ }
  throw new Error('検証記録が読めません。退避して verify_run を再実行してください')
}

const matches = (goal: GoalState, c: Condition, e: Evidence) =>
  e.goalId === goal.id && e.taskId === c.taskId && e.conditionId === c.id &&
  e.conditionRevision === goal.conditionRevision && JSON.stringify(e.argv) === JSON.stringify(c.argv)

// 同じプロセス内の保存を直列化する。別プロセスとの間は、保存直前の読み直しで取りこぼしを狭める。
const QUEUES = Symbol.for('utakata-cc-mod.goal-state.evidence-queues')
const queues: Map<string, Promise<unknown>> =
  ((globalThis as { [key: symbol]: Map<string, Promise<unknown>> | undefined })[QUEUES] ??= new Map())
function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn)
  queues.set(key, run.catch(() => undefined))
  return run
}

/**
 * 以前の成功を実行前に無効化する。中断や保存失敗を成功として扱わない。
 * 保存のたびにファイルを読み直し、この呼び出しが扱う条件の記録だけを置き換える。
 * 並行して実行された別の条件の失敗を、開始時に読んだ古い成功で上書きしない (#73)。
 */
export async function runConditions($: any, goal: GoalState, opts: { id?: string; baseline?: boolean; timeoutMs?: number } = {}) {
  const targets = goal.conditions.filter(c => opts.id === undefined || c.id === opts.id)
  if (!targets.length) throw new Error('検証条件が未登録です。checkpoint で条件を登録してください')
  const path = await evidencePath($, goal)
  // 同じ Goal の検証は 1 回ずつ実行する。先に始めた実行の成功が、後の実行の失敗を上書きしないようにする。
  return locked(`run:${path}`, () => runTargets($, goal, opts, targets, path))
}

async function runTargets($: any, goal: GoalState, opts: { baseline?: boolean; timeoutMs?: number }, targets: Condition[], path: string) {
  const owned = (e: Evidence) => targets.some(c => c.id === e.conditionId) && (!e.baseline || opts.baseline === true)
  const mine: Evidence[] = []
  let runs: Evidence[] = []
  // 実行の世代。後から始まった実行 (別プロセスを含む) の記録は、この実行の古い結果で置き換えない。
  const generation = new Date(await $.clock.now()).toISOString()
  const key = (e: Evidence) => `${e.conditionId}|${e.baseline}|${e.startedAt}`
  const newer = (e: Evidence) => owned(e) && e.startedAt > generation && !mine.some(m => key(m) === key(e))
  const save = () => locked(path, async () => {
    const current = (await readEvidence($, goal)).filter(e => goal.conditions.some(c => matches(goal, c, e)))
    const kept = current.filter(e => !owned(e) || newer(e))
    const superseded = (m: Evidence) => kept.some(e => newer(e) && e.conditionId === m.conditionId && e.baseline === m.baseline)
    runs = [...kept, ...mine.filter(m => !superseded(m))]
    const text = JSON.stringify({ schema: 1, runs })
    await $.fs.write(path, text)
    if (await $.fs.read(path) !== text) throw new Error('検証記録を保存できません。再実行してください')
  })
  await save()
  const timeoutMs = opts.timeoutMs ?? 300_000
  for (const c of targets) {
    const before = await snapshot($)
    const start = await $.clock.now()
    let outcome: Evidence['outcome']
    let exitCode: number | null = null
    try {
      const result = await $.process.run(c.argv, { cwd: await $.session.root(), stdin: '', timeoutMs })
      exitCode = result.exitCode
      outcome = exitCode === 0 ? 'passed' : 'failed'
      if (isAelCheck(c.argv) && [126, 127].includes(result.exitCode)) outcome = 'error'
    } catch (err) {
      outcome = /time.?d? ?out/i.test(String(err)) ? 'timeout' : 'error'
    }
    const end = await $.clock.now()
    if (end - start >= timeoutMs) outcome = 'timeout'
    const after = await snapshot($)
    if (outcome === 'passed' && before && after && before.fingerprint !== after.fingerprint) outcome = 'changed'
    mine.push({
      goalId: goal.id, taskId: c.taskId, conditionId: c.id, conditionRevision: goal.conditionRevision, argv: c.argv,
      baseline: opts.baseline === true, startedAt: new Date(start).toISOString(), endedAt: new Date(end).toISOString(),
      outcome, exitCode, codeHash: before && after ? after.codeHash : null, specHash: before && after ? after.specHash : null,
    })
    await save()
  }
  return runs
}

function verdict(goal: GoalState, c: Condition, runs: Evidence[], now: Snapshot | null) {
  const records = runs.filter(e => matches(goal, c, e))
  const last = records.filter(e => e.baseline === false)
  if (!last.length) return runs.some(e => e.conditionId === c.id && !e.baseline) ? '条件変更・証跡不一致' : '未実行'
  const e = last[0]!
  if (last.length !== 1 || !(Date.parse(e.endedAt) >= Date.parse(e.startedAt))) return '不正な証跡'
  if (e.outcome === 'timeout') return 'タイムアウト'
  if (e.outcome === 'changed') return '実行中の再変更'
  if (e.outcome === 'error') return '実行不能'
  if (e.outcome !== 'passed' || e.exitCode !== 0) {
    return records.some(b => b.baseline && b.outcome === 'failed' && b.exitCode === e.exitCode) ? '既存の失敗' : '失敗'
  }
  if (!now || !e.codeHash || !e.specHash) return 'Git 取得不能'
  return e.codeHash === now.codeHash && e.specHash === now.specHash ? '成功' : '再変更・再検証が必要'
}

async function layerBlock($: any, goal: GoalState) {
  for (const layer of goal.layers) {
    try {
      if (!layer.verified || oid(await git($, ['rev-parse', '--verify', `refs/heads/${layer.branch}`])) !== layer.head) {
        return `層 ${layer.id} が未検証または変更済み`
      }
      await git($, ['merge-base', '--is-ancestor', layer.head, 'HEAD'])
    } catch {
      return `層 ${layer.id} の統合を確認できません`
    }
  }
}

/** taskId 指定時は、そのタスクの証跡だけを照合する。完了遷移は呼び出し元が行う。 */
export async function goalGate($: any, goal: GoalState, taskId?: string) {
  const now = await snapshot($)
  const runs = await readEvidence($, goal)
  const conditions = goal.conditions.filter(c => taskId === undefined || c.taskId === taskId)
  const results = conditions.map(c => ({ id: c.id, required: c.required, verdict: verdict(goal, c, runs, now) }))
  const blocks: string[] = []
  if (!conditions.some(c => c.required)) blocks.push('必須条件が未登録')
  if (!now) blocks.push('Git 取得不能')
  for (const r of results) if (r.required && r.verdict !== '成功') blocks.push(`${r.id}: ${r.verdict}`)
  if (taskId === undefined) {
    if (goal.tasks.some(t => t.status !== 'done')) blocks.push('未完了のタスクあり')
    if (goal.workspaceTasks.some(t => t.state !== 'verified')) blocks.push('未検証の worktree あり')
    const stack = await layerBlock($, goal)
    if (stack) blocks.push(stack)
    if (await aelRequired($, goal.reviewBase) && !conditions.some(c => c.required && isAelCheck(c.argv))) {
      blocks.push('必須条件 ael check が未登録')
    }
    if (now) {
      const review = await reviewBlock($, goal, now, runs)
      if (review) blocks.push(review)
    }
  }
  return {
    ok: blocks.length === 0, reason: blocks.join('、') || '必須条件が現在の差分で成功',
    codeHash: now?.codeHash ?? null, specHash: now?.specHash ?? null, results,
  }
}
