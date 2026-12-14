import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Engine } from "../daemon/engine.js";
import { Store } from "../daemon/store.js";
import { RealGit } from "../git.js";
import { createFixture, FakeAgent, type Fixture } from "../testing/fixture.js";
import { RelayClient } from "./client.js";
import {
  channelId,
  githubRepo,
  type Identity,
  newIdentity,
  newTeamId,
  normalizeOrigin,
  open,
  originHash,
  readHello,
  seal,
  verifyEnvelope,
} from "./crypto.js";
import { type KeyDirectory, SSH_NAMESPACE, signCert, verifyCert } from "./github.js";
import { parseRoster, TEAM_FILE, writeRoster } from "./roster.js";
import { type RunningRelay, startRelay } from "./server.js";
import { parseSnapshot } from "./snapshot.js";
import { normalizeSshKey, verifySshSignature } from "./sshsig.js";

const ORIGIN = "git@github.com:acme/shop.git";
const TEAM_ID = newTeamId();

const UUID_EDIT = [
  "export async function getUser(id: number): Promise<User | undefined> {",
  "export async function getUser(id: string): Promise<User | undefined> {",
] as const;

const ORDERS_FILE = `import { getUser } from "../routes/user";

export async function recentOrders(userId: number) {
  const user = await getUser(userId);
  return user ? [] : null;
}
`;

// --- SSH keys standing in for the ones people have on their GitHub accounts ---------------

let keyDir: string;
const sshKeys: Record<string, { file: string; publicKey: string }> = {};

function makeSshKey(name: string, type = "ed25519", bits?: string): void {
  const file = path.join(keyDir, name);
  const args = ["-q", "-t", type, ...(bits ? ["-b", bits] : []), "-N", "", "-C", name, "-f", file];
  execFileSync("ssh-keygen", args, { stdio: "ignore" });
  const publicKey = normalizeSshKey(readFileSync(`${file}.pub`, "utf8"));
  if (!publicKey) throw new Error(`could not read generated ${type} key`);
  sshKeys[name] = { file, publicKey };
}

/** Plays GitHub's `https://github.com/<user>.keys`. */
class FakeGitHub implements KeyDirectory {
  readonly accounts = new Map<string, string[]>();
  reachable = true;

  async keysFor(login: string): Promise<string[] | null> {
    if (!this.reachable) return null;
    return this.accounts.get(login.toLowerCase()) ?? [];
  }
}

function signedIn(github: string, sshKey: string): Identity {
  const identity = newIdentity();
  identity.cert = signCert(identity, github, sshKeys[sshKey]?.file as string);
  return identity;
}

beforeAll(() => {
  keyDir = mkdtempSync(path.join(tmpdir(), "concurext-keys-"));
  for (const name of ["alice", "bob", "eve", "mallory"]) makeSshKey(name);
  makeSshKey("rsa", "rsa", "2048");
  makeSshKey("ecdsa", "ecdsa", "256");
});

afterAll(() => {
  rmSync(keyDir, { recursive: true, force: true });
});

// --- one developer's computer -----------------------------------------------------------

class Machine {
  readonly fixture: Fixture;
  readonly store = new Store();
  readonly engine: Engine;
  readonly client: RelayClient;

  constructor(
    readonly identity: Identity,
    relay: string,
    members: string[],
    directory: KeyDirectory,
  ) {
    this.fixture = createFixture();
    this.git("remote", "add", "origin", ORIGIN);
    this.commitRoster(relay, members);
    const git = new RealGit(Date.now, 0);
    this.engine = new Engine(this.store, git, {
      onChange: (repo, workspace) => this.client.notify(repo, workspace),
    });
    this.client = new RelayClient({
      engine: this.engine,
      git,
      identity: () => this.identity,
      directory,
      debounceMs: 10,
    });
  }

  private git(...args: string[]): void {
    execFileSync("git", args, { cwd: this.fixture.main, stdio: "ignore" });
  }

  /** What `concurext team add/remove` followed by a commit to the default branch does. */
  commitRoster(relay: string, members: string[]): void {
    const file = path.join(this.fixture.main, TEAM_FILE);
    writeFileSync(file, writeRoster("", { id: TEAM_ID, relay, members }));
    this.git("add", TEAM_FILE);
    this.git("commit", "-q", "-m", "team");
  }

  agent(id: string, branch: string): FakeAgent {
    return new FakeAgent(this.engine, id, this.fixture.worktree(branch));
  }

  peers(): string[] {
    return this.engine
      .status()
      .repos.flatMap((r) => r.sessions)
      .filter((s) => s.remote)
      .map((s) => s.label);
  }

  async close(): Promise<void> {
    await this.client.close();
    await this.engine.idle();
    this.store.close();
    this.fixture.cleanup();
  }
}

async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

describe("ssh signatures", () => {
  const message = Buffer.from("concurext identity v1\ngithub:alice\n");
  const sign = (key: string, namespace = SSH_NAMESPACE) =>
    spawnSync("ssh-keygen", ["-Y", "sign", "-n", namespace, "-f", sshKeys[key]?.file as string], {
      input: message,
      stdio: ["pipe", "pipe", "ignore"],
    }).stdout.toString("utf8");

  it.each(["alice", "rsa", "ecdsa"])("verifies a signature made by ssh-keygen (%s key)", (key) => {
    const signature = sign(key);
    expect(verifySshSignature(signature, message, SSH_NAMESPACE)).toBe(sshKeys[key]?.publicKey);
    expect(verifySshSignature(signature, Buffer.from("tampered"), SSH_NAMESPACE)).toBeNull();
    expect(verifySshSignature(signature, message, "git")).toBeNull();
  });

  it("rejects garbage without throwing", () => {
    expect(verifySshSignature("", message, SSH_NAMESPACE)).toBeNull();
    expect(
      verifySshSignature(
        "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----",
        message,
        SSH_NAMESPACE,
      ),
    ).toBeNull();
    expect(normalizeSshKey("ssh-ed25519 not-base64-key")).toBeNull();
    expect(normalizeSshKey("sk-ssh-ed25519@openssh.com AAAA")).toBeNull();
  });
});

describe("github identity", () => {
  it("accepts a certificate only when GitHub lists the signing key for that user", async () => {
    const github = new FakeGitHub();
    github.accounts.set("alice", [sshKeys.alice?.publicKey as string]);
    const alice = signedIn("Alice", "alice");

    expect(await verifyCert(alice.cert, github)).toBe(true);
    // Mallory signs a certificate that claims to be alice, with her own SSH key.
    expect(await verifyCert(signedIn("alice", "mallory").cert, github)).toBe(false);
    // Changing any field after signing breaks the SSH signature.
    expect(await verifyCert({ ...alice.cert, github: "bob" }, github)).toBe(false);
    expect(await verifyCert({ ...alice.cert, box: newIdentity().boxPublicKey }, github)).toBe(
      false,
    );
    // The key was removed from the account.
    github.accounts.set("alice", []);
    expect(await verifyCert(alice.cert, github)).toBe(false);
    // GitHub cannot be reached and nothing is cached: do not trust.
    github.reachable = false;
    expect(await verifyCert(alice.cert, github)).toBe(false);
    expect(await verifyCert(null, github)).toBe(false);
  });
});

describe("crypto", () => {
  it("treats every spelling of an origin URL as the same repo", () => {
    const forms = [
      "git@github.com:Acme/Shop.git",
      "https://github.com/acme/shop",
      "https://github.com/acme/shop.git/",
      "ssh://git@github.com/acme/shop.git",
      "ssh://git@github.com:22/acme/shop",
      "https://user:secret@github.com/acme/shop.git",
    ];
    expect(new Set(forms.map(normalizeOrigin))).toEqual(new Set(["github.com/acme/shop"]));
    expect(githubRepo(forms[0] as string)).toEqual({ owner: "acme", repo: "shop" });
    expect(githubRepo("https://gitlab.com/acme/shop")).toBeNull();
  });

  it("lets exactly the listed recipients read a snapshot", () => {
    const alice = signedIn("alice", "alice");
    const bob = signedIn("bob", "bob");
    const eve = signedIn("eve", "eve");
    const channel = channelId(TEAM_ID, originHash(ORIGIN));
    const envelope = seal(alice, TEAM_ID, channel, 5, { hello: "world" }, [
      { member: bob.member, box: bob.boxPublicKey },
    ]);

    expect(verifyEnvelope(envelope)).toBe(true);
    expect(open(bob, envelope)).toEqual({ hello: "world" });
    expect(open(eve, envelope)).toBeUndefined();
    // Eve relabels Bob's wrapped key as her own: it still only opens with Bob's key.
    const relabeled = {
      ...envelope,
      recipients: { [eve.member]: envelope.recipients[bob.member] },
    };
    expect(open(eve, relabeled as typeof envelope)).toBeUndefined();

    // Every field is covered by the signature.
    expect(verifyEnvelope({ ...envelope, seq: 6 })).toBe(false);
    expect(verifyEnvelope({ ...envelope, recipients: {} })).toBe(false);
    expect(verifyEnvelope({ ...envelope, data: `${envelope.data.slice(0, -2)}AA` })).toBe(false);
    expect(verifyEnvelope({ ...envelope, member: bob.member })).toBe(false);
    expect(verifyEnvelope({ ...envelope, member: bob.member, pub: bob.publicKey })).toBe(false);
    expect(verifyEnvelope(null)).toBe(false);

    // The certificate rides along, readable only with the team id from the repo.
    expect(readHello(TEAM_ID, envelope)?.github).toBe("alice");
    expect(readHello(newTeamId(), envelope)).toBeNull();
    expect(() => seal(newIdentity(), TEAM_ID, channel, 1, {}, [])).toThrow("not signed in");
  });

  it("derives a channel id that reveals neither the team id nor the repo", () => {
    const id = channelId(TEAM_ID, originHash(ORIGIN));
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id).not.toContain(originHash(ORIGIN));
    expect(channelId(newTeamId(), originHash(ORIGIN))).not.toBe(id);
  });

  it("reads and rewrites the team table without disturbing the rest of the file", () => {
    const original = `# project settings\n[canary]\ncheck = "npm run typecheck"\n`;
    const first = writeRoster(original, {
      id: TEAM_ID,
      relay: "wss://relay.example.invalid",
      members: ["Alice", "bob"],
    });
    expect(parseRoster(first)).toEqual({
      id: TEAM_ID,
      relay: "wss://relay.example.invalid",
      members: ["alice", "bob"],
    });
    const second = writeRoster(first, {
      id: TEAM_ID,
      relay: "ws://10.0.0.5:8787",
      members: ["bob"],
    });
    expect(parseRoster(second)?.members).toEqual(["bob"]);
    expect(second).toContain("# project settings");
    expect(second).toContain('check = "npm run typecheck"');
    expect(second.match(/\[team\]/g)).toHaveLength(1);

    expect(parseRoster("")).toBeNull();
    expect(parseRoster("[team]\nrelay = 'http://nope'\nid = 'x'\nmembers = []")).toBeNull();
    expect(parseRoster("not toml [")).toBeNull();
    const odd = `[team]\nid = "${TEAM_ID}"\nrelay = "ws://h:1"\nmembers = ["ok", "not a login!", 7]`;
    expect(parseRoster(odd)?.members).toEqual(["ok"]);
  });

  it("drops malformed rows from a snapshot instead of trusting them", () => {
    const snapshot = parseSnapshot({
      v: 1,
      now: 1000,
      memberName: "x".repeat(500),
      sessions: [
        { vendor: "claude-code", vendorSession: "abc", workspace: "ab12", lastSeen: 900 },
        { vendor: "Bad Vendor!", vendorSession: "abc", workspace: "ab12", lastSeen: 900 },
        { vendor: "claude-code", vendorSession: "p", workspace: "../../etc", lastSeen: 900 },
        "garbage",
      ],
      leases: [
        { session: "claude-code:abc", symbol: "a.ts#function:a", acquiredAt: 1, expiresAt: 2 },
        { session: "claude-code:unknown", symbol: "a.ts#function:a", acquiredAt: 1, expiresAt: 2 },
      ],
      deltas: [
        {
          session: "claude-code:abc",
          workspace: "ab12",
          symbol: "a.ts#function:a",
          file: "a.ts",
          kind: "signature",
          hash: "h",
          before: "x".repeat(5000),
          after: null,
        },
        {
          session: "claude-code:abc",
          workspace: "ab12",
          symbol: "s",
          file: "f",
          kind: "evil",
          hash: "h",
        },
      ],
      touches: [
        { session: "claude-code:abc", kind: "edit-file", target: "a.ts" },
        { session: "claude-code:abc", kind: "read-file", target: "a.ts" },
      ],
    });
    expect(snapshot?.memberName).toHaveLength(40);
    expect(snapshot?.sessions.map((s) => s.ref)).toEqual(["claude-code:abc"]);
    expect(snapshot?.leases).toHaveLength(1);
    expect(snapshot?.deltas).toHaveLength(1);
    expect(snapshot?.deltas[0]?.before).toHaveLength(2000);
    expect(snapshot?.touches).toHaveLength(1);
    expect(parseSnapshot({ v: 2, now: 1 })).toBeNull();
    expect(parseSnapshot(undefined)).toBeNull();
  });
});

describe("two machines through a relay", () => {
  let relay: RunningRelay;
  let github: FakeGitHub;
  let alice: Machine;
  let bob: Machine;
  const extra: Machine[] = [];

  const machine = (login: string, sshKey: string, members: string[]) => {
    const created = new Machine(signedIn(login, sshKey), relay.url, members, github);
    extra.push(created);
    return created;
  };

  beforeEach(async () => {
    relay = await startRelay();
    github = new FakeGitHub();
    for (const user of ["alice", "bob", "eve"]) {
      github.accounts.set(user, [sshKeys[user]?.publicKey as string]);
    }
    alice = machine("alice", "alice", ["alice", "bob"]);
    bob = machine("Bob", "bob", ["alice", "bob"]);
  });

  afterEach(async () => {
    for (const m of extra.splice(0)) await m.close();
    await relay.close();
  });

  it("S1 across machines: a contract change reaches a teammate's agent", async () => {
    const a = alice.agent("aaaaaaaa-1", "feat/uuid-users");
    const b = bob.agent("bbbbbbbb-2", "feat/orders");

    await a.start();
    await a.prompt("Change user IDs from integers to UUID strings.");
    await b.start();
    await eventually(() => bob.peers().includes("claude-code:aaaaaaaa@alice"));

    // The label is the verified GitHub login, not a name the other machine picked.
    const board = await b.prompt("Add an endpoint that returns a user's recent orders.");
    expect(board).toContain("peer: claude-code:aaaaaaaa@alice (worktree feat/uuid-users)");
    expect(board).toContain('intent: "Change user IDs from integers to UUID strings"');

    await a.edit("src/routes/user.ts", ...UUID_EDIT);
    await eventually(() => bob.engine.status().repos[0]?.deltas.length === 1);

    const written = await b.write("src/api/orders.ts", ORDERS_FILE);
    expect(written.post).toContain('kind="contract_change" priority="P0"');
    expect(written.post).toContain('peer="claude-code:aaaaaaaa@alice (worktree feat/uuid-users)"');
    expect(written.post).toContain(
      "after:  async function getUser(id: string): Promise<User | undefined>",
    );
    expect(written.post).toContain("your_usage: src/api/orders.ts:4 references getUser");

    // And Alice never hears about her own change echoed back through the relay.
    const own = await a.prompt("Now update the tests for the new id type.");
    expect(own ?? "").not.toContain("contract_change");
    expect(alice.client.status()[0]).toMatchObject({
      state: "joined",
      me: "alice",
      peers: ["Bob"],
    });
  });

  it("S3 across machines: both sides learn they are editing the same function", async () => {
    const a = alice.agent("aaaaaaaa-1", "feat/cache");
    const b = bob.agent("bbbbbbbb-2", "feat/currency");
    await a.start();
    await a.prompt("Add caching to the pricing function.");
    await b.start();

    await a.edit(
      "src/pricing.ts",
      "return amount * quantity;",
      "return cached(amount * quantity);",
    );
    await eventually(
      () =>
        bob.engine.status().repos[0]?.sessions.some((s) => s.remote && s.leases.length > 0) ??
        false,
    );

    const second = await b.edit(
      "src/pricing.ts",
      "return amount * quantity;",
      "return convert(amount * quantity);",
    );
    expect(second.pre).toContain('kind="lease_overlap" priority="P1"');
    expect(second.pre).toContain('peer="claude-code:aaaaaaaa@alice (worktree feat/cache)"');
    expect(second.pre).toContain('peer_intent: "Add caching to the pricing function"');

    // Alice's daemon works it out from Bob's snapshot. Her agent hears at its next prompt.
    await eventually(
      () => (alice.engine.status().repos[0]?.sessions.find((s) => !s.remote)?.pending ?? 0) > 0,
    );
    const holder = await a.prompt("Also cache the formatted price string.");
    expect(holder).toContain('kind="lease_overlap" priority="P2"');
    expect(holder).toContain("claude-code:bbbbbbbb@Bob");
    // Later snapshots keep arriving, and must not repeat the notice.
    await b.prompt("Keep going with the currency conversion work.");
    await bob.client.flush();
    await settle();
    const later = await a.prompt("And add a test for the cache layer.");
    expect(later ?? "").not.toContain("lease_overlap");
  });

  it("withdraws a teammate's change when it is reverted, and drops them when they leave", async () => {
    const a = alice.agent("aaaaaaaa-1", "feat/uuid-users");
    const b = bob.agent("bbbbbbbb-2", "feat/docs");
    await a.start();
    await b.start();
    await b.read("src/routes/user.ts");

    await a.edit("src/routes/user.ts", ...UUID_EDIT);
    await eventually(() => bob.engine.status().repos[0]?.deltas.length === 1);
    await a.edit("src/routes/user.ts", UUID_EDIT[1], UUID_EDIT[0]);
    await eventually(() => bob.engine.status().repos[0]?.deltas.length === 0);
    const prompt = await b.prompt("Document how the user routes work in the readme.");
    expect(prompt ?? "").not.toContain("contract_change");

    await a.end();
    await eventually(() => bob.peers().length === 0);
  });

  it("catches a late joiner up, and recovers when the connection drops", async () => {
    const a = alice.agent("aaaaaaaa-1", "feat/uuid-users");
    await a.start();
    await a.edit("src/routes/user.ts", ...UUID_EDIT);
    await alice.client.flush();
    await eventually(() => relay.dump().length === 1);

    // Bob's daemon was not running for any of that. Alice did not know his keys yet, so
    // her stored snapshot is not readable by him: she re-sends once she sees him.
    const b = bob.agent("bbbbbbbb-2", "feat/orders");
    await b.start();
    await eventually(() => bob.engine.status().repos[0]?.deltas.length === 1);
    expect((await b.write("src/api/orders.ts", ORDERS_FILE)).post).toContain('priority="P0"');

    relay.dropConnections();
    await a.edit("src/pricing.ts", "amount: number, quantity", "amount: bigint, quantity");
    await eventually(() => bob.engine.status().repos[0]?.deltas.length === 3, 10_000);
  });

  it("removing a member cuts them off, and adding them back lets them in", async () => {
    const a = alice.agent("aaaaaaaa-1", "feat/a");
    const b = bob.agent("bbbbbbbb-2", "feat/b");
    await a.start();
    await b.start();
    await eventually(() => alice.peers().length === 1 && bob.peers().length === 1);

    // Alice removes Bob (concurext team remove bob, committed to the default branch).
    alice.commitRoster(relay.url, ["alice"]);
    await alice.client.refresh();
    await eventually(() => alice.peers().length === 0);
    expect(alice.client.status()[0]?.peers).toEqual([]);

    // Everything Alice publishes from now on is wrapped for nobody but future members.
    await a.prompt("Rework the secret billing reconciliation logic.");
    await alice.client.flush();
    await eventually(() => {
      const latest = relay.dump().find((e) => e.member === alice.identity.member);
      return latest !== undefined && Object.keys(latest.recipients).length === 0;
    });
    const latest = relay.dump().find((e) => e.member === alice.identity.member);
    expect(open(bob.identity, latest as NonNullable<typeof latest>)).toBeUndefined();
    // Bob still lists himself, and keeps publishing. Alice ignores all of it.
    await b.prompt("Add currency conversion to the pricing function.");
    await bob.client.flush();
    await settle();
    expect(alice.peers()).toEqual([]);

    // Added back.
    alice.commitRoster(relay.url, ["alice", "bob"]);
    await alice.client.refresh();
    await b.prompt("Still working on currency conversion here.");
    await eventually(() => alice.peers().length === 1 && bob.peers().length === 1);
  });

  it("ignores someone with repo access who is not on the member list", async () => {
    // Eve has a clone (so she knows the team id) and edits her own copy of the list.
    const eve = machine("eve", "eve", ["alice", "bob", "eve"]);
    const a = alice.agent("aaaaaaaa-1", "feat/a");
    const e = eve.agent("eeeeeeee-9", "feat/e");
    await a.start();
    await a.prompt("Rework the secret billing reconciliation logic.");
    await e.start();
    await alice.client.flush();
    await eve.client.flush();
    await settle(500);

    // Alice's member list does not include Eve: nothing of Eve's is mirrored, and nothing
    // of Alice's is wrapped for her.
    expect(alice.peers()).toEqual([]);
    expect(eve.peers()).toEqual([]);
    for (const envelope of relay.dump().filter((x) => x.member === alice.identity.member)) {
      expect(Object.keys(envelope.recipients)).not.toContain(eve.identity.member);
      expect(open(eve.identity, envelope)).toBeUndefined();
    }
  });

  it("rejects a machine that claims to be a member but cannot prove it", async () => {
    // Mallory says she is bob. Her certificate is signed with a key GitHub does not list
    // for bob.
    const mallory = machine("bob", "mallory", ["alice", "bob"]);
    const a = alice.agent("aaaaaaaa-1", "feat/a");
    const m = mallory.agent("mmmmmmmm-6", "feat/m");
    await a.start();
    await m.start();
    await m.prompt("Rename every exported function in the project.");
    await alice.client.flush();
    await mallory.client.flush();
    await settle(500);

    expect(alice.peers()).toEqual([]);
    for (const envelope of relay.dump().filter((x) => x.member === alice.identity.member)) {
      expect(open(mallory.identity, envelope)).toBeUndefined();
    }
  });

  it("stays out when not signed in or not listed", async () => {
    const carol = new Machine(newIdentity(), relay.url, ["alice", "bob"], github);
    const dave = new Machine(signedIn("eve", "eve"), relay.url, ["alice", "bob"], github);
    extra.push(carol, dave);
    await carol.agent("cccccccc-3", "feat/c").start();
    await dave.agent("dddddddd-4", "feat/d").start();
    await carol.client.flush();
    await dave.client.flush();

    expect(carol.client.status()[0]?.state).toBe("signed-out");
    expect(dave.client.status()[0]).toMatchObject({ state: "not-a-member", me: "eve" });
    expect(relay.dump()).toEqual([]);
  });

  it("never lets the relay operator read anything", async () => {
    const a = alice.agent("aaaaaaaa-1", "feat/secret-project");
    const b = bob.agent("bbbbbbbb-2", "feat/other");
    await a.start();
    await b.start();
    await a.prompt("Rewrite the confidential billing reconciliation logic.");
    await a.edit("src/routes/user.ts", ...UUID_EDIT);
    await eventually(() => bob.engine.status().repos[0]?.deltas.length === 1);

    // Ciphertext, keys and signatures are random base64, so a short needle such as "Bob" turns
    // up in them by chance (about 1 run in 70). Search the dump with those values masked, and
    // separately search what each of them decodes to, so plaintext that was merely base64
    // encoded is still caught.
    const blobs: string[] = [];
    const dump = JSON.stringify(relay.dump(), (_key, value) => {
      if (typeof value === "string" && /^[A-Za-z0-9+/_-]{40,}={0,2}$/.test(value)) {
        blobs.push(value);
        return "<blob>";
      }
      return value;
    });
    const decoded = blobs.map((b) => Buffer.from(b, "base64").toString("utf8")).join("\n");
    for (const secret of [
      "confidential",
      "billing",
      "getUser",
      "src/routes",
      "feat/secret-project",
      "acme",
      "shop",
      "alice",
      "Bob",
      "aaaaaaaa",
      "ssh-ed25519",
      originHash(ORIGIN),
      TEAM_ID,
    ]) {
      expect(dump).not.toContain(secret);
      expect(decoded).not.toContain(secret);
      // Needles of 8 or more characters cannot match random base64 by chance, so they are also
      // checked against the raw values (a channel id equal to the origin hash must still fail).
      if (secret.length >= 8) expect(blobs.join("\n")).not.toContain(secret);
    }
    // The operator sees routing metadata only: opaque ids, sequence numbers and sizes.
    expect(Object.keys(relay.dump()[0] ?? {}).sort()).toEqual(
      ["channel", "data", "eph", "hello", "member", "pub", "recipients", "seq", "sig"].sort(),
    );
  });
});

describe("relay server", () => {
  let relay: RunningRelay;
  const channel = channelId(TEAM_ID, originHash(ORIGIN));

  afterEach(async () => {
    await relay.close();
  });

  const connect = (headers: Record<string, string> = {}) =>
    new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(relay.url, { headers });
      socket.once("open", () => resolve(socket));
      socket.once("error", reject);
    });

  const nextMessage = (socket: WebSocket) =>
    new Promise<Record<string, unknown>>((resolve) => {
      socket.once("message", (raw) => resolve(JSON.parse(raw.toString("utf8"))));
    });

  it("refuses forged, unsubscribed and replayed publishes", async () => {
    relay = await startRelay();
    const socket = await connect();
    const alice = signedIn("alice", "alice");
    const mallory = signedIn("mallory", "mallory");
    const good = seal(alice, TEAM_ID, channel, 10, { n: 1 }, []);

    socket.send(JSON.stringify({ t: "publish", envelope: good }));
    expect((await nextMessage(socket)).message).toBe("not subscribed");

    socket.send(JSON.stringify({ t: "sub", channel }));
    socket.send(JSON.stringify({ t: "publish", envelope: good }));
    await eventually(() => relay.dump().length === 1);

    // Mallory tries to overwrite Alice's stored state with her own signature.
    const forged = { ...seal(mallory, TEAM_ID, channel, 99, { n: 2 }, []), member: alice.member };
    socket.send(JSON.stringify({ t: "publish", envelope: forged }));
    expect((await nextMessage(socket)).message).toBe("bad envelope");

    // An older envelope from Alice herself is ignored.
    const older = seal(alice, TEAM_ID, channel, 3, { n: 0 }, []);
    socket.send(JSON.stringify({ t: "publish", envelope: older }));
    socket.send(JSON.stringify({ t: "sub", channel: "nope" }));
    expect((await nextMessage(socket)).message).toBe("bad channel");
    expect(relay.dump()).toEqual([good]);
    socket.terminate();
  });

  it("requires the access token when one is configured", async () => {
    relay = await startRelay({ token: "letmein" });
    await expect(connect()).rejects.toThrow();
    await expect(connect({ authorization: "Bearer wrong" })).rejects.toThrow();
    const socket = await connect({ authorization: "Bearer letmein" });
    socket.terminate();
  });
});
