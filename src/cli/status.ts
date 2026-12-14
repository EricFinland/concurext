import path from "node:path";
import type { StatusSnapshot } from "../daemon/engine.js";
import { daemonRequest, readDaemonInfo } from "../daemon/server.js";

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint("1");
const dim = paint("2");
const red = paint("31");
const yellow = paint("33");
const green = paint("32");
const cyan = paint("36");

function ago(now: number, ts: number): string {
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
}

function priorityColor(priority: number): (text: string) => string {
  if (priority === 0) return red;
  if (priority === 1) return yellow;
  return dim;
}

/** Strip anything that could move the cursor or restyle the terminal. */
function plain(text: string): string {
  return text.replace(/\p{Cc}/gu, " ");
}

export function renderStatus(snapshot: StatusSnapshot): string {
  const lines: string[] = [];
  if (snapshot.repos.length === 0) {
    lines.push(dim("No active agent sessions."));
  }
  for (const repo of snapshot.repos) {
    const repoName = path.basename(path.dirname(repo.repo)) || repo.repo;
    lines.push(bold(`${repoName}`) + dim(`  ${repo.sessions.length} active session(s)`));
    for (const s of repo.sessions) {
      const where = s.remote
        ? yellow("teammate")
        : s.label.startsWith("fs:")
          ? dim("no agent hooks, seen through the filesystem")
          : dim("this machine");
      const overhead = s.remote ? "" : ` · ${s.tokensLastHour} tokens injected/h`;
      lines.push(
        `  ${cyan(plain(s.label))} ${dim("on")} ${plain(s.branch)} ${dim("·")} ${where} ${dim(`· seen ${ago(snapshot.now, s.lastSeen)}${overhead}`)}`,
      );
      lines.push(`    ${dim("intent ")} ${s.intent ? plain(s.intent) : dim("(none yet)")}`);
      if (s.leases.length > 0) {
        const shown = s.leases.slice(0, 5).map((l) => plain(l.symbol));
        const more = s.leases.length > 5 ? dim(` +${s.leases.length - 5} more`) : "";
        lines.push(`    ${dim("editing")} ${shown.join(dim(", "))}${more}`);
      }
      if (s.pending > 0)
        lines.push(`    ${dim("queued ")} ${s.pending} notice(s) for its next turn`);
    }
    if (repo.deltas.length > 0) {
      lines.push(`  ${bold("Contract changes not yet merged")}`);
      for (const d of repo.deltas.slice(0, 12)) {
        // Older daemons do not report who made a change.
        const by = d.by ? dim(` by ${plain(d.by)}`) : "";
        const quiet = d.quiet ? dim(" (from a checkout or bulk change, not sent)") : "";
        lines.push(`    ${yellow(d.kind.padEnd(9))} ${plain(d.symbol)}${by}${quiet}`);
        if (d.before) lines.push(`      ${red("-")} ${plain(d.before)}`);
        if (d.after) lines.push(`      ${green("+")} ${plain(d.after)}`);
      }
      if (repo.deltas.length > 12) lines.push(dim(`    +${repo.deltas.length - 12} more`));
    }
    lines.push("");
  }
  const watching = snapshot.watching ?? [];
  if (watching.length > 0) {
    const down = watching.filter((w) => w.state === "unavailable");
    lines.push(
      `${bold("Watching")} ${watching.length} worktree(s) for edits made outside agent tools` +
        (down.length > 0 ? yellow(` (${down.length} could not be watched, see daemon.log)`) : ""),
    );
    lines.push("");
  }
  for (const team of snapshot.teams ?? []) {
    const repoName = path.basename(path.dirname(team.repo)) || team.repo;
    if (team.state === "signed-out") {
      lines.push(
        `${bold("Team")} ${repoName} ${yellow("not signed in")} ${dim("run `concurext login` to share with teammates")}`,
      );
    } else if (team.state === "not-a-member") {
      lines.push(
        `${bold("Team")} ${repoName} ${yellow("not a member")} ${dim(`${plain(team.me ?? "")} is not in concurext.toml on the default branch`)}`,
      );
    } else {
      const state = team.connected ? green("connected") : red("relay unreachable, retrying");
      const peers = team.peers.length > 0 ? team.peers.map(plain).join(", ") : "nobody else online";
      lines.push(
        `${bold("Team")} ${repoName} ${state} ${dim(`as ${plain(team.me ?? "")} · with ${peers} · ${plain(team.relay ?? "")}`)}`,
      );
    }
    lines.push("");
  }
  if (snapshot.deliveries.length > 0) {
    lines.push(bold("Recent notices"));
    for (const d of snapshot.deliveries) {
      const who = d.session.replace(/^([a-z-]+:[^:]{0,8}).*$/, "$1");
      lines.push(
        `  ${dim(ago(snapshot.now, d.ts).padEnd(8))} ${priorityColor(d.priority)(`P${d.priority}`)} ${d.kind.padEnd(16)} ${dim("to")} ${plain(who)} ${dim(`${d.tokens} tok`)}  ${plain(d.summary)}`,
      );
    }
  }
  return lines.join("\n");
}

async function fetchStatus(): Promise<StatusSnapshot | null> {
  const info = await readDaemonInfo();
  if (!info) return null;
  try {
    const res = await daemonRequest(info, "GET", "/v1/status", null, 2000);
    return res.status === 200 ? (JSON.parse(res.body) as StatusSnapshot) : null;
  } catch {
    return null;
  }
}

export async function runStatus(args: string[]): Promise<number> {
  if (args.includes("--json")) {
    const snapshot = await fetchStatus();
    console.log(JSON.stringify(snapshot));
    return snapshot ? 0 : 1;
  }
  if (!args.includes("--watch")) {
    const snapshot = await fetchStatus();
    if (!snapshot) {
      console.log("The Concurext daemon is not running. It starts on the first hook call,");
      console.log("or run `concurext daemon start`.");
      return 1;
    }
    console.log(renderStatus(snapshot));
    return 0;
  }
  for (;;) {
    const snapshot = await fetchStatus();
    const body = snapshot ? renderStatus(snapshot) : dim("Waiting for the Concurext daemon...");
    process.stdout.write(
      `\x1b[2J\x1b[H${bold("concurext")} ${dim("live · ctrl+c to quit")}\n\n${body}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
