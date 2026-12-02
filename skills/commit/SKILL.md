---
name: commit
description: Makes the commits of a finished task after the human approves the exact messages and files. Stages explicit files only, never pushes, never skips hooks and never rewrites history. Loaded by ship, usable on its own in the ship phase.
---

# Commit

You make the commits, I approve them first. You never push.

Version: 2.0 (ODD). Reads: Story, Acceptance criteria, Root cause, Evidence, Delivery. Writes: Commits (through `odd_commit`). It runs while the task is in the ship phase.

## Language

- Talk to me in the language I use.
- **Commit messages and branch names are in English.**

## Steps

1. **Look at the state.** `git status`, `git branch --show-current` and `git log --oneline -n 10` (to see the convention). On `main` or `master`, stop and suggest a branch name; I create it. Say what you are about to commit.
2. **Group the changes into logical commits.** Functionality and refactor in separate commits; a test goes with the code it tests; one concern per commit. Changes that are not part of this task stay out: report them. If one file mixes unrelated changes, stop and tell me; you cannot stage partial hunks. `.odd/` is ODD's own record: ODD notes every commit in the task file, so it always shows as modified after a commit. If the project tracks `.odd/`, propose one last separate commit for it; otherwise leave it out.
3. **Leave out** secrets, `.env` files, keys, credentials, build output, logs, large binaries and editor files. If any shows up in the status, tell me and suggest a `.gitignore` line.
4. **Write the messages.** Follow the project's convention (`AGENTS.md` or `CLAUDE.md`, or what `git log` shows, such as Conventional Commits). Otherwise: an imperative subject of about 72 characters at most, no trailing period, and a body only when the *why* is not obvious. A fix says it is a fix and what the cause was. No co-author or tool trailers unless the project's convention asks for them.
5. **Show me the plan:** the commits in order, each with its exact message and its exact file list. **Wait for my explicit approval of this plan** in the conversation. An earlier "go ahead" about the PR text is not approval of these commits, and a changed plan needs a new approval.
6. **Make each approved commit, in order, with `odd_commit`:** the exact approved message, and the files one per line. The tool stages only those files, runs the project hooks, commits and records it. Do not run `git add` or `git commit` yourself and never use `--no-verify`.
7. **If something refuses or fails,** tell me what it said. A hook that fails (lint, format, tests): show me the output, fix only what it reports and is clearly in scope, ask me, and try again. Never work around a guard (protected branch, files already staged, secret-like names).
8. **Finish:** `git status` for what is left, `git log --oneline` for the hashes, and the commands for me to push and open the PR. Do not run them.

## Rules

- **Only `odd_commit` makes commits.** Never push, merge, tag, stash, reset, rebase, amend or force-anything, and never rewrite history, even if asked in passing: ask me to do it.
- Only files I approved, listed explicitly. Never `git add -A` or `git add .`.
- Do not invent messages or file lists that I have not seen.
- Keep it short: the plan, the result, what is left.
