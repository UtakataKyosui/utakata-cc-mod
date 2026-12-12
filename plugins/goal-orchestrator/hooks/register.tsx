import type { Register } from 'claude-code'
import { buildPlaybook, isGoalStatement } from './playbook'
import { runGoalCommand } from './goal-state'

export const register: Register = on => {
  let pendingGoal: string | undefined

  on('command.run', { command: 'goal' }, async ($, e, next) => {
    pendingGoal = undefined
    let ran
    try {
      const { result, goal } = await runGoalCommand($, e.args, async () => (ran = await next(e)))
      if (goal) {
        pendingGoal = goal.objective
        $.ui.toast(`goal-orchestrator: ${goal.id} の手順を有効にした`)
      }
      return result
    } catch (err) {
      if (isGoalStatement(e.args)) pendingGoal = e.args
      $.ui.toast(`goal-orchestrator: Goal 保存失敗。/checkpoint show で残作業を確認して再試行。 ${String(err)}`)
      return ran ?? next(e)
    }
  })

  on('prompt.submit', ($, e, next) => {
    if (pendingGoal === undefined) return next(e)

    const playbook = buildPlaybook(pendingGoal)
    pendingGoal = undefined

    return next({ ...e, context: [...(e.context ?? []), playbook] })
  })
}
