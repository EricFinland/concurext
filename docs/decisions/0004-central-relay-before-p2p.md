# ADR 0004: Single machine first, then a simple central relay; no peer-to-peer in year one

Status: accepted (2026-11-09)

## Context

The brief describes the system as "decentralized" with an "edge-replicated" state engine.

## Decision

Phase A runs entirely on one machine (one daemon, SQLite). Phase B adds a small central relay that forwards end-to-end encrypted events between daemons. Peer-to-peer or edge replication is out of scope for the first 12 months.

## Reasons

- The first user runs all agents on one machine. No network is needed to deliver the core value.
- A relay that only forwards encrypted metadata is simple, self-hostable, and is the natural paid product.
- Peer-to-peer adds NAT traversal, discovery, and consistency problems that no user has asked to have solved.

## Consequences

- The relay is a trust and availability dependency for teams. Mitigated by end-to-end encryption, self-hosting, and the fact that each daemon keeps working locally when the relay is down.
