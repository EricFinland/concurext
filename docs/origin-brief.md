# Original brief

The project started from the brief below. The design (`design.md`) deliberately departs from it in places: relevance filtering instead of streaming everything, hooks instead of an API proxy, symbol IDs instead of vector diffing, a ladder of conflict tools instead of operational transformation, and a central relay before any decentralization. The reasons are in `decisions/`.

---

## Project Brief: Real-Time Context Synchronization Layer for Parallel AI Coding Agents

### 1. Executive Summary & Problem Statement

In modern AI-assisted software engineering, developer teams are increasingly deploying AI coding agents (such as Claude Code, Cursor, and custom agent swarms) to build features in parallel. However, these agents suffer from a Context Isolation Problem.

Agent A is entirely blind to the live modifications, prompt intents, and active refactoring being executed by Agent B in a parallel session until code is explicitly committed and merged. This leads to agent collision, broken dependencies, redundant work, and massive token waste from re-scanning files.

The Solution: A decentralized, live Context-Sync Layer (provisionally named Synctext or Sharext) that captures, diffs, and streams the shared "mental model" of a codebase across concurrent AI sessions in real time.

### 2. Core Functional Requirements (User Vision)

- Inter-Session Awareness: Ensure that the moment Engineer 1's agent initiates a task, Engineer 2's agent is immediately updated with that context.
- Live, Continuous Updates: Context updates must stream live and constantly so that agents do not drift into architectural misalignment during a working session.
- Preemptive Understanding: Agents must seamlessly understand what else is happening across the engineering org to prevent code duplication or dependency breakage before it occurs.

### 3. High-Level Architectural Mechanics

1. The Shared State Engine: A centralized or edge-replicated dynamic vector/graph database that maps out active intents, ongoing AST (Abstract Syntax Tree) mutations, and file locks.
2. The Sync Daemon (IDE/CLI Layer): A lightweight background process (hooked into VS Code, Cursor, or the CLI) that captures local workspace modifications and agent prompt context, then calculates a "context delta."
3. Dynamic Context Injection Middleware: A layer that intercepts or augments outgoing API calls to LLMs, injecting a highly compressed, token-optimized system prompt summary of peripheral team activity (e.g., "System Notice: Agent B is currently rewriting `user_route.ts` to expect a UUID instead of an integer. Adapt your implementation accordingly.").

### 4. Specific Prompts for the Brainstorming Agent

- Token Optimization & Compression: How do we stream and inject live context without exploding the token window or incurring massive LLM costs? Can we design an agent-to-agent vector diffing protocol?
- Conflict Resolution Strategy: How should the system handle situations where Agent A and Agent B attempt to modify the same structural logic simultaneously? (e.g., "Operational Transformation" for AI context).
- Integration Vector: Is it better to build this as an open-source middleware wrapper around the Claude/OpenAI APIs, an IDE extension, or a deeply integrated git-hook system?
- Go-To-Market & Naming: Evaluate the names Synctext, Sharext, and Conmesh against this exact technical footprint and propose a 12-month technical roadmap.
