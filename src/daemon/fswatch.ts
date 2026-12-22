import { type FSWatcher, watch } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { checkIgnored, gitDir, trackedFiles } from "../git.js";
import { languageFor } from "../index/languages.js";
import { canonicalPath, toPosix } from "../util/paths.js";
import type { Engine } from "./engine.js";

/**
 * Filesystem watcher for registered workspaces (design 6.5). It only collects and filters
 * paths. What a change means (who made it, whether it is a bulk operation) is decided by
 * the engine.
 */
export interface WatchOptions {
  /** A file is processed once it has been quiet this long. */
  debounceMs: number;
  /** A burst that never goes quiet is still processed this often. */
  maxWaitMs: number;
  /** Files whose edit tool call has not finished are looked at again after this long. */
  deferMs: number;
  /** Paths held per batch. Beyond this the batch counts as a bulk operation. */
  maxPending: number;
  /** Files listed when a whole directory appears (moved in), before it counts as bulk. */
  maxWalk: number;
  log: (message: string) => void;
  /** Called after each processed batch (the daemon counts it as activity). */
  onBatch?: (files: string[]) => void;
}

export const DEFAULT_WATCH_OPTIONS: WatchOptions = {
  debounceMs: 200,
  maxWaitMs: 1000,
  deferMs: 1000,
  maxPending: 2000,
  maxWalk: 500,
  log: (message) => console.error(new Date().toISOString(), message),
};

/** Files in a worktree's git directory that move when HEAD does. Stat only, never read. */
const GIT_STATE_FILES = ["HEAD", "ORIG_HEAD", "COMMIT_EDITMSG", path.join("logs", "HEAD")];
const MAX_IGNORE_CACHE = 20_000;

export type WatchState = "watching" | "unavailable";

function key(rel: string): string {
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

class WorkspaceWatcher {
  state: WatchState = "watching";
  private watchers: FSWatcher[] = [];
  /** Paths seen since the last flush. `maybeDir`: a rename of something not indexed. */
  private readonly pending = new Map<string, { rel: string; maybeDir: boolean }>();
  private overflow = false;
  private gitDirty = false;
  private timer: NodeJS.Timeout | undefined;
  private firstAt: number | undefined;
  private flushing: Promise<void> = Promise.resolve();
  private readonly ignored = new Map<string, boolean>();
  private readonly deferTimers = new Set<NodeJS.Timeout>();
  private gitDirPath: string | null = null;
  private gitSignature = "";
  private closed = false;
  private loggedOverflow = false;

  constructor(
    readonly root: string,
    private readonly engine: Engine,
    private readonly options: WatchOptions,
  ) {}

  async start(): Promise<void> {
    try {
      const watcher = watch(this.root, { recursive: true }, (type, name) =>
        this.onEvent(type, name),
      );
      watcher.on("error", (error) => this.fail(error));
      this.watchers.push(watcher);
      // Recursive fs.watch can succeed even when the root does not exist on Linux.
      await stat(this.root);
    } catch (error) {
      this.fail(error);
      return;
    }
    this.gitDirPath = await gitDir(this.root);
    if (this.closed) return;
    if (this.gitDirPath) {
      try {
        // Not recursive: only HEAD and its neighbours matter, never the object store.
        const git = watch(this.gitDirPath, () => {
          this.gitDirty = true;
          this.schedule();
        });
        git.on("error", () => git.close());
        this.watchers.push(git);
      } catch {
        // Each batch still compares the git state files, so HEAD moves are still seen.
      }
      this.gitSignature = await this.signature();
    }
    await this.engine.noteHead(this.root);
  }

  private fail(error: unknown): void {
    if (this.state === "unavailable") return;
    this.state = "unavailable";
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    const reason = error instanceof Error ? error.message : String(error);
    this.options.log(
      `watcher: cannot watch ${this.root} (${reason}). Edits made outside agent tools will not be seen there.`,
    );
  }

  private onEvent(type: string, name: string | Buffer | null): void {
    if (this.closed || name === null) return;
    const rel = toPosix(String(name)).replace(/^\/+/, "");
    if (!rel || rel === ".git" || rel.startsWith(".git/")) return;
    if (this.engine.config.ignore.test(`${rel}/`)) return;
    if (path.posix.basename(rel) === ".gitignore") this.ignored.clear();
    const indexed = languageFor(rel) !== null;
    // Without an indexed extension, only a rename can matter: a directory moved in or out.
    if (!indexed && type !== "rename") return;
    this.add(rel, !indexed);
  }

  private add(rel: string, maybeDir: boolean): void {
    if (this.closed) return;
    const k = key(rel);
    if (!this.pending.has(k) && this.pending.size >= this.options.maxPending) {
      this.overflow = true;
      if (!this.loggedOverflow) {
        this.loggedOverflow = true;
        this.options.log(
          `watcher: more than ${this.options.maxPending} paths changed at once in ${this.root}, treating it as a bulk change`,
        );
      }
    } else {
      this.pending.set(k, { rel, maybeDir: maybeDir && (this.pending.get(k)?.maybeDir ?? true) });
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.closed) return;
    const now = Date.now();
    this.firstAt ??= now;
    if (this.timer) clearTimeout(this.timer);
    const wait = Math.max(
      0,
      Math.min(this.options.debounceMs, this.firstAt + this.options.maxWaitMs - now),
    );
    this.timer = setTimeout(() => this.flush(), wait);
  }

  private flush(): void {
    this.timer = undefined;
    this.firstAt = undefined;
    const entries = [...this.pending.values()];
    this.pending.clear();
    const overflow = this.overflow;
    const gitDirty = this.gitDirty;
    this.overflow = false;
    this.gitDirty = false;
    // One batch at a time, in order.
    this.flushing = this.flushing
      .then(() => this.process(entries, overflow, gitDirty))
      .catch((error) => this.options.log(`watcher: batch failed in ${this.root}: ${error}`));
  }

  /** Resolves once everything received so far has been processed. */
  async settled(): Promise<void> {
    for (;;) {
      const current = this.flushing;
      await current;
      const waiting = this.timer !== undefined || this.deferTimers.size > 0;
      if (current === this.flushing && !waiting) return;
      if (waiting) await new Promise((resolve) => setTimeout(resolve, this.options.debounceMs));
    }
  }

  private async process(
    entries: { rel: string; maybeDir: boolean }[],
    overflowed: boolean,
    gitDirty: boolean,
  ): Promise<void> {
    if (this.closed) return;
    let overflow = overflowed;
    const files = new Map<string, string>();
    const gone: string[] = [];
    for (const entry of entries) {
      if (!entry.maybeDir) {
        files.set(key(entry.rel), entry.rel);
        continue;
      }
      const info = await lstat(path.join(this.root, entry.rel)).catch(() => null);
      if (!info) {
        // Gone. If it was a directory, so is every file in it that the daemon knew of.
        gone.push(entry.rel);
        for (const rel of this.engine.knownFilesUnder(this.root, entry.rel)) {
          files.set(key(rel), rel);
        }
      } else if (info.isDirectory()) {
        const found = await this.walk(entry.rel);
        if (found === null) overflow = true;
        for (const rel of found ?? []) files.set(key(rel), rel);
      }
    }

    // Some platforms report only a deleted directory, not the files in it. Git knows which
    // of them it tracks. One process for every such path in the batch.
    for (const rel of await trackedFiles(this.root, gone.slice(0, 200))) {
      if (languageFor(rel) && !this.engine.config.ignore.test(rel)) files.set(key(rel), rel);
    }

    const list = [...files.values()].slice(0, this.options.maxPending);
    if (files.size > this.options.maxPending) overflow = true;
    const unknown = list.filter((rel) => !this.ignored.has(key(rel)));
    if (unknown.length > 0) {
      // One git process for the whole batch, and each answer is remembered.
      const ignored = await checkIgnored(this.root, unknown);
      if (this.ignored.size + unknown.length > MAX_IGNORE_CACHE) this.ignored.clear();
      for (const rel of unknown) this.ignored.set(key(rel), ignored.has(rel));
    }
    const keep = list.filter((rel) => this.ignored.get(key(rel)) !== true);

    const signature = await this.signature();
    const headMayHaveMoved = gitDirty || signature !== this.gitSignature;
    this.gitSignature = signature;
    if (this.closed || (keep.length === 0 && !headMayHaveMoved && !overflow)) return;

    const { deferred } = await this.engine.fileChanges(this.root, keep, {
      overflow,
      headMayHaveMoved,
    });
    this.options.onBatch?.(keep);
    if (deferred.length > 0 && !this.closed) {
      const timer = setTimeout(() => {
        this.deferTimers.delete(timer);
        for (const rel of deferred) this.add(rel, false);
      }, this.options.deferMs);
      this.deferTimers.add(timer);
    }
  }

  /** Indexed files under a directory that appeared. Null when there are too many. */
  private async walk(dir: string): Promise<string[] | null> {
    const out: string[] = [];
    const queue = [dir];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      const entries = await readdir(path.join(this.root, current), { withFileTypes: true }).catch(
        () => [],
      );
      for (const entry of entries) {
        // Never follow a link: it may lead out of the worktree.
        if (entry.isSymbolicLink()) continue;
        const rel = `${current}/${entry.name}`;
        if (entry.name === ".git" || this.engine.config.ignore.test(`${rel}/`)) continue;
        if (entry.isDirectory()) queue.push(rel);
        else if (entry.isFile() && languageFor(rel) !== null) out.push(rel);
        if (out.length > this.options.maxWalk) return null;
      }
    }
    return out;
  }

  /** Sizes and times of the git state files. Changes when HEAD may have moved. */
  private async signature(): Promise<string> {
    const dir = this.gitDirPath;
    if (!dir) return "";
    const parts = await Promise.all(
      GIT_STATE_FILES.map((file) =>
        stat(path.join(dir, file)).then(
          (info) => `${info.mtimeMs}:${info.size}`,
          () => "-",
        ),
      ),
    );
    return parts.join("|");
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const timer of this.deferTimers) clearTimeout(timer);
    this.deferTimers.clear();
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    this.pending.clear();
    this.engine.forgetWorkspace(this.root);
  }
}

/**
 * Keeps one watcher per workspace that has a live hooked session, plus any registered
 * explicitly with `concurext watch`.
 */
export class WatchManager {
  private readonly watchers = new Map<string, WorkspaceWatcher>();
  private readonly explicit = new Map<string, string>();
  private hooked = new Map<string, string>();
  private readonly starting = new Set<Promise<void>>();
  private readonly options: WatchOptions;
  private closed = false;

  constructor(
    private readonly engine: Engine,
    options: Partial<WatchOptions> = {},
  ) {
    this.options = { ...DEFAULT_WATCH_OPTIONS, ...options };
  }

  /** The workspaces that have live hooked sessions, as the engine reports them. */
  sync(workspaces: string[]): void {
    this.hooked = new Map(workspaces.map((w) => [canonicalPath(w), w]));
    this.reconcile();
  }

  /** Watch a workspace even with no hooked session in it (agents without hooks). */
  watch(workspace: string): void {
    this.explicit.set(canonicalPath(workspace), workspace);
    this.reconcile();
  }

  unwatch(workspace: string): void {
    this.explicit.delete(canonicalPath(workspace));
    this.reconcile();
  }

  private reconcile(): void {
    if (this.closed) return;
    const wanted = new Map([...this.hooked, ...this.explicit]);
    for (const [k, watcher] of this.watchers) {
      if (wanted.has(k)) continue;
      watcher.close();
      this.watchers.delete(k);
    }
    for (const [k, workspace] of wanted) {
      if (this.watchers.has(k)) continue;
      const watcher = new WorkspaceWatcher(workspace, this.engine, this.options);
      this.watchers.set(k, watcher);
      this.starting.add(
        watcher
          .start()
          .catch((error) => this.options.log(`watcher: failed to start in ${workspace}: ${error}`)),
      );
    }
  }

  list(): { workspace: string; explicit: boolean; state: WatchState }[] {
    return [...this.watchers.entries()].map(([k, watcher]) => ({
      workspace: watcher.root,
      explicit: this.explicit.has(k),
      state: watcher.state,
    }));
  }

  /** Resolves once every watcher started so far is in place. */
  async ready(): Promise<void> {
    const pending = [...this.starting];
    await Promise.all(pending);
    for (const done of pending) this.starting.delete(done);
  }

  /** Resolves once every watcher has processed what it received so far. For tests. */
  async settled(): Promise<void> {
    await Promise.all([...this.watchers.values()].map((w) => w.settled()));
  }

  close(): void {
    this.closed = true;
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }
}
