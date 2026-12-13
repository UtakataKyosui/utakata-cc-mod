import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readGoal, runGoalCommand, updateGoal } from '../../shared/goal-state'
import { goalGate } from '../../shared/goal-state/gate'
import { stackTool } from '../../plugins/stack-pr/hooks/stack'
import { boot } from './harness'

const layers = [
  { id: 'core', branch: 'feature/core', taskIds: ['core'], scope: ['core.txt'], dependsOn: [] },
  { id: 'ui', branch: 'feature/ui', taskIds: ['ui'], scope: ['ui.txt'], dependsOn: ['core'] },
]

// gh は利用可否だけを模擬し、ブランチ・worktree・検証コマンドは一時リポジトリで実行する。
async function fixture(mod: 'stack-pr' | 'workspace-isolation' = 'stack-pr') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'goal-stack-')))
  const root = join(dir, 'repo')
  mkdirSync(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'commit.gpgSign', 'false')
  git('commit', '-qm', 'base', '--allow-empty')
  const base = git('rev-parse', 'HEAD')
  const world = { gh: true, test: true, aelCheck: 0, aelDiff: 0 }
  const host = await boot([
    { name: mod, dir: `${mod}/hooks/register.ts`, options: {
      buildCommand: '["test","-f","core.txt"]', testCommand: '["test","-s","core.txt"]',
      verifyCommand: 'test -s core.txt',
    } },
  ], {
    proc(argv, init: { cwd?: string; stdin?: string } = {}) {
      if (argv[0] === 'gh') return { exitCode: world.gh ? 0 : 127, stdout: '', stderr: '' }
      if (argv[0] === 'ael') return { exitCode: argv[1] === 'diff' ? world.aelDiff : world.aelCheck, stdout: '', stderr: '' }
      if (argv[0] === 'test' && !world.test) return { exitCode: 1, stdout: '', stderr: '' }
      const r = Bun.spawnSync([...argv], { cwd: init.cwd ?? root, stdin: Buffer.from(init.stdin ?? '') })
      return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
    },
  })
  const $ = host.engine!
  $.fs = {
    exists: async (p: string) => existsSync(p),
    read: async (p: string) => readFileSync(p, 'utf8'),
    write: async (p: string, text: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text) },
  }
  $.session.root = async () => root
  const workspace = (name: string) => host.toolCall({ tool: `mcp__workspace-isolation__workspace_${name}`, id: 'core', scope: ['core.txt'] })
  await host.start()
  const start = await runGoalCommand($, '複数層の実装', async () => ({}))
  await updateGoal($, start.goal!, { tasks: layers.map(l => ({
    id: l.id, deps: l.dependsOn, title: l.id, status: 'pending', artifacts: [], note: '', updatedAt: '',
  })) })
  const stack = (name: string, input = {}) => host.toolCall({ tool: `mcp__stack-pr__stack_${name}`, ...input })
  const state = async () => (await readGoal($))!
  const gate = async () => (await goalGate($, await state())).reason
  return { $, host, world, stack, workspace, state, gate, git, root, base }
}

test('小規模は単一ブランチ。gh stack が無くても計画を保持し、上層の先行検証を拒否', async () => {
  const { host, world, stack, state, git, base } = await fixture()
  const beforeStatus = host.procs.length
  expect((await stack('status')).result).toBe('単一ブランチ')
  expect(host.procs).toHaveLength(beforeStatus)
  expect((await stack('plan', { layers: [layers[0]] })).deny).toContain('単一ブランチ')
  expect((await stack('plan', { layers: [layers[0], { ...layers[1], dependsOn: [] }] })).deny).toContain('dependsOn')
  world.gh = false
  expect((await stack('plan', { layers })).deny).toContain('gh stack')
  expect((await state()).layers[0]?.base).toBe(base)
  expect((await stack('verify', { id: 'ui' })).deny).toContain('下層')
  expect(git('branch', '--format=%(refname:short)')).toBe('main')
  expect(host.procs.filter(argv => argv[0] === 'gh')).toEqual([['gh', 'stack', '--help']])
})

test('実ブランチで失敗・再検証・中断再開。下層の更新を完了判定と上層へ反映', async () => {
  const { $, stack, state, gate, git, root, world, host } = await fixture()
  $.env.get = async () => 'required'
  expect((await stack('plan', { layers })).result).toContain('計画')
  for (const layer of layers) {
    git('switch', '-qc', layer.branch)
    writeFileSync(join(root, layer.scope[0]!), layer.id)
    git('add', '--', ...layer.scope)
    git('commit', '-qm', layer.id)
    world.test = false
    expect((await stack('verify', { id: layer.id })).deny).toContain('失敗')
    world.test = true
    expect((await stack('verify', { id: layer.id })).result).toContain('成功')
  }
  expect((await state()).layers.map(l => l.checks?.length)).toEqual([3, 3])
  expect(host.procs.filter(argv => argv[0] === 'ael')).toEqual([['ael', 'check'], ['ael', 'check']])
  expect(await gate()).not.toContain('層')
  await runGoalCommand($, 'clear', async () => ({}))
  git('switch', '-q', 'feature/core')
  writeFileSync(join(root, 'core.txt'), 'changed')
  git('commit', '-qam', 'changed')
  await runGoalCommand($, 'resume', async () => ({}))
  expect(await gate()).toContain('層 core')
  expect((await stack('status')).result).toContain('未検証')
  expect((await state()).layers.map(l => l.verified)).toEqual([false, false])
})

test('Stack は重複する ael check を一度だけ実行し、制約緩和で層を未検証にする', async () => {
  const { $, stack, git, host, root, state, world } = await fixture()
  mkdirSync(join(root, '.ael'))
  writeFileSync(join(root, '.ael/kcl.mod'), '[package]\n')
  git('add', '.ael')
  git('commit', '-qm', 'base spec')
  const base = git('rev-parse', 'HEAD')
  const scoped = [{ ...layers[0], scope: [...layers[0]!.scope, '.ael/**'] }, layers[1]]
  expect((await stack('plan', { layers: scoped, base })).result).toContain('計画')
  git('switch', '-qc', 'feature/core')
  writeFileSync(join(root, 'core.txt'), 'core')
  git('add', 'core.txt')
  git('commit', '-qm', 'core')
  const head = git('rev-parse', 'HEAD')

  const check = JSON.stringify(['ael', 'check'])
  world.aelDiff = 1
  await expect(stackTool($, 'stack_verify', { id: 'core' }, { buildCommand: check, testCommand: check })).rejects.toThrow('ael diff が失敗')
  expect(host.procs.filter(argv => argv[0] === 'ael')).toEqual([
    ['ael', 'check'],
    ['ael', 'diff', '--fail-on-breaking', '--base', base, head],
  ])
  expect((await state()).layers[0]?.verified).toBe(false)

  git('rm', '.ael/kcl.mod')
  git('commit', '-qm', 'remove manifest')
  world.aelCheck = 1
  expect((await stack('verify', { id: 'core' })).deny).toContain('ael check が失敗')
  expect((await state()).layers[0]?.verified).toBe(false)
})

test('Goal の worktree 欠落・範囲外・ユーザー変更を保護し、統合後も検証までは完了させない', async () => {
  const { $, workspace, state, gate, root, git, base } = await fixture('workspace-isolation')
  expect((await workspace('assign')).result).toContain('worktree')
  await stackTool($, 'stack_plan', { layers }, {})
  const task = (await state()).workspaceTasks[0]!
  expect(task.base).toBe(base)
  expect(task.scope).toEqual(['core.txt'])
  expect(task.layerId).toBe('core')
  expect((await workspace('integrate')).deny).toContain('ブランチ')
  git('switch', '-qc', 'feature/core')
  renameSync(task.path, task.path + '-saved')
  expect((await workspace('status')).deny).toContain('見つからない')
  expect((await state()).workspaceTasks[0]?.state).toBe('blocked')
  renameSync(task.path + '-saved', task.path)
  writeFileSync(join(task.path, 'other.txt'), 'task')
  expect((await workspace('integrate')).deny).toContain('out-of-scope')
  renameSync(join(task.path, 'other.txt'), join(task.path, 'core.txt'))
  writeFileSync(join(root, 'core.txt'), 'user')
  expect((await workspace('integrate')).deny).toContain('user-change')
  renameSync(join(root, 'core.txt'), join(root, 'saved.txt'))
  expect((await workspace('integrate')).result).toContain('適用')
  expect(await gate()).toContain('worktree')
  expect((await workspace('verify')).result).toContain('成功')
  expect(await gate()).not.toContain('worktree')
  expect(readFileSync(join(root, 'saved.txt'), 'utf8')).toBe('user')
  expect(git('rev-parse', 'HEAD')).toBe(base)
})

test('trunk に積み直した最下層は、新しい base で再計画すれば検証できる', async () => {
  const { stack, state, git, root } = await fixture()
  expect((await stack('plan', { layers })).result).toContain('計画')
  git('switch', '-qc', 'feature/core')
  writeFileSync(join(root, 'core.txt'), 'core')
  git('add', '--', 'core.txt')
  git('commit', '-qm', 'core')
  git('switch', '-q', 'main')
  writeFileSync(join(root, 'upstream.txt'), 'upstream')
  git('add', '--', 'upstream.txt')
  git('commit', '-qm', 'upstream')
  git('switch', '-q', 'feature/core')
  git('rebase', '-q', 'main')
  expect((await stack('verify', { id: 'core' })).deny).toContain('base')
  expect((await stack('plan', { layers, base: 'main; rm -rf /' })).deny).toContain('base')
  expect((await stack('plan', { layers, base: 'main' })).result).toContain('計画')
  expect((await state()).layers[0]?.base).toBe(git('rev-parse', 'main'))
  expect((await stack('verify', { id: 'core' })).result).toContain('成功')
})

test('worktree を作れなかった割り当ては Goal に残さない', async () => {
  const { workspace, state, gate, git } = await fixture('workspace-isolation')
  git('branch', `ws/${(await state()).id}/core`)
  expect((await workspace('assign')).deny).toContain('worktree を作れない')
  expect((await state()).workspaceTasks).toEqual([])
  expect(await gate()).not.toContain('worktree')
})

test('統合・検証後に worktree を変えたら、追加の変更を取り込むまで完了させない', async () => {
  const { $, workspace, state, gate, git } = await fixture('workspace-isolation')
  expect((await workspace('assign')).result).toContain('worktree')
  await stackTool($, 'stack_plan', { layers }, {})
  const task = (await state()).workspaceTasks[0]!
  git('switch', '-qc', 'feature/core')
  writeFileSync(join(task.path, 'core.txt'), 'task')
  expect((await workspace('integrate')).result).toContain('適用')
  writeFileSync(join(task.path, 'core.txt'), 'task, then more')
  expect((await workspace('verify')).deny).toContain('統合後に worktree が変更された')
  writeFileSync(join(task.path, 'core.txt'), 'task')
  expect((await workspace('verify')).result).toContain('成功')
  expect(await gate()).not.toContain('worktree')
  writeFileSync(join(task.path, 'core.txt'), 'edited after verify')
  expect((await workspace('status')).result).toContain('統合後に worktree が変更された')
  expect((await state()).workspaceTasks[0]?.state).toBe('blocked')
  expect(await gate()).toContain('worktree')
})

test('同じ層の中のタスク依存は dependsOn に書かなくてよい', async () => {
  const { $, stack, state } = await fixture()
  const goal = await state()
  const task = (id: string, deps: string[]) => ({ id, deps, title: id, status: 'pending' as const, artifacts: [], note: '', updatedAt: '' })
  await updateGoal($, goal, { tasks: [task('types', []), task('core', ['types']), task('ui', ['core'])] })
  const plan = [
    { id: 'core', branch: 'feature/core', taskIds: ['core', 'types'], scope: ['core.txt'], dependsOn: [] },
    { id: 'ui', branch: 'feature/ui', taskIds: ['ui'], scope: ['ui.txt'], dependsOn: [] },
  ]
  expect((await stack('plan', { layers: plan })).deny).toContain('dependsOn')
  plan[1]!.dependsOn = ['core']
  expect((await stack('plan', { layers: plan })).result).toContain('計画')
})
