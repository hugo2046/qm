import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

interface Call {
  method: string;
  url: string;
  portalIdentity?: string;
}
const calls: Call[] = [];
const core = createServer((req: IncomingMessage, res) => {
  req.resume();
  req.on("end", () => {
    const pid = req.headers["x-portal-identity"];
    const portalIdentity = Array.isArray(pid) ? pid[0] : pid;
    calls.push({ method: req.method ?? "GET", url: req.url ?? "", portalIdentity });
    const url = req.url ?? "";
    if (url.startsWith("/v1/files/missing/content")) {
      res.writeHead(404, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ error: "not_found" }));
    }
    if (!portalIdentity) {
      res.writeHead(401, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ error: "unauthorized", message: "portal identity required" }));
    }
    if (!url.includes("/content")) {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify(req.method === "GET" ? { owned: [], shared: [] } : { ok: true }));
    }
    res.writeHead(200, { "content-type": "image/png", "content-length": "4" });
    res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });
});
await new Promise<void>((resolve) => core.listen(0, resolve));

process.env.CORE_API_URL = `http://localhost:${(core.address() as AddressInfo).port}`;
process.env.CORE_SIGNING_SECRET = "file-content-portal-identity-test";
process.env.WEB_UI_PRINCIPALS = "alice";

const { handler } = await import("../server/index.ts");
const surface = createServer((req, res) => void handler(req, res));
await new Promise<void>((resolve) => surface.listen(0, resolve));
const base = `http://localhost:${(surface.address() as AddressInfo).port}`;
const headers = { cookie: "webuiuser=alice", "x-portal-identity": "tok-file-view" };

test.after(() => {
  surface.close();
  core.close();
});

test("file content forwards the portal identity so core's viewer gate is satisfied", async () => {
  const before = calls.length;
  const r = await fetch(`${base}/api/files/f1/content`, { headers });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /image\/png/);
  assert.equal((await r.arrayBuffer()).byteLength, 4);
  const coreCall = calls.slice(before).find((c) => c.method === "GET" && c.url.startsWith("/v1/files/f1/content"));
  assert.equal(
    coreCall?.portalIdentity,
    "tok-file-view",
    "web-ui must forward x-portal-identity — dropping it 401s and breaks every inline image",
  );
  assert.match(coreCall?.url ?? "", /[?&]viewer=alice(&|$)/, "web-ui must send viewer alongside the token");
});

test("a missing file is still relayed as not_found (404), not upstream_error", async () => {
  const r = await fetch(`${base}/api/files/missing/content`, { headers });
  assert.equal(r.status, 404);
  assert.equal(((await r.json()) as { error?: string }).error, "not_found");
});

test("file lists forward trash status without accepting a forged viewer", async () => {
  const r = await fetch(`${base}/api/files?status=trash&scope=personal%3Aalice&viewer=bob`, { headers });
  assert.equal(r.status, 200);
  const call = calls.at(-1)!;
  const url = new URL(call.url, base);
  assert.equal(url.searchParams.get("status"), "trash");
  assert.equal(url.searchParams.get("scope"), "personal:alice");
  assert.equal(url.searchParams.get("viewer"), "alice");
  assert.equal(call.portalIdentity, "tok-file-view");
});

for (const [method, suffix] of [
  ["DELETE", ""],
  ["POST", "/restore"],
]) {
  test(`${method} file mutation forwards verified viewer and portal proof`, async () => {
    const r = await fetch(`${base}/api/files/f1${suffix}?viewer=bob&actor=bob`, { method, headers });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
    const call = calls.at(-1)!;
    const url = new URL(call.url, base);
    assert.equal(call.method, method);
    assert.equal(url.pathname, `/v1/files/f1${suffix}`);
    assert.equal(url.searchParams.get("viewer"), "alice");
    assert.equal(url.searchParams.has("actor"), false);
    assert.equal(call.portalIdentity, "tok-file-view");
  });

  test(`${method} file mutation rejects signed out requests before core`, async () => {
    const before = calls.length;
    const r = await fetch(`${base}/api/files/f1${suffix}`, { method });
    assert.equal(r.status, 401);
    assert.equal(calls.length, before);
  });
}
