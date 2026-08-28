import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { buildApp } from "../src/wiring.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { createMemoryConfigStore, type PersistedScopedFlag } from "../src/resolution/config-store.ts";
import { createMemoryMap } from "../src/persistence/durable-map.ts";
import { scopeId, type TurnRequest } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { artifactPath, fileArtifactId } from "../src/files/file-artifact-store.ts";
import { createResolutionService } from "../src/resolution/resolution-service.ts";

const org = scopeId("org", "default-org");
const internalActor = { externalId: "U1" };
const guest = { externalId: "G9", isExternalGuest: true };

function externalChannelTurn(surface: string): TurnRequest {
  return {
    surface,
    actor: internalActor,
    conversation: { kind: "channel", threadRef: "ch:C1:t1", channelRef: "C1", audience: [internalActor, guest] },
    text: "hello channel",
  };
}

function freshApp() {
  return buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "esp-")) }));
}

for (const scenario of [
  "unknown",
  "private",
  "off",
  "unshared",
  "personal",
  "deactivated",
  "internal-audience",
  "org",
] as const) {
  test(`shared artifact reads preserve the existing audience policy: ${scenario}`, async () => {
    const built = freshApp();
    built.config.setExternalSlackParticipants(org, scenario !== "off");
    await Promise.resolve();
    const id = fileArtifactId(`external-artifact:${scenario}`, "in", 0);
    const path = artifactPath(id, "notes.txt");
    await built.files.put({
      id,
      ownerScopeId: "personal:U1",
      createdBy: "U1",
      name: "notes.txt",
      path,
      mimetype: "text/plain",
      data: Buffer.from("channel artifact"),
      direction: "in",
    });
    if (scenario !== "unshared") {
      const grantee = scenario === "personal" ? "personal:U2" : "channel:C1";
      await built.acl.grant({
        ownerScopeId: "personal:U1",
        ref: path,
        granteeScopeId: scenario === "org" ? org : grantee,
        permission: "read",
        grantedBy: "U1",
      });
    }
    if (scenario === "private") {
      await built.directory.replace([{ principalId: "U2", displayName: "Member", type: "internal" }]);
      await built.directory.replaceChannels(
        [{ channelId: "C1", name: "external", isPrivate: true, isExternal: true }],
        [{ channelId: "C1", principalId: "U2" }],
      );
    }
    if (scenario === "deactivated") {
      const resolve = built.files.resolveByOwnerPaths.bind(built.files);
      built.files.resolveByOwnerPaths = async (refs) => {
        await built.identity.deactivate("G9");
        return resolve(refs);
      };
    }
    if (scenario === "org") {
      const resolution = await createResolutionService("default-org", built.config, built.acl).resolve(
        {
          kind: "channel",
          channelRef: "C1",
          threadRef: "external-artifact:org",
          audience: [
            { id: "U2", type: "internal" },
            { id: "G9", type: "guest" },
          ],
        },
        { id: "U2", type: "internal" },
      );
      assert.deepEqual(
        resolution.grantedHandles.map((handle) => handle.ownerPath),
        [path],
      );
    }
    const result = await built.app.turn({
      surface: "slack",
      actor: { externalId: "U2" },
      conversation: {
        kind: "channel",
        channelRef: "C1",
        threadRef: `external-artifact:${scenario}`,
        audience: [{ externalId: "U2" }, scenario === "internal-audience" ? { externalId: "U3" } : guest],
      },
      text: "!read shared/notes.txt",
    });
    if (scenario === "off") assert.equal(result.status, "refused");
    else {
      assert.equal(result.status, "ok", result.reason);
      if (scenario === "unknown" || scenario === "private" || scenario === "internal-audience" || scenario === "org")
        assert.equal(result.reply, "channel artifact");
      else assert.match(result.reply ?? "", /no file/);
    }
  });
}

test("external-slack-participants: default off; the org flip is what turns it on", () => {
  const c = createMemoryConfigStore("default-org");
  assert.equal(c.getExternalSlackParticipants(org), false);
  c.setExternalSlackParticipants(org, true);
  assert.equal(c.getExternalSlackParticipants(org), true);
  c.setExternalSlackParticipants(org, false);
  assert.equal(c.getExternalSlackParticipants(org), false);
});

test("external-slack-participants: the durable read sees a flip from another instance without a restart", async () => {
  const store = createMemoryMap<PersistedScopedFlag>();
  const a = createMemoryConfigStore("default-org", { externalSlackParticipants: store });
  const b = createMemoryConfigStore("default-org", { externalSlackParticipants: store });

  a.setExternalSlackParticipants(org, true);
  await Promise.resolve();

  assert.equal(b.getExternalSlackParticipants(org), false, "the sibling's stale read-cache hasn't seen the flip");
  assert.equal(await b.getExternalSlackParticipantsDurable(org), true, "but the durable read picks it up at once");
});

test("a Slack channel turn with an external in the audience is refused while the toggle is off", async () => {
  const { app } = freshApp();
  const res = await app.turn(externalChannelTurn("slack"));
  assert.equal(res.status, "refused");
  assert.match(res.reason ?? "", /internal-only/);
});

test("with the toggle on, an internal actor may drive a Slack turn in a room with an external", async () => {
  const built = freshApp();
  built.config.setExternalSlackParticipants(org, true);
  await Promise.resolve();
  const res = await built.app.turn(externalChannelTurn("slack"));
  assert.equal(res.status, "ok");
  assert.match(res.reply ?? "", /You said: hello channel/);
});

test("the toggle relaxes only Slack: a non-Slack surface with an external audience stays refused", async () => {
  const built = freshApp();
  built.config.setExternalSlackParticipants(org, true);
  await Promise.resolve();
  const res = await built.app.turn(externalChannelTurn("test"));
  assert.equal(res.status, "refused");
  assert.match(res.reason ?? "", /internal-only/);
});

test("the toggle never lets an external actor interact", async () => {
  const built = freshApp();
  built.config.setExternalSlackParticipants(org, true);
  await Promise.resolve();
  const res = await built.app.turn({
    surface: "slack",
    actor: guest,
    conversation: { kind: "channel", threadRef: "ch:C1:t2", channelRef: "C1", audience: [internalActor, guest] },
    text: "hi",
  });
  assert.equal(res.status, "refused");
  assert.match(res.reason ?? "", /internal-only/);
});

test("a bot assertion can enter the turn pipeline", async () => {
  const built = freshApp();
  const res = await built.app.turn({
    surface: "slack",
    actor: { externalId: "B1", isBot: true },
    conversation: { kind: "dm", threadRef: "dm:B1:t1" },
    text: "hello",
  });
  assert.equal(res.status, "ok");
  assert.equal((await built.runs.list()).length, 1);
});

test("admin resource: org-only PUT, read-back, and the surface-config echo", async () => {
  const built = freshApp();
  const server = createInsecureTestServer(built.app, {
    config: built.config,
    admin: built.admin,
    auditLog: built.auditLog,
    acl: built.acl,
    serviceCreds: built.serviceCreds,
  });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const ADMIN = { "content-type": "application/json", "x-admin-actor": "admin-alice@default-org" };
  try {
    const notOrg = await fetch(`${base}/v1/admin/scopes/personal:u1/external-slack-participants`, {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({ on: true }),
    });
    assert.equal(notOrg.status, 400);

    const put = await fetch(`${base}/v1/admin/scopes/org:default-org/external-slack-participants`, {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({ on: true }),
    });
    assert.equal(put.status, 200);

    const read = await fetch(`${base}/v1/admin/scopes/org:default-org`, { headers: ADMIN });
    assert.equal(((await read.json()) as { externalSlackParticipants?: boolean }).externalSlackParticipants, true);

    const surf = await fetch(`${base}/v1/surface-config`);
    assert.equal(((await surf.json()) as { externalSlackParticipants?: boolean }).externalSlackParticipants, true);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
