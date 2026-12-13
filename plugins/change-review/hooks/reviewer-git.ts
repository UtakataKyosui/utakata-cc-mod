// Goal レビュー中のレビュアーに許す git コマンドと、その実行形。

const ALLOWED =
  /^git (diff|show|status|log)((?: (?:HEAD(?:~[0-9]+)?|[a-f0-9]{7,64}|--(?:staged|cached|stat|name-only|oneline|short|no-ext-diff|no-textconv)))*)$/
const SUMMARY_ONLY = new Set(['--stat', '--name-only', '--oneline', '--short'])
const FILTER_KEY = /^filter\.([A-Za-z0-9_.-]+)\.[A-Za-z]+$/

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
  const drivers = new Set<string>()
  for (const key of filterKeys) {
    const m = FILTER_KEY.exec(key)
    if (m === null) return undefined
    drivers.add(m[1]!)
  }
  const config = [
    'core.fsmonitor=false', 'core.hooksPath=/dev/null', 'diff.external=', 'log.showSignature=false',
    ...[...drivers].flatMap(d => [`filter.${d}.clean=`, `filter.${d}.smudge=`, `filter.${d}.process=`, `filter.${d}.required=false`]),
  ]
  const noDrivers = git.sub === 'status' ? [] : ['--no-ext-diff', '--no-textconv']
  const args = git.args.filter(a => !noDrivers.includes(a))
  return ['git', '--no-pager', '--no-optional-locks', ...config.flatMap(c => ['-c', c]), git.sub, ...noDrivers, ...args].join(' ')
}

/** 設定済みの filter ドライバーのキー。読めない・途中で切れたときは undefined。 */
export async function filterKeys($: any): Promise<string[] | undefined> {
  const r = await $.process.run(['git', 'config', '--name-only', '--get-regexp', '^filter\\.'], { cwd: await $.session.root(), stdin: '', timeoutMs: 10_000 })
    .catch(() => undefined)
  if (!r || r.isStdoutTruncated) return undefined
  if (r.exitCode === 1 && !r.stdout.trim()) return []
  if (r.exitCode !== 0) return undefined
  return r.stdout.split('\n').map((l: string) => l.trim()).filter((l: string) => l !== '')
}

/** 外部コマンドを止めた git を argv で実行する。filter 設定を読めなければ undefined。 */
export async function runHardenedGit($: any, git: ReviewerGit) {
  const keys = await filterKeys($)
  const command = keys && hardenedGit(git, keys)
  if (!command) return undefined
  return $.process.run(['sh', '-c', command], { cwd: await $.session.root(), stdin: '', timeoutMs: 30_000 }).catch(() => undefined)
}

const REVISION = /^(?:HEAD(?:~[0-9]+)?|[a-f0-9]{7,64})$/

/**
 * 作業ツリーを含む差分の本文を出力したときだけ「差分を確認した」とみなす (#75)。
 * git status・git log・--stat などの一覧、作業ツリーを含まない git show・git diff A B・--cached、任意ファイルの Read は数えない。
 */
export const showsChanges = (git: ReviewerGit): boolean =>
  git.sub === 'diff' && !git.args.some(a => SUMMARY_ONLY.has(a) || a === '--cached' || a === '--staged') &&
  git.args.filter(a => REVISION.test(a)).length <= 1

/** 見せた差分が空でないこと。空の差分や実行エラーで確認済みにしない。 */
export async function hasChanges($: any, git: ReviewerGit): Promise<boolean> {
  const r = await runHardenedGit($, { sub: 'diff', args: [...git.args.filter(a => REVISION.test(a)), '--quiet'] })
  return r?.exitCode === 1
}

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec|itest)\.[cm]?[jt]sx?$|_test\.(go|py|rs)$|(^|\/)test_[^/]+\.py$/

/** `git diff --name-status -z` の出力から、削除されたテストファイルを取り出す。 */
export function deletedTests(nameStatusZ: string): string[] {
  const parts = nameStatusZ.split('\0')
  const out: string[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] === 'D' && TEST_PATH.test(parts[i + 1]!)) out.push(parts[i + 1]!)
  }
  return out
}
