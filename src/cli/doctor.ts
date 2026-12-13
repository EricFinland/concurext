import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { GitOps } from "../git.js";
import { parseRoster, TEAM_FILE } from "../relay/roster.js";
import type { RepoInfo } from "../types.js";
import { canonicalPath, daemonInfoPath } from "../util/paths.js";
import { VERSION } from "../version.js";
import { HOOK_EVENTS, type HookEntry, isOurs } from "./init.js";

/**
 * `concurext doctor`: says why Concurext is or is not doing anything here. Every check is
 * a pure function of injected dependencies so tests run offline and fast.
 */

export type Level = "ok" | "warn" | "fail";

export interface Check {
  level: Level;
  name: string;
  detail: string;
  /** One line telling the user what to do. Set for warn and fail. */
  fix?: string;
}

export type DaemonState =
  | { state: "running"; pid: number; port: number; version: string }
  | { state: "stale" }
  | { state: "absent" };

export interface DoctorDeps {
  nodeVersion: string;
  /** The `engines.node` range from package.json, for example ">=22.13". */
  requiredNode: string;
  version: string;
  cwd: string;
  home: string;
  /** main.js of the install running this command. */
  selfMain: string;
  git: Pick<GitOps, "repoInfo" | "originUrl" | "defaultBranchFile">;
  gitVersion(): string | null;
  which(command: string): string | null;
  readText(file: string): string | null;
  exists(file: string): boolean;
  daemon(): Promise<DaemonState>;
  identity(): { github: string } | null;
  /** Resolves to the HTTP status, or rejects when nothing answered in time. */
  probe(url: string, timeoutMs: number): Promise<number>;
}

const INSTALL_HINT =
  "npm pack github:EricFinland/concurext, then npm install -g the .tgz file it prints";

// --- individual checks ----------------------------------------------------------

function parseVersion(text: string): number[] {
  return (text.match(/\d+(\.\d+)*/)?.[0] ?? "0").split(".").map(Number);
}

function atLeast(have: number[], want: number[]): boolean {
  for (let i = 0; i < Math.max(have.length, want.length); i++) {
    const a = have[i] ?? 0;
    const b = want[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export function checkNode(nodeVersion: string, required: string): Check {
  const ok = atLeast(parseVersion(nodeVersion), parseVersion(required));
  return ok
    ? { level: "ok", name: "Node.js", detail: `${nodeVersion} (needs ${required})` }
    : {
        level: "fail",
        name: "Node.js",
        detail: `${nodeVersion} is too old (needs ${required})`,
        fix: "Install Node.js 22.13 or newer from https://nodejs.org",
      };
}

export function checkGit(version: string | null): Check {
  return version
    ? { level: "ok", name: "git", detail: version }
    : {
        level: "fail",
        name: "git",
        detail: "not found on PATH",
        fix: "Install git (https://git-scm.com) and make sure `git --version` works",
      };
}

export function checkRepo(info: RepoInfo | null, origin: string | null): Check {
  if (!info) {
    return {
      level: "warn",
      name: "Repository",
      detail: "this directory is not inside a git repository with at least one commit",
      fix: "Run doctor from inside the repo or worktree you want to check (make a first commit in a new repo)",
    };
  }
  const remote = origin ? `, origin ${origin}` : ", no origin remote";
  return {
    level: "ok",
    name: "Repository",
    detail: `${info.workspace} on ${info.branch} (repo ${info.repo}${remote})`,
  };
}

interface HookSource {
  file: string;
  scope: "user" | "project";
  /** Events that have one of our entries. */
  events: Set<string>;
  /** main.js paths our entries point at. */
  mains: string[];
  plugin: boolean;
}

/** What one Claude Code settings file says about Concurext. Null when it says nothing. */
export function readHookSource(
  file: string,
  scope: "user" | "project",
  text: string | null,
): HookSource | null {
  if (text === null) return null;
  let settings: { hooks?: Record<string, unknown>; enabledPlugins?: Record<string, unknown> };
  try {
    settings = JSON.parse(text);
  } catch {
    return null;
  }
  const events = new Set<string>();
  const mains = new Set<string>();
  for (const [event, list] of Object.entries(settings?.hooks ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const entry of list as HookEntry[]) {
      if (!entry || typeof entry !== "object" || !Array.isArray(entry.hooks)) continue;
      if (!isOurs(entry)) continue;
      events.add(event);
      for (const hook of entry.hooks) {
        const match = /^\s*node\s+"([^"]+)"/.exec(hook.command ?? "");
        if (match?.[1]) mains.add(match[1]);
      }
    }
  }
  const plugin = Object.entries(settings?.enabledPlugins ?? {}).some(
    ([id, on]) => id.toLowerCase().startsWith("concurext@") && on === true,
  );
  if (events.size === 0 && !plugin) return null;
  return { file, scope, events, mains: [...mains], plugin };
}

export function checkHooks(
  sources: HookSource[],
  deps: Pick<DoctorDeps, "exists" | "which" | "selfMain">,
): Check[] {
  const checks: Check[] = [];
  const hookSources = sources.filter((s) => s.events.size > 0);
  const pluginSources = sources.filter((s) => s.plugin);

  if (hookSources.length === 0 && pluginSources.length === 0) {
    return [
      {
        level: "fail",
        name: "Hooks",
        detail: "no Concurext hooks for this workspace, so Claude Code sessions report nothing",
        fix: "Run `concurext init` here (this worktree) or `concurext init --user` (every repo)",
      },
    ];
  }

  for (const source of hookSources) {
    const again = source.scope === "user" ? "concurext init --user" : "concurext init";
    const missing = HOOK_EVENTS.map((e) => e.event).filter((e) => !source.events.has(e));
    const gone = source.mains.filter((main) => !deps.exists(main));
    const elsewhere = source.mains.filter(
      (main) => deps.exists(main) && canonicalPath(main) !== canonicalPath(deps.selfMain),
    );
    if (gone.length > 0) {
      checks.push({
        level: "fail",
        name: "Hooks",
        detail: `${source.file} runs ${gone[0]}, which does not exist (moved or uninstalled?)`,
        fix: `Run \`${again}\` again to point the hooks at this install`,
      });
    } else if (missing.length > 0) {
      checks.push({
        level: "warn",
        name: "Hooks",
        detail: `${source.file} is missing ${missing.join(", ")}`,
        fix: `Run \`${again}\` again to write the current hook set`,
      });
    } else if (elsewhere.length > 0) {
      checks.push({
        level: "warn",
        name: "Hooks",
        detail: `${source.file} runs a different install (${elsewhere[0]})`,
        fix: `Run \`${again}\` again if this install is the one you want`,
      });
    } else {
      checks.push({
        level: "ok",
        name: "Hooks",
        detail: `${source.file} (${source.scope}, ${source.events.size} events)`,
      });
    }
  }

  if (pluginSources.length > 0) {
    const onPath = deps.which("concurext");
    checks.push(
      onPath
        ? {
            level: "ok",
            name: "Plugin",
            detail: `enabled in ${pluginSources[0]!.file}, runs ${onPath}`,
          }
        : {
            level: "fail",
            name: "Plugin",
            detail: "the Claude Code plugin is enabled but `concurext` is not on PATH",
            fix: `The plugin needs the command installed: ${INSTALL_HINT}`,
          },
    );
  }

  const installs = [
    ...hookSources.map((s) => s.file),
    ...(pluginSources.length > 0 ? ["the plugin"] : []),
  ];
  if (installs.length > 1) {
    checks.push({
      level: "warn",
      name: "Hooks",
      detail: `installed ${installs.length} times (${installs.join(", ")}), so every event runs more than once`,
      fix: "Keep one: `concurext init --remove` (add --user for user settings) or disable the plugin",
    });
  }
  return checks;
}

export function checkDaemon(daemon: DaemonState, version: string): Check {
  if (daemon.state === "running") {
    const detail = `running (pid ${daemon.pid}, 127.0.0.1:${daemon.port}, version ${daemon.version})`;
    if (daemon.version !== version) {
      return {
        level: "warn",
        name: "Daemon",
        detail: `${detail}, but this command is version ${version}`,
        fix: "Run `concurext daemon stop`. The next hook call starts the new version",
      };
    }
    return { level: "ok", name: "Daemon", detail };
  }
  if (daemon.state === "stale") {
    return {
      level: "ok",
      name: "Daemon",
      detail: "not running (left-over daemon.json). It starts on the next hook call",
    };
  }
  return { level: "ok", name: "Daemon", detail: "not running. It starts on the first hook call" };
}

export function checkClaude(found: string | null): Check {
  return found
    ? { level: "ok", name: "Claude Code", detail: found }
    : {
        level: "warn",
        name: "Claude Code",
        detail: "`claude` not found on PATH",
        fix: "Install Claude Code (https://code.claude.com). Concurext hooks run inside it",
      };
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "[::1]" || host.startsWith("127.");
}

export async function checkTeam(
  info: RepoInfo | null,
  origin: string | null,
  deps: Pick<DoctorDeps, "git" | "readText" | "identity" | "probe">,
  timeoutMs = 2000,
): Promise<Check[]> {
  if (!info) return [];
  const local = parseRoster(deps.readText(path.join(info.workspace, TEAM_FILE)) ?? "");
  const committed =
    origin !== null
      ? parseRoster((await deps.git.defaultBranchFile(info.workspace, TEAM_FILE)) ?? "")
      : null;

  if (!committed) {
    if (!local) {
      return [
        { level: "ok", name: "Team", detail: "single machine (no [team] in concurext.toml)" },
      ];
    }
    return [
      {
        level: "warn",
        name: "Team",
        detail: origin
          ? `${TEAM_FILE} has a [team] table that is not on the default branch yet`
          : `${TEAM_FILE} has a [team] table but the repo has no origin remote`,
        fix: origin
          ? `Commit and push ${TEAM_FILE}. It takes effect from the default branch`
          : "Add an `origin` remote. Teams are keyed by the repo's origin URL",
      },
    ];
  }

  const checks: Check[] = [
    {
      level: "ok",
      name: "Team",
      detail: `${committed.members.length} member(s), relay ${committed.relay}`,
    },
  ];

  const me = deps.identity()?.github.toLowerCase();
  if (!me) {
    checks.push({
      level: "fail",
      name: "Sign-in",
      detail: "this machine is not signed in, so it shares nothing with the team",
      fix: "Run `concurext login`",
    });
  } else if (!committed.members.includes(me)) {
    checks.push({
      level: "warn",
      name: "Sign-in",
      detail: `signed in as ${me}, who is not in the member list on the default branch`,
      fix: `Ask a teammate to run \`concurext team add ${me}\` and push it`,
    });
  } else {
    checks.push({ level: "ok", name: "Sign-in", detail: `signed in as ${me}` });
  }

  let url: URL;
  try {
    url = new URL(committed.relay);
  } catch {
    checks.push({
      level: "fail",
      name: "Relay",
      detail: `${committed.relay} is not a valid URL`,
      fix: "Fix it with `concurext team init --relay <wss://...>`",
    });
    return checks;
  }
  const health = new URL(url.href);
  health.protocol = url.protocol === "wss:" ? "https:" : "http:";
  health.pathname = `${health.pathname.replace(/\/+$/, "")}/healthz`;
  try {
    const status = await deps.probe(health.href, timeoutMs);
    if (status === 200) {
      checks.push({ level: "ok", name: "Relay", detail: `${committed.relay} answered` });
    } else {
      checks.push({
        level: "warn",
        name: "Relay",
        detail: `${health.href} answered HTTP ${status}, not a Concurext relay health check`,
        fix: "Check the relay address and any reverse proxy in front of it",
      });
    }
  } catch {
    checks.push({
      level: "fail",
      name: "Relay",
      detail: `${committed.relay} did not answer within ${timeoutMs} ms`,
      fix: "Start it (`concurext relay --host 0.0.0.0`) or check the address and firewall",
    });
  }
  if (url.protocol === "ws:" && !isLoopback(url.hostname)) {
    checks.push({
      level: "warn",
      name: "Relay",
      detail: "ws:// is not encrypted in transit (snapshots still are, end to end)",
      fix: "Fine on a trusted LAN or tailnet. Otherwise use wss:// (docs/self-hosting-relay.md)",
    });
  }
  return checks;
}

// --- orchestration --------------------------------------------------------------

export async function collectChecks(deps: DoctorDeps): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push(checkNode(deps.nodeVersion, deps.requiredNode));
  const gitVersion = deps.gitVersion();
  checks.push(checkGit(gitVersion));

  const info = gitVersion ? await deps.git.repoInfo(deps.cwd) : null;
  const origin = info ? await deps.git.originUrl(info.workspace) : null;
  checks.push(checkRepo(info, origin));

  const root = info?.workspace ?? deps.cwd;
  const files: [string, "user" | "project"][] = [
    [path.join(root, ".claude", "settings.local.json"), "project"],
    [path.join(root, ".claude", "settings.json"), "project"],
    [path.join(deps.home, ".claude", "settings.json"), "user"],
  ];
  const sources = files
    .map(([file, scope]) => readHookSource(file, scope, deps.readText(file)))
    .filter((s): s is HookSource => s !== null);
  const hooks = checkHooks(sources, deps);
  // Outside a repo there is no workspace to have hooks for. Say so, but do not fail on it.
  if (!info) {
    for (const check of hooks)
      if (check.level === "fail" && check.name === "Hooks") check.level = "warn";
  }
  checks.push(...hooks);

  checks.push(checkDaemon(await deps.daemon(), deps.version));
  checks.push(checkClaude(deps.which("claude")));
  checks.push(...(await checkTeam(info, origin, deps)));
  return checks;
}

export function renderChecks(checks: Check[]): string {
  const lines: string[] = [];
  for (const check of checks) {
    lines.push(`${check.level.padEnd(5)} ${check.name}: ${check.detail}`);
    if (check.fix && check.level !== "ok") lines.push(`      fix: ${check.fix}`);
  }
  const fails = checks.filter((c) => c.level === "fail").length;
  const warns = checks.filter((c) => c.level === "warn").length;
  lines.push("");
  lines.push(
    fails > 0
      ? `${fails} problem(s) to fix${warns ? `, ${warns} warning(s)` : ""}.`
      : warns > 0
        ? `No problems. ${warns} warning(s).`
        : "No problems found.",
  );
  return lines.join("\n");
}

// --- real dependencies ----------------------------------------------------------

/** `which` without a subprocess. Honors PATHEXT on Windows. */
export function whichOnPath(
  command: string,
  envPath = process.env.PATH ?? "",
  platform = process.platform,
  pathExt = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
): string | null {
  const exts = platform === "win32" ? ["", ...pathExt.split(";").filter(Boolean)] : [""];
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext.toLowerCase());
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return null;
}

function readTextOrNull(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function requiredNodeRange(selfMain: string): string {
  const pkg = path.join(path.dirname(selfMain), "..", "..", "package.json");
  try {
    const range = (JSON.parse(readFileSync(pkg, "utf8")) as { engines?: { node?: string } }).engines
      ?.node;
    if (range) return range;
  } catch {
    // Fall through to the known minimum.
  }
  return ">=22.13";
}

function realDaemon(): Promise<DaemonState> {
  const info = (() => {
    try {
      return JSON.parse(readFileSync(daemonInfoPath(), "utf8")) as {
        port: number;
        pid: number;
        token: string;
        version?: string;
      };
    } catch {
      return null;
    }
  })();
  if (!info || typeof info.port !== "number") return Promise.resolve({ state: "absent" });
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: info.port,
        path: "/v1/ping",
        method: "GET",
        timeout: 1000,
        headers: { authorization: `Bearer ${info.token}` },
      },
      (res) => {
        res.resume();
        resolve(
          res.statusCode === 200
            ? {
                state: "running",
                pid: info.pid,
                port: info.port,
                version: info.version ?? "unknown",
              }
            : { state: "stale" },
        );
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ state: "stale" }));
    req.end();
  });
}

async function realProbe(url: string, timeoutMs: number): Promise<number> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  await res.body?.cancel();
  return res.status;
}

export async function realDeps(): Promise<DoctorDeps> {
  const { RealGit } = await import("../git.js");
  const { loadIdentity } = await import("../relay/config.js");
  const selfMain = path.join(path.dirname(fileURLToPath(import.meta.url)), "main.js");
  return {
    nodeVersion: process.versions.node,
    requiredNode: requiredNodeRange(selfMain),
    version: VERSION,
    cwd: process.cwd(),
    home: homedir(),
    selfMain,
    git: new RealGit(),
    gitVersion: () => {
      try {
        return execFileSync("git", ["--version"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        }).trim();
      } catch {
        return null;
      }
    },
    which: (command) => whichOnPath(command),
    readText: readTextOrNull,
    exists: existsSync,
    daemon: realDaemon,
    identity: () => {
      const github = loadIdentity()?.cert?.github;
      return github ? { github } : null;
    },
    probe: realProbe,
  };
}

export async function runDoctor(args: string[]): Promise<number> {
  const checks = await collectChecks(await realDeps());
  if (args.includes("--json")) {
    console.log(JSON.stringify(checks, null, 2));
  } else {
    console.log(renderChecks(checks));
  }
  return checks.some((c) => c.level === "fail") ? 1 : 0;
}
