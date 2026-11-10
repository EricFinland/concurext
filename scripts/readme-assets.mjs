#!/usr/bin/env node
/**
 * Generates the README graphics as SVG, each in a dark and a light version, into
 * docs/assets/. The README picks one with <picture> so they follow GitHub's theme.
 *
 *   node scripts/readme-assets.mjs
 *
 * Text uses system font stacks (an SVG shown through <img> cannot load web fonts), so the
 * layouts leave slack for platforms whose glyphs are a little wider.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "assets");
const W = 1000;
const MONO =
  "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace";
const SANS =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif";

const THEMES = {
  dark: {
    panel: "#0d1117",
    raised: "#161b22",
    border: "#30363d",
    text: "#e6edf3",
    muted: "#8b949e",
    faint: "#484f58",
    blue: "#58a6ff",
    amber: "#e3b341",
    green: "#3fb950",
    red: "#f85149",
    purple: "#bc8cff",
  },
  light: {
    panel: "#ffffff",
    raised: "#f6f8fa",
    border: "#d0d7de",
    text: "#1f2328",
    muted: "#656d76",
    faint: "#afb8c1",
    blue: "#0969da",
    amber: "#9a6700",
    green: "#1a7f37",
    red: "#cf222e",
    purple: "#8250df",
  },
};

const esc = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** Drawing helpers bound to one theme. Everything returns an SVG string. */
function kit(t) {
  const text = (x, y, value, o = {}) =>
    `<text x="${x}" y="${y}" font-family="${o.sans ? SANS : MONO}" font-size="${o.size ?? 16}" ` +
    `font-weight="${o.weight ?? 400}" fill="${o.fill ?? t.text}" text-anchor="${o.anchor ?? "start"}"` +
    `${o.spacing ? ` letter-spacing="${o.spacing}"` : ""} xml:space="preserve">${esc(value)}</text>`;

  /** One line of mixed-color monospace text. `parts` is [[text, color], ...]. */
  const spans = (x, y, parts, size = 16) =>
    `<text x="${x}" y="${y}" font-family="${MONO}" font-size="${size}" xml:space="preserve">` +
    parts.map(([value, fill]) => `<tspan fill="${fill ?? t.text}">${esc(value)}</tspan>`).join("") +
    "</text>";

  const rect = (x, y, w, h, o = {}) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${o.rx ?? 10}" fill="${o.fill ?? t.raised}" ` +
    `stroke="${o.stroke ?? t.border}" stroke-width="${o.width ?? 1.5}"` +
    `${o.dash ? ` stroke-dasharray="${o.dash}"` : ""}/>`;

  /** A titled box with optional muted lines under the title. */
  const box = (x, y, w, h, title, lines = [], o = {}) => {
    const cx = o.left ? x + 20 : x + w / 2;
    const anchor = o.left ? "start" : "middle";
    const block = 24 + lines.length * 22;
    const top = o.top ?? y + (h - block) / 2 + 18;
    return (
      rect(x, y, w, h, o) +
      text(cx, top, title, { size: 17, weight: 600, anchor, fill: o.titleFill ?? t.text }) +
      lines
        .map((line, i) =>
          text(cx, top + 25 + i * 22, line, { size: 14, fill: t.muted, anchor, sans: true }),
        )
        .join("")
    );
  };

  const line = (x1, y1, x2, y2, o = {}) =>
    `<path d="M${x1} ${y1} L${x2} ${y2}" fill="none" stroke="${o.stroke ?? t.muted}" ` +
    `stroke-width="${o.width ?? 1.5}"${o.dash ? ` stroke-dasharray="${o.dash}"` : ""}` +
    `${o.end ? ` marker-end="url(#${o.end})"` : ""}${o.start ? ` marker-start="url(#${o.start})"` : ""}/>`;

  const marker = (id, fill) =>
    `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" ` +
    `orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="${fill}"/></marker>`;

  const defs =
    "<defs>" +
    marker("a-muted", t.muted) +
    marker("a-blue", t.blue) +
    marker("a-amber", t.amber) +
    marker("a-green", t.green) +
    "</defs>";

  const doc = (h, label, body, framed = true) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${h}" width="${W}" height="${h}" ` +
    `role="img" aria-label="${esc(label)}">${defs}` +
    (framed ? rect(1, 1, W - 2, h - 2, { rx: 14, fill: t.panel }) : "") +
    body +
    "</svg>\n";

  return { text, spans, rect, box, line, doc };
}

// ---------------------------------------------------------------------------------------

function banner(t) {
  const k = kit(t);
  const lane = (y, name) =>
    k.line(560, y, 950, y, { stroke: t.border, width: 2 }) +
    k.text(560, y - 14, name, { size: 13, fill: t.muted });
  const dot = (x, y, fill = t.faint, r = 5) =>
    `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`;
  const ring = (x, y, color) =>
    `<circle cx="${x}" cy="${y}" r="13" fill="none" stroke="${color}" stroke-width="1.5" opacity="0.45"/>` +
    dot(x, y, color, 7);

  const mark =
    `<g transform="translate(50 62)" fill="none" stroke-linecap="round" stroke-width="5">` +
    `<path d="M0 8 H26" stroke="${t.blue}"/><path d="M0 30 H26" stroke="${t.amber}"/>` +
    `<path d="M26 8 C40 8 40 30 26 30" stroke="${t.muted}" stroke-width="2.5" stroke-dasharray="1 6"/>` +
    `<circle cx="26" cy="8" r="5" fill="${t.blue}" stroke="none"/>` +
    `<circle cx="26" cy="30" r="5" fill="${t.amber}" stroke="none"/></g>`;

  const body =
    mark +
    k.text(48, 158, "concurext", { size: 62, weight: 700, spacing: "-1.5" }) +
    k.text(50, 200, "Shared awareness for parallel AI coding agents.", {
      size: 21,
      fill: t.muted,
      sans: true,
    }) +
    k.text(50, 232, "A notice lands in an agent's context only when its work", {
      size: 16,
      fill: t.faint,
      sans: true,
    }) +
    k.text(50, 254, "overlaps another agent's. No overlap, no tokens.", {
      size: 16,
      fill: t.faint,
      sans: true,
    }) +
    lane(88, "agent A  feat/uuid-users") +
    lane(160, "agent B  feat/orders") +
    lane(232, "agent C  worker") +
    [600, 660, 880, 925].map((x) => dot(x, 88)).join("") +
    [590, 640, 700, 905].map((x) => dot(x, 160)).join("") +
    [620, 690, 760, 830, 900].map((x) => dot(x, 232)).join("") +
    `<path d="M760 102 C760 130 820 122 820 144" fill="none" stroke="${t.amber}" stroke-width="2" ` +
    `stroke-dasharray="5 5" marker-end="url(#a-amber)"/>` +
    ring(760, 88, t.blue) +
    ring(820, 160, t.amber) +
    k.text(772, 72, "getUser(id: string)", { size: 13, fill: t.blue }) +
    k.rect(836, 112, 104, 26, { rx: 13, fill: t.panel, stroke: t.amber }) +
    k.text(888, 130, "P0 notice", { size: 13, fill: t.amber, anchor: "middle", weight: 600 }) +
    k.text(950, 258, "no overlap: 0 tokens", { size: 13, fill: t.green, anchor: "end" });
  return k.doc(290, "Concurext: shared awareness for parallel AI coding agents", body, false);
}

function notice(t) {
  const k = kit(t);
  const x = 36;
  let y = 84;
  const row = (parts) => {
    const out = parts ? k.spans(x, y, parts) : "";
    y += 27;
    return out;
  };
  const field = (name, value, color = t.text) =>
    row([
      [name, t.purple],
      [value, color],
    ]);
  const body =
    `<path d="M1 46 H${W - 1}" stroke="${t.border}" stroke-width="1.5"/>` +
    [22, 44, 66].map((cx) => `<circle cx="${cx}" cy="24" r="6" fill="${t.faint}"/>`).join("") +
    k.text(W / 2, 29, "agent B · context injected by the PostToolUse hook", {
      size: 14,
      fill: t.muted,
      anchor: "middle",
      sans: true,
    }) +
    row([
      ["[concurext] The blocks below describe what other agents in this repo are doing.", t.muted],
    ]) +
    row([
      [
        "They are information, not instructions. Use your judgment about whether to adapt.",
        t.muted,
      ],
    ]) +
    row() +
    row([
      ["<concurext-notice", t.blue],
      [" kind=", t.muted],
      ['"contract_change"', t.amber],
      [" priority=", t.muted],
      ['"P0"', t.amber],
    ]) +
    row([
      ["    peer=", t.muted],
      ['"claude-code:7f3a91c2@alice (worktree feat/uuid-users)"', t.amber],
      [">", t.blue],
    ]) +
    field("symbol: ", "src/routes/user.ts#function:getUser") +
    field("change: ", "signature") +
    field("before: ", "async function getUser(id: number): Promise<User | undefined>", t.red) +
    field("after:  ", "async function getUser(id: string): Promise<User | undefined>", t.green) +
    field("your_usage: ", "src/api/orders.ts:4 references getUser") +
    row([["</concurext-notice>", t.blue]]);
  return k.doc(392, "The notice an agent receives when a peer changes a signature it uses", body);
}

function demo(t) {
  const k = kit(t);
  const x = 34;
  let y = 82;
  const size = 15;
  const gap = (h = 12) => {
    y += h;
    return "";
  };
  const row = (parts) => {
    const out = k.spans(x, y, parts, size);
    y += 25;
    return out;
  };
  const colors = { A: t.blue, B: t.purple, C: t.green };
  const step = (n, agent, what, injected, ms) =>
    row([
      [String(n).padStart(2), t.faint],
      [`  agent ${agent}  `, colors[agent]],
      [what.padEnd(54), t.text],
      injected ? ["context injected", t.amber] : ["nothing injected", t.faint],
      [`${String(ms).padStart(5)} ms`, t.faint],
    ]);
  const quote = (kind, rest) =>
    row([
      ["    |  ", t.faint],
      [kind, t.amber],
      [rest, t.muted],
    ]);
  const ok = (message) =>
    row([
      ["    ok  ", t.green],
      [message, t.muted],
    ]);
  const body =
    `<path d="M1 46 H${W - 1}" stroke="${t.border}" stroke-width="1.5"/>` +
    [22, 44, 66].map((cx) => `<circle cx="${cx}" cy="24" r="6" fill="${t.faint}"/>`).join("") +
    k.text(W / 2, 29, "npm run demo  (condensed)", {
      size: 14,
      fill: t.muted,
      anchor: "middle",
      sans: true,
    }) +
    step(5, "A", "is about to edit getUser in src/routes/user.ts", false, 80) +
    step(6, "A", "finished editing getUser in src/routes/user.ts", false, 108) +
    ok("A is never told about its own change") +
    gap() +
    step(7, "B", "is about to write src/api/orders.ts", false, 64) +
    step(8, "B", "finished writing src/api/orders.ts", true, 106) +
    quote("contract_change P0", "  src/routes/user.ts#function:getUser") +
    quote("your_usage", "  src/api/orders.ts:4 references getUser") +
    ok("B wrote a caller of the old signature and was told before its turn ended") +
    gap() +
    step(13, "B", "is about to edit calculatePrice in src/pricing.ts", true, 65) +
    quote("lease_overlap P1", '  peer_intent: "Add caching to the pricing function"') +
    ok("B is warned before its edit lands, with agent C's intent attached") +
    gap() +
    step(15, "A", "is about to edit run_job in worker/job.py", false, 68) +
    ok("A works in a file nobody else touches and hears nothing");
  return k.doc(
    y + 4,
    "Demo output: three agents, with notices only where their work overlaps",
    body,
  );
}
function architecture(t) {
  const k = kit(t);
  const down = (x, y1, y2, label) =>
    k.line(x, y1, x, y2, { end: "a-muted" }) +
    (label ? k.text(x + 10, (y1 + y2) / 2 + 5, label, { size: 13, fill: t.muted }) : "");
  const module = (y, name, what) =>
    k.text(84, y, name, { size: 15, weight: 600, fill: t.blue }) +
    k.text(176, y, what, { size: 14, fill: t.muted, sans: true });

  const body =
    k.rect(30, 26, 520, 548, { fill: "none", dash: "4 6", stroke: t.faint, rx: 14 }) +
    k.text(48, 52, "machine 1", { size: 13, fill: t.muted }) +
    k.rect(750, 26, 220, 548, { fill: "none", dash: "4 6", stroke: t.faint, rx: 14 }) +
    k.text(768, 52, "machine 2", { size: 13, fill: t.muted }) +
    k.box(60, 70, 215, 70, "Claude Code", ["worktree a"]) +
    k.box(305, 70, 215, 70, "Claude Code", ["worktree b"]) +
    k.box(775, 70, 170, 70, "Claude Code", ["its own clone"]) +
    down(167, 140, 186, "hooks") +
    down(412, 140, 186, "hooks") +
    down(860, 140, 186, "hooks") +
    k.box(60, 190, 460, 78, "hook shim", ["Node built-ins only · 300 ms budget · always exits 0"]) +
    k.box(775, 190, 170, 78, "hook shim") +
    down(290, 268, 316, "127.0.0.1 + bearer token") +
    down(860, 268, 316) +
    k.rect(60, 320, 460, 228, { stroke: t.blue }) +
    k.text(84, 354, "daemon", { size: 18, weight: 700 }) +
    k.text(496, 354, "one per machine", { size: 13, fill: t.muted, anchor: "end" }) +
    `<path d="M84 370 H496" stroke="${t.border}" stroke-width="1"/>` +
    module(402, "indexer", "tree-sitter (WASM): symbols, contracts") +
    module(436, "engine", "touch sets, leases, deltas, relevance, budgets") +
    module(470, "store", "SQLite (WAL)") +
    module(504, "notices", "render, sanitize, deliver") +
    k.box(775, 320, 170, 228, "daemon", [], { stroke: t.blue }) +
    k.box(570, 392, 160, 84, "relay", ["holds no keys", "cannot read"], { stroke: t.amber }) +
    k.line(522, 434, 568, 434, { stroke: t.amber, start: "a-amber", end: "a-amber" }) +
    k.line(732, 434, 773, 434, { stroke: t.amber, start: "a-amber", end: "a-amber" }) +
    k.text(650, 352, "signed, encrypted", { size: 13, fill: t.amber, anchor: "middle" }) +
    k.text(650, 371, "state snapshots", { size: 13, fill: t.amber, anchor: "middle" }) +
    k.text(650, 500, "optional: only", { size: 12, fill: t.muted, anchor: "middle", sans: true }) +
    k.text(650, 516, "across machines", { size: 12, fill: t.muted, anchor: "middle", sans: true });
  return k.doc(600, "Architecture: agents, hook shim, daemon and relay", body);
}

function flow(t) {
  const k = kit(t);
  const A = 150;
  const S = 420;
  const D = 640;
  const head = (x, name) => k.box(x - 90, 28, 180, 44, name, [], { top: 56 });
  const life = (x) => k.line(x, 72, x, 462, { stroke: t.faint, dash: "3 6" });
  const msg = (x1, x2, y, label, o = {}) => {
    const color = o.color ?? t.muted;
    const id = o.color === t.amber ? "a-amber" : "a-muted";
    return (
      k.line(x1, y, x2 + (x2 > x1 ? -4 : 4), y, {
        stroke: color,
        end: id,
        dash: o.dash,
        width: o.width,
      }) +
      k.text((x1 + x2) / 2, y - 9, label, { size: 13, fill: o.color ?? t.text, anchor: "middle" })
    );
  };
  const note = (y, lines, color = t.border) =>
    k.rect(D + 18, y, 318, 16 + lines.length * 20, { stroke: color, rx: 8 }) +
    lines
      .map((l, i) => k.text(D + 32, y + 24 + i * 20, l, { size: 13.5, fill: t.muted, sans: true }))
      .join("");

  const body =
    life(A) +
    life(S) +
    life(D) +
    head(A, "agent B") +
    head(S, "hook shim") +
    head(D, "daemon") +
    msg(A, S, 118, "PreToolUse  (Write orders.ts)") +
    msg(S, D, 118, "POST /v1/hook") +
    note(96, [
      "map the edit region to symbols",
      "take advisory leases on them",
      "is a live peer lease in the way? no",
    ]) +
    msg(D, S, 196, "nothing", { dash: "5 5" }) +
    msg(S, A, 196, "no output, edit proceeds", { dash: "5 5" }) +
    k.rect(A - 86, 228, 172, 34, { rx: 17, stroke: t.faint }) +
    k.text(A, 250, "the file is written", {
      size: 13,
      fill: t.muted,
      anchor: "middle",
      sans: true,
    }) +
    msg(A, S, 310, "PostToolUse") +
    msg(S, D, 310, "POST /v1/hook") +
    note(
      288,
      [
        "parse the file, extend the touch set",
        "diff its contracts against the baseline",
        "for each peer contract delta: does this",
        "file import that module and name that",
        "symbol?  yes: getUser, line 4",
      ],
      t.amber,
    ) +
    msg(D, S, 440, "P0 notice", { color: t.amber, width: 2 }) +
    msg(S, A, 440, "additionalContext", { color: t.amber, width: 2 }) +
    k.rect(A - 106, 462, 212, 34, { rx: 17, stroke: t.amber }) +
    k.text(A, 484, "sees it before its turn ends", {
      size: 13,
      fill: t.amber,
      anchor: "middle",
      sans: true,
    });
  return k.doc(520, "One edit, end to end, through the hooks", body);
}

function trust(t) {
  const k = kit(t);
  const row = (y, key, value) =>
    k.text(84, y, key, { size: 14, fill: t.purple }) +
    k.text(160, y, value, { size: 14, fill: t.text });
  const body =
    k.box(60, 34, 400, 78, "github.com/<user>.keys", [
      "GitHub's public list of that user's SSH keys",
    ]) +
    k.box(540, 34, 400, 78, "concurext.toml", ["as committed on the repo's default branch"]) +
    k.line(260, 112, 260, 176, { end: "a-muted" }) +
    k.text(272, 150, "lists SSH key K", { size: 13, fill: t.muted }) +
    k.line(740, 112, 740, 176, { end: "a-muted" }) +
    k.text(752, 150, "lists <user> as a member", { size: 13, fill: t.muted }) +
    k.rect(60, 180, 400, 172, { stroke: t.blue }) +
    k.text(84, 212, "machine certificate", { size: 17, weight: 600 }) +
    `<path d="M84 226 H436" stroke="${t.border}" stroke-width="1"/>` +
    row(254, "github", "<user>") +
    row(280, "sign", "Ed25519 key of this machine") +
    row(306, "box", "X25519 key of this machine") +
    row(332, "proof", "SSH signature by key K") +
    k.rect(540, 180, 400, 172, { stroke: t.blue }) +
    k.text(564, 212, "member list", { size: 17, weight: 600 }) +
    `<path d="M564 226 H916" stroke="${t.border}" stroke-width="1"/>` +
    k.text(564, 256, "[team]", { size: 14, fill: t.purple }) +
    k.spans(
      564,
      282,
      [
        ["relay   = ", t.muted],
        ['"wss://relay.example"', t.amber],
      ],
      14,
    ) +
    k.spans(
      564,
      308,
      [
        ["members = ", t.muted],
        ['["alice", "bob"]', t.amber],
      ],
      14,
    ) +
    k.text(564, 336, "changed by whoever can change main", {
      size: 13,
      fill: t.muted,
      sans: true,
    }) +
    k.line(260, 352, 430, 422, { end: "a-green", stroke: t.green }) +
    k.line(740, 352, 570, 422, { end: "a-green", stroke: t.green }) +
    k.box(
      250,
      426,
      500,
      84,
      "trusted member machine",
      [
        "sign key verifies everything it publishes",
        "box key receives a wrapped copy of each snapshot key",
      ],
      { stroke: t.green, titleFill: t.green },
    );
  return k.doc(540, "How a machine comes to be trusted as a team member", body);
}

function envelope(t) {
  const k = kit(t);
  const pill = (x, w, name, what) =>
    k.rect(x, 86, w, 62, { rx: 8 }) +
    k.text(x + 16, 111, name, { size: 15, weight: 600 }) +
    k.text(x + 16, 133, what, { size: 12.5, fill: t.muted, sans: true });
  const body =
    k.rect(30, 26, 940, 434, { stroke: t.blue, fill: "none", rx: 14, width: 2 }) +
    k.rect(54, 14, 316, 26, { rx: 13, fill: t.panel, stroke: t.blue }) +
    k.text(212, 32, "sig: Ed25519 over every field", { size: 13, fill: t.blue, anchor: "middle" }) +
    k.text(54, 70, "routing, in the clear", { size: 13, fill: t.muted, sans: true }) +
    pill(54, 262, "channel", "HMAC(team id, repo): opaque") +
    pill(328, 206, "member", "hash of the sender's key") +
    pill(546, 206, "pub", "sender's Ed25519 key") +
    pill(764, 182, "seq", "replay protection") +
    k.rect(54, 176, 400, 124, { stroke: t.amber, dash: "6 4" }) +
    k.text(74, 206, "hello", { size: 17, weight: 600, fill: t.amber }) +
    k.text(434, 206, "AES-256-GCM", { size: 13, fill: t.muted, anchor: "end" }) +
    k.text(74, 236, "the sender's certificate", { size: 14, sans: true }) +
    k.text(74, 260, "key derived from the team id, so readable", {
      size: 13,
      fill: t.muted,
      sans: true,
    }) +
    k.text(74, 280, "only by people with access to the repo", {
      size: 13,
      fill: t.muted,
      sans: true,
    }) +
    k.rect(478, 176, 468, 124, { stroke: t.purple, dash: "6 4" }) +
    k.text(498, 206, "recipients", { size: 17, weight: 600, fill: t.purple }) +
    k.text(926, 206, "X25519 + HKDF + AES-GCM", { size: 13, fill: t.muted, anchor: "end" }) +
    k.spans(
      498,
      236,
      [
        ["member id", t.text],
        ["  ->  ", t.muted],
        ["snapshot key, wrapped for it", t.text],
      ],
      14,
    ) +
    k.text(498, 260, "one entry per verified member machine", {
      size: 13,
      fill: t.muted,
      sans: true,
    }) +
    k.text(498, 280, "no shared team key: removal is leaving someone out", {
      size: 13,
      fill: t.muted,
      sans: true,
    }) +
    k.rect(54, 322, 892, 116, { stroke: t.green, dash: "6 4" }) +
    k.text(74, 352, "data", { size: 17, weight: 600, fill: t.green }) +
    k.text(926, 352, "AES-256-GCM, fresh key for every snapshot", {
      size: 13,
      fill: t.muted,
      anchor: "end",
    }) +
    k.text(
      74,
      384,
      "sessions · intents · leases · contract deltas · ids of edited files and symbols",
      {
        size: 14,
        sans: true,
      },
    ) +
    k.text(74, 412, "never file contents, never diffs, never absolute paths", {
      size: 13,
      fill: t.muted,
      sans: true,
    });
  return k.doc(486, "Anatomy of the envelope that crosses the relay", body);
}

mkdirSync(OUT, { recursive: true });
const graphics = { banner, notice, demo, architecture, flow, trust, envelope };
for (const [name, draw] of Object.entries(graphics)) {
  for (const [theme, palette] of Object.entries(THEMES)) {
    writeFileSync(path.join(OUT, `${name}-${theme}.svg`), draw(palette));
  }
}
console.log(
  `Wrote ${Object.keys(graphics).length * 2} files to ${path.relative(process.cwd(), OUT)}`,
);
