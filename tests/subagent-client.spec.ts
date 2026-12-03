import { describe, expect, it } from 'vitest'
import { REPORT_SCHEMA } from '../src/core/contract'
import { ROLE_DEFAULTS, effectiveDeny } from '../src/core/config'
import { SubagentStartError, type RunRequest } from '../src/core/dispatch'
import { createSubagentClient, getSubagents, registeredToolNames } from '../src/host/subagent-client'
import { inject as oddInject } from '../src/index'

const role = { ...ROLE_DEFAULTS, include_diff: true }
const req = (over: Partial<RunRequest> = {}): RunRequest => ({
  label: 't:code-review', prompt: 'PACKET', outputSchema: REPORT_SCHEMA, role, toolDeny: effectiveDeny(role),
  signal: new AbortController().signal, ...over,
})

function fakeCtx(opts: { tools?: string[]; result?: () => Promise<any>; startError?: Error } = {}) {
  const starts: any[] = []
  const state = { disposed: 0, legacyStarts: 0 }
  const makeRun = () => ({
    result: (opts.result ?? (async () => ({ stopReason: 'completed', structured: { status: 'done', summary: 's' }, output: [{ type: 'text', text: 'hi' }] })))(),
    dispose: async () => { state.disposed++ },
  })
  const ctx = {
    tools: { schemas: () => (opts.tools ?? ['read', 'grep', 'write', 'edit', 'bash', 'subagent', 'odd_task_advance']).map((name) => ({ name })) },
    subagents: {
      start: async () => { state.legacyStarts++; return makeRun() },
      startActivation: async (spec: any) => {
        starts.push({ provider: spec.provider, request: spec.request, signal: spec.signal, delivery: spec.delivery })
        if (opts.startError) throw opts.startError
        return makeRun()
      },
    },
  }
  return { ctx, starts, state }
}

describe('subagent client (ctx.subagents.startActivation, verified on dsh 0.2.2-rc.5)', () => {
  it('declares the subagents service as a hard dependency (Cordis throws without it)', () => {
    expect(oddInject).toContain('subagents')
    expect(oddInject).toEqual(expect.arrayContaining(['commands', 'tools']))
  })

  it('sends a text-block prompt, outputSchema, maxDepth, parent, signal and a deny-only toolFilter', async () => {
    const { ctx, starts, state } = fakeCtx()
    const parent = { id: 'agent-1' }
    const r = await createSubagentClient(ctx, parent).run(req())
    expect(starts).toHaveLength(1)
    expect(starts[0].provider).toBe('spawn')
    const s = starts[0].request
    expect(s.prompt).toEqual([{ type: 'text', text: 'PACKET' }])
    expect(s.outputSchema).toBe(REPORT_SCHEMA)
    expect(s.maxDepth).toBe(1)
    expect(s.parent).toBe(parent)
    expect(starts[0].signal).toBeInstanceOf(AbortSignal)
    expect(starts[0].delivery).toBe('caller')
    expect(Object.keys(s.toolFilter)).toEqual(['deny'])
    expect(new Set(s.toolFilter.deny)).toEqual(new Set(['write', 'edit', 'bash', 'subagent', 'odd_task_advance'])) // intersected with registered tools, no pwsh
    expect(r).toEqual({ stopReason: 'completed', structured: { status: 'done', summary: 's' }, outputText: 'hi' })
    expect(state.disposed).toBe(1)
    expect(state.legacyStarts).toBe(0)                                    // the old entry point is not used when the new one exists
  })

  it('falls back to the older start(provider, request) when startActivation does not exist', async () => {
    const calls: any[] = []
    const ctx = {
      tools: { schemas: () => [] },
      subagents: { start: async (provider: string, request: any) => { calls.push({ provider, request }); return { result: Promise.resolve({ stopReason: 'completed', structured: { status: 'done', summary: 'ok' }, output: [] }), dispose: async () => {} } } },
    }
    const r = await createSubagentClient(ctx, { id: 'a' }).run(req())
    expect(r.structured).toEqual({ status: 'done', summary: 'ok' })
    expect(calls[0].provider).toBe('spawn')
    expect(calls[0].request.prompt).toEqual([{ type: 'text', text: 'PACKET' }])
    expect(calls[0].request.signal).toBeInstanceOf(AbortSignal)
  })

  it('omits toolFilter when no denied tool is registered (restrict() rejects empty filters)', async () => {
    const { ctx, starts } = fakeCtx({ tools: ['read', 'grep'] })
    await createSubagentClient(ctx, {}).run(req())
    expect('toolFilter' in starts[0].request).toBe(false)
  })

  it('always disposes the run, even when the result rejects (a crash, not a start failure)', async () => {
    const { ctx, state } = fakeCtx({ result: () => Promise.reject(new Error('child crashed')) })
    const err = await createSubagentClient(ctx, {}).run(req()).catch((e) => e)
    expect(err.message).toMatch(/child crashed/)
    expect(err).not.toBeInstanceOf(SubagentStartError)
    expect(state.disposed).toBe(1)
  })

  it('a rejected start is a SubagentStartError (a setup problem), carrying the reason', async () => {
    const { ctx } = fakeCtx({ startError: new Error('UNSUPPORTED_CAPABILITY: toolFilter') })
    const err = await createSubagentClient(ctx, {}).run(req()).catch((e) => e)
    expect(err).toBeInstanceOf(SubagentStartError)
    expect(err.message).toMatch(/"spawn" subagent was rejected: UNSUPPORTED_CAPABILITY/)
  })

  it('a missing service is a SubagentStartError, including the real Cordis error for an un-injected service', async () => {
    const none = await createSubagentClient({ tools: { schemas: () => [] } }, {}).run(req()).catch((e) => e)
    expect(none).toBeInstanceOf(SubagentStartError)
    expect(none.message).toMatch(/subagents service is not available/)
    const strict = { tools: { schemas: () => [] }, get subagents(): never { throw new Error('cannot get property "subagents" without inject') } }
    const err = await createSubagentClient(strict, {}).run(req()).catch((e) => e)
    expect(err).toBeInstanceOf(SubagentStartError)                       // reported, not thrown raw into the phase result
    expect(getSubagents(strict)).toBeUndefined()
  })

  it('forwards persona and reads tool names from ctx.tools.schemas()', async () => {
    const { ctx, starts } = fakeCtx()
    await createSubagentClient(ctx, {}).run(req({ role: { ...role, persona: 'strict-reviewer' } }))
    expect(starts[0].request.persona).toBe('strict-reviewer')
    expect(registeredToolNames(ctx)).toContain('write')
    expect(registeredToolNames({ tools: {} })).toBeUndefined()
    expect(registeredToolNames({ tools: { schemas: () => { throw new Error('x') } } })).toBeUndefined()
  })
})
