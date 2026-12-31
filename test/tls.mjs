// HTTPS interception proof against a local TLS server and CONNECT proxy.
// Certificates/keys under fixtures/tls are public test fixtures, NOT secrets.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import { SessionManager } from "../src/manager.mjs";
import { startProxy } from "./server.mjs";
import { ROOT } from "../src/util.mjs";
const fixtures = path.join(ROOT, "test", "fixtures", "tls");
const server = https.createServer({ key: fs.readFileSync(path.join(fixtures, "server-key.pem")), cert: fs.readFileSync(path.join(fixtures, "server.pem")) }, (req, res) => {
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end("<!doctype html><title>Trusted local TLS</title><h1>Intercepted TLS works</h1>");
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const url = `https://127.0.0.1:${server.address().port}/`;
const proxy = await startProxy();
const manager = new SessionManager();
try {
  const { session: s } = await manager.start({ profile_mode: "temp" });
  console.log("[TLS] untrusted CA is rejected by default");
  const rejected = await s.call("tabs.navigate", { url });
  assert.equal(rejected.errorPage?.kind, "about:certerror", JSON.stringify(rejected));
  console.log("[TLS] importing the DER CA trusts this CA without disabling verification");
  const imported = await s.call("net.trust_ca", { path: path.join(fixtures, "ca.der") });
  assert.equal(imported.trusted, true);
  await s.call("net.proxy", { url: proxy.url });
  const trusted = await s.call("tabs.navigate", { url });
  assert.equal(trusted.title, "Trusted local TLS", JSON.stringify(trusted));
  assert.equal(trusted.errorPage, undefined);
  assert.ok(proxy.seen.some(r => r.method === "CONNECT"));
  // PEM import is supported too.
  assert.equal((await s.call("net.trust_ca", { path: path.join(fixtures, "ca.pem") })).trusted, true);
  const data = await s.call("net.request", { url });
  assert.equal(data.status, 200);
  assert.ok(data.body.text.includes("Intercepted TLS works"));
  console.log("TLS proxy and CA import checks passed");
} finally {
  await manager.stopAll();
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  proxy.server.closeAllConnections();
  await proxy.close();
}
process.exit(0);
