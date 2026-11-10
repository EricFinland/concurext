import { execFile } from "node:child_process";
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

    const out = await git(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
      "--abbrev-ref",
      "HEAD",
    ]);
    let info: RepoInfo | null = null;
    if (out) {
      const [toplevel, commonDir, branch] = out.split(/\r?\n/);
      if (toplevel && commonDir) {
        info = {
          workspace: path.resolve(toplevel),
          repo: canonicalPath(commonDir),
          branch: branch || "HEAD",
        };
      }
    }
    this.repoCache.set(key, { at: this.now(), info });
    return info;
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

  async originUrl(workspace: string): Promise<string | null> {
    const url = await git(workspace, ["config", "--get", "remote.origin.url"]);
    return url?.trim() || null;
  }
}
