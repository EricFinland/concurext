import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { GitOps } from "../git.js";
import { parseRoster, TEAM_FILE } from "../relay/roster.js";
import type { RepoInfo } from "../types.js";
import { bundledRunnerPath } from "../util/install.js";
import { canonicalPath, daemonInfoPath } from "../util/paths.js";
import { VERSION } from "../version.js";
import { HOOK_EVENTS, type HookEntry, isOurs } from "./init.js";

const RUNNER_FILE = "hook.mjs";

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
  /** main.js of the install running this command (its real path). */
  selfMain: string;
  /** The raw CONCUREXT_HOME environment variable. */
  homeEnv: string | undefined;
  git: Pick<GitOps, "repoInfo" | "originUrl" | "defaultBranchFile">;
  gitVersion(): string | null;
  which(command: string): string | null;
  readText(file: string): string | null;
  exists(file: string): boolean;
  daemon(): Promise<DaemonState>;
  identity(): { github: string } | null;
  /** Resolves to the HTTP status, or rejects when nothing answered in time. */
  probe(url: string, timeoutMs: number): Promise<number>;
  /**
   * The main.js the hook runner would run for a hook in `cwd` of project `projectDir`. The
   * same resolver as plugin/scripts/hook.mjs, so doctor reports what hooks really do.
   */
  resolveMain(cwd: string, projectDir: string): Promise<string | null>;
}

/**
 * Strings from the repository (branch names, remotes, the committed relay address) can carry
 * terminal escapes or invisible characters. Doctor prints them, so it strips those first.
 */
export function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "");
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

export function checkRepo(info: RepoInfo | null, origin: string | null, home?: string): Check {
  if (!info) {
    return {
      level: "warn",
      name: "Repository",
      detail: "this directory is not inside a git repository with at least one commit",
      fix: "Run doctor from inside the repo or worktree you want to check (make a first commit in a new repo)",
    };
  }
  const remote = origin ? `, origin ${printable(origin)}` : ", no origin remote";
  const detail = `${printable(info.workspace)} on ${printable(info.branch)} (repo ${printable(info.repo)}${remote})`;
  if (home && canonicalPath(info.workspace) === canonicalPath(home)) {
    return {
      level: "warn",
      name: "Repository",
      detail: `${detail}. Its top level is your home directory, so every folder under it counts as part of this repo`,
      fix: "Run Concurext inside each project's own repository. A home folder kept in git (dotfiles) is better as a bare repo",
    };
  }
  return { level: "ok", name: "Repository", detail };
}

interface HookSource {
  file: string;
  scope: "user" | "project";
  /** Events that have one of our entries. */
  events: Set<string>;
  /** The matcher of each of our entries, by event (undefined: no matcher, so every tool). */
  matchers: Map<string, (string | undefined)[]>;
  /** Scripts our entries run: the home runner, or main.js for entries older than 0.1.0. */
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
  const matchers = new Map<string, (string | undefined)[]>();
  const mains = new Set<string>();
  for (const [event, list] of Object.entries(settings?.hooks ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const entry of list as HookEntry[]) {
      if (!entry || typeof entry !== "object" || !Array.isArray(entry.hooks)) continue;
      if (!isOurs(entry)) continue;
      events.add(event);
      const matcher = typeof entry.matcher === "string" ? entry.matcher : undefined;
      matchers.set(event, [...(matchers.get(event) ?? []), matcher]);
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
  return { file, scope, events, matchers, mains: [...mains], plugin };
}

/** Tools an event needs that none of the source's matchers for it cover. */
function uncoveredTools(source: HookSource, event: string, matcher: string): string[] {
  const needed = matcher.split("|");
  const covered = (tool: string) =>
    (source.matchers.get(event) ?? []).some(
      (m) => m === undefined || m === "" || m === "*" || m.split("|").includes(tool),
    );
  return needed.filter((tool) => !covered(tool));
}

const isRunner = (script: string) => path.basename(script) === RUNNER_FILE;

export function checkHooks(
  sources: HookSource[],
  deps: Pick<DoctorDeps, "exists" | "selfMain">,
  /** What the hook runner resolves to here (null: nothing). Only needed for runner hooks. */
  resolved: string | null = null,
): Check[] {
  const checks: Check[] = [];
  const hookSources = sources.filter((s) => s.events.size > 0);
  const pluginSources = sources.filter((s) => s.plugin);
  const runsSelf = resolved !== null && canonicalPath(resolved) === canonicalPath(deps.selfMain);
  const notResolved = resolved
    ? `the hook runner would run ${printable(resolved)}, not this install (${deps.selfMain})`
    : "the hook runner finds no Concurext install from here, so every hook does nothing";
  const resolveFix =
    "Run `concurext init` again from the install you want. An install inside the project is never used";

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
    const file = printable(source.file);
    const again = source.scope === "user" ? "concurext init --user" : "concurext init";
    const missing = HOOK_EVENTS.map((e) => e.event).filter((e) => !source.events.has(e));
    const narrow = HOOK_EVENTS.filter((e) => e.matcher && source.events.has(e.event))
      .map((e) => ({ event: e.event, tools: uncoveredTools(source, e.event, e.matcher!) }))
      .filter((e) => e.tools.length > 0);
    const gone = source.mains.filter((main) => !deps.exists(main));
    const legacy = source.mains.filter((main) => !isRunner(main));
    const elsewhere = legacy.filter(
      (main) => deps.exists(main) && canonicalPath(main) !== canonicalPath(deps.selfMain),
    );
    if (gone.length > 0) {
      checks.push({
        level: "fail",
        name: "Hooks",
        detail: `${file} runs ${printable(gone[0]!)}, which does not exist (moved or uninstalled?)`,
        fix: `Run \`${again}\` again to point the hooks at this install`,
      });
    } else if (missing.length > 0 || narrow.length > 0) {
      const parts = [
        ...(missing.length > 0 ? [`is missing ${missing.join(", ")}`] : []),
        ...narrow.map((n) => `does not send ${n.tools.join(", ")} to ${n.event}`),
      ];
      checks.push({
        level: "warn",
        name: "Hooks",
        detail: `${file} ${parts.join(" and ")}`,
        fix: `Run \`${again}\` again to write the current hook set`,
      });
    } else if (elsewhere.length > 0) {
      checks.push({
        level: "warn",
        name: "Hooks",
        detail: `${file} runs a different install (${printable(elsewhere[0]!)})`,
        fix: `Run \`${again}\` again if this install is the one you want`,
      });
    } else if (legacy.length > 0) {
      checks.push({
        level: "warn",
        name: "Hooks",
        detail: `${file} runs main.js directly, which fails on every tool call once Concurext moves or is uninstalled`,
        fix: `Run \`${again}\` again to switch to the hook runner, which fails open`,
      });
    } else if (!runsSelf) {
      checks.push({
        level: "fail",
        name: "Hooks",
        detail: `${file}: ${notResolved}`,
        fix: resolveFix,
      });
    } else {
      checks.push({
        level: "ok",
        name: "Hooks",
        detail: `${file} (${source.scope}, ${source.events.size} events)`,
      });
    }
  }

  if (pluginSources.length > 0) {
    const where = printable(pluginSources[0]!.file);
    checks.push(
      runsSelf
        ? { level: "ok", name: "Plugin", detail: `enabled in ${where}, runs ${resolved}` }
        : resolved === null
          ? {
              level: "fail",
              name: "Plugin",
              detail:
                "the Claude Code plugin is enabled but finds no installed `concurext` from here",
              fix: `The plugin needs the command installed: ${INSTALL_HINT}. Then run \`concurext doctor\` once`,
            }
          : { level: "fail", name: "Plugin", detail: notResolved, fix: resolveFix },
    );
  }

  const installs = [
    ...hookSources.map((s) => printable(s.file)),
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

/** A relative CONCUREXT_HOME is ignored (it would split state per directory). Say so. */
export function checkStateDir(homeEnv: string | undefined): Check | null {
  if (!homeEnv || path.isAbsolute(homeEnv)) return null;
  return {
    level: "warn",
    name: "CONCUREXT_HOME",
    detail: `"${printable(homeEnv)}" is not an absolute path, so it is ignored and ~/.concurext is used`,
    fix: "Set CONCUREXT_HOME to an absolute path, or unset it",
  };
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

  const relay = printable(committed.relay);
  const checks: Check[] = [
    {
      level: "ok",
      name: "Team",
      detail: `${committed.members.length} member(s), relay ${relay}`,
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
      detail: `signed in as ${printable(me)}, who is not in the member list on the default branch`,
      fix: `Ask a teammate to run \`concurext team add ${printable(me)}\` and push it`,
    });
  } else {
    checks.push({ level: "ok", name: "Sign-in", detail: `signed in as ${printable(me)}` });
  }
  // The relay address comes from the repo. Contact it only on behalf of a signed-in member,
  // never because someone's repo names a host.
  if (!me || !committed.members.includes(me)) return checks;

  let url: URL;
  try {
    url = new URL(committed.relay);
  } catch {
    checks.push({
      level: "fail",
      name: "Relay",
      detail: `${relay} is not a valid URL`,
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
      checks.push({ level: "ok", name: "Relay", detail: `${relay} answered` });
    } else {
      checks.push({
        level: "warn",
        name: "Relay",
        detail: `${printable(health.href)} answered HTTP ${status}, not a Concurext relay health check`,
        fix: "Check the relay address and any reverse proxy in front of it",
      });
    }
  } catch {
    checks.push({
      level: "fail",
      name: "Relay",
      detail: `${relay} did not answer within ${timeoutMs} ms`,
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
  checks.push(checkRepo(info, origin, deps.home));
  const stateDir = checkStateDir(deps.homeEnv);
  if (stateDir) checks.push(stateDir);

  const root = info?.workspace ?? deps.cwd;
  const files: [string, "user" | "project"][] = [
    [path.join(root, ".claude", "settings.local.json"), "project"],
    [path.join(root, ".claude", "settings.json"), "project"],
    [path.join(deps.home, ".claude", "settings.json"), "user"],
  ];
  const sources = files
    .map(([file, scope]) => readHookSource(file, scope, deps.readText(file)))
    .filter((s): s is HookSource => s !== null);
  const needsRunner = sources.some((s) => s.plugin || s.mains.some(isRunner));
  const resolved = needsRunner ? await deps.resolveMain(deps.cwd, root).catch(() => null) : null;
  const hooks = checkHooks(sources, deps, resolved);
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
  let selfMain = path.join(path.dirname(fileURLToPath(import.meta.url)), "main.js");
  try {
    selfMain = realpathSync.native(selfMain);
  } catch {
    // Keep the unresolved path.
  }
  return {
    nodeVersion: process.versions.node,
    requiredNode: requiredNodeRange(selfMain),
    version: VERSION,
    cwd: process.cwd(),
    home: homedir(),
    selfMain,
    homeEnv: process.env.CONCUREXT_HOME,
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
    resolveMain: async (cwd, projectDir) => {
      // The very file the plugin runs, and that `concurext init` copies.
      const runner = (await import(pathToFileURL(bundledRunnerPath(selfMain)).href)) as {
        resolveConcurextMain(options: {
          env: NodeJS.ProcessEnv;
          cwd: string;
        }): Promise<string | null>;
      };
      return runner.resolveConcurextMain({
        env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
        cwd,
      });
    },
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
