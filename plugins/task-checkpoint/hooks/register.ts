import type { Register } from 'claude-code'
import { clean, goalIndex, readGoal, runGoalCommand, updateGoal, validConditions, type GoalState } from './goal-state'
import { withAel } from './goal-state/ael'
import { GOAL_WRITE_TOOLS, goalWriteDeniedResolved } from './goal-state/guard'
import { goalGate, HOST_LIMIT, snapshot } from './goal-state/gate'
import { reviewScope } from './goal-state/review'
import {
  type Body,
  type Chosen,
  type Config,
  type Finding,
  type Observed,
  type Op,
  GUIDE,
  SLOTS,
  applyOp,
  choose,
  describeIssues,
  emptyBody,
  encode,
  fingerprint,
  isEmptyBody,
  nextSlot,
  pathsOf,
  readConfig,
  reconcile,
  renderLedger,
  resolveDir,
  restoreInterrupted,
} from './policy'

const TOOL = 'checkpoint'
const TOOL_FULL = `mcp__task-checkpoint__${TOOL}`

const TOOL_DESCRIPTION = [
  'ゴール・タスク・依存関係・状態・成果物・検証結果・未解決事項をローカルに保存する。',
  'Compaction や再開のあとはこの内容がシステムプロンプトに載る。秘密値や会話の全文は渡さない。',
  'op: goal / task / artifact / verify / issue / resolve_issue / show / reconcile / conditions / review_reason / complete。',
  '/goal 使用中はタスク登録後に conditions で必須条件を設定する。再設定には変更理由 reason が必要。verify_run の成功後に task を done にし、最後に complete で全体の証跡を照合する。',
  'テスト削除や AEL・Lean 仕様変更は review_reason の path と reason を記録し、独立レビューで確認する。',
  'task は id, title, deps, status, note。running にできるのは依存先がすべて done のとき、done にできるのは verify で pass を記録して成果物が変わっていないときだけ。',
].join('')

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['goal', 'task', 'artifact', 'verify', 'issue', 'resolve_issue', 'show', 'reconcile', 'conditions', 'review_reason', 'complete'] },
    path: { type: 'string', description: 'review_reason の対象。Git が報告したリポジトリルートからの相対パス' },
    reason: { type: 'string' },
    conditions: { type: 'array', items: {
      type: 'object', required: ['id', 'taskId', 'argv', 'required'],
      properties: { id: { type: 'string' }, taskId: { type: 'string' }, argv: { type: 'array', items: { type: 'string' } }, required: { type: 'boolean' } },
    } },
    goal: { type: 'string' },
    id: { type: 'string' },
    title: { type: 'string' },
    deps: { type: 'array', items: { type: 'string' } },
    status: { type: 'string', enum: ['pending', 'running', 'blocked', 'failed', 'needs_recheck', 'done'] },
    note: { type: 'string' },
    paths: { type: 'array', items: { type: 'string' }, description: 'プロジェクトルートからの相対パス' },
    command: { type: 'string', description: '実行した検証コマンド' },
    result: { type: 'string', enum: ['pass', 'fail'] },
    text: { type: 'string' },
    index: { type: 'number' },
  },
  required: ['op'],
}

type Loaded = { chosen: Chosen; body: Body; findings: Finding[]; goal?: GoalState }
type Runtime = { cfg: Config; cache: Loaded | undefined; queue: Promise<unknown> }

// 操作を直列にして、読み書きの競合で保存内容を壊さない
const serial = <T>(rt: Runtime, fn: () => Promise<T>): Promise<T> => {
  const run = rt.queue.then(fn, fn)
  rt.queue = run.catch(() => undefined)
  return run
}

const dirOf = async ($: any, rt: Runtime) => resolveDir(await $.session.root(), rt.cfg.saveDir)
const nowIso = async ($: any) => new Date(await $.clock.now()).toISOString()

async function observe($: any, paths: readonly string[]): Promise<Observed> {
  const root = await $.session.root()
  const out: Observed = {}
  for (const p of paths) out[p] = fingerprint(await $.fs.stat(`${root}/${p}`).catch(() => undefined))
  return out
}

async function revision($: any): Promise<string | undefined> {
  try {
    const r = await $.process.run(['git', 'rev-parse', 'HEAD'])
    return r.exitCode === 0 ? r.stdout.trim() || undefined : undefined
  } catch {
    return undefined
  }
}

async function read($: any, rt: Runtime): Promise<Chosen> {
  const dir = await dirOf($, rt)
  const candidates = []
  for (const slot of SLOTS) {
    candidates.push({ slot, text: (await $.fs.read(`${dir}/${slot}`).catch(() => undefined)) as string | undefined })
  }
  const chosen = choose(candidates)
  // 壊れた面は上書きされる前に退避する
  for (const issue of chosen.issues) {
    const copy = `${dir}/corrupt-${issue.slot}`
    if (!(await $.fs.exists(copy))) {
      const text = candidates.find(c => c.slot === issue.slot)?.text ?? ''
      await $.fs.write(copy, text.slice(0, 65536)).catch(() => undefined)
    }
  }
  return chosen
}

async function write($: any, rt: Runtime, chosen: Chosen, body: Body): Promise<Chosen> {
  if (!chosen.writable) throw new Error('新しいスキーマ版の保存データがあるため書き込まない')
  const dir = await dirOf($, rt)
  if (!(await $.fs.exists(`${dir}/.gitignore`))) await $.fs.write(`${dir}/.gitignore`, '*\n')
  const seq = chosen.seq + 1
  const slot = nextSlot(chosen.slot)
  await $.fs.write(`${dir}/${slot}`, encode(body, seq, await nowIso($)))
  const back = choose([{ slot, text: await $.fs.read(`${dir}/${slot}`).catch(() => undefined) }])
  if (back.body === undefined || back.seq !== seq) throw new Error(`${slot} の書き込みを読み戻して確認できなかった`)
  return { ...chosen, body, seq, slot, issues: chosen.issues.filter(i => i.slot !== slot) }
}

// /goal の台帳は共通状態にだけ保存する。未設定時は従来の二面保存を使う。
async function current($: any, rt: Runtime): Promise<Loaded> {
  const goal = await readGoal($)
  if (!goal) {
    const chosen = await read($, rt)
    return { chosen, body: chosen.body ?? emptyBody(), findings: [] }
  }
  const body = { goal: goal.objective, tasks: goal.tasks, issues: goal.issues }
  return { chosen: { ...choose([]), seq: goal.revision, body }, body, findings: [], goal }
}

async function persist($: any, rt: Runtime, cur: Loaded, body: Body) {
  if (cur.goal) {
    cur.goal = await updateGoal($, cur.goal, { tasks: body.tasks, issues: body.issues, phase: 'implementing' })
    cur.chosen.seq = cur.goal.revision
  } else {
    cur.chosen = await write($, rt, cur.chosen, body)
  }
  cur.body = body
  rt.cache = cur
}

// 保存内容を読み、中断を再確認へ戻し、実ファイルと照合して、変化があれば保存する
function recover($: any, rt: Runtime): Promise<Loaded> {
  return serial(rt, async () => {
    const cur = await current($, rt)
    const restored = restoreInterrupted(cur.body, await nowIso($))
    const observed = await observe($, pathsOf(restored, { op: 'reset' }))
    const rec = reconcile(restored, observed, await revision($), await nowIso($))
    if (cur.chosen.body !== undefined && cur.chosen.writable && JSON.stringify(rec.body) !== JSON.stringify(cur.body)) {
      await persist($, rt, cur, rec.body)
    }
    if (cur.goal?.phase === 'done' && !(await goalGate($, cur.goal)).ok) {
      cur.goal = await updateGoal($, cur.goal, { phase: 'verifying' })
    }
    rt.cache = { ...cur, body: rec.body, findings: rec.findings }
    return rt.cache
  })
}

async function loaded($: any, rt: Runtime) {
  const cur = await current($, rt)
  if (cur.goal?.id === rt.cache?.goal?.id) cur.findings = rt.cache?.findings ?? []
  return cur
}

function commit($: any, rt: Runtime, op: Op): Promise<string> {
  return serial(rt, async () => {
    const cur = await loaded($, rt)
    if (cur.goal && (op.op === 'goal' || op.op === 'reset')) return 'Goal の切替は /goal <文> または /goal clear を使用する'
    if (cur.goal && op.op === 'verify') return 'Goal では自己申告を記録できない。verify_run で実行する'
    const observed = await observe($, pathsOf(cur.body, op))
    const ctx = { now: await nowIso($), observed, rev: await revision($) }
    if (cur.goal && op.op === 'task' && op.status === 'done') {
      const gate = await goalGate($, cur.goal, op.id)
      if (!gate.ok) return `完了にできない。残作業: ${gate.reason}。verify_run で再検証する。\n${HOST_LIMIT}`
      const verified = applyOp(cur.body, { op: 'verify', id: op.id, command: 'verify_run', result: 'pass' }, ctx)
      if (!verified.ok) return verified.error
      cur.body = verified.body
    }
    const applied = applyOp(cur.body, op, ctx)
    if (!applied.ok) return applied.error
    await persist($, rt, cur, applied.body)
    return applied.message
  })
}

const diagnosis = (l: Loaded) => describeIssues(l.chosen.issues, l.chosen.writable)

function show(l: Loaded): string {
  const parts = [isEmptyBody(l.body) ? '保存された状態はない' : renderLedger(l.body, l.findings, 100)]
  if (l.goal) parts.unshift(summary(l.goal))
  const d = diagnosis(l)
  if (d.length > 0) parts.push(`診断:\n${d.join('\n')}`)
  return parts.join('\n')
}

function summary(goal: GoalState) {
  const conditions = goal.conditions.map(c => `${c.id} (${c.taskId}, ${c.required ? '必須' : '任意'})`).join(', ')
  const review = goal.review ? `\n独立レビュー ${goal.review.attempts} 回 / ${goal.review.status}: ${goal.review.reason}` : ''
  const unresolved = goal.review?.unresolved
  return `Goal ${goal.id} / ${goal.phase} / 条件 v${goal.conditionRevision}: ${conditions || '未登録'}${review}${unresolved && !review.includes(unresolved) ? '\n' + unresolved : ''}`
}

async function setConditions($: any, raw: unknown, reason: unknown) {
  const goal = await readGoal($)
  if (!goal) return '/goal で目的を設定する'
  if (!validConditions(raw, goal.tasks) || !raw.length) return '条件が不正。タスク登録後、重複のない id, taskId, 秘密値を含まない argv, required を指定する'
  const conditions = await withAel($, raw.map(({ id, taskId, argv, required }) => ({ id, taskId, argv, required })), raw[0]!.taskId, goal.reviewBase)
  if (!conditions.some(c => c.required)) return '必須条件が必要'
  if (JSON.stringify(conditions) === JSON.stringify(goal.conditions)) return '条件は変更されていない'
  const note = typeof reason === 'string' ? clean(reason, 300) : ''
  const changed = goal.conditions.length > 0
  if (changed && !note) return '受け入れ条件の変更には reason で理由を記録する'
  const conditionRevision = goal.conditionRevision + 1
  const saved = await updateGoal($, goal, {
    conditions, conditionRevision, phase: 'implementing',
    tasks: goal.tasks.map(t => t.status === 'done' ? { ...t, status: 'needs_recheck' } : t),
    ...(changed ? {
      conditionChanges: [...(goal.conditionChanges ?? []), { revision: conditionRevision, before: goal.conditions, after: conditions, reason: note }],
      review: { ...goal.review, fingerprint: '', conditions: JSON.stringify(conditions), status: 'pending' as const, attempts: goal.review?.attempts ?? 0, reason: '受け入れ条件が変更された', confirmations: undefined },
    } : {}),
  })
  return `${summary(saved)}。verify_run で検証する${changed ? '。変更理由の独立レビューが必要' : ''}`
}

async function recordReviewReason($: any, path: unknown, reason: unknown) {
  const goal = await readGoal($)
  if (!goal) return '/goal で目的を設定する'
  const source = await snapshot($)
  if (!source) return 'Git の差分を取得できません'
  const scope = await reviewScope($, goal, source)
  const note = typeof reason === 'string' ? clean(reason, 300) : ''
  if (typeof path !== 'string' || !scope.protectedPaths.includes(path) || !note) {
    return 'review_reason は変更パスと理由が必要: ' + JSON.stringify(scope.protectedPaths)
  }
  const paths = goal.reviewReasons?.fingerprint === source.fingerprint ? goal.reviewReasons.paths : {}
  if (paths[path] === note) return '変更理由は記録済み'
  await updateGoal($, goal, {
    phase: 'verifying', reviewReasons: { fingerprint: source.fingerprint, paths: { ...paths, [path]: note } },
    ...(goal.review ? { review: { ...goal.review, status: 'pending', reason: '変更理由が更新された', confirmations: undefined } } : {}),
  })
  return '現在の差分に変更理由を記録した。独立レビューで確認する'
}

async function complete($: any) {
  const goal = await readGoal($)
  if (!goal) return '/goal で目的を設定する'
  const gate = await goalGate($, goal)
  await updateGoal($, goal, { phase: gate.ok ? 'done' : 'verifying' })
  return `${goal.id} ${gate.ok ? '完了' : '未達成。残作業'}: ${gate.reason}\n${HOST_LIMIT}`
}

async function safely(fn: () => Promise<string>): Promise<string> {
  try {
    return await fn()
  } catch (err) {
    return `task-checkpoint: 失敗した (${String(err)})`
  }
}

async function runTool($: any, rt: Runtime, input: Record<string, any>): Promise<string> {
  switch (input.op) {
    case 'conditions':
      return serial(rt, () => setConditions($, input.conditions, input.reason))
    case 'review_reason':
      return serial(rt, () => recordReviewReason($, input.path, input.reason))
    case 'complete':
      return serial(rt, () => complete($))
    case 'show':
      return show(await loaded($, rt))
    case 'reconcile':
      return show(await recover($, rt))
    case 'goal':
      return commit($, rt, { op: 'goal', goal: String(input.goal ?? '') })
    case 'task':
      return commit($, rt, { op: 'task', id: String(input.id ?? ''), title: input.title, deps: input.deps, status: input.status, note: input.note })
    case 'artifact':
      return commit($, rt, { op: 'artifact', id: String(input.id ?? ''), paths: Array.isArray(input.paths) ? input.paths.map(String) : [] })
    case 'verify':
      return commit($, rt, { op: 'verify', id: String(input.id ?? ''), command: String(input.command ?? ''), result: input.result })
    case 'issue':
      return commit($, rt, { op: 'issue', text: String(input.text ?? '') })
    case 'resolve_issue':
      return commit($, rt, { op: 'resolve_issue', index: Number(input.index) })
    default:
      return 'op は goal / task / artifact / verify / issue / resolve_issue / show / reconcile / conditions / review_reason / complete のいずれか'
  }
}

async function runCommand($: any, rt: Runtime, args: string): Promise<string> {
  const [sub = 'show', ...rest] = args.trim().split(/\s+/)
  switch (sub) {
    case 'history':
      return (await goalIndex($)).history.join('\n') || 'Goal 履歴なし'
    case 'show':
    case '':
      return show(await loaded($, rt))
    case 'reconcile':
      return show(await recover($, rt))
    case 'diagnose': {
      const l = await loaded($, rt)
      const d = diagnosis(l)
      return d.length > 0 ? d.join('\n') : `保存データに問題はない (保存先 ${l.goal ? '.claude/goals' : rt.cfg.saveDir}, 世代 ${l.chosen.seq})`
    }
    case 'goal':
      return commit($, rt, { op: 'goal', goal: rest.join(' ') })
    case 'reset':
      return commit($, rt, { op: 'reset' })
    default:
      return '使い方: /checkpoint [show|history|reconcile|diagnose|goal <文>|reset]'
  }
}

export const register: Register = (on, options) => {
  // Goal の状態と検証記録をツールで直接書かせない (#70, #71)
  on('tool.call', { tool: GOAL_WRITE_TOOLS }, async ($, e, next) => {
    const deny = await goalWriteDeniedResolved($, e as unknown as Record<string, unknown>)
    return deny === undefined ? next(e) : { deny }
  })
  const rt: Runtime = { cfg: readConfig(options), cache: undefined, queue: Promise.resolve() }

  on('session.start', async ($, e, next) => {
    try {
      await $.tool.register({ name: TOOL, description: TOOL_DESCRIPTION, inputSchema: INPUT_SCHEMA })
      await $.command.register({ name: 'checkpoint', description: 'ゴールとタスクの保存状態を表示・照合する', argumentHint: '[show|history|reconcile|diagnose|goal <文>|reset]' })
      const l = await recover($, rt)
      const attention = l.findings.filter(f => f.kind !== 'rev-changed').length + diagnosis(l).length
      if (attention > 0) $.ui.toast(`task-checkpoint: 要確認が ${attention} 件ある。/checkpoint で確認できる`)
    } catch (err) {
      $.ui.toast(`task-checkpoint: 復元失敗。/checkpoint diagnose で残作業を確認する。${String(err)}`)
    }
    return next(e)
  })

  // Compaction のあとも、毎回のプロンプト構成で保存状態が載る
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    try {
      const l = await loaded($, rt)
      const d = diagnosis(l)
      if (isEmptyBody(l.body) && d.length === 0) return r
      const ledger = isEmptyBody(l.body) ? '' : renderLedger(l.body, l.findings, rt.cfg.maxPromptTasks)
      const text = [GUIDE, l.goal ? summary(l.goal) : '', ledger, d.length > 0 ? `保存データの診断:\n${d.join('\n')}` : ''].filter(Boolean).join('\n\n')
      return { sections: [...r.sections, { id: 'task-checkpoint:ledger', text, scope: 'session' as const }] }
    } catch {
      return r
    }
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    if (e.trigger !== 'precompute' && e.agentId === undefined && r.skip === undefined) {
      await recover($, rt).catch(err => $.ui.toast(`task-checkpoint: 照合失敗。/checkpoint reconcile で再試行。${String(err)}`))
    }
    return r
  })

  on('tool.call', { tool: TOOL_FULL }, async ($, e) => {
    const result = await safely(() => runTool($, rt, e as unknown as Record<string, any>))
    return { result }
  })

  on('command.run', { command: 'checkpoint' }, async ($, e) => ({ text: await safely(() => runCommand($, rt, e.args)) }))

  on('command.run', { command: 'goal' }, async ($, e, next) => {
    let ran
    try {
      const { result, action } = await runGoalCommand($, e.args, async () => (ran = await next(e)))
      if (action === 'resume') await recover($, rt)
      return result
    } catch (err) {
      $.ui.toast(`task-checkpoint: Goal 保存失敗。/checkpoint show で残作業を確認して再試行。${String(err)}`)
      return ran ?? next(e)
    }
  })
}
