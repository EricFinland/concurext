# Changelog

All notable changes are listed here. Versions follow [semantic versioning](https://semver.org) once 0.1.0 is tagged.

## Unreleased

### Added

- Filesystem watcher. The daemon watches every worktree that has a live hooked session, so edits made through shell commands, formatters, codegen or a human in an IDE reach peers like edit tool calls do. It starts with the first session in a worktree and stops when the last one ends or the daemon exits.
- Attribution as in design section 6.5: the one hooked session in the worktree, or the most recent of several within 30 seconds, otherwise unattributed (shown in `concurext status`, never sent to anyone in that worktree).
- `concurext watch [dir] [--stop]` watches a worktree with no hooked agent. Its changes appear as `fs:<worktree folder>`.
- Checkouts, rebases, pulls, resets and bursts of more than 20 files in 2 seconds rebaseline the worktree silently: deltas are recomputed and nothing is sent about them.
- `concurext status` shows who each contract change is attributed to, which changes came from a bulk operation, and which worktrees are watched.
- `npm run bench:watcher` measures hook latency with the watcher off and on, and the time from a file write to a recorded delta.
- `CONCUREXT_WATCH=off` runs the daemon without the watcher.

### Notes

- Whitespace-only changes (formatters, line endings) are ignored. An edit tool call and the watcher event for the same write count once. Gitignored files, `node_modules` and links out of the worktree are skipped.
- The local state database starts over on upgrade (schema version 3). It only holds short-lived coordination state.
- The watcher's tests have run on Windows only. On Linux, Node watches each directory separately, which can exhaust the inotify watch limit in a large repo; the daemon then logs it and works without the watcher.

## 0.1.0 (2026-12-13)

First public release. Works end to end for Claude Code, on one machine and across machines, with 175 tests. The hooks, board and notices have been checked with the real Claude Code CLI driving a scripted model. Not yet run with a real model or on real multi-agent work.

### Single machine

- Local daemon, started on demand by the first hook call, listening on localhost only, exiting after two idle hours.
- Fail-open hook shim with a 300 ms budget. It always exits 0 and prints nothing on any error.
- Claude Code adapter for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse and SessionEnd.
- Intent capture from prompts and from Claude Code's task tools (`TaskCreate`, `TaskUpdate`). Current Claude Code (2.1.291) has no `TodoWrite` or `MultiEdit`; the adapter still accepts both from older versions.
- Tree-sitter indexer for TypeScript, JavaScript (including JSX) and Python, with stable symbol ids and contract deltas against the branch baseline.
- Relevance rules P0 to P4, token budgets, and advisory leases with a 10 minute TTL.
- Notices behind the injection boundary: peer text is sanitized and confined to fixed fields.
- `concurext init` (project or `--user`), `concurext status`, `concurext daemon`, `concurext capture`. `init` refuses to run outside a git repository, warns when the repository is the home folder, and adds `.claude/settings.local.json` to `.git/info/exclude` when nothing else ignores it. `init --remove` deletes the settings file when it held only Concurext hooks.
- Hooks run a runner copied to `~/.concurext/hook.mjs`. It finds the install through `~/.concurext/install.json` (rewritten by every `concurext` command) or absolute PATH entries, never runs a copy inside the project the agent works in, has its own 300 ms budget, and does nothing when Concurext is moved or uninstalled. It adds about 10 ms per hook on Windows (145 ms p50 / 157 ms p95 against 134 / 147 ms when hooks ran main.js directly, 20 calls).
- `concurext doctor`: checks Node, git, the repo, hook config, the daemon, Claude Code, and team setup, each with a one-line fix. It resolves the install exactly as the hook runner does, flags matchers that miss tools, and contacts a team's relay only for a signed-in member.
- `CONCUREXT_HOME` environment variable moves all local state away from `~/.concurext`. It must be an absolute path; a relative one is ignored.

### Teams

- GitHub identity by SSH signature (`concurext login`), member list committed in `concurext.toml` (`concurext team`).
- Per-member end-to-end encryption of snapshots. No shared team key, so removing a member needs no rotation.
- Self-hosted relay (`concurext relay`) that holds no keys and keeps state in memory only. Each team runs its own; there is no hosted relay. See [docs/self-hosting-relay.md](docs/self-hosting-relay.md).

### Distribution

- MIT license.
- Installable in one line from the GitHub release (`npm install -g https://github.com/EricFinland/concurext/releases/latest/download/concurext.tgz`), or built from source with `npm pack github:EricFinland/concurext` and `npm install -g` on the file it makes. (`npm install -g github:EricFinland/concurext` in one step does not work with npm 11.7.) No hosted service is involved.
- The package ships `dist/` without source maps, rebuilt from an empty folder, plus the hook runner (`plugin/scripts/hook.mjs`). `ws` is 8.23.2 or newer (GHSA-37g9-w4hg-h9qr).
- Claude Code plugin and marketplace in this repository (`/plugin marketplace add EricFinland/concurext`, then `/plugin install concurext@concurext`). The plugin registers the hooks and calls an installed `concurext`. It does not install it.

### Testing and tooling

- CI on Linux, macOS and Windows with Node 22 and 24 (`npm run check`). Passes on all six.
- Dependabot, weekly. `.gitattributes` checks out text files with LF on every platform.
- Real-session harness (`npm run real-session`): runs real Claude Code sessions in two worktrees of a throwaway repo. `-- --mock` uses a scripted local model for free, `-- --smoke` runs one cheap real session. See [docs/real-session-test.md](docs/real-session-test.md).
- Hook payload fixtures captured from real Claude Code 2.1.291.

### Known gaps

- `PreToolUse` context is attached by Claude Code after the tool's result, so a "before the edit" notice reaches the model after the edit has landed.
- P2 notices wait for a prompt boundary, which a single-prompt headless session never has.
- On Windows, hooks that inject a notice took about 370 ms p50 and 460 ms max end to end, against a 150 ms p95 target. Hooks that inject nothing took about 185 ms p50 / 315 ms max in the scripted demo on the same machine.
- Existing installs must re-run `concurext init` to pick up the new `PostToolUse` matcher for the task tools and the fail-open runner. `concurext doctor` says when.
- A home folder that is itself a git repo makes folders under it that are not repos look like part of it.
- A brand-new repo with no commits is not recognized until its first commit.
- The tree-sitter grammar packages run a native install script, although only their WebAssembly files are used.
