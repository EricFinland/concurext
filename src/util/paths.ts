import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

/** Directory for daemon state. Overridable so tests and demos never touch the real one. */
export function concurextHome(): string {
  return process.env.CONCUREXT_HOME || path.join(homedir(), ".concurext");
}

export function daemonInfoPath(): string {
  return path.join(concurextHome(), "daemon.json");
}

export function stateDbPath(): string {
  return path.join(concurextHome(), "state.db");
}

export function daemonLogPath(): string {
  return path.join(concurextHome(), "daemon.log");
}

export function captureFlagPath(): string {
  return path.join(concurextHome(), "capture.on");
}

export function captureDir(): string {
  return path.join(concurextHome(), "payloads");
}

/** Repo-relative paths always use forward slashes so symbol ids match across platforms. */
export function toPosix(p: string): string {
  return p.split(path.sep).join("/").replace(/\\/g, "/");
}

/**
 * Canonical form of an absolute path for comparisons. Windows paths are case-insensitive
 * and tools disagree about drive letter case and separators.
 */
export function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Repo-relative posix path of `file` inside `root`, or null when it is outside. */
export function relativeInside(root: string, file: string): string | null {
  const rel = path.relative(canonicalPath(root), canonicalPath(file));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  // Preserve the original casing of the file portion where possible.
  const original = path.resolve(file);
  const tail = original.slice(original.length - rel.length);
  return toPosix(tail.toLowerCase() === rel.toLowerCase() ? tail : rel);
}

export function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}
