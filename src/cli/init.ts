import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { homeRunnerPath, installRunner, writeInstallRecord } from "../util/install.js";
import { canonicalPath, concurextHome } from "../util/paths.js";
import { VERSION } from "../version.js";

/**
 * Marker used to find (and replace or remove) the entries this command wrote. Present in
 * both the current command (the home runner) and the older one (dist/cli/main.js directly).
 */
export const MARKER = "concurext-hook";

const EDIT_TOOLS = "Edit|Write|MultiEdit";
/** Plan tools that carry intent: the older TodoWrite and the task tools that replaced it. */
const PLAN_TOOLS = "TodoWrite|TaskCreate|TaskUpdate";

/**
 * The Claude Code events and matchers Concurext listens to. The single source of truth for
 * both `concurext init` and the plugin's hooks/hooks.json (a test keeps them in step).
 */
export const HOOK_EVENTS: readonly { event: string; matcher?: string; timeout: number }[] = [
  { event: "SessionStart", timeout: 5 },
  { event: "UserPromptSubmit", timeout: 5 },
  { event: "PreToolUse", matcher: EDIT_TOOLS, timeout: 5 },
  { event: "PostToolUse", matcher: `${EDIT_TOOLS}|Read|${PLAN_TOOLS}`, timeout: 5 },
  { event: "SessionEnd", timeout: 2 },
];

export interface HookEntry {
  matcher?: string;
  hooks: { type: "command"; command: string; timeout: number }[];
}

type Settings = { hooks?: Record<string, HookEntry[]> } & Record<string, unknown>;

/**
 * The command every hook entry runs: the runner copied to the Concurext home folder. It finds
 * this install through install.json and exits 0 silently when the install is gone, so moving
 * or uninstalling Concurext never breaks a Claude Code session.
 */
export function hookCommand(home = concurextHome()): string {
  // Forward slashes and double quotes work in Git Bash and PowerShell alike. The trailing
  // marker is an ignored argument that lets us recognize our own entries later.
  return `node "${homeRunnerPath(home).split(path.sep).join("/")}" hook ${MARKER}`;
}

function entries(command: string, codex: boolean): Record<string, HookEntry> {
  const result: Record<string, HookEntry> = {};
  for (const { event, matcher: claudeMatcher, timeout } of HOOK_EVENTS) {
    const matcher = codex && claudeMatcher ? "^apply_patch$" : claudeMatcher;
    result[event] = {
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: "command", command, timeout }],
    };
  }
  return result;
}

export function isOurs(entry: HookEntry): boolean {
  return entry.hooks?.some((h) => typeof h.command === "string" && h.command.includes(MARKER));
}

/** Pure merge, exported for tests: drops our old entries and adds current ones. */
export function mergeSettings(settings: Settings, command: string | null, codex = false): Settings {
  const hooks: Record<string, HookEntry[]> = {};
  for (const [event, list] of Object.entries(settings.hooks ?? {})) {
    const kept = (Array.isArray(list) ? list : []).filter((entry) => !isOurs(entry));
    if (kept.length > 0) hooks[event] = kept;
  }
  if (command) {
    for (const [event, entry] of Object.entries(entries(command, codex))) {
      hooks[event] = [...(hooks[event] ?? []), entry];
    }
  }
  const next: Settings = { ...settings };
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

function sameDir(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  return canonicalPath(real(a)) === canonicalPath(real(b));
}

/**
 * Make sure git ignores the per-worktree settings file. Claude Code's own setup usually adds
 * it to .gitignore. When nothing does, add it to info/exclude (shared by all worktrees), which
 * changes nothing that is committed. Returns the exclude file when it was changed.
 */
function ensureIgnored(root: string, localSettings: string): string | null {
  // Exit 0: ignored. Exit 1: not ignored. Anything else: leave it alone.
  try {
    execFileSync("git", ["check-ignore", "-q", localSettings], {
      cwd: root,
      stdio: "ignore",
      windowsHide: true,
    });
    return null;
  } catch (error) {
    if ((error as { status?: number }).status !== 1) return null;
  }
  const rel = git(root, ["rev-parse", "--git-path", "info/exclude"]);
  if (!rel) return null;
  const exclude = path.resolve(root, rel);
  try {
    mkdirSync(path.dirname(exclude), { recursive: true });
    const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    const separator = current === "" || current.endsWith("\n") ? "" : "\n";
    appendFileSync(exclude, `${separator}${localSettings}\n`);
    return exclude;
  } catch {
    return null;
  }
}

export function runInit(args: string[]): number {
  const index = args.indexOf("--agent");
  const agent = index < 0 ? "claude-code" : args[index + 1];
  if (
    (agent !== "codex" && agent !== "claude-code") ||
    args.some((a) => a.startsWith("--agent="))
  ) {
    console.error("Expected --agent codex or --agent claude-code");
    return 1;
  }
  const codex = agent === "codex";
  const label = codex ? "Codex" : "Claude Code";
  const localSettings = codex ? ".codex/hooks.json" : ".claude/settings.local.json";
  const user = args.includes("--user");
  const remove = args.includes("--remove");

  let file: string;
  let root: string | null = null;
  if (user) {
    file = codex
      ? path.join(process.env.CODEX_HOME || path.join(homedir(), ".codex"), "hooks.json")
      : path.join(homedir(), ".claude", "settings.json");
  } else {
    root = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
    if (!root) {
      console.error(
        "Not inside a git repository. Concurext only works in git repos and worktrees.",
      );
      console.error(
        "Run `concurext init` from the repo or worktree you want covered, or `concurext init --user` for all of them.",
      );
      return 1;
    }
    root = path.resolve(root);
    file = path.join(root, localSettings);
  }

  let settings: Settings = {};
  const existed = existsSync(file);
  if (existed) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8")) as Settings;
    } catch {
      console.error(`Could not parse ${file}. Fix or remove it, then run this again.`);
      return 1;
    }
  }

  if (remove) {
    const ours = Object.values(settings.hooks ?? {}).some(
      (list) => Array.isArray(list) && list.some((entry) => isOurs(entry)),
    );
    if (!ours) {
      console.log(`No Concurext hooks in ${file}`);
      return 0;
    }
    const next = mergeSettings(settings, null);
    if (!user && Object.keys(next).length === 0) {
      // The file only ever held our hooks. Leave no trace in the worktree.
      unlinkSync(file);
      try {
        rmdirSync(path.dirname(file)); // Only succeeds when .claude is now empty.
      } catch {
        // Other files live there. Keep it.
      }
      console.log(`Removed Concurext hooks and ${file}, which held nothing else`);
      return 0;
    }
    writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`Removed Concurext hooks from ${file}`);
    return 0;
  }

  const main = path.join(path.dirname(fileURLToPath(import.meta.url)), "main.js");
  let runner: string;
  try {
    writeInstallRecord(main, VERSION);
    runner = installRunner(main);
  } catch (error) {
    console.error(
      `Could not set up the hook runner in ${concurextHome()}: ${error instanceof Error ? error.message : error}`,
    );
    return 1;
  }

  const command = codex ? hookCommand() + " --vendor codex" : hookCommand();
  const next = mergeSettings(settings, command, codex);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);

  console.log(`Wrote Concurext hooks to ${file}`);
  console.log(`They run ${runner}, which stays silent if Concurext is moved or uninstalled.`);
  if (user) {
    console.log("Installing hooks for all " + label + " sessions on this machine.");
  } else if (root) {
    const exclude = ensureIgnored(root, localSettings);
    if (exclude) console.log(`Added ${localSettings} to ${exclude} so git ignores it.`);
    console.log("This file is per worktree and not committed. Run `concurext init` in each");
    console.log("worktree, or use `concurext init --user` once to cover all of them.");
    if (sameDir(root, homedir())) {
      console.warn(
        "Warning: this repository's top level is your home directory, so every folder under it",
      );
      console.warn(
        "counts as part of it. Run `concurext init` inside the project's own repository instead.",
      );
    }
  }
  console.log("Start a new " + label + " session to pick the hooks up.");
  if (codex) console.log("Review and trust the Concurext hooks in /hooks before use.");
  return 0;
}
