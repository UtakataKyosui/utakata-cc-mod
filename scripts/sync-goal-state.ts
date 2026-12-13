// 各 Mod は単体配布されるので、利用するモジュールだけを同梱する。
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')
const SOURCE = join(ROOT, 'shared/goal-state')
export const TARGETS = [
  'goal-orchestrator', 'task-checkpoint', 'execution-budget', 'verification-gate',
  'stack-pr', 'workspace-isolation', 'change-review', 'harness-profile',
]

function bundled(plugin: string) {
  const files = ['index.ts', 'schema.ts']
  if (['task-checkpoint', 'verification-gate', 'change-review', 'harness-profile', 'stack-pr'].includes(plugin)) {
    files.push('ael.ts', 'gate.ts', 'guard.ts', 'review.ts')
  }
  return files
}

export function drift(sync = false): string[] {
  const errors = []
  for (const plugin of TARGETS) {
    const dest = join(ROOT, 'plugins', plugin, 'hooks/goal-state')
    if (sync) mkdirSync(dest, { recursive: true })
    for (const name of bundled(plugin)) {
      const from = join(SOURCE, name)
      const to = join(dest, name)
      if (!existsSync(from)) errors.push(`shared/goal-state/${name} がない`)
      else if (sync) copyFileSync(from, to)
      else if (!existsSync(to) || readFileSync(from, 'utf8') !== readFileSync(to, 'utf8')) errors.push(`${plugin}: ${name} を同期してください`)
    }
  }
  return errors
}

if (import.meta.main) {
  const errors = drift(!process.argv.includes('--check'))
  for (const line of errors) console.error(line)
  if (errors.length) process.exitCode = 1
}
