import type { DeltaKind } from "../types.js";

/**
 * What one machine tells its team about one repo: the current state of its local sessions.
 * State, not a stream, so a late joiner or a reconnecting daemon needs only the latest one.
 *
 * Metadata only (design section 12): session info, symbol ids, contract text, intent lines
 * and lease state. Never file contents, never diffs, never absolute paths.
 */
export interface RemoteSnapshot {
  v: 1;
  /** Sender's clock when the snapshot was taken, used to correct for clock skew. */
  now: number;
  memberName: string;
  sessions: {
    /** `<vendor>:<vendor session id>`. */
    ref: string;
    vendor: string;
    vendorSession: string;
    /** Opaque id of the worktree. A hash, not a path. */
    workspace: string;
    branch: string;
    intent: string | null;
    lastSeen: number;
  }[];
  leases: { session: string; symbol: string; acquiredAt: number; expiresAt: number }[];
  deltas: {
    workspace: string;
    session: string;
    symbol: string;
    file: string;
    kind: DeltaKind;
    before: string | null;
    after: string | null;
    hash: string;
  }[];
  touches: { session: string; kind: "edit-file" | "edit-symbol"; target: string }[];
}

const LIMITS = { sessions: 50, leases: 2000, deltas: 500, touches: 4000 };
const DELTA_KINDS = new Set(["signature", "type", "added", "removed"]);

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
}

function time(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function rows(value: unknown, max: number): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, max)
    .filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
}

/**
 * A snapshot comes from a teammate's machine, so it is untrusted input: validate shapes,
 * drop what does not fit, and cap every length. Rendering sanitizes the strings again.
 */
export function parseSnapshot(value: unknown): RemoteSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const now = time(raw.now);
  if (raw.v !== 1 || now === null) return null;

  const snapshot: RemoteSnapshot = {
    v: 1,
    now,
    memberName: text(raw.memberName, 40) ?? "member",
    sessions: [],
    leases: [],
    deltas: [],
    touches: [],
  };
  const known = new Set<string>();

  for (const row of rows(raw.sessions, LIMITS.sessions)) {
    const vendor = text(row.vendor, 40);
    const vendorSession = text(row.vendorSession, 200);
    const workspace = text(row.workspace, 64);
    const lastSeen = time(row.lastSeen);
    if (!vendor || !/^[a-z0-9-]+$/.test(vendor) || !vendorSession || !workspace || !lastSeen) {
      continue;
    }
    if (!/^[0-9a-f]+$/.test(workspace)) continue;
    const ref = `${vendor}:${vendorSession}`;
    known.add(ref);
    snapshot.sessions.push({
      ref,
      vendor,
      vendorSession,
      workspace,
      branch: text(row.branch, 200) ?? "HEAD",
      intent: text(row.intent, 160),
      lastSeen,
    });
  }
  const workspaces = new Set(snapshot.sessions.map((s) => s.workspace));

  for (const row of rows(raw.leases, LIMITS.leases)) {
    const session = text(row.session, 300);
    const symbol = text(row.symbol, 400);
    const acquiredAt = time(row.acquiredAt);
    const expiresAt = time(row.expiresAt);
    if (!session || !known.has(session) || !symbol || !acquiredAt || !expiresAt) continue;
    snapshot.leases.push({ session, symbol, acquiredAt, expiresAt });
  }

  for (const row of rows(raw.deltas, LIMITS.deltas)) {
    const session = text(row.session, 300);
    const workspace = text(row.workspace, 64);
    const symbol = text(row.symbol, 400);
    const file = text(row.file, 400);
    const hash = text(row.hash, 64);
    const kind = text(row.kind, 20);
    if (!session || !known.has(session) || !workspace || !workspaces.has(workspace)) continue;
    if (!symbol || !file || !hash || !kind || !DELTA_KINDS.has(kind)) continue;
    snapshot.deltas.push({
      session,
      workspace,
      symbol,
      file,
      hash,
      kind: kind as DeltaKind,
      before: text(row.before, 2000),
      after: text(row.after, 2000),
    });
  }

  for (const row of rows(raw.touches, LIMITS.touches)) {
    const session = text(row.session, 300);
    const target = text(row.target, 400);
    if (!session || !known.has(session) || !target) continue;
    if (row.kind !== "edit-file" && row.kind !== "edit-symbol") continue;
    snapshot.touches.push({ session, kind: row.kind, target });
  }
  return snapshot;
}
