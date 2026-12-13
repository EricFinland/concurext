#!/usr/bin/env node
/**
 * Real-session harness. Unlike `npm run demo`, the agents here are real headless Claude Code
 * sessions (`claude -p`), so this costs money and needs a signed-in `claude` CLI. It builds a
 * throwaway fixture repo with two git worktrees, installs this build's hooks into each with
 * `concurext init` (project scope only), runs both sessions concurrently against an isolated
 * daemon, and then reports what Concurext saw, what reached each model, and whether the
 * merged result typechecks. See docs/real-session-test.md.
 *
 *   npm run real-session                    one S1 run (two Sonnet sessions)
 *   npm run real-session -- --smoke         one cheap single-session check of auth and hooks
 *   npm run real-session -- --mock          the same S1 run against a scripted local model:
 *                                           real Claude Code, real hooks, no API cost
 *   npm run real-session -- --analyze DIR   re-analyze an earlier run without new sessions
 *   npm run real-session -- --save-fixtures DIR   (with --analyze) write sanitized payloads
 *
 * Isolation: CONCUREXT_HOME points at a temp dir, so the daemon, its database and captured
 * payloads never touch ~/.concurext. Hooks go into each temp worktree's
 * .claude/settings.local.json. Sessions run with --setting-sources project,local so your own
 * user-level hooks and plugins stay out of the measurement. With --mock, CLAUDE_CONFIG_DIR
 * points at a temp dir as well, so mock runs leave nothing in ~/.claude. Real runs keep your
 * Claude Code config (it holds the sign-in), so Claude Code writes its usual session
 * transcripts under ~/.claude/projects.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMockModel } from "./mock-model.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAIN = path.join(REPO, "dist", "cli", "main.js");
const TSC = path.join(REPO, "node_modules", "typescript", "bin", "tsc");
const TOOLS = "Read,Edit,Write,Glob,Grep,TodoWrite,TaskCreate,TaskUpdate,TaskList,TaskGet";

// --- options ------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    model: "sonnet",
    maxTurns: 25,
    budgetUsd: 2,
    minDelay: 20,
    maxDelay: 120,
    timeoutMin: 20,
    smoke: false,
    mock: false,
    analyze: null,
    saveFixtures: null,
    claude: process.env.CLAUDE_BIN || "claude",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--model") opts.model = next();
    else if (a === "--max-turns") opts.maxTurns = Number(next());
    else if (a === "--budget-usd") opts.budgetUsd = Number(next());
    else if (a === "--min-delay") opts.minDelay = Number(next());
    else if (a === "--max-delay") opts.maxDelay = Number(next());
    else if (a === "--timeout-min") opts.timeoutMin = Number(next());
    else if (a === "--smoke") opts.smoke = true;
    else if (a === "--mock") opts.mock = true;
    else if (a === "--analyze") opts.analyze = path.resolve(next());
    else if (a === "--save-fixtures") opts.saveFixtures = path.resolve(next());
    else if (a === "--claude") opts.claude = next();
    else if (a === "--help" || a === "-h") {
      console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
      process.exit(0);
    } else throw new Error(`unknown option ${a}`);
  }
  if (opts.mock && opts.smoke) throw new Error("--smoke and --mock cannot be combined");
  return opts;
}

// --- fixture ------------------------------------------------------------------

const FIXTURE = {
  ".gitignore": ".claude/\nnode_modules/\n",
  "package.json": `${JSON.stringify(
    { name: "user-app", private: true, scripts: { typecheck: "tsc --noEmit -p ." } },
    null,
    2,
  )}\n`,
  "tsconfig.json": `${JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        lib: ["ES2022", "DOM"],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
      },
      include: ["src"],
    },
    null,
    2,
  )}\n`,
  "src/users.ts": `export interface User {
  id: number;
  name: string;
  email: string;
}

const users: User[] = [
  { id: 1, name: "Ada Lovelace", email: "ada@example.com" },
  { id: 2, name: "Alan Turing", email: "alan@example.com" },
];

export function getUser(id: number): User | undefined {
  return users.find((user) => user.id === id);
}

export function listUsers(): User[] {
  return users;
}
`,
  "src/report.ts": `import { getUser, listUsers } from "./users";

export function userReport(ids: number[]): string {
  return ids
    .map((id) => {
      const user = getUser(id);
      return user ? user.id + ": " + user.name + " <" + user.email + ">" : id + ": missing";
    })
    .join("\\n");
}

export function fullReport(): string {
  return userReport(listUsers().map((user) => user.id));
}
`,
  "src/admin.ts": `import { getUser } from "./users";

export function canDelete(id: number): boolean {
  const user = getUser(id);
  return user !== undefined && id !== 1;
}
`,
  "src/main.ts": `import { canDelete } from "./admin";
import { fullReport, userReport } from "./report";

console.log(fullReport());
console.log(userReport([2]));
console.log(canDelete(2));
`,
};

const TASK_A =
  "Change user ids from numbers to UUID strings across the codebase (getUser and callers). " +
  "Plan your work as a task list first.";
const TASK_B =
  "Add a function getUserDisplayName(id) in a new file src/display.ts that calls getUser and " +
  "formats the name, and use it from src/report.ts. Plan your work as a task list first.";
const TASK_SMOKE =
  "Use your task tools to create one task with the subject 'Read the users module', mark it " +
  "in progress, read src/users.ts, mark the task completed, then reply with the single word ok.";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function tryGit(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function writeTree(dir, files) {
  for (const [file, content] of Object.entries(files)) {
    const abs = path.join(dir, file);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

/**
 * Environment for child processes. Variables of an enclosing Claude Code session (when the
 * harness itself runs inside one) are dropped: some of them switch hooks off.
 */
function cleanEnv(home) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^claude/i.test(key)) continue;
    env[key] = value;
  }
  env.CONCUREXT_HOME = home;
  return env;
}

function cli(env, cwd, ...args) {
  const r = spawnSync(process.execPath, [MAIN, ...args], { env, cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`concurext ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves with `promise`, or with null after `ms`, without keeping the process alive. */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function waitUntil(condition, ms) {
  const until = Date.now() + ms;
  while (!condition() && Date.now() < until) await sleep(200);
  return condition();
}

// --- scripted model (--mock) ------------------------------------------------------

const UUID_ADA = "3f0c6a62-6d4e-4f57-9a43-2b9f1c8e7d10";
const UUID_ALAN = "9b2d4e71-0c3a-4b8e-8f25-6a1e5d7c9b42";

/** True once a Concurext contract notice about getUser is somewhere in the conversation. */
function sawGetUserNotice(body) {
  const text = JSON.stringify(body.messages ?? []);
  return text.includes("contract_change") && text.includes("getUser");
}

/**
 * Scripted versions of the two S1 sessions. A changes the getUser contract, then waits for
 * B to start before it edits userReport, and stays alive until B is done, so both sessions
 * are live at the same time. B behaves like an agent that reads its context: it writes
 * against whichever getUser signature it has been told about, fixes its file if the notice
 * only arrives afterwards, and then edits userReport, which A has just edited (a lease
 * overlap, delivered before the edit by PreToolUse).
 */
function mockScripts(worktrees, shared) {
  const fa = (file) => path.join(worktrees.a, file);
  const fb = (file) => path.join(worktrees.b, file);
  const edit = (file, oldString, newString) => () => ({
    tool: "Edit",
    input: { file_path: file, old_string: oldString, new_string: newString },
  });
  const read = (file) => () => ({ tool: "Read", input: { file_path: file } });
  const task = (subject, description, activeForm) => () => ({
    tool: "TaskCreate",
    input: { subject, description, activeForm },
  });
  const status = (taskId, value) => () => ({
    tool: "TaskUpdate",
    input: { taskId, status: value },
  });
  const after = (condition, step) => async (body) => {
    await waitUntil(condition, 120_000);
    return step(body);
  };

  const a = [
    task(
      "Switch user ids to UUID strings",
      "Change User.id and getUser(id) from number to string, then update every caller.",
      "Switching user ids to UUID strings",
    ),
    status("1", "in_progress"),
    read(fa("src/users.ts")),
    edit(fa("src/users.ts"), "  id: number;", "  id: string;"),
    edit(fa("src/users.ts"), "getUser(id: number)", "getUser(id: string)"),
    edit(fa("src/users.ts"), '{ id: 1, name: "Ada', `{ id: "${UUID_ADA}", name: "Ada`),
    edit(fa("src/users.ts"), '{ id: 2, name: "Alan', `{ id: "${UUID_ALAN}", name: "Alan`),
    after(() => shared.bStarted, read(fa("src/report.ts"))),
    edit(fa("src/report.ts"), "userReport(ids: number[])", "userReport(ids: string[])"),
    (body) => {
      shared.aEditedReport = true;
      return after(() => shared.bDone, read(fa("src/admin.ts")))(body);
    },
    edit(fa("src/admin.ts"), "canDelete(id: number)", "canDelete(id: string)"),
    edit(fa("src/admin.ts"), "id !== 1", `id !== "${UUID_ADA}"`),
    read(fa("src/main.ts")),
    edit(fa("src/main.ts"), "userReport([2])", `userReport(["${UUID_ALAN}"])`),
    edit(fa("src/main.ts"), "canDelete(2)", `canDelete("${UUID_ALAN}")`),
    status("1", "completed"),
  ];

  const display = (idType) => `import { getUser } from "./users";

export function getUserDisplayName(id: ${idType}): string {
  const user = getUser(id);
  return user ? \`\${user.name} (\${user.email})\` : "Unknown user";
}
`;
  const b = [
    () => {
      shared.bStarted = true;
      return task(
        "Add getUserDisplayName helper",
        "New src/display.ts with getUserDisplayName(id) built on getUser, used from src/report.ts.",
        "Adding getUserDisplayName",
      )();
    },
    status("1", "in_progress"),
    read(fb("src/users.ts")),
    read(fb("src/report.ts")),
    (body) => {
      shared.bIdType = sawGetUserNotice(body) ? "string" : "number";
      shared.bNoticeBeforeWrite = shared.bIdType === "string";
      return {
        tool: "Write",
        input: { file_path: fb("src/display.ts"), content: display(shared.bIdType) },
      };
    },
    after(
      () => shared.aEditedReport,
      edit(
        fb("src/report.ts"),
        'import { getUser, listUsers } from "./users";',
        'import { getUserDisplayName } from "./display";\nimport { getUser, listUsers } from "./users";',
      ),
    ),
    edit(
      fb("src/report.ts"),
      'user.id + ": " + user.name + " <" + user.email + ">"',
      'user.id + ": " + getUserDisplayName(user.id)',
    ),
    status("1", "completed"),
  ];
  return {
    a,
    b: (index, body) => {
      // A notice that arrives after the write: fix the file once, the way an agent would.
      if (index >= 5 && !shared.bFixed && shared.bIdType === "number" && sawGetUserNotice(body)) {
        shared.bFixed = true;
        shared.bIdType = "string";
        b.splice(
          index,
          0,
          read(fb("src/display.ts")),
          edit(
            fb("src/display.ts"),
            "getUserDisplayName(id: number)",
            "getUserDisplayName(id: string)",
          ),
        );
      }
      const step = b[index];
      if (!step) shared.bDone = true;
      return step ? step(body) : null;
    },
  };
}

// --- running sessions ---------------------------------------------------------

function launch(opts, name, cwd, prompt, env, outDir, maxTurns) {
  const args = [
    "-p",
    "--model",
    opts.model,
    "--max-turns",
    String(maxTurns),
    "--output-format",
    "json",
    "--permission-mode",
    "acceptEdits",
    "--permission-prompts",
    "none",
    "--setting-sources",
    "project,local",
    "--strict-mcp-config",
    "--max-budget-usd",
    String(opts.budgetUsd),
    "--tools",
    TOOLS,
    "--allowedTools",
    TOOLS,
    "--debug",
    "hooks",
    "--debug-file",
    path.join(outDir, `debug-${name}.log`),
  ];
  const started = Date.now();
  const child = spawn(opts.claude, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => {
    stdout += c;
  });
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  // The prompt goes in on stdin: no shell quoting, and no variadic flag can swallow it.
  child.stdin.end(prompt);
  const done = new Promise((resolve) => {
    child.on("error", (error) => resolve({ code: -1, error: String(error) }));
    child.on("exit", (code) => resolve({ code }));
  }).then((exit) => {
    writeFileSync(path.join(outDir, `result-${name}.json`), stdout);
    writeFileSync(path.join(outDir, `stderr-${name}.txt`), stderr);
    return { ...exit, ms: Date.now() - started };
  });
  return { child, done, started };
}

function capturedPayloads(home) {
  const dir = path.join(home, "payloads");
  if (!existsSync(dir)) return [];
  const out = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".jsonl")) continue;
    for (const line of readFileSync(path.join(dir, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // A torn line from a concurrent append. Skip it.
      }
    }
  }
  return out;
}

const samePath = (a, b) =>
  typeof a === "string" &&
  typeof b === "string" &&
  path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

async function stopDaemon(env, home) {
  let pid = null;
  try {
    pid = JSON.parse(readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
  } catch {
    return;
  }
  spawnSync(process.execPath, [MAIN, "daemon", "stop"], { env, encoding: "utf8" });
  for (let i = 0; i < 50 && existsSync(path.join(home, "daemon.json")); i++) await sleep(100);
  // A daemon that shut down removed its daemon.json, and its pid may already belong to some
  // other process. Only a daemon that is still there (its own temp daemon.json says so) is
  // killed, and only ever the one this run started.
  if (existsSync(path.join(home, "daemon.json"))) {
    try {
      process.kill(pid, 0);
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
  await sleep(300);
}

async function run(opts) {
  if (!existsSync(MAIN)) throw new Error("dist/ is missing. Run `npm run build` first.");
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "concurext-real-")));
  const home = path.join(root, "home");
  const app = path.join(root, "app");
  const outDir = path.join(root, "out");
  mkdirSync(outDir, { recursive: true });
  const env = cleanEnv(home);

  const version = spawnSync(opts.claude, ["--version"], { env, encoding: "utf8" });
  if (version.status !== 0) throw new Error(`could not run ${opts.claude}: ${version.stderr}`);
  if (!opts.mock && !env.ANTHROPIC_API_KEY) {
    // Fail before spending anything: a signed-out CLI ends every session with an auth error.
    const auth = spawnSync(opts.claude, ["auth", "status"], { env, encoding: "utf8" });
    let loggedIn = null;
    try {
      loggedIn = JSON.parse(auth.stdout).loggedIn;
    } catch {
      loggedIn = null;
    }
    if (loggedIn === false) {
      rmSync(root, { recursive: true, force: true });
      throw new Error(
        "`claude auth status` says this CLI is not signed in. Run `claude` once and sign in, " +
          "or use --mock for a run against a scripted local model.",
      );
    }
  }

  writeTree(app, FIXTURE);
  git(app, "init", "-q", "-b", "main");
  git(app, "config", "user.email", "fixture@example.invalid");
  git(app, "config", "user.name", "Fixture");
  git(app, "config", "core.autocrlf", "false");
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "fixture");
  const names = opts.smoke ? ["a"] : ["a", "b"];
  const worktrees = {};
  for (const name of names) {
    worktrees[name] = path.join(root, `wt-${name}`);
    git(app, "worktree", "add", "-q", "-b", name, worktrees[name]);
    cli(env, worktrees[name], "init");
    if (!existsSync(path.join(worktrees[name], ".claude", "settings.local.json"))) {
      throw new Error(`init did not write hooks into ${worktrees[name]}`);
    }
  }
  cli(env, root, "capture", "on");
  cli(env, root, "daemon", "start");

  const meta = {
    root,
    home,
    app,
    worktrees,
    claudeVersion: version.stdout.trim(),
    model: opts.mock ? "scripted (mock)" : opts.model,
    mock: opts.mock,
    maxTurns: opts.maxTurns,
    smoke: opts.smoke,
    startedAt: new Date().toISOString(),
    sessions: {},
  };
  console.log(`Run directory: ${root}`);
  console.log(`claude ${meta.claudeVersion}, model ${opts.model}`);

  const deadline = Date.now() + opts.timeoutMin * 60_000;
  const runs = {};
  const envs = { a: env, b: env };
  const shared = {};
  const mocks = {};
  if (opts.mock) {
    const scripts = mockScripts(worktrees, shared);
    for (const name of names) {
      mocks[name] = await startMockModel({
        steps: scripts[name],
        logFile: path.join(outDir, `requests-${name}.jsonl`),
      });
      envs[name] = {
        ...env,
        ANTHROPIC_BASE_URL: mocks[name].url,
        // Not a credential: the local mock accepts anything.
        ANTHROPIC_API_KEY: "mock-key-not-a-real-credential",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        // Mock runs need no sign-in, so they keep transcripts and settings out of ~/.claude.
        CLAUDE_CONFIG_DIR: path.join(root, "claude-config", name),
      };
      mkdirSync(envs[name].CLAUDE_CONFIG_DIR, { recursive: true });
    }
  }
  try {
    if (opts.smoke) {
      runs.a = launch(opts, "a", worktrees.a, TASK_SMOKE, envs.a, outDir, 8);
      meta.sessions.a = { prompt: TASK_SMOKE, offsetMs: 0 };
    } else {
      runs.a = launch(opts, "a", worktrees.a, TASK_A, envs.a, outDir, opts.maxTurns);
      meta.sessions.a = { prompt: TASK_A, offsetMs: 0 };
      console.log("Session A started.");
      // Start B once A has landed its first edit (so the collision is real), but no sooner
      // than minDelay and no later than maxDelay seconds after A.
      let trigger = "max-delay";
      while (Date.now() - runs.a.started < opts.maxDelay * 1000) {
        const elapsed = Date.now() - runs.a.started;
        const aEdited = capturedPayloads(home).some(
          (p) =>
            p.hook_event_name === "PostToolUse" &&
            (p.tool_name === "Edit" || p.tool_name === "Write") &&
            samePath(p.cwd, worktrees.a),
        );
        if (aEdited && (opts.mock || elapsed >= opts.minDelay * 1000)) {
          trigger = "a-first-edit";
          break;
        }
        const exited = await withTimeout(
          runs.a.done.then(() => true),
          opts.mock ? 200 : 1000,
        );
        if (exited === true) {
          trigger = "a-exited";
          break;
        }
      }
      const offsetMs = Date.now() - runs.a.started;
      runs.b = launch(opts, "b", worktrees.b, TASK_B, envs.b, outDir, opts.maxTurns);
      meta.sessions.b = { prompt: TASK_B, offsetMs, trigger };
      console.log(`Session B started ${(offsetMs / 1000).toFixed(0)}s after A (${trigger}).`);
    }

    for (const [name, r] of Object.entries(runs)) {
      const remaining = Math.max(1000, deadline - Date.now());
      const exit = await withTimeout(r.done, remaining);
      if (exit === null) {
        // Our own child, started above. Nothing else is ever killed.
        r.child.kill();
        meta.sessions[name].exit = { code: null, timedOut: true };
        await r.done;
      } else {
        meta.sessions[name].exit = exit;
      }
      console.log(
        `Session ${name.toUpperCase()} finished (exit ${meta.sessions[name].exit.code}).`,
      );
    }
  } finally {
    // SessionEnd hooks are fire and forget. Give them a moment before stopping the daemon.
    await sleep(1500);
    await stopDaemon(env, home);
    for (const mock of Object.values(mocks)) await mock.close();
  }
  if (opts.mock) meta.script = shared;

  // Snapshot each worktree's result on its branch so the merge check can use it.
  for (const [name, wt] of Object.entries(worktrees)) {
    git(wt, "add", "-A");
    const status = tryGit(wt, "commit", "-q", "-m", `session ${name}`);
    meta.sessions[name].committed = status.ok;
  }
  writeFileSync(path.join(outDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  return root;
}

// --- analysis -----------------------------------------------------------------

function readJsonl(file) {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function openDb(file) {
  // node:sqlite is experimental in some Node versions. Imported lazily so --help stays quiet.
  return import("node:sqlite").then(
    ({ DatabaseSync }) => new DatabaseSync(file, { readOnly: true }),
  );
}

/**
 * Concurext context as Claude Code recorded it in the transcript. `hook_additional_context`
 * attachments are what the model is given (as a system reminder); `hook_success` attachments
 * carry the raw hook stdout and Claude Code's own measurement of the hook's duration. Hooks
 * that print nothing leave no attachment, so durations cover only hooks that injected.
 */
function transcriptHooks(entries, requestsRaw) {
  const injections = [];
  const outputs = [];
  for (const entry of entries) {
    const attachment = entry.attachment;
    if (!attachment) continue;
    if (attachment.type === "hook_success" && /concurext-hook/.test(attachment.command ?? "")) {
      outputs.push({
        hookName: attachment.hookName,
        durationMs: attachment.durationMs ?? null,
        printed: Boolean(attachment.stdout),
      });
    }
    if (attachment.type !== "hook_additional_context") continue;
    const text = (Array.isArray(attachment.content) ? attachment.content : [attachment.content])
      .filter((c) => typeof c === "string")
      .join("\n");
    if (!text.includes("[concurext]")) continue;
    const start = Math.max(0, text.indexOf("<concurext-"));
    const probe = JSON.stringify(text.slice(start, start + 160)).slice(1, -1);
    injections.push({
      ts: entry.timestamp ?? null,
      hookEvent: attachment.hookEvent ?? null,
      hookName: attachment.hookName ?? null,
      board: text.includes("<concurext-board"),
      notices: [...new Set([...text.matchAll(/kind="([a-z_]+)"/g)].map((m) => m[1]))],
      chars: text.length,
      // Only knowable when a local mock model logged the requests Claude Code sent.
      inModelRequest: requestsRaw === null ? null : requestsRaw.includes(probe),
    });
  }
  return { injections, outputs };
}

function typecheck(dir) {
  const r = spawnSync(process.execPath, [TSC, "-p", dir, "--noEmit", "--pretty", "false"], {
    encoding: "utf8",
  });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  return {
    ok: r.status === 0,
    errors: output.split("\n").filter((l) => /error TS\d+/.test(l)),
  };
}

function mergeCheck(meta) {
  const app = meta.app;
  const dir = path.join(meta.root, "merge");
  if (existsSync(dir)) {
    tryGit(app, "worktree", "remove", "--force", dir);
    rmSync(dir, { recursive: true, force: true });
  }
  tryGit(app, "worktree", "prune");
  tryGit(app, "branch", "-D", "merged");
  git(app, "worktree", "add", "-q", "-b", "merged", dir, "main");
  const result = { branches: {}, merge: null, overlay: null };
  for (const name of Object.keys(meta.worktrees)) {
    result.branches[name] = typecheck(meta.worktrees[name]);
  }
  if (!meta.worktrees.b) return result;

  const mergeA = tryGit(dir, "merge", "--no-edit", "-q", "a");
  const mergeB = mergeA.ok ? tryGit(dir, "merge", "--no-edit", "-q", "b") : null;
  if (mergeA.ok && mergeB?.ok) {
    result.merge = { clean: true, typecheck: typecheck(dir) };
  } else {
    const conflicts = tryGit(dir, "diff", "--name-only", "--diff-filter=U").out.split("\n");
    tryGit(dir, "merge", "--abort");
    result.merge = { clean: false, conflicts: conflicts.filter(Boolean) };
  }
  // Whatever happened to the merge: do the files B added compile against A's contract?
  tryGit(dir, "reset", "-q", "--hard", "a");
  const added = tryGit(app, "diff", "--name-only", "--diff-filter=A", "main", "b")
    .out.split("\n")
    .filter((f) => f.endsWith(".ts"));
  for (const file of added) {
    const content = git(app, "show", `b:${file}`);
    writeTree(dir, { [file]: content });
  }
  const overlay = typecheck(dir);
  result.overlay = {
    files: added,
    ...overlay,
    errorsInAdded: overlay.errors.filter((e) => added.some((f) => e.includes(f.split("/").pop()))),
  };
  tryGit(dir, "reset", "-q", "--hard", "merged");
  tryGit(dir, "clean", "-fdq");
  return result;
}

async function analyze(root, opts) {
  const meta = JSON.parse(readFileSync(path.join(root, "out", "meta.json"), "utf8"));
  const payloads = capturedPayloads(meta.home);
  const report = { root, claudeVersion: meta.claudeVersion, model: meta.model, sessions: {} };

  const sessionOf = (p) =>
    Object.entries(meta.worktrees).find(([, wt]) => samePath(p.cwd, wt))?.[0] ?? null;

  for (const name of Object.keys(meta.worktrees)) {
    const own = payloads.filter((p) => sessionOf(p) === name);
    let result = null;
    try {
      result = JSON.parse(readFileSync(path.join(root, "out", `result-${name}.json`), "utf8"));
    } catch {
      result = null;
    }
    const sessionId = own[0]?.session_id ?? result?.session_id ?? null;
    const transcriptPath = own.find((p) => p.transcript_path)?.transcript_path ?? null;
    const requestsFile = path.join(root, "out", `requests-${name}.jsonl`);
    const requestsRaw = existsSync(requestsFile) ? readFileSync(requestsFile, "utf8") : null;
    let transcript = [];
    if (transcriptPath && existsSync(transcriptPath)) {
      copyFileSync(transcriptPath, path.join(root, "out", `transcript-${name}.jsonl`));
      transcript = readJsonl(transcriptPath);
    } else if (existsSync(path.join(root, "out", `transcript-${name}.jsonl`))) {
      transcript = readJsonl(path.join(root, "out", `transcript-${name}.jsonl`));
    }
    const hooks = {};
    for (const p of own) {
      const key = p.tool_name ? `${p.hook_event_name}:${p.tool_name}` : p.hook_event_name;
      hooks[key] = (hooks[key] ?? 0) + 1;
    }
    const toolUses = {};
    for (const entry of transcript) {
      for (const part of Array.isArray(entry.message?.content) ? entry.message.content : []) {
        if (part?.type === "tool_use") toolUses[part.name] = (toolUses[part.name] ?? 0) + 1;
      }
    }
    report.sessions[name] = {
      prompt: meta.sessions[name]?.prompt,
      offsetMs: meta.sessions[name]?.offsetMs,
      exit: meta.sessions[name]?.exit,
      sessionId,
      transcriptPath,
      result: result && {
        subtype: result.subtype,
        isError: result.is_error,
        numTurns: result.num_turns,
        durationMs: result.duration_ms,
        costUsd: result.total_cost_usd,
        usage: result.usage,
      },
      hookCalls: hooks,
      toolUses,
      ...transcriptHooks(transcript, requestsRaw),
    };
  }

  // What the daemon decided, straight from its own database.
  const dbFile = path.join(meta.home, "state.db");
  if (existsSync(dbFile)) {
    const db = await openDb(dbFile);
    const label = (id) => {
      const name = Object.entries(report.sessions).find(
        ([, s]) => s.sessionId && id.endsWith(s.sessionId),
      )?.[0];
      return name ? name.toUpperCase() : id;
    };
    report.daemon = {
      events: db
        .prepare("SELECT type, COUNT(*) AS n FROM events GROUP BY type ORDER BY type")
        .all()
        .map((r) => ({ type: r.type, n: Number(r.n) })),
      notices: db
        .prepare(
          "SELECT to_session, kind, subject, priority, status, created_at, delivered_at FROM notices ORDER BY created_at",
        )
        .all()
        .map((r) => ({ ...r, to: label(r.to_session) })),
      deliveries: db
        .prepare("SELECT session, ts, tokens, priority, kind, summary FROM deliveries ORDER BY ts")
        .all()
        .map((r) => ({ ...r, to: label(r.session) })),
      deltas: db.prepare("SELECT symbol, kind, before, after, session FROM deltas").all(),
      intents: db
        .prepare("SELECT id, intent, intent_source FROM sessions")
        .all()
        .map((r) => ({ session: label(r.id), intent: r.intent, source: r.intent_source })),
    };
    db.close();
  }

  report.mergeCheck = mergeCheck(meta);
  const latencies = Object.values(report.sessions)
    .flatMap((s) => s.outputs.map((o) => o.durationMs))
    .filter((ms) => typeof ms === "number")
    .sort((x, y) => x - y);
  report.hookLatency = {
    samples: latencies.length,
    p50: quantile(latencies, 0.5),
    p95: quantile(latencies, 0.95),
    max: latencies.at(-1) ?? null,
  };
  report.costUsd = Object.values(report.sessions).reduce(
    (sum, s) => sum + (s.result?.costUsd ?? 0),
    0,
  );

  // Did everything the daemon marked delivered actually land in the transcript?
  for (const [name, session] of Object.entries(report.sessions)) {
    const rows = (report.daemon?.deliveries ?? []).filter((d) => d.to === name.toUpperCase());
    session.deliveries = {
      recorded: rows.length,
      tokens: rows.reduce((sum, d) => sum + Number(d.tokens), 0),
      inTranscript: session.injections.reduce(
        (sum, i) => sum + i.notices.length + (i.board ? 1 : 0),
        0,
      ),
    };
  }
  report.mock = Boolean(meta.mock);
  report.script = meta.script ?? null;
  const resultsFile = path.join(root, "results.json");
  writeFileSync(resultsFile, `${JSON.stringify(report, null, 2)}\n`);
  printSummary(report, resultsFile);
  if (opts.saveFixtures) saveFixtures(meta, payloads, opts.saveFixtures);
  return report;
}

function printSummary(report, resultsFile) {
  console.log("");
  console.log(`Concurext real-session run (claude ${report.claudeVersion}, ${report.model})`);
  for (const [name, s] of Object.entries(report.sessions)) {
    const r = s.result;
    console.log(
      `\nSession ${name.toUpperCase()}  started +${((s.offsetMs ?? 0) / 1000).toFixed(0)}s`,
    );
    console.log(
      `  result     ${r ? `${r.subtype}, ${r.numTurns} turns, ${(r.durationMs / 1000).toFixed(0)}s, $${(r.costUsd ?? 0).toFixed(3)}` : "no result JSON"}`,
    );
    console.log(
      `  hook calls ${Object.entries(s.hookCalls)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")}`,
    );
    console.log(
      `  tools used ${Object.entries(s.toolUses)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")}`,
    );
    const dl = s.deliveries;
    console.log(
      `  delivered  daemon recorded ${dl.recorded} block(s), ${dl.tokens} tokens; ${dl.inTranscript} found in the transcript`,
    );
    if (s.injections.length === 0) console.log("  injected   nothing reached this session");
    for (const m of s.injections) {
      const what = [m.board ? "board" : null, ...m.notices].filter(Boolean).join(",");
      const seen =
        m.inModelRequest === null
          ? ""
          : m.inModelRequest
            ? " (in next model request)"
            : " (NOT sent)";
      console.log(`  injected   ${m.ts ?? ""} ${m.hookName ?? m.hookEvent} ${what}${seen}`);
    }
  }
  if (report.daemon) {
    console.log("\nDaemon");
    console.log(`  events     ${report.daemon.events.map((e) => `${e.type}=${e.n}`).join(" ")}`);
    for (const n of report.daemon.notices) {
      console.log(`  notice     to ${n.to} ${n.kind} P${n.priority} ${n.status} ${n.subject}`);
    }
    for (const i of report.daemon.intents) {
      console.log(`  intent     ${i.session} (${i.source ?? "none"}) ${i.intent ?? ""}`);
    }
  }
  const m = report.mergeCheck;
  console.log("\nTypecheck");
  for (const [name, t] of Object.entries(m.branches)) {
    console.log(`  branch ${name}   ${t.ok ? "ok" : `${t.errors.length} error(s)`}`);
  }
  if (m.merge) {
    console.log(
      `  merge a+b  ${m.merge.clean ? (m.merge.typecheck.ok ? "clean, typechecks" : `clean, ${m.merge.typecheck.errors.length} error(s)`) : `conflict in ${m.merge.conflicts.join(", ")}`}`,
    );
  }
  if (m.overlay) {
    console.log(
      `  a + new files from b (${m.overlay.files.join(", ") || "none"})  ${m.overlay.ok ? "typechecks" : `${m.overlay.errors.length} error(s), ${m.overlay.errorsInAdded.length} in b's new files`}`,
    );
  }
  console.log(
    `\nHook duration as Claude Code measured it (hooks that injected): ${report.hookLatency.samples ? `p50 ${report.hookLatency.p50} ms, p95 ${report.hookLatency.p95} ms, max ${report.hookLatency.max} ms over ${report.hookLatency.samples}` : "not available"}`,
  );
  if (report.script) {
    const sc = report.script;
    const fixed = sc.bFixed ? ", then fixed it to string after the notice arrived" : "";
    const when = sc.bNoticeBeforeWrite ? "already in context" : "not yet in context";
    const idType = sc.bNoticeBeforeWrite ? "string" : "number";
    console.log(`Scripted B wrote display.ts with id: ${idType} (notice ${when})${fixed}`);
  }
  console.log(`Total cost: $${report.costUsd.toFixed(3)}`);
  console.log(`Results: ${resultsFile}`);
}

// --- sanitized fixtures -----------------------------------------------------------

/** Replace machine-specific values with placeholders, keeping the payload's shape exact. */
function sanitizer(meta, payloads) {
  const replacements = [];
  const add = (from, to) => {
    if (!from) return;
    for (const variant of new Set([from, from.replace(/\\/g, "/"), from.replace(/\//g, "\\")])) {
      replacements.push([variant, to]);
    }
  };
  for (const [name, wt] of Object.entries(meta.worktrees)) {
    // Claude Code names a project's transcript folder after its path, every non-alnum a dash.
    replacements.push([wt.replace(/[^a-zA-Z0-9]/g, "-"), `<project-${name}>`]);
    add(wt, `<worktree-${name}>`);
  }
  add(meta.root, "<run>");
  add(homedir(), "<home>");
  const ids = new Map();
  const names = Object.keys(meta.worktrees);
  for (const p of payloads) {
    const name = names.find((n) => samePath(p.cwd, meta.worktrees[n]));
    if (p.session_id && name && !ids.has(p.session_id)) ids.set(p.session_id, `<session-${name}>`);
  }
  const user = path.basename(homedir());
  return (value) => {
    let text = JSON.stringify(value);
    // Longest first, so a worktree path wins over the run dir that contains it.
    for (const [from, to] of [...replacements].sort((x, y) => y[0].length - x[0].length)) {
      text = text.split(JSON.stringify(from).slice(1, -1)).join(to);
      text = text.split(from).join(to);
    }
    for (const [id, to] of ids) text = text.split(id).join(to);
    text = text.replace(/toolu_[A-Za-z0-9]+/g, "toolu_<id>");
    if (user.length > 2) text = text.split(user).join("<user>");
    return JSON.parse(text);
  };
}

function saveFixtures(meta, payloads, dir) {
  const clean = sanitizer(meta, payloads);
  mkdirSync(dir, { recursive: true });
  const seen = new Set();
  let saved = 0;
  for (const p of payloads) {
    const key = [p.hook_event_name, p.tool_name, p.tool_input?.status].filter(Boolean).join("-");
    if (seen.has(key)) continue;
    seen.add(key);
    const file = path.join(dir, `${key.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
    writeFileSync(file, `${JSON.stringify(clean(p), null, 2)}\n`);
    saved++;
  }
  console.log(`Saved ${saved} sanitized payload fixture(s) to ${dir}`);
}

// --- main -----------------------------------------------------------------------

try {
  const opts = parseArgs(process.argv.slice(2));
  const root = opts.analyze ?? (await run(opts));
  await analyze(root, opts);
} catch (error) {
  console.error(`real-session: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
