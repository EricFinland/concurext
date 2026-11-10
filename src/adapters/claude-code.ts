import type { HookEvent, ToolCall } from "../types.js";

/**
 * Claude Code hook adapter. Field names verified against the hooks reference on 2026-11-10
 * (see docs/research/agent-hooks.md). Anything not recognized degrades to a heartbeat.
 */

type Json = Record<string, unknown>;

const EVENT_KINDS: Record<string, HookEvent["kind"]> = {
  SessionStart: "session_start",
  UserPromptSubmit: "prompt",
  PreToolUse: "pre_tool",
  PostToolUse: "post_tool",
  SessionEnd: "session_end",
};

/** Events on which Claude Code accepts `hookSpecificOutput.additionalContext`. */
const INJECTABLE = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"]);

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseTool(name: string | undefined, input: Json): ToolCall {
  const file = str(input.file_path);
  switch (name) {
    case "Edit":
      if (!file) return { type: "other" };
      return {
        type: "edit",
        file,
        edits: [
          {
            oldText: str(input.old_string) ?? "",
            newText: str(input.new_string) ?? "",
            all: input.replace_all === true,
          },
        ],
      };
    case "MultiEdit": {
      // Not in the current tool reference. Handled generically in case it is still around.
      if (!file || !Array.isArray(input.edits)) return { type: "other" };
      return {
        type: "edit",
        file,
        edits: (input.edits as Json[]).map((e) => ({
          oldText: str(e?.old_string) ?? "",
          newText: str(e?.new_string) ?? "",
          all: e?.replace_all === true,
        })),
      };
    }
    case "Write":
      return file ? { type: "write", file } : { type: "other" };
    case "Read":
      return file ? { type: "read", file } : { type: "other" };
    case "TodoWrite": {
      const todos = Array.isArray(input.todos) ? (input.todos as Json[]) : [];
      const current = todos.find((t) => t?.status === "in_progress");
      return { type: "todos", inProgress: str(current?.content) ?? null };
    }
    default:
      return { type: "other" };
  }
}

export function parseClaudeCodeHook(payload: unknown): HookEvent | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Json;
  const sessionId = str(p.session_id);
  const cwd = str(p.cwd);
  const eventName = str(p.hook_event_name);
  if (!sessionId || !cwd || !eventName) return null;

  const event: HookEvent = {
    vendor: "claude-code",
    sessionId,
    cwd,
    kind: EVENT_KINDS[eventName] ?? "other",
  };
  const model = str(p.model);
  if (model) event.model = model;
  if (event.kind === "prompt") event.prompt = str(p.prompt) ?? "";
  if (event.kind === "session_end") event.endReason = str(p.reason) ?? "";
  if (event.kind === "pre_tool" || event.kind === "post_tool") {
    const input = p.tool_input && typeof p.tool_input === "object" ? (p.tool_input as Json) : {};
    event.tool = parseTool(str(p.tool_name), input);
  }
  return event;
}

/**
 * Stdout for the hook process. An empty string means "print nothing", which Claude Code
 * treats as no decision. Concurext never sets a permission decision or rewrites tool input.
 */
export function formatClaudeCodeOutput(payload: unknown, context: string | null): string {
  const eventName = str((payload as Json | null)?.hook_event_name);
  if (!context || !eventName || !INJECTABLE.has(eventName)) return "";
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: eventName, additionalContext: context },
  });
}
