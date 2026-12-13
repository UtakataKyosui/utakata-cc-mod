import { describe, expect, test } from 'bun:test'
import { selected } from './index'

const env = (vars: Record<string, string>) => ({ env: { get: async (key: string) => vars[key] } })
const gemini = env({ UTAKATA_ROUTER: 'gemini', UTAKATA_EGRESS: 'gemini' })
const ask = (prompt: string) => selected(gemini, 'gemini', { description: 'task', prompt })

describe('System One の外部送信判定', () => {
  test('秘密値が無ければ明示した送信先だけに送る', async () => {
    expect(await ask('README の誤字を直して')).toBe(true)
    expect(await selected(env({ UTAKATA_ROUTER: 'gemini' }), 'gemini', { description: 'task', prompt: 'x' })).toBe(false)
    expect(await selected(gemini, 'workers', { description: 'task', prompt: 'x' })).toBe(false)
  })

  test('外部ルーターにループバック URL を渡しても送信許可を省略できない', async () => {
    expect(await selected(env({ UTAKATA_ROUTER: 'gemini' }), 'gemini', { description: 'task', prompt: 'x' }, 'http://localhost')).toBe(false)
    expect(await selected(env({ UTAKATA_ROUTER: 'ollama' }), 'ollama', { description: 'task', prompt: 'x' }, 'http://localhost.example.org')).toBe(false)
  })

  test.each([
    ['Google API キー', 'key AIza' + 'A'.repeat(35)],
    // 秘密値スキャナーに本物と誤認されないよう、ダミー値は実行時に組み立てる。
    ['Bearer トークン', ['curl -H "Authorization', 'Bearer', 'x'.repeat(20) + '"'].join(' ')],
    ['GitLab トークン', 'glpat-' + 'a'.repeat(20)],
    ['npm トークン', 'npm_' + 'a'.repeat(36)],
    ['Slack 更新トークン', 'xoxe-1-' + 'a'.repeat(20)],
    ['GitHub トークン', 'ghp_' + 'a'.repeat(36)],
    ['秘密鍵', '-----BEGIN RSA PRIVATE KEY-----'],
    ['JSON のパスワード', `{"password":"${'x'.repeat(12)}"}`],
    ['JSON の API キー', "{'api_key': 'abcdef123456'}"],
    ['YAML の secret', 'client_secret: abcdef'],
  ])('%s を含む依頼は外部へ送らない', async (_name, prompt) => {
    expect(await ask(prompt)).toBe(false)
  })
})
