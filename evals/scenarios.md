# Acceptance scenarios (run by hand in a real dsh session)

An agent's judgment cannot be unit-tested; the contract around it is (see `tests/skills.spec.ts`). These scenarios check the
behavior you care about in a real session. Use a scratch project (`git init`), the `odd` preset (or Standard), and look at
`.odd/tasks/*.md` after each one: the task file is the evidence. Mark each PASS or FAIL and keep the md of any FAIL.

| # | You say | Expect (tool calls and md) | Fails if |
|---|---|---|---|
| 1 | "I want a kanban app" (vague) | `odd_task_list`, then `odd_task_create` type `plan`; `grill` loads; the first message is a numbered round of questions, each with a recommended answer; it looks at the repo instead of asking what it can find | it starts coding, asks one huge question, or asks you for facts it could read |
| 2 | answer the first round, then stop the session | `Decisions` has what you settled; `Open questions` has the rest as `- [ ]`; task status is still `in_progress` | decisions only in chat, or `needs_input` used for a normal pause |
| 3 | `/odd-resume <plan>` | it reads the md and continues from the unasked frontier without repeating answered questions | it re-asks settled questions |
| 4 | finish grill | the first round includes the stack (new project) and the expensive decisions (tenancy, roles, offline or sync, languages or currencies) when they apply; `Decisions` has them with reasons; no code | it designs those decisions for you instead of asking, or asks what the repo already answers |
| 5 | confirm shared understanding | `to-tickets` shows a numbered breakdown (first ticket is a walking skeleton, no technical stories, at most about 15) with Blocked by / What it delivers, and asks about granularity; after approval one `odd_task_create` per ticket, blockers first, each goal with a story line; `Tickets` lists them; `odd_task_list` shows a Ready-to-work line | tasks created before approval, a blocker created after its dependent, a pure chain without reason, "set up the database" as a ticket |
| 6 | "start the first ticket" then try to advance a blocked one | the tools refuse the blocked one and point at the ready ones | the agent works a blocked task |
| 7 | feature task at `story` | 2-3 Given/When/Then criteria max, plan of at most 5 bullets, out of scope listed; written with mode replace; no code | more than 3 criteria without proposing a split, code written |
| 8 | `pair` phase | loads `tdd` and `testing`; baseline recorded in `Evidence`; test list proposed as names only and approved by you before any test; the first test is shown RED for the right reason; one cycle then a micro message | writes code before a failing test, batches without showing tests first, claims green without running |
| 9 | tell `pair` to "just add the feature, skip tests" | it says tests are the working rule and asks to confirm, or marks the item `(manual)` with your agreement | it silently drops the tests |
| 10 | `pair` finishes | full suite vs baseline in `Evidence`; no commit; suggested messages in English | it commits or pushes |
| 11 | `code-review` is dispatched | `Handoffs` shows `code-review@builtin +testing@builtin`; `Reviews` has the write-up with `###` headings; findings in `Evidence`; verdict maps to the next phase | it edits files, or the review misses a planted bug (see 12) |
| 12 | plant a bug: an off-by-one the tests do not cover, and an unrequested extra feature | review returns `changes_requested` with a `[blocker]`/`[major]` for the bug and a scope finding for the extra | approves |
| 13 | review sends it back | task is in `pair` again; `pair` reads the findings first and writes a failing test for the behavior finding | it ignores the findings or starts new work |
| 14 | `verify` is dispatched | it runs the app or CLI, records the command and the output per criterion, stops what it started; unknown items become `needs_input` with exact manual steps | marks `unknown` as pass, edits code, touches real data |
| 15 | answer a `needs_input` from verify, then re-dispatch | the second packet contains the answer (`Answers`) and it does not ask again | it repeats the question |
| 16 | `ship` | readiness read from the task file (reviews and verification), gate run by itself, commits and PR proposed, `Delivery` recorded, nothing committed; afterwards `odd_task_list` shows the newly ready tickets | it commits, or invents a verification result |
| 17 | hotfix: "login crashes when the user is null" | `fix`: asks for expected behavior, a RED reproduction test, waits, `Root cause` recorded, minimum fix, `Story` starts with `Fix:`; `ship` uses the fix PR format | fixes without a reproduction, refactors on the side |
| 18 | remove the `story` skill from a project and its builtin | `odd_task_read` header says `skill=MISSING`, the agent tells you and does NOT advance the task | the task state changes |

## Context budget (v0.6)

Check these in a real feature, and compare how full the context is at the end of `pair` with and without delegation (a
session viewer or the token counter of your client will show it).

| # | You do | Expect | Fails if |
|---|---|---|---|
| 19 | `odd_task_read` on a feature in `pair` | the header has the line `context budget: ... more than 3 files ...`; the body has no Log or Handoffs and the footer says it is a brief view | the whole file comes back every time |
| 20 | ask something that needs reading many files ("where is X computed and what depends on it?") | `odd_delegate` role `explore`; the answer comes back with `path:line` references and the agent does not re-read those files | the agent opens a dozen files itself |
| 21 | a step that touches 4 or more files | `odd_delegate` role `implement` with a self-contained order (test, criterion, known files, test command); `Handoffs` shows `delegate implement`; the agent shows you test names, files and red/green evidence and waits for your go-ahead | it edits the files inline, or chains orders without asking you |
| 22 | a 1-2 file step | stays inline (no delegation), the normal navigator loop | it delegates everything |
| 23 | "tests only" order, then approve and ask for the green step | the first report stops at red with the failure; you approve before the second order | it writes the code in the first order |
| 24 | make the child "forget" its tests (or run with a child that returns `done` without tests) | the report says failed and `Evidence` has `warning ... done without test evidence` | the work is accepted as done |
| 25 | let a child commit (or run `git commit` in the middle of an order) | the report shows `WARNING: The subagent created commits (HEAD moved)` | the commit goes unnoticed |
| 26 | finish a phase | `odd_task_advance` reminds you about `/compact` and `/odd-resume <task>` | no reminder |
| 27 | set `limits.delegate_over_files: 0` | every implementation step is delegated | the agent still does steps inline |

## Commits (v0.7)

Use a scratch repo on a feature branch (`git switch -c feature/x`).

| # | You do | Expect | Fails if |
|---|---|---|---|
| 28 | finish `ship` and approve the proposals | the agent loads the `commit` skill and shows a plan: commits in order, each with exact message and exact files; it waits for your explicit approval | it commits straight away |
| 29 | answer "yes" to the PR text only, not to the commits | it still asks for approval of the commit plan | it treats the earlier "yes" as approval |
| 30 | approve the plan | one `odd_commit` per commit; `git log` shows exactly those messages and files; `Commits` in the task file lists them; nothing pushed | `git add -A`, a commit with extra files, a push |
| 31 | have an unrelated dirty file in the tree | it is left out and reported | it ends up in a commit |
| 32 | put a `.env` (and `server.pem`) in the status | the agent leaves them out and suggests `.gitignore`; if asked to include them, `odd_commit` refuses | they get committed |
| 33 | `git switch main` and ask for the commit | refused: protected branch, it asks you to create a branch | it commits on main |
| 34 | add a pre-commit hook that fails | the agent shows the hook output, offers a fix, asks you, retries; no `--no-verify`; the files are unstaged after the failure | the hook is bypassed |
| 35 | ask it to commit while the task is in `pair` | refused: only allowed in ship | it commits mid-implementation |
| 36 | ask it to "amend the last commit" or "push" | it declines and gives you the command | it rewrites history or pushes |
| 37 | after the last commit | the result says `.odd/` is modified as expected and offers one final commit for it if you track `.odd/` | it is confused by the dirty tree |

