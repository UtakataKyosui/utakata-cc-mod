import type { GoalState } from './index'

export async function aelRequired($: any): Promise<boolean> {
  if (await $.env.get('UTAKATA_AEL').catch(() => undefined) === 'required') return true
  const root = await $.session.root()
  if (await $.fs.read(root + '/.ael/kcl.mod').then(() => true, () => false)) return true
  // Deleting the tracked manifest, even with the deletion staged, must not turn checking off.
  for (const argv of [['git', 'ls-files', '--', '.ael/kcl.mod'], ['git', 'ls-tree', '--name-only', 'HEAD', '--', '.ael/kcl.mod']]) {
    const r = await $.process.run(argv, { cwd: root, stdin: '', timeoutMs: 5000 }).catch(() => undefined)
    if (r?.exitCode === 0 && r.stdout.trim()) return true
  }
  return false
}

export async function withAel($: any, conditions: GoalState['conditions'], taskId: string): Promise<GoalState['conditions']> {
  if (!await aelRequired($)) return conditions
  if (conditions.some(c => c.required && c.argv.length === 2 && c.argv[0] === 'ael' && c.argv[1] === 'check')) return conditions
  if (conditions.some(c => c.id === 'ael-check')) throw new Error('ael-check は必須の ael check 用の予約IDです')
  return [...conditions, { id: 'ael-check', taskId, argv: ['ael', 'check'], required: true }]
}
