import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { createPostgresAuditLog } from "../src/admin/postgres-audit-log.ts";
import { fileArtifactId, type PutFileInput } from "../src/files/file-artifact-store.ts";
import { scopeId } from "../src/types.ts";

const URL = process.env.DATABASE_URL;
const skip = URL ? false : "set DATABASE_URL (a Postgres) to run the Postgres file-artifact-store tests";

const owner = scopeId("channel", "C1");
const other = scopeId("personal", "U9");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x7f]);

beforeEach(async () => {
  if (!URL) return;
  const pg = (await import("pg")).default;
  const p = new pg.Pool({ connectionString: URL });
  await p.query("DROP TABLE IF EXISTS file_artifacts CASCADE");
  await p.query("DROP TABLE IF EXISTS audit_log CASCADE");
  await p.query("DROP TABLE IF EXISTS audit_events CASCADE");
  await p.end();
});

function put(over: Partial<PutFileInput> = {}): PutFileInput {
  return {
    id: fileArtifactId("run-1", "out", 0),
    ownerScopeId: owner,
    createdBy: "U1",
    name: "flag.png",
    path: "artifacts/flag.png",
    mimetype: "image/png",
    data: PNG,
    direction: "out",
    createdInScope: owner,
    createdAt: 1000,
    ...over,
  };
}

test("pg put is an idempotent upsert by deterministic id (no dup, no byte re-store)", { skip }, async () => {
  const bytes = createMemoryDurableByteStore();
  let putCount = 0;
  const counting = {
    put: (s: never, o: never) => {
      putCount++;
      return bytes.put(s, o);
    },
    open: bytes.open,
    delete: bytes.delete,
  };
  const store = createPostgresFileArtifactStore(URL!, counting as never);

  const first = await store.put(put());
  assert.equal(first.created, true);
  const second = await store.put(put({ name: "renamed.png" }));
  assert.equal(second.created, false);
  assert.equal(second.artifact.name, "flag.png", "existing row returned unchanged");
  assert.equal(putCount, 1, "no byte re-store on requeue");
  assert.equal((await store.listOwnedByScopes([owner])).files.length, 1);
});

test("pg listOwnedByScopes: recency DESC, scope-filtered, keyset-paginated", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.put(put({ id: "a", path: "p/a", data: Buffer.from("a"), createdAt: 100 }));
  await store.put(put({ id: "b", path: "p/b", data: Buffer.from("b"), createdAt: 200 }));
  await store.put(put({ id: "c", path: "p/c", data: Buffer.from("c"), createdAt: 300 }));
  await store.put(put({ id: "z", ownerScopeId: other, path: "p/z", data: Buffer.from("z"), createdAt: 999 }));

  assert.deepEqual(
    (await store.listOwnedByScopes([owner])).files.map((f) => f.id),
    ["c", "b", "a"],
  );
  const p1 = await store.listOwnedByScopes([owner], { limit: 2 });
  assert.deepEqual(
    p1.files.map((f) => f.id),
    ["c", "b"],
  );
  assert.ok(p1.nextCursor);
  const p2 = await store.listOwnedByScopes([owner], { limit: 2, cursor: p1.nextCursor! });
  assert.deepEqual(
    p2.files.map((f) => f.id),
    ["a"],
  );
  assert.equal(p2.nextCursor, undefined);
});

test("pg listOwnedByScopes: created-scope and enabled filters compose", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.put(put({ id: "a", path: "p/a", data: Buffer.from("a"), createdAt: 100 }));
  await store.put(put({ id: "b", ownerScopeId: other, path: "p/b", data: Buffer.from("b"), createdAt: 200 }));
  await store.put(put({ id: "c", path: "p/c", data: Buffer.from("c"), createdInScope: other, createdAt: 300 }));
  await store.put(put({ id: "d", ownerScopeId: other, path: "p/d", data: Buffer.from("d"), createdAt: 400 }));
  await store.setEnabled("d", false);

  const visible = await store.listOwnedByScopes([owner, other], { createdInScope: owner });
  assert.deepEqual(
    visible.files.map((f) => f.id),
    ["b", "a"],
  );
  const all = await store.listOwnedByScopes([owner, other], { createdInScope: owner, includeDisabled: true });
  assert.deepEqual(
    all.files.map((f) => f.id),
    ["d", "b", "a"],
  );
});

test("pg scoped file pages have a matching enabled recency index", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.listOwnedByScopes([owner], { createdInScope: owner });
  const pg = (await import("pg")).default;
  const raw = new pg.Pool({ connectionString: URL });
  try {
    const result = await raw.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'file_artifacts_scope_created'");
    assert.match(
      result.rows[0]?.indexdef ?? "",
      /\(created_in_scope, created_at DESC, id DESC\).*WHERE \(enabled = true\)/,
    );
  } finally {
    await raw.end();
  }
});

test("pg resolveByOwnerPaths returns the shared set; disabled excluded", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.put(put({ id: "r1", path: "p/r1", data: Buffer.from("1") }));
  await store.put(put({ id: "r2", path: "p/r2", data: Buffer.from("2") }));

  assert.deepEqual(
    (await store.resolveByOwnerPaths([{ ownerScopeId: owner, path: "p/r1" }])).map((f) => f.id),
    ["r1"],
  );
  await store.setEnabled("r1", false);
  assert.equal((await store.resolveByOwnerPaths([{ ownerScopeId: owner, path: "p/r1" }])).length, 0);
});

test("pg open round-trips bytes; delete removes the ROW only", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.put(put({ id: "o1", direction: "out", path: "p/o1", data: PNG }));
  await store.put(put({ id: "i1", direction: "in", path: "p/i1", data: PNG }));

  const opened = await store.open("o1");
  assert.ok(opened);
  const chunks: Buffer[] = [];
  for await (const c of opened!.stream) chunks.push(c as Buffer);
  assert.deepEqual(Buffer.concat(chunks), PNG);

  await store.delete("o1");
  assert.equal(await store.get("o1"), null, "row gone");
  assert.ok(await store.open("i1"), "shared bytes survive (no inline byte delete)");
});

test("pg rows survive across store instances (no per-process cache to diverge)", { skip }, async () => {
  const writer = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await writer.put(put({ id: "across", path: "p/across", data: Buffer.from("x"), createdAt: 5 }));
  const reader = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  assert.ok(await reader.get("across"));
});

test("pg trash state is durable, filtered before paging, and changed once across instances", { skip }, async () => {
  const bytes = createMemoryDurableByteStore();
  const store = createPostgresFileArtifactStore(URL!, bytes);
  for (const [id, createdAt] of [
    ["a", 100],
    ["b", 200],
    ["c", 300],
    ["d", 400],
  ] as const) {
    await store.put(put({ id, createdAt }));
  }
  await store.setEnabled("a", false);
  await store.setEnabled("c", false);
  const reader = createPostgresFileArtifactStore(URL!, bytes);
  await store.put(put({ id: "other", ownerScopeId: other }));
  await store.setEnabled("other", false);
  assert.deepEqual((await reader.listOwnerScopes()).sort(), [owner, other].sort());
  const first = await reader.listOwnedByScopes([owner], { enabled: false, limit: 1 });
  assert.deepEqual(
    first.files.map((file) => file.id),
    ["c"],
  );
  assert.ok(first.nextCursor);
  const second = await reader.listOwnedByScopes([owner], { enabled: false, limit: 1, cursor: first.nextCursor });
  assert.deepEqual(
    second.files.map((file) => file.id),
    ["a"],
  );
  assert.equal(second.nextCursor, undefined);
  assert.equal(await reader.get("c"), null);
  assert.equal(await reader.open("c"), null);
  assert.equal((await reader.listOwnedByScopes([owner], { includeDisabled: true })).files.length, 4);
  const transitions = await Promise.all([store.setEnabled("c", true), reader.setEnabled("c", true)]);
  assert.deepEqual(transitions.sort(), [false, true]);
  assert.ok(await reader.open("c"));
  const restored = await reader.get("c");
  assert.equal(await reader.setEnabled("c", true), false);
  assert.equal((await store.get("c"))?.updatedAt, restored?.updatedAt);
  assert.equal(await reader.setEnabled("missing", false), false);
});

test(
  "pg lifecycle audit failures roll back state and retries commit one event across instances",
  { skip },
  async () => {
    const pg = (await import("pg")).default;
    const pool = new pg.Pool({ connectionString: URL! });
    const bytes = createMemoryDurableByteStore();
    const store = createPostgresFileArtifactStore(URL!, bytes);
    const file = (await store.put(put({ id: "audited", path: "p/audited" }))).artifact;
    const audit = createPostgresAuditLog(URL!);
    await audit.events();
    try {
      await pool.query(`CREATE FUNCTION reject_file_lifecycle_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected lifecycle audit failure'; END $$`);
      await pool.query(`CREATE TRIGGER reject_file_lifecycle_audit BEFORE INSERT ON audit_log
      FOR EACH ROW EXECUTE FUNCTION reject_file_lifecycle_audit()`);
      let count = 0;
      for (const enabled of [false, true]) {
        await pool.query("ALTER TABLE audit_log ENABLE TRIGGER reject_file_lifecycle_audit");
        const before = await store.get(file.id, { includeDisabled: true });
        await assert.rejects(store.setEnabled(file.id, enabled, "U1"), /injected lifecycle audit failure/);
        const reader = createPostgresFileArtifactStore(URL!, bytes);
        assert.deepEqual(await reader.get(file.id, { includeDisabled: true }), before);
        assert.equal((await createPostgresAuditLog(URL!).events()).length, count);

        await pool.query("ALTER TABLE audit_log DISABLE TRIGGER reject_file_lifecycle_audit");
        const changed = await Promise.all([
          store.setEnabled(file.id, enabled, "U1"),
          reader.setEnabled(file.id, enabled, "admin"),
        ]);
        assert.equal(changed.filter(Boolean).length, 1);
        const events = await createPostgresAuditLog(URL!).events();
        assert.equal(events.length, ++count);
        const event = events.at(-1)!;
        const row = (await reader.get(file.id, { includeDisabled: true }))!;
        assert.equal(row.enabled, enabled);
        assert.deepEqual(event, {
          at: row.updatedAt,
          principalId: changed[0] ? "U1" : "admin",
          action: enabled ? "file.restore" : "file.trash",
          resource: file.path,
          scopeLabel: file.ownerScopeId,
        });
        assert.equal(await reader.setEnabled(file.id, enabled, "another-admin"), false);
        assert.equal(await reader.setEnabled("missing", enabled, "U1"), false);
        assert.equal((await audit.events()).length, count);
      }
      const opened = (await store.open(file.id))!;
      const chunks: Buffer[] = [];
      for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk));
      assert.deepEqual(Buffer.concat(chunks), PNG);
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS reject_file_lifecycle_audit ON audit_log");
      await pool.query("DROP FUNCTION IF EXISTS reject_file_lifecycle_audit()");
      await pool.end();
    }
  },
);

test("pg file lifecycle preserves legacy audit events before its first audited transition", { skip }, async () => {
  const pg = (await import("pg")).default;
  const pool = new pg.Pool({ connectionString: URL! });
  const legacy = { at: 1, principalId: "legacy-user", action: "legacy.action", resource: "old", scopeLabel: owner };
  try {
    await pool.query("CREATE TABLE audit_events (id TEXT PRIMARY KEY, json JSONB NOT NULL)");
    await pool.query("INSERT INTO audit_events(id,json) VALUES ($1,$2)", ["legacy", JSON.stringify(legacy)]);
    const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
    await store.put(put({ id: "migration-first" }));
    assert.equal(await store.setEnabled("migration-first", false, "operator"), true);
    const audit = createPostgresAuditLog(URL!);
    const events = await audit.events();
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], legacy);
    assert.equal(events[1]?.action, "file.trash");
    assert.equal((await createPostgresAuditLog(URL!).events()).length, 2);
  } finally {
    await pool.query("DROP TABLE IF EXISTS audit_events");
    await pool.end();
  }
});
