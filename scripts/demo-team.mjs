#!/usr/bin/env node
/**
 * Two-machine demo. Simulates two developers, each with their own clone of the same repo,
 * their own Concurext daemon and their own agent, connected through a relay. Everything is
 * a real process: one relay, two daemons, and the real hook shim for every agent step.
 * Only the agents are scripted. Nothing touches your own ~/.concurext or any real repo.
 *
 *   npm run demo:team
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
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
  "src/routes/user.ts": `export interface User {
  id: number;
  name: string;
}

const users: User[] = [];

export async function getUser(id: number): Promise<User | undefined> {
  return users.find((u) => u.id === id);
}
`,
  "src/pricing.ts": `export function calculatePrice(amount: number, quantity: number): number {
  return amount * quantity;
}
`,
};

const ORIGIN = "git@github.com:acme/shop.git";
const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "concurext-team-demo-")));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
let step = 0;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** One developer's computer: a clone, a Concurext home, a daemon and one agent. */
class Machine {
  constructor(owner, paintName, branch) {
    this.owner = owner;
    this.paint = paintName;
    this.env = { ...process.env, CONCUREXT_HOME: path.join(root, `${owner}-home`) };
    this.repo = path.join(root, `${owner}-laptop`, "shop");
    mkdirSync(this.repo, { recursive: true });
    for (const [file, content] of Object.entries(FILES)) {
      mkdirSync(path.dirname(path.join(this.repo, file)), { recursive: true });
      writeFileSync(path.join(this.repo, file), content);
    }
    git(this.repo, "init", "-q", "-b", "main");
    git(this.repo, "config", "user.email", "demo@example.invalid");
    git(this.repo, "config", "user.name", "Demo");
    git(this.repo, "remote", "add", "origin", ORIGIN);
    git(this.repo, "add", "-A");
    git(this.repo, "commit", "-q", "-m", "initial");
    this.branch = branch;
    this.sessionId = `${owner.padEnd(8, "0").slice(0, 8)}-demo`;
  }

  cli(...args) {
    return spawnSync(process.execPath, [MAIN, ...args], {
      env: this.env,
      cwd: this.repo,
      encoding: "utf8",
    });
  }

  status() {
    const result = this.cli("status", "--json");
    return result.status === 0 ? JSON.parse(result.stdout) : null;
  }

  /** Wait until this machine's daemon has heard something from the relay. */
  async until(description, predicate) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const status = this.status();
      if (status && predicate(status)) {
        console.log(`      ${dim(`(relay) ${description}`)}`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`timed out waiting: ${description}`);
  }

  hook(description, fields) {
    const input = JSON.stringify({ session_id: this.sessionId, cwd: this.repo, ...fields });
    const result = spawnSync(process.execPath, [MAIN, "hook"], {
      input,
      env: this.env,
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(`hook exited ${result.status}, it must always exit 0`);
    const context = result.stdout.trim()
      ? JSON.parse(result.stdout).hookSpecificOutput.additionalContext
      : null;
    const who = this.paint(`${this.owner}'s agent`.padEnd(13));
    const outcome = context ? yellow("context injected") : dim("nothing injected");
    console.log(`${dim(String(++step).padStart(2))}  ${who} ${description.padEnd(50)} ${outcome}`);
    if (context) {
      for (const line of context.split("\n")) console.log(`      ${dim("|")} ${line}`);
      console.log("");
    }
    return context;
  }

  start() {
    return this.hook("starts a session", { hook_event_name: "SessionStart", source: "startup" });
  }

  prompt(text) {
    return this.hook(`is asked: "${text}"`.slice(0, 50), {
      hook_event_name: "UserPromptSubmit",
      prompt: text,
    });
  }

  edit(file, oldString, newString, what) {
    const abs = path.join(this.repo, file);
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
    const abs = path.join(this.repo, file);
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

/** Stands in for https://github.com/<user>.keys, in its own process so it never blocks. */
const KEY_SERVER = `const http=require("http"),fs=require("fs"),path=require("path");
http.createServer((req,res)=>{fs.readFile(path.join(process.argv[1],path.basename(req.url)),
(err,data)=>{res.writeHead(err?404:200);res.end(err?"":data)})}).listen(+process.argv[2],"127.0.0.1")`;

const remotePeers = (status) => status.repos.flatMap((r) => r.sessions).filter((s) => s.remote);

let relay = null;
let keyServer = null;
const machines = [];
try {
  console.log(bold("Concurext team demo"));
  console.log(dim("Two developers, two machines, two clones of one repo, one relay between them."));
  console.log(dim("Real relay, real daemons, real hook shim. Only the agents are scripted.\n"));

  const port = await freePort();
  relay = spawn(process.execPath, [MAIN, "relay", "--port", String(port)], { stdio: "ignore" });
  const relayUrl = `ws://127.0.0.1:${port}`;

  // Each person has an SSH key on their GitHub account. Here: two fresh keys and a local
  // stand-in for GitHub's public key listing.
  const accounts = path.join(root, "github");
  mkdirSync(accounts);
  const keysPort = await freePort();
  keyServer = spawn(process.execPath, ["-e", KEY_SERVER, accounts, String(keysPort)], {
    stdio: "ignore",
  });
  const sshKey = (user) => {
    const file = path.join(root, `${user}_id_ed25519`);
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", user, "-f", file]);
    writeFileSync(path.join(accounts, `${user}.keys`), readFileSync(`${file}.pub`));
    return file;
  };

  const alice = new Machine("alice", cyan, "feat/uuid-users");
  const bob = new Machine("bob", magenta, "feat/orders");
  machines.push(alice, bob);
  for (const machine of machines) {
    machine.env.CONCUREXT_KEY_DIRECTORY_URL = `http://127.0.0.1:${keysPort}`;
  }
  const must = (result, what) => {
    if (result.status !== 0) throw new Error(`${what} failed: ${result.stderr || result.stdout}`);
    return result;
  };
  const say = (who, command) => console.log(`  ${who} ${dim("$")} ${command}`);

  heading("1. Setting up the team");
  say(dim("someone "), `concurext relay --port ${port}`);
  must(alice.cli("team", "init", "--relay", relayUrl, "--members", "alice,bob"), "team init");
  git(alice.repo, "add", "concurext.toml");
  git(alice.repo, "commit", "-q", "-m", "Set up the Concurext team");
  say(cyan("alice   "), `concurext team init --relay ${relayUrl}`);
  say(cyan("alice   "), "git commit and push concurext.toml   (members: alice, bob)");
  // Bob pulls. Here that is a file copy, since the two clones share no real remote.
  writeFileSync(
    path.join(bob.repo, "concurext.toml"),
    readFileSync(path.join(alice.repo, "concurext.toml")),
  );
  git(bob.repo, "add", "concurext.toml");
  git(bob.repo, "commit", "-q", "-m", "Set up the Concurext team");
  say(magenta("bob     "), "git pull");
  for (const machine of machines) {
    must(machine.cli("login", "--github", machine.owner, "--key", sshKey(machine.owner)), "login");
    say(machine.paint(machine.owner.padEnd(8)), "concurext login");
    git(machine.repo, "switch", "-q", "-c", machine.branch);
    must(machine.cli("daemon", "start"), "daemon start");
  }
  console.log("");
  console.log(dim("  No invite, no shared password. Each login is a signature made with an SSH"));
  console.log(dim("  key that GitHub lists for that user, and teammates check it against GitHub."));

  heading("2. Agents on different machines see each other");
  alice.start();
  alice.prompt("Change user IDs from integers to UUID strings.");
  bob.start();
  await bob.until("bob's daemon received alice's state", (s) => remotePeers(s).length === 1);
  const board = bob.prompt("Add an endpoint that returns a user's recent orders.");
  expect(
    board?.includes("@alice") && board.includes("Change user IDs from integers to UUID strings"),
    "Bob's agent sees what the agent on Alice's machine is doing",
  );

  heading("3. A contract change crosses machines (benchmark S1)");
  alice.edit("src/routes/user.ts", "getUser(id: number)", "getUser(id: string)", "getUser");
  await bob.until("bob's daemon received the new signature", (s) =>
    s.repos.some((r) => r.deltas.length > 0),
  );
  const orders = bob.write(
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
    "Bob's agent called the old signature and was told before its turn ended",
  );

  heading("4. Two machines reach for the same function (benchmark S3)");
  bob.edit(
    "src/pricing.ts",
    "return amount * quantity;",
    "return convert(amount * quantity);",
    "calculatePrice",
  );
  await alice.until("alice's daemon received bob's lease", (s) =>
    remotePeers(s).some((p) => p.leases.some((l) => l.symbol.includes("calculatePrice"))),
  );
  const collide = alice.edit(
    "src/pricing.ts",
    "return amount * quantity;",
    "return cached(amount * quantity);",
    "calculatePrice",
  );
  expect(
    collide.pre?.includes('kind="lease_overlap" priority="P1"') && collide.pre.includes("@bob"),
    "Alice's agent is warned before its edit that Bob's agent is in that function",
  );

  heading("What Bob sees: concurext status");
  console.log(bob.cli("status").stdout);

  heading("5. Removing a member");
  // The member list that counts is the one on the default branch, so the change is made
  // there (a second worktree here, since alice's agent has the feature branch checked out).
  const mainTree = path.join(root, "alice-main");
  git(alice.repo, "worktree", "add", "-q", mainTree, "main");
  must(
    spawnSync(process.execPath, [MAIN, "team", "remove", "bob"], {
      env: alice.env,
      cwd: mainTree,
      encoding: "utf8",
    }),
    "team remove",
  );
  git(mainTree, "commit", "-q", "-m", "Remove bob from the team", "--", "concurext.toml");
  say(cyan("alice   "), "concurext team remove bob   (then commit to the default branch)");
  console.log(
    dim("      waiting for alice's daemon to re-read the member list (every 15 seconds)..."),
  );
  await new Promise((resolve) => setTimeout(resolve, 16_000));
  alice.prompt("Rework the billing reconciliation logic.");
  await alice.until("alice's daemon dropped bob", (s) => remotePeers(s).length === 0);
  await bob.until("bob can no longer read alice's state", (s) => remotePeers(s).length === 0);
  expect(true, "Nothing Alice's machine publishes from now on can be read by Bob's");
  console.log(
    dim("What crossed the relay: signed, encrypted envelopes. It holds no key and cannot"),
  );
  console.log(dim("read intents, symbols, branch names, usernames or which repo this is.\n"));
} finally {
  for (const machine of machines) machine.cli("daemon", "stop");
  relay?.kill();
  keyServer?.kill();
  // Give Windows a moment to release the SQLite files before deleting them.
  await new Promise((resolve) => setTimeout(resolve, 500));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
