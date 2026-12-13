import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  const temp = mkdtempSync(path.join(tmpdir(), "concurext-plugin-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));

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
  });

  const runRunner = (envPath: string, input = '{"hook_event_name":"SessionStart"}') =>
    spawnSync(process.execPath, [RUNNER, "hook", "concurext-plugin"], {
      input,
      env: { ...process.env, PATH: envPath, Path: envPath },
      encoding: "utf8",
      timeout: 10_000,
    });

  it("stays silent and exits 0 when concurext is not installed", () => {
    const empty = path.join(temp, "empty");
    mkdirSync(empty, { recursive: true });
    const result = runRunner(empty);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });

  /** A fake install whose main.js reports how it was called. */
  const fakePackage = (dir: string) => {
    mkdirSync(path.join(dir, "dist", "cli"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "concurext" }));
    writeFileSync(
      path.join(dir, "dist", "cli", "main.js"),
      'process.stdout.write("ran " + process.argv.slice(2).join(" "));\n',
    );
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
});
