import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Marker used to find (and replace or remove) the entries this command wrote. */
const MARKER = "concurext-hook";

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

function hookCommand(): string {
  const main = path.join(path.dirname(fileURLToPath(import.meta.url)), "main.js");
  // Forward slashes and double quotes work in Git Bash and PowerShell alike. The trailing
  // marker is an ignored argument that lets us recognize our own entries later.
  return `node "${main.split(path.sep).join("/")}" hook ${MARKER}`;
}

function entries(command: string): Record<string, HookEntry> {
  const result: Record<string, HookEntry> = {};
  for (const { event, matcher, timeout } of HOOK_EVENTS) {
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
export function mergeSettings(settings: Settings, command: string | null): Settings {
  const hooks: Record<string, HookEntry[]> = {};
  for (const [event, list] of Object.entries(settings.hooks ?? {})) {
    const kept = (Array.isArray(list) ? list : []).filter((entry) => !isOurs(entry));
    if (kept.length > 0) hooks[event] = kept;
  }
  if (command) {
    for (const [event, entry] of Object.entries(entries(command))) {
      hooks[event] = [...(hooks[event] ?? []), entry];
    }
  }
  const next: Settings = { ...settings };
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

function settingsPath(user: boolean): string {
  if (user) return path.join(homedir(), ".claude", "settings.json");
  let root = process.cwd();
  try {
    root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Not a git repo. Fall back to the current directory.
  }
  return path.join(root, ".claude", "settings.local.json");
}

export function runInit(args: string[]): number {
  const user = args.includes("--user");
  const remove = args.includes("--remove");
  const file = settingsPath(user);

  let settings: Settings = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8")) as Settings;
    } catch {
      console.error(`Could not parse ${file}. Fix or remove it, then run this again.`);
      return 1;
    }
  }
  const next = mergeSettings(settings, remove ? null : hookCommand());
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);

  if (remove) {
    console.log(`Removed Concurext hooks from ${file}`);
    return 0;
  }
  console.log(`Wrote Concurext hooks to ${file}`);
  if (user) {
    console.log("Every Claude Code session on this machine will now report to the local daemon.");
  } else {
    console.log("This file is per worktree and not committed. Run `concurext init` in each");
    console.log("worktree, or use `concurext init --user` once to cover all of them.");
  }
  console.log("Start a new Claude Code session to pick the hooks up.");
  return 0;
}
