# Agent hook systems: verified facts

Verified: 2026-11-09, from the official docs below. Some pages were read through a summarizer, so items marked UNCONFIRMED must be checked by hand. **Re-verify this whole file at the start of every milestone.** Hook APIs change often.

Sources:
- Claude Code hooks reference: https://code.claude.com/docs/en/hooks
- Cursor hooks: https://cursor.com/docs/agent/hooks
- Codex hooks: https://developers.openai.com/codex/hooks (redirected to a mirror during research)

---

## Claude Code

### Events

Session: `SessionStart`, `Setup`, `SessionEnd`. Turn: `UserPromptSubmit`, `UserPromptExpansion`, `Stop`, `StopFailure`. Tools: `PreToolUse`, `PermissionRequest`, `PermissionDenied`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`. Subagents and tasks: `SubagentStart`, `SubagentStop`, `TaskCreated`, `TaskCompleted`, `TeammateIdle`. Compaction and models: `PreCompact`, `PostCompact`, `PreModelSwitch`, `PostModelSwitch`. Other: `Notification`, `MessageDisplay`, `InstructionsLoaded`, `ConfigChange`, `CwdChanged`, `DirectoryAdded`, `FileChanged`, `WorktreeCreate`, `WorktreeRemove`, `Elicitation`, `ElicitationResult`.

### Injecting context

- Plain stdout on exit 0 is added to context for `UserPromptSubmit`, `UserPromptExpansion`, `SessionStart`, `PostModelSwitch`. For other events stdout only goes to the debug log.
- `hookSpecificOutput.additionalContext` is accepted on `SessionStart`, `SubagentStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`, `Stop`, `SubagentStop`, `PostModelSwitch`. Claude sees it wrapped as a system reminder.
- Prefer `additionalContext` everywhere (one code path).
- Length cap: 10,000 characters per injection. Larger output is saved to a file and Claude gets the path and a 2,000-character preview.

Output shapes:

```json
// PreToolUse
{ "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow | deny | ask | defer",
    "permissionDecisionReason": "...",
    "additionalContext": "..."
} }

// PostToolUse (tool already ran)
{ "hookSpecificOutput": { "hookEventName": "PostToolUse", "additionalContext": "..." } }

// UserPromptSubmit / SessionStart
{ "hookSpecificOutput": { "hookEventName": "UserPromptSubmit", "additionalContext": "..." } }
```

- `PreToolUse` can also return `updatedInput` to rewrite tool arguments. Concurext must never use this.
- `PostToolUse` supports `updatedToolOutput` and top-level `{"decision":"block","reason":"..."}`. Concurext does not use either.
- Exit code 2 is a blocking error with stderr fed back to Claude. The shim must never exit 2 (fail open, exit 0).

### Hook input (stdin JSON)

Common: `session_id`, `prompt_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`; inside subagents also `agent_id`, `agent_type`.

- Tool events add `tool_name`, `tool_input`, `tool_use_id`.
- `Edit` tool_input: `file_path`, `old_string`, `new_string`, `replace_all`.
- `Write` tool_input: `file_path`, `content`.
- `MultiEdit`: not in the hooks or tools reference as of 2026-11-10. The adapter still accepts it generically (list of old/new pairs) in case it is around.
- `Read` tool_input: `file_path`, `offset`, `limit`.
- `NotebookEdit` exists, but its hook `tool_input` shape is not documented. Not handled.
- **Todo tool (2026-11-10):** `TodoWrite` is off by default on current models in favor of `TaskCreate`, `TaskGet`, `TaskList` and `TaskUpdate`. Their `tool_input` field names are not documented. The adapter handles `TodoWrite` only. Capture real payloads (`concurext capture on`) before adding the task tools.
- `PostToolUse` also carries `tool_response`. Common fields now include `effort`, and `permission_mode` can be `auto` or `dontAsk`.
- File paths reach hooks with backslash separators on Windows.
- `SessionStart` adds `source` (`startup | resume | clear | compact | fork`), optionally `model`.
- `UserPromptSubmit` adds `prompt`.
- No documented worktree field: derive from `cwd` with `git rev-parse --show-toplevel` and `--git-common-dir` (cache per cwd in the daemon).

### Timeouts and configuration

- Default timeouts are generous (600 s for command hooks; 30 s for command hooks on `UserPromptSubmit`). Concurext enforces its own 300 ms budget in the shim regardless.
- `SessionEnd` has a very small shared budget (about 1.5 s). Keep it a fire-and-forget POST.
- Config locations, merged: `~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json`, managed policy, plugin `hooks/hooks.json` (with `${CLAUDE_PLUGIN_ROOT}`), skill and subagent frontmatter.
- Matchers: `"*"`/empty = all; `Edit|Write` = exact list; other characters = unanchored JS regex. `UserPromptSubmit` has no matcher support and always fires.
- `additionalContext` must be nested inside `hookSpecificOutput`. At the top level it is silently ignored.
- **Windows (2026-11-10):** command hooks run through Git Bash by default, or PowerShell when Git Bash is not installed (a `shell` field chooses). Quote paths with double quotes. Shell profile output can reach stdout ahead of the hook's JSON under Git Bash.
- **Re-verified 2026-11-10** (Claude Code section only, again partly through a summarizer). Still to confirm in a live session: that `PreToolUse` accepts `additionalContext` with no `permissionDecision`. The docs imply it and the adapter relies on it.

### Plan for Concurext

Ship as a Claude Code plugin with `hooks/hooks.json` plus MCP server config. `concurext init` can alternatively write `.claude/settings.local.json` (not committed) for people who do not use plugins.

---

## Codex CLI

- Has a real hooks system, separate from the older `notify` setting (`notify` only supports `agent-turn-complete` and is observe-only).
- Config: `hooks.json` or inline `[hooks]` in `config.toml`, at `~/.codex/` (user) and `<repo>/.codex/` (project; loaded only when the project is trusted).
- Events: `SessionStart`, `SessionEnd`, `SubagentStart`, `SubagentStop`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PreModelRequest`, `PostModelRequest`, `PreCompact`, `PostCompact`, `UserPromptSubmit`, `Stop`, `Interrupt`.
- Context injection: `SessionStart`, `SubagentStart`, `UserPromptSubmit` (stdout or `hookSpecificOutput.additionalContext`), `PreToolUse` and `PostToolUse` (`hookSpecificOutput.additionalContext`).
- Timeouts: default 600 s; `SessionEnd` and `Interrupt` 1 s (max 3 s).
- UNCONFIRMED: exact field names (came from a summary), whether hooks are behind a feature flag in the current release, and the tool names and input shapes for Codex's file-edit tool (it may use an apply-patch style tool, which means parsing a patch to find edit regions).

---

## Cursor

- Hooks config: project `<root>/.cursor/hooks.json`, user `~/.cursor/hooks.json`, plus enterprise/team levels and plugin hooks. Deny beats ask beats allow.
- Can inject context: `sessionStart` (`additional_context`, also `env`), `postToolUse` and `postToolUseFailure` (`additional_context`), `subagentStop` (`followup_message`), `stop` (`followup_message`, auto-submitted, loop limit 5).
- Allow/deny only: `beforeShellExecution`, `beforeMCPExecution` (`permission` plus `agent_message`), `beforeReadFile`, `beforeSubmitPrompt` (`continue` plus `user_message`).
- `afterFileEdit`: observation only, no documented output.
- UNCONFIRMED: exact event-name casing (docs showed both camelCase and other forms).
- Consequence: no pre-edit injection. Lease-overlap notices reach Cursor after the edit, via `postToolUse`. Do not use `stop` `followup_message` for notices (it auto-submits a new turn, which is too intrusive).
