// MCP Streamable HTTP for a server that sits behind a gateway in the same pod: stateless, JSON responses, no SSE.
// There is no login here, so it listens on 127.0.0.1 only and refuses requests made for another host name
// (DNS rebinding) or by a web page (Origin).
import { createServer } from "node:http";

const MAX_BODY = 1024 * 1024;
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export function serveHttp(respond, port, path = "/mcp") {
  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, body === undefined ? {} : { "Content-Type": "application/json" });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const error = (status, message) => send(status, { jsonrpc: "2.0", id: null, error: { code: -32600, message } });
    if (!LOOPBACK.test(req.headers.host || "")) return error(421, "invalid Host header");
    if (req.headers.origin) return error(403, "requests from web pages are not allowed");
    if (new URL(req.url, "http://localhost").pathname !== path) return error(404, "not found");
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); return error(405, "use POST"); }
    let msg;
    try {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) { res.setHeader("Connection", "close"); return error(413, "request too large"); }
        chunks.push(c);
      }
      msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch { return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return error(400, "send one JSON-RPC message");
    try {
      const out = await respond(msg);
      return out ? send(200, out) : send(202); // notifications and responses get no body
    } catch (e) {
      return send(200, { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32603, message: e.message } });
    }
  });
  server.listen(port, "127.0.0.1");
  return server;
}
