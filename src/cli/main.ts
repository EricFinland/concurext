#!/usr/bin/env node
/**
 * Entry point. Commands are imported lazily so the hook shim, which runs on every agent
 * tool call, loads nothing it does not need.
 */
import { fileURLToPath } from "node:url";

/** Commands that record this install for the hook runner (see util/install.ts). */
const RECORDING = new Set([
  "hook",
  "daemon",
  "init",
  "status",
  "board",
  "doctor",
  "login",
  "logout",
  "team",
  "relay",
  "capture",
  "watch",
]);

const HELP = `concurext: shared awareness for parallel AI coding agents

Usage:
  concurext init [--agent codex|claude-code] [--user] [--remove]   Manage hooks (default Claude Code)
  concurext status [--watch] [--json]  Show active agents, leases and contract changes
  concurext doctor [--json]            Check the install, hooks, daemon and team setup
  concurext login [--github <user>]    Prove which GitHub user this machine belongs to
  concurext team init|add|remove|...   Choose who shares awareness for this repo
  concurext relay [--port] [--host]    Run a relay that teammates' daemons connect to
  concurext daemon start|stop|run      Control the local daemon (it also starts on demand)
  concurext watch [dir] [--stop]       Watch a worktree that has no hooked agent in it
  concurext capture on|off             Record raw hook payloads locally (test fixtures)
  concurext hook                       Hook shim, called by the agent (reads stdin)
`;

/** Set by the hook runner (plugin/scripts/hook.mjs) when it found this file through install.json. */
const RUNNER = Symbol.for("concurext.runner");

/** Record this install for the hook runner, unless the runner just found it that way. */
async function record(command: string): Promise<void> {
  const self = fileURLToPath(import.meta.url);
  const runner = (globalThis as { [RUNNER]?: { main?: unknown; fromRecord?: unknown } })[RUNNER];
  // The hook path stays lean: nothing to load or write when the record is already this file.
  if (command === "hook" && runner?.fromRecord === true && runner.main === self) return;
  const [{ recordInstall }, { VERSION }] = await Promise.all([
    import("../util/install.js"),
    import("../version.js"),
  ]);
  recordInstall(self, VERSION);
}

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  if (command && RECORDING.has(command)) await record(command);
  // Only the daemon opens SQLite, and the hook shim must stay light.
  if (command !== "hook") (await import("../util/warnings.js")).quietSqliteWarning();

  switch (command) {
    case "hook": {
      const { runHook } = await import("./hook.js");
      await runHook(args);
      return 0;
    }
    case "daemon": {
      const { runDaemonCommand } = await import("./daemon.js");
      return runDaemonCommand(args);
    }
    case "init": {
      const { runInit } = await import("./init.js");
      return runInit(args);
    }
    case "status":
    case "board": {
      const { runStatus } = await import("./status.js");
      return runStatus(args);
    }
    case "doctor": {
      const { runDoctor } = await import("./doctor.js");
      return runDoctor(args);
    }
    case "login": {
      const { runLogin } = await import("./team.js");
      return runLogin(args);
    }
    case "logout": {
      const { runLogout } = await import("./team.js");
      return runLogout();
    }
    case "team": {
      const { runTeam } = await import("./team.js");
      return runTeam(args);
    }
    case "relay": {
      const { runRelay } = await import("./team.js");
      return runRelay(args);
    }
    case "watch": {
      const { runWatch } = await import("./watch.js");
      return runWatch(args);
    }
    case "capture": {
      const { runCapture } = await import("./daemon.js");
      return runCapture(args);
    }
    case "--version":
    case "-v": {
      const { VERSION } = await import("../version.js");
      console.log(VERSION);
      return 0;
    }
    default:
      console.log(HELP);
      return command && command !== "help" && command !== "--help" ? 1 : 0;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    // The hook path never reaches here (it exits 0 itself). Other commands may fail loudly.
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);
