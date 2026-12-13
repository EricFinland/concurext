import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergeSettings } from "../cli/init.js";
import { Engine, MAX_TASKS_PER_SESSION } from "../daemon/engine.js";
import { Store } from "../daemon/store.js";
import { RealGit } from "../git.js";
import { createFixture, type Fixture } from "../testing/fixture.js";
import { formatClaudeCodeOutput, parseClaudeCodeHook } from "./claude-code.js";

/**
 * Hook payloads captured from Claude Code 2.1.291 on Windows (2026-12-13) by
 * `npm run real-session -- --mock`, then sanitized: paths, user name and session ids are
 * placeholders. See src/adapters/fixtures/claude-code/README.md.
 */
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "claude-code");
const FILES = readdirSync(DIR).filter((f) => f.endsWith(".json"));

type Json = Record<string, unknown>;

/** A fixture with its placeholders filled in. The worktree may be any directory. */
function load(name: string, worktree = "/repo/wt-a", sessionId = "11111111-aaaa"): Json {
  const raw = readFileSync(path.join(DIR, name), "utf8");
  const text = raw
    .split("<worktree-a>")
    .join(JSON.stringify(worktree).slice(1, -1))
    .split("<worktree-b>")
    .join(JSON.stringify(worktree).slice(1, -1))
    .split("<session-a>")
    .join(sessionId)
    .split("<session-b>")
    .join(sessionId);
  return JSON.parse(text) as Json;
}

describe("claude code adapter against captured payloads", () => {
  it("has a fixture for every hook event and tool Concurext listens to", () => {
    const names = FILES.map((f) => f.replace(/\.json$/, ""));
    for (const expected of [
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse-Edit",
      "PreToolUse-Write",
      "PostToolUse-Edit",
      "PostToolUse-Write",
      "PostToolUse-Read",
      "PostToolUse-TaskCreate",
      "PostToolUse-TaskUpdate-in_progress",
      "PostToolUse-TaskUpdate-completed",
      "SessionEnd",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it.each(FILES)("parses %s", (file) => {
    const payload = load(file);
    const event = parseClaudeCodeHook(payload);
    expect(event).not.toBeNull();
    expect(event?.vendor).toBe("claude-code");
    expect(event?.sessionId).toBe("11111111-aaaa");
    expect(event?.kind).not.toBe("other");
    if (event?.kind === "pre_tool" || event?.kind === "post_tool") {
      expect(event.tool?.type).not.toBe("other");
    }
  });

  it("reads the real field shapes of edit, write and read calls", () => {
    const edit = parseClaudeCodeHook(load("PreToolUse-Edit.json"))?.tool;
    expect(edit?.type).toBe("edit");
    if (edit?.type !== "edit") return;
    expect(edit.file.replace(/\\/g, "/")).toBe("/repo/wt-a/src/users.ts");
    expect(edit.edits).toEqual([
      { oldText: "  id: number;", newText: "  id: string;", all: false },
    ]);

    const write = parseClaudeCodeHook(load("PostToolUse-Write.json"))?.tool;
    expect(write?.type).toBe("write");
    const read = parseClaudeCodeHook(load("PostToolUse-Read.json"))?.tool;
    expect(read?.type).toBe("read");
  });

  it("reads TaskCreate (id from the response) and TaskUpdate", () => {
    expect(parseClaudeCodeHook(load("PostToolUse-TaskCreate.json"))?.tool).toEqual({
      type: "task_create",
      taskId: "1",
      subject: "Switch user ids to UUID strings",
      description:
        "Change User.id and getUser(id) from number to string, then update every caller.",
    });
    expect(parseClaudeCodeHook(load("PostToolUse-TaskUpdate-in_progress.json"))?.tool).toEqual({
      type: "task_update",
      taskId: "1",
      status: "in_progress",
      subject: null,
      description: null,
    });
  });

  it("tolerates task payloads with missing or odd fields", () => {
    const base = load("PostToolUse-TaskCreate.json");
    expect(parseClaudeCodeHook({ ...base, tool_response: "Task #1 created" })?.tool).toMatchObject({
      type: "task_create",
      taskId: null,
    });
    expect(
      parseClaudeCodeHook({ ...base, tool_response: { task: { id: 7 } } })?.tool,
    ).toMatchObject({ taskId: "7" });
    const update = load("PostToolUse-TaskUpdate-in_progress.json");
    expect(parseClaudeCodeHook({ ...update, tool_input: { status: "in_progress" } })?.tool).toEqual(
      { type: "other" },
    );
    expect(parseClaudeCodeHook({ ...update, tool_input: null })?.tool).toEqual({ type: "other" });
  });

  it("answers every injectable fixture event with additionalContext and nothing else", () => {
    for (const file of ["SessionStart.json", "UserPromptSubmit.json", "PreToolUse-Edit.json"]) {
      const out = JSON.parse(formatClaudeCodeOutput(load(file), "note"));
      expect(Object.keys(out)).toEqual(["hookSpecificOutput"]);
      expect(Object.keys(out.hookSpecificOutput).sort()).toEqual([
        "additionalContext",
        "hookEventName",
      ]);
    }
    expect(formatClaudeCodeOutput(load("SessionEnd.json"), "note")).toBe("");
  });

  it("installs a PostToolUse matcher that covers the task tools", () => {
    const settings = mergeSettings({}, "node main.js hook concurext-hook");
    const matcher = settings.hooks?.PostToolUse?.[0]?.matcher ?? "";
    const tools = matcher.split("|");
    for (const file of FILES) {
      const payload = load(file);
      if (payload.hook_event_name === "PostToolUse") expect(tools).toContain(payload.tool_name);
    }
  });
});

describe("intent from the task tools", () => {
  let fixture: Fixture;
  let store: Store;
  let engine: Engine;

  beforeEach(() => {
    fixture = createFixture();
    store = new Store();
    engine = new Engine(store, new RealGit());
  });

  afterEach(async () => {
    await engine.idle();
    store.close();
    fixture.cleanup();
  });

  const intent = () => engine.status().repos[0]?.sessions[0]?.intent ?? null;

  async function send(payload: Json) {
    const event = parseClaudeCodeHook(payload);
    if (!event) throw new Error("fixture did not parse");
    return engine.handle(event);
  }

  it("uses the subject of the task in progress, and outranks the prompt", async () => {
    const wt = fixture.worktree("feat/uuid");
    await send(load("SessionStart.json", wt));
    await send(load("UserPromptSubmit.json", wt));
    expect(intent()).toBe(
      "Change user ids from numbers to UUID strings across the codebase (getUser and callers)",
    );

    // Creating a task is only a plan. Starting it is what changes the intent.
    await send(load("PostToolUse-TaskCreate.json", wt));
    expect(intent()).toMatch(/^Change user ids/);
    await send(load("PostToolUse-TaskUpdate-in_progress.json", wt));
    expect(intent()).toBe("Switch user ids to UUID strings");

    // Completing it does not invent a new intent.
    await send(load("PostToolUse-TaskUpdate-completed.json", wt));
    expect(intent()).toBe("Switch user ids to UUID strings");

    // A follow-up prompt does not replace a task-sourced intent.
    await send({ ...load("UserPromptSubmit.json", wt), prompt: "Looks good, keep going please." });
    expect(intent()).toBe("Switch user ids to UUID strings");
  });

  it("clamps and cleans long subjects, and follows renames of the task in progress", async () => {
    const wt = fixture.worktree("feat/long");
    const create = load("PostToolUse-TaskCreate.json", wt);
    await send(load("SessionStart.json", wt));
    await send({
      ...create,
      tool_input: { subject: `Refactor\n\nthe ${"very ".repeat(60)}long module`, description: "x" },
      tool_response: { task: { id: "2", subject: "..." } },
    });
    const start = load("PostToolUse-TaskUpdate-in_progress.json", wt);
    await send({ ...start, tool_input: { taskId: "2", status: "in_progress" } });
    const text = intent() ?? "";
    expect(text.length).toBeLessThanOrEqual(160);
    expect(text.endsWith("...")).toBe(true);
    expect(text).not.toContain("\n");

    await send({ ...start, tool_input: { taskId: "2", subject: "Refactor the session module" } });
    expect(intent()).toBe("Refactor the session module");
  });

  it("ignores updates to tasks it never saw created, unless they carry a subject", async () => {
    const wt = fixture.worktree("feat/unknown");
    const start = load("PostToolUse-TaskUpdate-in_progress.json", wt);
    await send(load("SessionStart.json", wt));
    await send({ ...start, tool_input: { taskId: "9", status: "in_progress" } });
    expect(intent()).toBeNull();
    await send({
      ...start,
      tool_input: { taskId: "9", status: "in_progress", subject: "Write the migration script" },
    });
    expect(intent()).toBe("Write the migration script");
  });

  it("keeps a bounded number of tasks per session, whichever tool named them", async () => {
    const wt = fixture.worktree("feat/many");
    const start = load("PostToolUse-TaskUpdate-in_progress.json", wt);
    await send(load("SessionStart.json", wt));
    // Updates with a subject name tasks too, so they count against the same bound.
    for (let i = 0; i <= MAX_TASKS_PER_SESSION; i++) {
      await send({ ...start, tool_input: { taskId: `t${i}`, subject: `Task number ${i}` } });
    }
    // The oldest was evicted: starting it now is an update to an unknown task.
    await send({ ...start, tool_input: { taskId: "t0", status: "in_progress" } });
    expect(intent()).toBeNull();
    await send({ ...start, tool_input: { taskId: "t1", status: "in_progress" } });
    expect(intent()).toBe("Task number 1");
  });
});
