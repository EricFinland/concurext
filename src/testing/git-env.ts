import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Keeps every git process a test starts away from the developer's own git setup.
 *
 * Fixtures live in the OS temp dir. If that dir sits inside a repository (for example a home
 * folder that is itself a git repo), `git rev-parse` in a non-repo fixture dir would find the
 * enclosing repo and tests would see it. A ceiling at the temp dir stops that search. Global
 * and system config (autocrlf, default branch, hooks path, signing) are ignored so results do
 * not depend on the machine.
 *
 * Runs in each test worker before any test file. Child processes (the shim and the daemon
 * in the end to end tests) inherit these variables.
 */
function applyGitTestEnv(env: NodeJS.ProcessEnv): void {
  const temp = tmpdir();
  const ceilings = new Set([path.resolve(temp)]);
  try {
    // Symlinked or 8.3 short temp paths (macOS /var, Windows RUNNER~1) resolve differently.
    ceilings.add(realpathSync.native(temp));
  } catch {
    // Keep the unresolved path only.
  }
  if (env.GIT_CEILING_DIRECTORIES) ceilings.add(env.GIT_CEILING_DIRECTORIES);
  env.GIT_CEILING_DIRECTORIES = [...ceilings].join(path.delimiter);

  env.GIT_CONFIG_NOSYSTEM = "1";
  // Git for Windows maps /dev/null to NUL, so this works on every platform.
  env.GIT_CONFIG_GLOBAL = "/dev/null";

  // Set when tests run from inside a git hook. They would point every fixture at this repo.
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
  ]) {
    delete env[name];
  }
}

applyGitTestEnv(process.env);
