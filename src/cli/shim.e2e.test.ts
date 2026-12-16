import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "../testing/fixture.js";

/**
 * Runs the compiled shim and daemon as separate processes, the way an agent does.
 * Needs `npm run build` first (`npm test` does that).
 */
const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/cli/main.js");

describe("hook shim and daemon, end to end", () => {
  let fixture: Fixture;
  let home: string;
  let env: NodeJS.ProcessEnv;

  const cli = (args: string[], input = "", extraEnv: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [MAIN, ...args], {
      input,
      env: { ...env, ...extraEnv },
      encoding: "utf8",
    });

  const hook = (fields: Record<string, unknown>, extraEnv?: NodeJS.ProcessEnv) =>
    cli(["hook"], JSON.stringify(fields), extraEnv);

  const daemonInfo = (dir = home) =>
    JSON.parse(readFileSync(path.join(dir, "daemon.json"), "utf8")) as {
      port: number;
      token: string;
    };

  const waitFor = async (condition: () => boolean, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return condition();
  };

  /** Stop a daemon and wait until it has released its state directory. */
  const stopDaemon = async (dir: string) => {
    cli(["daemon", "stop"], "", { CONCUREXT_HOME: dir });
    await waitFor(() => !existsSync(path.join(dir, "daemon.json")));
    await new Promise((resolve) => setTimeout(resolve, 300));
  };

  beforeAll(() => {
    if (!existsSync(MAIN)) throw new Error("dist/ is missing. Run `npm run build` first.");
    fixture = createFixture();
    home = path.join(fixture.root, "home");
    env = { ...process.env, CONCUREXT_HOME: home };
  });

  afterAll(async () => {
    await stopDaemon(home);
    fixture.cleanup();
  });

  it("fails open and starts the daemon when none is running", async () => {
    const first = hook({ session_id: "a", cwd: fixture.main, hook_event_name: "SessionStart" });
    expect(first.status).toBe(0);
    expect(first.stdout).toBe("");

    expect(await waitFor(() => existsSync(path.join(home, "daemon.json")))).toBe(true);
  });

  it("delivers a board through the real shim in Claude Code's output format", () => {
    const a = fixture.worktree("feat/a");
    const b = fixture.worktree("feat/b");
    hook({ session_id: "aaaaaaaa", cwd: a, hook_event_name: "SessionStart" });
    hook({
      session_id: "aaaaaaaa",
      cwd: a,
      hook_event_name: "UserPromptSubmit",
      prompt: "Change user IDs from integers to UUID strings.",
    });

    // A caller that gives up immediately gets nothing, and nothing is marked delivered.
    const impatient = hook(
      { session_id: "bbbbbbbb", cwd: b, hook_event_name: "SessionStart" },
      { CONCUREXT_HOOK_BUDGET_MS: "1" },
    );
    expect(impatient.status).toBe(0);
    expect(impatient.stdout).toBe("");

    const patient = hook({ session_id: "bbbbbbbb", cwd: b, hook_event_name: "SessionStart" });
    expect(patient.status).toBe(0);
    const output = JSON.parse(patient.stdout);
    expect(Object.keys(output)).toEqual(["hookSpecificOutput"]);
    expect(output.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(output.hookSpecificOutput.additionalContext).toContain(
      'intent: "Change user IDs from integers to UUID strings"',
    );
  });

  it("shares intent in both directions between Claude Code and Codex", () => {
    expect(cli(["daemon", "start"]).status).toBe(0);
    const claude = { session_id: "claude-peer", cwd: fixture.worktree("feat/summary") };
    hook({ ...claude, hook_event_name: "SessionStart" });
    hook({ ...claude, hook_event_name: "UserPromptSubmit", prompt: "Summarize weekly totals." });

    const cwd = fixture.worktree("feat/codex");
    const send = (payload: unknown) => cli(["hook", "--vendor", "codex"], JSON.stringify(payload));
    const out = send({ session_id: "codex-test", cwd, hook_event_name: "SessionStart" });
    expect(out.status).toBe(0);
    const reply = JSON.parse(out.stdout).hookSpecificOutput;
    expect(reply.hookEventName).toBe("SessionStart");
    expect(reply.additionalContext).toContain("Summarize weekly totals");

    send({
      session_id: "codex-test",
      cwd,
      hook_event_name: "UserPromptSubmit",
      prompt: "Export weekly totals as CSV.",
    });
    const next = hook({ ...claude, hook_event_name: "UserPromptSubmit", prompt: "Add subtotals." });
    expect(JSON.parse(next.stdout).hookSpecificOutput.additionalContext).toContain(
      "Export weekly totals as CSV",
    );
    hook({ ...claude, hook_event_name: "SessionEnd", reason: "exit" });
    const malformed = send({
      session_id: "codex-test",
      cwd,
      hook_event_name: "PreToolUse",
      tool_name: "apply_patch",
    });
    expect(malformed.status).toBe(0);
    expect(malformed.stdout).toBe("");
    send({ session_id: "codex-test", cwd, hook_event_name: "SessionEnd", reason: "exit" });
  });

  it("delivers through the exact command `concurext init` writes", () => {
    const c = fixture.worktree("feat/c");
    const init = spawnSync(process.execPath, [MAIN, "init"], { cwd: c, env, encoding: "utf8" });
    expect(init.status).toBe(0);
    const settings = JSON.parse(
      readFileSync(path.join(c, ".claude", "settings.local.json"), "utf8"),
    );
    const command: string = settings.hooks.SessionStart[0].hooks[0].command;
    // The home runner, found through install.json. PATH is empty, so nothing else can match.
    const [, script, rest] = /^node "([^"]+)" (.*)$/.exec(command) ?? [];
    expect(path.resolve(script!)).toBe(path.join(home, "hook.mjs"));
    const empty = path.join(fixture.root, "empty-path");
    mkdirSync(empty, { recursive: true });
    const result = spawnSync(process.execPath, [script!, ...rest!.split(" ")], {
      cwd: c,
      input: JSON.stringify({ session_id: "cccccccc", cwd: c, hook_event_name: "SessionStart" }),
      env: { ...env, PATH: empty, Path: empty },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const output = JSON.parse(result.stdout);
    expect(output.hookSpecificOutput.additionalContext).toContain(
      'intent: "Change user IDs from integers to UUID strings"',
    );
  });

  it("exits 0 with no output on garbage input", () => {
    for (const input of ["", "not json", "{", "[]", '{"hook_event_name":"PreToolUse"}']) {
      const result = cli(["hook"], input);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
    }
  });

  it("exits 0 with no output when the daemon is unreachable, and replaces it", async () => {
    const deadHome = path.join(fixture.root, "dead-home");
    mkdirSync(deadHome, { recursive: true });
    // Port 9 (discard) is not listening. Use a different home so the live daemon is untouched.
    writeFileSync(
      path.join(deadHome, "daemon.json"),
      JSON.stringify({ port: 9, pid: 0, token: "x", version: "0" }),
    );
    const result = hook(
      { session_id: "a", cwd: fixture.main, hook_event_name: "SessionStart" },
      { CONCUREXT_HOME: deadHome },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");

    // A stale daemon.json (crashed daemon) is replaced by a fresh daemon.
    expect(await waitFor(() => daemonInfo(deadHome).port !== 9)).toBe(true);
    await stopDaemon(deadHome);
  });

  it("rejects requests without the token", async () => {
    const { port } = daemonInfo();
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: "/v1/status", headers: { authorization: "Bearer nope" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(401);
  });

  it("reports state through the status command", () => {
    const result = cli(["status", "--json"]);
    expect(result.status).toBe(0);
    const snapshot = JSON.parse(result.stdout);
    expect(snapshot.repos).toHaveLength(1);
    // The very first hook call (session "a") found no daemon and was dropped by design.
    expect(snapshot.repos[0].sessions.map((s: { label: string }) => s.label).sort()).toEqual([
      "claude-code:aaaaaaaa",
      "claude-code:bbbbbbbb",
      "claude-code:cccccccc",
    ]);
  });

  it("watches a worktree with no hooked agent through `concurext watch`", async () => {
    const scripted = fixture.worktree("feat/scripted");
    const label = `fs:${path.basename(scripted)}`;
    const status = () => JSON.parse(cli(["status", "--json"]).stdout);
    type Watched = { workspace: string; explicit: boolean; state: string };
    const explicit = () =>
      (status().watching as Watched[]).filter(
        (w) => w.explicit && path.resolve(w.workspace) === path.resolve(scripted),
      );

    const watch = cli(["watch", scripted]);
    expect(watch.status).toBe(0);
    expect(watch.stdout).toContain(`show up as ${label}`);
    expect(explicit()).toEqual([expect.objectContaining({ state: "watching" })]);

    const file = path.join(scripted, "src/pricing.ts");
    writeFileSync(file, readFileSync(file, "utf8").replace("quantity: number)", "quantity = 1)"));
    const changed = () =>
      status().repos[0].deltas.some(
        (d: { by: string; symbol: string }) =>
          d.by === label && d.symbol === "src/pricing.ts#function:calculatePrice",
      );
    expect(await waitFor(changed)).toBe(true);
    expect(status().repos[0].sessions.map((s: { label: string }) => s.label)).toContain(label);
    expect(cli(["status"]).stdout).toContain("seen through the filesystem");

    expect(cli(["watch", scripted, "--stop"]).status).toBe(0);
    expect(explicit()).toEqual([]);
  });
});
