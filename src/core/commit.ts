import { execFile } from 'node:child_process'
import { posix } from 'node:path'
import type { CommitConfig } from './config'
import { loadConfig, mutateTask, readTask } from './store'
import { appendToSection } from './task'

/**
 * Deterministic commits. The agent proposes, the human approves the exact messages and files in the
 * conversation, and only then does the commit skill call odd_commit. Everything below holds even if the
 * agent is wrong: protected branches, explicit files only, nothing else staged, no secrets, hooks never
 * skipped, and git is run WITHOUT a shell so a message can never inject a command.
 * Out of scope on purpose: push, merge, tag, amend, rebase, reset, stash, --no-verify.
 */

export class CommitError extends Error {}

export interface GitResult { code: number; stdout: string; output: string }
export type GitFn = (args: string[], cwd: string) => Promise<GitResult>

/** git via execFile: arguments are an array, never a shell string. */
export const execGit: GitFn = (args, cwd) =>
  new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 10 * 60_000, maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return resolve({ code: 127, stdout: '', output: 'git is not installed or not on PATH' })
      }
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
      resolve({ code, stdout, output: stdout + (stderr ? `\n${stderr}` : '') })
    })
  })

const clip = (s: string, n = 1500) => (s.length > n ? s.slice(0, n) + '…' : s)

export function splitMessage(message: string, maxSubject: number): { subject: string; body: string } {
  const lines = message.replace(/\r\n/g, '\n').trim().split('\n')
  const subject = (lines[0] ?? '').trim()
  if (!subject) throw new CommitError('The commit message is empty. Give a subject line (and a body only when the why is not obvious).')
  if (subject.length > maxSubject) {
    throw new CommitError(`The subject is ${subject.length} characters; the limit is ${maxSubject}. Shorten it and move detail to the body.`)
  }
  return { subject, body: lines.slice(1).join('\n').trim() }
}

/** Files only, inside the repository, one per entry. */
export function normalizePaths(raw: string[]): string[] {
  const out: string[] = []
  for (const r of raw) {
    const p = r.trim()
    if (!p) continue
    if (p.includes('\0')) throw new CommitError('A path contains a NUL character')
    if (p.startsWith('-')) throw new CommitError(`"${p}" starts with "-" and could be read as a git option`)
    if (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) throw new CommitError(`"${p}" is absolute; use paths relative to the repository root`)
    if (p.endsWith('/')) throw new CommitError(`"${p}" is a directory; list the files, not directories`)
    const n = posix.normalize(p.replace(/^\.\//, ''))
    if (n === '..' || n.startsWith('../')) throw new CommitError(`"${p}" points outside the repository`)
    if (!out.includes(n)) out.push(n)
  }
  if (!out.length) throw new CommitError('No files given. List the exact files of this commit, one per line.')
  if (out.length > 200) throw new CommitError('More than 200 files in one commit; split it.')
  return out
}

const globToRegex = (g: string) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$')
const EXEMPT = /\.(example|sample|template)$/i

export function isSecretLike(path: string, denyGlobs: string[]): boolean {
  const base = path.split('/').pop() ?? path
  if (EXEMPT.test(base)) return false
  return denyGlobs.some((g) => globToRegex(g).test(base))
}

export function parseStatus(stdout: string): { xy: string; path: string }[] {
  const parts = stdout.split('\0')
  const out: { xy: string; path: string }[] = []
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!
    if (!e) continue
    out.push({ xy: e.slice(0, 2), path: e.slice(3) })
    if (e[0] === 'R' || e[0] === 'C') i++          // the next entry is the original name
  }
  return out
}

export interface CommitResult {
  hash: string
  subject: string
  branch: string
  files: string[]
  summary: string
  remaining: { count: number; paths: string[] }
}

export async function commitFiles(git: GitFn, cwd: string, input: { message: string; paths: string[] }, cfg: CommitConfig): Promise<CommitResult> {
  const { subject, body } = splitMessage(input.message, cfg.max_subject)
  const paths = normalizePaths(input.paths)

  const inside = await git(['rev-parse', '--is-inside-work-tree'], cwd)
  if (inside.code !== 0) throw new CommitError(`This project is not a git repository (${clip(inside.output.trim(), 200)})`)
  const branch = (await git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd)).stdout.trim()
  if (!branch) throw new CommitError('HEAD is detached. Switch to a branch before committing.')
  if (cfg.protected_branches.includes(branch)) {
    throw new CommitError(`"${branch}" is a protected branch. Create a feature branch first (the human creates it), then commit there.`)
  }

  const status = await git(['status', '--porcelain', '-z', '-uall'], cwd)
  if (status.code !== 0) throw new CommitError(`git status failed: ${clip(status.output)}`)
  const changed = new Set(parseStatus(status.stdout).map((e) => e.path))
  for (const p of paths) {
    if (!changed.has(p)) throw new CommitError(`"${p}" has no changes to commit. Check the path: it must be a file listed by git status.`)
    if (isSecretLike(p, cfg.deny_globs)) {
      throw new CommitError(`"${p}" looks like a secret or credential file and is never committed. Leave it out (and add it to .gitignore).`)
    }
  }

  const staged = (await git(['diff', '--cached', '--name-only', '-z'], cwd)).stdout.split('\0').filter(Boolean)
  const extra = staged.filter((p) => !paths.includes(p))
  if (extra.length) {
    throw new CommitError(`These files are already staged but are not part of this commit: ${extra.join(', ')}. Unstage them (git restore --staged) or include them in the plan.`)
  }

  const add = await git(['add', '--', ...paths], cwd)
  if (add.code !== 0) throw new CommitError(`git add failed: ${clip(add.output)}`)

  // Hooks run (no --no-verify, ever). If one rejects the commit, put the index back as it was.
  const commit = await git(['commit', '-m', subject, ...(body ? ['-m', body] : [])], cwd)
  if (commit.code !== 0) {
    await git(['reset', '-q', '--', ...paths], cwd)
    throw new CommitError(`git commit failed. Hooks are never skipped; nothing was committed and the files are unstaged again.\n${clip(commit.output, 3000)}`)
  }

  const show = await git(['show', '--stat', '--format=%h %s', '-1'], cwd)
  const [first = '', ...stat] = show.stdout.trim().split('\n')
  const left = parseStatus((await git(['status', '--porcelain', '-z', '-uall'], cwd)).stdout).map((e) => e.path)
  return {
    hash: first.split(' ')[0] ?? '',
    subject,
    branch,
    files: paths,
    summary: stat.join('\n').trim(),
    remaining: { count: left.length, paths: left.slice(0, 20) },
  }
}

/** Gate by task phase, commit, and trace it in the task file (section Commits). */
export async function commitForTask(
  cwd: string, name: string, input: { message: string; paths: string }, rootDir?: string, git: GitFn = execGit,
): Promise<CommitResult> {
  const cfg = await loadConfig(cwd, rootDir)
  const task = await readTask(cwd, name, rootDir)
  const { phase, status } = task.frontmatter
  if (!cfg.commit.phases.includes(phase)) {
    throw new CommitError(`Commits are only allowed while a task is in phase ${cfg.commit.phases.join(' or ')}; "${name}" is in "${phase}". Work is committed after review and verification, in ship.`)
  }
  if (status === 'blocked' || status === 'needs_input') throw new CommitError(`Task "${name}" is ${status}; resolve that before committing.`)

  const result = await commitFiles(git, cwd, { message: input.message, paths: input.paths.split(/\r?\n/) }, cfg.commit)
  const shown = result.files.slice(0, 8).join(', ') + (result.files.length > 8 ? ', ...' : '')
  await mutateTask(cwd, name, (t) => ({
    ...t,
    body: appendToSection(t.body, 'Commits', `- ${new Date().toISOString()} ${result.hash} ${result.subject} (${result.files.length} file(s): ${shown})`),
  }), rootDir)
  // Recording the commit modified the task file, so what is left must be read again to be truthful.
  const after = await git(['status', '--porcelain', '-z', '-uall'], cwd)
  if (after.code === 0) {
    const left = parseStatus(after.stdout).map((e) => e.path)
    result.remaining = { count: left.length, paths: left.slice(0, 20) }
  }
  return result
}

/** ODD's own record: it notes every commit in the task file, so `.odd/` is always slightly ahead of the last commit. */
const isOddRecord = (p: string) => p === '.odd' || p.startsWith('.odd/')

export function formatCommit(r: CommitResult): string {
  const project = r.remaining.paths.filter((p) => !isOddRecord(p))
  const odd = r.remaining.paths.filter(isOddRecord)
  const more = r.remaining.count > r.remaining.paths.length ? ', ...' : ''
  const left = [
    project.length ? `${project.length} project path(s) still uncommitted: ${project.join(', ')}${more}` : 'no project changes left',
    odd.length ? `ODD's own record is modified (${odd.join(', ')}): expected, ODD notes each commit there. Commit it last if the project tracks .odd/, otherwise leave it.` : '',
  ].filter(Boolean).join('\n')
  return [`committed ${r.hash} on ${r.branch}: ${r.subject}`, r.summary, left, 'Nothing was pushed. Hooks ran. Next commit of the approved plan, or hand the push and the PR to the human.']
    .filter(Boolean).join('\n')
}
