import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCodexHook } from "./codex.js";

const base = {
  session_id: "codex-test",
  cwd: "/repo",
  hook_event_name: "PreToolUse",
  tool_name: "apply_patch",
};
describe("Codex hooks", () => {
  it("replays a sanitized Codex CLI patch session", () => {
    const source = new URL("./fixtures/codex/patch.json", import.meta.url);
    const payloads: unknown[] = JSON.parse(readFileSync(source, "utf8"));
    const events = payloads.map(parseCodexHook);
    expect(events.map((e) => e?.kind)).toEqual([
      "session_start",
      "prompt",
      "pre_tool",
      "post_tool",
      "session_end",
    ]);
    expect(events[1]?.prompt).toBe("Update demo.txt");
    for (const event of events.slice(2, 4)) {
      expect(event?.tools).toEqual([
        {
          type: "edit",
          file: "demo.txt",
          edits: [{ oldText: "first", newText: "second", all: false }],
        },
      ]);
    }
  });

  it("tracks each file once and uses edit regions for updates", () => {
    const command = [
      "*** Begin Patch",
      "*** Update File: a b.ts",
      "@@",
      "-let x=1",
      "+let x=2",
      "*** Add File: new.ts",
      "+*** Delete File: fake.ts",
      "*** Update File: old.ts",
      "*** Move to: moved.ts",
      "*** Delete File: gone.ts",
      "*** End Patch",
    ].join("\r\n");
    for (const hook_event_name of ["PreToolUse", "PostToolUse"]) {
      const event = parseCodexHook({ ...base, hook_event_name, tool_input: { command } });
      expect(event?.vendor).toBe("codex");
      expect(event?.tools).toEqual([
        {
          type: "edit",
          file: "a b.ts",
          edits: [{ oldText: "let x=1", newText: "let x=2", all: false }],
        },
        ...["new.ts", "old.ts", "moved.ts", "gone.ts"].map((file) => ({ type: "write", file })),
      ]);
    }
  });
  it("ignores incomplete patches and commands from other tools", () => {
    expect(parseCodexHook(null)).toBeNull();
    expect(parseCodexHook(base)).toBeNull();
    expect(
      parseCodexHook({ ...base, tool_input: { command: "*** Begin Patch\n*** Delete File: x" } }),
    ).toBeNull();
    expect(
      parseCodexHook({
        ...base,
        tool_name: "Bash",
        tool_input: { command: "*** Begin Patch\n*** Delete File: x\n*** End Patch" },
      }),
    ).toBeNull();
  });
});
