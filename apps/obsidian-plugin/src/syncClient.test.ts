import { canonicalBase64Sha256 } from "@vault-rooms/protocol";
import { describe, expect, it, vi } from "vitest";
import { isTerminalSyncError, RoomPushCoordinator } from "./pushCoordinator.js";
import { FakeBinaryRelay } from "../test/fakeBinaryRelay.js";
import { canonicalPathForConflictCopy, createConflictCopyPath, documentFollowsFile, isConflictCopyPath, isNewLocalNote, isRoomBlockedFileType, isRoomListedFileType, markDocumentSaved, markTextShared, mountPathForRoom, originalOfConflictCopy, pullRemoteFile, resolveCanPushLocalEdits, resolveRoomCrdtEnabled, resolveRoomMountPath, VaultSyncEngine, type MountedRoomState, type RelayFileApi, type RemoteFileContent, type VaultAdapter } from "./syncClient.js";

class FakeVaultAdapter implements VaultAdapter {
  files = new Map<string, string>();

  async read(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) {
      throw new Error(`Missing file: ${path}`);
    }
    return content;
  }

  async write(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }

  // Binary paths are stored as their base64 form, standing in for "raw bytes on disk" - real
  // callers only ever reach these through VaultSyncEngine's readContent/writeContent, never
  // read()/write(), for binary-eligible extensions.
  async readBinary(path: string): Promise<ArrayBuffer> {
    const content = this.files.get(path);
    if (content === undefined) {
      throw new Error(`Missing file: ${path}`);
    }
    const buffer = Buffer.from(content, "base64");
    return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.files.set(path, Buffer.from(data).toString("base64"));
  }

  async delete(path: string): Promise<void> {
    this.files.delete(path);
  }

  async recoverFile(path: string, copyPath: string, replacement?: { text: string } | { bytes: Uint8Array }): Promise<void> {
    if (this.files.has(path)) await this.rename(path, copyPath);
    if (replacement) {
      if (this.files.has(path)) throw new Error("Destination exists");
      this.files.set(path, "bytes" in replacement ? Buffer.from(replacement.bytes).toString("base64") : replacement.text);
    }
  }

  async rename(oldPath: string, newPath: string): Promise<boolean> {
    const content = this.files.get(oldPath);
    if (content === undefined) return false;
    this.files.delete(oldPath);
    this.files.set(newPath, content);
    return true;
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.files.keys()].filter((path) => path.startsWith(prefix));
  }

  onChange(): () => void {
    return () => undefined;
  }
}

class FakeApi implements RelayFileApi {
  writes: Array<{ roomId: string; relativePath: string; baseVersion: number; content: string }> = [];
  nextWrite:
    | { ok: true; relativePath: string; version: number; sha256: string }
    | { ok: false; code: "VERSION_CONFLICT"; serverVersion: number; serverSha256?: string; serverContent?: string } = {
    ok: true,
    relativePath: "Board.md",
    version: 2,
    sha256: "server-2"
  };

  async readFile(): Promise<{ relativePath: string; version: number; sha256: string; content: string }> {
    return { relativePath: "Board.md", version: 2, sha256: "server-2", content: "server" };
  }

  async writeFile(roomId: string, relativePath: string, baseVersion: number, content: string): Promise<{ ok: true; relativePath: string; version: number; sha256: string }> {
    this.writes.push({ roomId, relativePath, baseVersion, content });
    if (!this.nextWrite.ok) {
      const error = new Error("conflict") as Error & { code: string; serverVersion: number; serverSha256?: string; serverContent?: string };
      error.code = this.nextWrite.code;
      error.serverVersion = this.nextWrite.serverVersion;
      if (this.nextWrite.serverSha256 !== undefined) error.serverSha256 = this.nextWrite.serverSha256;
      if (this.nextWrite.serverContent !== undefined) error.serverContent = this.nextWrite.serverContent;
      throw error;
    }
    return this.nextWrite;
  }

  async deleteFile(roomId: string, relativePath: string, baseVersion: number): Promise<{ ok: true; relativePath: string; version: number }> {
    return { ok: true, relativePath, version: baseVersion + 1 };
  }
}

describe("plugin sync core", () => {
  it("computes member and owner mount paths", () => {
    expect(mountPathForRoom({ owner: false, mountRoot: "Vault Rooms", mountName: "Projects Demo", sourcePath: "Projects/Demo" })).toBe(
      "Vault Rooms/Projects Demo"
    );
    expect(mountPathForRoom({ owner: true, mountRoot: "Vault Rooms", mountName: "Projects Demo", sourcePath: "Projects/Demo" })).toBe(
      "Projects/Demo"
    );
  });

  it("ignores a stale owner mount-path override and self-heals to sourcePath", () => {
    // Reproduces the reported stuck-room bug: a room this device owns has a stray
    // settings.roomMountPaths[roomId] override (e.g. left over from earlier testing, before "Local
    // mount path" was hidden for owners) pointing at some unrelated stale subfolder. The owner's
    // mount path must always be sourcePath-derived regardless of what is stored.
    expect(
      resolveRoomMountPath({
        owner: true,
        configuredOverride: "Vault Rooms/stale-testing-subfolder",
        mountRoot: "Vault Rooms",
        mountName: "Projects Demo",
        sourcePath: "Projects/Demo"
      })
    ).toBe("Projects/Demo");
  });

  it("honors a non-owner's configured mount-path override", () => {
    expect(
      resolveRoomMountPath({
        owner: false,
        configuredOverride: "My Custom Folder",
        mountRoot: "Vault Rooms",
        mountName: "Projects Demo",
        sourcePath: "Projects/Demo"
      })
    ).toBe("My Custom Folder");
  });

  it.each([["Rooms\\\\Team\\\\Sub"], ["/Rooms//Team/Sub/"], ["Rooms/Team/Sub"]])("writes a folder the way Obsidian does (%s)", (path) => {
    const input = { owner: false, mountRoot: "Rooms", mountName: "Team", sourcePath: "X" };
    expect(resolveRoomMountPath({ ...input, configuredOverride: path })).toBe("Rooms/Team/Sub");
    expect(resolveRoomMountPath({ ...input, mountRoot: path, configuredOverride: undefined })).toBe("Rooms/Team/Sub/Team");
  });

  it("falls back to the default mount path for a non-owner with no override", () => {
    expect(
      resolveRoomMountPath({
        owner: false,
        configuredOverride: undefined,
        mountRoot: "Vault Rooms",
        mountName: "Projects Demo",
        sourcePath: "Projects/Demo"
      })
    ).toBe("Vault Rooms/Projects Demo");
  });

  it("syncs a file mounted at the vault root without turning its path absolute", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api);
    const room = {
      roomId: "room_1",
      mountPath: "",
      files: {}
    };
    await vault.write("Notes/Board.md", "# Root-mounted note\n");

    await engine.pushLocalChange(room, "Notes/Board.md", "Owner laptop");

    expect(api.writes).toEqual([
      {
        roomId: "room_1",
        relativePath: "Notes/Board.md",
        baseVersion: 0,
        content: "# Root-mounted note\n"
      }
    ]);
  });

  it("creates collision-safe conflict copy paths", async () => {
    const vault = new FakeVaultAdapter();
    await vault.write("Vault Rooms/demo/Board (conflict B 2026-07-06T120000).md", "old");

    await expect(createConflictCopyPath(vault, "Vault Rooms/demo/Board.md", "B", new Date("2026-07-06T12:00:00Z"))).resolves.toBe(
      "Vault Rooms/demo/Board (conflict B 2026-07-06T120000) 2.md"
    );
  });

  it.each([
    ["Huy/QA", "Huy-QA"], ["../../x", "..-..-x"], ["A:B\\C\n", "A-B-C-"], [" / ", "-"], ["", "device"], ["n".repeat(300), "n".repeat(40)]
  ])("keeps the name %j inside one file name of the note's own folder", async (name, label) => {
    const path = await createConflictCopyPath(new FakeVaultAdapter(), "Room/Board.md", name, new Date("2026-07-06T12:00:00Z"));
    expect(path).toBe(`Room/Board (conflict ${label} 2026-07-06T120000).md`);
    expect(canonicalPathForConflictCopy(path)).toBe("Room/Board.md");
  });

  it("queues a note put back to its last scanned text after the live document moved on", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), undefined, undefined, { matchesBaseline: async (_roomId, _path, _epoch, text) => text === "one\ntwo\n" });
    const hash = await VaultSyncEngine.sha256("one\n");
    const room: MountedRoomState = {
      roomId: "r", mountPath: "Room", canPushLocalEdits: true, crdtEnabled: true,
      files: { "note.md": { serverVersion: 1, serverSha256: hash, localSha256: hash, dirty: false, fileIdentity: { fileId: "f", epoch: 0 } } }
    };
    await vault.write("Room/note.md", "one\n");
    await engine.reconcileLocalEdits(room);
    expect(room.pendingCrdtTextPaths).toBeUndefined();
    markDocumentSaved(room, "note.md");
    await engine.reconcileLocalEdits(room);
    expect(room.pendingCrdtTextPaths).toEqual(["note.md"]);
  });

  it("stops treating the saved document as the file's base once a whole-file write lands", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi());
    const hash = await VaultSyncEngine.sha256("one\n");
    const room: MountedRoomState = {
      roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: { "note.md": { serverVersion: 1, serverSha256: hash, localSha256: hash, dirty: false } }
    };
    await vault.write("Room/note.md", "one\n");
    expect(documentFollowsFile(room.files["note.md"])).toBe(false);
    expect(markDocumentSaved(room, "note.md")).toBe(true);
    expect(markDocumentSaved(room, "note.md")).toBe(false);
    expect(documentFollowsFile(room.files["note.md"])).toBe(true);
    // Versions without this field copy it along when they update the hash.
    expect(documentFollowsFile({ ...room.files["note.md"]!, localSha256: await VaultSyncEngine.sha256("two\n") })).toBe(false);

    await engine.applyRemoteChange(room, { relativePath: "note.md", version: 2, sha256: await VaultSyncEngine.sha256("two\n"), content: "two\n" }, "B");
    expect(documentFollowsFile(room.files["note.md"])).toBe(false);
  });

  it("applies remote changes cleanly and creates conflict copies for dirty local files", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      canPushLocalEdits: true,
      files: {
        "Board.md": { serverVersion: 1, serverSha256: "old", localSha256: await VaultSyncEngine.sha256("# Board\n"), dirty: false }
      }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# Board\n");

    await engine.applyRemoteChange(room, { relativePath: "Board.md", version: 2, sha256: "new", content: "# Board\nremote\n" }, "B laptop");
    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board.md")).toBe("# Board\nremote\n");
    expect(room.files["Board.md"]).toMatchObject({ serverVersion: 2, serverSha256: "new", dirty: false });

    room.files["Board.md"] = { serverVersion: 2, serverSha256: "new", localSha256: "local", dirty: true };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# local draft\n");
    await engine.applyRemoteChange(room, { relativePath: "Board.md", version: 3, sha256: "newer", content: "# server wins\n" }, "B laptop");
    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board.md")).toBe("# server wins\n");
    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board (conflict B laptop 2026-07-06T120000).md")).toBe("# local draft\n");
  });

  it("keeps changed local content when a read-only room applies a newer revision", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      canPushLocalEdits: false,
      files: {
        "Board.md": { serverVersion: 2, serverSha256: "old", localSha256: "local", dirty: true }
      }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# local edit that should never have been tracked as dirty\n");

    await engine.applyRemoteChange(room, { relativePath: "Board.md", version: 3, sha256: "newer", content: "# server wins\n" }, "B laptop");

    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board.md")).toBe("# server wins\n");
    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board (conflict B laptop 2026-07-06T120000).md")).toBe("# local edit that should never have been tracked as dirty\n");
    expect(room.files["Board.md"]).toMatchObject({ serverVersion: 3, serverSha256: "newer", dirty: false });
  });

  it.each([
    { allowSameVersion: false, recoverFile: true },
    { allowSameVersion: true, recoverFile: true },
    { allowSameVersion: false, recoverFile: false }
  ])("preserves a never-shared script after unblock (allowSameVersion=$allowSameVersion, recoverFile=$recoverFile)", async ({ allowSameVersion, recoverFile }) => {
    const vault = new FakeVaultAdapter();
    if (!recoverFile) (vault as VaultAdapter).recoverFile = undefined;
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, () => new Date("2026-07-06T12:00:00Z"));
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, blockExecutables: true, files: {} };
    const local = Buffer.from([0xff, 0, 0x80]).toString("base64");
    const content = Buffer.from("remote").toString("base64");
    await vault.write("Room/new.sh", local);
    await engine.pushLocalChange(room, "new.sh", "B");
    expect(api.writes).toEqual([]);
    expect(room.files).toEqual({});

    room.blockExecutables = false;
    const remote = { relativePath: "new.sh", version: 1, sha256: await VaultSyncEngine.sha256(content), content };
    await engine.applyRemoteChange(room, remote, "B", allowSameVersion);

    expect(await vault.read("Room/new.sh")).toBe(content);
    expect(vault.files.get("Room/new (conflict B 2026-07-06T120000).sh")).toBe(local);
    expect(room.files["new.sh"]).toMatchObject({ serverVersion: 1, serverSha256: remote.sha256, dirty: false });
    expect(api.writes).toEqual([]);
  });

  it("preserves a writer's local script on remote delete, including a recreation over a tombstone", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), () => new Date("2026-07-06T12:00:00Z"));
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, blockExecutables: false, files: {} };
    for (const version of [2, 4]) {
      await vault.write("Room/new.sh", Buffer.from(`local ${version}`).toString("base64"));
      await engine.applyRemoteDelete(room, { relativePath: "new.sh", version }, "B");
      expect(await vault.exists("Room/new.sh")).toBe(false);
      expect(room.files["new.sh"]).toMatchObject({ serverVersion: version, serverSha256: null, dirty: false });
    }
    expect([...vault.files.values()]).toEqual([Buffer.from("local 2").toString("base64"), Buffer.from("local 4").toString("base64")]);
  });

  it("recognizes different content placed under a deleted name while the watcher is off", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi());
    const hash = await VaultSyncEngine.sha256("old");
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {
      "note.md": { serverVersion: 1, serverSha256: hash, localSha256: hash, dirty: false }
    } };
    await vault.write("Room/note.md", "old");
    await engine.applyRemoteDelete(room, { relativePath: "note.md", version: 2 }, "B");

    await vault.write("Room/note.md", "old");
    expect(await engine.isUnwatchedReplacement(room, "note.md")).toBe(false);
    await vault.write("Room/note.md", "new");
    expect(await engine.isUnwatchedReplacement(room, "note.md")).toBe(true);
  });

  it("preserves a file created in an app bundle between the initial disk check and a remote write", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), () => new Date("2026-07-06T12:00:00Z"));
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {} };
    const relativePath = "Tool.app/example.txt";
    vault.exists = async (path) => {
      const existed = vault.files.has(path);
      if (path === "Room/Tool.app/example.txt" && !existed) vault.files.set(path, "local");
      return existed;
    };
    await engine.applyRemoteChange(room, { relativePath, version: 1, sha256: "s1", content: "remote" }, "B");
    expect(vault.files.get("Room/Tool.app/example (conflict B 2026-07-06T120000).txt")).toBe("local");
    expect(vault.files.get("Room/Tool.app/example.txt")).toBe("remote");
  });

  it("avoids unnecessary copies and preserves untracked local content in read-only rooms", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi());
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {} };
    const relativePath = "new.sh";
    const content = Buffer.from("same").toString("base64");
    await vault.write("Room/new.sh", content);
    await engine.applyRemoteChange(room, { relativePath, version: 1, sha256: await VaultSyncEngine.sha256(content), content }, "B");
    const next = Buffer.from("new").toString("base64");
    await engine.applyRemoteChange(room, { relativePath, version: 2, sha256: await VaultSyncEngine.sha256(next), content: next }, "B");
    expect([...vault.files.values()]).toEqual([next]);

    room.canPushLocalEdits = false;
    room.files = {};
    await engine.applyRemoteChange(room, { relativePath, version: 3, sha256: await VaultSyncEngine.sha256(content), content }, "B");
    expect(await vault.read("Room/new.sh")).toBe(content);
    expect([...vault.files.values()]).toContain(next);
  });

  it("ignores remote changes and deletes that are not newer than tracked state", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi());
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      files: {
        "Board.md": { serverVersion: 3, serverSha256: "sha-3", localSha256: "sha-3", dirty: false }
      }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "newest");

    await engine.applyRemoteChange(room, { relativePath: "Board.md", version: 2, sha256: "sha-2", content: "stale" }, "B laptop");
    await engine.applyRemoteDelete(room, { relativePath: "Board.md", version: 3 }, "B laptop");

    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board.md")).toBe("newest");
    expect(room.files["Board.md"]).toMatchObject({ serverVersion: 3, serverSha256: "sha-3" });
  });

  it("keeps dirty deleted files as conflict copies and deletes canonical file", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      canPushLocalEdits: true,
      files: {
        "Board.md": { serverVersion: 2, serverSha256: "old", localSha256: "local", dirty: true }
      }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# dirty\n");

    await engine.applyRemoteDelete(room, { relativePath: "Board.md", version: 3 }, "B laptop");
    expect(await vault.exists("Vault Rooms/demo/Projects Demo/Board.md")).toBe(false);
    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board (conflict B laptop 2026-07-06T120000).md")).toBe("# dirty\n");
    expect(room.files["Board.md"]).toMatchObject({ serverVersion: 3, dirty: false });
  });

  it("turns stale local pushes into conflict copies and restores server content", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    api.nextWrite = { ok: false, code: "VERSION_CONFLICT", serverVersion: 4, serverSha256: "server-4", serverContent: "# server\n" };
    const engine = new VaultSyncEngine(vault, api, () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      files: {
        "Board.md": { serverVersion: 3, serverSha256: "server-3", localSha256: "local", dirty: true }
      }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# local\n");

    await engine.pushLocalChange(room, "Board.md", "B laptop");

    expect(api.writes[0]).toMatchObject({ roomId: "room_1", relativePath: "Board.md", baseVersion: 3, content: "# local\n" });
    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board.md")).toBe("# server\n");
    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board (conflict B laptop 2026-07-06T120000).md")).toBe("# local\n");
    expect(room.files["Board.md"]).toMatchObject({ serverVersion: 4, serverSha256: "server-4", dirty: false });
  });

  it("refuses to push a text file that is not UTF-8, leaving it untouched", async () => {
    const vault = new FakeVaultAdapter() as FakeVaultAdapter & { readStrictUtf8(path: string): Promise<string> };
    vault.readStrictUtf8 = async () => {
      throw Object.assign(new Error("This file isn't UTF-8 text."), { code: "VALIDATION_ERROR" });
    };
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, () => new Date("2026-07-06T12:00:00Z"));
    const room = { roomId: "room_1", mountPath: "Vault Rooms/demo/Projects Demo", files: {} };
    await vault.write("Vault Rooms/demo/Projects Demo/export.csv", "name,caf\uFFFD\n");

    await expect(engine.pushLocalChange(room, "export.csv", "B laptop")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    expect(api.writes).toEqual([]);
    expect(await vault.read("Vault Rooms/demo/Projects Demo/export.csv")).toBe("name,caf\uFFFD\n");
  });

  it("leaves the local file alone when a conflict comes back without the server's copy", async () => {
    // The relay withholds the copy from a caller who may write the file but not read it.
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    api.nextWrite = { ok: false, code: "VERSION_CONFLICT", serverVersion: 4 };
    const engine = new VaultSyncEngine(vault, api, () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      files: {
        "Board.md": { serverVersion: 3, serverSha256: "server-3", localSha256: "local", dirty: true }
      }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# local\n");

    await expect(engine.pushLocalChange(room, "Board.md", "B laptop")).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board.md")).toBe("# local\n");
    expect(await vault.list("Vault Rooms/demo/Projects Demo")).toEqual(["Vault Rooms/demo/Projects Demo/Board.md"]);
    expect(room.files["Board.md"]).toMatchObject({ serverVersion: 3, dirty: true });
  });

  it("round-trips binary files (e.g. images) as base64 instead of corrupting them", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, () => new Date("2026-07-06T12:00:00Z"));
    const room = { roomId: "room_1", mountPath: "Vault Rooms/demo/Projects Demo", files: {} };
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);
    await vault.writeBinary("Vault Rooms/demo/Projects Demo/cover.png", pngBytes.buffer);

    api.nextWrite = { ok: true, relativePath: "cover.png", version: 1, sha256: "png-1" };
    await engine.pushLocalChange(room, "cover.png", "B laptop");
    const pushedContent = api.writes[0]?.content;
    expect(pushedContent).toBe(Buffer.from(pngBytes).toString("base64"));

    await engine.applyRemoteChange(room, { relativePath: "cover.png", version: 2, sha256: "png-2", content: pushedContent! }, "B laptop");
    const roundTripped = new Uint8Array(await vault.readBinary("Vault Rooms/demo/Projects Demo/cover.png"));
    expect([...roundTripped]).toEqual([...pngBytes]);
  });

  it("round-trips a previously unlisted attachment extension through the binary lane", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api);
    const room = { roomId: "room_1", mountPath: "Vault Rooms/demo/Projects Demo", files: {} };
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);
    await vault.writeBinary("Vault Rooms/demo/Projects Demo/report.docx", bytes.buffer);

    api.nextWrite = { ok: true, relativePath: "report.docx", version: 1, sha256: "docx-1" };
    await engine.pushLocalChange(room, "report.docx", "B laptop");
    const encoded = Buffer.from(bytes).toString("base64");
    expect(api.writes[0]?.content).toBe(encoded);

    await engine.applyRemoteChange(
      room,
      { relativePath: "report.docx", version: 2, sha256: "docx-2", content: encoded, contentEncoding: "base64" },
      "B laptop"
    );
    expect([...new Uint8Array(await vault.readBinary("Vault Rooms/demo/Projects Demo/report.docx"))]).toEqual([...bytes]);
  });

  it("derives the canonical path a conflict copy forked from", () => {
    expect(canonicalPathForConflictCopy("Vault Rooms/demo/Board (conflict B laptop 2026-07-06T120000).md")).toBe("Vault Rooms/demo/Board.md");
    expect(canonicalPathForConflictCopy("Vault Rooms/demo/Board (conflict B laptop 2026-07-06T120000) 2.md")).toBe("Vault Rooms/demo/Board.md");
    expect(canonicalPathForConflictCopy("Vault Rooms/demo/Board.md")).toBeNull();
    expect(canonicalPathForConflictCopy("Vault Rooms/demo/LICENSE (conflict B laptop 2026-07-06T120000)")).toBe(
      "Vault Rooms/demo/LICENSE"
    );
  });

  it("resolves a conflict by keeping the local conflict copy and re-syncing it", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      files: { "Board.md": { serverVersion: 4, serverSha256: "server-4", localSha256: "server-4", dirty: false } }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# server wins\n");
    await vault.write("Vault Rooms/demo/Projects Demo/Board (conflict B laptop 2026-07-06T120000).md", "# my draft\n");
    api.nextWrite = { ok: true, relativePath: "Board.md", version: 5, sha256: "sha-mine" };

    await engine.resolveConflict(room, "Board.md", "Board (conflict B laptop 2026-07-06T120000).md", "mine", "B laptop");

    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board.md")).toBe("# my draft\n");
    expect(await vault.exists("Vault Rooms/demo/Projects Demo/Board (conflict B laptop 2026-07-06T120000).md")).toBe(false);
    expect(api.writes[0]).toMatchObject({ relativePath: "Board.md", baseVersion: 4, content: "# my draft\n" });
    expect(room.files["Board.md"]).toMatchObject({ serverVersion: 5, serverSha256: "sha-mine" });
  });

  it("resolves a conflict by discarding the local conflict copy", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      files: { "Board.md": { serverVersion: 4, serverSha256: "server-4", localSha256: "server-4", dirty: false } }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# server wins\n");
    await vault.write("Vault Rooms/demo/Projects Demo/Board (conflict B laptop 2026-07-06T120000).md", "# my draft\n");

    await engine.resolveConflict(room, "Board.md", "Board (conflict B laptop 2026-07-06T120000).md", "theirs", "B laptop");

    expect(await vault.read("Vault Rooms/demo/Projects Demo/Board.md")).toBe("# server wins\n");
    expect(await vault.exists("Vault Rooms/demo/Projects Demo/Board (conflict B laptop 2026-07-06T120000).md")).toBe(false);
  });

  it("reconcileLocalEdits marks a tracked file dirty when its on-disk content no longer matches what was last synced (e.g. edited while unmounted)", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      canPushLocalEdits: true,
      files: {
        "Board.md": { serverVersion: 2, serverSha256: "server-2", localSha256: await VaultSyncEngine.sha256("# synced\n"), dirty: false },
        "Untouched.md": { serverVersion: 1, serverSha256: "server-1", localSha256: await VaultSyncEngine.sha256("# same\n"), dirty: false }
      }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# edited while unmounted\n");
    await vault.write("Vault Rooms/demo/Projects Demo/Untouched.md", "# same\n");

    await engine.reconcileLocalEdits(room);

    expect(room.files["Board.md"]?.dirty).toBe(true);
    expect(room.files["Untouched.md"]?.dirty).toBe(false);
  });

  it("reconcileLocalEdits never marks a path dirty for a room this device can't push to, even with a genuine on-disk hash divergence", async () => {
    // Third-hardware-testing-round item 1: a reader-permission member's local file divergence must
    // always silently defer to the synced version - it must never be dirty-tracked (which is what
    // eventually drives a push attempt/conflict-fork), regardless of how real the divergence is.
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      canPushLocalEdits: false,
      files: {
        "Board.md": { serverVersion: 2, serverSha256: "server-2", localSha256: await VaultSyncEngine.sha256("# synced\n"), dirty: false }
      }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# a local edit this reader never intentionally made\n");

    await engine.reconcileLocalEdits(room);

    expect(room.files["Board.md"]?.dirty).toBe(false);
  });

  it("pushLocalChange recreates a remotely-deleted (tombstoned) file with baseVersion 0, not the tombstone's stale version", async () => {
    // Regression test: applyRemoteDelete stores the tombstone's real (non-zero) serverVersion
    // alongside serverSha256: null. pushLocalChange used to compute baseVersion as
    // `current?.serverVersion ?? 0`, which is the tombstone's non-zero version (not 0/undefined)
    // even though the file has no live server content - the server unconditionally rejects any
    // non-zero baseVersion against a deleted file with FILE_DELETED, so a file recreated locally
    // after a remote delete could never sync again.
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      files: {
        "Board.md": { serverVersion: 1, serverSha256: "server-1", localSha256: "server-1", dirty: false }
      }
    };

    // Remote delete tombstones the file - serverVersion is real/non-zero, serverSha256 is null.
    await engine.applyRemoteDelete(room, { relativePath: "Board.md", version: 2 }, "B laptop");
    expect(room.files["Board.md"]).toMatchObject({ serverVersion: 2, serverSha256: null });

    // Recreate the file locally and push it.
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# recreated\n");
    api.nextWrite = { ok: true, relativePath: "Board.md", version: 3, sha256: "server-3" };
    await engine.pushLocalChange(room, "Board.md", "B laptop");

    expect(api.writes[0]).toMatchObject({ roomId: "room_1", relativePath: "Board.md", baseVersion: 0, content: "# recreated\n" });
    expect(room.files["Board.md"]).toMatchObject({ serverVersion: 3, serverSha256: "server-3", dirty: false });
  });

  it("reconcileLocalEdits skips a CRDT-managed .md file even when its on-disk hash has drifted (legitimate CRDT-lane edits), but still marks a non-.md file in the same CRDT-enabled room dirty for the same drift", async () => {
    // Regression test for second-hardware-testing-round item 2: a CRDT-managed .md file's on-disk
    // content changes constantly and legitimately via the CRDT lane (yCollab live edits,
    // CrdtSessionManager's materialize write-back) - none of which ever touch
    // tracked.localSha256 (that bookkeeping belongs to the CAS lane, which CRDT edits bypass
    // entirely by design). Without this guard, reconcileLocalEdits (called on every (re)mount) sees
    // the hash mismatch and marks the file dirty purely as an artifact of stale bookkeeping - the
    // next room_snapshot/remote_file_change for that path then forks a spurious conflict copy.
    // "Asset.txt" is deliberately non-.md (contract 1.1: CRDT eligibility is .md-only) - even in a
    // CRDT-enabled room, it stays on the ordinary CAS lane and must still be marked dirty for a real
    // hash mismatch, same as before this fix.
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      crdtEnabled: true,
      canPushLocalEdits: true,
      files: {
        "CrdtNote.md": { serverVersion: 2, serverSha256: "server-2", localSha256: await VaultSyncEngine.sha256("# synced\n"), dirty: false },
        "Asset.txt": { serverVersion: 1, serverSha256: "server-1", localSha256: await VaultSyncEngine.sha256("same\n"), dirty: false }
      }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/CrdtNote.md", "# live-edited via the CRDT lane\n");
    await vault.write("Vault Rooms/demo/Projects Demo/Asset.txt", "edited while unmounted\n");

    await engine.reconcileLocalEdits(room);

    expect(room.files["CrdtNote.md"]?.dirty).toBe(false);
    expect(room.files["Asset.txt"]?.dirty).toBe(true);
  });

  it("reconcileLocalEdits still marks a .md file dirty for a hash mismatch in a room that is not CRDT-enabled (normal case, unaffected by the CRDT skip above)", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      crdtEnabled: false,
      canPushLocalEdits: true,
      files: {
        "Board.md": { serverVersion: 2, serverSha256: "server-2", localSha256: await VaultSyncEngine.sha256("# synced\n"), dirty: false }
      }
    };
    await vault.write("Vault Rooms/demo/Projects Demo/Board.md", "# edited while unmounted\n");

    await engine.reconcileLocalEdits(room);

    expect(room.files["Board.md"]?.dirty).toBe(true);
  });

  it("reconcileLocalEdits leaves already-dirty files and missing local files untouched", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), () => new Date("2026-07-06T12:00:00Z"));
    const room = {
      roomId: "room_1",
      mountPath: "Vault Rooms/demo/Projects Demo",
      files: {
        "AlreadyDirty.md": { serverVersion: 1, serverSha256: "server-1", localSha256: "stale", dirty: true },
        "Missing.md": { serverVersion: 1, serverSha256: "server-1", localSha256: "stale", dirty: false }
      }
    };
    // Missing.md deliberately never written to the vault - simulates a file that no longer exists locally.

    await engine.reconcileLocalEdits(room);

    expect(room.files["AlreadyDirty.md"]?.dirty).toBe(true);
    expect(room.files["Missing.md"]?.dirty).toBe(false);
  });
});

describe("resolveRoomCrdtEnabled", () => {
  it("prefers the freshest visibleRooms entry when present, regardless of the persisted fallback", () => {
    expect(resolveRoomCrdtEnabled({ crdtEnabled: true }, { crdtEnabled: false })).toBe(true);
    expect(resolveRoomCrdtEnabled({ crdtEnabled: false }, { crdtEnabled: true })).toBe(false);
  });

  it("falls back to the persisted MountedRoomState.crdtEnabled when visibleRooms has no entry for the room yet", () => {
    // This is the startup-window case: visibleRooms is still empty/stale (refreshRooms() hasn't
    // resolved yet), but the client already has a last-known persisted value from a previous
    // session - see CLAUDE.md's post-hardware-testing audit notes.
    expect(resolveRoomCrdtEnabled(undefined, { crdtEnabled: true })).toBe(true);
    expect(resolveRoomCrdtEnabled(undefined, { crdtEnabled: false })).toBe(false);
  });

  it("defaults to false when neither visibleRooms nor a persisted value is available", () => {
    expect(resolveRoomCrdtEnabled(undefined, undefined)).toBe(false);
    expect(resolveRoomCrdtEnabled(undefined, {})).toBe(false);
  });
});

describe("resolveCanPushLocalEdits", () => {
  it("prefers the freshest visibleRooms entry's permissions when present, regardless of the persisted fallback", () => {
    expect(resolveCanPushLocalEdits({ permissions: ["room:read", "file:read", "sync:subscribe", "sync:push"] }, { canPushLocalEdits: false })).toBe(true);
    expect(resolveCanPushLocalEdits({ permissions: ["room:read", "file:read", "sync:subscribe"] }, { canPushLocalEdits: true })).toBe(false);
  });

  it("falls back to the persisted MountedRoomState.canPushLocalEdits when visibleRooms has no entry for the room yet", () => {
    expect(resolveCanPushLocalEdits(undefined, { canPushLocalEdits: true })).toBe(true);
    expect(resolveCanPushLocalEdits(undefined, { canPushLocalEdits: false })).toBe(false);
  });

  it("defaults to false (the safe default) when neither visibleRooms nor a persisted value is available", () => {
    expect(resolveCanPushLocalEdits(undefined, undefined)).toBe(false);
    expect(resolveCanPushLocalEdits(undefined, {})).toBe(false);
  });
});


describe("portable sync identity", () => {
  it("pauses duplicate live aliases even when saved metadata matches but local bytes differ", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api);
    const state = { serverVersion: 1, serverSha256: "same", localSha256: "same", dirty: false };
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: { "Note.md": { ...state }, "note.md": { ...state } } };
    vault.files.set("Room/Note.md", "offline one");
    vault.files.set("Room/note.md", "offline two");
    const before = JSON.stringify(room.files);
    await engine.applyRemoteChange(room, { relativePath: "Note.md", version: 2, sha256: "remote", content: "remote" }, "device");
    expect(JSON.stringify(room.files)).toBe(before);
    expect([...vault.files.values()]).toEqual(["offline one", "offline two"]);
  });

  it("pushes a case/NFD alias using the tracked server version without adding tracking", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api);
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: {
      "Café.md": { serverVersion: 7, serverSha256: "old", localSha256: "old", dirty: true }
    } };
    vault.files.set("Room/cafe\u0301.MD", "edited");
    api.nextWrite = { ok: true, relativePath: "Café.md", version: 8, sha256: "new" };

    await engine.pushLocalChange(room, "cafe\u0301.MD", "device");

    expect(api.writes[0]?.baseVersion).toBe(7);
    expect(Object.keys(room.files)).toEqual(["Café.md"]);
    expect(room.files["Café.md"]?.serverVersion).toBe(8);
  });

  it("preserves both conflicting tracking entries and disk content", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api);
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {
      "Note.md": { serverVersion: 1, serverSha256: "one", localSha256: "one", dirty: true },
      "note.md": { serverVersion: 2, serverSha256: "two", localSha256: "two", dirty: true }
    } };
    vault.files.set("Room/Note.md", "local one");
    vault.files.set("Room/note.md", "local two");
    const before = JSON.stringify(room.files);

    await engine.pushLocalChange(room, "Note.md", "device");
    await engine.applyRemoteDelete(room, { relativePath: "NOTE.md", version: 9 }, "device");
    await engine.applyRemoteChange(room, { relativePath: "Note.md", version: 10, sha256: "remote", content: "remote" }, "device");

    expect(api.writes).toEqual([]);
    expect(JSON.stringify(room.files)).toBe(before);
    expect([...vault.files.values()]).toEqual(["local one", "local two"]);
  });

  it("does not read, push, or delete quarantined aliases", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api);
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", pathCollisionKeys: ["note.md"], files: {
      "Note.md": { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: true }
    } };
    vault.files.set("Room/Note.md", "local");
    await engine.pushLocalChange(room, "Note.md", "device");
    await engine.pushLocalDelete(room, "NOTE.md");
    await engine.applyRemoteDelete(room, { relativePath: "NOTE.md", version: 9 }, "device");
    expect(api.writes).toEqual([]);
    expect(vault.files.get("Room/Note.md")).toBe("local");
    expect(room.files["Note.md"]?.dirty).toBe(true);
  });
});


describe("collision recovery preservation", () => {
  it("keeps differing local bytes as a conflict copy before adopting a surviving file", async () => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi(), () => new Date("2026-10-01T00:00:00Z"));
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: false, files: {
      "Note.md": { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: false }
    } };
    vault.files.set("Room/Note.md", "quarantined local");
    await engine.preserveRecoveredLocalFile(room, { relativePath: "note.md", sha256: await VaultSyncEngine.sha256("survivor") }, "device");
    await engine.applyRemoteChange(room, { relativePath: "note.md", version: 5, sha256: "survivor", content: "survivor" }, "server", true);
    expect(vault.files.get("Room/Note (conflict device 2026-10-01T000000).md")).toBe("quarantined local");
    expect(vault.files.get("Room/Note.md")).toBe("survivor");
  });
});

describe("isRoomBlockedFileType", () => {
  it("uses the room's own list, the built-in one without it, and only while blocking is on", () => {
    expect(isRoomBlockedFileType({ blockExecutables: true }, "setup.exe")).toBe(true);
    expect(isRoomBlockedFileType({ blockExecutables: false }, "setup.exe")).toBe(false);
    const custom = { blockExecutables: true, blockedFileExtensions: ["xyz"] };
    expect(isRoomBlockedFileType(custom, "export.XYZ")).toBe(true);
    expect(isRoomBlockedFileType(custom, "setup.exe")).toBe(false);
    const switchedOff = { ...custom, blockExecutables: false };
    expect(isRoomListedFileType(switchedOff, "export.xyz")).toBe(true);
    // A damaged saved list is not trusted: the built-in list applies.
    expect(isRoomBlockedFileType({ blockExecutables: true, blockedFileExtensions: ["a/b"] }, "setup.exe")).toBe(true);
  });
});

describe("local files a remote change cannot overwrite", () => {
  it.each(["download", "delete"])("preserves local-only data when an extension leaves the block list before a remote %s", async (kind) => {
    const roomState: MountedRoomState = {
      roomId: "qa", serverId: "fake", mountPath: "Shared", files: {},
      blockExecutables: true, blockedFileExtensions: ["sh", "exe"], canPushLocalEdits: true
    };
    const vault = new FakeVaultAdapter();
    const sync = new VaultSyncEngine(vault, new FakeApi());
    // The local watcher deliberately leaves new blocked files untracked.
    vault.files.set("Shared/example.sh", "local unsynced work");
    expect(isRoomBlockedFileType(roomState, "example.sh")).toBe(true);
    roomState.blockedFileExtensions = ["exe"];
    if (kind === "download") {
      await sync.applyRemoteChange(roomState, {
        relativePath: "example.sh", version: 1, sha256: "different", content: "already existed on relay", contentEncoding: "utf8"
      }, "QA");
    } else {
      await sync.applyRemoteDelete(roomState, { relativePath: "example.sh", version: 2 }, "QA");
    }
    expect([...vault.files.values()]).toContain("local unsynced work");
  });
});

describe("isNewLocalNote", () => {
  const shared = { serverVersion: 1, serverSha256: "s1", localSha256: "s1", dirty: false };
  it.each([
    ["nothing is shared there", undefined, true],
    ["a shared note is there", shared, false],
    ["its delete was not sent", { ...shared, localDeleted: true }, true],
    ["its delete was sent and not answered", { ...shared, localDeleted: true, deleteSent: true as const }, true]
  ])("tells a new file from an edit of the note when %s", (_when, tracked, isNew) => {
    const room: MountedRoomState = { roomId: "room_1", mountPath: "Notes", crdtEnabled: true, files: tracked ? { "note.md": tracked } : {} };
    expect(isNewLocalNote(room, "note.md", false)).toBe(isNew);
  });
});

describe("a name whose note was deleted", () => {
  const TOMBSTONE = { serverVersion: 2, serverSha256: null, localSha256: null, dirty: false };

  function withTombstone() {
    const vault = new FakeVaultAdapter();
    const retireReplacedDocument = vi.fn(async () => undefined);
    const engine = new VaultSyncEngine(vault, new FakeApi(), undefined, undefined, { matchesBaseline: async () => true, retireReplacedDocument });
    const room: MountedRoomState = { roomId: "room_1", mountPath: "Notes", crdtEnabled: true, canPushLocalEdits: true, files: { "note.md": { ...TOMBSTONE } } };
    return { vault, engine, room, retireReplacedDocument };
  }

  // An open live document keeps the hash the file was downloaded with; `seenSha256` follows the relay.
  it.each([
    ["the relay's last text", "last\n", true],
    ["nothing yet", "", false],
    ["the text it was downloaded with", "first\n", false],
    ["other text", "other\n", false]
  ])("takes the delete back only for a file with the relay's last text, not for one with %s", async (_text, text, isKept) => {
    for (const first of ["first\n", ""]) {
      const vault = new FakeVaultAdapter();
      vault.files.set("Notes/note.md", text);
      const engine = new VaultSyncEngine(vault, new FakeApi());
      const room: MountedRoomState = { roomId: "room_1", mountPath: "Notes", crdtEnabled: true, canPushLocalEdits: true, files: { "note.md": {
        serverVersion: 1, serverSha256: await VaultSyncEngine.sha256(first), localSha256: null, dirty: false,
        seenSha256: await VaultSyncEngine.sha256("last\n"), localDeleted: true
      } } };
      const withdrawCreate = vi.fn(() => true);
      expect(await engine.keepRestoredNote(room, "note.md", withdrawCreate)).toBe(isKept);
      expect(withdrawCreate).toHaveBeenCalledTimes(isKept ? 1 : 0);
      expect(room.files["note.md"]!.localDeleted).toBe(!isKept);
    }
  });

  // Its saved document would open as the next note's, whose epoch can be the same.
  it("loses the deleted note's document before the next note is written there", async () => {
    const { vault, engine, room, retireReplacedDocument } = withTombstone();
    await engine.applyRemoteChange(room, {
      relativePath: "note.md", version: 3, sha256: "s3", content: "next", fileIdentity: { fileId: "file_2", epoch: 0 }
    } as Parameters<VaultSyncEngine["applyRemoteChange"]>[1], "Mac");
    expect(vault.files.get("Notes/note.md")).toBe("next");
    expect(retireReplacedDocument).toHaveBeenCalledExactlyOnceWith("room_1", "note.md", 0);
  });

  it("loses the deleted note's document before another note is renamed to it", async () => {
    const { vault, engine, room, retireReplacedDocument } = withTombstone();
    vault.files.set("Notes/other.md", "other");
    room.files["other.md"] = { serverVersion: 1, serverSha256: "s1", localSha256: "s1", dirty: false, fileIdentity: { fileId: "file_2", epoch: 4 } };
    expect(await engine.prepareRemoteRename(room, "other.md", "note.md", "Mac", 4)).toEqual({ applies: true });
    expect(retireReplacedDocument).toHaveBeenCalledExactlyOnceWith("room_1", "note.md", undefined, 4);
  });
});

describe("ordinary Markdown deletes", () => {
  it.each([true, false])("keeps the delete tied to the original baseline after a remote change (identity: %s)", async (hasIdentity) => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const remove = vi.spyOn(api, "deleteFile");
    const engine = new VaultSyncEngine(vault, api);
    const identity = { fileId: "original", epoch: 2 };
    const room: MountedRoomState = { roomId: "room", mountPath: "Shared", crdtEnabled: true, files: {} };
    await engine.applyRemoteChange(room, {
      relativePath: "Note.md", sha256: "original-sha", version: 4, content: "original",
      ...(hasIdentity && { fileIdentity: identity })
    }, "peer");
    await vault.delete("Shared/Note.md");
    room.files["Note.md"]!.localDeleted = true;

    await engine.applyRemoteChange(room, {
      relativePath: "Note.md", sha256: "replacement-sha", version: 6, content: "replacement",
      fileIdentity: { fileId: "replacement", epoch: 0 }
    }, "peer");
    expect(await vault.exists("Shared/Note.md")).toBe(false);
    await engine.pushLocalDelete(room, "Note.md");
    expect(remove.mock.calls[0]).toEqual(["room", "Note.md", 4, { identity: hasIdentity ? identity : undefined }]);
  });

  it.each([
    ["a queued rename put another note's file there", true, "Other.md", true],
    ["the note was created again", true, undefined, false],
    ["only the spelling of the name changed", true, "note.md", false],
    ["the room has no live editing", false, "Other.md", false]
  ])("with a file at the deleted path because %s", async (_why, crdtEnabled, renamedFrom, sent) => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const remove = vi.spyOn(api, "deleteFile");
    const engine = new VaultSyncEngine(vault, api);
    const identity = { fileId: "original", epoch: 2 };
    const room: MountedRoomState = {
      roomId: "room", mountPath: "Shared", crdtEnabled,
      files: { "Note.md": { serverVersion: 4, serverSha256: "sha", localSha256: "sha", dirty: false, localDeleted: true, fileIdentity: identity } },
      ...(renamedFrom && { pendingCrdtOperations: [
        { operationId: "r1", kind: "rename", oldRelativePath: renamedFrom, relativePath: "Note.md", queuedAt: "t" }
      ] })
    };
    await vault.write("Shared/Note.md", "other text");
    await engine.pushLocalDelete(room, "Note.md");
    expect(remove.mock.calls).toEqual(sent ? [["room", "Note.md", 4, { identity }]] : []);
    if (sent) expect(room.files["Note.md"]).toBeUndefined();
    else expect(room.files["Note.md"]).toMatchObject({ localDeleted: false });
    expect(await vault.read("Shared/Note.md")).toBe("other text");
  });

  function preIdentityDelete(crdtEnabled: boolean | undefined, ...results: Array<Error | "ok">) {
    const api = new FakeApi();
    const remove = vi.spyOn(api, "deleteFile");
    for (const result of results) {
      if (result === "ok") remove.mockResolvedValueOnce({ ok: true, relativePath: "Note.md", version: 5 });
      else remove.mockRejectedValueOnce(result);
    }
    const engine = new VaultSyncEngine(new FakeVaultAdapter(), api);
    const room: MountedRoomState = { roomId: "room", mountPath: "Shared", crdtEnabled, files: {
      "Note.md": { serverVersion: 4, serverSha256: "sha", localSha256: "sha", dirty: false, localDeleted: true }
    } };
    return { engine, room, remove, api };
  }
  const conflict = () => Object.assign(new Error("changed"), { code: "VERSION_CONFLICT" });

  it("holds a history delete when the relay advertises content checks only for the original guard", async () => {
    const { room, remove, api } = preIdentityDelete(true, conflict(), "ok");
    const hash = await VaultSyncEngine.sha256("last seen");
    room.files["Note.md"]!.serverSha256 = hash;
    const engine = new VaultSyncEngine(new FakeVaultAdapter(), api, undefined, {
      guardedDeletes: () => true,
      guardedCrdtContentDeletes: () => true
    });

    await expect(engine.pushLocalDelete(room, "Note.md")).rejects.toMatchObject({ code: "DELETE_NEEDS_RELAY_UPGRADE" });
    expect(remove.mock.calls).toEqual([["room", "Note.md", 4, { identity: undefined, expectedHashes: [hash] }]]);
    expect(room.files["Note.md"]).toMatchObject({ localDeleted: true });
  });

  it.each([true, undefined])("falls back to the relay's history check when live edits moved a pre-identity note on (live: %s)", async (crdtEnabled) => {
    const { engine, room, remove } = preIdentityDelete(crdtEnabled, conflict(), "ok");
    await engine.pushLocalDelete(room, "Note.md");
    // First the tracked version itself, then the unguarded request the relay matches against the note's history.
    expect(remove.mock.calls).toEqual([["room", "Note.md", 4, { identity: undefined }], ["room", "Note.md", 4]]);
    expect(room.files["Note.md"]).toBeUndefined();
  });

  it("keeps the tracked-version check alone outside live editing, and when the history check refuses too", async () => {
    const plain = preIdentityDelete(false, conflict());
    await expect(plain.engine.pushLocalDelete(plain.room, "Note.md")).rejects.toMatchObject({ code: "CRDT_DELETE_TARGET_CHANGED" });
    expect(plain.remove).toHaveBeenCalledTimes(1);

    const live = preIdentityDelete(true, conflict(), conflict());
    await expect(live.engine.pushLocalDelete(live.room, "Note.md")).rejects.toMatchObject({ code: "CRDT_DELETE_TARGET_CHANGED" });
    expect(live.remove).toHaveBeenCalledTimes(2);
    expect(live.room.files["Note.md"]).toBeUndefined();

    // A note with a saved identity never drops it for the unguarded request.
    const identified = preIdentityDelete(true, conflict());
    identified.room.files["Note.md"]!.fileIdentity = { fileId: "note", epoch: 1 };
    await expect(identified.engine.pushLocalDelete(identified.room, "Note.md")).rejects.toMatchObject({ code: "CRDT_DELETE_TARGET_CHANGED" });
    expect(identified.remove.mock.calls).toEqual([["room", "Note.md", 4, { identity: { fileId: "note", epoch: 1 } }]]);
  });

  async function trackedDelete(crdtEnabled: boolean | undefined, guarded: { value: boolean }) {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const remove = vi.spyOn(api, "deleteFile");
    const engine = new VaultSyncEngine(vault, api, undefined, { guardedDeletes: () => guarded.value });
    const room: MountedRoomState = { roomId: "room", mountPath: "Shared", crdtEnabled, files: {} };
    await engine.applyRemoteChange(room, {
      relativePath: "Note.md", sha256: "sha", version: 4, content: "shared", fileIdentity: { fileId: "note", epoch: 1 }
    }, "peer");
    await vault.delete("Shared/Note.md");
    room.files["Note.md"]!.localDeleted = true;
    return { engine, room, remove };
  }

  it.each([true, false, undefined])("holds a Markdown delete when room mode may be stale (%s)", async (crdtEnabled) => {
    const guarded = { value: false };
    const { engine, room, remove } = await trackedDelete(crdtEnabled, guarded);
    // The relay may now have live editing enabled and another note at this name.
    await expect(engine.pushLocalDelete(room, "Note.md")).rejects.toMatchObject({ code: "DELETE_NEEDS_RELAY_UPGRADE" });
    expect(remove).not.toHaveBeenCalled();
    expect(room.files["Note.md"]).toMatchObject({ localDeleted: true, serverVersion: 4 });
    expect(isTerminalSyncError(Object.assign(new Error(), { code: "DELETE_NEEDS_RELAY_UPGRADE" }))).toBe(false);

    guarded.value = true;
    await engine.pushLocalDelete(room, "Note.md");
    expect(remove).toHaveBeenCalledWith("room", "Note.md", 4, { identity: { fileId: "note", epoch: 1 } });
    expect(room.files["Note.md"]).toBeUndefined();
  });
});

describe("binary content carried as bytes", () => {
  type Source = "base64" | "bytes";
  const COPY = "Room/photo (conflict B 2026-07-06T120000).png";
  const OLD = Uint8Array.from([0xff, 0x00, 0x80, 0x7f]);
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);
  // localSha256 recorded by the 0.3.0 engine for PNG: SHA-256 of the text "iVBORw0KGgoAAQL/".
  const PNG_LOCAL_SHA256 = "365593c144d8163fee019cd0ae5672eaa588704a255dc804cb2a1a8a3be9c00c";

  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

  /** The 0.3.0 fingerprint formula, kept independent of the code under test. */
  async function legacySha256(bytes: Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(base64(bytes)));
    return Buffer.from(digest).toString("hex");
  }

  function remoteFile(source: Source, relativePath: string, version: number, bytes: Uint8Array): RemoteFileContent {
    const meta = { relativePath, version, sha256: `server-${version}` };
    if (source === "base64") return { ...meta, content: base64(bytes), contentEncoding: "base64" };
    // A received frame hands over a view into a larger buffer, so the offset has to be honored.
    const frame = new Uint8Array(bytes.byteLength + 9).fill(0xee);
    frame.set(bytes, 5);
    return { ...meta, bytes: frame.subarray(5, 5 + bytes.byteLength) };
  }

  async function setup(local?: Uint8Array, tracked?: { dirty: boolean }) {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const recoverFile = vi.spyOn(vault, "recoverFile");
    const write = vi.spyOn(vault, "write");
    const engine = new VaultSyncEngine(vault, api, () => new Date("2026-07-06T12:00:00Z"));
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {} };
    if (local) await vault.writeBinary("Room/photo.png", Uint8Array.from(local).buffer);
    if (tracked) {
      room.files["photo.png"] = { serverVersion: 1, serverSha256: "server-1", localSha256: await legacySha256(OLD), dirty: tracked.dirty };
    }
    return { vault, api, engine, room, recoverFile, write };
  }

  const disk = (vault: FakeVaultAdapter) => Object.fromEntries(vault.files);

  it.each([0, 1, 2, 3, 4, 5, 4096, 3 * 65_536 - 1, 3 * 65_536, 3 * 65_536 + 1])("fingerprints %i bytes exactly as 0.3.0 did", async (length) => {
    const bytes = Uint8Array.from({ length }, (_, index) => (index * 31 + 7) & 0xff);
    expect(canonicalBase64Sha256(bytes)).toBe(await legacySha256(bytes));
    expect(canonicalBase64Sha256(bytes)).toBe(await VaultSyncEngine.sha256(base64(bytes)));
  });

  describe.each<Source>(["base64", "bytes"])("from a %s source", (source) => {
    it("applies a new and an updated file, and the next dirty scan finds nothing to push", async () => {
      const { vault, engine, room, write } = await setup();
      await engine.applyRemoteChange(room, remoteFile(source, "photo.png", 1, OLD), "B");
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
      expect(room.files).toEqual({
        "photo.png": { serverVersion: 1, serverSha256: "server-1", localSha256: await legacySha256(OLD), dirty: false }
      });

      await engine.applyRemoteChange(room, remoteFile(source, "photo.png", 2, PNG), "B");
      const applied = { serverVersion: 2, serverSha256: "server-2", localSha256: PNG_LOCAL_SHA256, dirty: false };
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(PNG) });
      expect(room.files).toEqual({ "photo.png": applied });

      await engine.reconcileLocalEdits(room);
      expect(room.files).toEqual({ "photo.png": applied });

      await vault.writeBinary("Room/photo.png", Uint8Array.from(OLD).buffer);
      await engine.reconcileLocalEdits(room);
      expect(room.files).toEqual({ "photo.png": { ...applied, localSha256: await legacySha256(OLD), dirty: true } });
      expect(write).not.toHaveBeenCalled();
    });

    it("applies an empty file", async () => {
      const { vault, engine, room } = await setup(OLD, { dirty: false });
      const empty = new Uint8Array();
      await engine.applyRemoteChange(room, remoteFile(source, "photo.png", 2, empty), "B");
      expect(disk(vault)).toEqual({ "Room/photo.png": "" });
      expect(room.files["photo.png"]?.localSha256).toBe(await legacySha256(empty));
    });

    it("keeps the old bytes of a dirty file in one conflict copy", async () => {
      const { vault, engine, room, recoverFile } = await setup(OLD, { dirty: true });
      await engine.applyRemoteChange(room, remoteFile(source, "photo.png", 2, PNG), "B");
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(PNG), [COPY]: base64(OLD) });
      expect(room.files).toEqual({
        "photo.png": { serverVersion: 2, serverSha256: "server-2", localSha256: PNG_LOCAL_SHA256, dirty: false }
      });
      expect(recoverFile).toHaveBeenCalledOnce();
    });

    it.each(["local-only file", "paused collision"])("replaces a %s through recoverFile with bytes", async (kind) => {
      const paused = kind === "paused collision";
      const { vault, engine, room, recoverFile } = await setup(OLD, paused ? { dirty: false } : undefined);
      await engine.applyRemoteChange(room, remoteFile(source, "photo.png", 2, PNG), "B", paused, paused);
      expect(recoverFile).toHaveBeenCalledOnce();
      const [path, copyPath, replacement] = recoverFile.mock.calls[0]!;
      expect([path, copyPath]).toEqual(["Room/photo.png", COPY]);
      expect(Object.keys(replacement!)).toEqual(["bytes"]);
      expect([...(replacement as { bytes: Uint8Array }).bytes]).toEqual([...PNG]);
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(PNG), [COPY]: base64(OLD) });
      expect(room.files).toEqual({
        "photo.png": { serverVersion: 2, serverSha256: "server-2", localSha256: PNG_LOCAL_SHA256, dirty: false }
      });
    });

    it("adopts a local-only file that already holds the incoming bytes without a copy", async () => {
      const { vault, engine, room, recoverFile } = await setup(PNG);
      await engine.applyRemoteChange(room, remoteFile(source, "photo.png", 1, PNG), "B");
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(PNG) });
      expect(recoverFile).not.toHaveBeenCalled();
      expect(room.files).toEqual({
        "photo.png": { serverVersion: 1, serverSha256: "server-1", localSha256: PNG_LOCAL_SHA256, dirty: false }
      });
    });

    it("lands Photo.PNG on the tracked photo.png entry", async () => {
      const { vault, engine, room } = await setup(OLD, { dirty: false });
      await engine.applyRemoteChange(room, remoteFile(source, "Photo.PNG", 2, PNG), "B");
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(PNG) });
      expect(room.files).toEqual({
        "photo.png": { serverVersion: 2, serverSha256: "server-2", localSha256: PNG_LOCAL_SHA256, dirty: false }
      });
    });
  });

  it("compares bytes, not base64 text, and keeps the wire hash of a noncanonical legacy encoding", async () => {
    const { vault, engine, room, recoverFile } = await setup(OLD);
    const unpadded = base64(OLD).replace(/=+$/, "");
    expect(unpadded).not.toBe(base64(OLD));
    await engine.applyRemoteChange(room, { relativePath: "photo.png", version: 1, sha256: "server-1", content: unpadded, contentEncoding: "base64" }, "B");
    expect(recoverFile).not.toHaveBeenCalled();
    expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
    expect(room.files["photo.png"]?.localSha256).toBe(await VaultSyncEngine.sha256(unpadded));
  });

  it("preserves a quarantined binary only when it differs from the surviving version", async () => {
    const { vault, engine, room } = await setup(OLD, { dirty: false });
    await engine.preserveRecoveredLocalFile(room, { relativePath: "photo.png", sha256: await legacySha256(OLD) }, "B");
    expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
    await engine.preserveRecoveredLocalFile(room, { relativePath: "photo.png", sha256: await legacySha256(PNG) }, "B");
    expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD), [COPY]: base64(OLD) });
  });

  it("still pushes base64 and keeps both binaries when that push conflicts", async () => {
    const { vault, api, engine, room } = await setup(OLD, { dirty: true });
    api.nextWrite = { ok: false, code: "VERSION_CONFLICT", serverVersion: 3, serverSha256: "server-3", serverContent: base64(PNG) };
    await engine.pushLocalChange(room, "photo.png", "B");
    expect(api.writes).toEqual([{ roomId: "r", relativePath: "photo.png", baseVersion: 1, content: base64(OLD) }]);
    expect(disk(vault)).toEqual({ "Room/photo.png": base64(PNG), [COPY]: base64(OLD) });
    expect(room.files).toEqual({
      "photo.png": { serverVersion: 3, serverSha256: "server-3", localSha256: PNG_LOCAL_SHA256, dirty: false }
    });
  });

  it.each(["the relay", "this device"])("adopts an empty local-only file when only %s treats its type as text", async (textSide) => {
    const { vault, engine, room, recoverFile } = await setup();
    const relayIsText = textSide === "the relay";
    const relativePath = relayIsText ? "empty.png" : "empty.txt";
    vault.files.set(`Room/${relativePath}`, "");
    await engine.applyRemoteChange(room, { relativePath, version: 1, sha256: "server-1", content: "", contentEncoding: relayIsText ? "utf8" : "base64" }, "B");
    expect(recoverFile).not.toHaveBeenCalled();
    expect(disk(vault)).toEqual({ [`Room/${relativePath}`]: "" });
    expect(room.files[relativePath]).toMatchObject({ serverVersion: 1, dirty: false });
  });

  it("does not adopt an empty local-only file for a body with content", async () => {
    const { vault, engine, room } = await setup(new Uint8Array());
    await engine.applyRemoteChange(room, { relativePath: "photo.png", version: 1, sha256: "server-1", content: "text", contentEncoding: "utf8" }, "B");
    expect(disk(vault)).toEqual({ "Room/photo.png": "text", [COPY]: "" });
  });

  it("reads tracking after the file and before hashing it", async () => {
    const { vault, api, engine, room } = await setup();
    const track = (serverVersion: number) => {
      room.files["Board.txt"] = { serverVersion, serverSha256: `server-${serverVersion}`, localSha256: null, dirty: true };
    };
    track(1);
    vi.spyOn(vault, "read").mockImplementation(async () => {
      track(5);
      return "local";
    });
    const sha256 = vi.spyOn(VaultSyncEngine, "sha256").mockImplementation(async () => {
      track(9);
      return "local-sha";
    });
    vault.files.set("Room/Board.txt", "local");
    await engine.pushLocalChange(room, "Board.txt", "B").finally(() => sha256.mockRestore());
    expect(api.writes.map((write) => write.baseVersion)).toEqual([5]);
  });

  describe("over raw HTTP", () => {
    type Encoding = "base64" | "raw";
    const NEWER = Uint8Array.from([1, 2, 3]);
    const encodings: Encoding[] = ["base64", "raw"];

    /** `photo.png` holds a local edit of version 1 on disk; the relay serves `server` as its live file. */
    async function pushSetup(encoding: Encoding, server: { version: number; bytes: Uint8Array } = { version: 1, bytes: NEWER }, local = OLD) {
      const base = await setup(local, { dirty: true });
      const relay = new FakeBinaryRelay();
      relay.put("photo.png", server.version, server.bytes);
      if (encoding === "raw") relay.enableRaw();
      const engine = new VaultSyncEngine(base.vault, relay, () => new Date("2026-07-06T12:00:00Z"));
      return { ...base, relay, engine, before: structuredClone(base.room.files) };
    }

    describe.each(encodings)("%s push", (encoding) => {
      // An embedded 0.3.0 relay refuses a raw PUT without a body, so an empty file always travels as JSON.
      it.each([["a binary", OLD, encoding], ["an empty", new Uint8Array(), "base64"]])("stores %s file and records the same tracking", async (_name, local, sentAs) => {
        const { relay, engine, room, vault } = await pushSetup(encoding, undefined, local);
        await engine.pushLocalChange(room, "photo.png", "B");
        expect(relay.calls).toEqual([`PUT ${sentAs} photo.png@1`]);
        expect([...relay.files.get("photo.png")!.bytes]).toEqual([...local]);
        expect(disk(vault)).toEqual({ "Room/photo.png": base64(local) });
        const sha256 = await legacySha256(local);
        expect(room.files).toEqual({ "photo.png": { serverVersion: 2, serverSha256: sha256, localSha256: sha256, dirty: false } });
      });

      it("keeps both on a push conflict", async () => {
        const { relay, engine, room, vault } = await pushSetup(encoding, { version: 3, bytes: PNG });
        await engine.pushLocalChange(room, "photo.png", "B");
        expect(relay.calls).toEqual(encoding === "raw" ? ["PUT raw photo.png@1", "GET raw photo.png@3"] : ["PUT base64 photo.png@1"]);
        expect(disk(vault)).toEqual({ "Room/photo.png": base64(PNG), [COPY]: base64(OLD) });
        expect(room.files).toEqual({
          "photo.png": { serverVersion: 3, serverSha256: PNG_LOCAL_SHA256, localSha256: PNG_LOCAL_SHA256, dirty: false }
        });
      });

      it("leaves the file and tracking alone when the writer may not read the server copy", async () => {
        const { relay, engine, room, vault, before } = await pushSetup(encoding, { version: 3, bytes: PNG });
        relay.canRead = false;
        await expect(engine.pushLocalChange(room, "photo.png", "B")).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        expect(relay.calls).toEqual([`PUT ${encoding} photo.png@1`]);
        expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
        expect(room.files).toEqual(before);
      });

      it("waits for a remote tombstone before retrying a rejected upload", async () => {
        const { relay, engine, room, vault, before } = await pushSetup(encoding);
        relay.files.get("photo.png")!.deleted = true;
        const error: unknown = await engine.pushLocalChange(room, "photo.png", "B").catch((reason: unknown) => reason);
        expect(error).toMatchObject({ code: "FILE_DELETED" });
        expect(isTerminalSyncError(error)).toBe(false);
        expect(relay.calls).toEqual([`PUT ${encoding} photo.png@1`]);
        expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
        expect(room.files).toEqual({ "photo.png": { ...before["photo.png"], awaitingRemoteDelete: true } });
        await engine.pushLocalChange(room, "photo.png", "B");
        expect(relay.calls).toEqual([`PUT ${encoding} photo.png@1`]);
      });

      it("bases the write on tracking that changed while the file was read", async () => {
        const { relay, engine, room, vault } = await pushSetup(encoding, { version: 5, bytes: PNG });
        const readBinary = vault.readBinary.bind(vault);
        vi.spyOn(vault, "readBinary").mockImplementation(async (path) => {
          const data = await readBinary(path);
          room.files["photo.png"] = { ...room.files["photo.png"]!, serverVersion: 5 };
          return data;
        });
        await engine.pushLocalChange(room, "photo.png", "B");
        expect(relay.calls).toEqual([`PUT ${encoding} photo.png@5`]);
      });
    });

    it("pushes text and Markdown as text even when raw is on", async () => {
      const { relay, engine, room, vault } = await pushSetup("raw");
      vault.files.set("Room/Board.md", "# hi");
      const writeFile = vi.spyOn(relay, "writeFile").mockResolvedValue({ ok: true, relativePath: "Board.md", version: 1, sha256: "s" });
      await engine.pushLocalChange(room, "Board.md", "B");
      expect(writeFile).toHaveBeenCalledWith("r", "Board.md", 0, "# hi");
      expect(relay.calls).toEqual([]);
    });

    it("never reads over raw to resolve a base64 conflict that came without the server copy", async () => {
      const { relay, engine, room, vault, before } = await pushSetup("base64", { version: 3, bytes: PNG });
      vi.spyOn(relay, "writeFile").mockRejectedValue(Object.assign(new Error("conflict"), { code: "VERSION_CONFLICT", serverVersion: 3, serverSha256: PNG_LOCAL_SHA256 }));
      await expect(engine.pushLocalChange(room, "photo.png", "B")).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      expect(relay.calls).toEqual([]);
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
      expect(room.files).toEqual(before);
    });

    it("leaves a conflict pending when a newer revision overtakes the follow-up read, then keeps both on that revision", async () => {
      const { relay, engine, room, vault, before } = await pushSetup("raw", { version: 3, bytes: PNG });
      relay.onRequest = (call) => {
        if (call.startsWith("GET")) relay.put("photo.png", 4, NEWER);
      };
      await engine.pushLocalChange(room, "photo.png", "B");
      expect(relay.calls).toEqual(["PUT raw photo.png@1", "GET raw photo.png@3"]);
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
      expect(room.files).toEqual(before);
      expect(room.files["photo.png"]?.dirty).toBe(true);

      await engine.applyRemoteChange(room, { ...relay.entry("photo.png"), bytes: NEWER }, "B");
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(NEWER), [COPY]: base64(OLD) });
      expect(room.files["photo.png"]).toMatchObject({ serverVersion: 4, dirty: false });
    });

    it("surfaces the conflict when read access is lost before the follow-up read", async () => {
      const { relay, engine, room, vault, before } = await pushSetup("raw", { version: 3, bytes: PNG });
      relay.onRequest = (call) => {
        if (call.startsWith("GET")) relay.canRead = false;
      };
      await expect(engine.pushLocalChange(room, "photo.png", "B")).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
      expect(room.files).toEqual(before);
    });

    it("surfaces a failed follow-up read without touching the file", async () => {
      const { relay, engine, room, vault, before } = await pushSetup("raw", { version: 3, bytes: PNG });
      relay.onRequest = (call) => {
        if (call.startsWith("GET")) throw new Error("connection dropped");
      };
      await expect(engine.pushLocalChange(room, "photo.png", "B")).rejects.toThrow("connection dropped");
      expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
      expect(room.files).toEqual(before);
    });

    describe("when the follow-up read fails its check", () => {
      const MESSAGE = "The download did not match the server's file. It will be tried again.";
      const failures: Array<[string, (relay: FakeBinaryRelay) => void]> = [
        ["is not the requested revision", (relay) => {
          relay.rawBinary.readFileRawRevision = async () => ({ kind: "invalid" });
        }],
        ["has other content for the same version", (relay) => {
          relay.onRequest = (call) => {
            if (call.startsWith("GET")) relay.put("photo.png", 3, NEWER);
          };
        }]
      ];

      it.each(failures)("fails the push without touching the file when the answer %s", async (_name, fail) => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const { relay, engine, room, vault, before } = await pushSetup("raw", { version: 3, bytes: PNG });
        fail(relay);
        const error = await engine.pushLocalChange(room, "photo.png", "B").catch((thrown: unknown) => thrown);
        expect(error).toMatchObject({ message: MESSAGE, cause: { code: "VERSION_CONFLICT" } });
        expect(isTerminalSyncError(error)).toBe(false);
        expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
        expect(room.files).toEqual(before);
        expect(room.files["photo.png"]?.dirty).toBe(true);
        warn.mockRestore();
      });

      it("is reported once per attempt, and the next normal trigger keeps both", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const { relay, engine, room, vault, before } = await pushSetup("raw", { version: 3, bytes: PNG });
        const read = relay.rawBinary.readFileRawRevision;
        const attempts = vi.fn(async () => ({ kind: "invalid" as const }));
        relay.rawBinary.readFileRawRevision = attempts;
        const onError = vi.fn();
        const onPersist = vi.fn();
        const schedule = vi.fn(() => 0);
        const coordinator = new RoomPushCoordinator({
          room, syncEngine: engine, deviceName: "B", onPersist, onError, debounceMs: 1, isStillMounted: () => true, schedule, cancel: () => undefined
        });
        coordinator.retryPending();
        await vi.waitFor(() => expect(onError).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 10));
        // Nothing retries on its own, and the file is not parked as a permanent failure.
        expect(onError).toHaveBeenCalledOnce();
        expect(onError).toHaveBeenCalledWith("photo.png", expect.objectContaining({ message: MESSAGE }));
        expect(attempts).toHaveBeenCalledOnce();
        expect(schedule).not.toHaveBeenCalled();
        expect(room.files).toEqual(before);

        relay.rawBinary.readFileRawRevision = read;
        coordinator.retryPending();
        await vi.waitFor(() => expect(room.files["photo.png"]?.dirty).toBe(false));
        expect(disk(vault)).toEqual({ "Room/photo.png": base64(PNG), [COPY]: base64(OLD) });
        expect(onError).toHaveBeenCalledOnce();
        warn.mockRestore();
      });
    });

    type Push = Awaited<ReturnType<typeof pushSetup>>;
    it.each<[string, (push: Push) => void]>([
      ["was deleted on the relay", ({ relay }) => { relay.files.get("photo.png")!.deleted = true; }],
      ["was renamed on the relay", ({ relay }) => { relay.files.delete("photo.png"); }],
      ["was edited locally", ({ vault }) => { vault.files.set("Room/photo.png", base64(NEWER)); }],
      ["was deleted locally", ({ vault }) => { vault.files.delete("Room/photo.png"); }],
      ["got new tracking", ({ room }) => { room.files["photo.png"] = { ...room.files["photo.png"]!, serverVersion: 2 }; }],
      ["is in a room that was unmounted", ({ room }) => { room.unmounted = true; }],
      ["is in a room that moved to another folder", ({ room }) => { room.mountPath = "Elsewhere"; }],
      ["became a type the room refuses", ({ room }) => { room.blockExecutables = true; room.blockedFileExtensions = [".png"]; }],
      ["was paused by a name collision", ({ room }) => { room.pathCollisionKeys = ["photo.png"]; }],
      ["lost write access", ({ room }) => { room.canPushLocalEdits = false; }],
      ["is on a connection that was replaced", ({ relay }) => { relay.capability.invalidate(); }]
    ])("does not resolve a conflict for a file that %s during the follow-up read", async (_name, change) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const push = await pushSetup("raw", { version: 3, bytes: PNG });
      const { relay, engine, room, vault } = push;
      let expectedDisk!: Record<string, string>;
      let expectedTracking!: MountedRoomState["files"];
      relay.onRequest = (call) => {
        if (!call.startsWith("GET")) return;
        change(push);
        expectedDisk = disk(vault);
        expectedTracking = structuredClone(room.files);
      };
      await expect(engine.pushLocalChange(room, "photo.png", "B")).resolves.toBeUndefined();
      expect(relay.calls).toEqual(["PUT raw photo.png@1", "GET raw photo.png@3"]);
      expect(disk(vault)).toEqual(expectedDisk);
      expect(room.files).toEqual(expectedTracking);
      expect(room.files["photo.png"]?.dirty).toBe(true);
      warn.mockRestore();
    });

    describe("against a relay swapped to 0.3.0 after raw was discovered", () => {
      it("stores a raw PUT with the tracking a base64 push would record", async () => {
        const { relay, engine, room } = await pushSetup("raw");
        relay.phaseC = false;
        await engine.pushLocalChange(room, "photo.png", "B");
        expect(relay.calls).toEqual(["PUT raw photo.png@1"]);
        expect([...relay.files.get("photo.png")!.bytes]).toEqual([...OLD]);
        const sha256 = await legacySha256(OLD);
        expect(room.files).toEqual({ "photo.png": { serverVersion: 2, serverSha256: sha256, localSha256: sha256, dirty: false } });
      });

      it("discards the unverified server copy and keeps both over base64 on the next attempt", async () => {
        const { relay, engine, room, vault, before } = await pushSetup("raw", { version: 3, bytes: PNG });
        relay.phaseC = false;
        await engine.pushLocalChange(room, "photo.png", "B");
        expect(disk(vault)).toEqual({ "Room/photo.png": base64(OLD) });
        expect(room.files).toEqual(before);
        expect(relay.capability.httpEnabled(relay.capability.generation())).toBe(false);

        await engine.pushLocalChange(room, "photo.png", "B");
        expect(relay.calls).toEqual(["PUT raw photo.png@1", "GET raw photo.png@3", "LIST", "PUT base64 photo.png@1"]);
        expect(disk(vault)).toEqual({ "Room/photo.png": base64(PNG), [COPY]: base64(OLD) });
        expect(room.files["photo.png"]).toEqual({ serverVersion: 3, serverSha256: PNG_LOCAL_SHA256, localSha256: PNG_LOCAL_SHA256, dirty: false });
      });
    });

    describe("pullRemoteFile", () => {
      const room = { roomId: "r" };
      function relayWith(bytes: Uint8Array) {
        const relay = new FakeBinaryRelay();
        relay.put("photo.png", 3, bytes);
        return relay;
      }

      it("reads the listed revision as bytes when raw is on, and base64 otherwise", async () => {
        const relay = relayWith(PNG);
        const entry = relay.entry("photo.png");
        expect(await pullRemoteFile(relay, room, entry, relay.capability.generation())).toMatchObject({ version: 3, content: base64(PNG) });
        expect(await pullRemoteFile(relay, room, entry, relay.enableRaw())).toEqual({ ...entry, bytes: PNG });
        expect(relay.calls).toEqual(["GET base64 photo.png", "GET raw photo.png@3"]);
      });

      it("uses base64 for text, for an older generation, and for an API without raw support", async () => {
        const relay = relayWith(PNG);
        relay.put("Board.txt", 1, NEWER);
        const old = relay.enableRaw();
        await pullRemoteFile(relay, room, relay.entry("Board.txt"), old);
        relay.capability.invalidate();
        relay.enableRaw();
        await pullRemoteFile(relay, room, relay.entry("photo.png"), old);
        await pullRemoteFile({ readFile: relay.readFile.bind(relay) }, room, relay.entry("photo.png"), old);
        expect(relay.calls).toEqual(["GET base64 Board.txt", "GET base64 photo.png", "GET base64 photo.png"]);
      });

      it("asks for a later retry when the revision moved, without falling back to base64", async () => {
        const relay = relayWith(PNG);
        const entry = relay.entry("photo.png");
        const generation = relay.enableRaw();
        relay.put("photo.png", 4, NEWER);
        expect(await pullRemoteFile(relay, room, entry, generation)).toBe("retry_later");
        expect(relay.calls).toEqual(["GET raw photo.png@3"]);
        expect(relay.capability.httpEnabled(generation)).toBe(true);
      });

      it.each(["an invalid response", "a hash other than the listed one"])("reports a failed check and logs %s", async (kind) => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const relay = relayWith(PNG);
        const generation = relay.enableRaw();
        const entry = relay.entry("photo.png");
        if (kind === "an invalid response") relay.rawBinary.readFileRawRevision = async () => ({ kind: "invalid" });
        else entry.sha256 = "b".repeat(64);
        expect(await pullRemoteFile(relay, room, entry, generation)).toBe("check_failed");
        expect(warn).toHaveBeenCalledOnce();
        expect(relay.capability.httpEnabled(generation)).toBe(true);
        warn.mockRestore();
      });

      it("discards an unverifiable body, re-lists once and pulls over base64 from a 0.3.0 relay", async () => {
        const relay = relayWith(PNG);
        const generation = relay.enableRaw();
        relay.phaseC = false;
        expect(await pullRemoteFile(relay, room, relay.entry("photo.png"), generation)).toMatchObject({ content: base64(PNG) });
        expect(relay.calls).toEqual(["GET raw photo.png@3", "LIST", "GET base64 photo.png"]);
        expect(relay.capability.generation()).toBeGreaterThan(generation);
        expect(relay.capability.httpEnabled(relay.capability.generation())).toBe(false);
      });

      it("does not let a late 0.3.0 answer reset what a newer connection negotiated", async () => {
        const relay = relayWith(PNG);
        const generation = relay.enableRaw();
        relay.phaseC = false;
        relay.onRequest = (call) => {
          if (!call.startsWith("GET raw")) return;
          relay.capability.invalidate();
          relay.enableRaw();
        };
        await pullRemoteFile(relay, room, relay.entry("photo.png"), generation);
        expect(relay.calls).toEqual(["GET raw photo.png@3", "GET base64 photo.png"]);
        expect(relay.capability.httpEnabled(relay.capability.generation())).toBe(true);
      });

      it("lets a permission error through instead of trying base64", async () => {
        const relay = relayWith(PNG);
        const generation = relay.enableRaw();
        relay.canRead = false;
        await expect(pullRemoteFile(relay, room, relay.entry("photo.png"), generation)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
        expect(relay.calls).toEqual(["GET raw photo.png@3"]);
      });
    });
  });
});

describe("an upload that meets somebody else's version", () => {
  const local = Uint8Array.from([1, 2, 3]);
  const theirs = Uint8Array.from([7, 8]);

  async function setup(relayKind: "raw" | "base64") {
    const relay = new FakeBinaryRelay();
    if (relayKind === "raw") relay.enableRaw();
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, relay, () => new Date("2026-07-06T12:00:00Z"));
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {} };
    return { relay, vault, engine, room, disk: () => Object.fromEntries(vault.files) };
  }
  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

  it.each(["raw", "base64"] as const)("keeps both files when a teammate has created one of the same name (%s)", async (kind) => {
    const { relay, vault, engine, room, disk } = await setup(kind);
    await vault.writeBinary("Room/new.png", Uint8Array.from(local).buffer);
    relay.put("new.png", 1, theirs);
    await engine.pushLocalChange(room, "new.png", "B");
    expect(disk()["Room/new.png"]).toBe(base64(theirs));
    expect(Object.keys(disk()).filter((path) => path.includes("(conflict "))).toHaveLength(1);
    expect(Object.values(disk())).toContain(base64(local));
    expect(room.files["new.png"]).toMatchObject({ serverVersion: 1, dirty: false });
  });

  it.each(["raw", "base64"] as const)("makes no copy when the file on the server is this one (%s)", async (kind) => {
    const { relay, vault, engine, room, disk } = await setup(kind);
    await vault.writeBinary("Room/new.png", Uint8Array.from(local).buffer);
    relay.put("new.png", 1, local);
    await engine.pushLocalChange(room, "new.png", "B");
    expect(disk()).toEqual({ "Room/new.png": base64(local) });
    expect(room.files["new.png"]).toMatchObject({ serverVersion: 1, dirty: false });
  });

  it("leaves the file alone when the taken name may not be read", async () => {
    const { relay, vault, engine, room, disk } = await setup("base64");
    await vault.writeBinary("Room/new.png", Uint8Array.from(local).buffer);
    relay.put("new.png", 1, theirs);
    relay.canRead = false;
    await expect(engine.pushLocalChange(room, "new.png", "B")).rejects.toMatchObject({ code: "FILE_EXISTS" });
    expect(disk()).toEqual({ "Room/new.png": base64(local) });
  });

  it("makes no copy of an upload whose answer was lost", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api);
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {
      "plan.txt": { serverVersion: 1, serverSha256: "server-1", localSha256: "server-1", dirty: true }
    } };
    vault.files.set("Room/plan.txt", "edited");
    api.nextWrite = { ok: false, code: "VERSION_CONFLICT", serverVersion: 2, serverSha256: "server-2", serverContent: "edited" };
    await engine.pushLocalChange(room, "plan.txt", "B");
    expect(Object.fromEntries(vault.files)).toEqual({ "Room/plan.txt": "edited" });
    expect(room.files["plan.txt"]).toMatchObject({ serverVersion: 2, dirty: false });
  });

  it("ends with the owner's text when a member's version came while it was being sent", async () => {
    const { relay, vault, engine, room, disk } = await setup("base64");
    await vault.writeBinary("Room/a.png", Uint8Array.from(local).buffer);
    room.files["a.png"] = { serverVersion: 1, serverSha256: "server-1", localSha256: "old", dirty: true };
    relay.writeFile = vi.fn(async (_room: string, relativePath: string) => {
      await engine.applyRemoteChange(room, { relativePath, version: 2, sha256: "server-2", content: base64(theirs), contentEncoding: "base64" }, "A");
      // The relay puts the owner's file on top of version 2.
      return { ok: true as const, relativePath, version: 3, sha256: canonicalBase64Sha256(local) };
    }) as never;
    await engine.pushLocalChange(room, "a.png", "A");
    expect(disk()["Room/a.png"]).toBe(base64(local));
    expect(room.files["a.png"]).toMatchObject({ serverVersion: 3, dirty: false });
  });
});

describe("a file left at a released CRDT name", () => {
  it.each(["known text", "a later edit"])("reconciles a tombstone after replay and preserves %s when needed", async (fileState) => {
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, new FakeApi());
    const path = "old.md";
    const known = "the tracked note";
    const text = fileState === "known text" ? known : "local edit";
    const hash = await VaultSyncEngine.sha256(known);
    const room: MountedRoomState = {
      roomId: "r", mountPath: "Room", canPushLocalEdits: true, crdtEnabled: true,
      files: { [path]: { serverSha256: hash, documentFileSha256: hash, localSha256: hash, serverVersion: 1, dirty: false } },
      pendingCrdtOperations: [{ kind: "create", operationId: "new", relativePath: "other.md", queuedAt: new Date().toISOString() }]
    };
    await vault.write(`Room/${path}`, text);
    engine.releaseCrdtFileTracking(room, path, "renamed.md");
    expect(room.files[path]).toBeUndefined();
    expect(await engine.settleReleasedCrdtFile(room, path, 2, "Laptop")).toBe(false);
    expect(await vault.read(`Room/${path}`)).toBe(text);
    room.pendingCrdtOperations = [];
    expect(await engine.settleReleasedCrdtFile(room, path, 2, "Laptop")).toBe(true);
    expect(await vault.exists(`Room/${path}`)).toBe(false);
    expect([...vault.files.values()]).toEqual(text === known ? [] : [text]);
  });
});

describe("names of conflict copies", () => {
  const now = () => new Date("2026-07-06T12:00:00Z");
  const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

  it.each([
    ["Latin letters", `${"a".repeat(251)}.png`],
    ["Vietnamese letters", `${"ế".repeat(83)}.png`],
    ["emoji", `${"😀".repeat(62)}.png`],
    ["a long extension", `a.${"x".repeat(250)}`],
    ["a long name and extension", `${"a".repeat(125)}.${"x".repeat(126)}`],
    ["a long name without an extension", "a".repeat(252)],
    ["a long name that starts with a dot", `.${"x".repeat(251)}`]
  ])("fit the 255 bytes a file name may have (%s)", async (_kind, name) => {
    const vault = new FakeVaultAdapter();
    const original = `Room/Ảnh/${name}`;
    vault.files.set(original, "1");
    const copies: string[] = [];
    for (let number = 0; number < 3; number += 1) {
      const copy = await createConflictCopyPath(vault, original, "a device with quite a long name", now());
      vault.files.set(copy, "1");
      copies.push(copy);
    }
    expect(new Set(copies).size).toBe(3);
    for (const copy of copies) {
      expect(Buffer.byteLength(nameOf(copy))).toBeLessThanOrEqual(255);
      expect(Buffer.from(copy).toString()).toBe(copy);
      expect(isConflictCopyPath(copy)).toBe(true);
      expect(originalOfConflictCopy(copy, [...vault.files.keys()])).toBe(original);
    }
  });

  it.each([
    ["longest device name", "😀".repeat(40)],
    ["short device name", "B"]
  ])("fit with the %s, for every length of name and extension", async (_kind, device) => {
    const vault = new FakeVaultAdapter();
    for (let extension = 0; extension <= 252; extension += 7) {
      const name = `${"n".repeat(252 - extension)}.${"x".repeat(extension + 2)}`;
      const copy = await createConflictCopyPath(vault, `Room/${name}`, device, now());
      expect(Buffer.byteLength(`${nameOf(copy)} 999`)).toBeLessThanOrEqual(255 + (copy.includes(") ") ? 4 : 0));
      expect(originalOfConflictCopy(copy, [`Room/${name}`, `Room/n${name}`, `Room/${name}y`])).toBe(`Room/${name}`);
    }
  });

  it.each([".md", ".png", `.${"x".repeat(200)}`])("lead back to the right one of two files whose names start the same (%s)", async (extension) => {
    const vault = new FakeVaultAdapter();
    const start = `Room/${"n".repeat(240 - Math.min(extension.length, 200))}`;
    const [a, b, c] = [`${start}-1${extension}`, `${start}-2${extension}`, `${start}/${"n".repeat(200)}${extension}`];
    for (const path of [a, b, c]) vault.files.set(path, "1");
    for (const path of [a, b]) {
      const copy = await createConflictCopyPath(vault, path, "Laptop with a name", now());
      expect(originalOfConflictCopy(copy, [a, b, c, copy, path])).toBe(path);
      // The other file must not be taken for it when the original is gone.
      const others = [a, b, c].filter((other) => other !== path);
      expect(others).not.toContain(originalOfConflictCopy(copy, others));
    }
  });

  it("keeps the other file when the original of a copy with a shortened name is gone", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, now);
    const [gone, other] = [`${"n".repeat(230)}-A.txt`, `${"n".repeat(230)}-B.txt`];
    const copy = await createConflictCopyPath(vault, `Room/${gone}`, "Laptop", now());
    await vault.write(copy, "from A");
    await vault.write(`Room/${other}`, "from B");
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: { [other]: { serverVersion: 1, serverSha256: "b", localSha256: "b", dirty: false } } };
    const original = originalOfConflictCopy(copy, [...vault.files.keys()])!;
    api.nextWrite = { ok: true, relativePath: nameOf(original), version: 1, sha256: "a" };
    await engine.resolveConflict(room, nameOf(original), nameOf(copy), "mine", "Laptop");
    expect(await vault.read(`Room/${other}`)).toBe("from B");
    expect(api.writes.map(({ relativePath, content }) => [relativePath, content])).toEqual([[nameOf(original), "from A"]]);
    expect(await vault.read(original)).toBe("from A");
  });

  it("keeps an unrelated file that occupies a shortened conflict name's fallback", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, now);
    const original = `Room/${"n".repeat(235)}.txt`;
    const copy = await createConflictCopyPath(vault, original, "Laptop", now());
    const fallback = canonicalPathForConflictCopy(copy)!;
    await vault.write(original, "shared");
    await vault.write(fallback, "unrelated");
    await vault.write(copy, "my edit");
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: {} };
    api.nextWrite = { ok: true, relativePath: nameOf(original), version: 1, sha256: "a" };
    const selected = originalOfConflictCopy(copy, [...vault.files.keys()])!;
    await engine.resolveConflict(room, nameOf(selected), nameOf(copy), "mine", "Laptop");
    expect(await vault.read(fallback)).toBe("unrelated");
    expect(await vault.read(original)).toBe("my edit");
  });

  it.each(["marked", "legacy"])("chooses a free recovered name when the original disappeared and its %s fallback is occupied", async (format) => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, now);
    const marked = await createConflictCopyPath(vault, `Room/${"n".repeat(235)}.txt`, "Laptop", now());
    const copy = format === "legacy" ? marked.replace(/…[0-9a-f]{8}/, "…") : marked;
    const fallback = canonicalPathForConflictCopy(copy)!;
    await vault.write(fallback, "unrelated");
    await vault.write(copy, "my edit");
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: {} };
    api.nextWrite = { ok: true, relativePath: nameOf(fallback), version: 1, sha256: "a" };
    await engine.resolveConflict(room, nameOf(fallback), nameOf(copy), "mine", "Laptop");
    expect(await vault.read(fallback)).toBe("unrelated");
    expect(await vault.exists(copy)).toBe(false);
    expect(api.writes).toHaveLength(1);
    expect(api.writes[0]!.relativePath).not.toBe(nameOf(fallback));
    expect(await vault.read(`Room/${api.writes[0]!.relativePath}`)).toBe("my edit");
  });

  it("replaces a tracked file whose own name ends in an ellipsis", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, now);
    const copy = await createConflictCopyPath(vault, "Room/Plan….txt", "Laptop", now());
    await vault.write("Room/Plan….txt", "theirs");
    await vault.write(copy, "mine");
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: { "Plan….txt": { serverVersion: 1, serverSha256: "t", localSha256: "t", dirty: false } } };
    await engine.resolveConflict(room, "Plan….txt", nameOf(copy), "mine", "Laptop");
    expect(Object.fromEntries(vault.files)).toEqual({ "Room/Plan….txt": "mine" });
    expect(api.writes.map(({ relativePath, content }) => [relativePath, content])).toEqual([["Plan….txt", "mine"]]);
  });

  it("sends a kept live note itself where the user may only view, so that the refusal is shown", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, now);
    const copy = await createConflictCopyPath(vault, `Room/${"n".repeat(235)}.md`, "Laptop", now());
    await vault.write(copy, "mine");
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: {}, crdtEnabled: true, canPushLocalEdits: true, writePaths: { owner: false, rules: [{ effect: "allow", pathPattern: "Open/**/*" }] } };
    vi.spyOn(api, "writeFile").mockRejectedValue(Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" }));
    await expect(engine.resolveConflict(room, nameOf(canonicalPathForConflictCopy(copy)!), nameOf(copy), "mine", "Laptop")).rejects.toThrow("denied");
  });

  it("does not take a tracked file for the original of a copy that was shortened without a mark", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api, now);
    const marked = await createConflictCopyPath(vault, `Room/${"n".repeat(235)}.txt`, "Laptop", now());
    const copy = marked.replace(/…[0-9a-f]{8}/, "…");
    const tracked = nameOf(canonicalPathForConflictCopy(copy)!);
    await vault.write(`Room/${tracked}`, "another file");
    await vault.write(copy, "mine");
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: { [tracked]: { serverVersion: 1, serverSha256: "t", localSha256: "t", dirty: false } } };
    await engine.resolveConflict(room, tracked, nameOf(copy), "mine", "Laptop");
    expect(await vault.read(`Room/${tracked}`)).toBe("another file");
    expect(await vault.read(`Room/${tracked.replace("….txt", "… 2.txt")}`)).toBe("mine");
  });

  it("are left whole when they fit", async () => {
    const copy = await createConflictCopyPath(new FakeVaultAdapter(), "Room/photo.png", "B", now());
    expect(copy.startsWith("Room/photo (conflict B ")).toBe(true);
    expect(originalOfConflictCopy(copy, [])).toBe("Room/photo.png");
  });
});

describe("unsent text of a room whose documents go away", () => {
  const setup = (flushUnsent: (path: string, onCopied?: () => void) => Promise<boolean>) => {
    const vault = new FakeVaultAdapter();
    const track = (fileId: string) => ({ serverVersion: 1, serverSha256: "s", localSha256: "s", dirty: false, fileIdentity: { fileId, epoch: 0 } });
    for (const name of ["A.md", "B.md"]) vault.files.set(`Room/${name}`, "text");
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, crdtEnabled: true,
      files: { "A.md": track("a"), "B.md": track("b") }, unsentCrdtTextPaths: ["A.md", "B.md"] };
    const engine = new VaultSyncEngine(vault, new FakeApi(), undefined, undefined, {
      matchesBaseline: async () => false, flushUnsent: (_room, path, onCopied) => flushUnsent(path, onCopied)
    });
    return { vault, room, engine };
  };

  it("is not queued for a note that was deleted while another one was written", async () => {
    const { room, engine } = setup(async (path) => {
      if (path === "B.md") room.files["A.md"] = { ...room.files["A.md"]!, localDeleted: true };
      return true;
    });
    await engine.queueUnsentText(room);
    expect(room.pendingCrdtTextPaths).toEqual(["B.md"]);
    expect(room.unsentCrdtTextPaths).toEqual([]);
  });

  it("is written again for every note after one of them failed", async () => {
    let held = true;
    const flushed: string[] = [];
    const { room, engine } = setup(async (path) => {
      if (held && path === "B.md") throw new Error("EBUSY");
      flushed.push(path);
      return true;
    });
    await expect(engine.queueUnsentText(room)).rejects.toThrow("EBUSY");
    expect(room.pendingCrdtTextPaths).toBeUndefined();
    held = false;
    await engine.queueUnsentText(room);
    expect(flushed).toEqual(["A.md", "A.md", "B.md"]);
    expect(room.pendingCrdtTextPaths).toEqual(["A.md", "B.md"]);
  });

  it("stays listed when neither the file nor a copy can be written, also without a file", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    const { vault, room, engine } = setup(async (path) => {
      if (path === "A.md") throw new Error("ENOSPC");
      return true;
    });
    vault.files.delete("Room/A.md");
    await engine.queueUnsentText(room, () => undefined);
    expect(room.unsentCrdtTextPaths).toEqual(["A.md"]);
    expect(room.pendingCrdtTextPaths).toEqual(["B.md"]);
  });
});

describe("a delete of a live note that waits to be sent", () => {
  it.each([
    ["the text it had when it was deleted", "last", false],
    ["the text the relay had before that", "shared", false],
    ["a text that a teammate wrote since", "theirs", true]
  ])("is dropped only for a teammate's text (%s)", (_which, sha256, dropped) => {
    const file = { serverVersion: 1, serverSha256: "empty", localSha256: "empty", dirty: false, documentFileSha256: "saved" };
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: { "Plan.md": file } };
    markTextShared(room, "plan.md", "shared");
    // Typed since, and perhaps sent.
    markTextShared(room, "Plan.md", "last", false, true);
    room.files["Plan.md"] = { ...room.files["Plan.md"]!, localDeleted: true };
    const engine = new VaultSyncEngine(new FakeVaultAdapter(), new FakeApi());
    expect(engine.withdrawOutdatedDelete(room, { relativePath: "Plan.md", version: 2, sha256, deleted: false })).toBe(dropped);
    expect("Plan.md" in room.files).toBe(!dropped);
  });
});
