process.env.HOWEN_VSS_NO_STDIO = "1";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { serveHttp } from "./http.mjs";

const m = await import("./howen-vss-mcp.mjs");
const listen = (s) => new Promise((r) => (s.listening ? r() : s.once("listening", r)));
function request(port, { method = "POST", path = "/mcp", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : null }));
    });
    r.on("error", reject); r.end(body);
  });
}
const rpc = (id, method, params) => JSON.stringify({ jsonrpc: "2.0", id, method, params });

test("HTTP answers requests, accepts notifications and refuses everything else", async () => {
  const srv = serveHttp(m.respond, 0);
  await listen(srv);
  const port = srv.address().port;
  try {
    assert.equal(srv.address().address, "127.0.0.1");
    const init = await request(port, { body: rpc(1, "initialize", { protocolVersion: "2025-06-18" }) });
    assert.equal(init.body.result.serverInfo.name, "howen-vss");
    assert.equal((await request(port, { body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status, 202);
    const tools = (await request(port, { body: rpc(2, "tools/list") })).body.result.tools;
    assert.ok(tools.length >= 7 && tools.every((t) => t.annotations.readOnlyHint));
    assert.equal((await request(port, { headers: { Host: "evil.example" }, body: rpc(3, "ping") })).status, 421);
    assert.equal((await request(port, { headers: { Origin: "http://localhost" }, body: rpc(3, "ping") })).status, 403);
    assert.equal((await request(port, { method: "GET" })).status, 405);
    assert.equal((await request(port, { path: "/", body: rpc(3, "ping") })).status, 404);
    assert.equal((await request(port, { body: "{" })).status, 400);
    assert.equal((await request(port, { body: "[]" })).status, 400);
    assert.equal((await request(port, { body: "x".repeat(1024 * 1024 + 1) })).status, 413);
    assert.equal((await request(port, { body: rpc(4, "ping") })).status, 200);
  } finally { srv.close(); }
});

test("concurrent calls share one login", async () => {
  let logins = 0;
  const vss = http.createServer((req, res) => {
    req.resume(); req.on("end", () => {
      if (!req.url.endsWith("apiLogin.action")) return res.end(JSON.stringify({ status: 10025 }));
      logins++; setTimeout(() => res.end(JSON.stringify({ status: 10000, data: { token: "T" } })), 50);
    });
  }).listen(0, "127.0.0.1");
  await listen(vss);
  try {
    await m.loadClusters(true, async () => [{ name: "x", serverUrl: `http://127.0.0.1:${vss.address().port}`, username: "u", password: "p" }]);
    const call = () => m.respond({ id: 1, method: "tools/call", params: { name: "vss_find_device", arguments: { keyword: "1" } } });
    const out = await Promise.all([call(), call(), call()]);
    assert.ok(out.every((o) => JSON.parse(o.result.content[0].text).errors.length === 0));
    assert.equal(logins, 1);
  } finally { vss.close(); }
});

test("device settings hide passwords", () => {
  assert.deepEqual(m.hideSecrets({ WIFI: { ssid: "a", password: "x", wifiPwd: "y", pwd: "" }, SERVER: [{ ip: "1", FtpPsw: 5 }] }),
    { WIFI: { ssid: "a", password: "***", wifiPwd: "***", pwd: "" }, SERVER: [{ ip: "1", FtpPsw: "***" }] });
});

for (const [file, prefix] of [["howen-vss-mcp.mjs", "HOWEN_VSS"], ["meitrack-ms03-mcp.mjs", "MEITRACK_MS03"]]) {
  test(`${file} serves HTTP or stdio from the command line`, async () => {
    const env = { PATH: process.env.PATH };
    const free = http.createServer().listen(0, "127.0.0.1");
    await listen(free);
    const port = free.address().port;
    await new Promise((r) => free.close(r));
    const p = spawn(process.execPath, [file], { env: { ...env, [`${prefix}_HTTP_PORT`]: String(port) }, stdio: ["ignore", "ignore", "inherit"] });
    try {
      let r;
      for (let i = 0; i < 50 && !r; i++) { r = await request(port, { body: rpc(1, "tools/list") }).catch(() => null); if (!r) await new Promise((x) => setTimeout(x, 100)); }
      assert.ok(r.body.result.tools.length > 0);
    } finally { p.kill(); }
    const s = spawn(process.execPath, [file], { env });
    let out = ""; s.stdout.on("data", (d) => (out += d));
    s.stdin.end("bad\n" + rpc(7, "ping") + "\n");
    await new Promise((r) => s.on("close", r));
    const lines = out.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.error?.code ?? l.id), [-32700, 7]);
  });
}
