import { parse } from "smol-toml";
import { isGithubLogin } from "./github.js";

export const TEAM_FILE = "concurext.toml";

/**
 * The team section of `concurext.toml`. It is committed to the repo, so who can change the
 * member list is exactly who can change the default branch.
 */
export interface Roster {
  /** Random, generated once. Keeps the relay from learning which repo or users this is. */
  id: string;
  /** ws:// or wss:// URL of the relay. */
  relay: string;
  /** GitHub logins, lowercased. */
  members: string[];
}

export function parseRoster(text: string): Roster | null {
  let team: unknown;
  try {
    team = (parse(text) as Record<string, unknown>).team;
  } catch {
    return null;
  }
  if (!team || typeof team !== "object") return null;
  const { id, relay, members } = team as Record<string, unknown>;
  if (typeof id !== "string" || id.length < 16 || id.length > 200) return null;
  if (typeof relay !== "string" || !/^wss?:\/\/[^\s]+$/.test(relay)) return null;
  if (!Array.isArray(members)) return null;
  const logins = members.filter(isGithubLogin).map((m) => m.toLowerCase());
  return { id, relay, members: [...new Set(logins)].slice(0, 500) };
}

function renderSection(roster: Pick<Roster, "id" | "relay"> & { members: string[] }): string {
  const members = roster.members.map((m) => `  ${JSON.stringify(m)},`).join("\n");
  return [
    "[team]",
    "# Who shares agent awareness for this repo. Managed by `concurext team`.",
    "# Changes take effect once this file is on the default branch.",
    `id = ${JSON.stringify(roster.id)}`,
    `relay = ${JSON.stringify(roster.relay)}`,
    members ? `members = [\n${members}\n]` : "members = []",
    "",
  ].join("\n");
}

/**
 * Replace (or add) the `[team]` table in a `concurext.toml`, leaving every other table and
 * comment as it was. Throws if the result would not parse back to what was asked for.
 */
export function writeRoster(
  existing: string,
  roster: Pick<Roster, "id" | "relay"> & { members: string[] },
): string {
  const lines = existing.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*\[team\]\s*(#.*)?$/.test(line));
  let next: string;
  if (start < 0) {
    const head = existing.trimEnd();
    next = `${head ? `${head}\n\n` : ""}${renderSection(roster)}`;
  } else {
    let end = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
    if (end < 0) end = lines.length;
    const before = lines.slice(0, start).join("\n");
    const after = lines.slice(end).join("\n").trimEnd();
    next = `${before ? `${before.trimEnd()}\n\n` : ""}${renderSection(roster)}${after ? `\n${after}\n` : ""}`;
  }
  const check = parseRoster(next);
  const wanted = [...new Set(roster.members.map((m) => m.toLowerCase()))];
  if (!check || check.id !== roster.id || check.relay !== roster.relay) {
    throw new Error(`Could not update ${TEAM_FILE} safely. Edit its [team] table by hand.`);
  }
  if (JSON.stringify(check.members) !== JSON.stringify(wanted)) {
    throw new Error(`Could not update ${TEAM_FILE} safely. Edit its [team] table by hand.`);
  }
  return next;
}
