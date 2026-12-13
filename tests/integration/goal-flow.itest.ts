import { test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { cliHost, main } from '../../scripts/goal-gate'
import { readGoal, runGoalCommand, updateGoal } from '../../shared/goal-state'
import { withAel } from '../../shared/goal-state/ael'
import { beginReview, finishReview, requireReview } from '../../plugins/change-review/hooks/goal-review'
import { parseReport } from '../../plugins/change-review/hooks/policy'
import { register } from '../../plugins/verification-gate/hooks/ael-contract'

test('実Git・模擬レビュアーで失敗、中断、再開、再検証、完了と再変更を照合する', async () => {
  const root = mkdtempSync(join(tmpdir(), 'goal-flow-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root })
  const put = (text: string) => writeFileSync(join(root, 'feature'), text)
  try {
    git('init', '-q')
    put('broken')
    git('add', 'feature')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')
    mkdirSync(join(root, '.claude/goals'), { recursive: true })
    const $ = cliHost(root)
    await runGoalCommand($, '境界を検証', async () => ({}))
    const goal = (await requireReview($))!
    const task = { id: 't1', title: '修正', deps: [], status: 'running' as const, note: '', artifacts: [], updatedAt: 'now' }
    const conditions = [{ id: 'test', taskId: 't1', argv: ['grep', '-qx', 'fixed', 'feature'], required: true }]
    await updateGoal($, goal, { tasks: [task], conditions, conditionRevision: 1 })
    expect((await main(['run'], $)).ok).toBe(false)
    await runGoalCommand($, 'clear', async () => ({}))
    const fresh = cliHost(root)
    expect(await readGoal(fresh)).toBeUndefined()
    await runGoalCommand(fresh, 'resume', async () => ({}))
    expect((await readGoal(fresh))?.id).toBe(goal.id)
    put('fixed')
    const result = await main(['run'], fresh)
    expect(result.results[0]?.verdict).toBe('成功')
    const ready = await updateGoal(fresh, (await readGoal(fresh))!, { tasks: [{ ...task, status: 'done' }] })
    expect((await main(['check'], fresh)).ok).toBe(false)
    const ticket = await beginReview(fresh, ready)
    await finishReview(fresh, ticket.goal, parseReport('成功した'), false)
    expect((await main(['check'], fresh)).ok).toBe(false)
    const second = await beginReview(fresh, (await readGoal(fresh))!)
    await finishReview(fresh, second.goal, parseReport('確認範囲: feature\n判定: 指摘なし'), false)
    expect((await main(['check'], fresh)).ok).toBe(true)
    await updateGoal(fresh, (await readGoal(fresh))!, { phase: 'done' })
    put('regression')
    expect((await main(['check'], fresh)).ok).toBe(false)
    mkdirSync(join(root, '.ael'))
    writeFileSync(join(root, '.ael/kcl.mod'), 'bad')
    const required = await withAel(fresh, conditions, 't1')
    expect((await withAel(fresh, required, 't1')).length).toBe(2)
    expect((await main(['check'], fresh)).reason).toContain('ael check')
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 30000)

test('契約を編集前に提示し、制約の変更、CLI欠落時も確認なしに編集しない', async () => {
  let hook: any, contract = '禁止依存', code = 0, writes = 0, calls = 0
  const $ = { env: { get: async () => 'required' }, session: { root: async () => '/repo', id: async () => 'session' },
    process: { run: async (argv: string[], options: { cwd: string; stdin: string }) => {
      expect(argv.slice(0, 3)).toEqual(['ael', 'contract', '--json'])
      expect(options).toMatchObject({ cwd: '/repo', stdin: '' })
      calls++
      return { exitCode: code, stdout: JSON.stringify({
        corpus_status: 'complete',
        items: [{ status: 'ok', contract: { kind: 'source', owners: [{ entity: 'component.core' }], forbids: [contract] } }],
      }) }
    } } }
  register(((_name: string, f: any) => { hook = f }) as any, {})
  const edit = () => hook($, { tool: 'Edit', file_path: '/repo/a.ts' }, () => { writes++; return {} })
  expect((await edit()).deny).toContain('禁止依存')
  await edit()
  contract = 'シグネチャ固定'
  expect((await edit()).deny).toContain(contract)
  code = 127
  expect((await edit()).deny).toContain('CLI を起動できません')
  expect(writes).toBe(1)
  const via = (file_path: string) => hook($, { tool: 'Edit', file_path }, () => { writes++; return {} })
  expect((await via('/repo/src/../a.ts')).deny).toContain('CLI を起動できません')
  expect((await via('src/../../repo/a.ts')).deny).toContain('CLI を起動できません')
  await via('/repo/.ael/../.ael/rule.k')
  await via('/repo/../other/a.ts')
  expect(writes).toBe(3)
  expect(calls).toBe(6)
})

test('ignore された lean-diff の対応表の変更で証跡を失効させ、壊れた検証記録でも再開方法を示す', async () => {
  const root = mkdtempSync(join(tmpdir(), 'goal-flow-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root })
  try {
    git('init', '-q')
    writeFileSync(join(root, '.gitignore'), '.claude/\n')
    git('add', '.gitignore')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')
    mkdirSync(join(root, '.claude/goals'), { recursive: true })
    const $ = cliHost(root)
    const { snapshot } = await import('../../shared/goal-state/gate')
    writeFileSync(join(root, '.claude/lean-diff.json'), '{"a":{"seed":1}}')
    const before = await snapshot($)
    writeFileSync(join(root, '.claude/lean-diff.json'), '{"a":{"seed":2}}')
    expect((await snapshot($))?.specHash).not.toBe(before?.specHash)

    const { goalReport } = await import('../../plugins/harness-profile/hooks/goal-report')
    const { goal } = await runGoalCommand($, '再開の案内', async () => ({}))
    writeFileSync(join(root, `.claude/goals/${goal!.id}.verification.json`), '{broken')
    expect(await goalReport($, 'resume')).toContain('/goal resume ' + goal!.id)
    await expect(goalReport($, 'status')).rejects.toThrow('検証記録')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
