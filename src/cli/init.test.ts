import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** Runs the compiled CLI, as a user does. Needs `npm run build` first (`npm test` does it). */
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MAIN = path.join(REPO, "dist", "cli", "main.js");
const RUNNER = path.join(REPO, "plugin", "scripts", "hook.mjs");

describe("concurext init", () => {
  const temp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "concurext-init-")));
  const home = path.join(temp, "concurext-home");
  let repos = 0;
  // Git also reads ~/.config/git/ignore, which may already list the settings file.
  const savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(temp, "xdg");

  beforeAll(() => {
    if (!existsSync(MAIN)) throw new Error("dist/ is missing. Run `npm run build` first.");
  });
  afterAll(() => {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    rmSync(temp, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      env: process.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  const newRepo = (files: Record<string, string> = {}) => {
    const dir = path.join(temp, `repo-${repos++}`);
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "README.md"), "hi\n");
    for (const [rel, text] of Object.entries(files)) writeFileSync(path.join(dir, rel), text);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "init");
    return dir;
  };

  const init = (cwd: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [MAIN, "init", ...args], {
      cwd,
      env: { ...process.env, CONCUREXT_HOME: home, ...env },
      encoding: "utf8",
    });

  it("installs and removes only our Codex hooks, including with a custom CODEX_HOME", () => {
    const dir = newRepo();
    const env = { CODEX_HOME: path.join(temp, "codex home") };
    const file = path.join(dir, ".codex", "hooks.json");
    const args = ["--agent", "codex"];
    expect(init(dir, args).status).toBe(0);
    const installed = JSON.parse(readFileSync(file, "utf8"));
    expect(installed.hooks.PreToolUse[0].matcher).toBe("^apply_patch$");
    expect(installed.hooks.PostToolUse[0].hooks[0].command).toContain("--vendor codex");
    expect(existsSync(settingsFile(dir))).toBe(false);
    const other = { hooks: [{ type: "command", command: "echo ok" }] };
    installed.hooks.SessionStart.push(other);
    writeFileSync(file, JSON.stringify(installed));
    expect(init(dir, args).status).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).hooks.PostToolUse).toHaveLength(1);
    expect(init(dir, [...args, "--remove"]).status).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ hooks: { SessionStart: [other] } });
    expect(init(dir, [...args, "--user"], env).status).toBe(0);
    expect(existsSync(path.join(env.CODEX_HOME, "hooks.json"))).toBe(true);
    expect(init(dir, ["--agent", "unknown"]).status).not.toBe(0);
  });

  const settingsFile = (repo: string) => path.join(repo, ".claude", "settings.local.json");
  const readSettings = (repo: string) => JSON.parse(readFileSync(settingsFile(repo), "utf8"));
  const ignored = (repo: string) =>
    spawnSync("git", ["check-ignore", "-q", ".claude/settings.local.json"], { cwd: repo })
      .status === 0;

  it("refuses outside a git repository and writes nothing", () => {
    const dir = path.join(temp, "not-a-repo");
    mkdirSync(dir, { recursive: true });
    const result = init(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Not inside a git repository");
    expect(existsSync(path.join(dir, ".claude"))).toBe(false);
  });

  it("points every hook at the home runner, which it installs with install.json", () => {
    const repo = newRepo();
    const result = init(repo);
    expect(result.status).toBe(0);
    const runner = path.join(home, "hook.mjs");
    const command = `node "${runner.split(path.sep).join("/")}" hook concurext-hook`;
    const { hooks } = readSettings(repo);
    for (const list of Object.values(hooks) as { hooks: { command: string }[] }[][]) {
      expect(list[0]?.hooks[0]?.command).toBe(command);
    }
    expect(readFileSync(runner, "utf8")).toBe(readFileSync(RUNNER, "utf8"));
    const record = JSON.parse(readFileSync(path.join(home, "install.json"), "utf8"));
    expect(record.main).toBe(realpathSync.native(MAIN));
  });

  it("makes git ignore the settings file through info/exclude, once", () => {
    const repo = newRepo();
    expect(ignored(repo)).toBe(false);
    expect(init(repo).stdout).toContain("so git ignores it");
    expect(ignored(repo)).toBe(true);
    expect(git(repo, "status", "--porcelain")).toBe("");
    const exclude = path.join(repo, ".git", "info", "exclude");
    init(repo);
    const lines = readFileSync(exclude, "utf8").split("\n");
    expect(lines.filter((l) => l === ".claude/settings.local.json")).toHaveLength(1);
  });

  it("leaves info/exclude alone when .gitignore already covers the file", () => {
    const repo = newRepo({ ".gitignore": ".claude/settings.local.json\n" });
    const exclude = path.join(repo, ".git", "info", "exclude");
    const before = existsSync(exclude) ? readFileSync(exclude, "utf8") : null;
    init(repo);
    expect(existsSync(exclude) ? readFileSync(exclude, "utf8") : null).toBe(before);
  });

  it("works from a linked worktree, whose exclude file is shared", () => {
    const repo = newRepo();
    const wt = path.join(temp, `wt-${repos}`);
    git(repo, "worktree", "add", "-q", "-b", "feat/x", wt);
    expect(init(wt).status).toBe(0);
    expect(existsSync(settingsFile(wt))).toBe(true);
    expect(ignored(wt)).toBe(true);
    expect(git(wt, "status", "--porcelain")).toBe("");
  });

  it("warns when the repository is the home directory", () => {
    const repo = newRepo();
    const result = init(repo, [], { HOME: repo, USERPROFILE: repo });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("home directory");
  });

  describe("--remove", () => {
    it("does not create a settings file that is not there", () => {
      const repo = newRepo();
      const result = init(repo, ["--remove"]);
      expect(result.status).toBe(0);
      expect(existsSync(path.join(repo, ".claude"))).toBe(false);
    });

    it("deletes the file, and an empty .claude, when it held only our hooks", () => {
      const repo = newRepo();
      init(repo);
      expect(init(repo, ["--remove"]).status).toBe(0);
      expect(existsSync(path.join(repo, ".claude"))).toBe(false);
    });

    it("keeps other settings and other files", () => {
      const repo = newRepo();
      mkdirSync(path.join(repo, ".claude"), { recursive: true });
      writeFileSync(path.join(repo, ".claude", "settings.json"), "{}\n");
      writeFileSync(settingsFile(repo), JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }));
      init(repo);
      init(repo, ["--remove"]);
      expect(readSettings(repo)).toEqual({ permissions: { allow: ["Bash(ls)"] } });

      writeFileSync(settingsFile(repo), "{}\n");
      init(repo);
      init(repo, ["--remove"]);
      expect(existsSync(settingsFile(repo))).toBe(false);
      expect(existsSync(path.join(repo, ".claude", "settings.json"))).toBe(true);
    });
  });

  it("writes a hook command that fails open once the install is gone", () => {
    const repo = newRepo();
    const ownHome = path.join(temp, "gone-home");
    init(repo, [], { CONCUREXT_HOME: ownHome });
    const command: string = readSettings(repo).hooks.PostToolUse[0].hooks[0].command;
    // Uninstalled: the recorded main.js no longer exists, and nothing is on PATH.
    writeFileSync(
      path.join(ownHome, "install.json"),
      JSON.stringify({ main: path.join(temp, "uninstalled", "dist", "cli", "main.js") }),
    );
    const empty = path.join(temp, "empty-path");
    mkdirSync(empty, { recursive: true });
    // Run it as written, with this Node, so a concurext installed next to Node is not found.
    const [, script, rest] = /^node "([^"]+)" (.*)$/.exec(command) ?? [];
    expect(script).toBeDefined();
    const result = spawnSync(process.execPath, [script!, ...rest!.split(" ")], {
      cwd: repo,
      input: JSON.stringify({ session_id: "s", cwd: repo, hook_event_name: "PostToolUse" }),
      env: { ...process.env, CONCUREXT_HOME: ownHome, PATH: empty, Path: empty },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });
});
