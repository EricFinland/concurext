/**
 * Where this install of Concurext lives, recorded for the hook runner.
 *
 * The runner (plugin/scripts/hook.mjs, and the copy `concurext init` puts in the Concurext
 * home folder) reads install.json first, so it never has to search PATH, and never runs a
 * concurext planted inside the project an agent is working in.
 *
 * The hook shim calls recordInstall() on every event, so this stays cheap: one realpath and
 * one small read when nothing changed. Node built-ins only.
 */
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { concurextHome } from "./home.js";

export interface InstallRecord {
  /** Absolute real path of this install's dist/cli/main.js. */
  main: string;
  version: string;
}

export function installRecordPath(home = concurextHome()): string {
  return path.join(home, "install.json");
}

/** The runner `concurext init` points hooks at. */
export function homeRunnerPath(home = concurextHome()): string {
  return path.join(home, "hook.mjs");
}

/** The runner shipped in the package, next to dist/. */
export function bundledRunnerPath(main: string): string {
  return path.join(path.dirname(main), "..", "..", "plugin", "scripts", "hook.mjs");
}

function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Replace `file` in one step, so a hook reading it never sees half a file. */
function writeAtomic(file: string, data: string): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, data);
  try {
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Already gone.
    }
    throw error;
  }
}

export function readInstallRecord(home = concurextHome()): InstallRecord | null {
  try {
    const record = JSON.parse(readOrNull(installRecordPath(home)) ?? "") as Partial<InstallRecord>;
    return typeof record.main === "string" && typeof record.version === "string"
      ? { main: record.main, version: record.version }
      : null;
  } catch {
    return null;
  }
}

/** Copy the bundled runner to the home folder unless it is already there. Throws on failure. */
export function installRunner(main: string, home = concurextHome()): string {
  const source = readFileSync(bundledRunnerPath(main), "utf8");
  const target = homeRunnerPath(home);
  if (readOrNull(target) !== source) {
    mkdirSync(home, { recursive: true });
    writeAtomic(target, source);
  }
  return target;
}

/**
 * Record `main` as the install to run, and refresh the home runner with it. Returns the record
 * now on disk. Throws when `main` is not a concurext package or the files cannot be written.
 */
export function writeInstallRecord(
  main: string,
  version: string,
  home = concurextHome(),
): InstallRecord {
  // The native form (true case, no 8.3 names) is what the runner's realpath returns.
  const real = realpathSync.native(main);
  const current = readInstallRecord(home);
  if (current?.main === real && current.version === version) return current;
  const pkg = path.join(path.dirname(real), "..", "..", "package.json");
  if ((JSON.parse(readFileSync(pkg, "utf8")) as { name?: unknown }).name !== "concurext") {
    throw new Error(`${real} is not part of a concurext package`);
  }
  mkdirSync(home, { recursive: true });
  const record = { main: real, version };
  writeAtomic(installRecordPath(home), `${JSON.stringify(record, null, 2)}\n`);
  try {
    installRunner(real, home);
  } catch {
    // An install without the runner (a partial checkout) still records where it is.
  }
  return record;
}

/** writeInstallRecord for every command: never throws, never prints. */
export function recordInstall(main: string, version: string, home = concurextHome()): void {
  try {
    writeInstallRecord(main, version, home);
  } catch {
    // Read-only home, a source checkout without dist, a race with another process. The
    // next command tries again.
  }
}
