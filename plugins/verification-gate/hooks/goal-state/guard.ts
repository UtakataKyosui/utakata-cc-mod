// Goal の状態と検証記録は plugin だけが書く。エージェントがツールで直接書くと、
// 検証コマンドを実行せずに証跡を作ったり、レビュー結果を書き換えたりできてしまう (#70, #71)。
// Bash の判定は文字列による推測で、変数展開や別言語経由の書き込みまでは見抜けない。

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/** goalWriteDenied が見るツール。tool.call の matcher に使う。 */
export const GOAL_WRITE_TOOLS = /^(?:Write|Edit|MultiEdit|NotebookEdit|Bash|mcp__.+)$/
const MCP_WRITE = /(write|edit|create|update|delete|remove|move|rename|copy|upload|save|put|patch|append)/i
const BASH_PATH = /\.claude\W{0,3}goals/i
const BASH_PARTS = [/\.claude(?![\w-])/i, /(^|[^\w.-])goals(?![\w-])/i]
// .claude へのリンクを作ると、別名のパスから Goal の状態を書き換えられる。
const BASH_LINK = /(^|[^\w.-])(?:ln|mount|bindfs)(?![\w.-])/i

export const GOAL_WRITE_DENY =
  '.claude/goals は Goal の状態と検証記録の保管場所で、Bash や編集ツールから直接は扱えません。checkpoint・verify_run・verify_status・change-review:reviewer を使ってください。'

/** `..` と `.` を畳み、区切りを / に揃える。相対パスは root から解決する。 */
export function normalize(path: string, root: string): string {
  const joined = (/^([A-Za-z]:)?[\\/]/.test(path) ? path : `${root}/${path}`).replace(/\\/g, '/')
  const out: string[] = []
  for (const part of joined.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return `/${out.join('/')}`
}

const underGoals = (path: string, root: string) => /(^|\/)\.claude\/goals(\/|$)/i.test(normalize(path, root))

const strings = (value: unknown, depth = 0): string[] => {
  if (typeof value === 'string') return [value]
  if (depth > 4 || value === null || typeof value !== 'object') return []
  return Object.values(value).flatMap(v => strings(v, depth + 1))
}

/** .claude/goals への直接の書き込みなら拒否理由を返す。 */
export function goalWriteDenied(root: string, e: { tool?: unknown } & Record<string, unknown>): string | undefined {
  const tool = String(e.tool ?? '')
  if (FILE_TOOLS.has(tool)) {
    const path = e.file_path ?? e.notebook_path ?? e.path
    return typeof path === 'string' && underGoals(path, root) ? GOAL_WRITE_DENY : undefined
  }
  if (tool === 'Bash') {
    const command = String(e.command ?? '')
    return BASH_PATH.test(command) || BASH_PARTS.every(p => p.test(command)) || (BASH_LINK.test(command) && BASH_PARTS[0]!.test(command))
      ? GOAL_WRITE_DENY : undefined
  }
  if (tool.startsWith('mcp__') && MCP_WRITE.test(tool.split('__').pop() ?? '')) {
    return strings(e).some(s => underGoals(s, root) || BASH_PATH.test(s)) ? GOAL_WRITE_DENY : undefined
  }
  return undefined
}

// 既にある最も深い親ディレクトリを実パスに解決し、残りの部分をつなげる。POSIX の sh だけを使う。
const RESOLVE = 'p=$1; rest=; while [ ! -d "$p" ]; do rest="/$(basename -- "$p")$rest"; p=$(dirname -- "$p"); done; cd -P -- "$p" && printf "%s%s" "$(pwd -P)" "$rest"'

/**
 * goalWriteDenied に加え、編集ツールの書き込み先をリンクを解いた実パスでも確かめる。
 * リンク経由で .claude/goals に届く書き込みも拒否する。実パスを確かめられなければ拒否する。
 */
export async function goalWriteDeniedResolved($: any, e: { tool?: unknown } & Record<string, unknown>): Promise<string | undefined> {
  const tool = String(e.tool ?? '')
  if (!FILE_TOOLS.has(tool) && tool !== 'Bash' &&
      !(tool.startsWith('mcp__') && MCP_WRITE.test(tool.split('__').pop() ?? ''))) return undefined
  const root = await $.session.root()
  const deny = goalWriteDenied(root, e)
  if (deny !== undefined || !FILE_TOOLS.has(String(e.tool ?? ''))) return deny
  const path = e.file_path ?? e.notebook_path ?? e.path
  if (typeof path !== 'string') return undefined
  const [real, rootReal] = await Promise.all([normalize(path, root), root].map(p =>
    $.process.run(['sh', '-c', RESOLVE, 'sh', p], { cwd: root, stdin: '', timeoutMs: 10_000 }).catch(() => undefined)))
  if (real?.exitCode !== 0 || rootReal?.exitCode !== 0) return GOAL_WRITE_DENY
  return underGoals(real.stdout, rootReal.stdout) ? GOAL_WRITE_DENY : undefined
}
