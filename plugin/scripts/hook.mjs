// Concurext hook runner. Claude Code runs it on every hook event, either from the plugin
// (${CLAUDE_PLUGIN_ROOT}/scripts/hook.mjs) or as the copy `concurext init` puts in the
// Concurext home folder (~/.concurext/hook.mjs).
//
// It finds the installed concurext package and runs its hook shim in this same process (one
// Node startup, not two). It never uses npx, and it never runs code from inside the project
// the agent is working in: a cloned repository could plant its own node_modules/concurext.
//
// Where it looks, in order:
//   1. install.json in the Concurext home folder (and next to this file), which every
//      concurext command rewrites with the absolute path of its own dist/cli/main.js.
//   2. PATH, absolute entries only.
// A candidate is used only when it is an absolute, existing main.js outside the current
// directory and $CLAUDE_PROJECT_DIR, in a package named "concurext".
//
// Fail open: if Concurext is not installed, resolving it takes longer than the shim budget,
// or anything at all goes wrong, it prints nothing and exits 0. `concurext doctor` is how a
// user finds out why nothing is happening.
//
// Node built-ins only. `concurext doctor` imports this file for resolveConcurextMain(); the
// runner itself starts only when this file is the process entry point.
import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_BUDGET_MS = 300;
const SELF = fileURLToPath(import.meta.url);

function isEntryPoint() {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    const resolved = realpathSync(path.resolve(entry));
    return process.platform === "win32"
      ? resolved.toLowerCase() === SELF.toLowerCase()
      : resolved === SELF;
  } catch {
    return false;
  }
}

// The hard stop comes first: nothing below may keep an agent waiting past the budget.
const RUNNING = isEntryPoint();
const guard = RUNNING
  ? setTimeout(
      () => process.exit(0),
      Number(process.env.CONCUREXT_HOOK_BUDGET_MS) || DEFAULT_BUDGET_MS,
    )
  : null;
guard?.unref();

/** The Concurext home folder. A relative CONCUREXT_HOME is ignored, as in the CLI. */
export function concurextHome(env = process.env) {
  const value = env.CONCUREXT_HOME;
  return value && path.isAbsolute(value) ? value : path.join(homedir(), ".concurext");
}

/** Absolute in the strict sense: on Windows a drive or UNC path, not "\dir" on this drive. */
function isAbsolute(p) {
  if (!path.isAbsolute(p)) return false;
  return process.platform !== "win32" || /^([a-zA-Z]:[\\/]|[\\/]{2})/.test(p);
}

async function realOrNull(p) {
  try {
    return await realpath(p);
  } catch {
    return null;
  }
}

/** Windows paths compare case-insensitively. */
const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

/** True when `p` is `root` or inside it. Both are real paths. */
function isInside(root, p) {
  const rel = path.relative(fold(root), fold(p));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const packageName = (main) =>
  readFile(path.join(path.dirname(main), "..", "..", "package.json"), "utf8").then(
    (text) => JSON.parse(text).name,
  );

/** The real path of `candidate` when it is a usable concurext main.js, else null. */
async function verify(candidate, rootsPromise) {
  if (typeof candidate !== "string" || !isAbsolute(candidate)) return null;
  if (path.basename(candidate) === "main.js") {
    // Fast path, for install.json, which records a real path: every check at once.
    const checks = await Promise.allSettled([
      realOrNull(candidate),
      rootsPromise,
      stat(candidate),
      packageName(candidate),
    ]);
    const [main, roots, info, name] = checks.map((c) =>
      c.status === "fulfilled" ? c.value : null,
    );
    if (main && fold(main) === fold(candidate) && info?.isFile() && name === "concurext") {
      return !roots || roots.some((root) => isInside(root, main)) ? null : main;
    }
  }
  // Symlinks (npm's bin links) and anything else: resolve first, then check the target.
  const [main, roots] = await Promise.all([realOrNull(candidate), rootsPromise]);
  if (!main || path.basename(main) !== "main.js") return null;
  if (roots.some((root) => isInside(root, main))) return null;
  try {
    const [info, name] = await Promise.all([stat(main), packageName(main)]);
    return info.isFile() && name === "concurext" ? main : null;
  } catch {
    return null;
  }
}

/** The install to run and whether install.json named it. */
async function locate({
  env = process.env,
  cwd = process.cwd(),
  selfDir = path.dirname(SELF),
} = {}) {
  // Independent lookups run concurrently: each one costs a thread pool round trip.
  const roots = Promise.all(
    [cwd, env.CLAUDE_PROJECT_DIR].filter(Boolean).map(async (dir) => {
      const resolved = path.resolve(cwd, dir);
      return (await realOrNull(resolved)) ?? resolved;
    }),
  );

  const files = [path.join(concurextHome(env), "install.json")];
  if (selfDir) files.push(path.join(selfDir, "install.json"));
  // Never rejects: a record not yet awaited must not become an unhandled rejection.
  const records = [...new Set(files)].map(async (file) => {
    try {
      return JSON.parse(await readFile(file, "utf8"))?.main;
    } catch {
      return null; // Missing, unreadable or unparseable.
    }
  });
  for (const record of records) {
    const main = await verify(await record, roots);
    if (main) return { main, fromRecord: true };
  }

  for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    // "." or node_modules/.bin would resolve against the project the agent is in.
    if (!dir || !isAbsolute(dir)) continue;
    const candidates = [
      // macOS and Linux: <prefix>/bin/concurext is a symlink to the package's main.js.
      path.join(dir, "concurext"),
      // Windows: the .cmd shim sits in <prefix>, next to <prefix>/node_modules.
      path.join(dir, "node_modules", "concurext", "dist", "cli", "main.js"),
      // Unix prefix layout when bin/concurext is a copy rather than a symlink.
      path.join(dir, "..", "lib", "node_modules", "concurext", "dist", "cli", "main.js"),
    ];
    for (const candidate of candidates) {
      const main = await verify(candidate, roots);
      if (main) return { main, fromRecord: false };
    }
  }
  return null;
}

/**
 * Where the installed concurext's dist/cli/main.js is, or null. Shared with `concurext
 * doctor` so it reports exactly what the hooks will run.
 */
export async function resolveConcurextMain(options = {}) {
  return (await locate(options))?.main ?? null;
}

async function run() {
  // Test only: stretches resolution past the budget so tests can see the guard fire.
  const delay = Number(process.env.CONCUREXT_TEST_RESOLVE_DELAY_MS) || 0;
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  const found = await locate();
  if (!found) process.exit(0);
  // The shim in main.js has its own budget from here on.
  clearTimeout(guard);
  // Tells main.js it need not record itself again (it compares the path with its own).
  globalThis[Symbol.for("concurext.runner")] = found;
  // main.js reads process.argv.slice(2), which is already ["hook", ...] for this script.
  await import(pathToFileURL(found.main).href);
}

if (RUNNING) run().catch(() => process.exit(0));
