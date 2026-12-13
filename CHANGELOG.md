# Changelog

All notable changes are listed here. Versions follow [semantic versioning](https://semver.org) once 0.1.0 is tagged.

## Unreleased (planned as 0.1.0)

First public release. Works end to end for Claude Code, on one machine and across machines, with 142 tests. The hooks, board and notices have been checked with the real Claude Code CLI driving a scripted model. Not yet run with a real model or on real multi-agent work.

### Single machine

- Local daemon, started on demand by the first hook call, listening on localhost only, exiting after two idle hours.
- Fail-open hook shim with a 300 ms budget. It always exits 0 and prints nothing on any error.
- Claude Code adapter for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse and SessionEnd.
- Intent capture from prompts and from Claude Code's task tools (`TaskCreate`, `TaskUpdate`). Current Claude Code (2.1.291) has no `TodoWrite` or `MultiEdit`; the adapter still accepts both from older versions.
- Tree-sitter indexer for TypeScript, JavaScript (including JSX) and Python, with stable symbol ids and contract deltas against the branch baseline.
- Relevance rules P0 to P4, token budgets, and advisory leases with a 10 minute TTL.
- Notices behind the injection boundary: peer text is sanitized and confined to fixed fields.
- `concurext init` (project or `--user`), `concurext status`, `concurext daemon`, `concurext capture`.
- `concurext doctor`: checks Node, git, the repo, hook config, the daemon, Claude Code, and team setup, each with a one-line fix.
- `CONCUREXT_HOME` environment variable moves all local state away from `~/.concurext`.

### Teams

- GitHub identity by SSH signature (`concurext login`), member list committed in `concurext.toml` (`concurext team`).
- Per-member end-to-end encryption of snapshots. No shared team key, so removing a member needs no rotation.
- Self-hosted relay (`concurext relay`) that holds no keys and keeps state in memory only. Each team runs its own; there is no hosted relay. See [docs/self-hosting-relay.md](docs/self-hosting-relay.md).

### Distribution

- MIT license.
- Installable from GitHub with `npm pack github:EricFinland/concurext` and `npm install -g` on the file it makes. (`npm install -g github:EricFinland/concurext` in one step does not work with npm 11.7.) No hosted service is involved.
- Claude Code plugin and marketplace in this repository (`/plugin marketplace add EricFinland/concurext`, then `/plugin install concurext@concurext`). The plugin registers the hooks and calls an installed `concurext`. It does not install it.

### Testing and tooling

- CI on Linux, macOS and Windows with Node 22 and 24 (`npm run check`). Set up, not yet run on GitHub.
- Dependabot, weekly. `.gitattributes` checks out text files with LF on every platform.
- Real-session harness (`npm run real-session`): runs real Claude Code sessions in two worktrees of a throwaway repo. `-- --mock` uses a scripted local model for free, `-- --smoke` runs one cheap real session. See [docs/real-session-test.md](docs/real-session-test.md).
- Hook payload fixtures captured from real Claude Code 2.1.291.

### Known gaps

- `PreToolUse` context is attached by Claude Code after the tool's result, so a "before the edit" notice reaches the model after the edit has landed.
- P2 notices wait for a prompt boundary, which a single-prompt headless session never has.
- On Windows, hooks that inject a notice took about 370 ms p50 and 460 ms max end to end, against a 150 ms p95 target. Hooks that inject nothing are around 115 ms p95.
- Existing installs must re-run `concurext init` to pick up the new `PostToolUse` matcher for the task tools.
- A home folder that is itself a git repo makes folders under it that are not repos look like part of it.
- A brand-new repo with no commits is not recognized until its first commit.
- The tree-sitter grammar packages run a native install script, although only their WebAssembly files are used.
