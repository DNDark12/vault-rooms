import { describe, expect, it, vi } from "vitest";
import type { Plugin } from "obsidian";
import { registerMountedRoomWatcher } from "./fileWatcher.js";
import { RoomPushCoordinator } from "./pushCoordinator.js";
import { RoomSyncSocket } from "./syncWsClient.js";
import { VaultSyncEngine, type MountedRoomState } from "./syncClient.js";
import { ObsidianVaultAdapter } from "./vaultAdapter.js";

function fixture(extension = "md") {
  const file = { path: `Room/Note.${extension}`, extension };
  const folder = { path: "Room", children: [file] };
  const files = new Map([[file.path, "initial quarantined text"]]);
  let reportRename: (moved: typeof file, oldPath: string) => void = () => undefined;
  const vault = {
    getRoot: () => ({ path: "", children: [folder] }),
    getAbstractFileByPath: (path: string) => path === folder.path ? folder : folder.children.find(f => f.path === path) ?? null,
    read: async (f: typeof file) => files.get(f.path)!,
    readBinary: async (f: typeof file) => Uint8Array.from(Buffer.from(files.get(f.path)!, "base64")).buffer,
    process: async (f: typeof file, fn: (text: string) => string) => { files.set(f.path, fn(files.get(f.path)!)); },
    modifyBinary: async (f: typeof file, data: ArrayBuffer) => { files.set(f.path, Buffer.from(data).toString("base64")); },
    trash: vi.fn(async (f: typeof file, _system: boolean) => { files.delete(f.path); folder.children.splice(folder.children.indexOf(f), 1); }),
    rename: vi.fn(async (f: typeof file, path: string) => {
      if (files.has(path)) throw new Error("Destination file already exists!");
      const oldPath = f.path;
      const data = files.get(oldPath)!;
      files.delete(oldPath);
      f.path = path;
      files.set(path, data);
      reportRename(f, oldPath);
    }),
    on: (event: string, handler: typeof reportRename) => { if (event === "rename") reportRename = handler; },
    create: vi.fn(async (path: string, data: string) => { if (files.has(path)) throw new Error("Destination exists"); const f = { path, extension }; folder.children.push(f); files.set(path, data); return f; }),
    createBinary: vi.fn(async (path: string, data: ArrayBuffer) => vault.create(path, Buffer.from(data).toString("base64")))
  };
  const adapter = new ObsidianVaultAdapter({ registerEvent() {}, app: { vault, fileManager: { trashFile: async (f: typeof file) => { files.delete(f.path); folder.children.splice(folder.children.indexOf(f), 1); } } } } as unknown as Plugin);
  const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, pathCollisionKeys: [`note.${extension}`], files: {
    [`Note.${extension}`]: { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: true }
  } };
  return { file, files, vault, adapter, room };
}

describe("live whole-file replacement", () => {
  it("does not convert a recovery rename into a local Markdown delete", async () => {
    const { file, vault, adapter, room } = fixture();
    const changes = vi.fn();
    registerMountedRoomWatcher(adapter, room, changes, ".obsidian");
    const original = file.path;
    await adapter.recoverFile(original, "Room/Note (conflict device 2026-12-22T000000).md", { text: "shared" });
    expect(changes).not.toHaveBeenCalled();

    await vault.rename(file, "Room/user-choice.md");
    expect(changes).toHaveBeenCalledWith({ type: "create", path: "Room/user-choice.md" }, "user-choice.md");
  });
  it("trashes the unchanged binary backup without leaving a conflict file", async () => {
    const { files, vault, adapter, room } = fixture("png");
    const path = "Room/Note.png";
    const baseline = "AQID";
    const remote = "BAUG";
    files.set(path, baseline);
    room.pathCollisionKeys = [];
    const hash = await VaultSyncEngine.sha256(baseline);
    room.files["Note.png"] = { serverVersion: 1, serverSha256: hash, localSha256: hash, dirty: false };
    await new VaultSyncEngine(adapter, {} as never).applyRemoteChange(room, {
      relativePath: "Note.png", version: 2, sha256: await VaultSyncEngine.sha256(remote), content: remote
    }, "device");

    expect([...files]).toEqual([[path, remote]]);
    expect(vault.trash).toHaveBeenCalledWith(expect.objectContaining({ path: expect.stringContaining("(conflict ") }), true);
  });

  it.each(["png", "txt"])("puts a %s file back when its replacement cannot be created", async (extension) => {
    const { file, files, vault, adapter } = fixture(extension);
    const path = file.path;
    files.set(path, "AQID");
    vault.create.mockRejectedValueOnce(new Error("ENOSPC"));
    const replacement = extension === "png" ? { bytes: new Uint8Array([4, 5, 6]) } : { text: "shared" };

    await expect(adapter.recoverFile(path, `Room/Note (conflict device 2026-12-22T000000).${extension}`, replacement)).rejects.toThrow("ENOSPC");

    expect([...files]).toEqual([[path, "AQID"]]);
  });

  it("sends no delete when an incoming binary cannot be written", async () => {
    const { file, files, vault, adapter, room } = fixture("png");
    const path = file.path;
    files.set(path, "AQID");
    room.pathCollisionKeys = [];
    const hash = await VaultSyncEngine.sha256("AQID");
    room.files["Note.png"] = { serverVersion: 1, serverSha256: hash, localSha256: hash, dirty: false };
    const api = { writeFile: vi.fn(), deleteFile: vi.fn() };
    const engine = new VaultSyncEngine(adapter, api as never);
    const timers = new Map<number, () => void>();
    const coordinator = new RoomPushCoordinator({
      room, syncEngine: engine, deviceName: "device", onPersist: () => undefined, onError: () => undefined, debounceMs: 1,
      isStillMounted: () => true, schedule: (fn) => { timers.set(timers.size, fn); return timers.size - 1; }, cancel: (id) => timers.delete(id)
    });
    // Obsidian reports both the move to the copy and the move back.
    const rename = vault.rename.getMockImplementation()!;
    vault.rename.mockImplementation(async (moved, target) => {
      const from = moved.path;
      await rename(moved, target);
      if (from === path) coordinator.handleLocalChange("delete", "Note.png");
      if (target === path) coordinator.handleLocalChange("create", "Note.png");
    });
    vault.create.mockRejectedValueOnce(new Error("ENOSPC"));

    await expect(engine.applyRemoteChange(room, {
      relativePath: "Note.png", version: 2, sha256: await VaultSyncEngine.sha256("BAUG"), content: "BAUG"
    }, "device")).rejects.toThrow("ENOSPC");
    for (const run of timers.values()) run();

    await vi.waitFor(() => expect(room.files["Note.png"]).toMatchObject({ serverVersion: 1, dirty: false, localDeleted: false }));
    expect([...files]).toEqual([[path, "AQID"]]);
    expect(api.deleteFile).not.toHaveBeenCalled();
    expect(api.writeFile).not.toHaveBeenCalled();
  });

  it("keeps both files when the path is taken again while its replacement fails", async () => {
    const { file, files, vault, adapter } = fixture("png");
    const path = file.path;
    const copy = "Room/Note (conflict device 2026-12-22T000000).png";
    files.set(path, "AQID");
    const create = vault.create.getMockImplementation()!;
    vault.create.mockImplementationOnce(async (target) => {
      await create(target, "BAUG");
      throw new Error("Destination exists");
    });

    await expect(adapter.recoverFile(path, copy, { bytes: new Uint8Array([7, 8, 9]) })).rejects.toThrow("Destination exists");

    expect(new Map(files)).toEqual(new Map([[path, "BAUG"], [copy, "AQID"]]));
  });

  it("preserves a save made while recording an upload conflict", async () => {
    const { files, vault, adapter, room } = fixture("txt");
    const path = "Room/Note.txt";
    room.pathCollisionKeys = [];
    vault.readBinary = async file => new TextEncoder().encode(files.get(file.path)!).buffer as ArrayBuffer;
    const create = vault.create.getMockImplementation()!;
    vault.create.mockImplementation(async (target, text) => {
      if (target.includes("(conflict ")) files.set(path, "newer local save");
      return create(target, text);
    });
    const rename = vault.rename.getMockImplementation()!;
    vault.rename.mockImplementation(async (file, target) => {
      if (file.path === path) files.set(path, "newer local save");
      await rename(file, target);
    });
    const api = { writeFile: async () => { throw Object.assign(new Error("conflict"), {
      code: "VERSION_CONFLICT", serverVersion: 2, serverSha256: "shared-2", serverContent: "shared version"
    }); } };
    await new VaultSyncEngine(adapter, api as never).pushLocalChange(room, "Note.txt", "device");
    expect(files.get(path)).toBe("shared version");
    expect([...files]).toContainEqual([expect.stringContaining("(conflict "), "newer local save"]);
  });

  it.each([
    { extension: "txt", baseline: "last synced", local: "latest save", remote: "shared update" },
    { extension: "png", baseline: "AQID", local: "BAUG", remote: "CAkK" }
  ])("preserves a $extension edit made at the final vault write", async ({ extension, baseline, local, remote }) => {
    const { files, vault, adapter, room } = fixture(extension);
    const path = `Room/Note.${extension}`;
    files.set(path, baseline);
    room.pathCollisionKeys = [];
    const hash = await VaultSyncEngine.sha256(baseline);
    room.files[`Note.${extension}`] = { serverVersion: 1, serverSha256: hash, localSha256: hash, dirty: false };
    let editing = true;
    const editBeforeWrite = (file: { path: string }) => {
      if (editing && file.path === path) {
        editing = false;
        files.set(path, local);
      }
    };
    const processFile = vault.process;
    vault.process = async (file, transform) => { editBeforeWrite(file); await processFile(file, transform); };
    const modifyBinary = vault.modifyBinary;
    vault.modifyBinary = async (file, data) => { editBeforeWrite(file); await modifyBinary(file, data); };
    const move = vault.rename.getMockImplementation()!;
    vault.rename.mockImplementation(async (file, target) => { editBeforeWrite(file); await move(file, target); });
    await new VaultSyncEngine(adapter, {} as never).applyRemoteChange(room, {
      relativePath: `Note.${extension}`, version: 2, sha256: await VaultSyncEngine.sha256(remote), content: remote
    }, "device");
    expect(files.get(path)).toBe(remote);
    expect([...files]).toContainEqual([expect.stringContaining("(conflict "), local]);
  });
});

describe("unwatched live Markdown", () => {
  it("keeps a save made at the final vault move for a remote delete", async () => {
    const { file, files, vault, room, adapter } = fixture();
    const path = file.path;
    room.pathCollisionKeys = [];
    room.crdtEnabled = true;
    const hash = await VaultSyncEngine.sha256(files.get(path)!);
    room.files["Note.md"] = { serverVersion: 1, serverSha256: hash, localSha256: hash, dirty: false };
    const move = vault.rename.getMockImplementation()!;
    vault.rename.mockImplementation(async (moved, target) => {
      files.set(moved.path, "saved just before removal");
      await move(moved, target);
    });

    await new VaultSyncEngine(adapter, {} as never).applyRemoteDelete(room, { relativePath: "Note.md", version: 2 }, "device");

    expect(files.has(path)).toBe(false);
    expect([...files]).toContainEqual([expect.stringContaining("(conflict "), "saved just before removal"]);
  });

  it.each([true, false])("keeps a queued edit as a copy when the relay reports a new identity or tombstone (deleted %s)", async (deleted) => {
    const { files, room, adapter, vault } = fixture();
    room.pathCollisionKeys = [];
    room.crdtEnabled = true;
    room.pendingCrdtTextPaths = ["Note.md"];
    room.files["Note.md"] = {
      serverVersion: 1, serverSha256: "first", localSha256: "first", dirty: false,
      fileIdentity: { fileId: "old", epoch: 0 }
    };
    files.set("Room/Note.md", "unwatched edit");
    const revision = {
      relativePath: "Note.md", version: 2, sha256: "second", deleted,
      ...(deleted ? {} : { fileIdentity: { fileId: "replacement", epoch: 0 }, crdtEpoch: 0 })
    };
    const api = { readFile: async () => ({ ...revision, content: "replacement note" }) };
    const retireReplacedDocument = vi.fn(async () => undefined);
    const socket = new RoomSyncSocket({ deviceName: "device" } as never, {
      getMountedRoom: () => room, getApi: () => api as never,
      syncEngine: new VaultSyncEngine(adapter, api as never, undefined, undefined, { matchesBaseline: async () => false, retireReplacedDocument }),
      onApplied() {}, onRevoked() {}, onRoomDeleted() {}, onAccessRevoked() {}
    });
    await (socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot", roomId: room.roomId, files: [revision]
    }));

    expect(files.get("Room/Note.md")).toBe(deleted ? undefined : "replacement note");
    expect([...files]).toContainEqual([expect.stringContaining("(conflict "), "unwatched edit"]);
    expect(room.pendingCrdtTextPaths).toEqual([]);
    if (deleted) {
      expect(retireReplacedDocument).toHaveBeenCalledExactlyOnceWith(room.roomId, "Note.md", undefined, 0);
    } else {
      expect(retireReplacedDocument).toHaveBeenCalledExactlyOnceWith(room.roomId, "Note.md", 0);
      expect(retireReplacedDocument.mock.invocationCallOrder[0]!).toBeLessThan(vault.create.mock.invocationCallOrder[0]!);
    }
  });
});

describe("collision recovery replacement ownership", () => {
  it.each([undefined, 0])("preserves edits during a survivor download (CRDT epoch %s)", async (crdtEpoch) => {
    const { files, adapter, room } = fixture();
    let finishPull!: (result: unknown) => void;
    const api = { readFile: vi.fn(() => new Promise(resolve => { finishPull = resolve; })) };
    const socket = new RoomSyncSocket({ deviceName: "device" } as never, {
      getMountedRoom: () => room, getApi: () => api as never,
      syncEngine: new VaultSyncEngine(adapter, api as never),
      onApplied() {}, onRevoked() {}, onRoomDeleted() {}, onAccessRevoked() {}
    });
    const applying = (socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot", roomId: "r", files: [{ relativePath: "note.md", version: 6, sha256: "server-6", deleted: false, crdtEpoch }]
    }));
    await vi.waitFor(() => expect(api.readFile).toHaveBeenCalled());
    const lateEdit = "edit made while downloading";
    files.set("Room/Note.md", lateEdit);
    finishPull({ relativePath: "note.md", version: 6, sha256: "server-6", content: "survivor" });
    await applying;
    expect([...files.values()]).toContain(lateEdit);
    expect(files.get("Room/Note.md")).toBe("survivor");
    expect(room.pathRecoveryKeys).toEqual([]);
  });

  it("preserves an edit at the final vault move, after the earlier copy", async () => {
    const { files, vault, adapter, room } = fixture();
    room.pathCollisionKeys = [];
    room.pathRecoveryKeys = ["note.md"];
    const engine = new VaultSyncEngine(adapter, {} as never);
    await engine.preserveRecoveredLocalFile(room, { relativePath: "note.md", sha256: "server" }, "device");
    const move = vault.rename.getMockImplementation()!;
    vault.rename.mockImplementation(async (file, path) => { files.set(file.path, "last instant edit"); await move(file, path); });
    await engine.applyRemoteChange(room, { relativePath: "note.md", version: 6, sha256: "server", content: "survivor" }, "device", true, true);
    expect([...files.values()]).toContain("last instant edit");
  });

  it("refuses to overwrite a file recreated during recovery", async () => {
    const { files, vault, adapter, room } = fixture();
    room.pathCollisionKeys = [];
    room.pathRecoveryKeys = ["note.md"];
    const engine = new VaultSyncEngine(adapter, {} as never);
    const move = vault.rename.getMockImplementation()!;
    vault.rename.mockImplementation(async (file, path) => { await move(file, path); files.set("Room/Note.md", "new file after move"); });
    await expect(engine.applyRemoteChange(room, { relativePath: "note.md", version: 6, sha256: "server", content: "survivor" }, "device", true, true)).rejects.toThrow();
    expect(files.get("Room/Note.md")).toBe("new file after move");
    expect([...files.values()]).toContain("initial quarantined text");
    expect(room.files["Note.md"]?.serverVersion).toBe(1);
  });

  it("preserves raw binary bytes and edits before a recovered deletion", async () => {
    const { files, adapter, room } = fixture("png");
    const bytes = "AP+Aqg==";
    files.set("Room/Note.png", bytes);
    room.pathCollisionKeys = [];
    room.pathRecoveryKeys = ["note.md"];
    const engine = new VaultSyncEngine(adapter, {} as never);
    await engine.preserveRecoveredLocalFile(room, { relativePath: "note.png", sha256: "server" }, "device");
    const laterBytes = "//8Aqg==";
    files.set("Room/Note.png", laterBytes);
    await engine.applyRemoteDelete(room, { relativePath: "note.png", version: 6 }, "device", true, true);
    expect([...files.values()]).toContain(laterBytes);
    expect(files.has("Room/Note.png")).toBe(false);
    expect(room.files["Note.png"]?.serverSha256).toBeNull();
  });

  it.each(["base64", "bytes"])("creates the exact survivor bytes from a %s source beside the preserved local file", async (source) => {
    const { files, vault, adapter, room } = fixture("png");
    files.set("Room/Note.png", "AP+Aqg==");
    room.pathCollisionKeys = [];
    room.pathRecoveryKeys = ["note.png"];
    const engine = new VaultSyncEngine(adapter, {} as never);
    // A view into a larger buffer: only its own bytes may reach the vault.
    const survivor = Uint8Array.from([9, 9, 0xff, 0x00, 0x80, 9]).subarray(2, 5);
    const body = source === "bytes"
      ? { bytes: survivor }
      : { content: Buffer.from(survivor).toString("base64"), contentEncoding: "base64" as const };
    await engine.applyRemoteChange(room, { relativePath: "note.png", version: 6, sha256: "server", ...body }, "device", true, true);
    expect(vault.createBinary).toHaveBeenCalledOnce();
    expect(files.get("Room/Note.png")).toBe("/wCA");
    expect([...files.values()].sort()).toEqual(["/wCA", "AP+Aqg=="]);
  });
});

describe("preserving cached text under an ambiguous folder", () => {
  it("keeps a CRDT child at the unambiguous room root before exact-folder repair", async () => {
    const first = { path: "Room/Secret", children: [{ path: "Room/Secret/a.md", extension: "md" }] };
    const second = { path: "Room/secret", children: [{ path: "Room/secret/b.md", extension: "md" }] };
    const children: Array<typeof first | { path: string; extension: string }> = [first, second];
    const copies = new Map<string, string>();
    const vault = { getRoot: () => ({ path: "", children: [{ path: "Room", children }] }),
      create: async (path: string, text: string) => { children.push({ path, extension: "md" }); copies.set(path, text); } };
    const adapter = new ObsidianVaultAdapter({ app: { vault } } as unknown as Plugin);
    const engine = new VaultSyncEngine(adapter, {} as never);
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: {} };
    await engine.preserveRecoveredText(room, "Secret/a.md", "unique cached first child", null, "device");
    await engine.preserveRecoveredText(room, "secret/b.md", "unique cached second child", null, "device");
    expect([...copies.values()]).toEqual(["unique cached first child", "unique cached second child"]);
    expect([...copies.keys()].every(path => path.split("/").length === 2)).toBe(true);
  });

  it.each([["raw bytes", "png", "AQID", "BAUG"], ["text", "md", "local text", "edited text"]])("keeps one copy of %s across repeated attempts, and another once the file changes", async (_kind, extension, first, second) => {
    const { files, adapter, room } = fixture(extension);
    room.pathCollisionKeys = [];
    room.pathRecoveryKeys = [`note.${extension}`];
    const engine = new VaultSyncEngine(adapter, {} as never);
    const preserve = () => engine.preserveRecoveredLocalFile(room, { relativePath: `note.${extension}`, sha256: "server" }, "device");
    const copies = () => [...files].filter(([path]) => path.includes("(conflict")).map(([, content]) => content);
    files.set(`Room/Note.${extension}`, first);
    await preserve();
    await preserve();
    expect(copies()).toEqual([first]);
    files.set(`Room/Note.${extension}`, second);
    await preserve();
    await preserve();
    expect(copies()).toEqual([first, second]);
  });
});
