import type { Register } from 'claude-code'
import { goalIndex, readGoal, readGoalById, runGoalCommand, updateGoal, type GoalState } from './goal-state'
import {
  type Config,
  type Goal,
  type LogEntry,
  addUsage,
  appendLog,
  countActive,
  decide,
  denyMessage,
  fingerprint,
  formatLog,
  formatStatus,
  formatUsage,
  halt,
  makeLogEntry,
  newGoal,
  parseCommand,
  pruneLog,
  readConfig,
  recordDenied,
  recordEnd,
  recordSpawn,
  resume,
  statusBar,
  stop,
} from './policy'

const GOAL_KEY = 'goal'
const LOG_KEY = 'log'

const HELP = '使い方: /budget [status|stop|resume|reset|log]'

async function load($: any): Promise<{ goal: Goal; state?: GoalState }> {
  const sessionId: string = await $.session.id()
  const state = await readGoal($)
  if (state) {
    const goal = state.budget ?? { ...newGoal(sessionId, await $.clock.now()), id: state.id }
    return { goal, state }
  }
  const saved = (await $.store.get(GOAL_KEY)) as Goal | undefined
  if (saved !== undefined && saved.sessionId === sessionId) return { goal: saved }
  // 別セッションのゴールは引き継がず、直前のものだけ参照用に残す
  if (saved !== undefined) await $.store.set('previous', saved)
  const goal = newGoal(sessionId, await $.clock.now())
  await $.store.set(GOAL_KEY, goal)
  return { goal }
}

/** agentId を起動した Goal を、新しい履歴から順に探す。 */
async function originOf($: any, agentId: string): Promise<GoalState | undefined> {
  const { history } = await goalIndex($)
  for (const id of [...history].reverse().slice(0, 20)) {
    const g = await readGoalById($, id).catch(() => undefined)
    if (g?.budget?.agents.some(a => a.id === agentId)) return g
  }
  return undefined
}

async function save($: any, cfg: Config, goal: Goal, state?: GoalState) {
  if (state) await updateGoal($, state, { budget: goal })
  else await $.store.set(GOAL_KEY, goal)
  $.ui.status(statusBar(goal, cfg))
}

const failure = (err: unknown) => `execution-budget: 予算を確認・保存できない。残作業と起動数を /budget status で確認してから再試行する。${String(err)}`

async function log($: any, cfg: Config, fields: Record<string, unknown>, description?: string) {
  if (cfg.retentionMs === 0) return
  const now: number = await $.clock.now()
  const entry = makeLogEntry(now, fields, cfg.recordDescriptions ? description : undefined)
  const prev = ((await $.store.get(LOG_KEY)) as LogEntry[] | undefined) ?? []
  await $.store.set(LOG_KEY, appendLog(prev, entry, now, cfg.retentionMs))
}

async function active($: any) {
  return countActive(await $.agent.list())
}

async function cost($: any): Promise<number | undefined> {
  try {
    return (await $.session.usage()).cost?.usd
  } catch {
    return undefined
  }
}

export const register: Register = (on, options) => {
  const cfg: Config = readConfig(options)
  let chain: Promise<unknown> = Promise.resolve()
  let reserving = 0
  let reservationId = 0

  // 保存値の読み書きを直列化して、並行する起動で更新が失われないようにする
  const locked = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => undefined)
    return run
  }

  on('command.run', { command: 'goal' }, async ($, e, next) => {
    let ran
    try {
      const { result, action } = await runGoalCommand($, e.args, async () => (ran = await next(e)))
      if (action !== 'ignore') await locked(async () => {
        const { goal, state } = await load($)
        if (state && !state.budget) await save($, cfg, goal, state)
        else $.ui.status(statusBar(goal, cfg))
      })
      return result
    } catch (err) {
      $.ui.toast(failure(err))
      return ran ?? next(e)
    }
  })

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'budget', description: 'SubAgent の実行予算の状況表示・停止・再開 (status|stop|resume|reset|log)' })
    await locked(async () => {
      const { goal, state } = await load($)
      if (state && !state.budget) await save($, cfg, goal, state)
      else $.ui.status(statusBar(goal, cfg))
      const now = await $.clock.now()
      const prev = ((await $.store.get(LOG_KEY)) as LogEntry[] | undefined) ?? []
      await $.store.set(LOG_KEY, pruneLog(prev, now, cfg.retentionMs))
    }).catch(err => $.ui.toast(failure(err)))
    return next(e)
  })

  on('command.run', { command: 'budget' }, ($, e) =>
    locked(async () => {
      const now: number = await $.clock.now()
      let { goal, state } = await load($)
      const cmd = parseCommand(e.args)
      if (cmd === 'help') return { text: HELP }
      if (cmd === 'log') {
        const lines = formatLog(((await $.store.get(LOG_KEY)) as LogEntry[] | undefined) ?? [])
        return { text: lines.length === 0 ? '診断ログはない' : lines.join('\n') }
      }
      if (cmd === 'stop') goal = stop(goal, now)
      if (cmd === 'resume') goal = resume(goal, now)
      if (cmd === 'reset') {
        await $.store.set('previous', goal)
        goal = newGoal(goal.sessionId, now)
        if (state) goal.id = state.id
      }
      if (cmd !== 'status') {
        await save($, cfg, goal, state)
        await log($, cfg, { kind: cmd, goal: goal.id })
      }
      const lines = [...formatStatus(goal, cfg, now, await active($)), ...formatUsage(goal.usage, await cost($))]
      return { text: lines.join('\n') }
    }).catch(err => ({ text: failure(err) })),
  )

  on('agent.spawn', async ($, e, next) => {
    const fp = fingerprint(e.subagentType, e.description, e.prompt)
    const token = `reservation:${++reservationId}`
    const verdict = await locked(async () => {
      const now: number = await $.clock.now()
      let { goal, state } = await load($)
      const act = await active($)
      const d = decide(goal, cfg, now, act + reserving, fp)
      if (d.allow) {
        // next の応答待ちも起動総数と再試行に含める。保存できなければ起動しない。
        goal = recordSpawn(goal, { fp, retry: d.retry, id: token, type: e.subagentType, now, description: e.description }, cfg)
        await save($, cfg, goal, state)
        reserving++
        return { d, goal }
      }
      if (d.halts) {
        goal = halt(goal, d.limit as 'time', now)
        $.ui.toast(`execution-budget: ${d.limit} の上限に達したため新しい起動を止めた`)
      }
      goal = recordDenied(goal, { at: now, type: e.subagentType, limit: d.limit, description: e.description }, cfg)
      await save($, cfg, goal, state)
      await log($, cfg, { kind: 'deny', limit: d.limit, agentType: e.subagentType, goal: goal.id }, e.description)
      return { deny: denyMessage(d.limit, goal, act) }
    }).catch(err => ({ deny: failure(err) }))
    if ('deny' in verdict) return { deny: verdict.deny }

    let started
    try {
      started = await next(e)
    } finally {
      reserving--
    }
    await locked(async () => {
      const { goal, state } = await load($)
      if (goal.id !== verdict.goal.id || !goal.agents.some(a => a.id === token)) return
      if ('deny' in started || started.agentId === undefined) {
        goal.agents = goal.agents.filter(a => a.id !== token)
        goal.spawns--
        if (verdict.d.retry) goal.retries--
        goal.seen[fp] = Math.max(0, (goal.seen[fp] ?? 1) - 1)
        goal.base.spawns = Math.min(goal.spawns, goal.base.spawns)
        goal.base.retries = Math.min(goal.retries, goal.base.retries)
        await save($, cfg, goal, state)
        return
      }
      const { agentId, model } = started
      goal.agents = goal.agents.map(a => a.id === token ? { ...a, id: agentId, model } : a)
      await save($, cfg, goal, state)
      await log($, cfg, { kind: 'spawn', agentId, agentType: e.subagentType, model, requestedModel: e.model, retry: verdict.d.retry, goal: goal.id }, e.description)
    }).catch(err => $.ui.toast(failure(err)))
    return started
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.usage === undefined && e.agentId === undefined) return r
    await locked(async () => {
      let { goal, state } = await load($)
      let inactive = false
      if (e.agentId !== undefined && !goal.agents.some(a => a.id === e.agentId)) {
        // Goal を切り替えた後に終わった SubAgent も、起動元の Goal の予算に記録する。
        const origin = await originOf($, e.agentId)
        if (!origin?.budget) return
        goal = origin.budget
        state = origin
        inactive = true
      }
      if (e.usage !== undefined) {
        goal = { ...goal, usage: addUsage(goal.usage, e.usage) }
        await log($, cfg, { kind: 'usage', agentId: e.agentId, model: e.usage.model, input: e.usage.input_tokens, output: e.usage.output_tokens })
      }
      if (e.agentId !== undefined) {
        goal = recordEnd(goal, e.agentId, e.reason)
        await log($, cfg, { kind: 'turn', agentId: e.agentId, reason: e.reason })
      }
      if (inactive) await updateGoal($, state!, { budget: goal }, { inactive: true })
      else await save($, cfg, goal, state)
    }).catch(err => $.ui.toast(failure(err)))
    return r
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    if (e.trigger !== 'precompute' && r.skip === undefined) {
      await locked(() => log($, cfg, { kind: 'compact', trigger: e.trigger, agentId: e.agentId, tokensBefore: r.tokensBefore, tokensAfter: r.tokensAfter }))
    }
    return r
  })
}
