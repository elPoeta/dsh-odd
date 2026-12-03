/**
 * SubagentClient over ctx.subagents.
 *
 * dsh 0.2.2-rc.5 (VERIFIED in a real session; the first version of this file followed older docs and failed):
 *   ctx.subagents.startActivation({ provider, label, request: { prompt: ContentBlock[], parent, outputSchema?,
 *     maxDepth?, toolFilter?, persona? }, signal, delivery: 'caller' }) -> SubagentRun
 * Older releases (docs/subsystems/subagent.md): ctx.subagents.start(provider, { label, prompt, parent, signal, ... }).
 * startActivation is preferred; start is used only when startActivation does not exist, so the plugin keeps
 * working across the rc releases.
 *   run.result -> { output: ContentBlock[], structured?, stopReason };  run.dispose() MUST always be called.
 *
 * The service is read as `ctx.subagents`, which requires `subagents` in the plugin's `inject` (src/index.ts).
 * Without it Cordis throws `cannot get property "subagents" without inject`.
 * toolFilter is a ToolRestriction ({ allow?, deny? }). ctx.tools.restrict rejects unknown names and empty
 * filters, so deny names are intersected with the registered tools and an empty filter is omitted.
 * A start that fails is reported as SubagentStartError: a setup problem, which must not burn a retry.
 */
import { pickKnown } from '../core/config'
import { SubagentStartError, type RunRequest, type RunResult, type SubagentClient } from '../core/dispatch'
import { textBlock, type AnyCtx } from './api'

function blocksToText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  return blocks.map((b) => (b && typeof b === 'object' && typeof (b as any).text === 'string' ? (b as any).text : '')).join('')
}

/** Global view of registered tool names. Undefined when the registry cannot be read. */
export function registeredToolNames(ctx: AnyCtx): string[] | undefined {
  try {
    const schemas = ctx.tools?.schemas?.()
    if (!Array.isArray(schemas)) return undefined
    return schemas.map((s: any) => s?.name).filter((n: unknown): n is string => typeof n === 'string')
  } catch { return undefined }
}

/** The subagents service, or undefined when this profile does not have a usable one. */
export function getSubagents(ctx: AnyCtx): any {
  let svc: any
  try { svc = ctx.subagents } catch { /* not injected: try the harness lookup below */ }
  if (!svc) { try { svc = typeof ctx.get === 'function' ? ctx.get('subagents') : undefined } catch { svc = undefined } }
  return svc && (typeof svc.startActivation === 'function' || typeof svc.start === 'function') ? svc : undefined
}

export function createSubagentClient(ctx: AnyCtx, parent: unknown): SubagentClient {
  return {
    async run(req: RunRequest): Promise<RunResult> {
      const subagents = getSubagents(ctx)
      if (!subagents) {
        throw new SubagentStartError('The subagents service is not available in this profile (enable the subagent plugins)')
      }
      const deny = pickKnown(req.toolDeny, registeredToolNames(ctx))
      const options = {
        prompt: [textBlock(req.prompt)],
        parent,
        outputSchema: req.outputSchema,
        maxDepth: req.role.max_depth,
        ...(deny.length ? { toolFilter: { deny } } : {}),
        ...(req.role.persona ? { persona: req.role.persona } : {}),
      }
      let run: any
      try {
        run = typeof subagents.startActivation === 'function'
          ? await subagents.startActivation({ provider: req.role.provider, label: req.label, request: options, signal: req.signal, delivery: 'caller' })
          : await subagents.start(req.role.provider, { label: req.label, signal: req.signal, ...options })
      } catch (e) {
        // rejected before any work happens: unknown provider, UNSUPPORTED_CAPABILITY, invalid schema...
        throw new SubagentStartError(`starting the "${req.role.provider}" subagent was rejected: ${(e as Error).message}`)
      }
      try {
        const r = await run.result
        return { stopReason: String(r.stopReason), structured: r.structured, outputText: blocksToText(r.output) }
      } finally {
        await run.dispose()
      }
    },
  }
}
