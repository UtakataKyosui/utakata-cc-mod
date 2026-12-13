// Compare two JSON-lines adapters on the same reproducible sequence of natural numbers.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseManifest } from '../plugins/lean-spec/hooks/policy'

export function samples(seed: number, boundaries: number[], count: number) {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff || !Array.isArray(boundaries) || !boundaries.length ||
      boundaries.length > 1000 || boundaries.some(n => !Number.isSafeInteger(n) || n < 0) ||
      !Number.isInteger(count) || count < 1 || count > 10000) throw new Error('seed、境界値、生成件数を確認してください')
  let state = seed
  return [...boundaries, ...Array.from({ length: count }, () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return state
  })]
}

export function compare(inputs: number[], lean: string, implementation: string) {
  const parse = (s: string) => {
    const lines = s.trim().split(/\r?\n/)
    if (lines.length !== inputs.length) throw new Error('出力件数が入力件数と一致しません')
    return lines.map(l => {
      const value = JSON.parse(l)
      if (!(typeof value === 'boolean' || typeof value === 'string' || Number.isSafeInteger(value)))
        throw new Error('出力は真偽値、安全な整数、文字列に限定します')
      return value
    })
  }
  const a = parse(lean), b = parse(implementation)
  const i = inputs.findIndex((_, i) => !isDeepStrictEqual(a[i], b[i]))
  return i < 0 ? null : { index: i, input: inputs[i], expected: a[i], actual: b[i] }
}

/** Lean プロジェクトの .lean ファイル。ビルド成果物と依存は含めない。 */
function leanSources(dir: string, depth = 0): string[] {
  if (depth > 12) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap(d =>
    d.name === '.lake' || d.name === '.git' || d.isSymbolicLink() ? [] :
      d.isDirectory() ? leanSources(resolve(dir, d.name), depth + 1) : d.name.endsWith('.lean') ? [resolve(dir, d.name)] : [])
}

export function runDiff(id: string, root = process.cwd()) {
  const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
  const raw = read('.claude/lean-spec.json')
  const { manifest, error } = parseManifest(raw)
  const spec = manifest?.specs.find(s => s.id === id)
  if (!manifest || !spec) throw new Error(error ?? '仕様IDがありません')
  const mapping = JSON.parse(read('.claude/lean-diff.json'))
  const entry = Object.hasOwn(mapping, id) ? mapping[id] : null
  const safePath = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9_][\w./-]*$/.test(s) && !s.split('/').includes('..')
  if (!entry || !safePath(entry.adapter) || !safePath(entry.source) ||
    !spec.covers.some(p => p === entry.source || (p.endsWith('/') && entry.source.startsWith(p))) ||
    !statSync(resolve(root, entry.source)).isFile() || !/^[\w.]+$/.test(entry.definition ?? '') ||
    !/^[\w.]+$/.test(entry.symbol ?? '') || !/^[a-zA-Z][\w-]*$/.test(entry.target ?? '') ||
    !spec.theorems.includes(entry.safety) || !spec.theorems.includes(entry.capability) || entry.safety === entry.capability)
    throw new Error('関数・Lean定義・安全性/能力定理・アダプターの対応が不正です')
  // 対応先が消えていたら、アダプターが同じ出力を返しても実行不能にする。
  if (!new RegExp(`(^|[^\\w$])${entry.symbol.split('.').pop()}([^\\w$]|$)`).test(read(entry.source)))
    throw new Error(`${entry.symbol} が ${entry.source} に見つかりません`)
  const project = resolve(root, manifest.project)
  const leanText = leanSources(project).map(f => readFileSync(f, 'utf8')).join('\n')
  const declared = (kinds: string, name: string) =>
    new RegExp(`(^|\\s)(?:${kinds})\\s+(?:[\\w.]+\\.)?${name.split('.').pop()!.replace(/\./g, '\\.')}(?![\\w.'])`, 'm').test(leanText)
  if (!declared('def|abbrev|structure|inductive|instance', entry.definition)) throw new Error(`Lean 定義 ${entry.definition} が見つかりません`)
  for (const name of [entry.safety, entry.capability])
    if (!declared('theorem|lemma', name)) throw new Error(`定理 ${name} が Lean のソースに見つかりません`)
  const inputs = samples(entry.seed, entry.boundaries, entry.count)
  const stdin = Buffer.from(inputs.join('\n') + '\n')
  function invoke(cmd: string[], cwd: string) {
    const r = Bun.spawnSync({ cmd, cwd, stdin, timeout: 120000, maxBuffer: 4 * 1024 * 1024 })
    if (!r.success) throw new Error(cmd[0] + ' の起動・実行に失敗: ' + r.stderr.toString().slice(-500))
    return r.stdout.toString()
  }
  invoke(['lake', 'build', entry.target], project)
  const counterexample = compare(inputs, invoke(['lake', 'env', './.lake/build/bin/' + entry.target], project),
    invoke(['bun', 'run', './' + entry.adapter], root))
  return { id, seed: entry.seed, cases: inputs.length, counterexample, scope: '有限入力の差分検査。実装の同値証明は含まない' }
}

if (import.meta.main) {
  try {
    const result = runDiff(process.argv[2] ?? '')
    console.log(JSON.stringify(result))
    if (result.counterexample) process.exitCode = 1
  } catch (err) {
    console.error('lean-diff: 実行不能 ' + String(err))
    process.exitCode = 2
  }
}
