import type { GoalState } from './index'

const MANIFEST = '.ael/kcl.mod'

export function isAelCheck(argv: string[]) {
  return argv.length === 2 && argv[0] === 'ael' && argv[1] === 'check'
}

async function gitHasManifest($: any, args: string[], root: string): Promise<boolean> {
  const r = await $.process.run(['git', ...args, '--', MANIFEST], {
    cwd: root, stdin: '', timeoutMs: 5000,
  }).catch(() => undefined)
  return r?.exitCode === 0 && Boolean(r.stdout.trim())
}

export async function aelConfiguredAt($: any, revision: string) {
  return gitHasManifest($, ['ls-tree', '--name-only', revision], await $.session.root())
}

export async function aelRequired($: any, base?: string): Promise<boolean> {
  if (await $.env.get('UTAKATA_AEL').catch(() => undefined) === 'required') return true
  const root = await $.session.root()
  if (await $.fs.read(root + '/' + MANIFEST).then(() => true, () => false)) return true
  // Deleting the tracked manifest, even with the deletion staged, must not turn checking off.
  return await gitHasManifest($, ['ls-files'], root) || await aelConfiguredAt($, 'HEAD')
    || (base !== undefined && await aelConfiguredAt($, base))
}

export async function withAel($: any, conditions: GoalState['conditions'], taskId: string, base?: string): Promise<GoalState['conditions']> {
  if (!await aelRequired($, base)) return conditions
  if (conditions.some(c => c.required && isAelCheck(c.argv))) return conditions
  if (conditions.some(c => c.id === 'ael-check')) throw new Error('ael-check は必須の ael check 用の予約IDです')
  return [...conditions, { id: 'ael-check', taskId, argv: ['ael', 'check'], required: true }]
}
