# ADR 0002: Exact symbol IDs for overlap; embeddings only for duplicate intent

Status: accepted (2026-11-09)

## Context

The brief asked whether an "agent-to-agent vector diffing protocol" could compress live context.

## Decision

Overlap and conflicts are computed on deterministic symbol IDs (`path#kind:name`) and parser-produced contract text. Embeddings are not used for conflict detection. They may be added later for exactly one job: detecting that two sessions intend to build the same thing.

## Reasons

- Embeddings are lossy and have no meaningful diff. "Vector A minus vector B" does not tell an agent that `getUser` now takes a string.
- Exact IDs make relevance a set intersection: cheap, explainable, and testable.
- Contract text from a parser is already compact (a signature is a few dozen tokens) and is exactly what a peer needs.
- Duplicate intent is fuzzy by nature, so that is the one place similarity search helps. v1 uses word overlap; embeddings only if the benchmark shows it is needed.

## Consequences

- Need a parser per language (tree-sitter). Unsupported languages fall back to whole-file IDs.
- No embedding model or vector database dependency in v1.
