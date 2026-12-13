# Contributing

Thanks for looking. Concurext is early, so issues that describe a real multi-agent session (what the agents were doing, what Concurext said or failed to say) are as useful as code.

## Set up

You need Node.js 22.13 or newer, git, and `ssh-keygen` (for the team tests).

```bash
git clone https://github.com/EricFinland/concurext.git
cd concurext
npm ci
```

```bash
npm run check
```

That runs lint (Biome), typecheck, build and the tests, the same command CI runs on Linux, macOS and Windows with Node 22 and 24. Tests create real git repositories, worktrees and daemons in the system temp folder and clean up after themselves. They never touch `~/.concurext` or `~/.claude`.

To try your build in Claude Code, run it from the clone: `node dist/cli/main.js init` in a test repo writes hooks that point at your working copy (or `npm link` to get a `concurext` command). Undo with `node dist/cli/main.js init --remove`.

## Demos

```bash
npm run demo
```

```bash
npm run demo:team
```

Three scripted agents in three worktrees, and two machines through a relay. Both work in a temp folder. Run them after changing anything in the engine, the notices or the relay.

```bash
npm run real-session -- --mock
```

Runs the real Claude Code CLI (it must be installed) in two worktrees of a throwaway repo, against a scripted local model, for free. Run it after changing the Claude Code adapter, `init` or the hook path. Without `--mock` it uses a real model and costs money. See [docs/real-session-test.md](docs/real-session-test.md).

## Read first

- [docs/design.md](docs/design.md) is the source of truth for what Concurext does.
- [docs/decisions/](docs/decisions/) holds the accepted decisions. A change that contradicts one needs a new decision record that supersedes it.
- [docs/open-questions.md](docs/open-questions.md) lists what is still undecided. Open an issue before building on one of those.

## Rules

- **Fail open.** The hook shim must never block, slow down, or break an agent. On any error or timeout it prints nothing and exits 0. Never exit 2.
- **The shim stays light.** `src/cli/hook.ts` runs on every agent tool call and imports Node built-ins only. Anything heavy belongs in the daemon.
- **Peer data is data** ([ADR 0005](docs/decisions/0005-peer-notices-are-data.md)). Never render peer free text except the sanitized intent field. Every renderer change needs injection tests.
- **Never modify a user's worktree, index or stash.**
- **Windows, macOS and Linux are all first class.** Use `path` APIs, never hard-coded separators.
- **Measure, do not guess.** Changes to relevance rules, budgets or thresholds come with numbers ([docs/benchmark.md](docs/benchmark.md)).
- **No invisible or control characters in source.** In regexes and test payloads use escapes or Unicode property classes such as `\p{Cc}`.
- **No em-dashes** in docs, UI strings or commit messages. Use periods, commas or parentheses.

## Pull requests

- Keep each one focused. Say what changed, why, and how you checked it.
- `npm run check` must pass. Add tests for new behavior, and fail-open tests for anything on the hook path.
- Hook payloads differ between agent versions. If you touch an adapter, note the agent version you checked against.
