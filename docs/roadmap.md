# Roadmap (12 months)

Each milestone has exit criteria. Do not start the next milestone until the current one's exit criteria pass. Re-verify `research/agent-hooks.md` and `research/prior-art.md` at the start of each milestone.

Month numbers count from the start of building, not from a calendar date.

## Progress

**2026-11-10.** The first build went for a visible end-to-end slice instead of finishing M0 first. Built, with tests:

- M0: repo tooling and CI config (not yet run on GitHub), raw hook payload capture (`concurext capture on`).
- M1: daemon, store, localhost API with token, auto-start, fail-open shim, repo identity, indexer for TypeScript and Python, intent capture, relevance engine, leases, notice renderer and sanitizer with injection tests, `init` and `status`.

Still open before M1 can exit:

- M0: benchmark fixture and runner with real headless agents, baseline numbers, 20+ real hook payload fixtures.
- M1: FS watcher, `concurext doctor`, plugin packaging, `concurext.toml`, hook latency measured on more than a demo run, two weeks of daily use. (`doctor` and the plugin were built on 2026-12-13, see below.)

No M1 exit criterion has been measured yet. The scripted scenarios in the test suite (S1, S3, S4, S5) show the mechanics work. They do not measure catch rate with real agents.

**2026-11-10, later the same day.** The relay moved ahead of canary merges and the Codex and Cursor adapters, because the motivating case is two people on two machines. A first slice of M4 is built, with tests (see ADR 0006 for the trust model and its gaps):

- Relay server (WebSocket), repo channels, latest snapshot per member for late joiners.
- End-to-end encryption with a per-repo team key, signed envelopes, self-certifying member ids.
- Daemon keeps working when the relay is down, reconnects and resyncs.
- `concurext team create|join|invite|list|leave` and `concurext relay`.

**2026-11-10, third round.** Teams needed GitHub sign-in, automatic attachment to a repo, and easy adding and removing of members. The invite and team-key model was replaced the same day (ADR 0007 supersedes ADR 0006): identity is an SSH signature checked against GitHub's public key listing, the member list is committed in `concurext.toml`, and each snapshot is encrypted per member, so removal needs no key rotation. `concurext login` and `concurext team init|add|remove|sync|list` replace the invite commands.

Still open in M4: sign-in for people without an SSH key on GitHub (OAuth or a gist proof), hosts other than GitHub, `privacy: strict`, a self-host container, a hosted instance, relay persistence. The M4 exit test (two real machines, four agents, benchmark S1 to S3) has not been run. The scripted two-machine scenarios pass on one computer over localhost.

**2026-12-13.** Concurext is released as open source under MIT, with nothing hosted (open questions 1 and 7). Built, with tests (142 in 10 files):

- Packaging: MIT license and package metadata, install from GitHub through `npm pack` (a one-step `npm install -g github:...` does not work with npm 11.7), and a Claude Code plugin plus marketplace in this repo (`plugin/`, `.claude-plugin/marketplace.json`). The plugin registers the hooks and calls an installed `concurext`.
- M0: CI on Linux, macOS and Windows with Node 22 and 24 (passing on all six), Dependabot, LF line endings on every platform, test git processes isolated from the developer's machine.
- M1: `concurext doctor`. Intent from Claude Code's task tools (`TaskCreate`, `TaskUpdate`), since current Claude Code (2.1.291) offers no `TodoWrite` or `MultiEdit`. `CONCUREXT_HOME` to move local state.
- A real-session harness (`npm run real-session`, see `real-session-test.md`) that runs the real Claude Code CLI in two worktrees of a throwaway repo. This is a first step toward the M0 benchmark runner. It has only been run against a scripted local model (`--mock`): the standalone CLI on the build machine was signed out, so there are 0 runs with a real model. In mock mode every hook fired, the board and notices reached the model, and the daemon's delivery records matched the transcript. 11 hook payload fixtures from those runs are committed.

What the harness found (also in design section 18 and `open-questions.md`):

- Claude Code attaches `PreToolUse` context after the tool's result, so a pre-edit (P1) notice reaches the model after the edit has landed.
- P2 notices wait for a prompt boundary, which a single-prompt headless session never has.
- On Windows, hooks that inject context took about 370 ms p50 and 460 ms max end to end, against the 150 ms p95 target. The earlier 115 ms p95 was for hooks that inject nothing.
- Existing installs must re-run `concurext init` to pick up the new `PostToolUse` matcher.
- A home folder that is itself a git repo makes folders under it that are not repos look like part of it.
- A brand-new repo with no commits is not recognized until its first commit.
- The tree-sitter grammar packages run a native install script, although only their WebAssembly files are used.

Still open:

- M0: the benchmark runner with real headless agents and baseline numbers. A first real-model run of the harness (needs a signed-in CLI). 20+ real hook payload fixtures (11 so far).
- M1: FS watcher, `concurext.toml` beyond `[team]`, hook latency within target on Windows for injecting hooks, a decision on pre-edit delivery, two weeks of daily use.
- M4: as above, minus the hosted instance, which is no longer planned.

**2026-12-13, later the same day.** The M1 filesystem watcher is built, with tests (189 in 13 files):

- Every worktree with a live hooked session is watched, so edits made through shell commands, formatters, codegen or a human in an IDE now count. Attribution follows design section 6.5: the one hooked session in the worktree, the most recent of several within 30 seconds, or unattributed. A worktree with no hooked agent can be registered with `concurext watch` and appears as `fs:<worktree folder>`.
- Checkouts, rebases, pulls, resets and bursts of more than 20 files in 2 seconds rebaseline the worktree silently. Whitespace-only changes are ignored. An edit tool call and its watcher event count once.
- Measured on Windows (`npm run bench:watcher`, 40 calls each): hook latency is unchanged with the watcher on, within run-to-run noise (no-injection PostToolUse 160 ms p50 / 176 ms p95 spawn to exit with it on, 164 / 174 off; inside the daemon 4 / 8 ms against 4 / 5 ms while files changed every 100 ms). A file write reaches a recorded delta in about 240 ms p50 and 440 ms p95, 200 ms of which is the debounce.
- Implementation calls are in design section 18. The watcher's tests have only run on Windows: Linux and macOS behavior is unverified until CI runs it.

Still open:

- M0: as above.
- M1: `concurext.toml` beyond `[team]`, hook latency within target on Windows for injecting hooks, a decision on pre-edit delivery, two weeks of daily use.
- M4: as above.

---

## M0: Skeleton and benchmark (weeks 1 to 2)

Build the measuring stick before the product.

- Repo tooling: TypeScript, Node 22+, vitest, biome, CI on Windows, macOS and Linux.
- Benchmark fixture repo and scenario runner (see `benchmark.md`), runnable with Concurext off. Record the baseline.
- `concurext hook <event>` shim that only logs stdin to a file, installed into Claude Code. Use it for a week of real work to collect real hook payloads (save sanitized samples as test fixtures).

**Exit:** baseline benchmark numbers recorded; 20+ real hook payload fixtures committed.

## M1: Single-machine core for Claude Code (weeks 3 to 8)

- Daemon: registry, SQLite store, localhost API with token, auto-start from shim, fail-open shim with 300 ms budget.
- Repo identity from `git rev-parse --git-common-dir`.
- Indexer: tree-sitter for TypeScript and Python, symbol IDs, contract extraction and normalization, contract diffs.
- FS watcher for registered workspaces.
- Intent capture from prompts and the todo tool (the task tools in current Claude Code).
- Relevance engine (touch sets, relevance rule, priorities, budgets, watermarks).
- Leases (auto acquire, renew, expire, release).
- Notice renderer with the security preamble and sanitizer (ADR 0005), with injection tests.
- `concurext init` (writes Claude Code hook config), `concurext status`, `concurext board`, `concurext doctor`.
- Claude Code plugin packaging.

**Exit:**
- Benchmark: scenarios S1 (contract change) and S3 (same symbol) caught pre-merge in 80%+ of runs.
- S4 (no overlap): zero notices besides the board; under 400 injected tokens per session-hour.
- Hook p95 latency under 150 ms on Windows.
- Used daily for 2 weeks on real multi-agent work.

## M2: Canary merges, Codex, MCP (months 3 to 4)

- Canary merge runner (snapshot via temp index, scratch worktree, sequential merge, check command, attribution).
- Codex CLI adapter.
- MCP server with the five tools.
- Duplicate-intent detection, threshold tuned on S2.
- Optional git pre-commit hook.

**Exit:** S2 (duplicate work) and S6 (break only visible after merge) caught in 80%+ of runs. Canary never modifies a user worktree (test it).

## M3: Cursor and polish (month 5)

- Cursor adapter (post-edit delivery).
- `concurext status --watch` terminal UI, OS notifications for human escalation.
- Contract-bearing non-code files: SQL migrations, OpenAPI, package manifests (whole-file granularity).
- Public alpha decision point: open-source the core or stay private (see `open-questions.md`). Decided 2026-12-13: open source, MIT.

**Exit:** one mixed session (Claude Code + Codex + Cursor on one repo) works end to end on the benchmark.

## M4: Team relay (months 6 to 8)

- Relay server (WebSocket), repo channels, last-state snapshot for late joiners.
- GitHub OAuth, repo membership check.
- End-to-end encryption with a team key; `privacy: strict` mode.
- Daemon keeps working when the relay is down; reconnect and resync.
- Self-host container. Hosted instance for paid plan (not planned as of 2026-12-13: each team runs its own relay, see `open-questions.md` item 7).

**Exit:** two machines, four agents, benchmark S1 to S3 pass across machines. Relay operator cannot read payloads (test with a relay-side dump).

## M5: Team product (months 9 to 10)

- Web dashboard: who is working on what, leases, canary history, token overhead.
- Org policies: protected modules (always notify, or enforce), per-repo budgets.
- GitHub integration: PR comments listing in-flight overlapping work when a PR opens.

**Exit:** 3 to 5 external teams using it weekly; measured reduction in broken merges vs their own baseline.

## M6: Enterprise and scale (months 11 to 12)

- SSO, audit log, on-prem relay.
- More languages (Go, Rust, Java are the likely next three; pick by user demand).
- Monorepo performance: lazy indexing, parse cache, large-repo benchmark.
- Optional language-server backend for more accurate reference graphs.

**Exit:** a 1M+ line monorepo indexes lazily with no noticeable hook latency change.
