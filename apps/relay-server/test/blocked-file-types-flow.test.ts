import { describe, expect, it, vi } from "vitest";
import { EXECUTABLE_FILE_EXTENSIONS } from "@vault-rooms/protocol";
import { createApp } from "../src/app.js";
import type { RelayRepository } from "../src/db/repositories/relayRepository.js";
import { injectBootstrap } from "./bootstrapHelper.js";

const SCRIPT = Buffer.from("echo hi\n").toString("base64");

async function setup(roomPayload: Record<string, unknown> = {}) {
  const app = await createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787", maxFileBytes: 1024 });
  const owner = (await injectBootstrap(app, { displayName: "A", deviceName: "A laptop", teamName: "Demo" })).json();
  const headers = { authorization: `Bearer ${owner.deviceToken}` };
  const room = (
    await app.inject({
      method: "POST",
      url: "/api/rooms",
      headers,
      payload: { name: "Shared", type: "folder", sourcePath: "Shared", mountName: "Shared", capabilities: [], crdtEnabled: false, ...roomPayload }
    })
  ).json().room;
  const put = (relativePath: string, content: string, baseVersion = 0) =>
    app.inject({ method: "PUT", url: `/api/rooms/${room.id}/files/content`, headers, payload: { relativePath, baseVersion, content } });
  const list = async () =>
    (await app.inject({ method: "GET", url: `/api/rooms/${room.id}/files?capabilities=extendedBinarySync`, headers })).json().files as Array<{
      relativePath: string;
    }>;
  const patch = (blockExecutables: boolean) =>
    app.inject({
      method: "PATCH",
      url: `/api/rooms/${room.id}`,
      headers,
      payload: { name: room.name, type: room.type, sourcePath: room.sourcePath, mountName: room.mountName, capabilities: [], blockExecutables }
    });
  return { app, headers, room, put, list, patch };
}

describe("rooms that block programs and scripts", () => {
  it("starts new rooms blocking, and refuses executable files even to the room owner", async () => {
    const { app, room, put, list } = await setup();
    try {
      expect(room.blockExecutables).toBe(true);

      const script = await put("tools/install.sh", SCRIPT);
      expect(script.statusCode).toBe(422);
      expect(script.json().error.code).toBe("BLOCKED_FILE_TYPE");
      for (const path of ["run.EXE", "Macro.docm", "page.html", "Tool.app/Contents/MacOS/Tool"]) {
        expect((await put(path, SCRIPT)).json().error?.code, path).toBe("BLOCKED_FILE_TYPE");
      }

      expect((await put("notes/plan.md", "# Plan")).statusCode).toBe(200);
      expect((await put("report.pdf", SCRIPT)).statusCode).toBe(200);
      expect((await list()).map((file) => file.relativePath).sort()).toEqual(["notes/plan.md", "report.pdf"]);
    } finally {
      await app.close();
    }
  });

  it("keeps sharing every file type when the room turns blocking off, and hides them again when it turns back on", async () => {
    const { app, headers, room, put, list, patch } = await setup({ blockExecutables: false });
    try {
      expect(room.blockExecutables).toBe(false);
      expect((await put("tools/install.sh", SCRIPT)).statusCode).toBe(200);
      expect((await list()).map((file) => file.relativePath)).toContain("tools/install.sh");

      const turnedOn = await patch(true);
      expect(turnedOn.statusCode).toBe(200);
      expect(turnedOn.json().room.blockExecutables).toBe(true);

      // Already stored, but no longer listed, readable or writable.
      expect((await list()).map((file) => file.relativePath)).not.toContain("tools/install.sh");
      const read = await app.inject({
        method: "GET",
        url: `/api/rooms/${room.id}/files/content?path=tools/install.sh&capabilities=extendedBinarySync`,
        headers
      });
      expect(read.json().error.code).toBe("BLOCKED_FILE_TYPE");
      expect((await put("tools/install.sh", SCRIPT, 1)).json().error.code).toBe("BLOCKED_FILE_TYPE");

      expect((await patch(false)).json().room.blockExecutables).toBe(false);
      expect((await list()).map((file) => file.relativePath)).toContain("tools/install.sh");
    } finally {
      await app.close();
    }
  });

  it("blocks the room's own list once a manager edits it, and follows the built-in list again after a reset", async () => {
    const { app, headers, room, put, list } = await setup();
    const editList = (blockedFileExtensions: unknown) =>
      app.inject({
        method: "PATCH",
        url: `/api/rooms/${room.id}`,
        headers,
        payload: { name: room.name, type: room.type, sourcePath: room.sourcePath, mountName: room.mountName, capabilities: [], blockedFileExtensions }
      });
    const stored = () => (app as unknown as { testRepo: RelayRepository }).testRepo.getRoom(room.id)?.blocked_file_extensions;
    try {
      expect(room.blockedFileExtensions).toEqual([...EXECUTABLE_FILE_EXTENSIONS].sort());
      expect(stored()).toBeNull();

      const edited = await editList(["XYZ", ".sh", "sh"]);
      expect(edited.statusCode).toBe(200);
      expect(edited.json().room.blockedFileExtensions).toEqual(["sh", "xyz"]);
      expect((await put("data/export.xyz", SCRIPT)).json().error?.code).toBe("BLOCKED_FILE_TYPE");
      expect((await put("tools/install.sh", SCRIPT)).json().error?.code).toBe("BLOCKED_FILE_TYPE");
      // No longer listed, so shared like any other file.
      expect((await put("page.html", SCRIPT)).statusCode).toBe(200);
      expect((await put("Tool.app/Contents/MacOS/Tool", SCRIPT)).statusCode).toBe(200);

      const invalid = await editList(["a/b"]);
      expect(invalid.statusCode).toBe(422);
      expect(invalid.json().error.code).toBe("VALIDATION_ERROR");
      expect(stored()).toBe(JSON.stringify(["sh", "xyz"]));

      // Naming exactly the built-in list, or null, keeps following it.
      expect((await editList(EXECUTABLE_FILE_EXTENSIONS)).statusCode).toBe(200);
      expect(stored()).toBeNull();
      expect((await editList(["sh"])).statusCode).toBe(200);
      const reset = await editList(null);
      expect(reset.json().room.blockedFileExtensions).toEqual([...EXECUTABLE_FILE_EXTENSIONS].sort());
      expect(stored()).toBeNull();
      expect((await list()).map((file) => file.relativePath)).not.toContain("page.html");
    } finally {
      await app.close();
    }
  });

  it("saves the switch and the list together, or neither", async () => {
    const { app, headers, room } = await setup();
    const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;
    try {
      vi.spyOn(repo, "setRoomBlockedFileExtensions").mockImplementationOnce(() => { throw new Error("second policy write failed"); });
      const failed = await app.inject({
        method: "PATCH",
        url: `/api/rooms/${room.id}`,
        headers,
        payload: { name: room.name, type: room.type, sourcePath: room.sourcePath, mountName: room.mountName, capabilities: [],
          blockExecutables: false, blockedFileExtensions: ["sh"] }
      });
      expect(failed.statusCode).toBe(500);
      expect(repo.getRoom(room.id)).toMatchObject({ block_executables: 1, blocked_file_extensions: null });
    } finally {
      await app.close();
    }
  });

  it("refuses renaming a shared file into a blocked type", async () => {
    const { app, room, put, list } = await setup();
    try {
      expect((await put("readme.txt", "hello")).statusCode).toBe(200);
      const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;

      expect(() =>
        repo.renameFile({ roomId: room.id, oldRelativePath: "readme.txt", relativePath: "readme.bat", actorUserId: room.ownerUserId })
      ).toThrow(expect.objectContaining({ code: "BLOCKED_FILE_TYPE" }));
      expect((await list()).map((file) => file.relativePath)).toEqual(["readme.txt"]);
    } finally {
      await app.close();
    }
  });

  it("binds a journal delete to the acknowledged file and epoch, even when a name is reused", async () => {
    const { app, room, headers, patch } = await setup({ blockExecutables: false, crdtEnabled: true });
    try {
      const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;
      const deviceId = (await app.inject({ method: "GET", url: "/api/me", headers })).json().device.id;
      const actor = { roomId: room.id, actorUserId: room.ownerUserId, deviceId };
      const oldRelativePath = "A.md";
      const relativePath = "Kit.app/A.md";
      const original = repo.createCrdtFile({ ...actor, relativePath: oldRelativePath });
      const rename = { ...actor, oldRelativePath, relativePath, operationId: "rename_1" };
      repo.renameCrdtFileIdempotent(rename);
      const replacement = repo.createCrdtFileIdempotent({ ...actor, relativePath: oldRelativePath, operationId: "create_2" });
      const remove = (path: string, operationId: string) => app.inject({
        method: "POST", url: `/api/rooms/${room.id}/files/delete`, headers,
        payload: { relativePath: path, guard: { operationId, baseVersion: repo.getFile(room.id, path)!.version } }
      });
      await patch(true);
      expect((await remove(oldRelativePath, rename.operationId)).statusCode).toBe(409);
      expect(repo.getFile(room.id, oldRelativePath)).toMatchObject({ id: replacement.result.fileId, deleted_at: null });
      await patch(false);
      expect(repo.renameCrdtFileIdempotent(rename).replayed).toBe(true);
      expect((await remove(relativePath, rename.operationId)).statusCode).toBe(200);
      const revived = repo.createCrdtFile({ ...actor, relativePath });
      expect(revived.fileId).toBe(original.fileId);
      expect(revived.epoch).not.toBe(original.epoch);
      expect((await remove(relativePath, rename.operationId)).statusCode).toBe(409);
      expect(repo.getFile(room.id, relativePath)?.deleted_at).toBeNull();
      expect((await remove(oldRelativePath, "create_2")).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("refuses to treat a rename receipt without a file ID as proof of identity", async () => {
    const { app, room, headers } = await setup({ blockExecutables: false, crdtEnabled: true });
    try {
      const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;
      const deviceId = (await app.inject({ method: "GET", url: "/api/me", headers })).json().device.id;
      const actor = { roomId: room.id, actorUserId: room.ownerUserId, deviceId };
      repo.createCrdtFile({ ...actor, relativePath: "A.md" });
      repo.renameCrdtFileIdempotent({ ...actor, oldRelativePath: "A.md", relativePath: "B.md", operationId: "rename_legacy" });
      // Receipts written before the file ID was stored look like this.
      const db = (repo as unknown as { db: { prepare(sql: string): { get(...args: unknown[]): unknown; run(...args: unknown[]): unknown } } }).db;
      const row = db.prepare("select result_json from crdt_operation_receipts where operation_id = ?").get("rename_legacy") as { result_json: string };
      const { fileId: _fileId, ...legacy } = JSON.parse(row.result_json) as Record<string, unknown>;
      db.prepare("update crdt_operation_receipts set result_json = ? where operation_id = ?").run(JSON.stringify(legacy), "rename_legacy");

      const response = await app.inject({
        method: "POST", url: `/api/rooms/${room.id}/files/delete`, headers,
        payload: { relativePath: "B.md", guard: { operationId: "rename_legacy", baseVersion: repo.getFile(room.id, "B.md")!.version } }
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("CRDT_RECEIPT_UNVERIFIABLE");
      expect(repo.getFile(room.id, "B.md")?.deleted_at).toBeNull();
    } finally {
      await app.close();
    }
  });

  it("rejects a setting that isn't true or false", async () => {
    const { app, headers, room } = await setup();
    try {
      const response = await app.inject({
        method: "PATCH",
        url: `/api/rooms/${room.id}`,
        headers,
        payload: { name: room.name, type: room.type, sourcePath: room.sourcePath, mountName: room.mountName, capabilities: [], blockExecutables: "yes" }
      });
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe("VALIDATION_ERROR");
    } finally {
      await app.close();
    }
  });
});

describe("deleting a previously synced Markdown file", () => {
  it("lets an older plugin delete the same live note after more edits were materialized", async () => {
    const { app, headers, room } = await setup({ crdtEnabled: true });
    try {
      const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;
      const actor = { roomId: room.id, actorUserId: room.ownerUserId };
      const relativePath = "A.md";
      const { fileId, epoch } = repo.createCrdtFile({ ...actor, relativePath });
      const baseVersion = repo.getFile(room.id, relativePath)!.version;
      for (const content of ["first edit", "second edit"]) {
        expect(repo.materializeCrdtContent({ ...actor, fileId, epoch, content })).not.toBeNull();
      }
      expect(repo.getFile(room.id, relativePath)?.version).toBe(baseVersion + 2);

      const remove = (body: Record<string, unknown>) => app.inject({
        method: "POST", url: `/api/rooms/${room.id}/files/delete`, headers, payload: { relativePath, ...body }
      });
      expect((await remove({ guard: { baseVersion } })).json().error?.code).toBe("VERSION_CONFLICT");
      expect((await remove({ baseVersion: baseVersion + 3 })).json().error?.code).toBe("VERSION_CONFLICT");
      expect((await remove({ baseVersion })).statusCode).toBe(200);
      expect(repo.getFile(room.id, relativePath)).toMatchObject({ id: fileId, crdt_epoch: epoch + 1 });
      expect(repo.getFile(room.id, relativePath)?.deleted_at).not.toBeNull();
    } finally {
      await app.close();
    }
  });

  it("refuses stale versions and identities after the old name is reused", async () => {
    const { app, headers, room } = await setup({ crdtEnabled: true });
    try {
      const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;
      const actor = { roomId: room.id, actorUserId: room.ownerUserId };
      const original = repo.createCrdtFile({ ...actor, relativePath: "A.md" });
      const version = repo.getFile(room.id, "A.md")!.version;
      repo.renameFile({ ...actor, oldRelativePath: "A.md", relativePath: "B.md" });
      const replacement = repo.createCrdtFile({ ...actor, relativePath: "A.md" });
      const replacementVersion = repo.getFile(room.id, "A.md")!.version;
      repo.materializeCrdtContent({ ...actor, ...replacement, content: "replacement" });
      const remove = (body: Record<string, unknown>) => app.inject({
        method: "POST", url: `/api/rooms/${room.id}/files/delete`, headers, payload: { relativePath: "A.md", ...body }
      });
      expect((await remove({ baseVersion: version })).json().error?.code).toBe("VERSION_CONFLICT");
      const currentReplacementVersion = repo.getFile(room.id, "A.md")!.version;
      // Older journal replay reads the current path, then sends this replacement's version.
      expect((await remove({ baseVersion: currentReplacementVersion })).json().error?.code).toBe("VERSION_CONFLICT");
      expect((await remove({ guard: { baseVersion: version, identity: original } })).json().error?.code).toBe("CRDT_STALE_EPOCH");
      expect(repo.getFile(room.id, "A.md")).toMatchObject({ id: replacement.fileId, deleted_at: null });

      // Matching identity permits a delete even when normal live editing advanced the content version.
      expect((await remove({ guard: { baseVersion: 0, identity: replacement } })).statusCode).toBe(200);
      const revived = repo.createCrdtFile({ ...actor, relativePath: "A.md" });
      expect(revived.fileId).toBe(replacement.fileId);
      repo.materializeCrdtContent({ ...actor, ...revived, content: "revived replacement" });
      expect((await remove({ baseVersion: replacementVersion })).json().error?.code).toBe("VERSION_CONFLICT");
      expect((await remove({ baseVersion: repo.getFile(room.id, "A.md")!.version })).json().error?.code).toBe("VERSION_CONFLICT");
      expect((await remove({ guard: { baseVersion: 0, identity: replacement } })).json().error?.code).toBe("CRDT_STALE_EPOCH");
      expect(repo.getFile(room.id, "A.md")?.deleted_at).toBeNull();
    } finally {
      await app.close();
    }
  });

  it("requires a guarded delete for a note revived at the same path and with the same file ID", async () => {
    const { app, headers, room } = await setup({ crdtEnabled: true });
    try {
      const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;
      const actor = { roomId: room.id, actorUserId: room.ownerUserId };
      const relativePath = "A.md";
      const original = repo.createCrdtFile({ ...actor, relativePath });
      const remove = (body: Record<string, unknown>) => app.inject({
        method: "POST", url: `/api/rooms/${room.id}/files/delete`, headers, payload: { relativePath, ...body }
      });
      expect((await remove({ baseVersion: 1 })).statusCode).toBe(200);
      const replacement = repo.createCrdtFile({ ...actor, relativePath });
      expect(replacement).toMatchObject({ fileId: original.fileId, epoch: original.epoch + 1 });
      const baseVersion = repo.getFile(room.id, relativePath)!.version;
      repo.setRoomCrdtEnabled({ ...actor, enabled: false });
      expect((await remove({ baseVersion })).json().error?.code).toBe("VERSION_CONFLICT");
      expect(repo.getFile(room.id, relativePath)?.deleted_at).toBeNull();
      expect((await remove({ guard: { baseVersion, identity: replacement } })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("keeps the note when the relay lacks history for a legacy stale delete", async () => {
    const { app, headers, room } = await setup({ crdtEnabled: true });
    try {
      const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;
      const actor = { roomId: room.id, actorUserId: room.ownerUserId };
      const relativePath = "A.md";
      const audit = vi.spyOn(repo, "audit").mockImplementationOnce(() => undefined);
      const { fileId, epoch } = repo.createCrdtFile({ ...actor, relativePath });
      audit.mockRestore();
      const baseVersion = repo.getFile(room.id, relativePath)!.version;
      const edit = repo.materializeCrdtContent({ ...actor, fileId, epoch, content: "shared edit" });
      expect(edit?.version).toBe(baseVersion + 1);

      const remove = await app.inject({
        method: "POST", url: `/api/rooms/${room.id}/files/delete`, headers, payload: { relativePath, baseVersion }
      });
      expect(remove.json().error?.code).toBe("VERSION_CONFLICT");
      expect(repo.getFile(room.id, relativePath)).toMatchObject({ id: fileId, deleted_at: null, version: edit?.version });
    } finally {
      await app.close();
    }
  });
});
