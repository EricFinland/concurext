# Concurext

Shared awareness for parallel AI coding agents.

When you run several coding agents at once (Claude Code, Codex, Cursor), each in its own worktree, they cannot see each other. One changes a function signature while another writes new callers of the old one. Two of them build the same rate limiter. Nobody finds out until the merge breaks.

Concurext is a local daemon that watches every agent session, keeps a symbol-level map of who is touching what and why, and drops a short, structured notice into an agent's context **only when its work overlaps with another agent's**. No overlap, no tokens spent.

**Status:** design phase. No code yet.

## How it works (planned)

- **Hooks, not a proxy.** Integrates through each agent's native hook system. Never sits between you and the model API.
- **Contracts, not diffs.** Tracks exported signatures and types with tree-sitter. Function body changes stay quiet; a changed signature that you call gets flagged.
- **Relevance first.** Notices go out only when touch sets intersect, within strict token budgets.
- **Advisory leases.** Agents get told when they step into code another live agent is editing. Leases expire, so a crashed agent never locks anything.
- **Canary merges.** Every few minutes, a trial merge of all active worktrees runs your typecheck in a scratch worktree and tells the responsible agents what broke.
- **Local first.** Single-machine mode needs no account and sends nothing off the machine. A team relay (later) carries end-to-end encrypted metadata, never source code.

## Docs

| Doc | What it covers |
|---|---|
| [docs/design.md](docs/design.md) | Full design: architecture, data model, relevance engine, conflict handling, integrations, security |
| [docs/roadmap.md](docs/roadmap.md) | 12-month milestones with exit criteria |
| [docs/benchmark.md](docs/benchmark.md) | Scenario benchmark used to measure every milestone |
| [docs/decisions/](docs/decisions/) | Architecture decision records |
| [docs/research/agent-hooks.md](docs/research/agent-hooks.md) | Verified hook APIs for Claude Code, Codex and Cursor |
| [docs/research/prior-art.md](docs/research/prior-art.md) | Existing tools and what to learn from them |
| [docs/research/naming.md](docs/research/naming.md) | Name research and clearance |
| [docs/open-questions.md](docs/open-questions.md) | Decisions still to make |
| [docs/origin-brief.md](docs/origin-brief.md) | The brief this started from |
| [schemas/event.schema.json](schemas/event.schema.json) | Event envelope schema (v1) |

## License

Private. License to be decided (see open questions).
