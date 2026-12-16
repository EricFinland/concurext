import type { HookEvent } from "../types.js";

// Claude Code and Codex use the same lifecycle fields and context response.
type Json = Record<string, unknown>;

const EVENT_KINDS: Record<string, HookEvent["kind"]> = {
  SessionStart: "session_start",
  UserPromptSubmit: "prompt",
  PreToolUse: "pre_tool",
  PostToolUse: "post_tool",
  SessionEnd: "session_end",
};

/** Events on which both clients accept `hookSpecificOutput.additionalContext`. */
const INJECTABLE = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"]);

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function parseHook(payload: unknown, vendor: string): HookEvent | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Json;
  const sessionId = str(p.session_id);
  const cwd = str(p.cwd);
  const eventName = str(p.hook_event_name);
  if (!sessionId || !cwd || !eventName) return null;

  const event: HookEvent = {
    vendor,
    sessionId,
    cwd,
    kind: EVENT_KINDS[eventName] ?? "other",
  };
  const model = str(p.model);
  if (model) event.model = model;
  if (event.kind === "prompt") event.prompt = str(p.prompt) ?? "";
  if (event.kind === "session_end") event.endReason = str(p.reason) ?? "";
  return event;
}

export function formatHookOutput(payload: unknown, context: string | null): string {
  const eventName = str((payload as Json | null)?.hook_event_name);
  if (!context || !eventName || !INJECTABLE.has(eventName)) return "";
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: eventName, additionalContext: context },
  });
}
