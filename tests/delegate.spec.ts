import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CHILD_DENY, DEFAULT_CONFIG, effectiveDeny, mergeConfig } from '../src/core/config'
import { delegateWork, formatDelegateReport, type RunRequest, type RunResult, type SubagentClient } from '../src/core/dispatch'
import type { ExecFn } from '../src/core/exec'
import { createTask, initOdd, mutateTask, readTask } from '../src/core/store'
import { getSection, sectionNames, setSection } from '../src/core/task'
import { advance } from '../src/core/workflow'
import { registerAll } from '../src/host/adapter'
import { fakeCtx, sessionExec } from './fake-ctx'
import { shippedSkillsDir } from './shipped'

const SKILLS = shippedSkillsDir()
let home: string, proj: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'odd-dl-'))
  proj = join(home, 'proj')
  await mkdir(join(proj, '.git'), { recursive: true })
  await initOdd(proj)
  await createTask(proj, { name: 'cart', type: 'feature', goal: 'A shopping cart', phase: 'pair' })
  await mutateTask(proj, 'cart', (t) => ({
    ...t,
    body: [
      ['Story', 'As a shopper, I want a cart, so that I can buy.'],
      ['Acceptance criteria', '- [ ] Given a cart, when I add an item, then the total updates.'],
      ['Test list', '- [ ] adds an item (service)\n- [ ] removes an item (service)'],
    ].reduce((b, [s, c]) => setSection(b, s!, c!), t.body),
  }))
})
afterEach(() => rm(home, { recursive: true, force: true }))

/** Scripted git + child. `git` is what the fake repository looks like; the child may change it. */
function world(child: (req: RunRequest, git: { head: string; status: string[] }) => RunResult | Promise<RunResult>) {
  const git = { head: 'aaa111', status: [] as string[] }
  const calls: RunRequest[] = []
  const execLog: string[] = []
  const client: SubagentClient = { run: async (req) => { calls.push(req); return child(req, git) } }
  const exec: ExecFn = async (cmd) => {
    execLog.push(cmd)
    if (cmd === 'git rev-parse HEAD') return { code: 0, output: git.head + '\n' }
    if (cmd === 'git status --porcelain') return { code: 0, output: git.status.map((p) => ` M ${p}`).join('\n') }
    return { code: 0, output: '' }
  }
  return { git, calls, execLog, deps: { client, exec, builtinDirs: [SKILLS] } }
}
const done = (extra: Record<string, unknown> = {}): RunResult => ({
  stopReason: 'completed', outputText: '',
  structured: {
    status: 'done', summary: 'adds an item and updates the total', files_touched: ['src/cart.ts', 'test/cart.test.ts'],
    tests_command: 'pnpm test cart', tests_result: '1 passed', decisions: ['keep money in cents'], ...extra,
  },
})
const sig = new AbortController().signal

describe('delegateWork: implement', () => {
  it('runs a self-contained order in a clean context and does NOT leave or advance the phase', async () => {
    const w = world((_r, git) => { git.status = ['src/cart.ts', 'test/cart.test.ts']; return done() })
    const before = await readTask(proj, 'cart')
    const r = await delegateWork(w.deps, proj, 'cart', 'implement', 'Add the test "adds an item" and make it pass. Test command: pnpm test cart. Known files: src/cart.ts', sig)
    expect(r).toMatchObject({ role: 'implement', writable: true, status: 'done', filesTouched: ['src/cart.ts', 'test/cart.test.ts'], decisions: ['keep money in cents'] })
    expect(r.tests).toEqual({ command: 'pnpm test cart', result: '1 passed' })
    expect(r.workspace).toEqual({ changed: 2, paths: ['src/cart.ts', 'test/cart.test.ts'] })

    const p = w.calls[0]!.prompt
    expect(p.startsWith('# Work order for "cart" (delegated inside phase "pair")')).toBe(true)
    expect(p).toContain('## Work order\nDo this, and only this.\nAdd the test "adds an item"')
    expect(p).toContain('## Skill instructions: implement')
    expect(p).toContain('## Reference skill: tdd')
    expect(p).toContain('## Reference skill: testing')
    expect(p).toContain('As a shopper')                                    // the story block travels with the order
    expect(p).toContain('You may edit project files and run commands')
    expect(p).not.toContain('You are read-only')

    const after = await readTask(proj, 'cart')
    expect(after.frontmatter).toMatchObject({ phase: before.frontmatter.phase, status: before.frontmatter.status, retries: 0, review_loops: 0 })
    expect(getSection(after.body, 'Handoffs')).toMatch(/delegate implement in pair -> spawn \(skill: implement@builtin \+tdd@builtin,testing@builtin, packet: \d+ chars\) => done/)
    expect(getSection(after.body, 'Decisions')).toContain('keep money in cents (from implement)')
    expect(getSection(after.body, 'Evidence')).toContain('implement reported `pnpm test cart` => 1 passed (subagent-reported, unverified)')
  })

  it('a writable child can edit and run commands, but never the orchestrator, delegation or the human', async () => {
    const w = world(() => done())
    await delegateWork(w.deps, proj, 'cart', 'implement', 'do it', sig)
    const deny = new Set(w.calls[0]!.toolDeny)
    for (const t of ['subagent', 'ask_user_question', 'odd_task_advance', 'odd_task_note', 'odd_task_check', 'odd_task_unblock', 'odd_delegate', 'odd_dispatch', 'mcp__engram__mem_save']) {
      expect(deny.has(t), `${t} must be hidden`).toBe(true)
    }
    for (const t of ['write', 'edit', 'bash', 'pwsh']) expect(deny.has(t), `${t} must stay available`).toBe(false)
  })

  it('a done without test evidence counts as failed: unverified work is not accepted', async () => {
    const w = world(() => done({ tests_command: undefined, tests_result: undefined }))
    const r = await delegateWork(w.deps, proj, 'cart', 'implement', 'do it', sig)
    expect(r.status).toBe('failed')
    expect(r.summary).toMatch(/without test evidence/)
    expect(r.warnings).toContain('done without test evidence')
    const t = await readTask(proj, 'cart')
    expect(getSection(t.body, 'Evidence')).toContain('warning (implement): done without test evidence')
    expect(t.frontmatter.retries).toBe(0)                                  // a delegate failure is not a phase failure
  })

  it('the orchestrator re-verifies with verify_command and overrides a child that claims success', async () => {
    const cfgPath = join(proj, '.odd', 'config.yml')
    const yaml = await readFile(cfgPath, 'utf8')
    const marker = '# verify_command: "" # orchestrator-run check after the child reports done (e.g. your test command)'
    expect(yaml).toContain(marker)
    await writeFile(cfgPath, yaml.replace(marker, 'verify_command: "pnpm test"'))
    const w = world(() => done())
    const exec: ExecFn = async (cmd) => (cmd === 'pnpm test' ? { code: 1, output: '2 failed' } : { code: 0, output: '' })
    const r = await delegateWork({ ...w.deps, exec }, proj, 'cart', 'implement', 'do it', sig)
    expect(r.status).toBe('failed')
    expect(r.summary).toContain('orchestrator verification failed (exit 1)')
    expect(getSection((await readTask(proj, 'cart')).body, 'Evidence')).toContain('orchestrator verified `pnpm test` => exit 1')
  })

  it('detects commits the child made despite the rule, using git rather than its word', async () => {
    const w = world((_r, git) => { git.head = 'bbb222'; return done() })
    const r = await delegateWork(w.deps, proj, 'cart', 'implement', 'do it', sig)
    expect(r.warnings.join(' ')).toMatch(/created commits \(HEAD moved\)/)
    expect(getSection((await readTask(proj, 'cart')).body, 'Evidence')).toContain('HEAD moved')
  })

  it('needs_input hands the question back; a crash or abort is a failed result, not an exception', async () => {
    const ask = world(() => ({ stopReason: 'completed', outputText: '', structured: { status: 'needs_input', summary: 'unclear', question: 'Cents or decimals?' } }))
    expect(await delegateWork(ask.deps, proj, 'cart', 'implement', 'do it', sig)).toMatchObject({ status: 'needs_input', question: 'Cents or decimals?' })
    const crash = world(() => ({ stopReason: 'aborted', outputText: '' }))
    expect(await delegateWork(crash.deps, proj, 'cart', 'implement', 'do it', sig)).toMatchObject({ status: 'failed', summary: expect.stringMatching(/stopReason "aborted"/) })
    const t = await readTask(proj, 'cart')
    expect(t.frontmatter.status).toBe('todo')
    expect(getSection(t.body, 'Handoffs')!.split('\n')).toHaveLength(2)     // both attempts are traced
  })

  it('refuses bad requests with actionable errors', async () => {
    const w = world(() => done())
    await expect(delegateWork(w.deps, proj, 'cart', 'ghost', 'x', sig)).rejects.toThrow(/Unknown delegate role "ghost". Available: implement, explore/)
    await expect(delegateWork(w.deps, proj, 'cart', 'implement', '   ', sig)).rejects.toThrow(/work order is empty/)
    await mutateTask(proj, 'cart', (t, c) => advance(t, c, { outcome: 'blocked', summary: 'stuck' }))
    await expect(delegateWork(w.deps, proj, 'cart', 'implement', 'x', sig)).rejects.toThrow(/is blocked; delegation only works on todo\/in_progress/)
  })

  it('detects a task that moved on while the subagent was running', async () => {
    const w = world(async () => { await mutateTask(proj, 'cart', (t, c) => advance(t, c, { outcome: 'done', summary: 'moved on' })); return done() })
    await expect(delegateWork(w.deps, proj, 'cart', 'implement', 'x', sig)).rejects.toThrow(/Task changed while the subagent was running/)
  })

  it('an oversized order is clipped instead of flooding the child', async () => {
    const w = world(() => done())
    await delegateWork(w.deps, proj, 'cart', 'implement', `${'a'.repeat(9000)}TAIL_MARKER`, sig)
    expect(w.calls[0]!.prompt).not.toContain('TAIL_MARKER')
  })
})

describe('delegateWork: explore', () => {
  const answer = (extra: Record<string, unknown> = {}): RunResult => ({
    stopReason: 'completed', outputText: '',
    structured: { status: 'done', summary: 'The cart total is computed in src/cart.ts:42', findings: ['src/cart.ts:42 - total()'], ...extra },
  })

  it('is read-only: no edit tools and no shell, nothing but a Handoffs line lands in the task file', async () => {
    const w = world(() => answer())
    const before = await readTask(proj, 'cart')
    const r = await delegateWork(w.deps, proj, 'cart', 'explore', 'Where is the cart total computed?', sig)
    expect(r).toMatchObject({ role: 'explore', writable: false, status: 'done', findings: ['src/cart.ts:42 - total()'] })
    const deny = new Set(w.calls[0]!.toolDeny)
    for (const t of ['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'subagent', 'odd_task_note']) expect(deny.has(t), t).toBe(true)
    expect(w.calls[0]!.prompt).toContain('You are read-only')
    expect(w.calls[0]!.prompt).toContain('Where is the cart total computed?')
    expect(w.calls[0]!.prompt).not.toContain('## Reference skill')
    const after = await readTask(proj, 'cart')
    for (const s of sectionNames(before.body).filter((n) => n !== 'Handoffs')) expect(getSection(after.body, s), s).toBe(getSection(before.body, s))
    expect(getSection(after.body, 'Handoffs')).toContain('delegate explore in pair')
  })

  it('warns when a read-only role leaves new changes in the workspace', async () => {
    const w = world((_r, git) => { git.status = ['src/oops.ts']; return answer() })
    expect((await delegateWork(w.deps, proj, 'cart', 'explore', 'q', sig)).warnings.join(' ')).toMatch(/read-only role left new changes/)
  })

  it('clips a long answer so it cannot flood the orchestrator back', async () => {
    const w = world(() => answer({ details: `### Notes\n${'x'.repeat(9000)}` }))
    const r = await delegateWork(w.deps, proj, 'cart', 'explore', 'q', sig)
    expect(r.details!.length).toBeLessThanOrEqual(4001)
  })
})

describe('formatDelegateReport', () => {
  it('tells the orchestrator what is verified and what is not, and what to do next', async () => {
    const w = world((_r, git) => { git.head = 'ccc'; git.status = ['a.ts']; return done() })
    const out = formatDelegateReport(await delegateWork(w.deps, proj, 'cart', 'implement', 'do it', sig))
    expect(out).toContain('delegate implement: status=done')
    expect(out).toContain('files touched (reported): src/cart.ts, test/cart.test.ts')
    expect(out).toContain('workspace now (git status): 1 changed path(s): a.ts')
    expect(out).toContain('tests (reported by the subagent, not yet verified by you): pnpm test cart => 1 passed')
    expect(out).toContain('WARNING: The subagent created commits')
    expect(out).toContain('wait for their go-ahead')
  })
  it('a question is relayed with instructions; a read-only answer has no go-ahead hint', async () => {
    const q = formatDelegateReport(await delegateWork(world(() => ({ stopReason: 'completed', outputText: '', structured: { status: 'needs_input', summary: 's', question: 'Cents?' } })).deps, proj, 'cart', 'implement', 'x', sig))
    expect(q).toContain('QUESTION for the human: Cents?')
    expect(q).toContain('call odd_delegate again with the answer inside the order')
    const e = formatDelegateReport(await delegateWork(world(() => ({ stopReason: 'completed', outputText: '', structured: { status: 'done', summary: 'it is in a.ts:1' } })).deps, proj, 'cart', 'explore', 'x', sig))
    expect(e).not.toContain('go-ahead')
  })
})

describe('config', () => {
  it('ships implement (writable, shell, tests required) and explore (read-only) with a file threshold of 3', () => {
    const c = mergeConfig({})
    expect(c.limits.delegate_over_files).toBe(3)
    expect(c.delegate.implement).toMatchObject({ readonly: false, allow_shell: true, require_tests: true, skills: ['tdd', 'testing'] })
    expect(c.delegate.explore).toMatchObject({ readonly: true, allow_shell: false, require_tests: false })
  })
  it('is overridable, removable and validated', () => {
    expect(mergeConfig({ delegate: { implement: { skills: [] } } }).delegate.implement).toMatchObject({ skills: [], require_tests: true })
    expect(Object.keys(mergeConfig({ delegate: { explore: null } }).delegate)).toEqual(['implement'])
    expect(() => mergeConfig({ limits: { delegate_over_files: -1 } })).toThrow(/delegate_over_files/)
    expect(() => mergeConfig({ delegate: { 'Bad Name': { provider: 'spawn' } } })).toThrow(/delegate."Bad Name"/)
    expect(() => mergeConfig({ delegate: { implement: { require_tests: 'yes' as never } } })).toThrow(/require_tests/)
  })
  it('THE GUARD: every odd_* tool the adapter registers is hidden from every kind of subagent', () => {
    const f = fakeCtx()
    registerAll(f.ctx, { rootDir: '.odd' })
    const odd = [...f.tools.keys()].filter((n) => n.startsWith('odd_'))
    expect(odd.length).toBeGreaterThan(15)
    for (const t of odd) expect(CHILD_DENY, `${t} is missing from CHILD_DENY: a subagent could call it`).toContain(t)
    for (const role of [...Object.values(DEFAULT_CONFIG.dispatch), ...Object.values(DEFAULT_CONFIG.delegate)]) {
      for (const t of odd) expect(effectiveDeny(role)).toContain(t)
    }
  })
})

describe('the tool, brief reads and context hygiene (adapter)', () => {
  const setup = () => {
    const f = fakeCtx()
    const started: any[] = []
    ;(f.ctx as any).subagents = {
      startActivation: async (spec: any) => {
        started.push({ provider: spec.provider, request: spec.request })
        return {
          result: Promise.resolve({ stopReason: 'completed', structured: { status: 'done', summary: 'it is in a.ts:1', findings: ['a.ts:1 - total'] }, output: [] }),
          dispose: async () => {},
        }
      },
    }
    registerAll(f.ctx, { rootDir: '.odd', home, builtinDirs: [SKILLS] })
    return { f, started, call: (n: string, a: any = {}, e: any = sessionExec(proj)) => f.call(n, a, e) }
  }

  it('odd_delegate runs a subagent with the right request and reports back compactly', async () => {
    const { started, call } = setup()
    const out = await call('odd_delegate', { name: 'cart', role: 'explore', order: 'Where is the total computed?' })
    expect(out).toContain('delegate explore: status=done')
    expect(out).toContain('a.ts:1 - total')
    expect(started[0].provider).toBe('spawn')
    expect(started[0].request.prompt[0].text).toContain('Where is the total computed?')
    expect(started[0].request.maxDepth).toBe(1)
  })
  it('odd_delegate needs the calling agent, refuses unknown roles and blocked tasks', async () => {
    const { call } = setup()
    await expect(call('odd_delegate', { name: 'cart', role: 'explore', order: 'q' }, {})).rejects.toThrow(/exec\.agent was undefined/)
    await expect(call('odd_delegate', { name: 'cart', role: 'nope', order: 'q' })).rejects.toThrow(/Unknown delegate role "nope"/)
    await call('odd_task_create', { name: 'later', type: 'feature', blocked_by: 'cart' })
    await expect(call('odd_delegate', { name: 'later', role: 'explore', order: 'q' })).rejects.toThrow(/is blocked by cart/)
  })

  it('odd_task_read is brief by default: history and long reports stay out, Evidence keeps its tail', async () => {
    const { call } = setup()
    await call('odd_task_note', { name: 'cart', section: 'Evidence', text: Array.from({ length: 30 }, (_, i) => `- evidence line ${i + 1}`).join('\n') })
    await call('odd_task_note', { name: 'cart', section: 'Reviews', text: '### code-review (loop 1)\nLONG REVIEW TEXT' })
    await call('odd_task_note', { name: 'cart', section: 'Handoffs', text: '- earlier handoff' })
    const brief = await call('odd_task_read', { name: 'cart' })
    expect(brief).toContain('As a shopper')                                // the working sections stay
    expect(brief).not.toContain('LONG REVIEW TEXT')
    expect(brief).not.toContain('earlier handoff')
    expect(brief).not.toContain('## Log')
    expect(brief).toContain('evidence line 30')
    expect(brief).not.toContain('evidence line 1\n')
    expect(brief).toContain('[... 15 earlier lines omitted]')
    expect(brief).toMatch(/\[odd\] brief view: omitted Log, Handoffs, Reviews; Evidence shows the last 15 lines\. Call odd_task_read with view "full"/)
    const full = await call('odd_task_read', { name: 'cart', view: 'full' })
    expect(full).toContain('LONG REVIEW TEXT')
    expect(full).toContain('evidence line 1\n')
    expect(full).not.toContain('brief view')
    expect(brief.length).toBeLessThan(full.length)
  })

  it('the header states the delegation threshold for inline phases only, and 0 means always', async () => {
    const { call } = setup()
    expect(await call('odd_task_read', { name: 'cart' })).toContain('Delegate with odd_delegate (roles: implement, explore) when a step touches more than 3 files')
    const cfgPath = join(proj, '.odd', 'config.yml')
    await writeFile(cfgPath, (await readFile(cfgPath, 'utf8')).replace('delegate_over_files: 3', 'delegate_over_files: 0'))
    expect(await call('odd_task_read', { name: 'cart' })).toContain('Delegate every implementation step with odd_delegate (role implement)')
    await createTask(proj, { name: 'rev', type: 'feature', phase: 'code-review' })
    expect(await call('odd_task_read', { name: 'rev' })).not.toContain('context budget')   // dispatched phases run in a subagent already
  })

  it('finishing a phase reminds the human that /compact or a fresh session is safe', async () => {
    const { call } = setup()
    expect(await call('odd_task_advance', { name: 'cart', outcome: 'done', summary: 'tests green' })).toContain('/odd-resume cart')
    expect(await call('odd_task_advance', { name: 'cart', outcome: 'needs_input', summary: 'q', question: 'ok?' })).not.toContain('/compact')
  })
})
