import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliHost, main } from '../../scripts/goal-gate'
import { readGoal, runGoalCommand, updateGoal, type GoalState } from './index'
import { goalGate, readEvidence, runConditions, snapshot } from './gate'
import { reviewScope } from './review'

let dir: string
let host: ReturnType<typeof cliHost>
let goal: GoalState
const write = (path: string, value: string) => writeFileSync(join(dir, path), value)
const task = { id: 't', title: 'unit', deps: [], artifacts: [], status: 'done' as const, note: '', updatedAt: '' }
const unit = { id: 'unit', taskId: 't', required: true, argv: ['cat', 'src.txt'] }

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'goal-gate-'))
  host = cliHost(dir)
  host.env.get = async () => undefined
  mkdirSync(join(dir, '.claude/goals'), { recursive: true })
  const git = async (...args: string[]) => {
    const result = await host.process.run(['git', ...args])
    expect(result.exitCode).toBe(0)
  }
  await git('init', '-q')
  write('src.txt', 'secret-output')
  await git('add', 'src.txt')
  await git('-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'test')
  const started = await runGoalCommand(host, 'goal', async () => ({}))
  goal = await updateGoal(host, started.goal!, { tasks: [task], conditions: [unit], conditionRevision: 1 })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** 現在の差分と条件でレビュー済みにする。レビューそのものは change-review の試験で扱う。 */
const reviewed = async () => {
  const current = (await readGoal(host))!
  const now = (await snapshot(host))!
  const { protectedPaths } = await reviewScope(host, current, now)
  goal = await updateGoal(host, current, {
    reviewReasons: { fingerprint: now.fingerprint, paths: Object.fromEntries(protectedPaths.map(path => [path, '仕様を追加する'])) },
    review: {
      status: 'passed', attempts: 1, conditions: JSON.stringify(current.conditions), fingerprint: now.fingerprint, reason: '指摘なし',
      confirmations: Object.fromEntries(protectedPaths.map(path => ['path:' + path, '仕様の追加を確認した'])),
    },
  })
}

test('CLI と Mod で同じ条件・コード・仕様を照合し、変更前の成功を受理しない', async () => {
  expect((await goalGate(host, { ...goal, conditions: [] })).reason).toContain('未登録')
  expect((await main(['check'], host)).reason).toContain('未実行')
  await reviewed()
  const success = await main(['run'], host)
  expect(success.ok).toBe(true)
  expect((await goalGate(host, goal)).ok).toBe(true)
  const runs = await readEvidence(host, goal)
  expect(runs[0]).toMatchObject({
    goalId: goal.id, taskId: task.id, conditionId: unit.id, argv: unit.argv, exitCode: 0,
    codeHash: success.codeHash, specHash: success.specHash,
  })
  expect(JSON.stringify(runs)).not.toContain('secret-output')
  expect((await goalGate(host, { ...goal, conditionRevision: 2 })).reason).toContain('条件変更')
  expect((await goalGate(host, { ...goal, conditions: [{ ...unit, argv: ['true'] }] })).ok).toBe(false)
  write('src.txt', 'different')
  expect((await main(['check'], host)).reason).toContain('再変更')
  await reviewed()
  expect((await main(['run'], host)).ok).toBe(true)
  write('.gitignore', '.ael/\n')
  mkdirSync(join(dir, '.ael'))
  write('.ael/rule.k', 'v1')
  await reviewed()
  const first = await main(['run'], host)
  expect(first.ok).toBe(true)
  write('.ael/rule.k', 'v2')
  const changed = await main(['check'], host)
  expect(changed.specHash).not.toBe(first.specHash)
  expect(changed.ok).toBe(false)
  write('Proof.lean', 'theorem example')
  expect((await main(['check'], host)).specHash).not.toBe(changed.specHash)
})

test('既存失敗・実行不能・タイムアウト・実行中の変更を拒否する', async () => {
  const failure = { ...goal, conditions: [{ ...unit, argv: ['false'] }] }
  await runConditions(host, failure, { baseline: true })
  expect((await goalGate(host, failure)).reason).toContain('未実行')
  await runConditions(host, failure)
  expect((await goalGate(host, failure)).reason).toContain('既存の失敗')
  for (const [argv, reason] of [
    [['missing-command-abc'], '実行不能'],
    [['sleep', '1'], 'タイムアウト'],
    [['touch', 'new-file'], '実行中の再変更'],
  ] as [string[], string][]) {
    const target = { ...goal, conditions: [{ ...unit, argv }] }
    await runConditions(host, target, { timeoutMs: reason === 'タイムアウト' ? 50 : 2000 })
    expect((await goalGate(host, target)).reason).toContain(reason)
  }
})

test('Git 取得不能、未完のタスク、レビュー待ち、必須 AEL 欠落、未検証層は完了を保留する', async () => {
  await runConditions(host, goal)
  const other = { ...task, id: 'other', status: 'pending' as const }
  const blocked = { ...goal, tasks: [task, other] }
  expect((await goalGate(host, blocked, task.id)).ok).toBe(true)
  expect((await goalGate(host, blocked)).ok).toBe(false)
  const review = { fingerprint: '', conditions: '', status: 'pending' as const, attempts: 0, reason: '要確認' }
  expect((await goalGate(host, { ...goal, review })).ok).toBe(false)
  const layer = { id: 'first', verified: false, branch: 'x', base: '', head: '', dependsOn: [], taskIds: [], scope: [] }
  expect((await goalGate(host, { ...goal, layers: [layer] })).ok).toBe(false)
  host.env.get = async () => 'required'
  expect((await goalGate(host, goal)).reason).toContain('ael check')
  host.process.run = async () => ({ exitCode: 1, stdout: '', stderr: '' })
  expect((await goalGate(host, goal)).reason).toContain('Git 取得不能')
})
