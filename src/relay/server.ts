import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import { type WebSocket, WebSocketServer } from "ws";
import { type Envelope, verifyEnvelope } from "./crypto.js";

/**
 * The relay. It forwards signed, encrypted envelopes between daemons that subscribe to the
 * same channel, and keeps each member's latest envelope per channel so late joiners catch
 * up. It holds no keys: it cannot read payloads or tell which repo a channel is for.
 *
 * Client to relay:  {t:"sub", channel}  {t:"publish", envelope}
 * Relay to client:  {t:"envelope", envelope}  {t:"error", message}
 */

export interface RelayOptions {
  port?: number;
  host?: string;
  /** When set, connections must present it as `Authorization: Bearer <token>`. */
  token?: string;
  /** Stored envelopes older than this are dropped (their sender is gone). */
  retentionMs?: number;
}

const MAX_MESSAGE_BYTES = 512 * 1024;
const MAX_CHANNELS_PER_CONNECTION = 64;
const MAX_MEMBERS_PER_CHANNEL = 200;
const CHANNEL_ID = /^[0-9a-f]{64}$/;

interface Stored {
  envelope: Envelope;
  receivedAt: number;
}

export interface RunningRelay {
  port: number;
  url: string;
  /** For tests: everything the relay currently holds, exactly as an operator could dump it. */
  dump(): Envelope[];
  /** For tests: drop every connection, as a network cut or relay restart would. */
  dropConnections(): void;
  close(): Promise<void>;
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const given = Buffer.from(header?.startsWith("Bearer ") ? header.slice(7) : "");
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function startRelay(options: RelayOptions = {}): Promise<RunningRelay> {
  const retentionMs = options.retentionMs ?? 30 * 60_000;
  const channels = new Map<string, Map<string, Stored>>();
  const subscribers = new Map<string, Set<WebSocket>>();
  const subscriptions = new Map<WebSocket, Set<string>>();

  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    res.writeHead(426, { "content-type": "text/plain" });
    res.end("concurext relay: connect with a WebSocket client");
  });

  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: (info: { req: http.IncomingMessage }) =>
      !options.token || tokenMatches(info.req.headers.authorization, options.token),
  });

  const send = (socket: WebSocket, message: unknown) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  };

  const prune = () => {
    const cutoff = Date.now() - retentionMs;
    for (const [channel, members] of channels) {
      for (const [member, stored] of members) {
        if (stored.receivedAt < cutoff) members.delete(member);
      }
      if (members.size === 0) channels.delete(channel);
    }
  };
  const pruner = setInterval(prune, 60_000);
  pruner.unref();

  wss.on("connection", (socket) => {
    subscriptions.set(socket, new Set());

    socket.on("message", (raw) => {
      let message: { t?: unknown; channel?: unknown; envelope?: unknown };
      try {
        message = JSON.parse(raw.toString("utf8"));
      } catch {
        return send(socket, { t: "error", message: "not json" });
      }
      const mine = subscriptions.get(socket);
      if (!mine) return;

      if (message.t === "sub") {
        const channel = message.channel;
        if (typeof channel !== "string" || !CHANNEL_ID.test(channel)) {
          return send(socket, { t: "error", message: "bad channel" });
        }
        if (!mine.has(channel) && mine.size >= MAX_CHANNELS_PER_CONNECTION) {
          return send(socket, { t: "error", message: "too many channels" });
        }
        mine.add(channel);
        let set = subscribers.get(channel);
        if (!set) {
          set = new Set();
          subscribers.set(channel, set);
        }
        set.add(socket);
        prune();
        for (const stored of channels.get(channel)?.values() ?? []) {
          send(socket, { t: "envelope", envelope: stored.envelope });
        }
        return;
      }

      if (message.t === "publish") {
        const envelope = message.envelope;
        if (!verifyEnvelope(envelope) || !CHANNEL_ID.test(envelope.channel)) {
          return send(socket, { t: "error", message: "bad envelope" });
        }
        // Only subscribers may publish, so a connection cannot spray arbitrary channels.
        if (!mine.has(envelope.channel)) {
          return send(socket, { t: "error", message: "not subscribed" });
        }
        let members = channels.get(envelope.channel);
        if (!members) {
          members = new Map();
          channels.set(envelope.channel, members);
        }
        const previous = members.get(envelope.member);
        if (previous && previous.envelope.seq >= envelope.seq) return;
        if (!previous && members.size >= MAX_MEMBERS_PER_CHANNEL) {
          return send(socket, { t: "error", message: "channel full" });
        }
        members.set(envelope.member, { envelope, receivedAt: Date.now() });
        for (const peer of subscribers.get(envelope.channel) ?? []) {
          if (peer !== socket) send(peer, { t: "envelope", envelope });
        }
        return;
      }
      send(socket, { t: "error", message: "unknown message" });
    });

    const forget = () => {
      for (const channel of subscriptions.get(socket) ?? []) {
        const set = subscribers.get(channel);
        set?.delete(socket);
        if (set?.size === 0) subscribers.delete(channel);
      }
      subscriptions.delete(socket);
    };
    socket.on("close", forget);
    socket.on("error", forget);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("relay has no listening address");

  return {
    port: address.port,
    url: `ws://${options.host ?? "127.0.0.1"}:${address.port}`,
    dump: () => [...channels.values()].flatMap((m) => [...m.values()].map((s) => s.envelope)),
    dropConnections: () => {
      for (const socket of wss.clients) socket.terminate();
    },
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(pruner);
        for (const socket of wss.clients) socket.terminate();
        wss.close(() => server.close(() => resolve()));
      }),
  };
}
