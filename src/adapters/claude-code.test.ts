import { describe, expect, it } from "vitest";
import { mergeSettings } from "../cli/init.js";
import { intentFromPrompt, intentSimilarity } from "../relevance/intent.js";
import { ulid } from "../util/ulid.js";
import { formatClaudeCodeOutput, parseClaudeCodeHook } from "./claude-code.js";

const base = { session_id: "abc", cwd: "/repo", transcript_path: "/t", permission_mode: "default" };

describe("claude code adapter", () => {
  it("parses the hook events Concurext uses", () => {
    expect(
      parseClaudeCodeHook({
        ...base,
        hook_event_name: "SessionStart",
        source: "startup",
        model: "m",
      }),
    ).toMatchObject({ vendor: "claude-code", sessionId: "abc", kind: "session_start", model: "m" });
    expect(
      parseClaudeCodeHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "hi there" }),
    ).toMatchObject({ kind: "prompt", prompt: "hi there" });
    expect(
      parseClaudeCodeHook({ ...base, hook_event_name: "SessionEnd", reason: "logout" }),
    ).toMatchObject({ kind: "session_end", endReason: "logout" });
  });

  it("parses edit, write, read and todo tool calls", () => {
    const tool = (tool_name: string, tool_input: unknown) =>
      parseClaudeCodeHook({ ...base, hook_event_name: "PreToolUse", tool_name, tool_input })?.tool;

    expect(
      tool("Edit", {
        file_path: "/repo/a.ts",
        old_string: "x",
        new_string: "y",
        replace_all: true,
      }),
    ).toEqual({
      type: "edit",
      file: "/repo/a.ts",
      edits: [{ oldText: "x", newText: "y", all: true }],
    });
    expect(
      tool("MultiEdit", { file_path: "/repo/a.ts", edits: [{ old_string: "x", new_string: "y" }] }),
    ).toEqual({
      type: "edit",
      file: "/repo/a.ts",
      edits: [{ oldText: "x", newText: "y", all: false }],
    });
    expect(tool("Write", { file_path: "/repo/a.ts", content: "..." })).toEqual({
      type: "write",
      file: "/repo/a.ts",
    });
    expect(tool("Read", { file_path: "/repo/a.ts" })).toEqual({ type: "read", file: "/repo/a.ts" });
    expect(
      tool("TodoWrite", {
        todos: [
          { content: "done thing", status: "completed" },
          { content: "current thing", status: "in_progress" },
        ],
      }),
    ).toEqual({ type: "todos", inProgress: "current thing" });
    expect(tool("Bash", { command: "ls" })).toEqual({ type: "other" });
    expect(tool("Edit", {})).toEqual({ type: "other" });
  });

  it("degrades unknown or malformed payloads instead of throwing", () => {
    expect(parseClaudeCodeHook(null)).toBeNull();
    expect(parseClaudeCodeHook("nope")).toBeNull();
    expect(parseClaudeCodeHook({ hook_event_name: "PreToolUse" })).toBeNull();
    expect(parseClaudeCodeHook({ ...base, hook_event_name: "SomeFutureEvent" })?.kind).toBe(
      "other",
    );
    expect(
      parseClaudeCodeHook({ ...base, hook_event_name: "PreToolUse", tool_name: "Edit" })?.tool,
    ).toEqual({ type: "other" });
  });

  it("only ever emits nested additionalContext, never a decision", () => {
    const out = formatClaudeCodeOutput({ hook_event_name: "PreToolUse" }, "hello");
    expect(JSON.parse(out)).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "hello" },
    });
    expect(formatClaudeCodeOutput({ hook_event_name: "PreToolUse" }, null)).toBe("");
    expect(formatClaudeCodeOutput({ hook_event_name: "SessionEnd" }, "hello")).toBe("");
    expect(formatClaudeCodeOutput(null, "hello")).toBe("");
  });
});

describe("init settings merge", () => {
  it("adds hooks without touching other settings, and is idempotent", () => {
    const existing = {
      permissions: { allow: ["Bash(ls)"] },
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command" as const, command: "mine", timeout: 1 }] },
        ],
      },
    };
    const once = mergeSettings(existing, 'node "/x/main.js" hook concurext-hook');
    const twice = mergeSettings(once, 'node "/y/main.js" hook concurext-hook');

    expect(twice.permissions).toEqual(existing.permissions);
    expect(twice.hooks?.PreToolUse).toHaveLength(2);
    expect(twice.hooks?.PreToolUse?.[0]?.hooks[0]?.command).toBe("mine");
    expect(twice.hooks?.PreToolUse?.[1]?.hooks[0]?.command).toContain("/y/main.js");
    expect(Object.keys(twice.hooks ?? {}).sort()).toEqual([
      "PostToolUse",
      "PreToolUse",
      "SessionEnd",
      "SessionStart",
      "UserPromptSubmit",
    ]);

    const removed = mergeSettings(twice, null);
    expect(removed).toEqual(existing);
  });
});

describe("intent", () => {
  it("reduces a prompt to one line", () => {
    expect(intentFromPrompt("Hey, can you please change user IDs to UUIDs. Then run tests.")).toBe(
      "change user IDs to UUIDs",
    );
    expect(intentFromPrompt("yes")).toBeNull();
    expect(intentFromPrompt("/compact")).toBeNull();
    expect(intentFromPrompt(`${"word ".repeat(100)}`)?.length).toBeLessThanOrEqual(160);
  });

  it("scores overlapping intents higher than unrelated ones", () => {
    const same = intentSimilarity(
      "Add rate limiting middleware to the public API routes",
      "add a rate limiting middleware for the API routes",
    );
    const different = intentSimilarity(
      "Add rate limiting middleware to the public API routes",
      "Make the worker retry failed jobs five times",
    );
    expect(same.score).toBeGreaterThan(0.5);
    expect(different.score).toBe(0);
  });
});

describe("ulid", () => {
  it("is 26 characters, valid and monotonic", () => {
    const ids = Array.from({ length: 200 }, () => ulid(1_700_000_000_000));
    for (const id of ids) expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
