import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SubagentStartError, delegateWork, dispatchPhase, type RunRequest, type SubagentClient } from '../src/core/dispatch'
import { createTask, initOdd, readTask } from '../src/core/store'
import { getSection } from '../src/core/task'
import { registerAll } from '../src/host/adapter'
import { fakeCtx, sessionExec } from './fake-ctx'
import { shippedSkillsDir } from './shipped'

/**
 * Found in a real session on dsh 0.2.2-rc.5: odd_dispatch failed with
 * `cannot get property "subagents" without inject`, and every failed attempt spent one of the phase's
 * retries, so a third failure would have BLOCKED a task whose work was fine. A subagent that could not be
 * started is a setup problem, not a result of the phase.
 */
let home: string, proj: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'odd-sf-'))
  proj = join(home, 'proj')
  await mkdir(join(proj, '.git'), { recursive: true })
  await initOdd(proj)
  await createTask(proj, { name: 'charts', type: 'feature', goal: 'charts coverage', phase: 'code-review' })
})
afterEach(() => rm(home, { recursive: true, force: true }))

const sig = new AbortController().signal
const exec = async () => ({ code: 0, output: '+x' })
const failing = (make: () => Error): SubagentClient => ({ run: async (_r: RunRequest) => { throw make() } })
const deps = (client: SubagentClient) => ({ client, exec, builtinDirs: [shippedSkillsDir()] })

describe('a subagent that cannot be started does not burn retries or block the task', () => {
  it('dispatch: repeated start failures leave the task untouched (only the Log notes them)', async () => {
    const client = failing(() => new SubagentStartError('cannot get property "subagents" without inject'))
    for (let i = 0; i < 5; i++) {                                       // more than max_step_retries (2)
      await expect(dispatchPhase(deps(client), proj, 'charts', sig)).rejects.toThrow(/could not start the subagent.*task was NOT changed and no retry was used.*\/odd-doctor/s)
    }
    const t = await readTask(proj, 'charts')
    expect(t.frontmatter).toMatchObject({ status: 'todo', phase: 'code-review', retries: 0, review_loops: 0 })
    expect(getSection(t.body, 'Log')!.match(/could not start the subagent/g)).toHaveLength(5)
    expect(getSection(t.body, 'Handoffs') ?? '').toBe('')               // nothing was handed off
  })

  it('contrast: a child that STARTED and crashed is a failed attempt and does use a retry', async () => {
    const client = failing(() => new Error('child crashed mid-run'))
    const r = await dispatchPhase(deps(client), proj, 'charts', sig)
    expect(r).toMatchObject({ outcome: 'failed', summary: expect.stringMatching(/subagent crashed: child crashed mid-run/) })
    expect((await readTask(proj, 'charts')).frontmatter.retries).toBe(1)
  })

  it('delegation: a start failure is reported and recorded in the Log, with no handoff and no state change', async () => {
    const client = failing(() => new SubagentStartError('starting the "spawn" subagent was rejected: UNSUPPORTED_CAPABILITY'))
    await expect(delegateWork(deps(client), proj, 'charts', 'explore', 'where is x?', sig)).rejects.toThrow(/Delegating "explore" could not start the subagent.*UNSUPPORTED_CAPABILITY/s)
    const t = await readTask(proj, 'charts')
    expect(t.frontmatter).toMatchObject({ status: 'todo', retries: 0 })
    expect(getSection(t.body, 'Handoffs') ?? '').toBe('')
    expect(getSection(t.body, 'Log')).toContain('Delegating "explore" could not start the subagent')
  })

  it('end to end through the tools, with the REAL Cordis failure for an un-injected service', async () => {
    const f = fakeCtx()
    Object.defineProperty(f.ctx, 'subagents', { get() { throw new Error('cannot get property "subagents" without inject') } })
    registerAll(f.ctx, { rootDir: '.odd', home, builtinDirs: [shippedSkillsDir()] })
    const call = (n: string, a: any) => f.call(n, a, sessionExec(proj))
    for (let i = 0; i < 4; i++) {
      await expect(call('odd_dispatch', { name: 'charts' })).rejects.toThrow(/subagents service is not available[\s\S]*no retry was used/)
    }
    await expect(call('odd_delegate', { name: 'charts', role: 'explore', order: 'q' })).rejects.toThrow(/could not start the subagent/)
    expect((await readTask(proj, 'charts')).frontmatter).toMatchObject({ status: 'todo', retries: 0 })
  })
})

describe('/odd-doctor', () => {
  const run = async (f: ReturnType<typeof fakeCtx>, agent: unknown) =>
    (await f.commands.get('odd-doctor').handler({ commandId: 'c', agent, rawInput: '', signal: sig })) as { kind: string; text: string }

  it('reports each surface ODD needs, and says plainly what is missing', async () => {
    const f = fakeCtx()
    ;(f.ctx as any).subagents = { startActivation: async () => ({}) }
    registerAll(f.ctx, { rootDir: '.odd', home, builtinDirs: [shippedSkillsDir()] })
    const agent = { steer: async () => {}, session: { header: { cwd: proj, agentPreset: 'odd' } } }
    const ok = await run(f, agent)
    expect(ok.kind).toBe('success')
    expect(ok.text).toContain(`ok       project: ${proj} (preset odd)`)
    expect(ok.text).toContain('ok       .odd/config.yml: loads')
    expect(ok.text).toContain('ok       subagents service: found')
    expect(ok.text).toMatch(/ok       tools: \d+ odd_\* tools registered/)
    expect(ok.text).toContain('ok       /odd-resume: agent.steer is available')
    expect(ok.text).toMatch(/(ok|MISSING)  +git:/)                       // depends on the machine; it must always be reported

    const g = fakeCtx()                                                  // a profile with no subagents and an agent without steer
    registerAll(g.ctx, { rootDir: '.odd', home, builtinDirs: [shippedSkillsDir()] })
    const bad = await run(g, { session: { header: { cwd: proj } } })
    expect(bad.text).toContain('MISSING  subagents service: not found')
    expect(bad.text).toContain('MISSING  /odd-resume: agent.steer is not available')
  })

  it('says so when the project is not initialized', async () => {
    const f = fakeCtx()
    registerAll(f.ctx, { rootDir: '.odd', home, builtinDirs: [shippedSkillsDir()] })
    const fresh = join(home, 'fresh')
    await mkdir(join(fresh, '.git'), { recursive: true })
    expect((await run(f, { session: { header: { cwd: fresh } } })).text).toContain('MISSING  .odd: not initialized here')
  })
})
