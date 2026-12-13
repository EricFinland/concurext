#!/usr/bin/env node
/**
 * Entry point. Commands are imported lazily so the hook shim, which runs on every agent
 * tool call, loads nothing it does not need.
 */

const HELP = `concurext: shared awareness for parallel AI coding agents

Usage:
  concurext init [--user] [--remove]   Install (or remove) the Claude Code hooks
  concurext status [--watch] [--json]  Show active agents, leases and contract changes
  concurext doctor [--json]            Check the install, hooks, daemon and team setup
  concurext login [--github <user>]    Prove which GitHub user this machine belongs to
  concurext team init|add|remove|...   Choose who shares awareness for this repo
  concurext relay [--port] [--host]    Run a relay that teammates' daemons connect to
  concurext daemon start|stop|run      Control the local daemon (it also starts on demand)
  concurext capture on|off             Record raw hook payloads locally (test fixtures)
  concurext hook                       Hook shim, called by the agent (reads stdin)
`;

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);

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
