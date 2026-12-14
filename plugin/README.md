# Concurext plugin for Claude Code

This plugin registers Concurext's hooks with Claude Code: `SessionStart`, `UserPromptSubmit`, `PreToolUse` on edit tools, `PostToolUse` on edit, read and task tools, and `SessionEnd`. Each hook runs `scripts/hook.mjs`, which passes the event to the separately installed `concurext` command.

**Install the CLI first.** The plugin does not install it:

```bash
npm install -g https://github.com/EricFinland/concurext/releases/latest/download/concurext.tgz
```

**What it runs.** `scripts/hook.mjs` finds the installed command through `~/.concurext/install.json` (written by every `concurext` command) or absolute `PATH` entries, and never runs a copy inside the project you are working in. It has a 300 ms budget. If the CLI is missing, slow or broken, it prints nothing and exits 0, so Claude Code is never blocked.

**What it sends.** The plugin makes no network calls. The `concurext` daemon listens on localhost only and keeps its state in `~/.concurext`. Sharing across machines happens only if your repository opts into a team relay that your team runs itself.

**What Claude sees.** Only short notices when another session's work intersects yours, delivered as data in fixed fields, never as instructions.

Docs, examples and data handling: https://github.com/EricFinland/concurext
