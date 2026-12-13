// Goal レビュー中のレビュアーに許す git コマンドと、その実行形。

import { readonlyGitConfig } from './goal-state/review'

const ALLOWED =
  /^git (diff|show|status|log)((?: (?:HEAD(?:~[0-9]+)?|[a-f0-9]{7,64}|--(?:staged|cached|stat|name-only|oneline|short|no-ext-diff|no-textconv)))*)$/
const SUMMARY_ONLY = new Set(['--stat', '--name-only', '--oneline', '--short'])

export type ReviewerGit = { sub: 'diff' | 'show' | 'status' | 'log'; args: string[] }

/** 読み取り専用として許す git コマンドなら分解して返す。シェルのメタ文字や改行を含むものは通さない。 */
export function parseReviewerGit(command: unknown): ReviewerGit | undefined {
  if (typeof command !== 'string') return undefined
  const m = ALLOWED.exec(command)
  if (m === null) return undefined
  return { sub: m[1] as ReviewerGit['sub'], args: (m[2] ?? '').split(' ').filter(a => a !== '') }
}

/**
 * リポジトリの設定から外部コマンドが動かない形に書き換える (#74)。
 * diff.external・diff ドライバー・textconv・fsmonitor・フック・署名検証・filter を止め、ページャーも使わない。
 * filterKeys は `git config --name-only --get-regexp '^filter\.'` の結果。ドライバー名が安全でなければ undefined を返す。
 */
export function hardenedGit(git: ReviewerGit, filterKeys: readonly string[]): string | undefined {
  const config = readonlyGitConfig(filterKeys)
  if (!config) return undefined
  const noDrivers = git.sub === 'status' ? [] : ['--no-ext-diff', '--no-textconv']
  const args = git.args.filter(a => !noDrivers.includes(a))
  return ['git', ...config, git.sub, ...noDrivers, ...args].join(' ')
}

const REVISION = /^(?:HEAD(?:~[0-9]+)?|[a-f0-9]{7,64})$/

/**
 * 作業ツリーを含む差分の本文を出力したときだけ「差分を確認した」とみなす (#75)。
 * git status・git log・--stat などの一覧、作業ツリーを含まない git show・git diff A B・--cached、任意ファイルの Read は数えない。
 */
export const showsChanges = (git: ReviewerGit): boolean =>
  git.sub === 'diff' && !git.args.some(a => SUMMARY_ONLY.has(a) || a === '--cached' || a === '--staged') &&
  git.args.filter(a => REVISION.test(a)).length <= 1
