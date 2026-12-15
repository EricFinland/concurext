import { execFile, spawn } from "node:child_process";
import path from "node:path";
import type { RepoInfo } from "./types.js";
import { canonicalPath } from "./util/paths.js";

const GIT_TIMEOUT_MS = 5000;

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        resolve(error ? null : stdout);
      },
    );
  });
}

/** Read-only git queries the daemon needs. Injectable so tests can count or fake calls. */
export interface GitOps {
  repoInfo(cwd: string): Promise<RepoInfo | null>;
  /** Commit that contract deltas for this workspace are measured against. */
  baselineCommit(workspace: string, branch: string): Promise<string | null>;
  /** File content at a commit, or null if it does not exist there. */
  showFile(workspace: string, commit: string, relPath: string): Promise<string | null>;
  /** URL of the `origin` remote, or null. Identifies the repo across machines. */
  originUrl(workspace: string): Promise<string | null>;
  /**
   * A file as committed on the default branch (the newer of the local branch and its
   * origin counterpart). Never the working tree, so checking out someone's branch cannot
   * change what is read.
   */
  defaultBranchFile(workspace: string, relPath: string): Promise<string | null>;
  /** The commit HEAD points at and the ref it is on (`HEAD` when detached), uncached. */
  head(workspace: string): Promise<HeadState | null>;
  /** Parents of a commit, first parent first. Null when it cannot be read. */
  parents(workspace: string, commit: string): Promise<string[] | null>;
  /** Forget everything cached about a workspace (after a checkout, reset or pull). */
  invalidate(workspace: string): void;
}

export interface HeadState {
  commit: string;
  ref: string;
}

export class RealGit implements GitOps {
  private repoCache = new Map<string, { at: number; info: RepoInfo | null }>();
  private baselineCache = new Map<string, { at: number; commit: string | null }>();
  /** HEAD at first sight, used as baseline for a workspace on the default branch. */
  private pinnedHead = new Map<string, string>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 15_000,
  ) {}

  async repoInfo(cwd: string): Promise<RepoInfo | null> {
    const key = canonicalPath(cwd);
    const cached = this.repoCache.get(key);
    if (cached && this.now() - cached.at < this.ttlMs) return cached.info;

    const info = await this.readRepoInfo(cwd);
    this.repoCache.set(key, { at: this.now(), info });
    return info;
  }

  private async readRepoInfo(cwd: string): Promise<RepoInfo | null> {
    const out = await git(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
      "--abbrev-ref",
      "HEAD",
    ]);
    if (out) {
      const [toplevel, commonDir, branch] = out.split(/\r?\n/);
      if (toplevel && commonDir) {
        return {
          workspace: path.resolve(toplevel),
          repo: canonicalPath(commonDir),
          branch: branch || "HEAD",
        };
      }
    }
    // An unborn branch (a repo with no commits yet) has no HEAD commit, so
    // `--abbrev-ref HEAD` fails and the single call above prints nothing at all.
    // The paths still resolve, and symbolic-ref names the branch. Every other
    // repo keeps the one git call, which matters on the hook's short budget.
    const paths = await git(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    ]);
    if (!paths) return null;
    const [toplevel, commonDir] = paths.split(/\r?\n/);
    if (!toplevel || !commonDir) return null;
    const unborn = await git(cwd, ["symbolic-ref", "--short", "HEAD"]);
    return {
      workspace: path.resolve(toplevel),
      repo: canonicalPath(commonDir),
      branch: unborn?.trim() || "HEAD",
    };
  }

  async baselineCommit(workspace: string, branch: string): Promise<string | null> {
    const key = canonicalPath(workspace);
    const cached = this.baselineCache.get(key);
    if (cached && this.now() - cached.at < this.ttlMs) return cached.commit;

    const commit = await this.computeBaseline(workspace, branch);
    this.baselineCache.set(key, { at: this.now(), commit });
    return commit;
  }

  private async computeBaseline(workspace: string, branch: string): Promise<string | null> {
    const defaultBranch = await this.defaultBranch(workspace);
    if (defaultBranch && defaultBranch !== branch) {
      const base = await git(workspace, ["merge-base", "HEAD", defaultBranch]);
      if (base) return base.trim();
    }
    // The workspace is on the default branch (or there is none). merge-base would follow
    // every new commit and make committed changes look reverted, so use the upstream tip
    // when there is one and otherwise pin the first HEAD we saw.
    if (defaultBranch) {
      const upstream = await git(workspace, ["merge-base", "HEAD", `origin/${defaultBranch}`]);
      if (upstream) return upstream.trim();
    }
    const key = canonicalPath(workspace);
    const pinned = this.pinnedHead.get(key);
    if (pinned) return pinned;
    const head = await git(workspace, ["rev-parse", "HEAD"]);
    if (!head) return null;
    this.pinnedHead.set(key, head.trim());
    return head.trim();
  }

  private async defaultBranch(workspace: string): Promise<string | null> {
    const remoteHead = await git(workspace, [
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    if (remoteHead) return remoteHead.trim().replace(/^origin\//, "");
    for (const candidate of ["main", "master"]) {
      const ok = await git(workspace, ["rev-parse", "--verify", "--quiet", candidate]);
      if (ok) return candidate;
    }
    return null;
  }

  async showFile(workspace: string, commit: string, relPath: string): Promise<string | null> {
    return git(workspace, ["show", `${commit}:${relPath}`]);
  }

  async defaultBranchFile(workspace: string, relPath: string): Promise<string | null> {
    const branch = await this.defaultBranch(workspace);
    if (!branch) return null;
    const remote = `origin/${branch}`;
    const exists = (ref: string) => git(workspace, ["rev-parse", "--verify", "--quiet", ref]);
    const [hasRemote, hasLocal] = await Promise.all([exists(remote), exists(branch)]);
    let ref = hasRemote ? remote : hasLocal ? branch : null;
    if (hasRemote && hasLocal) {
      // Prints nothing and exits 0 when origin is an ancestor, so compare against null.
      const ahead = await git(workspace, ["merge-base", "--is-ancestor", remote, branch]);
      if (ahead !== null) ref = branch;
    }
    return ref ? git(workspace, ["show", `${ref}:${relPath}`]) : null;
  }

  async head(workspace: string): Promise<HeadState | null> {
    const out = await git(workspace, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]);
    const [commit, ref] = (out ?? "").split(/\r?\n/);
    return commit ? { commit, ref: ref || "HEAD" } : null;
  }

  async parents(workspace: string, commit: string): Promise<string[] | null> {
    const out = await git(workspace, ["rev-list", "--parents", "-n", "1", commit]);
    return out ? out.trim().split(/\s+/).slice(1) : null;
  }

  invalidate(workspace: string): void {
    const key = canonicalPath(workspace);
    this.repoCache.delete(key);
    this.baselineCache.delete(key);
    // A deliberate move of HEAD on the default branch also moves the pinned baseline.
    this.pinnedHead.delete(key);
  }

  async originUrl(workspace: string): Promise<string | null> {
    const url = await git(workspace, ["config", "--get", "remote.origin.url"]);
    return url?.trim() || null;
  }
}

/** Absolute path of a worktree's own git directory (`.git`, or `.git/worktrees/<name>`). */
export async function gitDir(workspace: string): Promise<string | null> {
  const out = await git(workspace, ["rev-parse", "--absolute-git-dir"]);
  return out?.trim() ? path.resolve(out.trim()) : null;
}

/** Files git tracks under some paths (repo-relative, forward slashes), in one process. */
export async function trackedFiles(workspace: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const out = await git(workspace, ["ls-files", "-z", "--", ...paths]);
  return out ? out.split("\0").filter(Boolean) : [];
}

/**
 * Which of the given repo-relative paths git ignores, in one process for the whole batch.
 * Tracked files are never reported, as git does. Any failure counts as "none ignored".
 */
export function checkIgnored(workspace: string, paths: string[]): Promise<Set<string>> {
  return new Promise((resolve) => {
    if (paths.length === 0) return resolve(new Set());
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", ["check-ignore", "--stdin", "-z"], {
        cwd: workspace,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      return resolve(new Set());
    }
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), GIT_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => {
      clearTimeout(timer);
      resolve(new Set());
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // 0: some paths are ignored, 1: none are. Anything else is an error.
      if (code !== 0) return resolve(new Set());
      const out = Buffer.concat(chunks).toString("utf8");
      resolve(new Set(out.split("\0").filter(Boolean)));
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(`${paths.join("\0")}\0`);
  });
}
