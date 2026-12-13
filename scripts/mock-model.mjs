/**
 * A scripted stand-in for the Anthropic Messages API, for the real-session harness's --mock
 * mode. The real `claude` CLI runs against it (ANTHROPIC_BASE_URL), so every tool call, hook
 * call and context injection is done by Claude Code itself. Only the model's choices are
 * scripted. Every request Claude Code sends is logged, which shows exactly what text (hook
 * output included) would have reached a real model, and where.
 */
import { appendFileSync } from "node:fs";
import http from "node:http";

/** Number of tool calls the assistant has made so far in this conversation. */
function toolCallsSoFar(messages) {
  let n = 0;
  for (const m of messages ?? []) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    n += m.content.filter((part) => part?.type === "tool_use").length;
  }
  return n;
}

function sse(res, events) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  for (const event of events) {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

let counter = 0;

function reply(res, body, block) {
  const id = `msg_mock${String(++counter).padStart(6, "0")}`;
  const message = {
    id,
    type: "message",
    role: "assistant",
    model: body.model ?? "mock",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
    return;
  }
  const start =
    block.type === "tool_use"
      ? { type: "tool_use", id: block.id, name: block.name, input: {} }
      : { type: "text", text: "" };
  const delta =
    block.type === "tool_use"
      ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
      : { type: "text_delta", text: block.text };
  sse(res, [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: start },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]);
}

/**
 * Start one mock model. `steps` is a list of functions; step i is called with the request
 * body once the conversation holds i tool calls, and returns `{ tool, input }`, `{ text }`, or
 * a promise of either (to hold the "model" until something happens elsewhere). `steps` may
 * also be a single function of (i, body) for scripts that change course mid-session.
 */
export function startMockModel({ steps, logFile }) {
  const state = { mainRequests: 0, lastIndex: -1, finished: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const url = req.url ?? "";
      const main =
        Array.isArray(body.tools) &&
        body.tools.some((t) => t?.name === "Read" || t?.name === "Edit");
      if (logFile) {
        appendFileSync(
          logFile,
          `${JSON.stringify({ ts: new Date().toISOString(), method: req.method, url, main, body })}\n`,
        );
      }
      try {
        if (url.startsWith("/v1/messages/count_tokens")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ input_tokens: 100 }));
          return;
        }
        if (req.method !== "POST" || !url.startsWith("/v1/messages")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ type: "error", error: { type: "not_found_error" } }));
          return;
        }
        if (!main) {
          // Side requests (titles, summaries, checks): a short harmless answer.
          reply(res, body, { type: "text", text: "ok" });
          return;
        }
        state.mainRequests++;
        const index = toolCallsSoFar(body.messages);
        state.lastIndex = index;
        const step = typeof steps === "function" ? (b) => steps(index, b) : steps[index];
        const decision = (step ? await step(body) : null) ?? { text: "Done." };
        if (decision.tool) {
          reply(res, body, {
            type: "tool_use",
            id: `toolu_mock${String(++counter).padStart(6, "0")}`,
            name: decision.tool,
            input: decision.input ?? {},
          });
        } else {
          state.finished = true;
          reply(res, body, { type: "text", text: decision.text ?? "Done." });
        }
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ type: "error", error: { type: "api_error", message: String(error) } }),
        );
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        state,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/** All text in a request's conversation, for checks like "has the notice arrived yet". */
export function conversationText(body) {
  return JSON.stringify(body.messages ?? []);
}
