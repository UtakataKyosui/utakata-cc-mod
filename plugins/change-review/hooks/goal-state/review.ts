import type { Evidence, Snapshot } from './gate'
import { gitOid, type GoalState } from './index'

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec|itest)\.[cm]?[jt]sx?$|_test\.(go|py|rs)$|(^|\/)test_[^/]+\.py$/
const SPEC_PATH = /(^|\/)(\.ael\/|\.claude\/lean-(?:spec|diff)\.json$|lean-toolchain$|lakefile\.(?:toml|lean)$)|\.lean$/
const FILTER_KEY = /^filter\.([A-Za-z0-9_.-]+)\.[A-Za-z]+$/

/** 読み取り専用 Git が外部ドライバーやフックを呼び出さないようにする。 */
export function readonlyGitConfig(filterKeys: readonly string[]): string[] | undefined {
  const drivers = new Set<string>()
  for (const key of filterKeys) {
    const m = FILTER_KEY.exec(key)
    if (!m) return undefined
    drivers.add(m[1]!)
  }
  const config = [
    'core.fsmonitor=false', 'core.hooksPath=/dev/null', 'diff.external=', 'log.showSignature=false',
    ...[...drivers].flatMap(d => [`filter.${d}.clean=`, `filter.${d}.smudge=`, `filter.${d}.process=`, `filter.${d}.required=false`]),
  ]
  return ['--no-pager', '--no-optional-locks', ...config.flatMap(c => ['-c', c])]
}

export async function filterKeys($: any): Promise<string[] | undefined> {
  const r = await $.process.run(['git', 'config', '--name-only', '--get-regexp', '^filter\\.'], {
    cwd: await $.session.root(), stdin: '', timeoutMs: 10_000,
  }).catch(() => undefined)
  if (!r || r.isStdoutTruncated) return undefined
  if (r.exitCode === 1 && !r.stdout.trim()) return []
  if (r.exitCode !== 0) return undefined
  return r.stdout.split('\n').map((l: string) => l.trim()).filter(Boolean)
}

export type ReviewScope = {
  base: string
  tracked: boolean
  protectedPaths: string[]
}

export async function reviewScope($: any, goal: GoalState, source: Snapshot): Promise<ReviewScope> {
  const base = goal.reviewBase ?? source.head
  const keys = await filterKeys($)
  const config = keys && readonlyGitConfig(keys)
  if (!config) throw new Error('Git の filter 設定を確認できません')
  const diff = await $.process.run([
    'git', ...config, 'diff', '--no-ext-diff', '--no-textconv', '--numstat', '--no-renames', '-z', base, '--',
  ], { cwd: await $.session.root(), stdin: '', timeoutMs: 30_000 })
  if (diff.exitCode !== 0 || diff.isStdoutTruncated || diff.stdout.includes('\uFFFD') ||
      (diff.stdout && !diff.stdout.endsWith('\0'))) throw new Error('レビュー対象の差分を取得できません')
  const protectedPaths = new Set(source.untracked.filter(path => SPEC_PATH.test(path)))
  const entries = diff.stdout.split('\0').slice(0, -1)
  for (const entry of entries) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry)
    if (!m) throw new Error('レビュー対象の差分を取得できません')
    const path = m[3]!
    if (SPEC_PATH.test(path) || (TEST_PATH.test(path) && m[2] !== '0')) protectedPaths.add(path)
  }
  return { base, tracked: entries.length > 0, protectedPaths: [...protectedPaths].sort() }
}

export function changeReasons(goal: GoalState, source: Snapshot, scope: ReviewScope) {
  const paths = goal.reviewReasons?.fingerprint === source.fingerprint ? goal.reviewReasons.paths : {}
  return scope.protectedPaths.map(path => ({
    key: 'path:' + path, path, reason: Object.hasOwn(paths, path) ? paths[path] : undefined,
  }))
}

export async function verificationDigest($: any, goal: GoalState, runs: Evidence[]): Promise<string> {
  const stdin = JSON.stringify([goal.conditionRevision, runs.filter(e => e.conditionRevision === goal.conditionRevision)])
  const r = await $.process.run(['git', 'hash-object', '--stdin'], { cwd: await $.session.root(), stdin, timeoutMs: 10_000 })
  const digest = r.stdout.trim()
  if (r.exitCode !== 0 || !gitOid(digest)) throw new Error('レビュー対象の検証記録を照合できません')
  return digest
}

export async function reviewBlock($: any, goal: GoalState, source: Snapshot, runs: Evidence[]): Promise<string | undefined> {
  const r = goal.review
  if (!r) return '独立レビュー未実施: change-review:reviewer によるレビューが必要です'
  if (r.status !== 'passed') {
    return '独立レビュー未完了: ' + r.reason + (r.unresolved && !r.reason.includes(r.unresolved) ? '。' + r.unresolved : '')
  }
  if (source.fingerprint !== r.fingerprint || JSON.stringify(goal.conditions) !== r.conditions) {
    return 'レビュー後にコードまたは受け入れ条件が変更されました。再レビューが必要です。'
  }
  try {
    const scope = await reviewScope($, goal, source)
    if (changeReasons(goal, source, scope).some(c => !c.reason || !r.confirmations?.[c.key]) ||
        goal.conditionChanges?.some(c => !r.confirmations?.['condition:' + c.revision])) {
      return 'テスト・仕様・受け入れ条件の変更理由と独立確認が必要です'
    }
    if (r.verification && r.verification !== await verificationDigest($, goal, runs)) {
      return 'レビュー後に検証記録が変更されました。再レビューが必要です。'
    }
  } catch {
    return 'レビュー対象の差分または検証記録を照合できません'
  }
}
