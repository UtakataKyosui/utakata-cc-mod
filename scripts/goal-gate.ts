import { execFile } from 'node:child_process'
import { access, readFile, writeFile } from 'node:fs/promises'
import { readGoal } from '../shared/goal-state'
import { goalGate, runConditions } from '../shared/goal-state/gate'

/** Bun / CI と Mod が同じローカル状態と検証手順を使うためのアダプター。 */
export function cliHost(root = process.cwd()) {
  return {
    session: { root: async () => root },
    clock: { now: async () => Date.now() },
    env: { get: async (name: string) => process.env[name] },
    fs: {
      exists: async (path: string) => access(path).then(() => true, err => {
        if (err.code === 'ENOENT') return false
        throw err
      }),
      read: (path: string) => readFile(path, 'utf8'),
      write: (path: string, text: string) => writeFile(path, text, { mode: 0o600 }),
    },
    process: {
      run: async ([cmd, ...args]: string[], opts: { timeoutMs?: number; stdin?: string } = {}) =>
        new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
          const child = execFile(cmd!, args, {
            cwd: root, timeout: opts.timeoutMs ?? 30_000, killSignal: 'SIGKILL', encoding: 'utf8',
          }, (err, stdout, stderr) => {
            if (err && typeof err.code !== 'number') return reject(new Error(err.killed ? 'timeout' : '実行不能'))
            resolve({ exitCode: err?.code ?? 0, stdout, stderr })
          })
          child.stdin?.on('error', reject)
          child.stdin?.end(opts.stdin ?? '')
        }),
    },
  }
}

export async function main(args: string[], $ = cliHost()) {
  const [command = 'check', id] = args
  if (!['check', 'run', 'baseline'].includes(command) || args.length > (command === 'check' ? 1 : 2)) {
    throw new Error('使い方: bun run scripts/goal-gate.ts check | run [id] | baseline [id]')
  }
  const goal = await readGoal($)
  if (!goal) throw new Error('Goal が未登録です')
  if (command !== 'check') await runConditions($, goal, { ...(id ? { id } : {}), baseline: command === 'baseline' })
  const current = await readGoal($)
  if (!current || current.id !== goal.id || current.revision !== goal.revision) throw new Error('Goal が変わりました。再確認してください')
  return { goalId: goal.id, ...await goalGate($, current) }
}

if (import.meta.main) {
  try {
    const result = await main(process.argv.slice(2))
    console.log(JSON.stringify(result))
    if (!result.ok) process.exitCode = 1
  } catch (err) {
    console.error(err instanceof Error ? err.message : '検証に失敗しました')
    process.exitCode = 2
  }
}
