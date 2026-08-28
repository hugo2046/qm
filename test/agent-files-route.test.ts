import "./support/auto-fake-sprites.ts";

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { buildApp, type BuiltApp } from "../src/wiring.ts";
import { createServer } from "../src/api/server.ts";
import { signedRequestHeaders } from "../src/auth/source-auth-sign.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { contentTypeWithUtf8Charset } from "../src/api/http.ts";
import { fileArtifactId } from "../src/files/file-artifact-store.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { scopeId } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";

const SECRET = "agent-files-secret".repeat(3);

it("detects charset parameters outside quoted parameter values", () => {
  assert.equal(
    contentTypeWithUtf8Charset('text/plain; note="x;charset=bogus"'),
    'text/plain; note="x;charset=bogus"; charset=utf-8',
  );
  assert.equal(
    contentTypeWithUtf8Charset("text/plain; format=flowed; charset=iso-8859-1"),
    "text/plain; format=flowed; charset=iso-8859-1",
  );
  assert.equal(
    contentTypeWithUtf8Charset("text/plain; format=flowed; ChArSeT = utf-16"),
    "text/plain; format=flowed; ChArSeT = utf-16",
  );
  assert.equal(contentTypeWithUtf8Charset('text/plain; note="one;two"'), 'text/plain; note="one;two"; charset=utf-8');
});

describe("agent files self-API", async () => {
  let server: Server;
  let base: string;
  let built: BuiltApp;
  let mineId: string;
  let theirsId: string;
  let encodedId: string;
  let binaryId: string;

  const capFor = (actorId: string) =>
    mintCapabilityToken(
      {
        actorId,
        scopeId: scopeId("personal", actorId),
        aud: CONTROL_PLANE_AUD,
        exp: Date.now() + CAPABILITY_TTL_MS,
      },
      SECRET,
    );

  const get = async (path: string, token?: string) =>
    fetch(`${base}${path}`, { headers: token ? { "x-agent-capability": token } : {} });

  before(async () => {
    built = buildApp(testConfig({ signingSecret: SECRET }));
    server = createServer(built.app, { signingSecret: SECRET });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
    mineId = fileArtifactId("mine", "out", 0);
    theirsId = fileArtifactId("theirs", "out", 0);
    encodedId = fileArtifactId("encoded", "out", 0);
    binaryId = fileArtifactId("binary", "out", 0);
    await built.files.put({
      id: mineId,
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      name: "mine.txt",
      path: `artifacts/${mineId}/mine.txt`,
      mimetype: "text/plain",
      data: Buffer.from("mine"),
      direction: "out",
    });
    await built.files.put({
      id: theirsId,
      ownerScopeId: scopeId("personal", "U2"),
      createdBy: "U2",
      name: "theirs.txt",
      path: `artifacts/${theirsId}/theirs.txt`,
      mimetype: "text/plain",
      data: Buffer.from("theirs"),
      direction: "out",
    });
    await built.files.put({
      id: encodedId,
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      name: "encoded.json",
      path: `artifacts/${encodedId}/encoded.json`,
      mimetype: "application/json; charset=iso-8859-1",
      data: Buffer.from("{}"),
      direction: "out",
    });
    await built.files.put({
      id: binaryId,
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      name: "binary.png",
      path: `artifacts/${binaryId}/binary.png`,
      mimetype: "image/png",
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      direction: "out",
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("requires a capability token", async () => {
    assert.equal((await get("/v1/files")).status, 401);
  });

  it("lists only files visible to the capability actor", async () => {
    const res = await get("/v1/files", await capFor("U1"));
    assert.equal(res.status, 200);
    const page = (await res.json()) as { owned: Array<{ id: string }>; shared: Array<{ id: string }> };
    assert.deepEqual(page.owned.map((file) => file.id).sort(), [mineId, encodedId, binaryId].sort());
    assert.deepEqual(page.shared, []);
  });

  it("returns 404 for another principal's file content", async () => {
    const res = await get(`/v1/files/${theirsId}/content`, await capFor("U1"));
    assert.equal(res.status, 404);
  });

  it("adds UTF-8 to textual file content without changing explicit charsets or binary types", async () => {
    const token = await capFor("U1");
    const text = await get(`/v1/files/${mineId}/content`, token);
    const encoded = await get(`/v1/files/${encodedId}/content`, token);
    const binary = await get(`/v1/files/${binaryId}/content`, token);

    assert.equal(text.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(encoded.headers.get("content-type"), "application/json; charset=iso-8859-1");
    assert.equal(binary.headers.get("content-type"), "image/png");
    await Promise.all([text.arrayBuffer(), encoded.arrayBuffer(), binary.arrayBuffer()]);
  });
});

describe("file lifecycle HTTP authorization", () => {
  const portalSecret = "file-trash-portal-secret".repeat(3);
  const capabilitySecret = "file-trash-capability-secret".repeat(3);
  let built: BuiltApp;
  let server: Server;
  let base: string;
  let requestTimestamp = Math.floor(Date.now() / 1000) - 60;
  const request = async (method: string, path: string, actor?: string, sign = true) => {
    const headers = sign ? signedRequestHeaders(SECRET, method, path, "", {}, ++requestTimestamp) : {};
    if (actor)
      headers["x-portal-identity"] = await mintSignedPayload({ p: actor, exp: Date.now() + 60_000 }, portalSecret);
    return fetch(`${base}${path}`, { method, headers });
  };
  before(async () => {
    built = buildApp(testConfig({ signingSecret: SECRET }));
    server = createServer(built.app, {
      signingSecret: SECRET,
      portalIdentitySecret: portalSecret,
      capabilitySecret,
      requireSignedPortalIdentity: true,
      identity: built.identity,
      files: built.files,
      admin: built.admin,
      auditLog: built.auditLog,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
    for (const [id, owner] of [
      ["mine", "U1"],
      ["other", "U2"],
    ]) {
      await built.files.put({
        id: id!,
        ownerScopeId: scopeId("personal", owner!),
        createdBy: owner!,
        name: "file.txt",
        path: `${id}.txt`,
        mimetype: "text/plain",
        data: Buffer.from(id!),
        direction: "out",
      });
    }
  });
  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("requires source authentication plus a matching verified viewer and refuses capability mutations", async () => {
    for (const [method, path] of [
      ["DELETE", "/v1/files/mine?viewer=U1"],
      ["POST", "/v1/files/mine/restore?viewer=U1"],
    ]) {
      assert.equal((await request(method!, path!, undefined, false)).status, 401);
      assert.equal((await request(method!, path!)).status, 401);
      assert.equal((await request(method!, path!, "U2")).status, 403);
      const token = await mintCapabilityToken(
        {
          actorId: "U1",
          scopeId: scopeId("personal", "U1"),
          aud: CONTROL_PLANE_AUD,
          liveActor: true,
          exp: Date.now() + CAPABILITY_TTL_MS,
        },
        capabilitySecret,
      );
      assert.equal((await fetch(`${base}${path}`, { method, headers: { "x-agent-capability": token } })).status, 403);
    }
    assert.ok(await built.files.get("mine"));
  });

  it("serves active and trash lists, blocks reads while trashed, and restores the same file", async () => {
    assert.equal((await request("GET", "/v1/files?viewer=U1&status=unknown", "U1")).status, 400);
    assert.equal((await request("DELETE", "/v1/files/other?viewer=U1", "U1")).status, 404);
    const trashed = await request("DELETE", "/v1/files/mine?viewer=U1", "U1");
    assert.equal(trashed.status, 200);
    assert.deepEqual(await trashed.json(), { ok: true });
    assert.equal((await request("GET", "/v1/files/mine/content?viewer=U1", "U1")).status, 404);
    const token = await mintCapabilityToken(
      {
        actorId: "U1",
        scopeId: scopeId("personal", "U1"),
        aud: CONTROL_PLANE_AUD,
        exp: Date.now() + CAPABILITY_TTL_MS,
      },
      capabilitySecret,
    );
    assert.equal(
      (await fetch(`${base}/v1/files/mine/content`, { headers: { "x-agent-capability": token } })).status,
      404,
    );
    assert.deepEqual(
      ((await (await request("GET", "/v1/files?viewer=U1&status=active", "U1")).json()) as any).owned,
      [],
    );
    const trash = (await (await request("GET", "/v1/files?viewer=U1&status=trash", "U1")).json()) as any;
    assert.equal(trash.owned[0].id, "mine");
    assert.equal(trash.owned[0].canManage, true);
    assert.equal(trash.owned[0].openable, false);
    assert.equal((await request("POST", "/v1/files/mine/restore?viewer=U2", "U2")).status, 404);
    assert.equal((await request("POST", "/v1/files/mine/restore?viewer=U1", "U1")).status, 200);
    assert.equal(await (await request("GET", "/v1/files/mine/content?viewer=U1", "U1")).text(), "mine");
  });

  it("does not accept inactive personal or admin identities", async () => {
    await built.identity.deactivate("U1");
    assert.equal((await request("DELETE", "/v1/files/mine?viewer=U1", "U1")).status, 401);
    await built.identity.reactivate("U1");
    await built.identity.deactivate("admin-alice");
    assert.equal((await request("DELETE", "/v1/admin/files/mine", "admin-alice")).status, 401);
    await built.identity.reactivate("admin-alice");
  });

  it("does not let a capability-only admin mutate files", async () => {
    const token = await mintCapabilityToken(
      {
        actorId: "admin-alice",
        scopeId: scopeId("personal", "admin-alice"),
        aud: CONTROL_PLANE_AUD,
        liveActor: true,
        exp: Date.now() + CAPABILITY_TTL_MS,
      },
      capabilitySecret,
    );
    for (const [method, path] of [
      ["DELETE", "/v1/admin/files/mine"],
      ["POST", "/v1/admin/files/mine/restore"],
    ]) {
      assert.equal((await fetch(`${base}${path}`, { method, headers: { "x-agent-capability": token } })).status, 403);
    }
    assert.ok(await built.files.get("mine"));
  });
});

it("source-authenticated surfaces can manage personal files without enabling anonymous or mismatched actors", async () => {
  const portalSecret = "source-file-portal-secret".repeat(3);
  const built = buildApp(testConfig({ signingSecret: SECRET }));
  const server = createServer(built.app, {
    signingSecret: SECRET,
    portalIdentitySecret: portalSecret,
    identity: built.identity,
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  let timestamp = Math.floor(Date.now() / 1000) - 60;
  try {
    await built.files.put({
      id: "source-owned",
      ownerScopeId: "personal:U1",
      createdBy: "U1",
      name: "notes.txt",
      path: "notes.txt",
      mimetype: "text/plain",
      data: Buffer.from("notes"),
      direction: "in",
    });
    const path = "/v1/files/source-owned?viewer=U1";
    assert.equal((await fetch(`${base}${path}`, { method: "DELETE" })).status, 401);
    const mismatched = signedRequestHeaders(SECRET, "DELETE", path, "", {}, ++timestamp);
    mismatched["x-portal-identity"] = await mintSignedPayload({ p: "U2", exp: Date.now() + 60_000 }, portalSecret);
    assert.equal((await fetch(`${base}${path}`, { method: "DELETE", headers: mismatched })).status, 403);
    assert.equal(
      (
        await fetch(`${base}${path}`, {
          method: "DELETE",
          headers: signedRequestHeaders(SECRET, "DELETE", path, "", {}, ++timestamp),
        })
      ).status,
      200,
    );
    const restore = "/v1/files/source-owned/restore?viewer=U1";
    assert.equal(
      (
        await fetch(`${base}${restore}`, {
          method: "POST",
          headers: signedRequestHeaders(SECRET, "POST", restore, "", {}, ++timestamp),
        })
      ).status,
      200,
    );
    await built.identity.deactivate("U1");
    assert.equal(
      (
        await fetch(`${base}${path}`, {
          method: "DELETE",
          headers: signedRequestHeaders(SECRET, "DELETE", path, "", {}, ++timestamp),
        })
      ).status,
      404,
    );
    assert.ok(await built.files.get("source-owned"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
