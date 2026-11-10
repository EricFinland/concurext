# ADR 0003: Advisory, expiring leases instead of locks

Status: accepted (2026-11-09)

## Context

Two agents editing the same symbol need to know about each other. Locks are the obvious tool.

## Decision

Leases are advisory by default, acquired automatically on first edit of a symbol, expire after a TTL (default 10 minutes) unless renewed by any hook call from the holder, and are released at session end. An opt-in enforce mode turns a live lease into a denied edit.

## Reasons

- Agents crash, run out of budget, or loop. A hard lock held by a dead agent blocks everyone forever (the main complaint in prior-art projects).
- A wrongly denied edit derails an agent mid-task, which costs more than a notice that arrives a little late.
- Heartbeats come for free: every hook call from a session renews its leases.

## Consequences

- Two agents can still edit the same symbol if both ignore notices. The canary merge and human escalation catch that.
- Lease state must be cheap to update on every hook call (indexed SQLite table).
