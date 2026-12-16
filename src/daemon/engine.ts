import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { GitOps, HeadState } from "../git.js";
import { contractDeltas } from "../index/diff.js";
import { findLineRanges, indexSource, referenceName, symbolsInRange } from "../index/extract.js";
import { renderBoard, renderInjection, renderNotice } from "../notices/render.js";
import { estimateTokens } from "../notices/sanitize.js";
import type { RemoteSnapshot } from "../relay/snapshot.js";
import { clampIntent, intentFromPrompt, intentSimilarity } from "../relevance/intent.js";
import { fileReferences } from "../relevance/references.js";
import type {
  BoardPeer,
  FileIndex,
  HookEvent,
  HookResult,
  Notice,
  NoticeKind,
  NoticePayload,
  Priority,
  RepoInfo,
  ToolCall,
} from "../types.js";
import { canonicalPath, relativeInside, sha1 } from "../util/paths.js";
import { ulid } from "../util/ulid.js";
import type { DeltaRow, SessionRow, Store } from "./store.js";

const MINUTE = 60_000;
export const MAX_TASKS_PER_SESSION = 500;
/** Vendor of the synthetic session that stands for a workspace with no hooked agent. */
export const FS_VENDOR = "fs";
/** Shown for a filesystem change that could not be attributed (design 6.5). */
export const UNATTRIBUTED = "unattributed";
/** Session id recorded on such a change. Never a stored session. */
export const UNATTRIBUTED_SESSION = `${FS_VENDOR}:${UNATTRIBUTED}`;

interface TaskInfo {
  subject: string | null;
  description: string | null;
  status: string | null;
}

export interface EngineConfig {
  editWindowMs: number;
  readWindowMs: number;
  leaseTtlMs: number;
  /** A session with no hook call for this long is treated as ended. */
  sessionIdleMs: number;
  boardTokens: number;
  noticeTokens: number;
  sessionTokensPerHour: number;
  /** Placeholder until tuned on benchmark S2. */
  duplicateIntentThreshold: number;
  /** A todo-sourced intent younger than this is not replaced by a prompt-sourced one. */
  todoIntentHoldMs: number;
  retentionMs: number;
  ignore: RegExp;
  /** Several hooked sessions share a workspace: a hook call this recent claims an FS change. */
  fsAttributionMs: number;
  /** More than this many files changing within `bulkWindowMs` is a bulk operation. */
  bulkFiles: number;
  bulkWindowMs: number;
  /** A watcher event this soon after a pre-edit hook waits for that edit's post-tool hook. */
  toolEditGraceMs: number;
  /** Files whose last seen state is kept per workspace, for change detection. */
  maxTrackedFiles: number;
  /** Larger files seen only through the watcher are skipped. */
  maxWatchedFileBytes: number;
}

export const DEFAULT_CONFIG: EngineConfig = {
  editWindowMs: 60 * MINUTE,
  readWindowMs: 20 * MINUTE,
  leaseTtlMs: 10 * MINUTE,
  sessionIdleMs: 30 * MINUTE,
  boardTokens: 300,
  noticeTokens: 200,
  sessionTokensPerHour: 2000,
  duplicateIntentThreshold: 0.5,
  todoIntentHoldMs: 30 * MINUTE,
  retentionMs: 7 * 24 * 60 * MINUTE,
  ignore: /(^|\/)(node_modules|dist|build|\.git|\.next|coverage|__pycache__|\.venv)\//,
  fsAttributionMs: 30_000,
  bulkFiles: 20,
  bulkWindowMs: 2000,
  toolEditGraceMs: 5000,
  maxTrackedFiles: 5000,
  maxWatchedFileBytes: 1024 * 1024,
};

/** What the daemon last saw of one file, to tell a real change from a re-save. */
interface KnownFile {
  rel: string;
  /** Hash of the content with all whitespace removed: formatting changes keep it equal. */
  norm: string;
  /** Same kind of hash per symbol, to find which symbols a change touched. */
  bodies: Map<string, string>;
  mtimeMs: number;
  size: number;
}

/** What the filesystem watcher knows about a batch besides its paths. */
export interface FsBatchOptions {
  /** The watcher dropped events because too many arrived at once. */
  overflow?: boolean;
  /** Something under the worktree's git directory changed, so HEAD may have moved. */
  headMayHaveMoved?: boolean;
}

type DeliveryPoint = "session_start" | "prompt" | "pre_tool" | "post_tool";

export interface HandleOptions {
  /** Returns true once the caller has given up waiting. Nothing is delivered after that. */
  expired?: () => boolean;
}

export interface StatusSnapshot {
  now: number;
  repos: {
    repo: string;
    sessions: {
      id: string;
      label: string;
      /** True for a session mirrored from a teammate's machine through the relay. */
      remote: boolean;
      workspace: string;
      branch: string;
      intent: string | null;
      lastSeen: number;
      leases: { symbol: string; expiresAt: number }[];
      tokensLastHour: number;
      pending: number;
    }[];
    deltas: {
      workspace: string;
      symbol: string;
      kind: string;
      before: string | null;
      after: string | null;
      /** Label of the session the change is attributed to, or "unattributed". */
      by: string;
      /** Recorded by a silent rebaseline: shown here, sent to nobody until it changes. */
      quiet: boolean;
    }[];
  }[];
  /** Added by the daemon: worktrees the filesystem watcher covers. */
  watching?: { workspace: string; explicit: boolean; state: "watching" | "unavailable" }[];
  deliveries: {
    session: string;
    ts: number;
    tokens: number;
    priority: number;
    kind: string;
    summary: string;
  }[];
  /** Added by the daemon: team state for each repo that has a committed member list. */
  teams?: import("../relay/client.js").TeamStatus[];
}

interface CachedIndex {
  mtimeMs: number;
  size: number;
  index: FileIndex;
}

/** Label for changes seen in a worktree through the filesystem: `fs:<worktree folder>`. */
export function fsLabel(workspace: string): string {
  // A folder name is local, but it reaches other agents. Keep only safe characters.
  const name = path
    .basename(workspace)
    .replace(/[^A-Za-z0-9._-]/g, "")
    .slice(0, 24);
  return `${FS_VENDOR}:${name || "worktree"}`;
}

export function fsSessionId(workspace: string): string {
  return `${FS_VENDOR}:${sha1(canonicalPath(workspace)).slice(0, 16)}`;
}

/** Repo-relative paths are compared case-insensitively where the filesystem is. */
function fileKey(rel: string): string {
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

/** Hash that ignores every whitespace change, including line endings. */
function compactHash(text: string): string {
  return sha1(text.replace(/\s+/g, ""));
}

/** Per-symbol hashes of the source lines each symbol spans, whitespace removed. */
function symbolBodies(index: FileIndex, source: string): Map<string, string> {
  const lines = source.split(/\r?\n/);
  const bodies = new Map<string, string>();
  for (const symbol of index.symbols) {
    if (symbol.id.endsWith("#file")) continue;
    bodies.set(
      symbol.id,
      compactHash(lines.slice(symbol.startLine - 1, symbol.endLine).join("\n")),
    );
  }
  return bodies;
}

/** Symbols added, removed or changed between two sets of body hashes. */
function changedSymbols(before: Map<string, string> | null, after: Map<string, string>): string[] {
  if (!before) return [...after.keys()];
  const out = new Set<string>();
  for (const [id, hash] of after) if (before.get(id) !== hash) out.add(id);
  for (const id of before.keys()) if (!after.has(id)) out.add(id);
  return [...out];
}

export function sessionLabel(
  session: Pick<SessionRow, "vendor" | "vendorSession"> & {
    memberName?: string | null;
    member?: string | null;
    workspace?: string;
  },
): string {
  if (session.vendor === FS_VENDOR && !session.member && session.workspace) {
    return fsLabel(session.workspace);
  }
  const label = `${session.vendor}:${session.vendorSession.slice(0, 8)}`;
  if (!session.memberName) return label;
  // A teammate chose this name. Keep only characters that are safe anywhere it is shown.
  const who = session.memberName.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 24) || "member";
  return `${label}@${who}`;
}

/**
 * Identity of the worktree a session works in. Local worktrees are compared by canonical
 * path. A mirrored session carries an opaque id from its own machine instead of a path.
 */
function workspaceKey(session: Pick<SessionRow, "workspace" | "member">): string {
  return session.member ? session.workspace : canonicalPath(session.workspace);
}

function remoteSessionId(ref: string, member: string): string {
  return `${ref}@${member}`;
}

function remoteWorkspace(member: string, workspace: string): string {
  return `remote:${member}:${workspace}`;
}

/**
 * The daemon's brain. Takes vendor-neutral hook events, maintains who is touching what, and
 * decides what (if anything) to inject into the calling session's context.
 */
export class Engine {
  readonly config: EngineConfig;
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly fileCache = new Map<string, CachedIndex>();
  private readonly baselineCache = new Map<string, FileIndex | null>();
  /** Symbols found at the pre-edit hook, joined with the post-edit ones for the touch record. */
  private readonly preEditSymbols = new Map<string, string[]>();
  private readonly background = new Set<Promise<unknown>>();
  /**
   * Tasks each session created with the task tools, by task id. TaskUpdate names a task only
   * by id, so this is how an in-progress update finds the subject to use as intent. Kept in
   * memory: after a daemon restart, intent falls back to prompts until the next TaskCreate.
   */
  private readonly tasks = new Map<string, Map<string, TaskInfo>>();
  private onChange: ((repo: string, workspace: string) => void) | undefined;
  private onWorkspaces: (() => void) | undefined;
  private readonly log: (message: string) => void;
  private readonly logged = new Set<string>();

  // Filesystem watcher state, per canonical workspace. All of it is bounded or pruned.
  /** Last state of each file the daemon processed, by file key. */
  private readonly known = new Map<string, Map<string, KnownFile>>();
  /** Edit tool calls between their pre- and post-tool hooks, by workspace and file key. */
  private readonly toolEdits = new Map<string, number>();
  private readonly heads = new Map<string, HeadState>();
  /** Recent files changed without a matching edit tool call, for the bulk rule. */
  private readonly bursts = new Map<string, { ts: number; file: string }[]>();
  /** After a rebaseline, batches until this time belong to the same bulk operation. */
  private readonly quietUntil = new Map<string, number>();
  private readonly baselineStates = new Map<string, KnownFile | null>();

  constructor(
    private readonly store: Store,
    private readonly git: GitOps,
    options: {
      now?: () => number;
      config?: Partial<EngineConfig>;
      /** Called after local state of a repo may have changed (used to publish to a relay). */
      onChange?: (repo: string, workspace: string) => void;
      /** Called when a session starts or ends, so the daemon can update what it watches. */
      onWorkspaces?: () => void;
      log?: (message: string) => void;
    } = {},
  ) {
    this.onChange = options.onChange;
    this.onWorkspaces = options.onWorkspaces;
    this.log = options.log ?? ((message) => console.error(new Date().toISOString(), message));
    this.now = options.now ?? Date.now;
    this.config = { ...DEFAULT_CONFIG, ...options.config };
  }

  /** Hook calls are processed one at a time so state transitions never interleave. */
  handle(event: HookEvent, options: HandleOptions = {}): Promise<HookResult> {
    return this.serial(() => this.process(event, options));
  }

  /** Run after everything already queued, before anything queued later. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private logOnce(key: string, message: string): void {
    if (this.logged.has(key)) return;
    if (this.logged.size > 1000) this.logged.clear();
    this.logged.add(key);
    try {
      this.log(message);
    } catch {
      // Logging must never affect hook handling.
    }
  }

  private workspacesChanged(): void {
    try {
      this.onWorkspaces?.();
    } catch {
      // Watching is best effort and must never affect hook handling.
    }
  }

  private inBackground(work: Promise<unknown>): void {
    const tracked = work.catch(() => undefined).finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  /** Resolves once queued hook calls and background git lookups have finished. */
  async idle(): Promise<void> {
    await this.queue;
    await Promise.all(this.background);
  }

  private async process(event: HookEvent, options: HandleOptions): Promise<HookResult> {
    const info = await this.git.repoInfo(event.cwd);
    if (!info) return { context: null };

    const now = this.now();
    const id = `${event.vendor}:${event.sessionId}`;
    let session = this.store.getSession(id);

    if (event.kind === "session_end") {
      if (session && session.endedAt === null) {
        this.endSession(session, "hook");
        this.changed(session);
      }
      return { context: null };
    }

    if (!session || session.endedAt !== null) {
      session = {
        id,
        vendor: event.vendor,
        vendorSession: event.sessionId,
        repo: info.repo,
        workspace: info.workspace,
        branch: info.branch,
        model: event.model ?? session?.model ?? null,
        intent: session?.intent ?? null,
        intentSource: session?.intentSource ?? null,
        intentAt: session?.intentAt ?? null,
        startedAt: now,
        lastSeen: now,
        endedAt: null,
        boardHash: null,
        member: null,
        memberName: null,
      };
      this.store.saveSession(session);
      // Warm the git lookups now so the first edit hook does not pay for them.
      this.inBackground(this.git.baselineCommit(session.workspace, session.branch));
      this.emit(session, "session.started", {
        vendor: knownVendor(event.vendor),
        ...(session.model ? { model: session.model } : {}),
      });
      // A hooked agent now speaks for this workspace instead of its filesystem stand-in.
      const standIn = this.store.getSession(fsSessionId(session.workspace));
      if (standIn && standIn.endedAt === null) {
        this.endSession(standIn, "superseded");
        this.changed(standIn);
      }
      this.workspacesChanged();
    } else {
      session.repo = info.repo;
      session.workspace = info.workspace;
      session.branch = info.branch;
      session.lastSeen = now;
      if (event.model) session.model = event.model;
      this.store.saveSession(session);
    }
    // Every hook call is a heartbeat that keeps the session's leases alive (ADR 0003).
    this.store.renewLeases(id, now, now + this.config.leaseTtlMs);

    try {
      return await this.dispatch(session, event, options);
    } finally {
      this.changed(session);
    }
  }

  private async dispatch(
    session: SessionRow,
    event: HookEvent,
    options: HandleOptions,
  ): Promise<HookResult> {
    switch (event.kind) {
      case "session_start":
        return this.deliver(session, "session_start", options);
      case "prompt": {
        const intent = event.prompt ? intentFromPrompt(event.prompt) : null;
        if (intent) this.declareIntent(session, intent, "prompt");
        return this.deliver(session, "prompt", options);
      }
      case "pre_tool":
        if (event.tool) await this.beforeTool(session, event.tool);
        for (const tool of event.tools ?? []) await this.beforeTool(session, tool);
        return this.deliver(session, "pre_tool", options);
      case "post_tool":
        if (event.tool) await this.afterTool(session, event.tool);
        for (const tool of event.tools ?? []) await this.afterTool(session, tool);
        return this.deliver(session, "post_tool", options);
      default:
        return { context: null };
    }
  }

  // --- events ---------------------------------------------------------------

  private emit(session: SessionRow, type: string, data: Record<string, unknown>): void {
    const ts = this.now();
    const id = ulid(ts);
    const envelope = {
      v: 1,
      id,
      ts: new Date(ts).toISOString(),
      repo: session.repo,
      session: session.id,
      workspace: session.workspace,
      branch: session.branch,
      type,
      data,
    };
    this.store.appendEvent(id, ts, session.repo, session.id, type, JSON.stringify(envelope));
  }

  // --- sessions and peers ---------------------------------------------------

  /** Active sessions in the same repo, excluding the session itself and its own workspace. */
  private peersOf(session: SessionRow): SessionRow[] {
    const own = workspaceKey(session);
    return this.store
      .activeSessions(session.repo)
      .filter((s) => s.id !== session.id && workspaceKey(s) !== own);
  }

  private endSession(
    session: SessionRow,
    reason: "hook" | "heartbeat_timeout" | "manual" | "superseded",
  ): void {
    for (const lease of this.store.releaseLeases(session.id)) {
      this.emit(session, "lease.released", { symbol: lease.symbol });
    }
    session.endedAt = this.now();
    this.tasks.delete(session.id);
    this.store.saveSession(session);
    this.emit(session, "session.ended", { reason });
    if (session.vendor !== FS_VENDOR) this.workspacesChanged();
  }

  /** Periodic maintenance: expire leases, time out silent sessions, compact old rows. */
  sweep(): void {
    const now = this.now();
    for (const lease of this.store.expireLeases(now)) {
      const holder = this.store.getSession(lease.session);
      // Mirrored sessions keep their own event log on their own machine.
      if (holder && !holder.member) {
        this.emit(holder, "lease.expired", {
          symbol: lease.symbol,
          expires_at: new Date(lease.expiresAt).toISOString(),
        });
      }
    }
    for (const session of this.store.idleSessions(now - this.config.sessionIdleMs)) {
      if (session.member) {
        // A teammate's machine went quiet (closed laptop, lost network). Forget its state.
        this.dropRemoteSession(session);
        continue;
      }
      this.endSession(session, "heartbeat_timeout");
      this.changed(session);
    }
    this.store.compact(now - this.config.retentionMs);
  }

  private changed(session: Pick<SessionRow, "repo" | "workspace">): void {
    try {
      this.onChange?.(session.repo, session.workspace);
    } catch {
      // Publishing to the relay is best effort and must never affect hook handling.
    }
  }

  // --- intent ---------------------------------------------------------------

  private declareIntent(session: SessionRow, text: string, source: "prompt" | "todo" | "mcp") {
    const now = this.now();
    const intent = clampIntent(text);
    if (!intent || intent === session.intent) return;
    const heldByTodo =
      source === "prompt" &&
      session.intentSource === "todo" &&
      session.intentAt !== null &&
      now - session.intentAt < this.config.todoIntentHoldMs;
    if (heldByTodo) return;

    session.intent = intent;
    session.intentSource = source;
    session.intentAt = now;
    this.store.saveSession(session);
    this.emit(session, "intent.declared", { text: intent, source });

    const ownFiles = new Set(
      this.store.touches(session.id, "edit-file", now - this.config.editWindowMs),
    );
    for (const peer of this.peersOf(session)) {
      if (!peer.intent) continue;
      const { score, shared } = intentSimilarity(intent, peer.intent);
      const overlap = this.store
        .touches(peer.id, "edit-file", now - this.config.editWindowMs)
        .some((file) => ownFiles.has(file));
      const boosted = Math.min(1, score + (overlap ? 0.15 : 0));
      if (shared < 2 || boosted < this.config.duplicateIntentThreshold) continue;

      const hash = sha1(`${intent}|${peer.intent}`);
      this.queueNotice(session.id, "duplicate_intent", peer.id, 3, hash, {
        ...peerFields(peer),
        ownIntent: intent,
        similarity: boosted,
      });
      // The hash is "recipient's intent | other's intent", the same form the cross-machine
      // reconciliation uses, so the two paths never notify twice for one pair.
      const mirrored = sha1(`${peer.intent}|${intent}`);
      this.queueNotice(peer.id, "duplicate_intent", session.id, 3, mirrored, {
        ...peerFields(session),
        ownIntent: peer.intent,
        similarity: boosted,
      });
    }
  }

  // --- indexing -------------------------------------------------------------

  private async indexFile(workspace: string, rel: string): Promise<FileIndex | null> {
    const abs = path.join(workspace, rel);
    try {
      const info = await stat(abs);
      if (!info.isFile()) return null;
      const cached = this.fileCache.get(abs);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return cached.index;
      }
      const index = await indexSource(rel, await readFile(abs, "utf8"));
      if (this.fileCache.size > 2000) this.fileCache.clear();
      this.fileCache.set(abs, { mtimeMs: info.mtimeMs, size: info.size, index });
      return index;
    } catch {
      return null;
    }
  }

  private async baselineIndex(
    place: Pick<SessionRow, "repo" | "workspace" | "branch">,
    rel: string,
  ): Promise<FileIndex | null> {
    return (await this.baselineEntry(place, rel))?.index ?? null;
  }

  /** A file at the workspace's baseline: its index and, for change detection, its hashes. */
  private async baselineEntry(
    place: Pick<SessionRow, "repo" | "workspace" | "branch">,
    rel: string,
  ): Promise<{ index: FileIndex | null; state: KnownFile | null } | null> {
    const commit = await this.git.baselineCommit(place.workspace, place.branch);
    if (!commit) return null;
    const key = `${place.repo}\n${commit}\n${rel}`;
    if (this.baselineCache.has(key)) {
      return {
        index: this.baselineCache.get(key) ?? null,
        state: this.baselineStates.get(key) ?? null,
      };
    }
    const source = await this.git.showFile(place.workspace, commit, rel);
    const index = source === null ? null : await indexSource(rel, source);
    if (this.baselineCache.size > 2000) {
      this.baselineCache.clear();
      this.baselineStates.clear();
    }
    this.baselineCache.set(key, index);
    this.baselineStates.set(
      key,
      source === null || !index
        ? null
        : {
            rel,
            norm: compactHash(source),
            bodies: symbolBodies(index, source),
            mtimeMs: 0,
            size: 0,
          },
    );
    return { index, state: this.baselineStates.get(key) ?? null };
  }

  private async relativePath(session: SessionRow, file: string): Promise<string | null> {
    const abs = path.isAbsolute(file) ? file : path.join(session.workspace, file);
    let rel = relativeInside(session.workspace, abs);
    if (!rel) {
      // The agent and git can spell the same directory differently (symlinks, 8.3 names).
      const dir = await realpath(path.dirname(abs)).catch(() => null);
      const root = await realpath(session.workspace).catch(() => null);
      if (dir && root) rel = relativeInside(root, path.join(dir, path.basename(abs)));
    }
    if (!rel || this.config.ignore.test(rel)) return null;
    return rel;
  }

  // --- tool hooks -----------------------------------------------------------

  private async beforeTool(session: SessionRow, tool: ToolCall): Promise<void> {
    if (tool.type !== "edit" && tool.type !== "write") return;
    const rel = await this.relativePath(session, tool.file);
    if (!rel) return;
    // The watcher will see this write too. It waits for the post-tool hook instead.
    this.noteToolEdit(session.workspace, rel);

    const index = await this.indexFile(session.workspace, rel);
    let symbols: string[] = [];
    if (index) {
      if (tool.type === "write") {
        symbols = index.symbols.map((s) => s.id);
      } else {
        const source = await readFile(path.join(session.workspace, rel), "utf8").catch(() => "");
        symbols = regionSymbols(
          index,
          source,
          tool.edits.map((e) => ({ text: e.oldText, all: e.all })),
        );
      }
    }
    this.preEditSymbols.set(`${session.id}\n${rel}`, symbols);
    this.claim(session, symbols);
  }

  /** Acquire leases and queue overlap notices for both sides (design section 10, steps 1-2). */
  private claim(session: SessionRow, symbols: string[]): void {
    const now = this.now();
    const peers = new Map(this.peersOf(session).map((p) => [p.id, p]));
    for (const symbol of symbols) {
      const fresh = this.store.acquireLease(
        session.repo,
        symbol,
        session.id,
        now,
        now + this.config.leaseTtlMs,
      );
      if (fresh) {
        this.emit(session, "lease.acquired", {
          symbol,
          expires_at: new Date(now + this.config.leaseTtlMs).toISOString(),
        });
      }
      for (const lease of this.store.liveLeasesOn(session.repo, symbol, now)) {
        const holder = peers.get(lease.session);
        if (!holder) continue;
        const minutes = Math.max(1, Math.round((lease.expiresAt - now) / MINUTE));
        this.queueNotice(
          session.id,
          "lease_overlap",
          `${holder.id}|${symbol}`,
          1,
          `${lease.acquiredAt}`,
          {
            ...peerFields(holder),
            symbol,
            status: `editing this symbol now (lease expires in about ${minutes} min)`,
          },
        );
        const own = this.store
          .liveLeasesOn(session.repo, symbol, now)
          .find((l) => l.session === session.id);
        this.queueNotice(
          holder.id,
          "lease_overlap",
          `${session.id}|${symbol}`,
          2,
          `${own?.acquiredAt ?? now}`,
          {
            ...peerFields(session),
            symbol,
            status: "started editing a symbol you hold a lease on",
          },
        );
      }
    }
  }

  /** Task tools: the subject of the task in progress is the session's intent. */
  private trackTask(
    session: SessionRow,
    tool: Extract<ToolCall, { type: "task_create" | "task_update" }>,
  ): void {
    let tasks = this.tasks.get(session.id);
    if (!tasks) {
      tasks = new Map();
      this.tasks.set(session.id, tasks);
    }
    // Bounded: a session that touches thousands of tasks keeps only the newest.
    const bound = (map: Map<string, TaskInfo>) => {
      while (map.size > MAX_TASKS_PER_SESSION) map.delete(map.keys().next().value as string);
    };
    if (tool.type === "task_create") {
      if (!tool.taskId) return;
      tasks.set(tool.taskId, {
        subject: tool.subject,
        description: tool.description,
        status: "pending",
      });
      bound(tasks);
      return;
    }
    const known = tasks.get(tool.taskId);
    // An update to a task this daemon never saw created says nothing usable without a subject.
    if (!known && !tool.subject) return;
    const task = known ?? { subject: null, description: null, status: null };
    if (tool.subject) task.subject = tool.subject;
    if (tool.description) task.description = tool.description;
    if (tool.status) task.status = tool.status;
    tasks.set(tool.taskId, task);
    bound(tasks);
    const text = task.subject ?? task.description;
    if (task.status === "in_progress" && text && (tool.status || tool.subject)) {
      this.declareIntent(session, text, "todo");
    }
  }

  private async afterTool(session: SessionRow, tool: ToolCall): Promise<void> {
    const now = this.now();
    if (tool.type === "todos") {
      if (tool.inProgress) this.declareIntent(session, tool.inProgress, "todo");
      return;
    }
    if (tool.type === "task_create" || tool.type === "task_update") {
      this.trackTask(session, tool);
      return;
    }
    if (tool.type === "other") return;

    const rel = await this.relativePath(session, tool.file);
    if (!rel) return;

    if (tool.type === "read") {
      this.store.touch(session.id, "read-file", rel, now);
      this.emit(session, "touch", { symbols: [], mode: "read", file: rel });
      await this.reconcileContracts(session.repo, [session]);
      return;
    }

    const index = await this.indexFile(session.workspace, rel);
    const key = `${session.id}\n${rel}`;
    const symbols = new Set(this.preEditSymbols.get(key) ?? []);
    this.preEditSymbols.delete(key);
    if (index) {
      if (tool.type === "write") {
        for (const s of index.symbols) symbols.add(s.id);
      } else {
        const source = await readFile(path.join(session.workspace, rel), "utf8").catch(() => "");
        const found = regionSymbols(
          index,
          source,
          tool.edits.map((e) => ({ text: e.newText, all: e.all })),
        );
        for (const s of found) symbols.add(s);
      }
    }

    this.store.touch(session.id, "edit-file", rel, now);
    for (const symbol of symbols) this.store.touch(session.id, "edit-symbol", symbol, now);
    this.claim(session, [...symbols]);
    this.emit(session, "touch", { symbols: [...symbols], mode: "edit", file: rel });
    // What the watcher will see next is this same content: it must not count it again.
    this.toolEdits.delete(`${canonicalPath(session.workspace)}\n${fileKey(rel)}`);
    await this.rememberFromDisk(session.workspace, rel, index);

    this.fileOverlap(session, rel);
    await this.refreshDeltas(session, rel, index);
    await this.reconcileContracts(session.repo);
  }

  // --- filesystem changes (design 6.5) ---------------------------------------

  private noteToolEdit(workspace: string, rel: string): void {
    const now = this.now();
    if (this.toolEdits.size > 1000) {
      // Post-tool hooks that never came (the tool failed or the agent was killed).
      for (const [key, ts] of this.toolEdits) {
        if (now - ts > this.config.toolEditGraceMs) this.toolEdits.delete(key);
      }
    }
    this.toolEdits.set(`${canonicalPath(workspace)}\n${fileKey(rel)}`, now);
  }

  private knownFile(workspace: string, rel: string): KnownFile | null {
    return this.known.get(canonicalPath(workspace))?.get(fileKey(rel)) ?? null;
  }

  private remember(workspace: string, state: KnownFile): void {
    const ws = canonicalPath(workspace);
    let files = this.known.get(ws);
    if (!files) {
      files = new Map();
      this.known.set(ws, files);
    }
    const key = fileKey(state.rel);
    files.delete(key);
    files.set(key, state);
    if (files.size > this.config.maxTrackedFiles) {
      // Oldest first. A forgotten file is compared with the baseline next time instead.
      files.delete(files.keys().next().value as string);
      this.logOnce(
        `cap:${ws}`,
        `watcher: more than ${this.config.maxTrackedFiles} changed files in ${workspace}, forgetting the oldest`,
      );
    }
  }

  private forget(workspace: string, rel: string): void {
    this.known.get(canonicalPath(workspace))?.delete(fileKey(rel));
  }

  /** Record a file's current state after an edit tool call, so its watcher event is a no-op. */
  private async rememberFromDisk(
    workspace: string,
    rel: string,
    index: FileIndex | null,
  ): Promise<void> {
    try {
      const abs = path.join(workspace, rel);
      const info = await stat(abs);
      const source = await readFile(abs, "utf8");
      this.remember(workspace, {
        rel,
        norm: compactHash(source),
        bodies: index ? symbolBodies(index, source) : new Map(),
        mtimeMs: info.mtimeMs,
        size: info.size,
      });
    } catch {
      this.forget(workspace, rel);
    }
  }

  /** Local workspaces with at least one live hooked session: the ones to watch. */
  watchTargets(): string[] {
    const out = new Map<string, string>();
    for (const s of this.store.activeSessions()) {
      if (s.member || s.vendor === FS_VENDOR) continue;
      out.set(canonicalPath(s.workspace), s.workspace);
    }
    return [...out.values()];
  }

  /** Remember where HEAD is when watching starts, so that a later move is recognized. */
  async noteHead(workspace: string): Promise<void> {
    const head = await this.git.head(workspace);
    if (head) this.heads.set(canonicalPath(workspace), head);
  }

  /** Drop what the watcher kept about a workspace that is no longer watched. */
  forgetWorkspace(workspace: string): void {
    const ws = canonicalPath(workspace);
    this.known.delete(ws);
    this.heads.delete(ws);
    this.bursts.delete(ws);
    this.quietUntil.delete(ws);
    for (const key of this.toolEdits.keys()) {
      if (key.startsWith(`${ws}\n`)) this.toolEdits.delete(key);
    }
  }

  /** Files under a directory that the daemon knows about, for when the directory is deleted. */
  knownFilesUnder(workspace: string, dir: string): string[] {
    const ws = canonicalPath(workspace);
    const prefix = `${fileKey(dir)}/`;
    const out = new Map<string, string>();
    for (const state of this.known.get(ws)?.values() ?? []) {
      if (fileKey(state.rel).startsWith(prefix)) out.set(fileKey(state.rel), state.rel);
    }
    for (const delta of this.store.deltasForWorkspace(ws)) {
      if (fileKey(delta.file).startsWith(prefix)) out.set(fileKey(delta.file), delta.file);
    }
    return [...out.values()];
  }

  /**
   * One debounced batch of changed files from the filesystem watcher. Returns the files to
   * hand back later because an edit tool call on them has not finished yet.
   */
  async fileChanges(
    workspace: string,
    files: string[],
    options: FsBatchOptions = {},
  ): Promise<{ deferred: string[] }> {
    const info = await this.git.repoInfo(workspace);
    if (!info) return { deferred: [] };
    const ws = canonicalPath(info.workspace);

    if ((await this.headMoved(info.workspace, options)) || options.overflow) {
      await this.serial(() => this.rebaseline(info));
      return { deferred: [] };
    }
    const now = this.now();
    if (files.length > 0 && now < (this.quietUntil.get(ws) ?? 0)) {
      // Trailing files of a checkout or bulk rewrite that just happened.
      await this.serial(() => this.rebaseline(info));
      return { deferred: [] };
    }

    const deferred: string[] = [];
    const changed: string[] = [];
    for (const rel of files) {
      const pending = this.toolEdits.get(`${ws}\n${fileKey(rel)}`);
      if (pending !== undefined && now - pending < this.config.toolEditGraceMs) {
        deferred.push(rel);
        continue;
      }
      const known = this.knownFile(info.workspace, rel);
      const current = await this.statInside(info.workspace, rel);
      if (current === "outside") continue;
      // Unchanged since the daemon last processed it (an edit tool call, most often).
      const same = current?.mtimeMs === known?.mtimeMs && current?.size === known?.size;
      if (known && current?.isFile() && same) continue;
      changed.push(rel);
    }

    // Design 6.5: more than `bulkFiles` files changing within `bulkWindowMs` without matching
    // edit tool calls is a bulk operation (formatter, codegen, a script).
    const window = (this.bursts.get(ws) ?? []).filter(
      (e) => now - e.ts <= this.config.bulkWindowMs,
    );
    for (const rel of changed) window.push({ ts: now, file: fileKey(rel) });
    this.bursts.set(ws, window);
    if (new Set(window.map((e) => e.file)).size > this.config.bulkFiles) {
      this.bursts.delete(ws);
      await this.serial(() => this.rebaseline(info));
      return { deferred };
    }

    for (const rel of changed) {
      // Git and parser work outside the queue, so a hook call never waits behind it.
      await this.baselineEntry(info, rel).catch(() => null);
      await this.indexFile(info.workspace, rel);
      // One file per turn: a hook call that arrives meanwhile goes before the next file.
      await this.serial(() => this.fsFileChanged(info, rel));
    }
    return { deferred };
  }

  /** True when HEAD moved in a way that moves the files under the worktree. */
  private async headMoved(workspace: string, options: FsBatchOptions): Promise<boolean> {
    const ws = canonicalPath(workspace);
    const last = this.heads.get(ws);
    if (last && !options.headMayHaveMoved) return false;
    const head = await this.git.head(workspace);
    if (!head) return false;
    this.heads.set(ws, head);
    if (!last || (last.commit === head.commit && last.ref === head.ref)) return false;
    if (last.ref !== head.ref) return true; // checkout or switch
    // One new commit on top of the old HEAD is a commit: nothing moved under the worktree.
    // Anything else on the same branch is a reset, rebase, merge or pull.
    const parents = await this.git.parents(workspace, head.commit);
    return !(parents?.length === 1 && parents[0] === last.commit);
  }

  /** Who a filesystem change in this workspace is attributed to (design 6.5). */
  private attribute(info: RepoInfo): SessionRow | null {
    const ws = canonicalPath(info.workspace);
    const hooked = this.store
      .activeSessions(info.repo)
      .filter((s) => !s.member && s.vendor !== FS_VENDOR && workspaceKey(s) === ws);
    if (hooked.length === 1) return hooked[0] as SessionRow;
    if (hooked.length === 0) return this.fsSession(info);
    const latest = hooked.reduce((a, b) => (b.lastSeen > a.lastSeen ? b : a));
    return this.now() - latest.lastSeen <= this.config.fsAttributionMs ? latest : null;
  }

  /** The synthetic `fs:<workspace>` session for a workspace with no hooked session. */
  private fsSession(info: RepoInfo): SessionRow {
    const id = fsSessionId(info.workspace);
    const now = this.now();
    const existing = this.store.getSession(id);
    if (existing && existing.endedAt === null) {
      existing.lastSeen = now;
      existing.branch = info.branch;
      this.store.saveSession(existing);
      return existing;
    }
    const session: SessionRow = {
      id,
      vendor: FS_VENDOR,
      vendorSession: id.slice(FS_VENDOR.length + 1),
      repo: info.repo,
      workspace: info.workspace,
      branch: info.branch,
      model: null,
      intent: null,
      intentSource: null,
      intentAt: null,
      startedAt: now,
      lastSeen: now,
      endedAt: null,
      boardHash: null,
      member: null,
      memberName: null,
    };
    this.store.saveSession(session);
    this.emit(session, "session.started", { vendor: FS_VENDOR });
    return session;
  }

  /** Stand-in for events and deltas that belong to no session. Never stored as a session. */
  private unattributed(info: RepoInfo): SessionRow {
    const now = this.now();
    return {
      id: UNATTRIBUTED_SESSION,
      vendor: FS_VENDOR,
      vendorSession: UNATTRIBUTED,
      repo: info.repo,
      workspace: info.workspace,
      branch: info.branch,
      model: null,
      intent: null,
      intentSource: null,
      intentAt: null,
      startedAt: now,
      lastSeen: now,
      endedAt: null,
      boardHash: null,
      member: null,
      memberName: null,
    };
  }

  /** Stat a worktree file without following a link out of the worktree. Null when gone. */
  private async statInside(
    workspace: string,
    rel: string,
  ): Promise<import("node:fs").Stats | null | "outside"> {
    try {
      const [real, root] = await Promise.all([
        realpath(path.join(workspace, rel)),
        realpath(workspace),
      ]);
      return relativeInside(root, real) ? await stat(real) : "outside";
    } catch {
      return null;
    }
  }

  /** The current content of a worktree file, null when it is gone, "skip" when out of bounds. */
  private async readWorktreeFile(
    workspace: string,
    rel: string,
  ): Promise<{ source: string; mtimeMs: number; size: number } | null | "skip"> {
    const abs = path.join(workspace, rel);
    try {
      // Never follow a link out of the worktree.
      const [real, root] = await Promise.all([realpath(abs), realpath(workspace)]);
      if (!relativeInside(root, real)) return "skip";
      const info = await stat(real);
      if (!info.isFile()) return "skip";
      if (info.size > this.config.maxWatchedFileBytes) {
        this.logOnce(`size:${abs}`, `watcher: skipping ${abs}, larger than the watcher limit`);
        return "skip";
      }
      return { source: await readFile(real, "utf8"), mtimeMs: info.mtimeMs, size: info.size };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "skip";
    }
  }

  /** One file changed on disk without (or after) an edit tool call. Runs in the queue. */
  private async fsFileChanged(info: RepoInfo, rel: string): Promise<void> {
    const current = await this.readWorktreeFile(info.workspace, rel);
    if (current === "skip") return;
    const before =
      this.knownFile(info.workspace, rel) ?? (await this.baselineEntry(info, rel))?.state ?? null;
    const norm = current ? compactHash(current.source) : null;
    if ((before?.norm ?? null) === norm) {
      // Nothing but whitespace changed (a formatter, line endings), or nothing at all.
      if (current && before) {
        this.remember(info.workspace, {
          ...before,
          rel,
          mtimeMs: current.mtimeMs,
          size: current.size,
        });
      }
      return;
    }

    const index = current ? await this.indexFile(info.workspace, rel) : null;
    const bodies =
      index && current ? symbolBodies(index, current.source) : new Map<string, string>();
    const symbols = changedSymbols(before?.bodies ?? null, bodies);
    if (current) {
      this.remember(info.workspace, {
        rel,
        norm: norm as string,
        bodies,
        mtimeMs: current.mtimeMs,
        size: current.size,
      });
    } else {
      this.forget(info.workspace, rel);
    }

    const session = this.attribute(info);
    const now = this.now();
    if (session) {
      // Design 8.1: attributed filesystem changes count as the session's own edits.
      this.store.touch(session.id, "edit-file", rel, now);
      for (const symbol of symbols) this.store.touch(session.id, "edit-symbol", symbol, now);
      this.claim(session, symbols);
      this.emit(session, "touch", { symbols, mode: "edit", file: rel, source: "fs" });
      this.fileOverlap(session, rel);
      await this.refreshDeltas(session, rel, index);
    } else {
      // Several agents share this workspace and none of them just acted: nobody's touch set.
      const nobody = this.unattributed(info);
      this.emit(nobody, "touch", { symbols, mode: "edit", file: rel, source: "fs" });
      await this.refreshDeltas(nobody, rel, index);
    }
    await this.reconcileContracts(info.repo);
    this.changed(info);
  }

  /**
   * Design 6.5, bulk operations: the worktree moved under everyone (checkout, rebase, pull,
   * reset) or was rewritten wholesale. Recompute the deltas already recorded for it against
   * the (possibly new) baseline, and send nothing about it.
   */
  private async rebaseline(info: RepoInfo): Promise<void> {
    const now = this.now();
    const ws = canonicalPath(info.workspace);
    this.git.invalidate(info.workspace);
    const fresh = (await this.git.repoInfo(info.workspace)) ?? info;
    this.known.delete(ws);
    this.bursts.delete(ws);
    this.quietUntil.set(ws, now + this.config.bulkWindowMs);
    for (const session of this.store.activeSessions(fresh.repo)) {
      if (session.member || workspaceKey(session) !== ws || session.branch === fresh.branch)
        continue;
      session.branch = fresh.branch;
      this.store.saveSession(session);
    }

    const actor = this.attribute(fresh) ?? this.unattributed(fresh);
    const recorded = this.store.deltasForWorkspace(ws);
    // Changes recorded moments ago were probably the first files of this same operation.
    const recent = now - this.config.bulkWindowMs;
    for (const file of new Set(recorded.map((d) => d.file))) {
      const index = await this.indexFile(fresh.workspace, file);
      if (index && (index.hasErrors || !index.lang)) continue;
      const baseline = await this.baselineIndex(fresh, file);
      if (baseline?.hasErrors) continue;
      const current = contractDeltas(file, baseline, index);
      const old = new Map(recorded.filter((d) => d.file === file).map((d) => [d.symbol, d]));

      for (const delta of current.values()) {
        const hash = sha1(`${delta.kind}\n${delta.before ?? ""}\n${delta.after ?? ""}`);
        const was = old.get(delta.symbol);
        if (was && was.hash === hash && (was.quiet || was.ts < recent)) continue;
        this.store.saveDelta({
          ...delta,
          repo: fresh.repo,
          workspace: ws,
          hash,
          session: was?.session ?? actor.id,
          ts: now,
          quiet: true,
        });
        this.silence(ws, delta.symbol);
        this.emit(actor, "contract.changed", {
          symbol: delta.symbol,
          kind: delta.kind,
          before: delta.before,
          after: delta.after,
          silent: true,
        });
      }
      for (const was of old.values()) {
        if (current.has(was.symbol)) continue;
        this.store.deleteDelta(ws, was.symbol);
        this.silence(ws, was.symbol);
        this.emit(actor, "contract.changed", {
          symbol: was.symbol,
          kind: "reverted",
          before: was.after,
          after: was.before,
          silent: true,
        });
      }
    }
    this.changed(fresh);
  }

  /** Take back undelivered notices about a delta, without sending anything in their place. */
  private silence(workspace: string, symbol: string): void {
    for (const notice of this.store.noticesAbout("contract_change", `${workspace}|${symbol}`)) {
      if (notice.status === "pending") this.store.setNoticeStatus(notice.id, "withdrawn");
    }
  }

  /** Rule 3, P2: a peer is editing a different symbol in a file this session is editing. */
  private fileOverlap(session: SessionRow, rel: string): void {
    const since = this.now() - this.config.editWindowMs;
    const peers = new Map(this.peersOf(session).map((p) => [p.id, p]));
    const inFile = (id: string) =>
      this.store.touches(id, "edit-symbol", since).filter((s) => s.startsWith(`${rel}#`));

    for (const peerId of this.store.touchers("edit-file", rel, since)) {
      const peer = peers.get(peerId);
      if (!peer) continue;
      const pairs: [SessionRow, SessionRow][] = [
        [session, peer],
        [peer, session],
      ];
      for (const [to, about] of pairs) {
        // A symbol-level overlap notice already says more than a file-level one would.
        const prefix = `${about.id}|${rel}#`;
        if (this.store.noticesWithSubjectPrefix(to.id, "lease_overlap", prefix).length > 0)
          continue;
        this.queueNotice(to.id, "edit_overlap", `${about.id}|${rel}`, 2, "v1", {
          ...peerFields(about),
          file: rel,
          symbols: inFile(about.id),
        });
      }
    }
  }

  // --- contract deltas ------------------------------------------------------

  private async refreshDeltas(
    session: SessionRow,
    rel: string,
    index: FileIndex | null,
  ): Promise<void> {
    // A file that does not parse cleanly would produce phantom "removed" contracts.
    if (index && (index.hasErrors || !index.lang)) return;
    const baseline = await this.baselineIndex(session, rel);
    if (baseline?.hasErrors) return;

    const now = this.now();
    const workspace = canonicalPath(session.workspace);
    const current = contractDeltas(rel, baseline, index);
    const recorded = new Map(this.store.deltasForFile(workspace, rel).map((d) => [d.symbol, d]));

    for (const delta of current.values()) {
      const hash = sha1(`${delta.kind}\n${delta.before ?? ""}\n${delta.after ?? ""}`);
      if (recorded.get(delta.symbol)?.hash === hash) continue;
      this.store.saveDelta({
        ...delta,
        repo: session.repo,
        workspace,
        hash,
        session: session.id,
        ts: now,
      });
      this.emit(session, "contract.changed", {
        symbol: delta.symbol,
        kind: delta.kind,
        before: delta.before,
        after: delta.after,
      });
    }

    for (const old of recorded.values()) {
      if (current.has(old.symbol)) continue;
      this.store.deleteDelta(workspace, old.symbol);
      this.emit(session, "contract.changed", {
        symbol: old.symbol,
        kind: "reverted",
        before: old.after,
        after: old.before,
      });
      this.withdrawDelta(workspace, old);
    }
  }

  /** A contract change no longer exists: take back or correct what peers were told. */
  private withdrawDelta(workspace: string, old: DeltaRow): void {
    for (const notice of this.store.noticesAbout("contract_change", `${workspace}|${old.symbol}`)) {
      if (notice.status === "pending") {
        this.store.setNoticeStatus(notice.id, "withdrawn");
      } else if (notice.status === "delivered" && notice.payload.deltaKind !== "reverted") {
        // The peer was already told about the change, so it also needs to hear it is gone.
        this.queueNotice(
          notice.toSession,
          "contract_change",
          notice.subject,
          0,
          `reverted:${old.hash}`,
          {
            ...notice.payload,
            deltaKind: "reverted",
            before: old.after,
            after: old.before,
          },
        );
      }
    }
  }

  /**
   * Design rule 8.2 for contract changes. Deltas are state, so this is a reconciliation: for
   * each session, make sure a notice exists for every peer delta that intersects its touch
   * set. It runs when a delta changes and when a touch set grows.
   */
  private async reconcileContracts(repo: string, only?: SessionRow[]): Promise<void> {
    const deltas = this.store.deltasForRepo(repo);
    if (deltas.length === 0) return;
    const now = this.now();
    const active = this.store.activeSessions(repo);
    // A delta belongs to a workspace. Whoever is active there now speaks for it.
    const owners = new Map(active.map((s) => [workspaceKey(s), s]));

    // Only sessions on this machine get notices from here. A mirrored session is told by
    // its own daemon, which can read its files.
    // A filesystem stand-in has no hooks to receive anything through.
    for (const session of (only ?? active).filter((s) => !s.member && s.vendor !== FS_VENDOR)) {
      const own = workspaceKey(session);
      const editSymbols = new Set(
        this.store.touches(session.id, "edit-symbol", now - this.config.editWindowMs),
      );
      const editFiles = this.store.touches(session.id, "edit-file", now - this.config.editWindowMs);
      const readFiles = this.store.touches(session.id, "read-file", now - this.config.readWindowMs);
      if (editFiles.length === 0 && readFiles.length === 0) continue;

      for (const delta of deltas) {
        // Quiet deltas came from a checkout or bulk rewrite: visible in status, sent to nobody.
        if (delta.workspace === own || delta.quiet) continue;
        const owner = owners.get(delta.workspace);
        if (!owner) continue;

        const subject = `${delta.workspace}|${delta.symbol}`;
        const existing = this.store.getNotice(session.id, "contract_change", subject);
        const settled =
          existing &&
          existing.stateHash === delta.hash &&
          (existing.status === "delivered" ||
            (existing.status === "pending" && existing.priority === 0));
        if (settled) continue;

        const hit = await this.contractRelevance(session, delta, editSymbols, editFiles, readFiles);
        if (!hit) continue;
        // An unattributed change is the worktree's, not any one agent's.
        const from =
          delta.session === UNATTRIBUTED_SESSION
            ? { peer: fsLabel(owner.workspace), peerBranch: owner.branch }
            : peerFields(owner);
        this.queueNotice(session.id, "contract_change", subject, hit.priority, delta.hash, {
          ...from,
          symbol: delta.symbol,
          deltaKind: delta.kind,
          before: delta.before,
          after: delta.after,
          usage: hit.usage,
        });
      }
    }
  }

  private async contractRelevance(
    session: SessionRow,
    delta: DeltaRow,
    editSymbols: Set<string>,
    editFiles: string[],
    readFiles: string[],
  ): Promise<{ priority: Priority; usage: string } | null> {
    const name = referenceName(delta.symbol) ?? delta.symbol;
    // Rule 1: this session edited the symbol itself, or a file that references it.
    if (editSymbols.has(delta.symbol)) {
      return { priority: 0, usage: "you edited this symbol in your worktree" };
    }
    let weaker: { priority: Priority; usage: string } | null = null;
    for (const file of editFiles) {
      const index = await this.indexFile(session.workspace, file);
      const ref = index ? fileReferences(index, delta.symbol) : null;
      if (ref?.how === "references") {
        const at = ref.line ? `${file}:${ref.line}` : file;
        return { priority: 0, usage: `${at} references ${name}` };
      }
      if (ref) weaker = { priority: 2, usage: `you edited ${file}, which defines ${name}` };
    }
    if (weaker) return weaker;
    // Rule 2: the symbol is defined or referenced in a file this session only read.
    for (const file of readFiles) {
      const index = await this.indexFile(session.workspace, file);
      const ref = index ? fileReferences(index, delta.symbol) : null;
      if (!ref) continue;
      const verb = ref.how === "defines" ? "defines" : "references";
      return { priority: 2, usage: `you read ${file}, which ${verb} ${name}` };
    }
    return null;
  }

  // --- other machines (relay) -----------------------------------------------

  /**
   * The state of this machine's sessions in one repo, as teammates need to see it.
   * Metadata only: no file contents, no diffs, no absolute paths.
   */
  exportSnapshot(repo: string, memberName: string): RemoteSnapshot {
    const now = this.now();
    const since = now - this.config.editWindowMs;
    const sessions = this.store.activeSessions(repo).filter((s) => !s.member);
    const byWorkspace = new Map(sessions.map((s) => [workspaceKey(s), s]));
    const opaque = (workspace: string) => sha1(workspace).slice(0, 16);

    return {
      v: 1,
      now,
      memberName,
      sessions: sessions.map((s) => ({
        ref: s.id,
        vendor: s.vendor,
        vendorSession: s.vendorSession,
        workspace: opaque(workspaceKey(s)),
        branch: s.branch,
        intent: s.intent,
        lastSeen: s.lastSeen,
      })),
      leases: sessions.flatMap((s) =>
        this.store.liveLeasesOf(s.id, now).map((l) => ({
          session: s.id,
          symbol: l.symbol,
          acquiredAt: l.acquiredAt,
          expiresAt: l.expiresAt,
        })),
      ),
      deltas: this.store.deltasForRepo(repo).flatMap((d) => {
        const owner = byWorkspace.get(d.workspace);
        // Quiet deltas are sent to nobody, on this machine or any other.
        if (!owner || d.quiet) return [];
        return [
          {
            workspace: opaque(d.workspace),
            session: owner.id,
            symbol: d.symbol,
            file: d.file,
            kind: d.kind,
            before: d.before,
            after: d.after,
            hash: d.hash,
          },
        ];
      }),
      touches: sessions.flatMap((s) => [
        ...this.store
          .touches(s.id, "edit-file", since)
          .map((target) => ({ session: s.id, kind: "edit-file" as const, target })),
        ...this.store
          .touches(s.id, "edit-symbol", since)
          .map((target) => ({ session: s.id, kind: "edit-symbol" as const, target })),
      ]),
    };
  }

  /**
   * Replace everything known about one teammate's machine in one repo with its latest
   * snapshot, then work out what that means for the sessions on this machine.
   */
  applyRemoteSnapshot(repo: string, member: string, snapshot: RemoteSnapshot): Promise<void> {
    const run = this.queue.then(() => this.mirror(repo, member, snapshot));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async mirror(repo: string, member: string, snapshot: RemoteSnapshot): Promise<void> {
    const now = this.now();
    // The sender's clock may differ from ours. Shift its timestamps onto our clock.
    const skew = now - snapshot.now;
    const prefix = remoteWorkspace(member, "");
    const before = this.store.deltasForRepo(repo).filter((d) => d.workspace.startsWith(prefix));
    for (const old of this.store.remoteSessions(repo, member)) this.store.deleteSession(old.id);

    const live = new Set<string>();
    for (const s of snapshot.sessions) {
      const lastSeen = Math.min(now, s.lastSeen + skew);
      if (now - lastSeen > this.config.sessionIdleMs) continue;
      live.add(s.ref);
      this.store.saveSession({
        id: remoteSessionId(s.ref, member),
        vendor: s.vendor,
        vendorSession: s.vendorSession,
        repo,
        workspace: remoteWorkspace(member, s.workspace),
        branch: s.branch,
        model: null,
        intent: s.intent ? clampIntent(s.intent) : null,
        intentSource: null,
        intentAt: null,
        startedAt: lastSeen,
        lastSeen,
        endedAt: null,
        boardHash: null,
        member,
        memberName: snapshot.memberName,
      });
    }
    for (const lease of snapshot.leases) {
      const expiresAt = lease.expiresAt + skew;
      if (!live.has(lease.session) || expiresAt <= now) continue;
      this.store.insertLease({
        repo,
        symbol: lease.symbol,
        session: remoteSessionId(lease.session, member),
        // Kept on the sender's clock: it only identifies this lease, so it must not move
        // from one snapshot to the next.
        acquiredAt: lease.acquiredAt,
        expiresAt,
      });
    }
    const after = new Set<string>();
    for (const delta of snapshot.deltas) {
      if (!live.has(delta.session)) continue;
      const workspace = remoteWorkspace(member, delta.workspace);
      after.add(`${workspace}|${delta.symbol}`);
      this.store.saveDelta({
        repo,
        workspace,
        symbol: delta.symbol,
        file: delta.file,
        kind: delta.kind,
        before: delta.before,
        after: delta.after,
        hash: delta.hash,
        session: remoteSessionId(delta.session, member),
        ts: now,
      });
    }
    for (const touch of snapshot.touches) {
      if (!live.has(touch.session)) continue;
      this.store.touch(remoteSessionId(touch.session, member), touch.kind, touch.target, now);
    }

    for (const old of before) {
      if (!after.has(`${old.workspace}|${old.symbol}`)) this.withdrawDelta(old.workspace, old);
    }
    await this.reconcileContracts(repo);
    this.reconcileRemotePeers(repo);
  }

  /** Forget everything mirrored from one teammate's machine (they left or were removed). */
  dropRemoteMember(repo: string, member: string): Promise<void> {
    const run = this.queue.then(() => {
      for (const session of this.store.remoteSessions(repo, member)) {
        this.dropRemoteSession(session);
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private dropRemoteSession(session: SessionRow): void {
    const deltas = this.store.deltasForRepo(session.repo).filter((d) => d.session === session.id);
    this.store.deleteSession(session.id);
    for (const old of deltas) this.withdrawDelta(old.workspace, old);
  }

  /**
   * Overlap with sessions on other machines. On one machine these notices are queued for
   * both sides when a hook fires. A mirrored peer has no hooks here, so the same rules are
   * applied from state whenever its snapshot changes.
   */
  private reconcileRemotePeers(repo: string): void {
    const now = this.now();
    const since = now - this.config.editWindowMs;
    const active = this.store.activeSessions(repo);
    const remote = active.filter((s) => s.member);
    if (remote.length === 0) return;

    for (const session of active.filter((s) => !s.member)) {
      const ownLeases = new Set(this.store.liveLeasesOf(session.id, now).map((l) => l.symbol));
      const ownFiles = new Set(this.store.touches(session.id, "edit-file", since));

      for (const peer of remote) {
        // Rule 3, same symbol: the peer holds a lease on something this session is editing.
        for (const lease of this.store.liveLeasesOf(peer.id, now)) {
          if (!ownLeases.has(lease.symbol)) continue;
          this.queueNotice(
            session.id,
            "lease_overlap",
            `${peer.id}|${lease.symbol}`,
            2,
            `${lease.acquiredAt}`,
            {
              ...peerFields(peer),
              symbol: lease.symbol,
              status: "started editing a symbol you hold a lease on",
            },
          );
        }
        // Rule 3, same file.
        const peerSymbols = this.store.touches(peer.id, "edit-symbol", since);
        for (const file of this.store.touches(peer.id, "edit-file", since)) {
          if (!ownFiles.has(file)) continue;
          const prefix = `${peer.id}|${file}#`;
          if (this.store.noticesWithSubjectPrefix(session.id, "lease_overlap", prefix).length > 0) {
            continue;
          }
          this.queueNotice(session.id, "edit_overlap", `${peer.id}|${file}`, 2, "v1", {
            ...peerFields(peer),
            file,
            symbols: peerSymbols.filter((s) => s.startsWith(`${file}#`)),
          });
        }
        // Rule 4: duplicate intent.
        if (session.intent && peer.intent) {
          const { score, shared } = intentSimilarity(session.intent, peer.intent);
          if (shared >= 2 && score >= this.config.duplicateIntentThreshold) {
            const hash = sha1(`${session.intent}|${peer.intent}`);
            this.queueNotice(session.id, "duplicate_intent", peer.id, 3, hash, {
              ...peerFields(peer),
              ownIntent: session.intent,
              similarity: score,
            });
          }
        }
      }
    }
  }

  // --- notices --------------------------------------------------------------

  private queueNotice(
    toSession: string,
    kind: NoticeKind,
    subject: string,
    priority: Priority,
    stateHash: string,
    payload: NoticePayload,
  ): void {
    // Notices are delivered through hooks. A mirrored session's hooks run elsewhere, and a
    // filesystem stand-in has none.
    const to = this.store.getSession(toSession);
    if (to?.member || to?.vendor === FS_VENDOR) return;
    const existing = this.store.getNotice(toSession, kind, subject);
    if (existing && existing.stateHash === stateHash) {
      if (existing.status === "delivered") return;
      if (existing.status === "pending" && existing.priority <= priority) return;
    }
    this.store.saveNotice({
      id: existing?.id ?? ulid(this.now()),
      toSession,
      kind,
      subject,
      priority,
      stateHash,
      payload,
      status: "pending",
      createdAt: this.now(),
    });
  }

  private boardPeers(session: SessionRow): BoardPeer[] {
    const now = this.now();
    const since = now - this.config.editWindowMs;
    const ownFiles = new Set(this.store.touches(session.id, "edit-file", since));
    return this.peersOf(session)
      .map((peer) => {
        const overlap = this.store
          .touches(peer.id, "edit-file", since)
          .filter((file) => ownFiles.has(file)).length;
        return {
          overlap,
          lastSeen: peer.lastSeen,
          peer: {
            label: sessionLabel(peer),
            branch: peer.branch,
            intent: peer.intent,
            editing: this.store.liveLeasesOf(peer.id, now).map((l) => l.symbol),
          },
        };
      })
      .sort((a, b) => b.overlap - a.overlap || b.lastSeen - a.lastSeen)
      .map((entry) => entry.peer);
  }

  /** A queued overlap notice is stale once the peer stopped holding the symbol. */
  private stillTrue(notice: Notice): boolean {
    if (notice.kind !== "lease_overlap") return true;
    const [peerId, symbol] = splitSubject(notice.subject);
    const session = this.store.getSession(notice.toSession);
    if (!session) return false;
    return this.store
      .liveLeasesOn(session.repo, symbol, this.now())
      .some((lease) => lease.session === peerId);
  }

  private deliver(session: SessionRow, point: DeliveryPoint, options: HandleOptions): HookResult {
    if (options.expired?.()) return { context: null };
    const now = this.now();
    const atBoundary = point === "session_start" || point === "prompt";
    const overCap =
      this.store.tokensSince(session.id, now - 60 * MINUTE) >= this.config.sessionTokensPerHour;

    const blocks: {
      text: string;
      priority: number;
      kind: string;
      summary: string;
      notice?: Notice;
    }[] = [];

    let boardHash = session.boardHash;
    if (atBoundary && !overCap) {
      const peers = this.boardPeers(session);
      const board = renderBoard(peers, this.config.boardTokens);
      // Only a peer joining, leaving or changing intent counts as a board change (P4).
      // Leases move constantly and would resend the board at every prompt.
      const hash = board
        ? sha1(JSON.stringify(peers.map((p) => [p.label, p.branch, p.intent])))
        : null;
      if (board && hash !== session.boardHash) {
        blocks.push({ text: board, priority: 4, kind: "board", summary: "board" });
      }
      boardHash = hash;
    }

    let noticeTokens = 0;
    for (const notice of this.store.pendingNotices(session.id)) {
      if (!atBoundary && notice.priority > 1) continue;
      if (!this.stillTrue(notice)) {
        this.store.setNoticeStatus(notice.id, "withdrawn");
        continue;
      }
      const text = renderNotice(notice);
      const tokens = estimateTokens(text);
      if (notice.priority > 0) {
        if (overCap) continue;
        if (noticeTokens > 0 && noticeTokens + tokens > this.config.noticeTokens) continue;
      }
      noticeTokens += tokens;
      blocks.push({
        text,
        priority: notice.priority,
        kind: notice.kind,
        summary: notice.payload.symbol ?? notice.payload.file ?? notice.payload.peer,
        notice,
      });
    }

    const context = renderInjection(blocks.map((b) => b.text));
    if (!context) {
      if (boardHash !== session.boardHash) {
        session.boardHash = boardHash;
        this.store.saveSession(session);
      }
      return { context: null };
    }
    if (options.expired?.()) return { context: null };

    // Watermarks: mark as delivered only now that the text is actually going out.
    const overhead =
      estimateTokens(context) - blocks.reduce((n, b) => n + estimateTokens(b.text), 0);
    blocks.forEach((block, i) => {
      const tokens = estimateTokens(block.text) + (i === 0 ? Math.max(0, overhead) : 0);
      if (block.notice) this.store.setNoticeStatus(block.notice.id, "delivered", now);
      this.store.recordDelivery({
        session: session.id,
        ts: now,
        tokens,
        priority: block.priority,
        kind: block.kind,
        summary: block.summary,
      });
      this.emit(session, "notice.delivered", {
        notice_id: block.notice?.id ?? "board",
        to_session: session.id,
        priority: `P${block.priority}`,
        tokens,
      });
    });
    if (boardHash !== session.boardHash) {
      session.boardHash = boardHash;
      this.store.saveSession(session);
    }
    return { context };
  }

  // --- status ---------------------------------------------------------------

  status(): StatusSnapshot {
    const now = this.now();
    const byRepo = new Map<string, SessionRow[]>();
    for (const session of this.store.activeSessions()) {
      const list = byRepo.get(session.repo) ?? [];
      list.push(session);
      byRepo.set(session.repo, list);
    }
    return {
      now,
      repos: [...byRepo.entries()].map(([repo, sessions]) => ({
        repo,
        sessions: sessions.map((s) => ({
          id: s.id,
          label: sessionLabel(s),
          remote: s.member !== null,
          workspace: s.workspace,
          branch: s.branch,
          intent: s.intent,
          lastSeen: s.lastSeen,
          leases: this.store
            .liveLeasesOf(s.id, now)
            .map((l) => ({ symbol: l.symbol, expiresAt: l.expiresAt })),
          tokensLastHour: this.store.tokensSince(s.id, now - 60 * MINUTE),
          pending: this.store.pendingNotices(s.id).length,
        })),
        deltas: this.store.deltasForRepo(repo).map((d) => {
          const by = d.session === UNATTRIBUTED_SESSION ? null : this.store.getSession(d.session);
          return {
            workspace: d.workspace,
            symbol: d.symbol,
            kind: d.kind,
            before: d.before,
            after: d.after,
            by: by ? sessionLabel(by) : UNATTRIBUTED,
            quiet: d.quiet === true,
          };
        }),
      })),
      deliveries: this.store.recentDeliveries(15).map((d) => ({
        session: d.session,
        ts: d.ts,
        tokens: d.tokens,
        priority: d.priority,
        kind: d.kind,
        summary: d.summary,
      })),
    };
  }
}

function knownVendor(vendor: string): string {
  return ["claude-code", "codex", "cursor", "fs"].includes(vendor) ? vendor : "other";
}

function peerFields(peer: SessionRow): NoticePayload {
  return {
    peer: sessionLabel(peer),
    peerBranch: peer.branch,
    ...(peer.intent ? { peerIntent: peer.intent } : {}),
  };
}

function splitSubject(subject: string): [string, string] {
  const at = subject.indexOf("|");
  return [subject.slice(0, at), subject.slice(at + 1)];
}

/** Symbols covering the places where any of the given texts occur in `source`. */
function regionSymbols(
  index: FileIndex,
  source: string,
  needles: { text: string; all: boolean }[],
): string[] {
  const ids = new Set<string>();
  for (const needle of needles) {
    for (const [start, end] of findLineRanges(source, needle.text, needle.all)) {
      for (const symbol of symbolsInRange(index, start, end)) ids.add(symbol.id);
    }
  }
  return [...ids];
}
