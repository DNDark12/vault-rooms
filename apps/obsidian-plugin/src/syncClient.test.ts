import { describe, expect, it, vi } from "vitest";
import { isTerminalSyncError } from "./pushCoordinator.js";
import { canonicalPathForConflictCopy, createConflictCopyPath, isRoomBlockedFileType, isRoomListedFileType, mountPathForRoom, resolveCanPushLocalEdits, resolveRoomCrdtEnabled, resolveRoomMountPath, VaultSyncEngine, type MountedRoomState, type RelayFileApi, type VaultAdapter } from "./syncClient.js";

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

  async recoverFile(path: string, copyPath: string, replacement?: { content: string; contentEncoding: "utf8" | "base64" }): Promise<void> {
    if (this.files.has(path)) await this.rename(path, copyPath);
    if (replacement) {
      if (this.files.has(path)) throw new Error("Destination exists");
      this.files.set(path, replacement.content);
    }
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const content = this.files.get(oldPath);
    if (content === undefined) return;
    this.files.delete(oldPath);
    this.files.set(newPath, content);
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

  it("applyRemoteChange never forks a conflict copy for a room this device can't push to, even when `dirty` is (incorrectly) true from stale pre-fix state", async () => {
    // Third-hardware-testing-round item 1: a real user's device may already have a persisted
    // `dirty: true` entry from before this fix landed (the original bug marked read-only members'
    // local divergence dirty unconditionally). Once canPushLocalEdits is known to be false, that
    // stale flag must never cause a conflict-copy fork - the remote content just applies silently.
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
    expect(await vault.exists("Vault Rooms/demo/Projects Demo/Board (conflict B laptop 2026-07-06T120000).md")).toBe(false);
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

  it("avoids conflict copies for identical untracked scripts, clean tracked updates and read-only copies", async () => {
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
    expect([...vault.files.values()]).toEqual([content]);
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
    return { engine, room, remove };
  }
  const conflict = () => Object.assign(new Error("changed"), { code: "VERSION_CONFLICT" });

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
