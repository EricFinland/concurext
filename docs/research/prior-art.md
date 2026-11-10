# Prior art

Researched 2026-11-09. Re-check before each milestone; this space moves fast.

## Direct overlap (coordination layers for parallel coding agents)

| Project | What it does | Lesson for us |
|---|---|---|
| MCP Agent Mail (https://www.skills.sh/dicklesworthstone/mcp_agent_mail/agent-mail) | Mail-like messaging between agents, advisory file reservations, pre-commit guard that enforces reservations. | Closest prior art. File-level, pull-based (agents call tools). Our difference: symbol-level, contract-aware, pushed via hooks, canary merges. |
| Coordinaut | Task claims and scoped file ownership for 2 to 5 agents in one repo. Notes that a dead agent leaves stale ownership without a coordinator. | Ownership needs expiry. Confirms the 2 to 5 agents, one repo wedge. |
| agent-comm (https://skillselion.com/mcp/tool/io.github.keshrath/agent-comm) | Messaging, shared state, file-edit serialization. Its docs admit the tools give agents primitives but do not enforce coordination; the agent must remember to call them. | Key lesson: pull-only tools do not get called. Push via hooks (ADR 0001). |
| A2AMCP (https://mcp.directory/servers/a2amcp) | Redis-backed messaging, file locking, interface/type sharing between agents. | Interface sharing is the right instinct (similar to our contract deltas). Hard locks are the wrong default. |
| geond-agent-protocol | Local-first MCP server: shared memory, reservations, handoffs, review evidence. Tiny project. | Local-first is the expected default. |
| Agent Coordinator MCP architecture (https://glama.ai/mcp/servers/@AndrewDavidRivers/multi-agent-coordination-mcp/blob/cbb9b966612667cfffbaad342981d6feffa22299/ARCHITECTURE.md) | Proposed coordinator architecture; argues hard locks deadlock when an agent crashes or loops. | Advisory leases with TTL (ADR 0003). |
| ContextStream (https://contextstream.io/blog/share-context-between-ai-coding-agents) | Hosted product for sharing context between coding agents. | Commercial competitor. Read their positioning before launch. |
| Fast.io shared filesystem for agents (https://fast.io/resources/multi-agent-shared-filesystem-mcp/) | Vendor marketing for a hosted shared filesystem for multiple agents. | Different layer (storage), not coordination. |

Most of the above are small and young. None found combines: symbol-level contracts, push delivery through native hooks, relevance filtering with token budgets, and trial merges.

## Platform features (the absorption risk)

- **Claude Code agent teams, subagents, worktree support.** Claude Code has native multi-agent features and worktree hooks (`WorktreeCreate`, `TeammateIdle`, `TaskCreated`). These coordinate agents **inside one vendor and usually one process tree**. They do not cover Cursor plus Claude Code plus Codex, or agents on different machines.
- **Cursor background agents, Codex cloud tasks.** Same: single-vendor.
- **Merge queues (GitHub, Graphite).** Catch breakage at merge time. Our canary merge is a "merge queue preview" while agents are still working.

## Adjacent

- Memory layers for agents (shared long-term memory across sessions). They store facts. They do not track live in-flight work.
- Collaborative editing (CRDT/OT: Yjs, Automerge). Wrong problem: converge text, not meaning. See design section 10.
- Language servers. Could supply symbol and reference data more accurately than tree-sitter. Possible later upgrade for the import/reference graph (heavier to run per worktree).
