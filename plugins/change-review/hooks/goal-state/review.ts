import type { GoalState } from './index'

export function reviewBlock(goal: GoalState, fingerprint: string | null): string | undefined {
  const r = goal.review
  // 欄が無いことを合格扱いにしない。change-review を入れていない構成でも完了させない (#72)
  if (!r) return '独立レビュー未実施: change-review:reviewer によるレビューが必要です'
  if (r.status !== 'passed') return '独立レビュー未完了: ' + r.reason
  if (!fingerprint || fingerprint !== r.fingerprint || JSON.stringify(goal.conditions) !== r.conditions)
    return 'レビュー後にコードまたは受け入れ条件が変更されました。再レビューが必要です。'
  return undefined
}
