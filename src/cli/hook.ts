/**
 * Hook shim. Invoked by the agent on every hook event, so it has three jobs and no others:
 * forward stdin to the daemon, print whatever comes back, and never get in the agent's way.
 *
 * Fail open (design 5.1): on any error or timeout, print nothing and exit 0. Never exit 2.
 * This file must stay light. It imports only Node built-ins, loaded lazily where possible.
 */
import { spawn } from "node:child_process";
import { mkdirSync, openSync, readFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BUDGET_MS = 300;

function home(): string {
  return process.env.CONCUREXT_HOME || path.join(homedir(), ".concurext");
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (c: Buffer) => chunks.push(c));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

/** Start the daemon detached so it outlives this process. This hook call is dropped. */
export function spawnDaemon(): void {
  try {
    mkdirSync(home(), { recursive: true });
    const log = openSync(path.join(home(), "daemon.log"), "a");
    const main = path.join(path.dirname(fileURLToPath(import.meta.url)), "main.js");
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", main, "daemon", "run"],
      { detached: true, stdio: ["ignore", log, log], windowsHide: true },
    );
    child.unref();
  } catch {
    // Nothing to do. The next hook call will try again.
  }
}

function post(
  port: number,
  token: string,
  vendor: string,
  body: string,
  budgetMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: `/v1/hook/${vendor}`,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-concurext-budget-ms": String(budgetMs),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          if (res.statusCode === 200) resolve(Buffer.concat(chunks).toString("utf8"));
          else reject(new Error(`status ${res.statusCode}`));
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export async function runHook(args: string[]): Promise<void> {
  const started = Date.now();
  const budget = Number(process.env.CONCUREXT_HOOK_BUDGET_MS) || DEFAULT_BUDGET_MS;
  // The hard stop. Whatever is in flight when it fires is abandoned.
  const guard = setTimeout(() => process.exit(0), budget);

  try {
    const vendorFlag = args.indexOf("--vendor");
    const vendor = (vendorFlag >= 0 && args[vendorFlag + 1]) || "claude-code";
    const body = await readStdin();
    if (!body.trim()) return;

    let info: { port: number; token: string } | null = null;
    try {
      info = JSON.parse(readFileSync(path.join(home(), "daemon.json"), "utf8"));
    } catch {
      info = null;
    }
    if (!info) {
      spawnDaemon();
      return;
    }

    let output: string;
    try {
      output = await post(info.port, info.token, vendor, body, budget - (Date.now() - started));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") spawnDaemon();
      return;
    }
    clearTimeout(guard);
    if (output) await new Promise<void>((resolve) => process.stdout.write(output, () => resolve()));
  } catch {
    // Fail open.
  } finally {
    process.exit(0);
  }
}
