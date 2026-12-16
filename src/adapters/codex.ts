import type { HookEvent, ToolCall } from "../types.js";
import { parseHook } from "./hook.js";

// Codex sends the entire patch in tool_input.command. A single invocation can
// edit several files. Only control lines (never +/-/space-prefixed content)
// introduce paths. Renames affect both paths.
function patchTools(patch: string): ToolCall[] {
  const lines = patch.split(/\r?\n/);
  if (lines[0] !== "*** Begin Patch" || !lines.includes("*** End Patch")) return [];
  const tools = new Map<string, ToolCall>();
  let edit: Extract<ToolCall, { type: "edit" }> | undefined;
  let oldLines: string[] = [];
  let newLines: string[] = [];
  function flush() {
    if (edit && (oldLines.length || newLines.length)) {
      edit.edits.push({ oldText: oldLines.join("\n"), newText: newLines.join("\n"), all: false });
    }
    oldLines = [];
    newLines = [];
  }
  for (const line of lines) {
    if (line === "*** End Patch") {
      flush();
      break;
    }
    const header = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
    if (header) {
      flush();
      const file = header[2]?.trim();
      if (!file) return [];
      edit = header[1] === "Update File" ? { type: "edit", file, edits: [] } : undefined;
      tools.set(file, edit ?? { type: "write", file });
    } else if (line.startsWith("-")) oldLines.push(line.slice(1));
    else if (line.startsWith("+")) newLines.push(line.slice(1));
    else flush();
  }
  return [...tools.values()].map((t) =>
    t.type === "edit" && !t.edits.length ? { type: "write", file: t.file } : t,
  );
}

export function parseCodexHook(payload: unknown): HookEvent | null {
  const event = parseHook(payload, "codex");
  if (!event) return null;
  if (event.kind === "pre_tool" || event.kind === "post_tool") {
    const p = payload as { tool_name?: unknown; tool_input?: { command?: unknown } };
    const patch = p.tool_input?.command;
    if (p.tool_name !== "apply_patch" || typeof patch !== "string") return null;
    event.tools = patchTools(patch);
    if (!event.tools.length) return null;
  }
  return event;
}
