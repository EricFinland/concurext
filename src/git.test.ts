import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RealGit } from "./git.js";
import { canonicalPath } from "./util/paths.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

describe("RealGit.repoInfo", () => {
  const dirs: string[] = [];

  function tempDir(): string {
    // realpath: git reports resolved paths, and temp dirs are often symlinks or 8.3 names.
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "concurext-git-")));
    dirs.push(dir);
    return dir;
  }

  function repo(): string {
    const dir = tempDir();
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "fixture@example.invalid");
    git(dir, "config", "user.name", "Fixture");
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  it("recognizes a brand-new repo before its first commit", async () => {
    const dir = repo();
    const gitOps = new RealGit();
    expect(await gitOps.repoInfo(dir)).toEqual({
      workspace: dir,
      repo: canonicalPath(path.join(dir, ".git")),
      branch: "main",
    });
    // With no commit there is no merge-base: the baseline is a quiet no-op, not an error.
    expect(await gitOps.baselineCommit(dir, "main")).toBeNull();
  });

  it("reports the branch of a repo with commits, and HEAD when detached", async () => {
    const dir = repo();
    writeFileSync(path.join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-q", "-m", "first");

    const gitOps = new RealGit();
    expect((await gitOps.repoInfo(dir))?.branch).toBe("main");
    expect(await gitOps.baselineCommit(dir, "main")).toBe(git(dir, "rev-parse", "HEAD").trim());

    git(dir, "checkout", "-q", "--detach");
    gitOps.invalidate(dir); // a checkout moves HEAD; the cached lookup is stale
    expect((await gitOps.repoInfo(dir))?.branch).toBe("HEAD");
  });

  it("returns null outside a repository", async () => {
    expect(await new RealGit().repoInfo(tempDir())).toBeNull();
  });
});
