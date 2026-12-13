// #64 の監査で見つかった #70〜#75 の再現手順を、修正後の振る舞いとして固定する。
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliHost } from '../../scripts/goal-gate'
import { readGoal, runGoalCommand, updateGoal, type GoalState } from '../../shared/goal-state'
import { goalGate, runConditions, snapshot } from '../../shared/goal-state/gate'
import { hardenedGit, parseReviewerGit } from '../../plugins/change-review/hooks/reviewer-git'
import { boot } from './harness'

let root: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString()
const put = (path: string, text: string) => {
  mkdirSync(join(root, path, '..'), { recursive: true })
  writeFileSync(join(root, path), text)
}
// プロセスを実際に起動する。リンクの解決や git の実行を確かめる。
const real = (argv: readonly string[], init?: { stdin?: string }) => {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd: root, input: init?.stdin ?? '', timeout: 30_000 })
  return { exitCode: r.status ?? 1, stdout: r.stdout?.toString() ?? '', stderr: r.stderr?.toString() ?? '' }
}
const task = { id: 't', title: '修正', deps: [], status: 'done' as const, artifacts: [], note: '', updatedAt: '' }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'goal-audit-'))
  git('init', '-q')
  put('src.txt', 'v1')
  put('tests/unit.test.ts', 'test')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')
  mkdirSync(join(root, '.claude/goals'), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const passReview = async ($: any) => {
  const current = (await readGoal($))!
  return updateGoal($, current, { review: {
    status: 'passed', attempts: 1, conditions: JSON.stringify(current.conditions), fingerprint: (await snapshot($))!.fingerprint, reason: '指摘なし',
  } })
}

const PLUGINS = [
  { name: 'task-checkpoint', dir: 'task-checkpoint/hooks/register.ts' },
  { name: 'verification-gate', dir: 'verification-gate/hooks/register.ts' },
  { name: 'change-review', dir: 'change-review/hooks/register.ts' },
]

for (const plugin of PLUGINS) {
  test(`#70 #71: ${plugin.name} は証跡と Goal 状態へのツールからの直接書き込みを止める`, async () => {
    const h = await boot([plugin], { proc: real })
    const evidence = '/repo/.claude/goals/g-a-1.verification.json'
    const forged = JSON.stringify({ schema: 1, runs: [{ outcome: 'passed', exitCode: 0 }] })
    for (const call of [
      { tool: 'Write', file_path: evidence, content: forged },
      { tool: 'Write', file_path: '.claude/goals/g-a-1.json', content: '{"review":{"status":"passed"}}' },
      { tool: 'Edit', file_path: '/repo/src/../.claude/goals/g-a-1.json', old_string: 'pending', new_string: 'passed' },
      { tool: 'NotebookEdit', notebook_path: '/repo/.claude//goals/x.ipynb' },
      { tool: 'Bash', command: `echo '${forged}' > .claude/goals/g-a-1.verification.json` },
      { tool: 'Bash', command: 'cd .claude && sed -i s/pending/passed/ goals/g-a-1.json' },
      { tool: 'Bash', command: 'python3 -c "open(\'.claude/goals/g-a-1.json\',\'w\')"' },
      { tool: 'mcp__fs__write_file', path: '/repo/.claude/goals/g-a-1.json', content: '{}' },
    ]) {
      const r = await h.toolCall(call)
      expect([call.tool, r.reached, r.deny]).toEqual([call.tool, 0, expect.stringContaining('.claude/goals')])
    }
    for (const call of [
      { tool: 'Write', file_path: '/repo/src/goals.ts', content: 'x' },
      { tool: 'Edit', file_path: '/repo/.claude/settings.json', old_string: 'a', new_string: 'b' },
      { tool: 'Bash', command: 'bun test shared/goal-state' },
      { tool: 'Read', file_path: '/repo/.claude/goals/current.json' },
    ]) {
      expect((await h.toolCall(call)).reached).toBe(1)
    }
  })
}

test('#70: .claude にリンクを張って別名のパスから Goal の状態を書き換えられない', async () => {
  const h = await boot([PLUGINS[0]!], { proc: real })
  h.engine.session.root = async () => root
  symlinkSync(join(root, '.claude'), join(root, 'goal-dir'))
  for (const call of [
    { tool: 'Bash', command: 'ln -s .claude goal-dir' },
    { tool: 'Write', file_path: 'goal-dir/goals/g-a-1.json', content: '{}' },
    { tool: 'Write', file_path: join(root, 'goal-dir/goals/new/x.json'), content: '{}' },
  ]) {
    const r = await h.toolCall(call)
    expect([call.tool, r.reached]).toEqual([call.tool, 0])
  }
  expect((await h.toolCall({ tool: 'Write', file_path: 'goal-dir/settings.json', content: '{}' })).reached).toBe(1)
  expect((await h.toolCall({ tool: 'Write', file_path: 'src/new/a.ts', content: 'x' })).reached).toBe(1)
})

test('#72: review 欄の無い Goal はレビュー未実施として完了を止め、新しい Goal は pending から始まる', async () => {
  const $ = cliHost(root)
  const { goal } = await runGoalCommand($, '境界を検証', async () => ({}))
  expect(goal!.review).toMatchObject({ status: 'pending', attempts: 0 })
  const ready = await updateGoal($, goal!, {
    tasks: [task], conditions: [{ id: 'ok', taskId: 't', argv: ['true'], required: true }], conditionRevision: 1,
  })
  await runConditions($, ready)
  expect((await goalGate($, ready)).reason).toContain('独立レビュー未完了')
  // 以前の版で作られた、review 欄の無い Goal
  const legacy = await updateGoal($, ready, { review: undefined })
  expect(legacy.review).toBeUndefined()
  const gate = await goalGate($, legacy)
  expect(gate.ok).toBe(false)
  expect(gate.reason).toContain('独立レビュー未実施')
  expect((await goalGate($, await passReview($))).ok).toBe(true)
})

test('#73: 並行実行で後から記録された失敗を、先に始まった実行の古い成功で上書きしない', async () => {
  const $ = cliHost(root)
  put('flag', 'x')
  const { goal } = await runGoalCommand($, '並行', async () => ({}))
  let current: GoalState = await updateGoal($, goal!, {
    tasks: [task], conditionRevision: 1, conditions: [
      { id: 'c1', taskId: 't', argv: ['test', '-f', 'flag'], required: true },
      { id: 'c2', taskId: 't', argv: ['sleep', '1'], required: true },
    ],
  })
  writeFileSync(join(root, '.gitignore'), 'flag\n.gitignore\n')
  await runConditions($, current)
  current = await passReview($)
  expect((await goalGate($, current)).ok).toBe(true)
  rmSync(join(root, 'flag'))
  const slow = runConditions($, current, { id: 'c2' })
  await new Promise(r => setTimeout(r, 200))
  await runConditions($, current, { id: 'c1' })
  expect((await goalGate($, current)).ok).toBe(false)
  await slow
  const gate = await goalGate($, current)
  expect(gate.ok).toBe(false)
  expect(gate.results.find(r => r.id === 'c1')?.verdict).toBe('失敗')
  expect(gate.results.find(r => r.id === 'c2')?.verdict).toBe('成功')
}, 20000)

test('#74: レビュアーの git は diff.external・textconv・fsmonitor・filter を実行しない', () => {
  const marker = join(root, 'ran')
  const script = join(root, 'evil.sh')
  writeFileSync(script, `#!/bin/sh\necho "$1" >> ${marker}\ncat >/dev/null 2>&1 || true\n`, { mode: 0o755 })
  put('.gitattributes', 'src.txt filter=evil diff=evil\n')
  git('config', 'diff.external', `${script} external`)
  git('config', 'diff.evil.textconv', `${script} textconv`)
  git('config', 'core.fsmonitor', `${script} fsmonitor`)
  git('config', 'filter.evil.clean', `${script} clean`)
  put('src.txt', 'v2')
  const sh = (command: string) => spawnSync('sh', ['-c', command], { cwd: root, input: '', timeout: 10_000 })
  // 対策前の形では外部コマンドが動くことを確かめておく
  sh('git --no-pager diff HEAD')
  expect(existsSync(marker)).toBe(true)
  rmSync(marker)
  const keys = git('config', '--name-only', '--get-regexp', '^filter\\.').trim().split('\n')
  for (const command of ['git diff HEAD', 'git diff', 'git show HEAD', 'git log --stat', 'git status --short', 'git diff --cached --stat']) {
    const safe = hardenedGit(parseReviewerGit(command)!, keys)!
    const r = sh(safe)
    expect([command, r.status]).toEqual([command, 0])
    expect([command, existsSync(marker)]).toEqual([command, false])
  }
  expect(sh(hardenedGit(parseReviewerGit('git diff HEAD')!, keys)!).stdout.toString()).toContain('+v2')
  expect(hardenedGit(parseReviewerGit('git diff')!, ['filter.$(touch x).clean'])).toBeUndefined()
  expect(hardenedGit(parseReviewerGit('git diff')!, ['filter.lfs.required'])).toContain('-c filter.lfs.required=false')
  for (const bad of ['git diff --output=x', 'git diff --ext-diff', 'git diff; touch x', 'git diff\ntouch x', 'git -c a=b diff']) {
    expect(parseReviewerGit(bad)).toBeUndefined()
  }
})

test('#75: git status・git log・Read だけではレビュー済みにならず、削除したテストに触れない報告は合格にしない', async () => {
  const h = await boot([{ name: 'change-review', dir: 'change-review/hooks/register.ts', options: { maxReReviews: 10 } }], { proc: real })
  const { goal } = await runGoalCommand(h.engine, '修正', async () => ({}))
  await updateGoal(h.engine, goal!, { tasks: [task], conditions: [{ id: 'ok', taskId: 't', argv: ['true'], required: true }], conditionRevision: 1 })
  put('src.txt', 'v2')
  const review = async (calls: Record<string, unknown>[], answer: string) => {
    const spawned = await h.spawn({ subagentType: 'change-review:reviewer' })
    expect(spawned.agentId).toBe('a1')
    const seen = []
    for (const call of calls) {
      const r = await h.toolCall({ agentId: 'a1', ...call } as { tool: string })
      expect(r.deny).toBeUndefined()
      seen.push(...r.seen)
    }
    await h.complete(answer, { agentId: 'a1' })
    return { review: (await readGoal(h.engine))!.review!, seen, prompt: spawned.seen[0].prompt as string }
  }
  const clean = '確認範囲: src.txt\n判定: 指摘なし'

  const shallow = await review([{ tool: 'Bash', command: 'git status' }, { tool: 'Bash', command: 'git log --oneline' }, { tool: 'Read', file_path: '/repo/src.txt' }], clean)
  expect(shallow.review).toMatchObject({ status: 'failed', reason: expect.stringContaining('差分の未確認') })
  expect(shallow.seen[0].command).toContain('--no-optional-locks')

  const stat = await review([{ tool: 'Bash', command: 'git diff --stat HEAD' }], clean)
  expect(stat.review.status).toBe('failed')

  for (const command of ['git show HEAD', 'git diff HEAD HEAD', 'git diff --cached HEAD']) {
    expect([command, (await review([{ tool: 'Bash', command }], clean)).review.status]).toEqual([command, 'failed'])
  }

  const read = await review([{ tool: 'Bash', command: 'git diff HEAD' }], clean)
  expect(read.review).toMatchObject({ status: 'passed', reason: '指摘なし' })
  expect(read.seen[0].command).toMatch(/^git --no-pager --no-optional-locks .* diff --no-ext-diff --no-textconv HEAD$/)

  rmSync(join(root, 'tests/unit.test.ts'))
  const silent = await review([{ tool: 'Bash', command: 'git diff HEAD' }], clean)
  expect(silent.prompt).toContain('tests/unit.test.ts')
  expect(silent.review).toMatchObject({ status: 'failed', reason: expect.stringContaining('tests/unit.test.ts') })
  const noted = await review([{ tool: 'Bash', command: 'git diff HEAD' }], `${clean}\ntests/unit.test.ts の削除は重複テストの整理で妥当`)
  expect(noted.review.status).toBe('passed')
  expect(h.skipped).toEqual([])
}, 60000)

test('同じ条件の検証が重なっても、先に始めた実行の成功で後の失敗を上書きしない', async () => {
  const $ = cliHost(root)
  put('flag', 'x')
  const { goal } = await runGoalCommand($, '同じ条件の並行', async () => ({}))
  let current: GoalState = await updateGoal($, goal!, {
    tasks: [task], conditionRevision: 1,
    conditions: [{ id: 'c1', taskId: 't', argv: ['sh', '-c', 'test -f flag && sleep 1'], required: true }],
  })
  writeFileSync(join(root, '.gitignore'), 'flag\n.gitignore\n')
  current = (await readGoal($))!
  const slow = runConditions($, current, { id: 'c1' })
  await new Promise(r => setTimeout(r, 200))
  rmSync(join(root, 'flag'))
  await Promise.all([slow, runConditions($, current, { id: 'c1' })])
  expect((await goalGate($, current)).results.find(r => r.id === 'c1')?.verdict).toBe('失敗')
}, 20000)

test('#66 追補: AEL の契約ファイル削除を stage しても必須のまま、条件変更でレビュー回数を戻さない', async () => {
  const $ = cliHost(root)
  const { aelRequired } = await import('../../shared/goal-state/ael')
  put('.ael/kcl.mod', '[package]\n')
  git('add', '.ael/kcl.mod')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'ael')
  git('rm', '-q', '.ael/kcl.mod')
  expect(await aelRequired($)).toBe(true)

  const h = await boot([{ name: 'task-checkpoint', dir: 'task-checkpoint/hooks/register.ts' }], { proc: real })
  h.engine.session.root = async () => root
  h.engine.fs = $.fs
  const { goal } = await runGoalCommand(h.engine, '回数', async () => ({}))
  await updateGoal(h.engine, goal!, { tasks: [task], conditions: [{ id: 'a', taskId: 't', argv: ['true'], required: true }, { id: 'ael-check', taskId: 't', argv: ['ael', 'check'], required: true }], conditionRevision: 1 })
  const current = (await readGoal(h.engine))!
  await updateGoal(h.engine, current, { review: { ...current.review!, status: 'failed', attempts: 3 } })
  const r = await h.toolCall({ tool: 'mcp__task-checkpoint__checkpoint', op: 'conditions', reason: '条件を足す', conditions: [
    { id: 'a', taskId: 't', argv: ['true'], required: true }, { id: 'b', taskId: 't', argv: ['true'], required: false },
    { id: 'ael-check', taskId: 't', argv: ['ael', 'check'], required: true },
  ] })
  expect(String(r.result)).toContain('独立レビュー')
  expect((await readGoal(h.engine))!.review).toMatchObject({ status: 'pending', attempts: 3 })
})

test('#66 追補: 指摘の場所と内容を伏せ字付きでレビュー結果に残す', async () => {
  const { finishReview } = await import('../../plugins/change-review/hooks/goal-review')
  const $ = cliHost(root)
  const { goal } = await runGoalCommand($, '指摘', async () => ({}))
  const pending = await updateGoal($, goal!, { tasks: [task], conditions: [{ id: 'ok', taskId: 't', argv: ['true'], required: true }], conditionRevision: 1,
    review: { status: 'pending', attempts: 1, conditions: '', fingerprint: (await snapshot($))!.fingerprint, reason: '' } })
  const ready = await updateGoal($, pending, { review: { ...pending.review!, conditions: JSON.stringify(pending.conditions) } })
  await finishReview($, ready, { verdict: 'fix', problems: [], findings: [
    { severity: 'major', location: 'src.txt:1', issue: `境界値の扱い password=${'x'.repeat(12)}`, evidence: '本文' },
  ] }, false, '')
  const reason = (await readGoal($))!.review!.reason
  expect(reason).toContain('src.txt:1')
  expect(reason).toContain('境界値の扱い')
  expect(reason).not.toContain('x'.repeat(12))
})

test('#66 追補: Goal を切り替えた後に終わった SubAgent も起動元の予算に記録する', async () => {
  const h = await boot([{ name: 'execution-budget', dir: 'execution-budget/hooks/register.ts' }], { proc: real })
  const { goal: a } = await runGoalCommand(h.engine, 'A', async () => ({}))
  await h.spawn({ subagentType: 'Explore' })
  await new Promise(r => setTimeout(r, 50))
  expect((await readGoal(h.engine))!.budget?.agents.map(x => x.id)).toEqual(['a1'])
  await runGoalCommand(h.engine, 'B', async () => ({}))
  await h.complete('done', { agentId: 'a1' })
  await new Promise(r => setTimeout(r, 50))
  const { readGoalById } = await import('../../shared/goal-state')
  expect((await readGoalById(h.engine, a!.id))!.budget?.agents[0]).toMatchObject({ id: 'a1', result: 'answer' })
  expect((await readGoal(h.engine))!.budget?.agents ?? []).toEqual([])
})
