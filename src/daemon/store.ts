import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { ContractDelta, Notice, NoticeKind, NoticePayload, Priority } from "../types.js";

export interface SessionRow {
  id: string;
  vendor: string;
  vendorSession: string;
  repo: string;
  workspace: string;
  branch: string;
  model: string | null;
  intent: string | null;
  intentSource: string | null;
  intentAt: number | null;
  startedAt: number;
  lastSeen: number;
  endedAt: number | null;
  boardHash: string | null;
  /**
   * Null for sessions on this machine. For a session mirrored from a teammate's machine
   * through the relay, the id of the member that published it.
   */
  member: string | null;
  memberName: string | null;
}

export interface LeaseRow {
  repo: string;
  symbol: string;
  session: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface DeltaRow extends ContractDelta {
  repo: string;
  workspace: string;
  hash: string;
  session: string;
  ts: number;
  /**
   * Recorded by a silent rebaseline (a checkout, pull or bulk rewrite). Shown in status but
   * sent to nobody until the delta changes again.
   */
  quiet?: boolean;
}

export interface DeliveryRow {
  session: string;
  ts: number;
  tokens: number;
  priority: number;
  kind: string;
  summary: string;
}

export type TouchKind = "edit-symbol" | "edit-file" | "read-file";

const SCHEMA_VERSION = 3;
const TABLES = ["sessions", "events", "touches", "leases", "deltas", "notices", "deliveries"];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, vendor TEXT NOT NULL, vendor_session TEXT NOT NULL, repo TEXT NOT NULL,
  workspace TEXT NOT NULL, branch TEXT NOT NULL, model TEXT, intent TEXT, intent_source TEXT,
  intent_at INTEGER, started_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, ended_at INTEGER,
  board_hash TEXT, member TEXT, member_name TEXT
);
CREATE INDEX IF NOT EXISTS sessions_repo ON sessions (repo, ended_at);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL, repo TEXT NOT NULL, session TEXT NOT NULL,
  type TEXT NOT NULL, json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
CREATE TABLE IF NOT EXISTS touches (
  session TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, last_ts INTEGER NOT NULL,
  PRIMARY KEY (session, kind, target)
);
CREATE INDEX IF NOT EXISTS touches_target ON touches (kind, target);
CREATE TABLE IF NOT EXISTS leases (
  repo TEXT NOT NULL, symbol TEXT NOT NULL, session TEXT NOT NULL, acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, PRIMARY KEY (repo, symbol, session)
);
CREATE INDEX IF NOT EXISTS leases_session ON leases (session);
CREATE TABLE IF NOT EXISTS deltas (
  repo TEXT NOT NULL, workspace TEXT NOT NULL, symbol TEXT NOT NULL, file TEXT NOT NULL,
  kind TEXT NOT NULL, before TEXT, after TEXT, hash TEXT NOT NULL, session TEXT NOT NULL,
  ts INTEGER NOT NULL, quiet INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (workspace, symbol)
);
CREATE INDEX IF NOT EXISTS deltas_repo ON deltas (repo);
CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY, to_session TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
  priority INTEGER NOT NULL, state_hash TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, delivered_at INTEGER,
  UNIQUE (to_session, kind, subject)
);
CREATE INDEX IF NOT EXISTS notices_pending ON notices (to_session, status);
CREATE TABLE IF NOT EXISTS deliveries (
  session TEXT NOT NULL, ts INTEGER NOT NULL, tokens INTEGER NOT NULL, priority INTEGER NOT NULL,
  kind TEXT NOT NULL, summary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS deliveries_session ON deliveries (session, ts);
`;

type Row = Record<string, unknown>;

function sessionFromRow(r: Row): SessionRow {
  return {
    id: r.id as string,
    vendor: r.vendor as string,
    vendorSession: r.vendor_session as string,
    repo: r.repo as string,
    workspace: r.workspace as string,
    branch: r.branch as string,
    model: (r.model as string | null) ?? null,
    intent: (r.intent as string | null) ?? null,
    intentSource: (r.intent_source as string | null) ?? null,
    intentAt: (r.intent_at as number | null) ?? null,
    startedAt: r.started_at as number,
    lastSeen: r.last_seen as number,
    endedAt: (r.ended_at as number | null) ?? null,
    boardHash: (r.board_hash as string | null) ?? null,
    member: (r.member as string | null) ?? null,
    memberName: (r.member_name as string | null) ?? null,
  };
}

function leaseFromRow(r: Row): LeaseRow {
  return {
    repo: r.repo as string,
    symbol: r.symbol as string,
    session: r.session as string,
    acquiredAt: r.acquired_at as number,
    expiresAt: r.expires_at as number,
  };
}

function deltaFromRow(r: Row): DeltaRow {
  return {
    repo: r.repo as string,
    workspace: r.workspace as string,
    symbol: r.symbol as string,
    file: r.file as string,
    kind: r.kind as DeltaRow["kind"],
    before: (r.before as string | null) ?? null,
    after: (r.after as string | null) ?? null,
    hash: r.hash as string,
    session: r.session as string,
    ts: r.ts as number,
    quiet: r.quiet === 1,
  };
}

function noticeFromRow(r: Row): Notice {
  return {
    id: r.id as string,
    toSession: r.to_session as string,
    kind: r.kind as NoticeKind,
    subject: r.subject as string,
    priority: r.priority as Priority,
    stateHash: r.state_hash as string,
    payload: JSON.parse(r.payload as string) as NoticePayload,
    status: r.status as Notice["status"],
    createdAt: r.created_at as number,
  };
}

/** SQLite-backed state. All calls are synchronous and fast (indexed point lookups). */
export class Store {
  private readonly db: DatabaseSync;

  constructor(file = ":memory:") {
    this.db = new DatabaseSync(file);
    if (file !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    // Everything in here is short-lived coordination state, so a schema change simply
    // starts over instead of migrating.
    const version = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (version.user_version !== SCHEMA_VERSION) {
      for (const table of TABLES) this.db.exec(`DROP TABLE IF EXISTS ${table};`);
    }
    this.db.exec(SCHEMA);
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }

  close(): void {
    this.db.close();
  }

  private readonly statements = new Map<string, StatementSync>();

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private run(sql: string, ...params: SQLInputValue[]): void {
    this.prepare(sql).run(...params);
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.prepare(sql).all(...params) as Row[];
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.prepare(sql).get(...params) as Row | undefined;
  }

  // --- sessions -----------------------------------------------------------

  getSession(id: string): SessionRow | null {
    const row = this.get("SELECT * FROM sessions WHERE id = ?", id);
    return row ? sessionFromRow(row) : null;
  }

  saveSession(s: SessionRow): void {
    this.run(
      `INSERT INTO sessions (id, vendor, vendor_session, repo, workspace, branch, model, intent,
         intent_source, intent_at, started_at, last_seen, ended_at, board_hash, member,
         member_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET repo = excluded.repo, workspace = excluded.workspace,
         branch = excluded.branch, model = excluded.model, intent = excluded.intent,
         intent_source = excluded.intent_source, intent_at = excluded.intent_at,
         started_at = excluded.started_at, last_seen = excluded.last_seen,
         ended_at = excluded.ended_at, board_hash = excluded.board_hash`,
      s.id,
      s.vendor,
      s.vendorSession,
      s.repo,
      s.workspace,
      s.branch,
      s.model,
      s.intent,
      s.intentSource,
      s.intentAt,
      s.startedAt,
      s.lastSeen,
      s.endedAt,
      s.boardHash,
      s.member,
      s.memberName,
    );
  }

  /** Sessions mirrored from one teammate's machine for one repo. */
  remoteSessions(repo: string, member: string): SessionRow[] {
    return this.all("SELECT * FROM sessions WHERE repo = ? AND member = ?", repo, member).map(
      sessionFromRow,
    );
  }

  /** Remove a mirrored session and everything recorded under it. */
  deleteSession(id: string): void {
    this.run("DELETE FROM leases WHERE session = ?", id);
    this.run("DELETE FROM touches WHERE session = ?", id);
    this.run("DELETE FROM deltas WHERE session = ?", id);
    this.run("DELETE FROM notices WHERE to_session = ?", id);
    this.run("DELETE FROM sessions WHERE id = ?", id);
  }

  insertLease(lease: LeaseRow): void {
    this.run(
      `INSERT INTO leases (repo, symbol, session, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (repo, symbol, session) DO UPDATE SET acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at`,
      lease.repo,
      lease.symbol,
      lease.session,
      lease.acquiredAt,
      lease.expiresAt,
    );
  }

  activeSessions(repo?: string): SessionRow[] {
    const rows = repo
      ? this.all(
          "SELECT * FROM sessions WHERE repo = ? AND ended_at IS NULL ORDER BY started_at",
          repo,
        )
      : this.all("SELECT * FROM sessions WHERE ended_at IS NULL ORDER BY repo, started_at");
    return rows.map(sessionFromRow);
  }

  idleSessions(lastSeenBefore: number): SessionRow[] {
    return this.all(
      "SELECT * FROM sessions WHERE ended_at IS NULL AND last_seen < ?",
      lastSeenBefore,
    ).map(sessionFromRow);
  }

  // --- events -------------------------------------------------------------

  appendEvent(id: string, ts: number, repo: string, session: string, type: string, json: string) {
    this.run(
      "INSERT INTO events (id, ts, repo, session, type, json) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      ts,
      repo,
      session,
      type,
      json,
    );
  }

  events(sinceTs = 0, limit = 1000): { type: string; json: string }[] {
    return this.all(
      "SELECT type, json FROM events WHERE ts >= ? ORDER BY id LIMIT ?",
      sinceTs,
      limit,
    ) as { type: string; json: string }[];
  }

  // --- touches ------------------------------------------------------------

  touch(session: string, kind: TouchKind, target: string, ts: number): void {
    this.run(
      `INSERT INTO touches (session, kind, target, last_ts) VALUES (?, ?, ?, ?)
       ON CONFLICT (session, kind, target) DO UPDATE SET last_ts = excluded.last_ts`,
      session,
      kind,
      target,
      ts,
    );
  }

  touches(session: string, kind: TouchKind, since: number): string[] {
    return this.all(
      "SELECT target FROM touches WHERE session = ? AND kind = ? AND last_ts >= ?",
      session,
      kind,
      since,
    ).map((r) => r.target as string);
  }

  /** Sessions that touched `target` since `since`. */
  touchers(kind: TouchKind, target: string, since: number): string[] {
    return this.all(
      "SELECT session FROM touches WHERE kind = ? AND target = ? AND last_ts >= ?",
      kind,
      target,
      since,
    ).map((r) => r.session as string);
  }

  // --- leases -------------------------------------------------------------

  /** Returns true when the lease is new (or had expired), false when it was renewed. */
  acquireLease(
    repo: string,
    symbol: string,
    session: string,
    now: number,
    expires: number,
  ): boolean {
    const existing = this.get(
      "SELECT expires_at FROM leases WHERE repo = ? AND symbol = ? AND session = ?",
      repo,
      symbol,
      session,
    );
    if (existing && (existing.expires_at as number) > now) {
      this.run(
        "UPDATE leases SET expires_at = ? WHERE repo = ? AND symbol = ? AND session = ?",
        expires,
        repo,
        symbol,
        session,
      );
      return false;
    }
    this.run(
      `INSERT INTO leases (repo, symbol, session, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (repo, symbol, session) DO UPDATE SET acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at`,
      repo,
      symbol,
      session,
      now,
      expires,
    );
    return true;
  }

  renewLeases(session: string, now: number, expires: number): void {
    this.run(
      "UPDATE leases SET expires_at = ? WHERE session = ? AND expires_at > ?",
      expires,
      session,
      now,
    );
  }

  liveLeasesOn(repo: string, symbol: string, now: number): LeaseRow[] {
    return this.all(
      "SELECT * FROM leases WHERE repo = ? AND symbol = ? AND expires_at > ?",
      repo,
      symbol,
      now,
    ).map(leaseFromRow);
  }

  liveLeasesOf(session: string, now: number): LeaseRow[] {
    return this.all(
      "SELECT * FROM leases WHERE session = ? AND expires_at > ? ORDER BY acquired_at DESC",
      session,
      now,
    ).map(leaseFromRow);
  }

  releaseLeases(session: string): LeaseRow[] {
    const rows = this.all("SELECT * FROM leases WHERE session = ?", session).map(leaseFromRow);
    this.run("DELETE FROM leases WHERE session = ?", session);
    return rows;
  }

  expireLeases(now: number): LeaseRow[] {
    const rows = this.all("SELECT * FROM leases WHERE expires_at <= ?", now).map(leaseFromRow);
    this.run("DELETE FROM leases WHERE expires_at <= ?", now);
    return rows;
  }

  // --- contract deltas ----------------------------------------------------

  deltasForFile(workspace: string, file: string): DeltaRow[] {
    return this.all("SELECT * FROM deltas WHERE workspace = ? AND file = ?", workspace, file).map(
      deltaFromRow,
    );
  }

  deltasForWorkspace(workspace: string): DeltaRow[] {
    return this.all("SELECT * FROM deltas WHERE workspace = ?", workspace).map(deltaFromRow);
  }

  deltasForRepo(repo: string): DeltaRow[] {
    return this.all("SELECT * FROM deltas WHERE repo = ? ORDER BY ts", repo).map(deltaFromRow);
  }

  saveDelta(d: DeltaRow): void {
    this.run(
      `INSERT INTO deltas (repo, workspace, symbol, file, kind, before, after, hash, session, ts,
         quiet)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace, symbol) DO UPDATE SET file = excluded.file, kind = excluded.kind,
         before = excluded.before, after = excluded.after, hash = excluded.hash,
         session = excluded.session, ts = excluded.ts, quiet = excluded.quiet`,
      d.repo,
      d.workspace,
      d.symbol,
      d.file,
      d.kind,
      d.before,
      d.after,
      d.hash,
      d.session,
      d.ts,
      d.quiet ? 1 : 0,
    );
  }

  deleteDelta(workspace: string, symbol: string): void {
    this.run("DELETE FROM deltas WHERE workspace = ? AND symbol = ?", workspace, symbol);
  }

  // --- notices ------------------------------------------------------------

  getNotice(toSession: string, kind: NoticeKind, subject: string): Notice | null {
    const row = this.get(
      "SELECT * FROM notices WHERE to_session = ? AND kind = ? AND subject = ?",
      toSession,
      kind,
      subject,
    );
    return row ? noticeFromRow(row) : null;
  }

  noticesAbout(kind: NoticeKind, subject: string): Notice[] {
    return this.all("SELECT * FROM notices WHERE kind = ? AND subject = ?", kind, subject).map(
      noticeFromRow,
    );
  }

  noticesWithSubjectPrefix(toSession: string, kind: NoticeKind, prefix: string): Notice[] {
    return this.all(
      "SELECT * FROM notices WHERE to_session = ? AND kind = ? AND status != 'withdrawn'",
      toSession,
      kind,
    )
      .map(noticeFromRow)
      .filter((n) => n.subject.startsWith(prefix));
  }

  saveNotice(n: Notice): void {
    this.run(
      `INSERT INTO notices (id, to_session, kind, subject, priority, state_hash, payload, status,
         created_at, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (to_session, kind, subject) DO UPDATE SET priority = excluded.priority,
         state_hash = excluded.state_hash, payload = excluded.payload, status = excluded.status,
         created_at = excluded.created_at, delivered_at = NULL`,
      n.id,
      n.toSession,
      n.kind,
      n.subject,
      n.priority,
      n.stateHash,
      JSON.stringify(n.payload),
      n.status,
      n.createdAt,
    );
  }

  setNoticeStatus(id: string, status: Notice["status"], deliveredAt: number | null = null): void {
    this.run(
      "UPDATE notices SET status = ?, delivered_at = ? WHERE id = ?",
      status,
      deliveredAt,
      id,
    );
  }

  pendingNotices(toSession: string): Notice[] {
    return this.all(
      `SELECT * FROM notices WHERE to_session = ? AND status = 'pending'
       ORDER BY priority, created_at`,
      toSession,
    ).map(noticeFromRow);
  }

  // --- deliveries ---------------------------------------------------------

  recordDelivery(d: DeliveryRow): void {
    this.run(
      "INSERT INTO deliveries (session, ts, tokens, priority, kind, summary) VALUES (?, ?, ?, ?, ?, ?)",
      d.session,
      d.ts,
      d.tokens,
      d.priority,
      d.kind,
      d.summary,
    );
  }

  tokensSince(session: string, since: number): number {
    const row = this.get(
      "SELECT COALESCE(SUM(tokens), 0) AS total FROM deliveries WHERE session = ? AND ts >= ?",
      session,
      since,
    );
    return Number(row?.total ?? 0);
  }

  recentDeliveries(limit: number): DeliveryRow[] {
    return this.all(
      "SELECT * FROM deliveries ORDER BY ts DESC LIMIT ?",
      limit,
    ) as unknown as DeliveryRow[];
  }

  // --- maintenance --------------------------------------------------------

  compact(olderThan: number): void {
    this.run("DELETE FROM events WHERE ts < ?", olderThan);
    this.run("DELETE FROM deliveries WHERE ts < ?", olderThan);
    this.run("DELETE FROM touches WHERE last_ts < ?", olderThan);
    this.run(
      `DELETE FROM notices WHERE to_session IN
         (SELECT id FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ?)`,
      olderThan,
    );
    this.run("DELETE FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ?", olderThan);
  }
}
