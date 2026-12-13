import type { HookEvent, ToolCall } from "../types.js";

/**
 * Claude Code hook adapter. Field names verified against the hooks reference on 2026-11-10
 * and against payloads captured from Claude Code 2.1.291 on 2026-12-13 (see
 * docs/research/agent-hooks.md and fixtures/claude-code/). Anything not recognized degrades
 * to a heartbeat.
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

function obj(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

/** Task ids are strings ("1") today. Accept numbers too, in case that changes. */
function taskId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return str(value);
}

function parseTool(name: string | undefined, input: Json, response: Json): ToolCall {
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
    // The task tools replaced TodoWrite on current models. TaskCreate takes subject,
    // description and activeForm; its response carries the new id as task.id. TaskUpdate
    // takes taskId plus only the fields that change (status, subject, description, ...).
    case "TaskCreate":
      return {
        type: "task_create",
        taskId: taskId(obj(response.task).id) ?? null,
        subject: str(input.subject) ?? null,
        description: str(input.description) ?? null,
      };
    case "TaskUpdate": {
      const id = taskId(input.taskId);
      if (!id) return { type: "other" };
      return {
        type: "task_update",
        taskId: id,
        status: str(input.status) ?? null,
        subject: str(input.subject) ?? null,
        description: str(input.description) ?? null,
      };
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
    event.tool = parseTool(str(p.tool_name), obj(p.tool_input), obj(p.tool_response));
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
