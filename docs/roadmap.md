# Roadmap (12 months)

Each milestone has exit criteria. Do not start the next milestone until the current one's exit criteria pass. Re-verify `research/agent-hooks.md` and `research/prior-art.md` at the start of each milestone.

Month numbers count from the start of building, not from a calendar date.

## Progress

**2026-11-10.** At the owner's request the first build session went for a visible end-to-end slice instead of finishing M0 first. Built, with tests:

- M0: repo tooling and CI config (not yet run on GitHub), raw hook payload capture (`concurext capture on`).
- M1: daemon, store, localhost API with token, auto-start, fail-open shim, repo identity, indexer for TypeScript and Python, intent capture, relevance engine, leases, notice renderer and sanitizer with injection tests, `init` and `status`.

Still open before M1 can exit:

- M0: benchmark fixture and runner with real headless agents, baseline numbers, 20+ real hook payload fixtures.
- M1: FS watcher, `concurext doctor`, plugin packaging, `concurext.toml`, hook latency measured on more than a demo run, two weeks of daily use.

No M1 exit criterion has been measured yet. The scripted scenarios in the test suite (S1, S3, S4, S5) show the mechanics work. They do not measure catch rate with real agents.

**2026-11-10, later the same day.** The owner moved the relay ahead of canary merges and the Codex and Cursor adapters, because the motivating case is two people on two machines. A first slice of M4 is built, with tests (see ADR 0006 for the trust model and its gaps):

- Relay server (WebSocket), repo channels, latest snapshot per member for late joiners.
- End-to-end encryption with a per-repo team key, signed envelopes, self-certifying member ids.
- Daemon keeps working when the relay is down, reconnects and resyncs.
- `concurext team create|join|invite|list|leave` and `concurext relay`.

**2026-11-10, third round.** The owner asked for GitHub sign-in, automatic attachment to a repo, and easy adding and removing of members. The invite and team-key model was replaced the same day (ADR 0007 supersedes ADR 0006): identity is an SSH signature checked against GitHub's public key listing, the member list is committed in `concurext.toml`, and each snapshot is encrypted per member, so removal needs no key rotation. `concurext login` and `concurext team init|add|remove|sync|list` replace the invite commands.

Still open in M4: sign-in for people without an SSH key on GitHub (OAuth or a gist proof), hosts other than GitHub, `privacy: strict`, a self-host container, a hosted instance, relay persistence. The M4 exit test (two real machines, four agents, benchmark S1 to S3) has not been run. The scripted two-machine scenarios pass on one computer over localhost.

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
- Intent capture from prompts and the todo tool.
- Relevance engine (touch sets, relevance rule, priorities, budgets, watermarks).
- Leases (auto acquire, renew, expire, release).
- Notice renderer with the security preamble and sanitizer (ADR 0005), with injection tests.
- `concurext init` (writes Claude Code hook config), `concurext status`, `concurext board`, `concurext doctor`.
- Claude Code plugin packaging.

**Exit:**
- Benchmark: scenarios S1 (contract change) and S3 (same symbol) caught pre-merge in 80%+ of runs.
- S4 (no overlap): zero notices besides the board; under 400 injected tokens per session-hour.
- Hook p95 latency under 150 ms on Windows.
- Builder has used it daily for 2 weeks on real multi-agent work.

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
- Public alpha decision point: open-source the core or stay private (see `open-questions.md`).

**Exit:** one mixed session (Claude Code + Codex + Cursor on one repo) works end to end on the benchmark.

## M4: Team relay (months 6 to 8)

- Relay server (WebSocket), repo channels, last-state snapshot for late joiners.
- GitHub OAuth, repo membership check.
- End-to-end encryption with a team key; `privacy: strict` mode.
- Daemon keeps working when the relay is down; reconnect and resync.
- Self-host container. Hosted instance for paid plan.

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
