# Real-session test

Everything else in this repo (unit tests, `npm run demo`, the benchmark plan) plays the agents
from a script. This harness runs real Claude Code instead: the `claude` CLI, its real hook
system, its real tools, against a throwaway repo with two git worktrees and this build of
Concurext. It answers questions no scripted test can:

- Do the hooks `concurext init` installs fire in a real session, with the payloads we expect?
- Does injected context (board and notices) reach the model, and at which hook?
- Is `PreToolUse` `additionalContext` honored without a `permissionDecision`?
- With a real model: does the second agent adapt to the first agent's contract change, so the
  merge of both branches typechecks?

Script: `scripts/real-session.mjs` (plus `scripts/mock-model.mjs`). Results stay in the OS temp
dir and are never committed.

## Running it

```sh
npm run real-session                      # S1 with two real Sonnet sessions (costs money)
npm run real-session -- --mock            # S1 against a scripted local model (free)
npm run real-session -- --smoke           # one cheap real session: auth and hooks only
node scripts/real-session.mjs --analyze <run dir>          # re-analyze, no new sessions
node scripts/real-session.mjs --analyze <run dir> --save-fixtures src/adapters/fixtures/claude-code
```

Options: `--model` (default `sonnet`), `--max-turns` (25), `--budget-usd` per session (2),
`--min-delay` and `--max-delay` in seconds for starting session B (20 and 120),
`--timeout-min` (20), `--claude <path>` (or `CLAUDE_BIN`).

Real mode needs a signed-in CLI (`claude auth status` must say `"loggedIn": true`) or an
`ANTHROPIC_API_KEY`. The harness checks this first and stops before spending anything.

### What a run does

1. Creates `concurext-real-*` in the OS temp dir with a tiny TypeScript app (`src/users.ts`
   exports `getUser(id: number)`; `report.ts`, `admin.ts` and `main.ts` call it), commits it,
   and adds worktrees `wt-a` and `wt-b` on branches `a` and `b`.
2. Runs `concurext init` in each worktree (project scope only, so the hooks go into that
   worktree's `.claude/settings.local.json` and point at this build), turns payload capture on
   and starts a daemon, all under `CONCUREXT_HOME=<run>/home`.
3. Starts session A with the S1 task (ids from numbers to UUID strings), then session B (add
   `getUserDisplayName(id)` in `src/display.ts` and use it from `src/report.ts`) once A has
   landed its first edit (but not before `--min-delay`).
4. After both exit (and the `SessionEnd` hooks), stops its own daemon (by the pid in its own
   temp `daemon.json`), commits each worktree's result on its branch, and analyzes.

Each session runs as:

```sh
claude -p --model sonnet --max-turns 25 --output-format json --permission-mode acceptEdits \
  --permission-prompts none --setting-sources project,local --strict-mcp-config \
  --max-budget-usd 2 --tools "Read,Edit,Write,Glob,Grep,TodoWrite,TaskCreate,TaskUpdate,TaskList,TaskGet" \
  --allowedTools "<same list>" --debug hooks --debug-file <run>/out/debug-<a|b>.log
```

The prompt goes in on stdin. No Bash, so a session cannot run commands or typecheck itself.

### Isolation

- `CONCUREXT_HOME` moves all daemon state (`daemon.json`, `state.db`, `daemon.log`, captured
  payloads) away from `~/.concurext`. It is read by the daemon and by the hook shim, and Claude
  Code passes its environment on to hooks. Tested in `src/util/paths.test.ts` and
  `src/cli/shim.e2e.test.ts`.
- Hooks are installed per temp worktree, never with `--user`. `--setting-sources project,local`
  keeps your own user-level hooks and plugins out of the measurement, and
  `--strict-mcp-config` keeps your MCP servers out.
- Variables of an enclosing Claude Code session (`CLAUDE*`) are dropped from the children's
  environment, so the harness behaves the same when started from inside one.
- Not isolated: Claude Code writes its usual session transcripts under
  `~/.claude/projects/<run path>/`, and it still loads `CLAUDE.md` files from directories above
  the run dir. On a machine where the temp dir sits under a home directory that has its own
  `.claude/CLAUDE.md`, that file is loaded as project instructions. It only adds context; it does not change hooks.

### Mock mode

`--mock` starts one small local HTTP server per session that speaks the streaming Messages API
and points that session's `ANTHROPIC_BASE_URL` at it (with a dummy key). Claude Code itself is
unchanged: it runs the tools, fires the hooks, records the transcript and builds every request.
Only the model's choices are scripted. The script for B is reactive: it writes
`getUserDisplayName(id: number)` unless a Concurext `contract_change` notice for `getUser` is
already in its context, and it fixes the file once such a notice arrives. A waits for B to
start before editing `userReport`, and stays alive until B is done, so both sessions overlap
and B's edit of `userReport` is a lease overlap. Every request is logged to
`<run>/out/requests-<a|b>.jsonl`, which shows exactly what text would have reached a model.

Mock mode cannot tell you whether a real model adapts. It does settle everything about
transport, payload shapes and timing, deterministically and for free.

### What it reports

Per session: the result JSON (subtype, turns, duration, cost), hook calls by event and tool
(from captured payloads), tools used (from the transcript), and every Concurext injection
found in the transcript (`hook_additional_context` attachments) with the hook it came from.
In mock mode it also checks that each injection appears in the next model request. It
compares what the daemon recorded as delivered with what the transcript shows. From the
daemon's own database: events, notices (with status), intents. Then a typecheck of branch
`a`, branch `b`, the merge of both, and branch `a` plus only the files B added (the S1
question). Hook durations come from the `durationMs` Claude Code stores on `hook_success`
attachments, which exist only for hooks that printed something.

Output: a summary on stdout and `<run>/results.json`. The run dir is kept for inspection.

## Cost per run

- Mock: $0 (no API calls leave the machine).
- Real: not measured yet (see below). The hard cap is `--budget-usd` per session, so a default
  S1 run costs at most $4.

## Results, 2026-12-13

Machine: Windows 11, Node 25.1, Git Bash, Claude Code 2.1.291.

### Real sessions: not run (environment)

A single-session `--smoke` run ended at its first API call with
`Failed to authenticate: OAuth session expired and could not be refreshed`
(`terminal_reason: api_error`, cost $0). `claude auth status` reports `"loggedIn": false` for
the standalone CLI on the test machine, which was signed out, so **none of the four
budgeted two-session real runs were made**, and the question "does a real model adapt" is
still open. The harness now checks `claude auth status` first and exits with a clear message
instead of starting sessions that cannot authenticate.

Even that failed run was informative: the project-scope hooks fired in `-p` mode
(`SessionStart`, `UserPromptSubmit`, `SessionEnd` were captured from the real CLI).

### Mock S1: three runs, identical outcome

| | Session A | Session B |
|---|---|---|
| Turns, wall time | 17, 13 s | 11, 5 s (started 4 s after A) |
| Hook calls | SessionStart 1, UserPromptSubmit 1, PreToolUse Edit 9, PostToolUse Edit 9, Read 4, TaskCreate 1, TaskUpdate 2, SessionEnd 1 | SessionStart 1, UserPromptSubmit 1, PreToolUse Write 1 and Edit 3, PostToolUse Write 1, Edit 3, Read 3, TaskCreate 1, TaskUpdate 2, SessionEnd 1 |
| Intent on the board | `Switch user ids to UUID strings` (from the task tools) | `Add getUserDisplayName helper` (from the task tools) |
| Injected | nothing | 4 blocks, 454 tokens: board at SessionStart; P0 `contract_change` getUser at PostToolUse:Write; P1 `lease_overlap` userReport at PreToolUse:Edit; P0 `contract_change` userReport at PostToolUse:Edit |
| Delivered vs seen | 0 / 0 | daemon recorded 4, transcript shows 4, all 4 in the next model request |

Typecheck: branch `a` clean; branch `b` 2 errors (expected: B adapted to a contract its own
branch does not have yet); merge of `a` and `b` clean and typechecks; `a` plus B's new
`src/display.ts` typechecks. Scripted B wrote `id: number` first (no notice yet) and fixed it
after the P0 notice arrived. Hook duration (Claude Code's measurement, injecting hooks only):
p50 370 ms, p95 454 to 463 ms over 4 samples per run.

### What worked

- `concurext init` at project scope is enough: every hook fired in headless sessions, on
  Windows, through Git Bash, with the daemon isolated by `CONCUREXT_HOME`.
- **`PreToolUse` `additionalContext` without `permissionDecision` is honored** (the
  `lease_overlap` notice reached the model). Confirmed in a live headless session.
- The board at `SessionStart` and the P0 contract notice reached B, and nothing reached A,
  which never touched B's code. Every block the daemon recorded as delivered was in the
  transcript and in the model request. No delivery was lost to the shim's time budget.
- Windows paths (backslashes, drive letter case) were matched to the right worktree and
  repo-relative files throughout.

### What did not, or needs a decision

1. **Intent came only from prompts.** Current Claude Code does not offer `TodoWrite` (or
   `MultiEdit`) at all, even when asked for in `--tools`; it uses `TaskCreate` and
   `TaskUpdate`. Fixed on this branch: the adapter parses both (shapes from the captured
   payloads), the daemon remembers each session's task subjects so `TaskUpdate {taskId,
   status: "in_progress"}` becomes the intent, and `concurext init` now hooks `TaskCreate` and
   `TaskUpdate` on `PostToolUse`. Re-run `concurext init` to pick up the new matcher.
2. **A pre-edit notice arrives after the edit.** Claude Code attaches `PreToolUse` context
   after the tool's result, in the same message as the `PostToolUse` context. Since Concurext
   never returns a `permissionDecision`, the model reads "someone else holds this symbol"
   only once its edit has landed. Fine for awareness, but the design's "before the edit"
   wording (design section on hooks) does not hold. Getting the model to reconsider first
   would need `permissionDecision: "ask"` or `"deny"`, which is the opt-in enforce mode.
3. **P2 notices never arrive in a headless session.** P2 waits for a turn boundary
   (`SessionStart` or `UserPromptSubmit`). A `claude -p` run has one prompt, so B's P2 notices
   (`User` interface changed, `edit_overlap` on report.ts) and A's (`lease_overlap`,
   `edit_overlap`) stayed pending. In S1 this matters: B read `src/users.ts` (which defines
   the changed `getUser`) before writing its caller, and that read only produced a P2. The
   P0 came after B had written the stale code. Promoting "you just read the file that defines
   a changed symbol" to P1 would have let B write correct code the first time. Not changed
   here: thresholds need benchmark numbers first.
4. **Hook latency is well over the design target on Windows.** Injecting hooks took 370 ms
   p50 and up to 463 ms end to end in Claude Code (target: p95 under 150 ms). Measured
   separately on the same machine: Git Bash startup about 45 ms, Node startup about 90 ms,
   shim plus daemon for a trivial Read about 80 ms. The rest is daemon work (parsing, git)
   on hooks that produce notices. The shim's own 300 ms budget is close to that, so on a
   slower machine notices will be deferred to a later hook more often. Claude Code records no
   duration for hooks that print nothing, so silent-hook latency is not measured yet.
5. **Environment-dependent test.** `engine.test.ts` ("ignores hook calls from outside a git
   repository") failed whenever the temp dir sits inside a git repo (for example when the home
   directory is one). Fixed by setting `GIT_CEILING_DIRECTORIES` for that test.

## Fixtures

The run that produced the committed fixtures is a mock run (real Claude Code, scripted model).
`src/adapters/fixtures/claude-code/` holds one sanitized payload per hook event and tool (11
files) and `src/adapters/claude-code.fixtures.test.ts` parses every one of them, checks the
task-tool parsing and runs the task-intent path through the engine.

## Next steps

- Sign in the CLI (`claude`, then `/login`) and run `npm run real-session` (up to four runs).
  Record per-run cost, whether B's `display.ts` takes `string` ids, and the merge typecheck
  here.
- Add a scenario with a second prompt (stream-json input) so P2 delivery at a turn boundary is
  exercised, and an S3 run (two sessions editing one function).
- Measure silent-hook latency (the shim could report its own timing when capture is on).
