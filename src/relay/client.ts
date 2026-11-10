import { createHash } from "node:crypto";
import WebSocket from "ws";
import type { Engine } from "../daemon/engine.js";
import type { GitOps } from "../git.js";
import {
  type Cert,
  channelId,
  type Envelope,
  type Identity,
  open,
  originHash,
  readHello,
  seal,
  verifyEnvelope,
} from "./crypto.js";
import { type KeyDirectory, verifyCert } from "./github.js";
import { parseRoster, type Roster, TEAM_FILE } from "./roster.js";
import { parseSnapshot } from "./snapshot.js";

export interface RelayClientOptions {
  engine: Engine;
  git: GitOps;
  /** This machine's keys and, once `concurext login` has run, its GitHub certificate. */
  identity: () => Identity | null;
  directory: KeyDirectory;
  /** Access token for relays that require one. */
  relayToken?: string;
  /** How long to gather changes before publishing one snapshot. */
  debounceMs?: number;
  /** Snapshots are also re-published on this interval so peers know we are still here. */
  heartbeatMs?: number;
  /** How often the committed member list is re-read. */
  rosterTtlMs?: number;
}

export interface TeamStatus {
  repo: string;
  relay: string | null;
  connected: boolean;
  /** `joined`, or why this machine is not taking part. */
  state: "joined" | "signed-out" | "not-a-member";
  me: string | null;
  /** GitHub logins of verified teammates currently seen. */
  peers: string[];
}

interface Peer {
  github: string;
  box: string;
}

interface Binding {
  repo: string;
  workspace: string;
  channel: string;
  roster: Roster;
  rosterAt: number;
  peers: Map<string, Peer>;
}

interface Connection {
  url: string;
  socket: WebSocket | null;
  connected: boolean;
  retryMs: number;
  retryTimer: NodeJS.Timeout | null;
  channels: Set<string>;
}

const MAX_MESSAGE_BYTES = 512 * 1024;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** How long "this repo has no team for us" is trusted before asking git again. */
const UNBOUND_TTL_MS = 30_000;
/** A certificate is re-checked against GitHub this often, so removed keys stop working. */
const CERT_TTL_MS = 5 * 60_000;

/**
 * The daemon's side of the relay. For each repo whose committed member list includes the
 * signed-in GitHub user, it publishes this machine's state to the other members and mirrors
 * theirs into the local engine. If the relay is down the daemon keeps working locally and
 * catches up when the connection returns.
 */
export class RelayClient {
  private readonly bindings = new Map<string, Binding>();
  private readonly byChannel = new Map<string, Binding>();
  private readonly unbound = new Map<
    string,
    { at: number; state: TeamStatus["state"] | null; workspace: string }
  >();
  private readonly connections = new Map<string, Connection>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  /** Highest sequence number seen per channel and member (replay protection). */
  private readonly lastSeq = new Map<string, number>();
  private readonly certChecks = new Map<string, { at: number; valid: boolean }>();
  private ownSeq = 0;
  private readonly heartbeat: NodeJS.Timeout;
  private closed = false;
  private work: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: RelayClientOptions) {
    this.heartbeat = setInterval(() => {
      for (const binding of this.bindings.values()) {
        this.notify(binding.repo, binding.workspace);
        this.publish(binding.repo);
      }
    }, options.heartbeatMs ?? 45_000);
    this.heartbeat.unref();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.work.then(task);
    this.work = run.catch((error) => {
      console.error(new Date().toISOString(), "relay client task failed:", error);
    });
    return run;
  }

  /** Engine callback: local state of `repo` may have changed. */
  notify(repo: string, workspace: string): void {
    if (this.closed) return;
    void this.enqueue(() => this.bind(repo, workspace))
      .then((binding) => {
        if (binding) this.schedule(repo);
      })
      .catch(() => undefined);
  }

  private schedule(repo: string): void {
    if (this.closed || this.pending.has(repo)) return;
    const timer = setTimeout(() => {
      this.pending.delete(repo);
      this.publish(repo);
    }, this.options.debounceMs ?? 250);
    timer.unref();
    this.pending.set(repo, timer);
  }

  /** Finish in-flight work and publish anything waiting. For tests and shutdown. */
  async flush(): Promise<void> {
    await this.work;
    for (const [repo, timer] of this.pending) {
      clearTimeout(timer);
      this.pending.delete(repo);
      this.publish(repo);
    }
  }

  /** Re-read the member list for every repo now, instead of waiting for the next check. */
  async refresh(): Promise<void> {
    for (const binding of [...this.bindings.values()]) {
      binding.rosterAt = 0;
      await this.enqueue(() => this.bind(binding.repo, binding.workspace));
    }
    for (const [repo, entry] of [...this.unbound]) {
      entry.at = 0;
      const binding = await this.enqueue(() => this.bind(repo, entry.workspace));
      if (binding) this.schedule(repo);
    }
    await this.flush();
  }

  status(): TeamStatus[] {
    const me = this.options.identity()?.cert?.github ?? null;
    const joined = [...this.bindings.values()].map((binding) => ({
      repo: binding.repo,
      relay: binding.roster.relay,
      connected: this.connections.get(binding.roster.relay)?.connected ?? false,
      state: "joined" as const,
      me,
      peers: [...new Set([...binding.peers.values()].map((p) => p.github))].sort(),
    }));
    const waiting = [...this.unbound.entries()].flatMap(([repo, entry]) =>
      entry.state
        ? [{ repo, relay: null, connected: false, state: entry.state, me, peers: [] }]
        : [],
    );
    return [...joined, ...waiting];
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    await this.work.catch(() => undefined);
    for (const connection of this.connections.values()) {
      if (connection.retryTimer) clearTimeout(connection.retryTimer);
      connection.socket?.terminate();
    }
    this.connections.clear();
  }

  // --- which repo is shared with whom --------------------------------------

  private async bind(repo: string, workspace: string): Promise<Binding | null> {
    const now = Date.now();
    const existing = this.bindings.get(repo);
    const ttl = this.options.rosterTtlMs ?? 15_000;
    if (existing && now - existing.rosterAt < ttl) return existing;
    const skipped = this.unbound.get(repo);
    if (!existing && skipped && now - skipped.at < UNBOUND_TTL_MS) return null;

    const leave = async (state: TeamStatus["state"] | null) => {
      if (existing) await this.teardown(existing);
      this.unbound.set(repo, { at: Date.now(), state, workspace });
      return null;
    };

    const origin = await this.options.git.originUrl(workspace);
    const text = origin ? await this.options.git.defaultBranchFile(workspace, TEAM_FILE) : null;
    const roster = text ? parseRoster(text) : null;
    if (!origin || !roster) return leave(null);
    const me = this.options.identity()?.cert?.github.toLowerCase();
    if (!me) return leave("signed-out");
    if (!roster.members.includes(me)) return leave("not-a-member");

    this.unbound.delete(repo);
    const channel = channelId(roster.id, originHash(origin));
    if (existing && existing.channel === channel && existing.roster.relay === roster.relay) {
      existing.roster = roster;
      existing.rosterAt = now;
      let changed = false;
      for (const [member, peer] of existing.peers) {
        if (roster.members.includes(peer.github.toLowerCase())) continue;
        // Removed from the member list: forget their state and stop encrypting to them.
        existing.peers.delete(member);
        await this.options.engine.dropRemoteMember(repo, member);
        changed = true;
      }
      if (changed) this.schedule(repo);
      return existing;
    }

    if (existing) await this.teardown(existing);
    const binding: Binding = { repo, workspace, channel, roster, rosterAt: now, peers: new Map() };
    this.bindings.set(repo, binding);
    this.byChannel.set(channel, binding);
    this.subscribe(binding);
    return binding;
  }

  private async teardown(binding: Binding): Promise<void> {
    this.bindings.delete(binding.repo);
    if (this.byChannel.get(binding.channel) === binding) this.byChannel.delete(binding.channel);
    this.connections.get(binding.roster.relay)?.channels.delete(binding.channel);
    for (const member of binding.peers.keys()) {
      await this.options.engine.dropRemoteMember(binding.repo, member);
    }
    binding.peers.clear();
  }

  // --- connections --------------------------------------------------------

  private subscribe(binding: Binding): void {
    const url = binding.roster.relay;
    let connection = this.connections.get(url);
    if (!connection) {
      connection = {
        url,
        socket: null,
        connected: false,
        retryMs: RETRY_MIN_MS,
        retryTimer: null,
        channels: new Set(),
      };
      this.connections.set(url, connection);
      this.connect(connection);
    }
    connection.channels.add(binding.channel);
    if (connection.connected) this.send(connection, { t: "sub", channel: binding.channel });
  }

  private connect(connection: Connection): void {
    if (this.closed) return;
    const token = this.options.relayToken;
    let socket: WebSocket;
    try {
      socket = new WebSocket(connection.url, {
        maxPayload: MAX_MESSAGE_BYTES,
        handshakeTimeout: 10_000,
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    } catch {
      this.retry(connection);
      return;
    }
    connection.socket = socket;

    socket.on("open", () => {
      connection.connected = true;
      connection.retryMs = RETRY_MIN_MS;
      for (const channel of connection.channels) this.send(connection, { t: "sub", channel });
      // Catch teammates up on everything that happened while we were disconnected.
      for (const binding of this.bindings.values()) {
        if (binding.roster.relay === connection.url) this.publish(binding.repo);
      }
    });
    socket.on("message", (raw) => {
      try {
        const message = JSON.parse(raw.toString("utf8")) as { t?: unknown; envelope?: unknown };
        if (message.t === "envelope") this.receive(message.envelope);
      } catch {
        // Ignore anything malformed. The relay is not trusted.
      }
    });
    const lost = () => {
      if (connection.socket !== socket) return;
      connection.socket = null;
      connection.connected = false;
      this.retry(connection);
    };
    socket.on("close", lost);
    socket.on("error", lost);
  }

  private retry(connection: Connection): void {
    if (this.closed || connection.retryTimer) return;
    const delay = connection.retryMs * (0.75 + Math.random() * 0.5);
    connection.retryMs = Math.min(RETRY_MAX_MS, connection.retryMs * 2);
    connection.retryTimer = setTimeout(() => {
      connection.retryTimer = null;
      this.connect(connection);
    }, delay);
    connection.retryTimer.unref();
  }

  private send(connection: Connection, message: unknown): void {
    const socket = connection.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // The close handler will schedule a reconnect.
    }
  }

  // --- publish and receive ------------------------------------------------

  private publish(repo: string): void {
    const binding = this.bindings.get(repo);
    if (!binding || this.closed) return;
    const connection = this.connections.get(binding.roster.relay);
    // Not connected: nothing is queued. The reconnect publishes current state instead.
    if (!connection?.connected) return;
    try {
      const identity = this.options.identity();
      if (!identity?.cert) return;
      const snapshot = this.options.engine.exportSnapshot(repo, identity.cert.github);
      this.ownSeq = Math.max(Date.now(), this.ownSeq + 1);
      // Wrapped only for members verified right now. With nobody verified yet this still
      // goes out, unreadable, so that the others learn our certificate.
      const recipients = [...binding.peers].map(([member, peer]) => ({ member, box: peer.box }));
      const envelope = seal(
        identity,
        binding.roster.id,
        binding.channel,
        this.ownSeq,
        snapshot,
        recipients,
      );
      this.send(connection, { t: "publish", envelope });
    } catch (error) {
      console.error(new Date().toISOString(), "relay publish failed:", error);
    }
  }

  private async trusted(binding: Binding, cert: Cert): Promise<boolean> {
    if (!binding.roster.members.includes(cert.github.toLowerCase())) return false;
    const key = createHash("sha256").update(JSON.stringify(cert)).digest("hex");
    const cached = this.certChecks.get(key);
    if (cached && Date.now() - cached.at < CERT_TTL_MS) return cached.valid;
    const valid = await verifyCert(cert, this.options.directory);
    if (this.certChecks.size > 1000) this.certChecks.clear();
    this.certChecks.set(key, { at: Date.now(), valid });
    return valid;
  }

  private receive(value: unknown): void {
    // Signature and member id first. Everything after this is at least from who it claims.
    if (!verifyEnvelope(value)) return;
    const envelope: Envelope = value;
    const binding = this.byChannel.get(envelope.channel);
    const identity = this.options.identity();
    if (!binding || !identity || envelope.member === identity.member) return;

    const seqKey = `${envelope.channel}\n${envelope.member}`;
    if ((this.lastSeq.get(seqKey) ?? 0) >= envelope.seq) return;
    this.lastSeq.set(seqKey, envelope.seq);

    void this.enqueue(async () => {
      if (this.byChannel.get(envelope.channel) !== binding) return;
      const { repo } = binding;
      const cert = readHello(binding.roster.id, envelope);
      if (!cert || !(await this.trusted(binding, cert))) {
        // Not a member, or not who they claim to be. Nothing of theirs is kept.
        if (binding.peers.delete(envelope.member)) {
          await this.options.engine.dropRemoteMember(repo, envelope.member);
          this.schedule(repo);
        }
        return;
      }
      const known = binding.peers.get(envelope.member);
      if (!known || known.box !== cert.box) {
        binding.peers.set(envelope.member, { github: cert.github, box: cert.box });
        // They could not read what we sent before we knew them. Send it again.
        this.schedule(repo);
      }
      const snapshot = parseSnapshot(open(identity, envelope));
      if (!snapshot) {
        // Not wrapped for us: they do not know us yet, or we are no longer on their member
        // list. Either way what we mirrored from them earlier is now out of date.
        await this.options.engine.dropRemoteMember(repo, envelope.member);
        return;
      }
      // Show the verified GitHub login, never a name the sender picked.
      snapshot.memberName = cert.github;
      await this.options.engine.applyRemoteSnapshot(repo, envelope.member, snapshot);
    });
  }
}
