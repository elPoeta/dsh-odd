import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CommitError, commitForTask, execGit, formatCommit, isSecretLike, normalizePaths, parseStatus, splitMessage } from '../src/core/commit'
import { DEFAULT_CONFIG, mergeConfig } from '../src/core/config'
import { createTask, initOdd, readTask } from '../src/core/store'
import { getSection } from '../src/core/task'
import { registerAll } from '../src/host/adapter'
import { fakeCtx, sessionExec } from './fake-ctx'

const hasGit = spawnSync('git', ['--version']).status === 0
const exists = (p: string) => stat(p).then(() => true, () => false)

let home: string, repo: string
const git = async (...args: string[]) => {
  const r = await execGit(args, repo)
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.output}`)
  return r.stdout.trim()
}
const write = async (rel: string, text: string) => {
  await mkdir(join(repo, rel, '..'), { recursive: true })
  await writeFile(join(repo, rel), text)
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'odd-cm-'))
  repo = join(home, 'proj')
  await mkdir(repo, { recursive: true })
  if (!hasGit) return
  await git('init', '-q')
  await git('checkout', '-q', '-b', 'feature/cart')
  await write('src/cart.ts', 'export const total = 0\n')
  await write('src/util.ts', 'export const x = 1\n')
  await write('README.md', '# proj\n')
  await git('add', '.')
  await git('commit', '-q', '-m', 'initial')
  await initOdd(repo)
  await createTask(repo, { name: 'cart', type: 'feature', goal: 'cart', phase: 'ship' })
  await git('add', '.')
  await git('commit', '-q', '-m', 'odd setup')           // start clean: ODD files and AGENTS.md are committed
})
/** ODD notes each commit in the task file, so .odd/ is expected to be modified after one. */
const project = (paths: string[]) => paths.filter((p) => !p.startsWith('.odd/'))
afterEach(() => rm(home, { recursive: true, force: true }))

const commit = (message: string, paths: string[], name = 'cart') =>
  commitForTask(repo, name, { message, paths: paths.join('\n') })

describe('pure helpers', () => {
  it('splits and validates the message', () => {
    expect(splitMessage('Add the cart\n\nWhy: shoppers need it.', 72)).toEqual({ subject: 'Add the cart', body: 'Why: shoppers need it.' })
    expect(() => splitMessage('   ', 72)).toThrow(/empty/)
    expect(() => splitMessage('x'.repeat(73), 72)).toThrow(/73 characters; the limit is 72/)
  })
  it('normalizes paths and rejects anything that is not a plain repo file', () => {
    expect(normalizePaths(['./a.ts', 'a.ts', ' dir/../b.ts '])).toEqual(['a.ts', 'b.ts'])
    for (const bad of ['/etc/passwd', 'C:\\x', '../out.ts', 'dir/', '--force', '-A']) expect(() => normalizePaths([bad]), bad).toThrow(CommitError)
    expect(() => normalizePaths(['', '  '])).toThrow(/No files given/)
  })
  it('recognises secret-like files but not their examples', () => {
    const d = DEFAULT_CONFIG.commit.deny_globs
    for (const s of ['.env', '.env.production', 'config/server.pem', 'id_rsa', 'id_rsa.pub', 'k.key', 'service-account-prod.json', '.npmrc']) expect(isSecretLike(s, d), s).toBe(true)
    for (const s of ['.env.example', '.env.sample', 'config/.env.template', 'src/envelope.ts', 'README.md']) expect(isSecretLike(s, d), s).toBe(false)
  })
  it('parses porcelain -z including renames', () => {
    expect(parseStatus(' M a.ts\0?? b c.ts\0R  new.ts\0old.ts\0D  gone.ts\0')).toEqual([
      { xy: ' M', path: 'a.ts' }, { xy: '??', path: 'b c.ts' }, { xy: 'R ', path: 'new.ts' }, { xy: 'D ', path: 'gone.ts' },
    ])
  })
  it('config defaults and validation', () => {
    expect(mergeConfig({}).commit).toMatchObject({ phases: ['ship'], protected_branches: ['main', 'master'], max_subject: 72 })
    expect(() => mergeConfig({ commit: { phases: ['nope'] } })).toThrow(/commit.phases/)
    expect(() => mergeConfig({ commit: { max_subject: 5 } })).toThrow(/max_subject/)
    expect(() => mergeConfig({ commit: { deny_globs: 'x' as never } })).toThrow(/deny_globs/)
  })
})

describe.skipIf(!hasGit)('commits against a real git repository', () => {
  it('commits exactly the approved files, leaves the rest alone, and records it in the task file', async () => {
    await write('src/cart.ts', 'export const total = 1\n')
    await write('test/cart.test.ts', 'it("x", () => {})\n')
    await write('src/util.ts', 'export const x = 2 // unrelated change\n')
    const r = await commit('Add the cart total\n\nShoppers need to see what they pay.', ['src/cart.ts', 'test/cart.test.ts'])
    expect(r).toMatchObject({ subject: 'Add the cart total', branch: 'feature/cart', files: ['src/cart.ts', 'test/cart.test.ts'] })
    expect(await git('show', '--name-only', '--format=', 'HEAD')).toBe('src/cart.ts\ntest/cart.test.ts')
    expect(await git('log', '-1', '--format=%B')).toBe('Add the cart total\n\nShoppers need to see what they pay.')
    expect(project(r.remaining.paths)).toEqual(['src/util.ts'])
    expect(await git('status', '--porcelain', '--', 'src/util.ts')).toBe('M src/util.ts')      // helper trims the leading space
    const t = await readTask(repo, 'cart')
    expect(getSection(t.body, 'Commits')).toMatch(new RegExp(`${r.hash} Add the cart total \\(2 file\\(s\\): src/cart.ts, test/cart.test.ts\\)`))
    const out = formatCommit(r)
    expect(out).toContain(`committed ${r.hash} on feature/cart: Add the cart total`)
    expect(out).toContain('Nothing was pushed')
    expect(out).toContain('ODD\'s own record is modified (.odd/tasks/cart.md): expected')
    expect(out).toContain('project path(s) still uncommitted: src/util.ts')
  })

  it('a plan of several commits works in sequence, each leaving the remainder', async () => {
    await write('src/cart.ts', 'export const total = 1\n')
    await write('src/util.ts', 'export const x = 2\n')
    const first = await commit('Add cart total', ['src/cart.ts'])
    expect(project(first.remaining.paths)).toEqual(['src/util.ts'])
    const second = await commit('Tidy util', ['src/util.ts'])
    expect(project(second.remaining.paths)).toEqual([])
    expect(second.remaining.paths).toEqual(['.odd/tasks/cart.md'])               // only ODD's own record is left
    expect((await git('log', '--format=%s', '-3')).split('\n')).toEqual(['Tidy util', 'Add cart total', 'odd setup'])
    expect(getSection((await readTask(repo, 'cart')).body, 'Commits')!.split('\n')).toHaveLength(2)
  })

  it('handles new files, deletions and awkward names', async () => {
    await write('docs/my file ñ.md', 'hi\n')
    await rm(join(repo, 'README.md'))
    const r = await commit('Docs: move readme', ['docs/my file ñ.md', 'README.md'])
    expect((await git('-c', 'core.quotepath=false', 'show', '--name-status', '--format=', 'HEAD')).split('\n').sort()).toEqual(['A\tdocs/my file ñ.md', 'D\tREADME.md'].sort())
    expect(project(r.remaining.paths)).toEqual([])
  })

  it('REFUSES a protected branch, a detached HEAD and a phase that is not ship', async () => {
    await write('src/cart.ts', 'export const total = 1\n')
    await git('checkout', '-q', '-b', 'main')
    await expect(commit('x', ['src/cart.ts'])).rejects.toThrow(/"main" is a protected branch/)
    await git('checkout', '-q', '--detach')
    await expect(commit('x', ['src/cart.ts'])).rejects.toThrow(/HEAD is detached/)
    await git('checkout', '-q', 'feature/cart')
    await createTask(repo, { name: 'early', type: 'feature', phase: 'pair' })
    await expect(commit('x', ['src/cart.ts'], 'early')).rejects.toThrow(/only allowed while a task is in phase ship; "early" is in "pair"/)
    expect((await git('log', '--format=%s')).split('\n')[0]).toBe('odd setup')   // nothing was committed anywhere
  })

  it('REFUSES secrets, unchanged or outside paths, and anything that is not a plain file', async () => {
    await write('.env', 'TOKEN=abc\n')
    await write('certs/server.pem', 'KEY\n')
    await write('.env.example', 'TOKEN=\n')
    await write('src/cart.ts', 'export const total = 1\n')
    await expect(commit('x', ['.env'])).rejects.toThrow(/looks like a secret/)
    await expect(commit('x', ['src/cart.ts', 'certs/server.pem'])).rejects.toThrow(/server.pem" looks like a secret/)
    await expect(commit('x', ['src/util.ts'])).rejects.toThrow(/has no changes to commit/)         // unchanged
    await expect(commit('x', ['nope.ts'])).rejects.toThrow(/has no changes to commit/)             // does not exist
    await expect(commit('x', ['../escape.ts'])).rejects.toThrow(/outside the repository/)
    await expect(commit('x', ['certs/'])).rejects.toThrow(/is a directory/)
    expect(await git('diff', '--cached', '--name-only')).toBe('')                   // a refusal never leaves anything staged
    await commit('Add the example env', ['.env.example'])                           // examples are fine
    expect(await git('show', '--name-only', '--format=', 'HEAD')).toBe('.env.example')
  })

  it('REFUSES when something else is already staged, instead of sneaking it into the commit', async () => {
    await write('src/cart.ts', 'export const total = 1\n')
    await write('src/util.ts', 'export const x = 2\n')
    await git('add', 'src/util.ts')
    await expect(commit('x', ['src/cart.ts'])).rejects.toThrow(/already staged but are not part of this commit: src\/util.ts/)
    expect((await git('log', '--format=%s')).split('\n')[0]).toBe('odd setup')
  })

  it('RUNS the hooks, and a failing hook means no commit and an unstaged index again', async () => {
    const hook = join(repo, '.git', 'hooks', 'pre-commit')
    await writeFile(hook, '#!/bin/sh\necho "HOOK RAN" > .hook-ran\necho "lint failed: no console.log" >&2\nexit 1\n')
    await chmod(hook, 0o755)
    await write('src/cart.ts', 'export const total = 1\n')
    await expect(commit('x', ['src/cart.ts'])).rejects.toThrow(/Hooks are never skipped[\s\S]*lint failed: no console.log/)
    expect(await exists(join(repo, '.hook-ran'))).toBe(true)                        // proves --no-verify was NOT used
    expect(await git('diff', '--cached', '--name-only')).toBe('')                   // index restored
    expect((await git('log', '--format=%s')).split('\n')[0]).toBe('odd setup')
    expect(getSection((await readTask(repo, 'cart')).body, 'Commits') ?? '').toBe('')
    await writeFile(hook, '#!/bin/sh\nexit 0\n')                                    // the hook passes now
    await expect(commit('Add cart total', ['src/cart.ts'])).resolves.toMatchObject({ subject: 'Add cart total' })
  })

  it('cannot be used to inject shell commands through the message or the paths', async () => {
    await write('src/cart.ts', 'export const total = 1\n')
    const nasty = 'Fix "q"; touch pwned1; $(touch pwned2) `touch pwned3` && touch p4\n\n$(touch pwned5)'
    await commit(nasty, ['src/cart.ts'])
    expect(await git('log', '-1', '--format=%B')).toBe(nasty)
    for (const f of ['pwned1', 'pwned2', 'pwned3', 'p4', 'pwned5']) expect(await exists(join(repo, f)), f).toBe(false)
    await write('a; touch pwned6.ts', 'x\n')
    await commit('Odd name', ['a; touch pwned6.ts'])
    expect(await exists(join(repo, 'pwned6.ts'))).toBe(false)
  })

  it('refuses a subject over the limit and an empty message before touching git state', async () => {
    await write('src/cart.ts', 'export const total = 1\n')
    await expect(commit('x'.repeat(80), ['src/cart.ts'])).rejects.toThrow(/limit is 72/)
    await expect(commit('', ['src/cart.ts'])).rejects.toThrow(/empty/)
    expect(await git('diff', '--cached', '--name-only')).toBe('')
  })

  it('a project that is not a git repository gets a clear error', async () => {
    const plain = join(home, 'plain')
    await mkdir(plain, { recursive: true })
    await initOdd(plain)
    await createTask(plain, { name: 't', type: 'feature', phase: 'ship' })
    await writeFile(join(plain, 'a.ts'), 'x')
    await expect(commitForTask(plain, 't', { message: 'x', paths: 'a.ts' })).rejects.toThrow(/not a git repository/)
  })

  it('refuses blocked tasks', async () => {
    await createTask(repo, { name: 'stuck', type: 'feature', phase: 'ship' })
    const { mutateTask } = await import('../src/core/store')
    const { advance } = await import('../src/core/workflow')
    await mutateTask(repo, 'stuck', (t, c) => advance(t, c, { outcome: 'blocked', summary: 's' }))
    await write('src/cart.ts', 'export const total = 1\n')
    await expect(commit('x', ['src/cart.ts'], 'stuck')).rejects.toThrow(/is blocked; resolve that before committing/)
  })
})

describe.skipIf(!hasGit)('the tool', () => {
  const setup = () => {
    const f = fakeCtx()
    registerAll(f.ctx, { rootDir: '.odd', home })
    return (n: string, a: any = {}, e: any = sessionExec(repo)) => f.call(n, a, e)
  }
  it('commits through the tool and reports compactly; refusals surface as odd_commit refused', async () => {
    const call = setup()
    await write('src/cart.ts', 'export const total = 1\n')
    const out = await call('odd_commit', { name: 'cart', message: 'Add cart total', paths: 'src/cart.ts' })
    expect(out).toMatch(/^committed [0-9a-f]+ on feature\/cart: Add cart total/)
    expect(out).toContain('Nothing was pushed')
    await write('.env', 'T=1\n')
    await expect(call('odd_commit', { name: 'cart', message: 'oops', paths: '.env' })).rejects.toThrow(/odd_commit refused: ".env" looks like a secret/)
  })
  it('respects task dependencies like every other mutating tool', async () => {
    const call = setup()
    await call('odd_task_create', { name: 'later', type: 'feature', blocked_by: 'cart', phase: 'ship' })
    await write('src/cart.ts', 'export const total = 1\n')
    await expect(call('odd_commit', { name: 'later', message: 'x', paths: 'src/cart.ts' })).rejects.toThrow(/is blocked by cart/)
  })
})
