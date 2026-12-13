// Plugin hook runner. Claude Code calls this on every hook event the plugin registers.
//
// It finds the `concurext` command installed on PATH and runs its hook shim in this same
// process (one Node startup, not two, so the 300 ms budget holds). It never uses npx.
//
// Fail open: if Concurext is not installed, or anything at all goes wrong, it prints nothing
// and exits 0. `concurext doctor` is how a user finds out why nothing is happening.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** True when `main` is dist/cli/main.js inside a package named concurext. */
function isConcurextMain(main) {
  try {
    if (path.basename(main) !== "main.js" || !existsSync(main)) return false;
    const pkg = path.join(path.dirname(main), "..", "..", "package.json");
    return JSON.parse(readFileSync(pkg, "utf8")).name === "concurext";
  } catch {
    return false;
  }
}

/** Where `concurext` on PATH really lives, for npm's layouts on Windows, macOS and Linux. */
function findConcurextMain(envPath) {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidates = [];
    try {
      // macOS and Linux: <prefix>/bin/concurext is a symlink to the package's main.js.
      const bin = path.join(dir, "concurext");
      if (existsSync(bin)) candidates.push(realpathSync(bin));
    } catch {
      // Unreadable entry. Try the package layouts below.
    }
    // Windows: the .cmd shim sits in <prefix>, next to <prefix>/node_modules.
    candidates.push(path.join(dir, "node_modules", "concurext", "dist", "cli", "main.js"));
    // Unix prefix layout when bin/concurext is a copy rather than a symlink.
    candidates.push(
      path.join(dir, "..", "lib", "node_modules", "concurext", "dist", "cli", "main.js"),
    );
    for (const candidate of candidates) {
      if (isConcurextMain(candidate)) return candidate;
    }
  }
  return null;
}

try {
  const main = findConcurextMain(process.env.PATH ?? process.env.Path ?? "");
  if (!main) process.exit(0);
  // main.js reads process.argv.slice(2), which is already ["hook", ...] for this script.
  await import(pathToFileURL(main).href);
} catch {
  process.exit(0);
}
