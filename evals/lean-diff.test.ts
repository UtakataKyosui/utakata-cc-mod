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
