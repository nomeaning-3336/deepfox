// Model Context Protocol server: JSON-RPC 2.0 over stdio and over
// Streamable HTTP on loopback. No dependencies.
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { VERSION, UserError, LineBuffer, log, debug } from "./util.mjs";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = `deepfox drives a real Firefox from inside the browser process. Let Jev, a small fast model, read and click for you: pages stay out of your context.

Read: navigate, then page_ask with your question. It returns the lines that answer, with [refs].
Do: browser_goal for anything of several steps (goal, values, report). click / fill / type_text with a ref, selector or element_text for single ones.
Big results: page_eval, page_text, network_list, network_get, network_request and console_messages take "ask" and then return only what answers it.
page_snapshot shows a whole page, when you do need all of it. Refs go stale when the page changes.
A session starts by itself; session_start chooses the profile, a visible window, a proxy or a capture folder. Traffic is always logged. "scope": "ui" acts on Firefox's own interface. chrome_eval runs privileged JavaScript in the browser.
What Jev reads goes to OpenRouter, to providers that keep nothing. Credentials and card numbers are blanked out first.`;

/** Clients give up on a silent request after a minute; tell them it is alive. */
const PROGRESS_EVERY = 15000;

export class McpServer {
  /**
   * @param {object} o
   * @param {Array} o.tools  [{name, description, inputSchema, handler}]
   */
  constructor({ tools }) {
    this.tools = new Map(tools.map(t => [t.name, t]));
    this.toolList = tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, ...(annotations ? { annotations } : {}) }));
  }

  /** Handle one JSON-RPC message; returns the response object or null. */
  async handle(msg, notify = null) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
    }
    const isNotification = msg.id === undefined || msg.id === null;
    if (typeof msg.method !== "string") {
      return null; // a response to something we never asked
    }
    try {
      const result = await this.dispatch(msg.method, msg.params ?? {}, notify);
      return isNotification ? null : { jsonrpc: "2.0", id: msg.id, result };
    } catch (e) {
      if (isNotification) {
        return null;
      }
      const code = e.rpcCode ?? -32603;
      return { jsonrpc: "2.0", id: msg.id, error: { code, message: e.message } };
    }
  }

  async dispatch(method, params, notify) {
    switch (method) {
      case "initialize": {
        const requested = params.protocolVersion;
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "deepfox", title: "deepfox (Firefox)", version: VERSION },
          instructions: INSTRUCTIONS,
        };
      }
      case "ping":
        return {};
      case "notifications/initialized":
      case "notifications/cancelled":
      case "notifications/roots/list_changed":
        return {};
      case "tools/list":
        return { tools: this.toolList };
      case "tools/call":
        return this.callTool(params, notify);
      case "resources/list":
        return { resources: [] };
      case "resources/templates/list":
        return { resourceTemplates: [] };
      case "prompts/list":
        return { prompts: [] };
      case "logging/setLevel":
        return {};
    }
    const e = new Error(`Method not found: ${method}`);
    e.rpcCode = -32601;
    throw e;
  }

  async callTool({ name, arguments: args, _meta }, notify) {
    const tool = this.tools.get(name);
    if (!tool) {
      const e = new Error(`Unknown tool: ${name}`);
      e.rpcCode = -32602;
      throw e;
    }
    const started = Date.now();
    const progressToken = _meta?.progressToken;
    let progress = 0;
    const beat =
      notify && progressToken !== undefined
        ? setInterval(() => notify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: ++progress } }), PROGRESS_EVERY)
        : null;
    try {
      const content = await tool.handler(args ?? {});
      debug(`tool ${name} ok in ${Date.now() - started} ms`);
      return { content };
    } catch (e) {
      const expected = e instanceof UserError || e.expected;
      debug(`tool ${name} failed: ${e.message}`);
      let text = expected ? e.message : `${name} failed: ${e.message}`;
      if (!expected && e.agentStack) {
        text += `\n\nInternal stack (please report):\n${e.agentStack}`;
      } else if (!expected && e.stack && !e.agentStack) {
        text += `\n\n${e.stack.split("\n").slice(1, 6).join("\n")}`;
      }
      return { content: [{ type: "text", text }], isError: true };
    } finally {
      clearInterval(beat);
    }
  }

  // ---------------------------------------------------------------- stdio
  serveStdio({ input = process.stdin, output = process.stdout, onClose } = {}) {
    let active = 0;
    let ended = false;
    const maybeClose = () => {
      if (ended && active === 0) {
        onClose?.();
      }
    };
    input.setEncoding("utf8");
    const lines = new LineBuffer(raw => {
      const line = raw.trim();
      if (!line) {
        return;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        output.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
        return;
      }
      const batch = Array.isArray(msg) ? msg : [msg];
      for (const m of batch) {
        active++;
        this.handle(m, note => output.write(JSON.stringify(note) + "\n"))
          .then(res => {
            if (res) {
              output.write(JSON.stringify(res) + "\n");
            }
          })
          .finally(() => {
            active--;
            maybeClose();
          });
      }
    });
    input.on("data", chunk => lines.push(chunk));
    input.on("end", () => {
      ended = true;
      maybeClose();
    });
    input.on("close", () => {
      ended = true;
      maybeClose();
    });
  }

  // ----------------------------------------------------------------- http
  /**
   * Streamable HTTP transport on 127.0.0.1. Requests from a web page are
   * refused (Origin / Host checks), and a bearer token can be required.
   */
  serveHttp({ port = 7345, token = null, status = () => ({}) } = {}) {
    const sessions = new Set();
    const send = (res, code, body, headers = {}) => {
      const data = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
      res.writeHead(code, {
        "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
        "Content-Length": Buffer.byteLength(data),
        "Cache-Control": "no-store",
        ...headers,
      });
      res.end(data);
    };
    const localHost = host => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host ?? "");
    const sameOrigin = (origin, host) => {
      try {
        const u = new URL(origin);
        return u.protocol === "http:" && u.host === host;
      } catch {
        return false;
      }
    };
    const tokenBuf = token ? Buffer.from(token) : null;
    const authorized = req => {
      if (!tokenBuf) {
        return true;
      }
      const got = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const a = Buffer.from(got);
      return a.length === tokenBuf.length && timingSafeEqual(a, tokenBuf);
    };

    const server = http.createServer((req, res) => {
      // DNS-rebinding and drive-by protection: only loopback names, and no
      // cross-site browser origin may talk to this server.
      if (!localHost(req.headers.host)) {
        return send(res, 403, { error: "forbidden host" });
      }
      if (req.headers.origin && !sameOrigin(req.headers.origin, req.headers.host)) {
        return send(res, 403, { error: "forbidden origin" });
      }
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/health" && req.method === "GET") {
        return send(res, 200, { ok: true, name: "deepfox", version: VERSION });
      }
      if (url.pathname !== "/mcp" && url.pathname !== "/") {
        return send(res, 404, { error: "not found; the MCP endpoint is /mcp" });
      }
      if (!authorized(req)) {
        return send(res, 401, { error: "missing or wrong bearer token" }, { "WWW-Authenticate": "Bearer" });
      }
      if (req.method === "GET") {
        if ((req.headers.accept ?? "").includes("text/event-stream")) {
          // No server-initiated messages; clients fall back to plain POST.
          return send(res, 405, { error: "this server does not open an SSE stream" }, { Allow: "POST, DELETE" });
        }
        return send(res, 200, { name: "deepfox", version: VERSION, mcp: "POST JSON-RPC to /mcp", ...status() });
      }
      if (req.method === "DELETE") {
        sessions.delete(req.headers["mcp-session-id"]);
        return send(res, 200, {});
      }
      if (req.method !== "POST") {
        return send(res, 405, { error: "method not allowed" }, { Allow: "POST, DELETE" });
      }
      if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return send(res, 415, { error: "Content-Type must be application/json" });
      }
      const chunks = [];
      let size = 0;
      req.on("data", c => {
        size += c.length;
        if (size > 64 * 1024 * 1024) {
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", async () => {
        let msg;
        try {
          msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        }
        const batch = Array.isArray(msg) ? msg : [msg];
        const headers = {};
        if (batch.some(m => m?.method === "initialize")) {
          const sid = randomUUID();
          sessions.add(sid);
          headers["Mcp-Session-Id"] = sid;
        }
        const responses = (await Promise.all(batch.map(m => this.handle(m)))).filter(Boolean);
        if (!responses.length) {
          return send(res, 202, undefined, headers);
        }
        send(res, 200, Array.isArray(msg) ? responses : responses[0], headers);
      });
    });
    // Long tool calls (page loads, downloads) must not be cut off.
    server.requestTimeout = 0;
    server.headersTimeout = 60000;
    server.keepAliveTimeout = 120000;
    return new Promise((resolve, reject) => {
      server.once("error", e => {
        reject(
          e.code === "EADDRINUSE"
            ? new UserError(`Port ${port} is already in use (another deepfox?). Pick one with --port, or --port 0 for any free port.`)
            : e
        );
      });
      server.listen(port, "127.0.0.1", () => {
        const actual = server.address().port;
        log(`MCP server listening on http://127.0.0.1:${actual}/mcp${token ? " (bearer token required)" : ""}`);
        resolve({ server, port: actual, url: `http://127.0.0.1:${actual}/mcp` });
      });
    });
  }
}
