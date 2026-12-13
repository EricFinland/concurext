import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  homeRunnerPath,
  installRecordPath,
  readInstallRecord,
  recordInstall,
  writeInstallRecord,
} from "./install.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("install record", () => {
  const temp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "concurext-install-")));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));

  const fakePackage = (name: string, pkgName = "concurext") => {
    const dir = path.join(temp, name);
    mkdirSync(path.join(dir, "dist", "cli"), { recursive: true });
    mkdirSync(path.join(dir, "plugin", "scripts"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: pkgName }));
    writeFileSync(path.join(dir, "dist", "cli", "main.js"), "");
    writeFileSync(path.join(dir, "plugin", "scripts", "hook.mjs"), `// runner of ${name}\n`);
    return path.join(dir, "dist", "cli", "main.js");
  };

  it("records the real path and version, and copies the runner next to it", () => {
    const main = fakePackage("a");
    const home = path.join(temp, "home-a");
    writeInstallRecord(main, "1.2.3", home);
    expect(readInstallRecord(home)).toEqual({ main: realpathSync.native(main), version: "1.2.3" });
    expect(readFileSync(homeRunnerPath(home), "utf8")).toBe("// runner of a\n");
  });

  it("rewrites nothing when nothing changed, and follows a move", () => {
    const main = fakePackage("b");
    const home = path.join(temp, "home-b");
    writeInstallRecord(main, "1.0.0", home);
    const before = statSync(installRecordPath(home)).mtimeMs;
    const text = readFileSync(installRecordPath(home), "utf8");
    writeInstallRecord(main, "1.0.0", home);
    expect(readFileSync(installRecordPath(home), "utf8")).toBe(text);
    expect(statSync(installRecordPath(home)).mtimeMs).toBe(before);

    const moved = fakePackage("b2");
    writeInstallRecord(moved, "1.0.0", home);
    expect(readInstallRecord(home)?.main).toBe(realpathSync.native(moved));
    expect(readFileSync(homeRunnerPath(home), "utf8")).toBe("// runner of b2\n");
  });

  it("refuses a main.js outside a concurext package, and recordInstall never throws", () => {
    const main = fakePackage("c", "not-concurext");
    const home = path.join(temp, "home-c");
    expect(() => writeInstallRecord(main, "1.0.0", home)).toThrow(/not part of a concurext/);
    expect(() => recordInstall(main, "1.0.0", home)).not.toThrow();
    expect(() => recordInstall(path.join(temp, "missing.js"), "1.0.0", home)).not.toThrow();
    expect(readInstallRecord(home)).toBeNull();
  });
});

describe("SQLite warning filter", () => {
  it("hides only the SQLite ExperimentalWarning", () => {
    const warnings = pathToFileURL(path.join(REPO, "dist", "util", "warnings.js")).href;
    const script = [
      `import { quietSqliteWarning } from ${JSON.stringify(warnings)};`,
      "quietSqliteWarning();",
      'await import("node:sqlite");',
      'process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");',
      'process.emitWarning("Something else is experimental", "ExperimentalWarning");',
      'process.emitWarning("SQLite is an experimental feature", "DeprecationWarning");',
    ].join("\n");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("Something else is experimental");
    expect(result.stderr).toContain("DeprecationWarning: SQLite is an experimental feature");
    expect(result.stderr).not.toContain("ExperimentalWarning: SQLite");
  });
});
