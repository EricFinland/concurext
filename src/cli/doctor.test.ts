import path from "node:path";
import { describe, expect, it } from "vitest";
import type { RepoInfo } from "../types.js";
import {
  type Check,
  checkDaemon,
  checkHooks,
  checkNode,
  checkRepo,
  checkStateDir,
  checkTeam,
  collectChecks,
  type DoctorDeps,
  printable,
  readHookSource,
  renderChecks,
  whichOnPath,
} from "./doctor.js";
import { HOOK_EVENTS, hookCommand, mergeSettings } from "./init.js";

const ROOT = path.resolve("/work/shop");
const HOME = path.resolve("/home/ada");
const SELF = path.resolve("/opt/concurext/dist/cli/main.js");
const STATE = path.join(HOME, ".concurext");
const RUNNER = path.join(STATE, "hook.mjs");
const INFO: RepoInfo = { workspace: ROOT, repo: path.join(ROOT, ".git"), branch: "feat/x" };

/** What `concurext init` writes today: the runner in the Concurext home folder. */
const current = () => hookCommand(STATE);
/** What it wrote before 0.1.0: main.js directly. */
const legacy = (main: string) => `node "${main.split(path.sep).join("/")}" hook concurext-hook`;
const settingsWith = (command: string) => JSON.stringify(mergeSettings({}, command));
const hookDeps = {
  exists: (file: string) => [SELF, RUNNER].includes(path.resolve(file)),
  selfMain: SELF,
};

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
    homeEnv: undefined,
    git: {
      repoInfo: async () => INFO,
      originUrl: async () => "git@github.com:ada/shop.git",
      defaultBranchFile: async () => null,
    },
    gitVersion: () => "git version 2.47.0",
    which: (name) => (name === "claude" ? "/usr/bin/claude" : null),
    readText: (file) => files[path.resolve(file)] ?? null,
    exists: (file) => [SELF, RUNNER].includes(path.resolve(file)),
    daemon: async () => ({ state: "absent" }),
    identity: () => null,
    probe: async () => 200,
    resolveMain: async () => SELF,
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
    const checks = await collectChecks(fakeDeps({ files: { [local]: settingsWith(current()) } }));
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

  it("fails when the hook points at a script that is gone", () => {
    for (const command of [current(), legacy(path.resolve("/old/dist/cli/main.js"))]) {
      const source = readHookSource("u.json", "user", settingsWith(command));
      const [check] = checkHooks([source!], { exists: () => false, selfMain: SELF }, SELF);
      expect(check?.level).toBe("fail");
      expect(check?.fix).toContain("concurext init --user");
    }
  });

  it("checks what the runner would actually run", () => {
    const source = readHookSource("p.json", "project", settingsWith(current()))!;
    expect(levels(checkHooks([source], hookDeps, SELF))).toEqual(["ok Hooks"]);

    const nothing = checkHooks([source], hookDeps, null);
    expect(levels(nothing)).toEqual(["fail Hooks"]);
    expect(nothing[0]?.detail).toContain("finds no Concurext install");

    const other = checkHooks([source], hookDeps, path.resolve("/elsewhere/dist/cli/main.js"));
    expect(levels(other)).toEqual(["fail Hooks"]);
    expect(other[0]?.detail).toContain("not this install");
  });

  it("asks to re-run init for entries that run main.js directly", () => {
    const same = readHookSource("p.json", "project", settingsWith(legacy(SELF)))!;
    const [check] = checkHooks([same], hookDeps, SELF);
    expect(check?.level).toBe("warn");
    expect(check?.fix).toContain("concurext init");

    const other = path.resolve("/other/dist/cli/main.js");
    const elsewhere = readHookSource("p.json", "project", settingsWith(legacy(other)))!;
    const [different] = checkHooks([elsewhere], { exists: () => true, selfMain: SELF }, SELF);
    expect(different?.level).toBe("warn");
    expect(different?.detail).toContain("different install");
  });

  it("warns when some events are missing", () => {
    const partial = JSON.parse(settingsWith(current()));
    delete partial.hooks.SessionEnd;
    const source = readHookSource("p.json", "project", JSON.stringify(partial));
    const [check] = checkHooks([source!], hookDeps, SELF);
    expect(check?.level).toBe("warn");
    expect(check?.detail).toContain("SessionEnd");
  });

  it("warns when an older matcher leaves out tools (an install from before the task tools)", () => {
    const old = JSON.parse(settingsWith(current()));
    old.hooks.PostToolUse[0].matcher = "Edit|Write|MultiEdit|Read|TodoWrite";
    const source = readHookSource("p.json", "project", JSON.stringify(old))!;
    expect(source.matchers.get("PostToolUse")).toEqual(["Edit|Write|MultiEdit|Read|TodoWrite"]);
    const [check] = checkHooks([source], hookDeps, SELF);
    expect(check?.level).toBe("warn");
    expect(check?.detail).toContain("TaskCreate, TaskUpdate");
    expect(check?.fix).toContain("Run `concurext init` again");

    // No matcher, or "*", means every tool.
    for (const matcher of [undefined, "*"]) {
      const wide = JSON.parse(settingsWith(current()));
      for (const entry of HOOK_EVENTS) {
        if (entry.matcher) wide.hooks[entry.event][0].matcher = matcher;
      }
      const all = readHookSource("p.json", "project", JSON.stringify(wide))!;
      expect(levels(checkHooks([all], hookDeps, SELF))).toEqual(["ok Hooks"]);
    }
  });

  it("ignores other tools' hooks and unparseable settings", () => {
    const foreign = JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "lint" }] }] },
    });
    expect(readHookSource("a", "user", foreign)).toBeNull();
    expect(readHookSource("a", "user", "{not json")).toBeNull();
    expect(readHookSource("a", "user", null)).toBeNull();
  });

  it("checks that an enabled plugin resolves to this install", () => {
    const enabled = JSON.stringify({ enabledPlugins: { "concurext@concurext": true } });
    const source = readHookSource("u.json", "user", enabled)!;
    expect(levels(checkHooks([source], hookDeps, null))).toEqual(["fail Plugin"]);
    expect(levels(checkHooks([source], hookDeps, SELF))).toEqual(["ok Plugin"]);
    const other = checkHooks([source], hookDeps, path.resolve("/x/dist/cli/main.js"));
    expect(levels(other)).toEqual(["fail Plugin"]);
  });

  it("uses the runner's resolver, with the repo as the project", async () => {
    const calls: [string, string][] = [];
    const enabled = JSON.stringify({ enabledPlugins: { "concurext@concurext": true } });
    const deps = fakeDeps({
      cwd: path.join(ROOT, "src"),
      files: { [path.join(HOME, ".claude", "settings.json")]: enabled },
      resolveMain: async (cwd, projectDir) => {
        calls.push([cwd, projectDir]);
        return null;
      },
    });
    const checks = await collectChecks(deps);
    expect(calls).toEqual([[path.join(ROOT, "src"), ROOT]]);
    expect(checks.find((c) => c.name === "Plugin")?.level).toBe("fail");
  });

  it("warns when hooks are installed twice", () => {
    const both = JSON.stringify({
      ...mergeSettings({}, current()),
      enabledPlugins: { "concurext@concurext": true },
    });
    const source = readHookSource("u.json", "user", both)!;
    const checks = checkHooks([source], hookDeps, SELF);
    expect(levels(checks)).toEqual(["ok Hooks", "ok Plugin", "warn Hooks"]);
  });

  it("warns when the repository is the home directory", () => {
    const info = { workspace: HOME, repo: path.join(HOME, ".git"), branch: "main" };
    expect(checkRepo(info, null, HOME).level).toBe("warn");
    expect(checkRepo(INFO, null, HOME).level).toBe("ok");
  });

  it("flags a relative CONCUREXT_HOME, which is ignored", async () => {
    expect(checkStateDir(undefined)).toBeNull();
    expect(checkStateDir(STATE)).toBeNull();
    expect(checkStateDir("state")?.level).toBe("warn");
    const checks = await collectChecks(fakeDeps({ homeEnv: path.join(".", "state") }));
    expect(checks.find((c) => c.name === "CONCUREXT_HOME")?.level).toBe("warn");
  });

  /** True when the text has a C0 control character or DEL. */
  const hasControl = (text: string) =>
    [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

  it("strips control and invisible characters from repo strings it prints", async () => {
    expect(printable("feat/x\u001b[31m\u202Eevil\u200B\n")).toBe("feat/x[31mevil");
    const info = { ...INFO, branch: "feat/\u001b]0;pwned\u0007x" };
    expect(hasControl(checkRepo(info, "git@host:a/b.git\r\nfake: ok").detail)).toBe(false);
    const team = TEAM.replace("wss://relay.example.com", "wss://relay.example.com/\u001b[2J");
    const deps = fakeDeps({
      identity: () => ({ github: "ada" }),
      git: {
        repoInfo: async () => INFO,
        originUrl: async () => "o",
        defaultBranchFile: async () => team,
      },
    });
    for (const check of await checkTeam(INFO, "o", deps)) {
      expect(hasControl(check.detail)).toBe(false);
    }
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
    // Not signed in: the relay named by the repo is not contacted at all.
    const contacted: string[] = [];
    const anonymous = {
      ...deps,
      probe: async (url: string) => {
        contacted.push(url);
        return 200;
      },
    };
    expect(levels(await checkTeam(INFO, origin, anonymous))).toEqual(["ok Team", "fail Sign-in"]);
    expect(contacted).toEqual([]);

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

    // Signed in, but not a member: still no contact.
    const stranger = { ...anonymous, identity: () => ({ github: "eve" }) };
    expect(levels(await checkTeam(INFO, origin, stranger))).toEqual(["ok Team", "warn Sign-in"]);
    expect(contacted).toEqual([]);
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
