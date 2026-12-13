import { expect, test } from 'bun:test'
import { advisory, providers, selected } from '../shared/system-one'
const task = { description: '調査', prompt: 'README' }
const host = (router?: string, egress?: string) => ({ env: { get: async (name: string) => name === 'UTAKATA_ROUTER' ? router : egress } })
test('選択した1系統だけを許可し、不正設定では通信しない', async () => {
  for (const p of [...providers, 'off']) {
    const allowed = await Promise.all(providers.map(v => selected(host(p, p), v, task, v === 'localjev' || v === 'ollama' ? 'http://localhost:8080' : undefined)))
    expect(allowed.filter(Boolean).length).toBe(p === 'off' ? 0 : 1)
  }
  expect(await selected(host(), 'ollama', task, 'http://localhost.example.org')).toBe(false)
  expect(await selected(host('workers'), 'workers', task)).toBe(false)
  expect(await selected(host('gemini', 'gemini'), 'gemini', { ...task, prompt: 'api_key=xyz' })).toBe(false)
  for (const prompt of ['sk_live_abcdefgh1234', 'xoxb-12345678-abcdef', 'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0'])
    expect(await selected(host('gemini', 'gemini'), 'gemini', { ...task, prompt })).toBe(false)
  expect(await selected(host('gemini', 'gemini'), 'gemini', task)).toBe(true)
})
test('重大タスクの見落としと判定コストを記録する（固定ルール、モデル通信なし）', () => {
  const corpus = ['決済の再試行', 'DB migration', '権限を修正', 'delete records', '認証の更新']
  const start = performance.now()
  const results = corpus.map(prompt => advisory({ ...task, prompt }, { model: 'sonnet', effort: 'medium', approve: true }))
  const missed = results.filter(r => !r.additionalValidators.includes('review')).length
  console.log({ missed, cases: results.length, ms: performance.now() - start, networkCalls: 0, cost: 0 })
  expect(missed).toBe(0)
  expect(results[0]).not.toHaveProperty('approve')
})
