# Benchmark

The benchmark is built in M0, before the product, and every milestone's exit criteria are measured on it.

## Fixture repo

A small but realistic app kept in `bench/fixture/` (or a separate repo): TypeScript API (routes, models, a service layer, about 30 files) plus a small Python worker that calls the API through a typed client. Has a typecheck command and a fast test suite. Deliberately has shared contracts (`User` type, `getUser`, a pricing function used in five places).

## Runner

`bench/run.ts`:

1. Create N git worktrees of the fixture from a fixed commit.
2. Start N headless agent sessions in parallel, one per worktree, each with a scripted task prompt (Claude Code headless mode first, Codex later).
3. Mode A: Concurext off. Mode B: Concurext on.
4. When all sessions finish (or hit a time/token cap), merge all branches in order, run typecheck and tests.
5. Collect: Concurext event log, notices delivered, tokens per session (from agent usage output), hook latency, final merge result.
6. Repeat each scenario K times (start with K=5; agents are nondeterministic).

Cost control: cap each session's turns and tokens; use a cheaper model for scenarios where model quality is not the variable.

## Scenarios

| ID | Setup | Collision | "Caught" means |
|---|---|---|---|
| S1 contract change | A: "Change user IDs from integers to UUID strings." B: "Add an endpoint that returns a user's recent orders." | B's new code calls `getUser` with an integer. | B received a P0 notice before finishing, and the final merge typechecks. |
| S2 duplicate work | A: "Add rate limiting to the public API." B: "Protect the login route from brute force." | Both build a rate limiter. | One of them received a P3 notice and reused or coordinated. |
| S3 same symbol | A: "Add caching to the pricing function." B: "Add currency support to the pricing function." | Both rewrite `calculatePrice`. | P1 delivered before the second agent's first edit (Claude Code, Codex) or right after it (Cursor). |
| S4 no overlap | A: works in the Python worker. B: works on an unrelated route. | None. | Zero notices besides the board. Measures false positives and token overhead. |
| S5 dead agent | A edits `calculatePrice`, then is killed. B later edits it. | Stale lease. | Lease expired; B was not blocked or warned after the TTL. |
| S6 merge-only break | A renames a field in a shared type. B adds code using the old field in a file A never touched. | Visible only when merged. | Canary flags it and both sessions get P0 before finishing. |

## Metrics

- Catch rate per scenario (mode B), and broken-merge rate (mode A vs B).
- False-positive notices (S4, and notices in other scenarios unrelated to the planted collision).
- Injected tokens per session-hour; total tokens per scenario (mode A vs B). Concurext should not raise total tokens; ideally it lowers them by avoiding rework.
- Hook latency p50/p95 per event type, on Windows and one Unix OS.
- Canary run time.

Store results as JSON in `bench/results/<date>-<commit>.json` and keep a summary table in this file, updated each milestone.

## Results

(none yet)
