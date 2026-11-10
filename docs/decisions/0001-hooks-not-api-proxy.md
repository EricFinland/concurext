# ADR 0001: Deliver context through agent hooks, not an LLM API proxy

Status: accepted (2026-11-09)

## Context

The original brief proposed "middleware that intercepts or augments outgoing API calls to LLMs" to inject a summary of team activity into the system prompt.

## Decision

The primary delivery channel is each agent's native hook system (Claude Code, Codex, Cursor), backed by a local daemon. An MCP server is the secondary pull channel. A git pre-commit hook is an optional backstop. No API proxy.

## Reasons

- A proxy cannot see the filesystem, so it cannot know what an agent is editing without parsing every tool call from the wire.
- It breaks subscription sign-in flows (agents signed in with a subscription rather than an API key cannot be pointed at a custom base URL in a supported way).
- It sits in the request path and sees every prompt and every line of code. That is a trust problem for teams and a single point of failure for every agent call.
- Rewriting the system prompt changes the cached prefix, which **breaks prompt caching** and raises cost. That defeats the token-saving goal.
- Pull-only tools (MCP) are not enough on their own: agents forget to call them (see `research/prior-art.md`, agent-comm).

## Consequences

- One adapter per vendor. Vendors without context-injecting hooks get observation through the FS watcher and notices only through MCP pull.
- We depend on hook APIs that change. Mitigated by `concurext doctor` and re-verifying `research/agent-hooks.md` each milestone.
