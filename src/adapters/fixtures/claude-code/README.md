# Claude Code hook payload fixtures

Captured on 2026-12-13 from Claude Code 2.1.291 on Windows 11 by
`npm run real-session -- --mock` (see docs/real-session-test.md). Claude Code itself ran the
tools and the hooks and produced these payloads. Only the model's choices were scripted (a
local stand-in for the Messages API), so the shapes are exactly what a live session sends.

One file per hook event and tool (and per TaskUpdate status), first occurrence in the run.
Sanitized by the harness (`--save-fixtures`):

- `<worktree-a>`, `<worktree-b>`: the session's worktree (Windows paths keep their backslashes)
- `<home>`, `<user>`: the home directory and user name
- `<project-a>`, `<project-b>`: Claude Code's transcript folder name for the worktree
- `<session-a>`, `<session-b>`: session ids
- `toolu_<id>`: tool use ids

`prompt_id` values are left as captured (random UUIDs). File contents inside `tool_input` and
`tool_response` are the harness's own fixture app.

To refresh: run the harness, then
`node scripts/real-session.mjs --analyze <run dir> --save-fixtures src/adapters/fixtures/claude-code`.
