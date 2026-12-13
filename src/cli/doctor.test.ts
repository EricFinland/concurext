import path from "node:path";
import { describe, expect, it } from "vitest";
import type { RepoInfo } from "../types.js";
import {
  type Check,
  checkDaemon,
  checkHooks,
  checkNode,
  checkTeam,
  collectChecks,
  type DoctorDeps,
  readHookSource,
  renderChecks,
  whichOnPath,
} from "./doctor.js";
import { mergeSettings } from "./init.js";

const ROOT = path.resolve("/work/shop");
const HOME = path.resolve("/home/ada");
const SELF = path.resolve("/opt/concurext/dist/cli/main.js");
const INFO: RepoInfo = { workspace: ROOT, repo: path.join(ROOT, ".git"), branch: "feat/x" };

const command = (main: string) => `node "${main.split(path.sep).join("/")}" hook concurext-hook`;
const settingsWithHooks = (main: string) => JSON.stringify(mergeSettings({}, command(main)));

const TEAM = `[team]
id = "0123456789abcdef0123"
relay = "wss://relay.example.com"
members = ["ada", "bob"]
`;

function fakeDeps(overrides: Partial<DoctorDeps> & { files?: Record<string, string> } = {}) {
  const files = overrides.files ?? {};
  const deps: DoctorDeps = {
    nodeVersion: "22.13.0",
    requiredNode: ">=22.13",
    version: "0.0.1",
    cwd: ROOT,
    home: HOME,
    selfMain: SELF,
    git: {
      repoInfo: async () => INFO,
      originUrl: async () => "git@github.com:ada/shop.git",
      defaultBranchFile: async () => null,
    },
    gitVersion: () => "git version 2.47.0",
    which: (name) => (name === "claude" ? "/usr/bin/claude" : null),
    readText: (file) => files[path.resolve(file)] ?? null,
    exists: (file) => path.resolve(file) === SELF,
    daemon: async () => ({ state: "absent" }),
    identity: () => null,
    probe: async () => 200,
    ...overrides,
  };
  return deps;
}

const levels = (checks: Check[]) => checks.map((c) => `${c.level} ${c.name}`);

describe("doctor", () => {
  it("compares Node versions numerically", () => {
    expect(checkNode("22.13.0", ">=22.13").level).toBe("ok");
    expect(checkNode("22.9.0", ">=22.13").level).toBe("fail");
    expect(checkNode("25.1.0", ">=22.13").level).toBe("ok");
    expect(checkNode("22.12.9", ">=22.13").fix).toMatch(/22\.13/);
  });

  it("finds hooks written by init in the project settings", async () => {
    const local = path.join(ROOT, ".claude", "settings.local.json");
    const checks = await collectChecks(fakeDeps({ files: { [local]: settingsWithHooks(SELF) } }));
    expect(levels(checks)).toEqual([
      "ok Node.js",
      "ok git",
      "ok Repository",
      "ok Hooks",
      "ok Daemon",
      "ok Claude Code",
      "ok Team",
    ]);
    expect(checks.find((c) => c.name === "Repository")?.detail).toContain("feat/x");
  });

  it("fails when there are no hooks at all, and says how to fix it", async () => {
    const checks = await collectChecks(fakeDeps());
    const hooks = checks.find((c) => c.name === "Hooks");
    expect(hooks?.level).toBe("fail");
    expect(hooks?.fix).toContain("concurext init");
  });

  it("fails when the hook points at an install that is gone", () => {
    const gone = path.resolve("/old/dist/cli/main.js");
    const source = readHookSource("u.json", "user", settingsWithHooks(gone));
    const [check] = checkHooks([source!], {
      exists: () => false,
      which: () => null,
      selfMain: SELF,
    });
    expect(check?.level).toBe("fail");
    expect(check?.fix).toContain("concurext init --user");
  });

  it("warns when the hook runs a different install that still exists", () => {
    const other = path.resolve("/other/dist/cli/main.js");
    const source = readHookSource("p.json", "project", settingsWithHooks(other));
    const [check] = checkHooks([source!], {
      exists: () => true,
      which: () => null,
      selfMain: SELF,
    });
    expect(check?.level).toBe("warn");
  });

  it("warns when some events are missing", () => {
    const partial = JSON.parse(settingsWithHooks(SELF));
    delete partial.hooks.SessionEnd;
    const source = readHookSource("p.json", "project", JSON.stringify(partial));
    const [check] = checkHooks([source!], {
      exists: () => true,
      which: () => null,
      selfMain: SELF,
    });
    expect(check?.level).toBe("warn");
    expect(check?.detail).toContain("SessionEnd");
  });

  it("ignores other tools' hooks and unparseable settings", () => {
    const foreign = JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "lint" }] }] },
    });
    expect(readHookSource("a", "user", foreign)).toBeNull();
    expect(readHookSource("a", "user", "{not json")).toBeNull();
    expect(readHookSource("a", "user", null)).toBeNull();
  });

  it("checks that an enabled plugin can find the command", () => {
    const enabled = JSON.stringify({ enabledPlugins: { "concurext@concurext": true } });
    const source = readHookSource("u.json", "user", enabled)!;
    const missing = checkHooks([source], { exists: () => true, which: () => null, selfMain: SELF });
    expect(levels(missing)).toEqual(["fail Plugin"]);
    const found = checkHooks([source], {
      exists: () => true,
      which: () => "/usr/local/bin/concurext",
      selfMain: SELF,
    });
    expect(levels(found)).toEqual(["ok Plugin"]);
  });

  it("warns when hooks are installed twice", () => {
    const both = JSON.stringify({
      ...mergeSettings({}, command(SELF)),
      enabledPlugins: { "concurext@concurext": true },
    });
    const source = readHookSource("u.json", "user", both)!;
    const checks = checkHooks([source], { exists: () => true, which: () => "x", selfMain: SELF });
    expect(levels(checks)).toEqual(["ok Hooks", "ok Plugin", "warn Hooks"]);
  });

  it("flags a daemon from another version", () => {
    const running = { state: "running", pid: 1, port: 2, version: "0.0.0" } as const;
    expect(checkDaemon(running, "0.0.1").level).toBe("warn");
    expect(checkDaemon({ ...running, version: "0.0.1" }, "0.0.1").level).toBe("ok");
    expect(checkDaemon({ state: "stale" }, "0.0.1").level).toBe("ok");
  });

  it("checks team sign-in, membership and relay reachability", async () => {
    const deps = fakeDeps({
      git: {
        repoInfo: async () => INFO,
        originUrl: async () => "x",
        defaultBranchFile: async () => TEAM,
      },
    });
    const origin = "git@github.com:ada/shop.git";
    expect(levels(await checkTeam(INFO, origin, deps))).toEqual([
      "ok Team",
      "fail Sign-in",
      "ok Relay",
    ]);

    const probed: string[] = [];
    const signedIn = {
      ...deps,
      identity: () => ({ github: "Ada" }),
      probe: async (url: string) => {
        probed.push(url);
        throw new Error("timeout");
      },
    };
    expect(levels(await checkTeam(INFO, origin, signedIn))).toEqual([
      "ok Team",
      "ok Sign-in",
      "fail Relay",
    ]);
    expect(probed).toEqual(["https://relay.example.com/healthz"]);

    const stranger = { ...deps, identity: () => ({ github: "eve" }) };
    expect(levels(await checkTeam(INFO, origin, stranger))[1]).toBe("warn Sign-in");
  });

  it("warns about an uncommitted team and plain ws:// relays", async () => {
    const local = path.join(ROOT, "concurext.toml");
    const deps = fakeDeps({ files: { [local]: TEAM } });
    expect(levels(await checkTeam(INFO, "origin", deps))).toEqual(["warn Team"]);

    const lan = TEAM.replace("wss://relay.example.com", "ws://10.0.0.5:8787");
    const committed = fakeDeps({
      identity: () => ({ github: "ada" }),
      git: {
        repoInfo: async () => INFO,
        originUrl: async () => "o",
        defaultBranchFile: async () => lan,
      },
    });
    expect(levels(await checkTeam(INFO, "o", committed))).toEqual([
      "ok Team",
      "ok Sign-in",
      "ok Relay",
      "warn Relay",
    ]);
  });

  it("skips repo-dependent checks outside a git repo", async () => {
    const deps = fakeDeps({
      git: {
        repoInfo: async () => null,
        originUrl: async () => null,
        defaultBranchFile: async () => null,
      },
    });
    const checks = await collectChecks(deps);
    expect(checks.find((c) => c.name === "Repository")?.level).toBe("warn");
    expect(checks.some((c) => c.name === "Team")).toBe(false);
    expect(checks.find((c) => c.name === "Hooks")?.level).toBe("warn");
  });

  it("renders one line per check plus fixes, and a summary", () => {
    const text = renderChecks([
      { level: "ok", name: "git", detail: "git version 2" },
      { level: "fail", name: "Hooks", detail: "none", fix: "run init" },
    ]);
    expect(text).toContain("ok    git: git version 2");
    expect(text).toContain("fail  Hooks: none");
    expect(text).toContain("      fix: run init");
    expect(text).toContain("1 problem(s) to fix.");
  });

  it("looks commands up on PATH without spawning anything", () => {
    const dir = path.dirname(process.execPath);
    const name = path.basename(process.execPath).replace(/\.exe$/i, "");
    expect(whichOnPath(name, dir)).not.toBeNull();
    expect(whichOnPath("definitely-not-a-command-xyz", dir)).toBeNull();
  });
});
