import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseClaudeCodeHook } from "../adapters/claude-code.js";
import type { Engine, HandleOptions } from "../daemon/engine.js";

/** A small app with shared contracts, modeled on the benchmark fixture (docs/benchmark.md). */
export const FIXTURE_FILES: Record<string, string> = {
  "src/models/user.ts": `export interface User {
  id: number;
  name: string;
}
`,
  "src/routes/user.ts": `import type { User } from "../models/user";

const users: User[] = [];

export async function getUser(id: number): Promise<User | undefined> {
  return users.find((u) => u.id === id);
}

export function listUsers(): User[] {
  return users;
}
`,
  "src/api/profile.ts": `import { getUser } from "../routes/user";

export async function profile(id: number) {
  const user = await getUser(id);
  return { name: user?.name ?? "unknown" };
}
`,
  "src/pricing.ts": `export function calculatePrice(amount: number, quantity: number): number {
  return amount * quantity;
}

export function formatPrice(value: number): string {
  return value.toFixed(2);
}
`,
  "worker/job.py": `def run_job(job_id: int) -> bool:
    return job_id > 0


def retry_job(job_id: int, attempts: int = 3) -> bool:
    return run_job(job_id)
`,
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export interface Fixture {
  root: string;
  main: string;
  /** Create a worktree on a new branch and return its path. */
  worktree(branch: string): string;
  cleanup(): void;
}

export function createFixture(): Fixture {
  // realpath: git reports resolved paths, and temp dirs are often symlinks or 8.3 names.
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "concurext-")));
  const main = path.join(root, "app");
  mkdirSync(main);
  for (const [file, content] of Object.entries(FIXTURE_FILES)) {
    const abs = path.join(main, file);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.email", "fixture@example.invalid");
  git(main, "config", "user.name", "Fixture");
  git(main, "config", "core.autocrlf", "false");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "fixture");

  let count = 0;
  return {
    root,
    main,
    worktree(branch: string) {
      const dir = path.join(root, `wt-${++count}`);
      git(main, "worktree", "add", "-q", "-b", branch, dir);
      return dir;
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

/**
 * Plays the part of one Claude Code session: sends the same hook payloads the real agent
 * would, and really edits the files in between.
 */
export class FakeAgent {
  constructor(
    private readonly engine: Engine,
    readonly sessionId: string,
    readonly cwd: string,
  ) {}

  private async send(fields: Record<string, unknown>, options?: HandleOptions) {
    const event = parseClaudeCodeHook({ session_id: this.sessionId, cwd: this.cwd, ...fields });
    if (!event) throw new Error("fixture produced an unparseable hook payload");
    return (await this.engine.handle(event, options)).context;
  }

  start() {
    return this.send({ hook_event_name: "SessionStart", source: "startup" });
  }

  prompt(prompt: string, options?: HandleOptions) {
    return this.send({ hook_event_name: "UserPromptSubmit", prompt }, options);
  }

  end() {
    return this.send({ hook_event_name: "SessionEnd", reason: "other" });
  }

  read(file: string) {
    return this.send({
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_input: { file_path: path.join(this.cwd, file) },
    });
  }

  todo(inProgress: string) {
    return this.send({
      hook_event_name: "PostToolUse",
      tool_name: "TodoWrite",
      tool_input: { todos: [{ content: inProgress, status: "in_progress" }] },
    });
  }

  /** Pre hook, real edit on disk, post hook. Returns what each hook injected. */
  async edit(file: string, oldString: string, newString: string) {
    const abs = path.join(this.cwd, file);
    const tool = {
      tool_name: "Edit",
      tool_input: { file_path: abs, old_string: oldString, new_string: newString },
    };
    const pre = await this.send({ hook_event_name: "PreToolUse", ...tool });
    const before = readFileSync(abs, "utf8");
    if (!before.includes(oldString)) throw new Error(`edit target not found in ${file}`);
    writeFileSync(abs, before.replace(oldString, newString));
    const post = await this.send({ hook_event_name: "PostToolUse", ...tool });
    return { pre, post };
  }

  async write(file: string, content: string) {
    const abs = path.join(this.cwd, file);
    const tool = { tool_name: "Write", tool_input: { file_path: abs, content } };
    const pre = await this.send({ hook_event_name: "PreToolUse", ...tool });
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    const post = await this.send({ hook_event_name: "PostToolUse", ...tool });
    return { pre, post };
  }
}
