import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliHost } from '../../scripts/goal-gate'
import { register } from '../../plugins/verification-gate/hooks/ael-contract'
import { snapshot } from '../../shared/goal-state/gate'
import { aelRequired } from '../../shared/goal-state/ael'

const SPEC = `
import ael
import ael.impl
import ael.ref

ael.Component("core") {
    title = "Core"
    statement = "Independent core."
    forbids = [ael.Forbid(ref.component("ui")) { reason = "Keep the core independent." }]
}
ael.Component("ui") {
    title = "UI"
    statement = "User interface."
}
impl.Bind(ref.component("core")) {
    owns = [impl.glob("src/core.ts")]
    code = [impl.symbol("run", file="src/core.ts")]
}
impl.Bind(ref.component("ui")) { owns = [impl.glob("src/ui.ts")] }
`
const CORE = 'export function run(input: string): string { return input }'
const FORBIDDEN = 'import { view } from "./ui"; export function run(input: string): string { return view + input }'

test('AEL 0.2: 実 CLI が編集契約、違反、壊れた設定、コミット済みの制約緩和を区別する', async () => {
  const root = mkdtempSync(join(tmpdir(), 'goal-ael-'))
  const put = (path: string, contents: string) => writeFileSync(join(root, path), contents)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const commit = (name: string) => {
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', name)
  }
  const host = cliHost(root)
  const ael = (args: string[]) => host.process.run(['ael', '--no-daemon', ...args], { stdin: '' })
  const $ = {
    ...host,
    // Keep AEL in-process and use the real Git and AEL executables for all checks.
    env: { get: async () => undefined },
    session: { ...host.session, id: async () => 'ael-test' },
    process: { run: (argv: string[]) => argv[0] === 'ael' ? ael(argv.slice(1)) : host.process.run(argv) },
  }
  let hook: any
  register(((_event: string, fn: any) => { hook = fn }) as any, {})
  const file = (tool: string, file_path: string) => hook($, { tool, file_path }, () => ({ result: 'allowed' }))
  try {
    git('init', '-q')
    expect((await file('Edit', 'src/core.ts')).result).toBe('allowed')
    expect((await ael(['init'])).exitCode).toBe(0)
    const manifest = await host.fs.read(join(root, '.ael/kcl.mod'))
    mkdirSync(join(root, 'src'))
    put('.ael/system.k', SPEC)
    put('src/core.ts', CORE)
    put('src/ui.ts', 'export const view = "ui"')
    commit('design contract')
    expect((await ael(['lock'])).exitCode).toBe(0)
    commit('locked signature')
    const base = git('rev-parse', 'HEAD')
    rmSync(join(root, '.ael/.gen'), { force: true, recursive: true })
    const clean = await snapshot(host)
    expect(clean).not.toBeNull()
    expect((await ael(['check'])).exitCode).toBe(0)
    expect(await snapshot(host)).toEqual(clean)

    expect((await file('Read', 'src/core.ts')).additionalContext[0]).toContain('Keep the core independent.')
    expect((await file('Edit', 'src/core.ts')).result).toBe('allowed')
    expect((await file('Write', 'unowned.txt')).result).toBe('allowed')

    put('src/core.ts', FORBIDDEN)
    const forbidden = await ael(['check'])
    expect(forbidden.exitCode).toBe(1)
    expect(forbidden.stdout).toContain('arch/forbidden-dep')
    expect((await snapshot(host))?.codeHash).not.toBe(clean?.codeHash)
    expect((await snapshot(host))?.specHash).toBe(clean?.specHash)

    put('src/core.ts', 'export function run(input: number): number { return input }')
    const signature = await ael(['check'])
    expect(signature.exitCode).toBe(1)
    expect(signature.stdout).toContain('drift/signature-changed')

    put('src/core.ts', CORE)
    put('.ael/system.k', SPEC + '\ninvalid ???')
    expect((await file('Edit', 'src/core.ts')).deny).toContain('結果が不完全')
    expect((await snapshot(host))?.specHash).not.toBe(clean?.specHash)
    put('.ael/kcl.mod', 'invalid ???')
    expect((await file('Edit', 'src/core.ts')).deny).toContain('exit 70')

    put('.ael/kcl.mod', manifest)
    put('.ael/system.k', SPEC.replace(/^    forbids = .*\n/m, ''))
    put('src/core.ts', FORBIDDEN)
    const readonly = await ael(['check'])
    expect(readonly.exitCode).toBe(3)
    expect(readonly.stdout).toContain('model/readonly-spec')
    commit('attempt to relax the contract')
    expect((await ael(['check'])).exitCode).toBe(0)
    const difference = await ael(['diff', '--fail-on-breaking', '--pr-comment', '--base', base, 'HEAD'])
    expect(difference.exitCode).toBe(1)
    expect(difference.stdout).toContain('BREAKING CHANGES (1)')
    expect(difference.stdout).toContain('component.core.forbids')

    git('rm', '.ael/kcl.mod')
    commit('remove the manifest')
    expect(await aelRequired($, base)).toBe(true)
    expect((await ael(['check'])).exitCode).not.toBe(0)
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}, 30_000)
