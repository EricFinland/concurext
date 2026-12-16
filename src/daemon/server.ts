import { randomBytes, timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { parseClaudeCodeHook } from "../adapters/claude-code.js";
import { parseCodexHook } from "../adapters/codex.js";
import { formatHookOutput } from "../adapters/hook.js";
import { RealGit } from "../git.js";
import { RelayClient } from "../relay/client.js";
import { identityPath, loadIdentity } from "../relay/config.js";
import type { Identity } from "../relay/crypto.js";
import { GitHubKeys } from "../relay/github.js";
import {
  captureDir,
  captureFlagPath,
  concurextHome,
  daemonInfoPath,
  stateDbPath,
} from "../util/paths.js";
import { VERSION } from "../version.js";
import { Engine } from "./engine.js";
import { WatchManager } from "./fswatch.js";
import { Store } from "./store.js";

export interface DaemonInfo {
  port: number;
  pid: number;
  token: string;
  version: string;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Margin between the shim's deadline and ours, for the response to travel back. */
const DELIVERY_MARGIN_MS = 60;
const DEFAULT_BUDGET_MS = 300;
const SWEEP_INTERVAL_MS = 30_000;
/** With no sessions and no hook calls for this long, the daemon exits on its own. */
const IDLE_EXIT_MS = 2 * 60 * 60 * 1000;

export async function readDaemonInfo(): Promise<DaemonInfo | null> {
  try {
    const info = JSON.parse(await readFile(daemonInfoPath(), "utf8")) as DaemonInfo;
    return typeof info.port === "number" && typeof info.token === "string" ? info : null;
  } catch {
    return null;
  }
}

/** One request to a running daemon. Rejects on any failure or timeout. */
export function daemonRequest(
  info: DaemonInfo,
  method: string,
  route: string,
  body: string | null,
  timeoutMs: number,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: info.port,
        method,
        path: route,
        timeout: timeoutMs,
        headers: {
          authorization: `Bearer ${info.token}`,
          ...(body !== null
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body ?? undefined);
  });
}

export async function pingDaemon(info: DaemonInfo, timeoutMs = 500): Promise<boolean> {
  try {
    return (await daemonRequest(info, "GET", "/v1/ping", null, timeoutMs)).status === 200;
  } catch {
    return false;
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function authorized(req: http.IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** M0 payload capture: raw hook payloads, kept local, only while the flag file exists. */
class Capture {
  private checkedAt = 0;
  private enabled = false;

  async record(vendor: string, body: string): Promise<void> {
    const now = Date.now();
    if (now - this.checkedAt > 5000) {
      this.checkedAt = now;
      this.enabled = await stat(captureFlagPath()).then(
        () => true,
        () => false,
      );
    }
    if (!this.enabled) return;
    try {
      await mkdir(captureDir(), { recursive: true });
      const day = new Date(now).toISOString().slice(0, 10);
      await appendFile(path.join(captureDir(), `${vendor}-${day}.jsonl`), `${body.trim()}\n`);
    } catch {
      // Capture is best effort and must never affect hook handling.
    }
  }
}

/** Re-read when the file changes, so `concurext login` takes effect without a restart. */
function cachedIdentity(): () => Identity | null {
  let identity: Identity | null = null;
  let stamp = "";
  let checkedAt = 0;
  return () => {
    const now = Date.now();
    if (now - checkedAt < 2000) return identity;
    checkedAt = now;
    let current = "none";
    try {
      const info = statSync(identityPath());
      current = `${info.mtimeMs}:${info.size}`;
    } catch {
      // No identity yet: this machine has never signed in.
    }
    if (current !== stamp) {
      stamp = current;
      identity = current === "none" ? null : loadIdentity();
    }
    return identity;
  };
}
export interface RunningDaemon {
  info: DaemonInfo;
  engine: Engine;
  close(): Promise<void>;
  closed: Promise<void>;
}

/**
 * Start the daemon in this process. Resolves to null when another daemon already owns the
 * state directory.
 */
export async function startDaemon(): Promise<RunningDaemon | null> {
  await mkdir(concurextHome(), { recursive: true });
  const existing = await readDaemonInfo();
  if (existing && (await pingDaemon(existing))) return null;

  const store = new Store(stateDbPath());
  const git = new RealGit();
  // The relay client and the watchers are created after the engine they are fed by, so the
  // callbacks look them up late.
  let relay: RelayClient | null = null;
  let watchers: WatchManager | null = null;
  let lastActivity = Date.now();
  const engine = new Engine(store, git, {
    onChange: (repo, workspace) => relay?.notify(repo, workspace),
    // Out of the hook's way: watching starts or stops just after the hook is answered.
    onWorkspaces: () => setImmediate(() => watchers?.sync(engine.watchTargets())),
  });
  // CONCUREXT_WATCH=off runs the daemon without a filesystem watcher (hook tool calls only).
  if (process.env.CONCUREXT_WATCH !== "off") {
    watchers = new WatchManager(engine, {
      onBatch: () => {
        lastActivity = Date.now();
      },
    });
    // Sessions that outlived a previous daemon are watched again.
    watchers.sync(engine.watchTargets());
  }
  relay = new RelayClient({
    engine,
    git,
    identity: cachedIdentity(),
    directory: new GitHubKeys(),
    ...(process.env.CONCUREXT_RELAY_TOKEN ? { relayToken: process.env.CONCUREXT_RELAY_TOKEN } : {}),
  });
  const token = randomBytes(24).toString("hex");
  const capture = new Capture();
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const server = http.createServer(async (req, res) => {
    const send = (status: number, body = "", type = "text/plain") => {
      res.writeHead(status, { "content-type": type });
      res.end(body);
    };
    try {
      if (!authorized(req, token)) return send(401);
      const url = req.url ?? "";

      if (req.method === "GET" && url === "/v1/ping") return send(200, "ok");
      if (req.method === "GET" && url === "/v1/status") {
        const status = {
          ...engine.status(),
          teams: relay?.status() ?? [],
          watching: watchers?.list() ?? [],
        };
        return send(200, JSON.stringify(status), "application/json");
      }
      if (req.method === "POST" && url === "/v1/watch") {
        const { dir, stop } = JSON.parse(await readBody(req)) as { dir?: unknown; stop?: unknown };
        const info = typeof dir === "string" ? await git.repoInfo(dir) : null;
        if (!info) return send(400, "not inside a git repository");
        if (!watchers) return send(409, "the watcher is turned off (CONCUREXT_WATCH=off)");
        lastActivity = Date.now();
        if (stop === true) watchers.unwatch(info.workspace);
        else watchers.watch(info.workspace);
        return send(200, JSON.stringify({ workspace: info.workspace }), "application/json");
      }
      if (req.method === "POST" && url === "/v1/shutdown") {
        send(200, "bye");
        void close();
        return;
      }
      if (req.method === "POST" && (url === "/v1/hook/claude-code" || url === "/v1/hook/codex")) {
        const codex = url === "/v1/hook/codex";
        const received = Date.now();
        lastActivity = received;
        const budget = Number(req.headers["x-concurext-budget-ms"]) || DEFAULT_BUDGET_MS;
        const deadline = received + Math.max(0, budget - DELIVERY_MARGIN_MS);
        // The shim hangs up when its time budget runs out. (req.destroyed is no use here:
        // it turns true as soon as the request body has been read.)
        let hungUp = false;
        res.on("close", () => {
          if (!res.writableEnded) hungUp = true;
        });
        const body = await readBody(req);
        void capture.record(codex ? "codex" : "claude-code", body);

        const payload = JSON.parse(body) as unknown;
        const event = codex ? parseCodexHook(payload) : parseClaudeCodeHook(payload);
        if (!event) return send(200);
        const result = await engine.handle(event, {
          // Never mark something delivered that the shim is no longer waiting for.
          expired: () => hungUp || Date.now() > deadline,
        });
        return send(200, formatHookOutput(payload, result.context));
      }
      return send(404);
    } catch (error) {
      console.error(new Date().toISOString(), "request failed:", error);
      // Fail open: an empty 200 makes the shim print nothing.
      if (!res.headersSent) send(200);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no listening address");

  const info: DaemonInfo = { port: address.port, pid: process.pid, token, version: VERSION };
  const tmp = `${daemonInfoPath()}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(info), { mode: 0o600 });
  await rename(tmp, daemonInfoPath());

  const sweeper = setInterval(() => {
    try {
      engine.sweep();
      const idle = Date.now() - lastActivity > IDLE_EXIT_MS;
      if (idle && engine.status().repos.length === 0) void close();
    } catch (error) {
      console.error(new Date().toISOString(), "sweep failed:", error);
    }
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();

  let closing: Promise<void> | null = null;
  function close(): Promise<void> {
    closing ??= (async () => {
      clearInterval(sweeper);
      watchers?.close();
      await relay?.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      const current = await readDaemonInfo();
      if (current?.pid === process.pid) await unlink(daemonInfoPath()).catch(() => undefined);
      store.close();
      resolveClosed();
    })();
    return closing;
  }

  return { info, engine, close, closed };
}
