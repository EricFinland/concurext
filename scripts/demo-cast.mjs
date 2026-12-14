#!/usr/bin/env node
/**
 * The animated terminal recording of `npm run demo` at the top of the README, as two SVGs
 * (dark and light) in docs/assets/.
 *
 *   node scripts/demo-cast.mjs             render the SVGs from docs/assets/demo-cast.json
 *   node scripts/demo-cast.mjs --capture   run the demo again, save its curated output, render
 *
 * Capture runs the real demo (the real shim and daemon, building first if dist/ is stale)
 * and records each stdout line with the time it arrived. Curation only drops lines and blank
 * runs: it never edits or adds one, and the order and timestamps stay real. Rendering is
 * deterministic: the same demo-cast.json always gives the same SVGs.
 *
 * The demo itself runs in about six seconds, too fast to read, so playback stretches the real
 * gaps between lines and pauses after each notice. The hook timings printed on each line are
 * the real ones.
 *
 * The animation is CSS keyframes only (GitHub strips scripts from SVGs shown as images). The
 * styles without animation are the final frame, which is what prefers-reduced-motion shows.
 */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "docs", "assets");
const CAST = path.join(OUT, "demo-cast.json");
const COMMAND = "npm run demo";

// Same palette as scripts/readme-assets.mjs, so the recording sits well next to the other graphics.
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
const MONO =
  "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace";
const SANS =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif";

/** Playback pacing, in milliseconds. */
const PACE = {
  typeStart: 700, // the prompt sits empty this long before typing starts
  perChar: 70,
  afterEnter: 450,
  stretch: 1.8, // real gaps between lines are stretched by this much...
  minGap: 250, // ...and clamped to this range
  maxGap: 700,
  burst: 30, // lines the demo printed together still appear one after another
  beforeHeading: 450,
  holds: [
    [/<\/concurext-notice>$/, 2800],
    [/<\/concurext-board>$/, 1200],
    [/^ {6}ok /, 600],
  ],
  finalPrompt: 700,
  endHold: 4500,
  fade: 700,
};

/** Layout. */
const W = 1000;
const PAD_X = 22;
const TITLE_H = 46;
const ROWS = 24;
const EM = 0.602; // advance width of one monospace glyph, in em

// ---------------------------------------------------------------------------------------
// Capture

function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(full) : statSync(full).mtimeMs);
  }
  return newest;
}

function buildIfStale() {
  const main = path.join(ROOT, "dist", "cli", "main.js");
  if (existsSync(main) && statSync(main).mtimeMs >= newestMtime(path.join(ROOT, "src"))) return;
  console.log("dist/ is missing or stale, building first");
  const built = spawnSync("npm", ["run", "build"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (built.status !== 0) throw new Error("npm run build failed");
}

async function runDemo() {
  const home = mkdtempSync(path.join(tmpdir(), "concurext-cast-"));
  try {
    const child = spawn(process.execPath, [path.join(ROOT, "scripts", "demo.mjs")], {
      cwd: ROOT,
      env: { ...process.env, CONCUREXT_HOME: home, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const closed = once(child, "close");
    const started = performance.now();
    const raw = [];
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      raw.push({ t: Math.round(performance.now() - started), text: line.replace(/\r$/, "") });
    }
    const [code] = await closed;
    if (code !== 0) throw new Error(`the demo exited ${code}`);
    return raw;
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const CONTEXT = /^ {6}\| ?(.*)$/;
const isHeading = (text) =>
  /^\d\. /.test(text) || text === "What a human sees: concurext status" || text === "Overhead";

/**
 * Picks the lines worth showing. Lines are kept or dropped whole, never edited:
 *  - the "[concurext] ..." preamble is shown once, on the first injection
 *  - the empty lines inside injected context are dropped
 *  - only the first board is shown (agent C's board repeats what the viewer already saw)
 *  - of `concurext status`, only the "Recent notices" table is kept
 *  - the overhead summary keeps the call and token counts (per-call timings are on every line)
 *  - blank lines are collapsed, and dropped after a heading or after lines that were dropped
 */
function curate(raw) {
  const kept = [];
  let injections = 0;
  let boards = 0;
  let keepBlock = true;
  let section = "";
  let inRecent = false;
  let previous = null;
  let lastKept = false;
  for (const line of raw) {
    const { text } = line;
    if (isHeading(text)) section = text;
    const context = CONTEXT.exec(text);
    let keep = true;
    if (context) {
      const inner = context[1] ?? "";
      if (inner.startsWith("[concurext]")) injections++;
      if (inner.startsWith("<concurext-board")) keepBlock = ++boards === 1;
      if (inner.startsWith("<concurext-notice")) keepBlock = true;
      if (inner === "") keep = false;
      else if (inner.startsWith("[concurext]") || inner.startsWith("They are information")) {
        keep = injections === 1;
      } else keep = keepBlock;
    } else if (section === "What a human sees: concurext status" && text !== section) {
      if (text === "Recent notices") inRecent = true;
      else if (text.trim() === "") inRecent = false;
      keep = inRecent || text.trim() === "";
    } else if (section === "Overhead") {
      keep = !text.includes("hook latency");
    }
    if (!keep) {
      lastKept = false;
      continue;
    }
    if (text.trim() === "") {
      const after = previous?.text ?? "";
      const pointless = !lastKept || after.trim() === "" || isHeading(after);
      lastKept = !pointless;
      if (pointless) continue;
    }
    lastKept = true;
    kept.push(line);
    previous = line;
  }
  while (kept.length && kept[kept.length - 1].text.trim() === "") kept.pop();

  const required = [
    /agent A {2}starts a session/,
    /agent B {2}starts a session {2,}context injected/,
    /agent C {2}starts a session/,
    /agent A {2}finished editing getUser/,
    /<concurext-notice kind="contract_change" priority="P0"/,
    /after: {2}async function getUser\(id: string\)/,
    /<concurext-notice kind="lease_overlap" priority="P1"/,
    /A works in a file nobody else touches and hears nothing/,
    /tokens injected {3}agent A: 0/,
  ];
  for (const pattern of required) {
    if (!kept.some((line) => pattern.test(line.text))) {
      throw new Error(
        `curated output is missing a line matching ${pattern}: has the demo changed?`,
      );
    }
  }
  return kept;
}

async function capture() {
  buildIfStale();
  const raw = await runDemo();
  const lines = curate(raw);
  const cast = {
    command: COMMAND,
    note: "Curated from one real run of scripts/demo.mjs. t is milliseconds since the demo started. Regenerate with: npm run readme:demo -- --capture",
    rawLines: raw.length,
    rawDurationMs: raw[raw.length - 1]?.t ?? 0,
    lines,
  };
  const body = cast.lines.map((line) => `    ${JSON.stringify(line)}`).join(",\n");
  const head = JSON.stringify({ ...cast, lines: [] }, null, 2).replace(/\[\]\n\}$/, "");
  writeFileSync(CAST, `${head}[\n${body}\n  ]\n}\n`);
  console.log(`Captured ${raw.length} lines, kept ${lines.length}`);
}

// ---------------------------------------------------------------------------------------
// Playback timing

function schedule(lines) {
  const typed = [];
  let now = PACE.typeStart;
  for (let i = 1; i <= COMMAND.length; i++) {
    typed.push(now);
    now += PACE.perChar;
  }
  const enter = now + 250;
  now += PACE.afterEnter;
  const at = [];
  lines.forEach((line, i) => {
    if (i > 0) {
      const prev = lines[i - 1];
      const gap = line.t - prev.t;
      now +=
        gap < 50 ? PACE.burst : Math.min(PACE.maxGap, Math.max(PACE.minGap, gap * PACE.stretch));
      for (const [pattern, hold] of PACE.holds) if (pattern.test(prev.text)) now += hold;
      if (isHeading(line.text)) now += PACE.beforeHeading;
    }
    at.push(Math.round(now));
  });
  const prompt = Math.round(now + PACE.finalPrompt);
  const fadeStart = prompt + PACE.endHold;
  return { typed, enter, at, prompt, fadeStart, total: fadeStart + PACE.fade };
}

// ---------------------------------------------------------------------------------------
// Coloring. Each function splits a line into [text, class] parts that join back to the line.

const AGENT = { A: "a", B: "b", C: "c" };

function tagParts(inner) {
  const parts = [];
  const open = /^(<\/?concurext-[\w-]+)(.*?)(>?)$/.exec(inner);
  if (!open) return [[inner, "t"]];
  parts.push([open[1], "bl"]);
  const attrs = open[2] ?? "";
  let last = 0;
  for (const m of attrs.matchAll(/( [\w_]+=)("[^"]*")/g)) {
    if (m.index > last) parts.push([attrs.slice(last, m.index), "m"]);
    parts.push([m[1], "m"], [m[2], "am"]);
    last = m.index + m[0].length;
  }
  if (last < attrs.length) parts.push([attrs.slice(last), "m"]);
  parts.push([open[3] ?? "", "bl"]);
  return parts;
}

function contextParts(inner) {
  if (inner.startsWith("[concurext]") || inner.startsWith("They are information")) {
    return [[inner, "m"]];
  }
  if (inner.startsWith("<")) return tagParts(inner);
  const field = /^([\w_]+:)(\s*)(.*)$/.exec(inner);
  if (!field) return [[inner, "t"]];
  const value = { before: "rd", after: "gr" }[field[1].slice(0, -1)] ?? "t";
  return [
    [field[1], "pu"],
    [field[2], "t"],
    [field[3], value],
  ];
}

function parts(text) {
  let m =
    /^(\s*\d+)(\s+)(agent ([ABC]))(\s+)(.*?)(\s*)(context injected|nothing injected)(\s+\d+ ms)$/.exec(
      text,
    );
  if (m) {
    return [
      [m[1], "f"],
      [m[2], "t"],
      [m[3], AGENT[m[4]]],
      [m[5], "t"],
      [m[6], "t"],
      [m[7], "t"],
      [m[8], m[8] === "context injected" ? "am" : "m"],
      [m[9], "f"],
    ];
  }
  m = CONTEXT.exec(text);
  if (m) {
    const pipe = text.slice(0, text.length - (m[1] ?? "").length);
    return [[pipe, "f"], ...contextParts(m[1] ?? "")];
  }
  m = /^( {6})(ok)( .*)$/.exec(text);
  if (m) {
    return [
      [m[1], "t"],
      [m[2], "gr"],
      [m[3], "m"],
    ];
  }
  if (text === "Concurext demo" || isHeading(text)) return [[text, "h"]];
  if (text.startsWith("Three agents") || text.startsWith("through the real shim")) {
    return [[text, "m"]];
  }
  m = /^(\s+\S+ ago\s+)(P\d)(\s+)(\S+)(.*)$/.exec(text);
  if (m) {
    return [
      [m[1], "m"],
      [m[2], "am"],
      [m[3], "t"],
      [m[4], "t"],
      [m[5], "m"],
    ];
  }
  m = /^(\s+tokens injected\s+)(agent ([ABC]))(: )(\d+)$/.exec(text);
  if (m) {
    return [
      [m[1], "m"],
      [m[2], AGENT[m[3]]],
      [m[4], "m"],
      [m[5], m[5] === "0" ? "gr" : "t"],
    ];
  }
  m = /^(\s+hook calls\s+)(.*)$/.exec(text);
  if (m) {
    return [
      [m[1], "m"],
      [m[2], "t"],
    ];
  }
  return [[text, "t"]];
}

// ---------------------------------------------------------------------------------------
// SVG

const esc = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const pct = (ms, total) => `${((ms / total) * 100).toFixed(3)}%`;
const px = (n) => Number(n.toFixed(2));

function render(cast, t) {
  const { lines } = cast;
  const time = schedule(lines);
  const total = time.total;
  const longest = Math.max(...lines.map((line) => line.text.length), 2 + COMMAND.length);
  const size = Math.min(14, Math.floor(((W - 2 * PAD_X) / (longest * EM)) * 10) / 10);
  const cw = size * EM;
  const lh = Math.round(size * 1.5);
  const bodyTop = TITLE_H + 12;
  const bodyH = ROWS * lh;
  const H = bodyTop + bodyH + 14;
  const rowY = (row) => px(bodyTop + row * lh + size);

  // Row 0 is the prompt, output starts on row 1, and a fresh prompt follows the last line.
  const finalRow = lines.length + 1;
  const scrollFor = (row) => Math.max(0, row - ROWS + 1) * lh;

  const css = [];
  const keyframes = new Map(); // time -> class, so lines that appear together share one
  const appear = (ms) => {
    let name = keyframes.get(ms);
    if (!name) {
      name = `k${keyframes.size}`;
      keyframes.set(ms, name);
      css.push(
        `.${name}{animation-name:${name}}@keyframes ${name}{0%{opacity:0}${pct(ms, total)}{opacity:1}}`,
      );
    }
    return name;
  };

  // textLength pins every line to the grid, whatever monospace font the viewer has.
  const text = (row, value, ms) => {
    if (value.trim() === "") return "";
    const split = parts(value).filter(([s]) => s.length);
    if (split.map(([s]) => s).join("") !== value) {
      throw new Error(`coloring changed a line: ${value}`);
    }
    const spans = split.map(([s, c]) => `<tspan class="${c}">${esc(s)}</tspan>`).join("");
    return (
      `<text x="${PAD_X}" y="${rowY(row)}" textLength="${px(value.length * cw)}" ` +
      `lengthAdjust="spacing" class="l ${appear(ms)}">${spans}</text>`
    );
  };

  // The command being typed: a cover in the panel color steps right one glyph at a time.
  const cmdX = PAD_X + 2 * cw;
  const prompt = (row) => `<text x="${PAD_X}" y="${rowY(row)}"><tspan class="gr">$</tspan></text>`;
  const cursor = (x, row, wrap) =>
    `<g class="${wrap}"><rect class="blink" x="${px(x)}" y="${px(rowY(row) - size * 0.82)}" ` +
    `width="${px(cw)}" height="${px(size * 1.05)}" fill="${t.text}"/></g>`;
  const coverSteps = time.typed
    .map((ms, i) => `${pct(ms + PACE.perChar, total)}{transform:translateX(${px((i + 1) * cw)}px)}`)
    .join("");
  css.push(
    `.cv{transform:translateX(${px(COMMAND.length * cw)}px);animation:cv ${total}ms step-end infinite}` +
      `@keyframes cv{0%{transform:translateX(0)}${coverSteps}}`,
    `.cvis{opacity:0;animation:cvis ${total}ms step-end infinite}` +
      `@keyframes cvis{0%{opacity:1}${pct(time.enter, total)}{opacity:0}}`,
    `.fvis{animation:fvis ${total}ms step-end infinite}` +
      `@keyframes fvis{0%{opacity:0}${pct(time.prompt, total)}{opacity:1}}`,
  );

  // Scrolling: the whole body moves up a row whenever output reaches the bottom.
  const scrolls = [];
  let shift = 0;
  const rowTimes = [...time.at.map((ms, i) => [i + 1, ms]), [finalRow, time.prompt]];
  for (const [row, ms] of rowTimes) {
    const next = scrollFor(row);
    if (next !== shift) {
      scrolls.push(`${pct(ms, total)}{transform:translateY(${-next}px)}`);
      shift = next;
    }
  }
  css.push(
    `.s{transform:translateY(${-shift}px);animation:s ${total}ms step-end infinite}` +
      `@keyframes s{0%{transform:translateY(0)}${scrolls.join("")}}`,
    `.fd{animation:fd ${total}ms linear infinite}` +
      `@keyframes fd{0%,${pct(time.fadeStart, total)}{opacity:1}100%{opacity:0}}`,
  );

  const body = [
    prompt(0),
    `<text x="${px(cmdX)}" y="${rowY(0)}" textLength="${px(COMMAND.length * cw)}" ` +
      `lengthAdjust="spacing" class="t">${esc(COMMAND)}</text>`,
    `<g class="cv"><rect x="${px(cmdX)}" y="${px(rowY(0) - size)}" ` +
      `width="${px((COMMAND.length + 2) * cw)}" height="${lh}" fill="${t.panel}"/>` +
      `${cursor(cmdX, 0, "cvis")}</g>`,
    ...lines.map((line, i) => text(i + 1, line.text, time.at[i])),
    `<g class="l ${appear(time.prompt)}">${prompt(finalRow)}</g>`,
    cursor(cmdX, finalRow, "fvis"),
  ].join("\n");

  const style = [
    `text{font-family:${MONO};font-size:${size}px;white-space:pre}`,
    `.l{animation-duration:${total}ms;animation-iteration-count:infinite;animation-timing-function:step-end}`,
    `.blink{animation:blink 1.1s step-end infinite}@keyframes blink{0%{opacity:1}50%{opacity:0}}`,
    `.t{fill:${t.text}}.m{fill:${t.muted}}.f{fill:${t.faint}}.h{fill:${t.text};font-weight:700}`,
    `.a{fill:${t.blue}}.b{fill:${t.purple}}.c{fill:${t.green}}.bl{fill:${t.blue}}`,
    `.am{fill:${t.amber}}.gr{fill:${t.green}}.rd{fill:${t.red}}.pu{fill:${t.purple}}`,
    ...css,
    // Without motion, every animation is off and the styles above are the final frame.
    "@media (prefers-reduced-motion: reduce){.l,.s,.fd,.cv,.cvis,.fvis,.blink{animation:none}}",
  ].join("\n");

  const label =
    "Recording of npm run demo: three agents start in three worktrees, agent A changes the " +
    "signature of getUser, agent B gets a P0 contract_change notice after writing a caller of " +
    "the old one, agent B is warned before editing a function agent C holds, and agent A, " +
    "working alone, receives nothing.";
  const chrome =
    `<rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="14" fill="${t.panel}" ` +
    `stroke="${t.border}" stroke-width="1.5"/>` +
    `<path d="M1 ${TITLE_H} H${W - 1}" stroke="${t.border}" stroke-width="1.5"/>` +
    [22, 44, 66].map((cx) => `<circle cx="${cx}" cy="24" r="6" fill="${t.faint}"/>`).join("") +
    `<text x="${W / 2}" y="29" text-anchor="middle" font-family="${SANS}" font-size="14" ` +
    `fill="${t.muted}" style="font-family:${SANS};font-size:14px">${esc(COMMAND)}</text>` +
    `<text x="${W - 22}" y="29" text-anchor="end" font-family="${SANS}" font-size="12" ` +
    `fill="${t.faint}" style="font-family:${SANS};font-size:12px">real output, replayed at reading speed</text>`;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" ` +
    `role="img" aria-label="${esc(label)}">\n<title>${esc(label)}</title>\n` +
    `<style>\n${style}\n</style>\n` +
    `<defs><clipPath id="screen"><rect x="0" y="${bodyTop - 1}" width="${W}" height="${bodyH + 6}"/></clipPath></defs>\n` +
    `${chrome}\n` +
    `<g clip-path="url(#screen)"><g class="fd"><g class="s" xml:space="preserve">\n${body}\n</g></g></g>\n` +
    "</svg>\n"
  );
}

// ---------------------------------------------------------------------------------------

if (process.argv.includes("--capture")) await capture();
const cast = JSON.parse(readFileSync(CAST, "utf8"));
for (const [theme, palette] of Object.entries(THEMES)) {
  const file = path.join(OUT, `demo-${theme}.svg`);
  const svg = render(cast, palette);
  writeFileSync(file, svg);
  console.log(
    `Wrote ${path.relative(ROOT, file)} (${(Buffer.byteLength(svg) / 1024).toFixed(1)} KB)`,
  );
}
const { total } = schedule(cast.lines);
console.log(`${cast.lines.length} lines, loop ${(total / 1000).toFixed(1)} s`);
