import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadTapeImage } from "../src/core/orchestrator.ts";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import {
  createMemoryFileArtifactStore,
  type FileArtifact,
  type FileArtifactStore,
} from "../src/files/file-artifact-store.ts";

const artifact = (sizeBytes: number): FileArtifact =>
  ({
    id: "a1",
    ownerScopeId: "channel:C1",
    createdBy: "U1",
    name: "qa.png",
    path: "inbox/qa.png",
    mimetype: "image/png",
    sizeBytes,
    blobKey: "blob",
    sha256: "hash",
    direction: "in",
    source: "live",
    createdAt: 1,
    updatedAt: 1,
    enabled: true,
  }) as FileArtifact;

test("tape image loader flags over-budget metadata as eviction without opening a body stream", async () => {
  let opens = 0;
  const store = {
    get: async () => artifact(3),
    open: async () => {
      opens++;
      return null;
    },
  } as unknown as FileArtifactStore;
  assert.equal(await loadTapeImage(store, "a1", 2, () => true), "over-budget");
  assert.equal(opens, 0);
});

test("tape image loader destroys a body stream when opened metadata changed", async () => {
  const stream = Readable.from(Buffer.from("abc"));
  let destroyed = false;
  const originalDestroy = stream.destroy.bind(stream);
  stream.destroy = ((error?: Error) => {
    destroyed = true;
    return originalDestroy(error);
  }) as typeof stream.destroy;
  const store = {
    get: async () => artifact(2),
    open: async () => ({ artifact: artifact(3), sizeBytes: 3, stream }),
  } as unknown as FileArtifactStore;
  assert.equal(await loadTapeImage(store, "a1", 2, () => true), null);
  assert.equal(destroyed, true);
});

test("tape image loader enforces current artifact authorization before opening bytes", async () => {
  let opens = 0;
  const store = {
    get: async () => artifact(2),
    open: async () => {
      opens++;
      return null;
    },
  } as unknown as FileArtifactStore;
  assert.equal(await loadTapeImage(store, "a1", 2, () => false), null);
  assert.equal(opens, 0);
});

test("tape image reload rejects trash and restores the same bytes with current authorization", async () => {
  const files = createMemoryFileArtifactStore(createMemoryDurableByteStore());
  const data = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  await files.put({
    id: "image",
    ownerScopeId: "personal:U1",
    createdBy: "U1",
    name: "image.png",
    path: "image.png",
    mimetype: "image/png",
    data,
    direction: "in",
  });
  const before = await loadTapeImage(files, "image", 10, () => true);
  assert.deepEqual(before, { data: data.toString("base64"), mimeType: "image/png", sizeBytes: data.length });
  await files.setEnabled("image", false);
  assert.equal(await loadTapeImage(files, "image", 10, () => true), null);
  await files.setEnabled("image", true);
  assert.deepEqual(await loadTapeImage(files, "image", 10, () => true), before);
  assert.equal(await loadTapeImage(files, "image", 10, () => false), null);
});
