# Changelog

All notable changes are listed here. Versions follow [semantic versioning](https://semver.org) once 0.1.0 is tagged.

## Unreleased (planned as 0.1.0)

First public release. Works end to end for Claude Code, on one machine and across machines. Not yet tested on real multi-agent work.

### Single machine

- Local daemon, started on demand by the first hook call, listening on localhost only, exiting after two idle hours.
- Fail-open hook shim with a 300 ms budget. It always exits 0 and prints nothing on any error.
- Claude Code adapter for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse and SessionEnd.
- Tree-sitter indexer for TypeScript, JavaScript (including JSX) and Python, with stable symbol ids and contract deltas against the branch baseline.
- Relevance rules P0 to P4, token budgets, and advisory leases with a 10 minute TTL.
- Notices behind the injection boundary: peer text is sanitized and confined to fixed fields.
- `concurext init` (project or `--user`), `concurext status`, `concurext daemon`, `concurext capture`.
- `concurext doctor`: checks Node, git, the repo, hook config, the daemon, Claude Code, and team setup, each with a one-line fix.

### Teams

- GitHub identity by SSH signature (`concurext login`), member list committed in `concurext.toml` (`concurext team`).
- Per-member end-to-end encryption of snapshots. No shared team key, so removing a member needs no rotation.
- Self-hosted relay (`concurext relay`) that holds no keys and keeps state in memory only. See [docs/self-hosting-relay.md](docs/self-hosting-relay.md).

### Distribution

- MIT license.
- Installable from GitHub with `npm pack github:EricFinland/concurext` and `npm install -g` on the file it makes. No hosted service is involved.
- Claude Code plugin and marketplace in this repository (`/plugin marketplace add EricFinland/concurext`).
