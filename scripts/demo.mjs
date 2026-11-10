#!/usr/bin/env node
/**
 * End-to-end demo. Builds a throwaway repo with three git worktrees and plays three Claude
 * Code sessions against it. Every step is a real hook call: this script spawns the real
 * shim, which talks to a real daemon, exactly as Claude Code would. Nothing touches your
 * own ~/.concurext or any real repository.
 *
 *   npm run demo
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint("1");
const dim = paint("2");
const green = paint("32");
const yellow = paint("33");
const cyan = paint("36");
const magenta = paint("35");

const FILES = {
  "src/models/user.ts": "export interface User {\n  id: number;\n  name: string;\n}\n",
  "src/routes/user.ts": `import type { User } from "../models/user";

const users: User[] = [];

export async function getUser(id: number): Promise<User | undefined> {
  return users.find((u) => u.id === id);
}
`,
  "src/pricing.ts": `export function calculatePrice(amount: number, quantity: number): number {
  return amount * quantity;
}

export function formatPrice(value: number): string {
  return value.toFixed(2);
}
`,
  "worker/job.py": "def run_job(job_id: int, attempts: int = 3) -> bool:\n    return job_id > 0\n",
};

const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "concurext-demo-")));
const env = { ...process.env, CONCUREXT_HOME: path.join(root, "home") };
const repo = path.join(root, "shop");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
const cli = (...args) => spawnSync(process.execPath, [MAIN, ...args], { env, encoding: "utf8" });

const latencies = [];
const injectedTokens = new Map();
let step = 0;

class Agent {
  constructor(name, paintName, branch) {
    this.name = name;
    this.paint = paintName;
    this.sessionId = `${name.toLowerCase()}${"0".repeat(7)}-demo`;
    this.cwd = path.join(root, `wt-${name.toLowerCase()}`);
    git(repo, "worktree", "add", "-q", "-b", branch, this.cwd);
    this.branch = branch;
  }

  hook(description, fields) {
    const input = JSON.stringify({ session_id: this.sessionId, cwd: this.cwd, ...fields });
    const started = performance.now();
    const result = spawnSync(process.execPath, [MAIN, "hook"], { input, env, encoding: "utf8" });
    const ms = performance.now() - started;
    latencies.push(ms);

    let context = null;
    if (result.stdout.trim()) {
      context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
      const tokens = Math.ceil(context.length / 4);
      injectedTokens.set(this.name, (injectedTokens.get(this.name) ?? 0) + tokens);
    }
    const tag = this.paint(`agent ${this.name}`);
    const outcome = context ? yellow("context injected") : dim("nothing injected");
    console.log(
      `${dim(String(++step).padStart(2))}  ${tag}  ${description.padEnd(52)} ${outcome} ${dim(`${ms.toFixed(0)} ms`)}`,
    );
    if (context) {
      for (const line of context.split("\n")) console.log(`      ${dim("|")} ${line}`);
      console.log("");
    }
    if (result.status !== 0) throw new Error(`hook exited ${result.status}, it must always exit 0`);
    return context;
  }

  start() {
    return this.hook("starts a session", { hook_event_name: "SessionStart", source: "startup" });
  }

  prompt(text) {
    return this.hook(`is asked: "${text}"`.slice(0, 52), {
      hook_event_name: "UserPromptSubmit",
      prompt: text,
    });
  }

  edit(file, oldString, newString, what) {
    const abs = path.join(this.cwd, file);
    const tool = {
      tool_name: "Edit",
      tool_input: { file_path: abs, old_string: oldString, new_string: newString },
    };
    const pre = this.hook(`is about to edit ${what}`, { hook_event_name: "PreToolUse", ...tool });
    writeFileSync(abs, readFileSync(abs, "utf8").replace(oldString, newString));
    const post = this.hook(`finished editing ${what}`, { hook_event_name: "PostToolUse", ...tool });
    return { pre, post };
  }

  write(file, content) {
    const abs = path.join(this.cwd, file);
    const tool = { tool_name: "Write", tool_input: { file_path: abs, content } };
    const pre = this.hook(`is about to write ${file}`, { hook_event_name: "PreToolUse", ...tool });
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    const post = this.hook(`finished writing ${file}`, { hook_event_name: "PostToolUse", ...tool });
    return { pre, post };
  }
}

function heading(text) {
  console.log(`\n${bold(text)}\n`);
}

function expect(condition, message) {
  if (!condition) throw new Error(`demo check failed: ${message}`);
  console.log(`      ${green("ok")} ${message}\n`);
}

try {
  mkdirSync(repo, { recursive: true });
  for (const [file, content] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), content);
  }
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "demo@example.invalid");
  git(repo, "config", "user.name", "Demo");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");

  console.log(bold("Concurext demo"));
  console.log(dim("Three agents, one repo, three git worktrees. Every line is a real hook call"));
  console.log(dim("through the real shim and daemon. Only the agents themselves are scripted.\n"));

  const started = cli("daemon", "start");
  if (started.status !== 0) throw new Error(`daemon did not start: ${started.stderr}`);

  const a = new Agent("A", cyan, "feat/uuid-users");
  const b = new Agent("B", magenta, "feat/orders");
  const c = new Agent("C", green, "feat/price-cache");

  heading("1. Agents can see each other's intent");
  a.start();
  a.prompt("Change user IDs from integers to UUID strings.");
  const board = b.start();
  expect(
    board?.includes("Change user IDs from integers to UUID strings"),
    "B learns what A is doing the moment it starts",
  );
  b.prompt("Add an endpoint that returns a user's recent orders.");

  heading("2. A contract change reaches the agent it would break (benchmark S1)");
  const change = a.edit(
    "src/routes/user.ts",
    "getUser(id: number)",
    "getUser(id: string)",
    "getUser in src/routes/user.ts",
  );
  expect(change.pre === null && change.post === null, "A is never told about its own change");
  const orders = b.write(
    "src/api/orders.ts",
    `import { getUser } from "../routes/user";

export async function recentOrders(userId: number) {
  const user = await getUser(userId);
  return user ? [] : null;
}
`,
  );
  expect(
    orders.post?.includes('priority="P0"') && orders.post.includes("getUser(id: string)"),
    "B wrote a caller of the old signature and was told before its turn ended",
  );

  heading("3. Two agents reach for the same function (benchmark S3)");
  c.start();
  c.prompt("Add caching to the pricing function.");
  c.edit(
    "src/pricing.ts",
    "return amount * quantity;",
    "return cached(amount * quantity);",
    "calculatePrice in src/pricing.ts",
  );
  const collide = b.edit(
    "src/pricing.ts",
    "return amount * quantity;",
    "return convert(amount * quantity);",
    "calculatePrice in src/pricing.ts",
  );
  expect(
    collide.pre?.includes('kind="lease_overlap" priority="P1"'),
    "B is warned before its edit lands, with C's intent attached",
  );

  heading("4. No overlap, no tokens (benchmark S4)");
  const quiet = a.edit(
    "worker/job.py",
    "attempts: int = 3",
    "attempts: int = 5",
    "run_job in worker/job.py",
  );
  expect(
    quiet.pre === null && quiet.post === null,
    "A works in a file nobody else touches and hears nothing",
  );

  heading("What a human sees: concurext status");
  console.log(cli("status").stdout);

  const sorted = [...latencies].sort((x, y) => x - y);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  heading("Overhead");
  console.log(`  hook calls        ${latencies.length}`);
  console.log(
    `  hook latency      p50 ${at(0.5).toFixed(0)} ms, p95 ${at(0.95).toFixed(0)} ms ${dim("(includes Node startup; design target p95 < 150 ms)")}`,
  );
  for (const agent of [a, b, c]) {
    console.log(`  tokens injected   agent ${agent.name}: ${injectedTokens.get(agent.name) ?? 0}`);
  }
  console.log("");
} finally {
  cli("daemon", "stop");
  // Give Windows a moment to release the SQLite files before deleting them.
  await new Promise((resolve) => setTimeout(resolve, 300));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
