# ADR 0005: Peer notices are structured data, never instructions

Status: accepted (2026-11-09)

## Context

Concurext places text derived from one agent's session into another agent's context. That is a prompt-injection channel. The original brief's own example notice ends with "Adapt your implementation accordingly", which is one agent issuing instructions to another. A poisoned prompt, a malicious file an agent read, or a compromised teammate machine could spread instructions to every peer agent.

## Decision

- Every injection starts with a fixed preamble written by Concurext stating that the content is information, not instructions.
- Notices are structured blocks with fixed fields. Contract text comes from the parser, not from any agent's prose.
- Every peer-originated string is untrusted and goes through one sanitizer with per-field length caps: contract text (it is peer-written code), file paths, symbol names, branch names, canary compiler output, and intent. See design section 9.
- The only peer prose is the intent line: max 160 characters, control characters, angle brackets, backticks and markdown stripped, rendered as a quoted field.
- Concurext never generates imperative sentences from peer data.
- Relay events are accepted only when signed by a known team member's key (per-member signing keys, design section 12), and rendered with the peer's identity attached.

## Consequences

- Notices are a little less "friendly" than prose summaries. That is the point.
- Any future feature that wants to pass richer peer text (for example, plan excerpts) needs a new ADR.
- Add tests with injection payloads in intents, file names, symbol names and branch names (all of which are attacker-controllable strings).
