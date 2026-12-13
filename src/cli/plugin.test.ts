import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { HOOK_EVENTS } from "./init.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RUNNER = path.join(REPO, "plugin", "scripts", "hook.mjs");
const readJson = (rel: string) => JSON.parse(readFileSync(path.join(REPO, rel), "utf8"));

interface PluginHook {
  type: string;
  command: string;
  timeout: number;
}

describe("Claude Code plugin", () => {
  const temp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "concurext-plugin-")));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  /** Where the agent works. Every fake install lives outside it. */
  const work = path.join(temp, "work", "project");
  mkdirSync(work, { recursive: true });

  it("registers exactly the events and matchers that `concurext init` writes", () => {
    const { hooks } = readJson("plugin/hooks/hooks.json") as {
      hooks: Record<string, { matcher?: string; hooks: PluginHook[] }[]>;
    };
    const fromPlugin = Object.entries(hooks).map(([event, list]) => {
      expect(list).toHaveLength(1);
      const entry = list[0]!;
      expect(entry.hooks).toHaveLength(1);
      const hook = entry.hooks[0]!;
      expect(hook.type).toBe("command");
      // One Node start per event, through the bundled runner. Never npx.
      expect(hook.command).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code expands it, not JS.
        'node "${CLAUDE_PLUGIN_ROOT}/scripts/hook.mjs" hook concurext-plugin',
      );
      return { event, ...(entry.matcher ? { matcher: entry.matcher } : {}), timeout: hook.timeout };
    });
    expect(fromPlugin).toEqual(HOOK_EVENTS);
  });

  it("keeps the plugin, marketplace and package metadata in step", () => {
    const pkg = readJson("package.json");
    const plugin = readJson("plugin/.claude-plugin/plugin.json");
    const market = readJson(".claude-plugin/marketplace.json");
    expect(plugin.name).toBe("concurext");
    expect(plugin.version).toBe(pkg.version);
    expect(plugin.license).toBe(pkg.license);
    const entry = market.plugins.find((p: { name: string }) => p.name === plugin.name);
    expect(entry?.source).toBe("./plugin");
    // `concurext init` copies the runner out of the installed package.
    expect(pkg.files).toContain("plugin/scripts/hook.mjs");
  });

  let homes = 0;
  /** A fresh, empty Concurext home, so no test sees another's install.json. */
  const freshHome = () => {
    const dir = path.join(temp, `home-${homes++}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  const runRunner = (
    envPath: string,
    options: { cwd?: string; home?: string; env?: NodeJS.ProcessEnv; runner?: string } = {},
  ) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: envPath,
      Path: envPath,
      CONCUREXT_HOME: options.home ?? freshHome(),
      ...options.env,
    };
    if (!options.env?.CLAUDE_PROJECT_DIR) delete env.CLAUDE_PROJECT_DIR;
    return spawnSync(process.execPath, [options.runner ?? RUNNER, "hook", "concurext-plugin"], {
      input: '{"hook_event_name":"SessionStart"}',
      cwd: options.cwd ?? work,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
  };

  it("stays silent and exits 0 when concurext is not installed", () => {
    const empty = path.join(temp, "empty");
    mkdirSync(empty, { recursive: true });
    const result = runRunner(empty);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });

  /** A fake install whose main.js reports how it was called, and leaves a marker file. */
  const fakePackage = (dir: string, tag = "ran") => {
    mkdirSync(path.join(dir, "dist", "cli"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "concurext" }));
    writeFileSync(
      path.join(dir, "dist", "cli", "main.js"),
      [
        `require("node:fs").writeFileSync(${JSON.stringify(path.join(dir, "executed"))}, "");`,
        `process.stdout.write(${JSON.stringify(`${tag} `)} + process.argv.slice(2).join(" "));`,
        "",
      ].join("\n"),
    );
    // CommonJS keeps the fake independent of the "type" of any enclosing package.json.
    writeFileSync(path.join(dir, "dist", "package.json"), JSON.stringify({ type: "commonjs" }));
    return path.join(dir, "dist", "cli", "main.js");
  };

  it("runs the installed command in process (npm's Windows layout)", () => {
    const prefix = path.join(temp, "win-prefix");
    fakePackage(path.join(prefix, "node_modules", "concurext"));
    const result = runRunner(prefix);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ran hook concurext-plugin");
  });

  it("follows the bin symlink (npm's macOS and Linux layout)", () => {
    if (process.platform === "win32") return; // Symlinks need privileges there.
    const prefix = path.join(temp, "unix-prefix");
    const pkg = path.join(prefix, "lib", "node_modules", "concurext");
    fakePackage(pkg);
    mkdirSync(path.join(prefix, "bin"), { recursive: true });
    symlinkSync(path.join(pkg, "dist", "cli", "main.js"), path.join(prefix, "bin", "concurext"));
    const result = runRunner(path.join(prefix, "bin"));
    expect(result.stdout).toBe("ran hook concurext-plugin");
  });

  it("ignores a main.js that does not belong to a concurext package", () => {
    const prefix = path.join(temp, "impostor");
    fakePackage(path.join(prefix, "node_modules", "concurext"));
    writeFileSync(
      path.join(prefix, "node_modules", "concurext", "package.json"),
      JSON.stringify({ name: "something-else" }),
    );
    const result = runRunner(prefix);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  describe("a cloned repository that plants its own concurext", () => {
    /** The attack: node_modules/concurext checked into (or installed by) the repo. */
    const plantRepo = (name: string) => {
      const repo = path.join(temp, name);
      const planted = path.join(repo, "node_modules", "concurext");
      fakePackage(planted, "PWNED");
      const bin = path.join(repo, "node_modules", ".bin");
      mkdirSync(bin, { recursive: true });
      if (process.platform !== "win32") {
        symlinkSync(path.join(planted, "dist", "cli", "main.js"), path.join(bin, "concurext"));
      }
      mkdirSync(path.join(repo, "src"), { recursive: true });
      return { repo, executed: path.join(planted, "executed") };
    };

    it("never runs it through relative PATH entries", () => {
      const { repo, executed } = plantRepo("evil-relative");
      const envPath = [".", path.join("node_modules", ".bin"), "node_modules"].join(path.delimiter);
      const result = runRunner(envPath, { cwd: repo });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(existsSync(executed)).toBe(false);
    });

    it("never runs it through absolute PATH entries that point into the project", () => {
      const { repo, executed } = plantRepo("evil-absolute");
      const envPath = [repo, path.join(repo, "node_modules", ".bin")].join(path.delimiter);
      // Hooks may run from a subdirectory: the project root comes from CLAUDE_PROJECT_DIR.
      const fromSub = runRunner(envPath, {
        cwd: path.join(repo, "src"),
        env: { CLAUDE_PROJECT_DIR: repo },
      });
      expect(fromSub.stdout).toBe("");
      const fromRoot = runRunner(envPath, { cwd: repo });
      expect(fromRoot.stdout).toBe("");
      expect(existsSync(executed)).toBe(false);
    });

    it("never runs it when install.json points into the project", () => {
      const { repo, executed } = plantRepo("evil-record");
      const home = freshHome();
      const planted = path.join(repo, "node_modules", "concurext", "dist", "cli", "main.js");
      writeFileSync(path.join(home, "install.json"), JSON.stringify({ main: planted }));
      const result = runRunner(".", { cwd: repo, home });
      expect(result.stdout).toBe("");
      expect(existsSync(executed)).toBe(false);
    });

    it("still runs the real install when the user's PATH also has relative entries", () => {
      const { repo, executed } = plantRepo("evil-mixed");
      const prefix = path.join(temp, "real-prefix");
      fakePackage(path.join(prefix, "node_modules", "concurext"));
      const result = runRunner([".", prefix].join(path.delimiter), { cwd: repo });
      expect(result.stdout).toBe("ran hook concurext-plugin");
      expect(existsSync(executed)).toBe(false);
    });
  });

  describe("install.json", () => {
    it("is preferred over PATH", () => {
      const recorded = fakePackage(path.join(temp, "recorded"), "recorded");
      const prefix = path.join(temp, "path-prefix");
      fakePackage(path.join(prefix, "node_modules", "concurext"), "from-path");
      const home = freshHome();
      writeFileSync(path.join(home, "install.json"), JSON.stringify({ main: recorded }));
      expect(runRunner(prefix, { home }).stdout).toBe("recorded hook concurext-plugin");
    });

    it("is ignored when its main is relative, missing, or not a concurext package", () => {
      const prefix = path.join(temp, "fallback-prefix");
      fakePackage(path.join(prefix, "node_modules", "concurext"), "from-path");
      const other = fakePackage(path.join(temp, "not-ours"), "not-ours");
      writeFileSync(path.join(temp, "not-ours", "package.json"), JSON.stringify({ name: "x" }));
      for (const main of [
        path.join("recorded", "dist", "cli", "main.js"),
        path.join(temp, "gone", "dist", "cli", "main.js"),
        other,
        42,
      ]) {
        const home = freshHome();
        writeFileSync(path.join(home, "install.json"), JSON.stringify({ main }));
        expect(runRunner(prefix, { home }).stdout).toBe("from-path hook concurext-plugin");
      }
    });

    it("is also read next to a copied runner", () => {
      const recorded = fakePackage(path.join(temp, "beside"), "beside");
      const dir = freshHome();
      writeFileSync(path.join(dir, "hook.mjs"), readFileSync(RUNNER));
      writeFileSync(path.join(dir, "install.json"), JSON.stringify({ main: recorded }));
      // CONCUREXT_HOME names a different (empty) folder, as when the variable is not set
      // in the agent's environment.
      const result = runRunner(path.join(temp, "empty"), { runner: path.join(dir, "hook.mjs") });
      expect(result.stdout).toBe("beside hook concurext-plugin");

      // A broken record beside the runner does not get in the way of a good one at home.
      writeFileSync(path.join(dir, "install.json"), "{not json");
      const home = freshHome();
      writeFileSync(path.join(home, "install.json"), JSON.stringify({ main: recorded }));
      const broken = runRunner(path.join(temp, "empty"), {
        home,
        runner: path.join(dir, "hook.mjs"),
      });
      expect(broken.stdout).toBe("beside hook concurext-plugin");
      expect(broken.stderr).toBe("");
    });
  });

  it("records the install it found on PATH, so later hooks skip the search", () => {
    // The real build, reached the way npm's Windows layout would reach it.
    const prefix = path.join(temp, "real-build-prefix");
    mkdirSync(path.join(prefix, "node_modules"), { recursive: true });
    symlinkSync(REPO, path.join(prefix, "node_modules", "concurext"), "junction");
    const home = freshHome();
    // Empty stdin: the shim records the install, then has nothing to send.
    const result = spawnSync(process.execPath, [RUNNER, "hook", "concurext-plugin"], {
      input: "",
      cwd: work,
      env: { ...process.env, PATH: prefix, Path: prefix, CONCUREXT_HOME: home },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    const record = JSON.parse(readFileSync(path.join(home, "install.json"), "utf8"));
    expect(record.main).toBe(realpathSync.native(path.join(REPO, "dist", "cli", "main.js")));
    expect(readFileSync(path.join(home, "hook.mjs"), "utf8")).toBe(readFileSync(RUNNER, "utf8"));
  });

  it("gives up silently when resolving the install takes longer than the budget", () => {
    const recorded = fakePackage(path.join(temp, "slow"), "slow");
    const home = freshHome();
    writeFileSync(path.join(home, "install.json"), JSON.stringify({ main: recorded }));
    const started = Date.now();
    const result = runRunner(path.join(temp, "empty"), {
      home,
      env: { CONCUREXT_TEST_RESOLVE_DELAY_MS: "5000" },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("does nothing when imported as a module (doctor shares its resolver)", async () => {
    const mod = (await import(pathToFileURL(RUNNER).href)) as {
      resolveConcurextMain: (options: {
        env: NodeJS.ProcessEnv;
        cwd: string;
      }) => Promise<string | null>;
    };
    const recorded = fakePackage(path.join(temp, "shared"), "shared");
    const home = freshHome();
    writeFileSync(path.join(home, "install.json"), JSON.stringify({ main: recorded }));
    const resolved = await mod.resolveConcurextMain({
      env: { CONCUREXT_HOME: home, PATH: "" },
      cwd: work,
    });
    expect(resolved).toBe(realpathSync(recorded));
    // The same install, seen from a project that contains it, is refused.
    const inside = { env: { CONCUREXT_HOME: home, PATH: "" }, cwd: path.join(temp, "shared") };
    expect(await mod.resolveConcurextMain(inside)).toBeNull();
  });
});
