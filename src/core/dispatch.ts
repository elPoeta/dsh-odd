import { effectiveDeny, skillFor, type OddConfig, type RoleConfig } from './config'
import { REPORT_SCHEMA, parseReport, toAdvanceInput, type SubagentReport } from './contract'
import type { ExecFn } from './exec'
import { buildPacket } from './packet'
import { loadResolvedSkill } from './registry'
import { loadConfig, mutateTask, readTask } from './store'
import { appendLog, appendToSection, type Task } from './task'
import { advance, type AdvanceInput } from './workflow'

export interface RunRequest {
  label: string
  prompt: string
  outputSchema: typeof REPORT_SCHEMA
  role: RoleConfig
  /** Tool names to hide from the child (not yet intersected with registered tools). */
  toolDeny: string[]
  signal: AbortSignal
}
export interface RunResult { stopReason: string; structured?: unknown; outputText: string }

/** Transport-neutral subagent client. The host adapter implements it over ctx.subagents. */
export interface SubagentClient { run(req: RunRequest): Promise<RunResult> }

export interface DispatchDeps {
  client: SubagentClient
  exec: ExecFn
  now?: () => Date
  /** Directories with the plugin's own skills (lowest precedence). */
  builtinDirs?: string[]
}

export interface DispatchReport {
  phase: string
  outcome: AdvanceInput['outcome']
  status: string
  nextPhase: string
  summary: string
  question?: string
  findings: number
}

export function phaseMode(cfg: OddConfig, phase: string): 'subagent' | 'inline' {
  return cfg.dispatch[phase] ? 'subagent' : 'inline'
}

/** Where a phase's full report lands in the task file. */
const REPORT_SECTIONS: Record<string, string> = { 'code-review': 'Reviews', verify: 'Verification' }
const MAX_DETAILS_CHARS = 8000

const clip = (s: string, n = 2000) => (s.length > n ? s.slice(0, n) + '…' : s)

/**
 * The subagent could not even be started (service missing, provider unknown, capability rejected).
 * That is a problem of the setup, not a result of the phase: it must not spend a retry or block the task.
 */
export class SubagentStartError extends Error {}

/** Runs a child and validates its report. Every failure mode becomes a `failure` string, except a start error. */
async function runChild(client: SubagentClient, req: RunRequest): Promise<{ report?: SubagentReport; failure?: string }> {
  try {
    const res = await client.run(req)
    if (res.stopReason !== 'completed') return { failure: `subagent ended with stopReason "${res.stopReason}"` }
    try { return { report: parseReport(res.structured) } } catch (e) { return { failure: `invalid report: ${(e as Error).message}` } }
  } catch (e) {
    if (e instanceof SubagentStartError) throw e
    return { failure: `subagent crashed: ${(e as Error).message}` }
  }
}

/** Trace a start failure in the Log without touching status, phase or retries, then tell the caller. */
async function reportStartFailure(cwd: string, name: string, what: string, e: SubagentStartError, rootDir?: string): Promise<never> {
  await mutateTask(cwd, name, (t) => appendLog(t, 'orchestrator', `${what} could not start the subagent: ${e.message}`), rootDir)
  throw new Error(
    `${what} could not start the subagent: ${e.message}. The task was NOT changed and no retry was used. ` +
    `Check the setup with /odd-doctor, or run this work inline.`,
  )
}

/**
 * Orchestrator step: build a minimal handoff packet, run the phase in a clean
 * subagent, validate its report, verify independently, then record everything
 * in the md and advance. The subagent never writes the md.
 */
export async function dispatchPhase(
  deps: DispatchDeps, cwd: string, name: string, signal: AbortSignal, rootDir?: string,
): Promise<DispatchReport> {
  const now = () => deps.now?.() ?? new Date()
  const cfg = await loadConfig(cwd, rootDir)
  const task = await readTask(cwd, name, rootDir)
  const { phase, status } = task.frontmatter
  if (status !== 'todo' && status !== 'in_progress') {
    throw new Error(`Task "${name}" is ${status}; dispatch only works on todo/in_progress tasks`)
  }
  const role = cfg.dispatch[phase]
  if (!role) throw new Error(`Phase "${phase}" is not dispatchable (no dispatch.${phase} in config). Run it inline.`)
  const skill = await loadResolvedSkill(cwd, cfg, skillFor(cfg, phase), { builtinDirs: deps.builtinDirs })
  const extraSkills = []
  for (const name of role.skills) extraSkills.push(await loadResolvedSkill(cwd, cfg, name, { builtinDirs: deps.builtinDirs }))

  let diff: string | undefined
  let diffError: string | undefined
  if (role.include_diff) {
    const d = await deps.exec(cfg.diff_command, cwd)
    if (d.code === 0) diff = d.output
    else { diff = ''; diffError = `\`${cfg.diff_command}\` exited ${d.code}` }
  }
  const prompt = buildPacket({ task, phase, skillName: skill.name, skillText: skill.text, extraSkills, role, diff, diffError })

  // ---- run the child; every failure mode becomes a recorded outcome
  let child: { report?: SubagentReport; failure?: string }
  try {
    child = await runChild(deps.client, {
      label: `${name}:${phase}`, prompt, outputSchema: REPORT_SCHEMA, role, toolDeny: effectiveDeny(role, cfg.memory.server_name), signal,
    })
  } catch (e) {
    if (e instanceof SubagentStartError) return reportStartFailure(cwd, name, `Dispatching "${phase}"`, e, rootDir)
    throw e
  }
  const { report, failure } = child

  // ---- independent verification (never trust "tests pass")
  const evidence: string[] = []
  let verification: string | undefined
  if (report && report.status === 'done' && role.verify_command) {
    const v = await deps.exec(role.verify_command, cwd)
    evidence.push(`- orchestrator verified \`${role.verify_command}\` => exit ${v.code}`)
    if (v.code !== 0) verification = `orchestrator verification failed (exit ${v.code}): ${clip(v.output, 500)}`
  }
  if (report?.tests_command) {
    evidence.push(`- ${phase} reported \`${report.tests_command}\` => ${report.tests_result ?? 'no result'} (subagent-reported, unverified)`)
  }

  let input: AdvanceInput
  if (failure) input = { outcome: 'failed', summary: failure, actor: `subagent:${phase}` }
  else if (verification) input = { outcome: 'failed', summary: verification, actor: `subagent:${phase}` }
  else {
    const n = report!.findings.length
    const summary = n ? `${report!.summary} (${n} findings, see Evidence)` : report!.summary
    input = toAdvanceInput(phase, report!, summary)
  }
  if (report) for (const f of report.findings) evidence.push(`- ${phase} finding (loop ${task.frontmatter.review_loops + 1}): ${f}`)

  const extras = extraSkills.length ? ` +${extraSkills.map((x) => `${x.name}@${x.source}`).join(',')}` : ''
  const handoff =
    `- ${now().toISOString()} ${phase} -> ${role.provider} (skill: ${skill.name}@${skill.source}${extras}, packet: ${prompt.length} chars` +
    `${diff !== undefined ? `, diff: ${diff.length} chars` : ''}) => ${input.outcome}: ${clip(input.summary, 300)}`

  const after = await mutateTask(cwd, name, (t: Task, c) => {
    if (t.frontmatter.phase !== phase || (t.frontmatter.status !== 'todo' && t.frontmatter.status !== 'in_progress')) {
      throw new Error('Task changed while the subagent was running; re-read it before dispatching again')
    }
    let next = { ...t, body: appendToSection(t.body, 'Handoffs', handoff) }
    for (const d of report?.decisions ?? []) next = { ...next, body: appendToSection(next.body, 'Decisions', `- ${d} (from ${phase})`) }
    for (const e of evidence) next = { ...next, body: appendToSection(next.body, 'Evidence', e) }
    // The full write-up (review / verification) is part of the trace, kept apart from the compact Evidence lines.
    if (report?.details?.trim()) {
      const section = REPORT_SECTIONS[phase] ?? 'Reviews'
      const entry = `### ${phase} (loop ${t.frontmatter.review_loops + 1}, ${now().toISOString()})\n${clip(report.details.trim(), MAX_DETAILS_CHARS)}`
      next = { ...next, body: appendToSection(next.body, section, entry) }
    }
    return advance(next, c, input, now())
  }, rootDir)

  return {
    phase,
    outcome: input.outcome,
    status: after.frontmatter.status,
    nextPhase: after.frontmatter.phase,
    summary: input.summary,
    question: input.question,
    findings: report?.findings.length ?? 0,
  }
}

export function formatReport(r: DispatchReport): string {
  const head = `phase=${r.phase} outcome=${r.outcome} -> status=${r.status} phase=${r.nextPhase}`
  if (r.status === 'needs_input') return `${head}\nAsk the human: ${r.question}\nThen call odd_task_answer and odd_dispatch again.`
  if (r.status === 'blocked') return `${head}\nBLOCKED: ${r.summary}\nStop and tell the human.`
  return `${head}\n${r.summary}\nRead the task with odd_task_read for the updated Next step.`
}

// ===================================================================== delegation

export interface DelegateReport {
  role: string
  writable: boolean
  status: 'done' | 'needs_input' | 'blocked' | 'failed'
  summary: string
  question?: string
  filesTouched: string[]
  tests?: { command: string; result: string }
  decisions: string[]
  findings: string[]
  details?: string
  warnings: string[]
  /** Ground truth from git, independent of what the subagent claims. */
  workspace?: { changed: number; paths: string[] }
}

const MAX_ORDER_CHARS = 8000
const MAX_RESULT_DETAILS = 4000
const parsePorcelain = (out: string) => out.split('\n').map((l) => l.slice(3).trim()).filter(Boolean)

async function gitHead(deps: DispatchDeps, cwd: string): Promise<string | undefined> {
  const r = await deps.exec('git rev-parse HEAD', cwd)
  return r.code === 0 ? r.output.trim() : undefined
}

/**
 * Hand ONE unit of work to a clean-context subagent without leaving the current phase.
 * Unlike dispatchPhase it never advances the workflow: the orchestrator stays the navigator,
 * reads the report, shows the human what changed and decides the next order. The point is to keep
 * file reads, edits and test output out of the orchestrator's context window.
 */
export async function delegateWork(
  deps: DispatchDeps, cwd: string, name: string, roleName: string, order: string, signal: AbortSignal, rootDir?: string,
): Promise<DelegateReport> {
  const now = () => deps.now?.() ?? new Date()
  const cfg = await loadConfig(cwd, rootDir)
  const task = await readTask(cwd, name, rootDir)
  const { phase, status } = task.frontmatter
  if (status !== 'todo' && status !== 'in_progress') {
    throw new Error(`Task "${name}" is ${status}; delegation only works on todo/in_progress tasks`)
  }
  const role = cfg.delegate[roleName]
  if (!role) throw new Error(`Unknown delegate role "${roleName}". Available: ${Object.keys(cfg.delegate).join(', ') || 'none'}`)
  const text = order.trim()
  if (!text) throw new Error('The work order is empty. Say what to do, which tests or criteria it covers, and where to look.')

  const skill = await loadResolvedSkill(cwd, cfg, roleName, { builtinDirs: deps.builtinDirs })
  const extraSkills = []
  for (const n of role.skills) extraSkills.push(await loadResolvedSkill(cwd, cfg, n, { builtinDirs: deps.builtinDirs }))
  const prompt = buildPacket({
    task, phase, skillName: skill.name, skillText: skill.text, extraSkills, role, workOrder: clip(text, MAX_ORDER_CHARS),
  })

  const headBefore = await gitHead(deps, cwd)
  const before = await deps.exec('git status --porcelain', cwd)
  const pathsBefore = before.code === 0 ? parsePorcelain(before.output) : undefined

  let child: { report?: SubagentReport; failure?: string }
  try {
    child = await runChild(deps.client, {
      label: `${name}:${roleName}`, prompt, outputSchema: REPORT_SCHEMA, role, toolDeny: effectiveDeny(role, cfg.memory.server_name), signal,
    })
  } catch (e) {
    if (e instanceof SubagentStartError) return reportStartFailure(cwd, name, `Delegating "${roleName}"`, e, rootDir)
    throw e
  }
  const { report, failure } = child

  const warnings: string[] = []
  const evidence: string[] = []
  let outcome: DelegateReport['status'] = failure ? 'failed' : report!.status
  let summary = failure ?? report!.summary

  if (report?.status === 'done') {
    if (role.require_tests && !(report.tests_command?.trim() && report.tests_result?.trim())) {
      outcome = 'failed'
      summary = `${roleName} reported done without test evidence (tests_command and tests_result are required), so the work counts as unverified`
      warnings.push('done without test evidence')
    }
    if (outcome === 'done' && role.verify_command) {
      const v = await deps.exec(role.verify_command, cwd)
      evidence.push(`- orchestrator verified \`${role.verify_command}\` => exit ${v.code}`)
      if (v.code !== 0) { outcome = 'failed'; summary = `orchestrator verification failed (exit ${v.code}): ${clip(v.output, 500)}` }
    }
  }

  // Ground truth from git: did the child commit, and what does the workspace look like now?
  const headAfter = await gitHead(deps, cwd)
  if (headBefore && headAfter && headBefore !== headAfter) {
    warnings.push('The subagent created commits (HEAD moved). The rule is never commit: review `git log` and undo what you do not want.')
  }
  const after = await deps.exec('git status --porcelain', cwd)
  let workspace: DelegateReport['workspace']
  if (after.code === 0) {
    const paths = parsePorcelain(after.output)
    workspace = { changed: paths.length, paths: paths.slice(0, 20) }
    // A read-only role must not leave new changes (modifications to files that were already dirty are not detectable here).
    if (role.readonly && !role.allow_shell && pathsBefore && paths.some((p) => !pathsBefore.includes(p))) {
      warnings.push('A read-only role left new changes in the workspace. Inspect `git status`.')
    }
  }

  if (report?.tests_command) evidence.push(`- ${roleName} reported \`${report.tests_command}\` => ${report.tests_result ?? 'no result'} (subagent-reported, unverified)`)
  for (const w of warnings) evidence.push(`- warning (${roleName}): ${w}`)

  const extras = extraSkills.length ? ` +${extraSkills.map((x) => `${x.name}@${x.source}`).join(',')}` : ''
  const handoff =
    `- ${now().toISOString()} delegate ${roleName} in ${phase} -> ${role.provider} (skill: ${skill.name}@${skill.source}${extras}, ` +
    `packet: ${prompt.length} chars) => ${outcome}: ${clip(summary, 300)}`

  await mutateTask(cwd, name, (t: Task) => {
    if (t.frontmatter.phase !== phase || (t.frontmatter.status !== 'todo' && t.frontmatter.status !== 'in_progress')) {
      throw new Error('Task changed while the subagent was running; re-read it')
    }
    let next: Task = { ...t, body: appendToSection(t.body, 'Handoffs', handoff), frontmatter: { ...t.frontmatter, updated: now().toISOString() } }
    if (outcome === 'done') for (const d of report?.decisions ?? []) next = { ...next, body: appendToSection(next.body, 'Decisions', `- ${d} (from ${roleName})`) }
    for (const e of evidence) next = { ...next, body: appendToSection(next.body, 'Evidence', e) }
    return next
  }, rootDir)

  return {
    role: roleName,
    writable: !role.readonly,
    status: outcome,
    summary,
    question: report?.status === 'needs_input' ? report.question : undefined,
    filesTouched: report?.files_touched ?? [],
    tests: report?.tests_command ? { command: report.tests_command, result: report.tests_result ?? 'no result' } : undefined,
    decisions: report?.decisions ?? [],
    findings: report?.findings ?? [],
    details: report?.details ? clip(report.details.trim(), MAX_RESULT_DETAILS) : undefined,
    warnings,
    workspace,
  }
}

export function formatDelegateReport(r: DelegateReport): string {
  const lines = [`delegate ${r.role}: status=${r.status}`, `summary: ${r.summary}`]
  if (r.question) {
    lines.push(`QUESTION for the human: ${r.question}`, 'Ask the human, then call odd_delegate again with the answer inside the order, and record it under Decisions.')
  }
  if (r.filesTouched.length) lines.push(`files touched (reported): ${r.filesTouched.join(', ')}`)
  if (r.workspace) {
    const more = r.workspace.changed > r.workspace.paths.length ? ', ...' : ''
    lines.push(`workspace now (git status): ${r.workspace.changed} changed path(s)${r.workspace.paths.length ? `: ${r.workspace.paths.join(', ')}${more}` : ''}`)
  }
  if (r.tests) lines.push(`tests (reported by the subagent, not yet verified by you): ${r.tests.command} => ${r.tests.result}`)
  if (r.decisions.length) lines.push(`decisions: ${r.decisions.join(' | ')}`)
  if (r.findings.length) lines.push(`findings:\n${r.findings.slice(0, 10).map((f) => `- ${f}`).join('\n')}`)
  if (r.details) lines.push(r.details)
  for (const w of r.warnings) lines.push(`WARNING: ${w}`)
  if (r.writable && r.status === 'done') {
    lines.push('Next: show the human what changed (test names, files, red and green evidence) and wait for their go-ahead. Tick Test list items only after you saw them pass.')
  }
  return lines.join('\n')
}
