import type { GoalState } from './index'

export async function aelRequired($: any): Promise<boolean> {
  if (await $.env.get('UTAKATA_AEL').catch(() => undefined) === 'required') return true
  const root = await $.session.root()
  if (await $.fs.read(root + '/.ael/kcl.mod').then(() => true, () => false)) return true
  // Deleting the tracked manifest must not turn checking off.
  const r = await $.process.run(['git', 'ls-files', '--', '.ael/kcl.mod'], { timeoutMs: 5000 }).catch(() => undefined)
  return r?.exitCode === 0 && !!r.stdout.trim()
}

export async function withAel($: any, conditions: GoalState['conditions'], taskId: string): Promise<GoalState['conditions']> {
  if (!await aelRequired($)) return conditions
  if (conditions.some(c => c.required && c.argv.length === 2 && c.argv[0] === 'ael' && c.argv[1] === 'check')) return conditions
  if (conditions.some(c => c.id === 'ael-check')) throw new Error('ael-check は必須の ael check 用の予約IDです')
  return [...conditions, { id: 'ael-check', taskId, argv: ['ael', 'check'], required: true }]
}
