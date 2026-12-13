import { test, expect } from 'bun:test'
import { samples, compare } from '../scripts/lean-diff'
test('再現可能な境界値と生成入力で実装のみの変異を検出する', () => {
  const xs = samples(42, [0, 1, 100], 32)
  expect(xs).toEqual(samples(42, [0, 1, 100], 32))
  const lean = xs.map(n => n <= 100).join('\n')
  expect(compare(xs, lean, lean)).toBeNull()
  expect(compare(xs, lean, xs.map(n => n < 100).join('\n'))).toEqual({ index: 2, input: 100, expected: true, actual: false })
  expect(() => compare(xs, lean, '')).toThrow()
  expect(() => compare([0], '9007199254740993', '9007199254740992')).toThrow()
  expect(() => samples(1, [], 0)).toThrow()
})

test('対応先の Lean 定義・定理・実装シンボルが消えていたら実行不能にする', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { runDiff } = await import('../scripts/lean-diff')
  const root = mkdtempSync(join(tmpdir(), 'lean-diff-'))
  const put = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  put('.claude/lean-spec.json', JSON.stringify({ project: 'spec', specs: [{
    id: 'limit', feature: '上限', property: '100 以下', module: 'Spec.Limit',
    theorems: ['Spec.Limit.safe', 'Spec.Limit.capable'], covers: ['src/'],
  }] }))
  put('.claude/lean-diff.json', JSON.stringify({ limit: {
    adapter: 'adapter.ts', source: 'src/limit.ts', definition: 'Spec.Limit.allowed', symbol: 'allowed', target: 'limit',
    safety: 'Spec.Limit.safe', capability: 'Spec.Limit.capable', seed: 1, boundaries: [0], count: 1,
  } }))
  put('src/limit.ts', 'export const allowed = (n: number) => n <= 100\n')
  const lean = (body: string) => put('spec/Spec/Limit.lean', `namespace Spec.Limit\n${body}\nend Spec.Limit\n`)
  try {
    lean('def allowed (n : Nat) : Bool := n ≤ 100\ntheorem safe : True := trivial')
    expect(() => runDiff('limit', root)).toThrow('定理 Spec.Limit.capable')
    lean('theorem safe : True := trivial\n@[simp] theorem capable : True := trivial')
    expect(() => runDiff('limit', root)).toThrow('Lean 定義 Spec.Limit.allowed')
    put('src/limit.ts', 'export const other = 1\n')
    expect(() => runDiff('limit', root)).toThrow('allowed が src/limit.ts')
    put('src/limit.ts', 'export const allowed = (n: number) => n <= 100\n')
    lean('def allowed (n : Nat) : Bool := n ≤ 100\ntheorem safe : True := trivial\n@[simp] theorem capable : True := trivial')
    // 対応が揃えば、検査を通って lake の実行に進む
    expect(() => runDiff('limit', root)).toThrow('lake')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
