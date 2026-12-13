import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Keeps tests away from the developer's own Concurext state. Every CLI command records its
 * install in CONCUREXT_HOME, so a test that forgot to set one would write to ~/.concurext.
 * Each worker gets an empty temp home unless a test sets its own.
 *
 * CLAUDE_PROJECT_DIR is set when the tests run inside a Claude Code session. The hook runner
 * treats that directory as untrusted, which would make it refuse this checkout's dist/.
 */
process.env.CONCUREXT_HOME = mkdtempSync(path.join(tmpdir(), "concurext-test-home-"));
delete process.env.CLAUDE_PROJECT_DIR;
