import { homedir } from "node:os";
import path from "node:path";

/**
 * Directory for daemon state. Overridable with CONCUREXT_HOME so tests and demos never touch
 * the real one. A relative value is ignored: it would resolve against whatever directory a
 * hook happens to run in, and split state per worktree.
 *
 * Kept in its own module, with no imports beyond os and path, because the hook shim uses it.
 */
export function concurextHome(): string {
  const value = process.env.CONCUREXT_HOME;
  return value && path.isAbsolute(value) ? value : path.join(homedir(), ".concurext");
}
