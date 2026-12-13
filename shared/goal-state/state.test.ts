import { expect, test } from 'bun:test'
import { drift } from '../../scripts/sync-goal-state'
import { GOAL } from '../../tests/integration/fixtures'
import { boot } from '../../tests/integration/harness'
import { goalIndex, readGoal, updateGoal } from './index'

const checkpoint = { name: 'task-checkpoint', dir: 'task-checkpoint/hooks/register.ts' }
const budget = { name: 'execution-budget', dir: 'execution-budget/hooks/register.ts', options: { maxSpawns: 1 } }
const tool = 'mcp__task-checkpoint__checkpoint'
const dir = '/repo/.claude/goals'

test('配布する Goal 状態と共通判定が正本に一致する', () => expect(drift()).toEqual([]))

for (const mods of [[GOAL, checkpoint, budget], [budget, checkpoint, GOAL]]) {
  test(`${mods[0]!.name} が外側でも Goal を一度だけ開始し、履歴、予算、依存関係を復元する`, async () => {
    const h = await boot(mods)
    await h.start()
    await h.command('goal', 'A token=private')
    const first = (await readGoal(h.engine))!
    expect(first.objective).not.toContain('private')
    expect(first.budget?.id).toBe(first.id)
    expect(await goalIndex(h.engine)).toMatchObject({ history: [first.id] })
    expect(h.files.get(`${dir}/.gitignore`)).toBe('*\n')
    await h.toolCall({ tool, op: 'task', id: 'a', status: 'running' })
    await h.toolCall({ tool, op: 'task', id: 'b', deps: ['a'] })
    h.files.set('/repo/x', 'file')
    await h.toolCall({ tool, op: 'artifact', id: 'a', paths: ['x'] })
    const conditions = [{ id: 'test', taskId: 'a', argv: ['bun', 'test'], required: true }]
    await h.toolCall({ tool, op: 'conditions', conditions })
    expect((await readGoal(h.engine))?.conditions).toEqual(conditions)
    expect((await h.toolCall({ tool, op: 'task', id: 'a', status: 'done' })).result).toContain('完了にできない')
    const pair = await Promise.all([h.spawn(), h.spawn()])
    expect(pair.filter(r => r.agentId)).toHaveLength(1)
    expect(pair.filter(r => r.deny)).toHaveLength(1)
    await h.complete('ok', { usage: { input_tokens: 10 } })
    h.files.delete('/repo/x')
    await h.engine!.session.compact()
    expect((await h.command('checkpoint', 'show')).text).toContain('見つからない')
    expect((await readGoal(h.engine))?.tasks[0]?.status).toBe('needs_recheck')
    await h.command('goal', 'status')
    await h.command('goal', 'clear')
    expect(await readGoal(h.engine)).toBeUndefined()
    await h.command('goal', 'A token=private')
    const second = (await readGoal(h.engine))!
    expect(second.id).not.toBe(first.id)
    expect(second.tasks).toEqual([])
    expect(second.budget?.spawns).toBe(0)
    await h.command('goal', `resume ${first.id}`)
    const resumed = (await readGoal(h.engine))!
    expect(resumed.id).toBe(first.id)
    expect(resumed.tasks[1]?.deps).toEqual(['a'])
    expect(resumed.budget).toMatchObject({ status: 'limit', spawns: 1, usage: { input: 10 } })
    expect((await h.spawn()).deny).toContain('上限')
    await h.command('budget', 'resume')
    expect((await h.spawn()).agentId).toBeDefined()
    expect(h.skipped).toEqual([])
  })
}

test('同一世代の二重更新を拒否し、破損・未知スキーマを上書きしない', async () => {
  const h = await boot([GOAL, checkpoint, budget])
  await h.command('goal', 'A')
  const goal = (await readGoal(h.engine))!
  const path = `${dir}/${goal.id}.json`
  const updates = await Promise.allSettled([
    updateGoal(h.engine, goal, { issues: ['one'] }),
    updateGoal(h.engine, goal, { issues: ['two'] }),
  ])
  expect(updates.map(r => r.status)).toEqual(['fulfilled', 'rejected'])
  expect((await readGoal(h.engine))?.issues).toEqual(['one'])
  for (const broken of ['{', JSON.stringify({ ...goal, schema: 999 }), JSON.stringify({ ...goal, budget: {} })]) {
    h.files.set(path, broken)
    expect((await h.toolCall({ tool, op: 'task', id: 'a' })).result).toContain('復旧')
    expect((await h.spawn()).deny).toContain('残作業')
    expect(h.files.get(path)).toBe(broken)
  }
})

test('書き込み失敗時は前の世代を残し、再試行方法を表示する', async () => {
  const h = await boot([GOAL])
  await h.command('goal', 'A')
  const goal = (await readGoal(h.engine))!
  const fs = h.engine!.fs
  const write = fs.write
  fs.write = async (path, value) => {
    if (path.endsWith('.json')) throw new Error('ENOSPC')
    return write(path, value)
  }
  await expect(updateGoal(h.engine, goal, { phase: 'done' })).rejects.toThrow('再試行')
  expect(await readGoal(h.engine)).toEqual(goal)
  expect(JSON.parse(h.files.get(`${dir}/${goal.id}.json.bak`)!)).toEqual(goal)
})
