import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/app.js";
import type { RelayRepository } from "../src/db/repositories/relayRepository.js";
import type { CrdtDocManager } from "../src/sync/crdtDocManager.js";
import { injectBootstrap } from "./bootstrapHelper.js";

const apps: Array<Awaited<ReturnType<typeof createApp>>> = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** A live note whose saved file has "old" and whose document already has "old and new". */
async function liveNote() {
  const app = await createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787" });
  apps.push(app);
  const owner = (await injectBootstrap(app, { displayName: "A", deviceName: "A", teamName: "Demo" })).json();
  const headers = { authorization: `Bearer ${owner.deviceToken}` };
  const room = (await app.inject({
    method: "POST", url: "/api/rooms", headers,
    payload: { name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", capabilities: [], crdtEnabled: true }
  })).json().room;
  const { testRepo: repo, testCrdtDocManager: docs } = app as unknown as { testRepo: RelayRepository; testCrdtDocManager: CrdtDocManager };
  const note = repo.createCrdtFile({ roomId: room.id, actorUserId: room.ownerUserId, relativePath: "A.md" });
  repo.materializeCrdtContent({ ...note, content: "old", actorUserId: room.ownerUserId });
  const doc = new Y.Doc();
  doc.getText("content").insert(0, "old and new");
  docs.applyUpdate(note.fileId, note.epoch, Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"), { userId: room.ownerUserId, displayName: "A" });
  const file = () => repo.getFile(room.id, "A.md")!;
  const remove = (body: Record<string, unknown>) => app.inject({
    method: "POST", url: `/api/rooms/${room.id}/files/delete`, headers, payload: { relativePath: "A.md", ...body }
  });
  return { app, headers, room, repo, docs, note: { fileId: note.fileId, epoch: note.epoch }, file, remove };
}

describe("deleting a live note only while its text is known", () => {
  it.each([false, true])("compares the document and not the saved file (document unloaded: %s)", async (unloaded) => {
    const { docs, note, file, remove } = await liveNote();
    expect(file().sha256).toBe(hash("old"));
    if (unloaded) docs.evictDocument(note.fileId, note.epoch);

    const refused = await remove({ guard: { baseVersion: file().version, identity: note, expectedHashes: [hash("old")] } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("CRDT_DELETE_TARGET_CHANGED");
    expect(file().deleted_at).toBeNull();

    const accepted = await remove({ guard: { baseVersion: file().version, identity: note, expectedHashes: [hash("old"), hash("old and new")] } });
    expect(accepted.statusCode).toBe(200);
    expect(file().deleted_at).not.toBeNull();
  });

  it("compares the text of a delete that the note's history has to prove, too", async () => {
    const { file, remove } = await liveNote();
    const baseVersion = file().version;
    expect((await remove({ baseVersion, expectedHashes: [hash("old")] })).json().error.code).toBe("CRDT_DELETE_TARGET_CHANGED");
    expect(file().deleted_at).toBeNull();
    expect((await remove({ baseVersion, expectedHashes: [hash("old and new")] })).statusCode).toBe(200);
  });

  it("keeps the deleted revision hash if a guarded request repeats the deletion", async () => {
    const { file, note, remove } = await liveNote();
    const deletedSha256 = hash("old and new");
    const first = await remove({ guard: { baseVersion: file().version, identity: note, expectedHashes: [deletedSha256] } });
    expect(first.statusCode).toBe(200);
    expect(first.json().deletedSha256).toBe(deletedSha256);

    const repeated = await remove({ guard: { baseVersion: file().version, expectedHashes: [deletedSha256] } });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().deletedSha256).toBe(deletedSha256);
    expect(repeated.json().version).toBe(first.json().version);
    expect(file().deleted_sha256).toBe(deletedSha256);
  });

  it("compares the saved file once live editing is off", async () => {
    const { app, headers, room, file, note, remove } = await liveNote();
    const off = await app.inject({
      method: "PATCH", url: `/api/rooms/${room.id}`, headers,
      payload: { name: room.name, type: room.type, sourcePath: room.sourcePath, mountName: room.mountName, crdtEnabled: false }
    });
    expect(off.statusCode).toBe(200);
    const text = file().sha256!;
    expect((await remove({ guard: { baseVersion: file().version, identity: note, expectedHashes: [hash("other")] } })).json().error.code).toBe("CRDT_DELETE_TARGET_CHANGED");
    expect((await remove({ guard: { baseVersion: file().version, identity: note, expectedHashes: [text] } })).statusCode).toBe(200);
  });

  it("goes on deleting for older plugins, which send no text", async () => {
    const { file, note, remove } = await liveNote();
    expect((await remove({ guard: { baseVersion: file().version, identity: note } })).statusCode).toBe(200);
  });

  it.each([[[]], [Array(17).fill(hash("old"))], [["A".repeat(64)]], ["text"], [[1]]])("refuses a malformed list of texts: %j", async (expectedHashes) => {
    const { file, note, remove } = await liveNote();
    const baseVersion = file().version;
    for (const body of [{ guard: { baseVersion, identity: note, expectedHashes } }, { baseVersion, expectedHashes }]) {
      const response = await remove(body);
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe("VALIDATION_ERROR");
    }
    expect(file().deleted_at).toBeNull();
  });
});
