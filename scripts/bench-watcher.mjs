#!/usr/bin/env node
/**
 * What the filesystem watcher costs hook calls, and how fast it reacts.
 *
 * Two daemons with separate Concurext homes, one with the watcher off (CONCUREXT_WATCH=off),
 * one with it on, each with one session alone in the same worktree, so no hook injects
 * anything. Hook calls alternate between the two. A third phase repeats the comparison while
 * another process rewrites files in the worktree every 100 ms. Then it measures the time
 * from a file write to the contract delta showing up in the daemon's status.
 *
 * Everything lives in a throwaway folder in the system temp directory, and both daemons are
 * stopped at the end. Nothing touches ~/.concurext or a real repository.
 *
 *   npm run bench:watcher          (N=40 hook calls per kind and mode)
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "dist",
  "cli",
  "main.js",
);
const N = Number(process.env.N ?? 40);
const WRITES = Number(process.env.WRITES ?? 20);

const FILES = {
  "src/pricing.ts": `export function calculatePrice(amount: number, quantity: number): number {
  return amount * quantity;
}

export function formatPrice(value: number): string {
  return value.toFixed(2);
}
`,
  "src/notes.ts": "export const notes: string[] = [];\n",
  "worker/job.py": "def run_job(job_id: int) -> bool:\n    return job_id > 0\n",
};

const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "concurext-bench-watch-")));
const repo = path.join(root, "app");
const worktree = path.join(root, "wt");
// Git isolated from this machine's config, as in the tests.
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" });

mkdirSync(repo, { recursive: true });
for (const [file, content] of Object.entries(FILES)) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), content);
}
git(repo, "init", "-q", "-b", "main");
git(repo, "-c", "user.email=bench@example.invalid", "-c", "user.name=bench", "add", "-A");
git(
  repo,
  "-c",
  "user.email=bench@example.invalid",
  "-c",
  "user.name=bench",
  "commit",
  "-qm",
  "init",
);
git(repo, "worktree", "add", "-q", "-b", "feat/bench", worktree);

const modes = {
  off: { ...gitEnv, CONCUREXT_HOME: path.join(root, "home-off"), CONCUREXT_WATCH: "off" },
  on: { ...gitEnv, CONCUREXT_HOME: path.join(root, "home-on"), CONCUREXT_WATCH: "" },
};

const cli = (env, ...args) =>
  spawnSync(process.execPath, [MAIN, ...args], { env, encoding: "utf8" });
const info = (env) =>
  JSON.parse(readFileSync(path.join(env.CONCUREXT_HOME, "daemon.json"), "utf8"));

function request(env, method, route, body) {
  const { port, token } = info(env);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: route,
        headers: {
          authorization: `Bearer ${token}`,
          "x-concurext-budget-ms": "300",
          ...(body ? { "content-type": "application/json" } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      },
    );
    req.on("error", reject);
    req.end(body ?? undefined);
  });
}

/** Spawn the real shim, like Claude Code does. Async, so other work keeps running. */
function hook(env, fields) {
  const input = JSON.stringify({ cwd: worktree, ...fields });
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(process.execPath, [MAIN, "hook"], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let out = "";
    child.stdout.on("data", (c) => {
      out += c;
    });
    child.on("close", () => resolve({ ms: performance.now() - started, out }));
    child.stdin.end(input);
  });
}

async function daemonTrip(env, fields) {
  const started = performance.now();
  await request(env, "POST", "/v1/hook/claude-code", JSON.stringify({ cwd: worktree, ...fields }));
  return performance.now() - started;
}

const pct = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
};
const fmt = (values) => `${pct(values, 0.5).toFixed(0)} / ${pct(values, 0.95).toFixed(0)}`;

const start = (mode) => ({ session_id: `${mode}-session`, hook_event_name: "SessionStart" });
const read = (mode) => ({
  session_id: `${mode}-session`,
  hook_event_name: "PostToolUse",
  tool_name: "Read",
  tool_input: { file_path: path.join(worktree, "src/pricing.ts") },
});

async function phase(label) {
  const results = {};
  for (const mode of Object.keys(modes)) {
    results[mode] = { start: [], post: [], trip: [], injected: 0 };
  }
  for (let i = 0; i < N; i++) {
    // Alternate which daemon goes first, so drift on the machine hits both equally.
    const order = i % 2 === 0 ? ["off", "on"] : ["on", "off"];
    for (const mode of order) {
      const env = modes[mode];
      const a = await hook(env, start(mode));
      const b = await hook(env, read(mode));
      results[mode].start.push(a.ms);
      results[mode].post.push(b.ms);
      if (a.out || b.out) results[mode].injected++;
      results[mode].trip.push(await daemonTrip(env, read(mode)));
    }
  }
  return { label, results };
}

const cleanup = () => {
  for (const env of Object.values(modes)) cli(env, "daemon", "stop");
};

try {
  for (const env of Object.values(modes)) {
    if (cli(env, "daemon", "start").status !== 0) throw new Error("daemon did not start");
  }
  // Register each session, and let the watching daemon start its watcher.
  for (const mode of Object.keys(modes)) await hook(modes[mode], start(mode));
  await new Promise((resolve) => setTimeout(resolve, 500));
  const watching = JSON.parse(await request(modes.on, "GET", "/v1/status")).watching;
  if (!watching?.some((w) => w.state === "watching")) throw new Error("the watcher is not running");

  const idle = await phase("idle worktree");

  // Another process rewrites two files every 100 ms: one body change, one signature change.
  const writer = spawn(
    process.execPath,
    [
      "-e",
      `const fs = require("node:fs"); let i = 0;
       setInterval(() => {
         i++;
         fs.writeFileSync(${JSON.stringify(path.join(worktree, "src/notes.ts"))},
           "export const notes: string[] = [" + JSON.stringify(String(i)) + "];\\n");
         fs.writeFileSync(${JSON.stringify(path.join(worktree, "worker/job.py"))},
           "def run_job(job_id: " + (i % 2 ? "str" : "int") + ") -> bool:\\n    return True\\n");
       }, 100);`,
    ],
    { stdio: "ignore" },
  );
  let busy;
  try {
    busy = await phase("files changing every 100 ms");
  } finally {
    writer.kill();
  }
  await new Promise((resolve) => setTimeout(resolve, 1500));

  // Reaction: write a signature change, poll status until the delta is (or is no longer) there.
  const reactions = [];
  const file = path.join(worktree, "src/pricing.ts");
  const original = readFileSync(file, "utf8");
  for (let i = 0; i < WRITES; i++) {
    const changed = i % 2 === 0;
    writeFileSync(
      file,
      changed ? original.replace("quantity: number)", "quantity: number, discount = 0)") : original,
    );
    const written = performance.now();
    for (;;) {
      const status = JSON.parse(await request(modes.on, "GET", "/v1/status"));
      const present = status.repos.some((r) =>
        r.deltas.some((d) => d.symbol === "src/pricing.ts#function:calculatePrice"),
      );
      if (present === changed) break;
      if (performance.now() - written > 10_000) throw new Error("the watcher did not react");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    reactions.push(performance.now() - written);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  console.log(`Hook latency in ms, p50 / p95, ${N} calls each (no call injects anything)\n`);
  for (const { label, results } of [idle, busy]) {
    console.log(`${label}`);
    console.log("                                    watcher off   watcher on");
    const row = (name, key) =>
      console.log(`  ${name.padEnd(34)}${fmt(results.off[key]).padEnd(14)}${fmt(results.on[key])}`);
    row("SessionStart, spawn to exit", "start");
    row("PostToolUse Read, spawn to exit", "post");
    row("PostToolUse Read, daemon only", "trip");
    const injected = results.off.injected + results.on.injected;
    if (injected > 0) console.log(`  (warning: ${injected} calls injected something)`);
    console.log("");
  }
  console.log(
    `Watcher reaction, file write to delta recorded: p50 ${pct(reactions, 0.5).toFixed(0)} ms, ` +
      `p95 ${pct(reactions, 0.95).toFixed(0)} ms, max ${Math.max(...reactions).toFixed(0)} ms ` +
      `over ${WRITES} writes (includes the 200 ms debounce)`,
  );
} finally {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 500));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
