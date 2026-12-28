import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { FakeBinaryRelay } from "../../test/fakeBinaryRelay.js";
import type { RoomSummary } from "../apiClient.js";
import { InvalidPinMaterialError, PinMismatchError } from "../pinnedTransport.js";
import { VaultSyncEngine, type MountedRoomState, type RelayFileApi, type VaultAdapter } from "../syncClient.js";
import { RoomSyncSocket } from "../syncWsClient.js";
import { RoomMountController, type RoomMountControllerDeps } from "./RoomMountController.js";

(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

const notices = vi.hoisted(() => [] as string[]);
vi.mock("obsidian", () => ({
  Notice: class Notice {
    constructor(message: string) {
      notices.push(message);
    }
  }
}));

/** Full VaultAdapter fake (unlike the Pick<> stub above) - the CRDT re-mount test below exercises
 *  the real VaultSyncEngine end-to-end, which needs every method on the interface. */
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

  // Binary files are kept as their base64 text, as in syncClient.test.ts.
  async readBinary(path: string): Promise<ArrayBuffer> {
    return Uint8Array.from(Buffer.from(await this.read(path), "base64")).buffer;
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

describe("RoomMountController", () => {
  it.each([true, false])("mounts a room again where the user has moved its folder, until its settings name another one (owner %s)", (isOwner) => {
    const state: MountedRoomState = { roomId: "r", serverId: "s", mountPath: "Rooms/Team", files: {} };
    const settings = { mountedRooms: { r: state }, roomMountPaths: {} as Record<string, string>, mountRoot: "Rooms" };
    const room = { id: "r", name: "Team", type: "folder", sourcePath: "Rooms/Team", mountName: "Team", ownerUserId: "owner" } as RoomSummary;
    const saveSettings = vi.fn();
    const controller = new RoomMountController({
      settings, visibleRooms: [room], saveSettings, renderOpenRoomsViews: vi.fn(),
      requireActiveServer: () => ({ id: "s", userId: isOwner ? "owner" : "member" })
    } as unknown as RoomMountControllerDeps);

    controller.followMovedFolder("r", "Archive/Team");
    controller.followMovedFolder("r", "Archive/2027/Team");
    expect(controller.roomMountPathFor(room)).toBe("Archive/2027/Team");
    expect(saveSettings).toHaveBeenCalled();
    expect(notices.at(-1)).toContain("Archive/2027/Team");

    if (isOwner) room.sourcePath = "Other";
    else settings.roomMountPaths.r = "Other";
    expect(controller.roomMountPathFor(room)).toBe("Other");

    room.sourcePath = "Rooms/Team";
    settings.roomMountPaths = {};
    controller.followMovedFolder("r", "Rooms/Team");
    expect(state).toEqual({ roomId: "r", serverId: "s", mountPath: "Rooms/Team", files: {} });
    expect(controller.roomMountPathFor(room)).toBe("Rooms/Team");
  });

  describe("a room inside the folder of another one", () => {
    const setup = (rooms: Record<string, { path: string; owned?: boolean; unmounted?: boolean }>) => {
      const mountedRooms: Record<string, MountedRoomState> = {};
      const visibleRooms: RoomSummary[] = [];
      for (const [id, { path, owned, unmounted }] of Object.entries(rooms)) {
        mountedRooms[id] = { roomId: id, serverId: "s", mountPath: path, files: {}, ...(unmounted && { unmounted }) };
        visibleRooms.push({ id, name: id, type: "folder", sourcePath: path, mountName: id, ownerUserId: owned ? "me" : "other", permissions: [] } as unknown as RoomSummary);
      }
      const stopped = vi.fn();
      const deps = {
        settings: { mountedRooms, mountRoot: "Rooms", roomMountPaths: Object.fromEntries(Object.entries(rooms).filter(([, { owned }]) => !owned).map(([id, { path }]) => [id, path])) },
        visibleRooms, saveSettings: vi.fn(async () => undefined), renderOpenRoomsViews: vi.fn(), requireActiveServer: () => ({ id: "s", userId: "me" }),
        stopWatchingRoom: stopped, unsubscribeRoom: vi.fn(), unbindCrdtRoom: vi.fn(), disposeCrdtRoom: vi.fn(async () => undefined)
      };
      const controller = new RoomMountController(deps as unknown as RoomMountControllerDeps);
      const syncing = () => Object.values(mountedRooms).filter((room) => !room.unmounted).map((room) => room.roomId);
      notices.length = 0;
      return { controller, mountedRooms, visibleRooms, stopped, syncing };
    };

    it.each([
      ["into the other room", "B/Team"],
      ["to the same folder in other letters", "b/team"],
      ["around it", ""]
    ])("stops syncing when the user moves it there (%s)", async (_kind, path) => {
      const { controller, mountedRooms, stopped, syncing } = setup({ A: { path: "Rooms/A" }, B: { path: "B" } });
      controller.followMovedFolder("A", path);
      // Before anything of it can be sent.
      expect(syncing()).toEqual([]);
      expect(stopped).toHaveBeenCalledWith("A");
      expect(stopped).toHaveBeenCalledWith("B");
      expect(notices[0]).toMatch(/room "A".*room "B".*paused/);
      expect(notices.join()).not.toContain("Nothing changed");
      await Promise.resolve();
      controller.followMovedFolder("A", "Rooms/A");
      expect(mountedRooms.A).toMatchObject({ mountPath: "Rooms/A", unmounted: true });
    });

    it("goes on next to a room whose folder only starts with the same letters, or that does not sync", () => {
      const { controller, syncing } = setup({ A: { path: "Rooms/A" }, B: { path: "Work" }, C: { path: "Old", unmounted: true } });
      controller.followMovedFolder("A", "Work 2");
      controller.followMovedFolder("A", "Old/A");
      expect(syncing()).toEqual(["A", "B"]);
    });

    it.each([[["A", "B"]], [["B", "A"]]])("goes on when both were moved together (%s)", (order) => {
      const { controller, syncing } = setup({ A: { path: "Work" }, B: { path: "Work/Public" } });
      const paths: Record<string, string> = { A: "Work 2", B: "Work 2/Public" };
      for (const id of order) controller.followMovedFolder(id, paths[id]!);
      expect(syncing()).toEqual(["A", "B"]);
    });

    it("stops both rooms of a folder that is moved into a third", () => {
      const { controller, syncing } = setup({ A: { path: "Rooms/A" }, B: { path: "Rooms/B" }, C: { path: "C" } });
      controller.followMovedFolder("A", "C/Rooms/A");
      controller.followMovedFolder("B", "C/Rooms/B");
      expect(syncing()).toEqual([]);
    });

    it.each([
      ["a teammate's room in the user's own", { path: "Work/A", unmounted: true }, { path: "Work", owned: true }, false],
      ["the user's own room around a teammate's", { path: "Work", owned: true, unmounted: true }, { path: "Work/B" }, false],
      ["two teammates' rooms", { path: "Rooms/B/A", unmounted: true }, { path: "Rooms/B" }, false],
      ["two folders the user shares", { path: "Work/A", owned: true, unmounted: true }, { path: "Work", owned: true }, true],
      ["rooms that were mounted like this before", { path: "Work/A" }, { path: "Work" }, true]
    ])("is mounted only where the user has chosen it (%s)", async (_kind, a, b, isMounted) => {
      const { controller, visibleRooms, mountedRooms } = setup({ A: a, B: b });
      const syncMountingRoom = vi.spyOn(controller as unknown as { syncMountingRoom: () => Promise<void> }, "syncMountingRoom").mockResolvedValue();
      const before = structuredClone(mountedRooms);
      await controller.mountRoom(visibleRooms[0]!);
      expect(syncMountingRoom).toHaveBeenCalledTimes(isMounted ? 1 : 0);
      if (!isMounted) expect([mountedRooms, notices.join()]).toEqual([before, expect.stringContaining('"A" was not mounted')]);
    });

    it("is not mounted again where it was moved to, even when the user owns both", async () => {
      const { controller, visibleRooms, syncing } = setup({ A: { path: "A", owned: true }, B: { path: "B", owned: true } });
      controller.followMovedFolder("A", "B/A");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await controller.mountRoom(visibleRooms[0]!);
      expect(syncing()).toEqual([]);
    });
  });

  it("refuses to remount the outer room while a moved room is still inside it", async () => {
    const room = { id: "outer", name: "Outer", ownerUserId: "me", sourcePath: "Work" } as RoomSummary;
    const mountedRooms = {
      outer: { roomId: "outer", mountPath: "Work", files: {}, unmounted: true, pausedForNestedMount: true },
      inner: { roomId: "inner", mountPath: "Work/Private", files: {}, unmounted: true, pausedForNestedMount: true }
    };
    const controller = new RoomMountController({
      settings: { mountedRooms, roomMountPaths: {} },
      visibleRooms: [room],
      requireActiveServer: () => ({ id: "s", userId: "me" })
    } as unknown as RoomMountControllerDeps);
    const syncMountingRoom = vi.spyOn(controller as unknown as { syncMountingRoom: () => Promise<void> }, "syncMountingRoom").mockResolvedValue();
    await controller.mountRoom(room);
    expect(syncMountingRoom).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves an edit made during the mount download (live editing %s)", async (crdtEnabled) => {
    const vault = new FakeVaultAdapter();
    const relativePath = crdtEnabled ? "draft.md" : "draft.txt";
    const path = `Room/${relativePath}`;
    vault.files.set(path, "last synchronized");
    const oldHash = await VaultSyncEngine.sha256("last synchronized");
    const remoteHash = await VaultSyncEngine.sha256("shared edit");
    const state: MountedRoomState = {
      roomId: "r", serverId: "s", mountPath: "Room", unmounted: true,
      files: { [relativePath]: { serverVersion: 1, serverSha256: oldHash, localSha256: oldHash, dirty: false } }
    };
    const room: RoomSummary = {
      id: "r", name: "Room", type: "folder", sourcePath: "Room", mountName: "Room",
      ownerUserId: "owner", conflictPolicy: "keep_both", permissions: ["sync:push"],
      capabilities: [], crdtEnabled, storedBytes: 0
    };
    const api = {
      listFiles: async () => ({ files: [{ relativePath, version: 2, sha256: remoteHash, deleted: false }] }),
      readFile: vi.fn(async () => {
        await vault.write(path, "saved while the download was in flight");
        return { relativePath, version: 2, sha256: remoteHash, content: "shared edit" };
      })
    };
    const controller = new RoomMountController({
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: { mountedRooms: { r: state }, roomMountPaths: {}, mountRoot: "" } as unknown as RoomMountControllerDeps["settings"],
      visibleRooms: [room], vaultAdapter: vault, getSyncEngine: () => new VaultSyncEngine(vault, api as unknown as RelayFileApi),
      ensureCrdtSession: vi.fn(), apiFor: () => api as never,
      requireActiveServer: () => ({ id: "s", userId: "owner", deviceName: "device" }) as never,
      saveSettings: vi.fn(), renderOpenRoomsViews: vi.fn(), stopWatchingRoom: vi.fn(), watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(), unsubscribeRoom: vi.fn(), unbindCrdtRoom: vi.fn()
    });
    await controller.mountRoom(room);
    expect(vault.files.get(path)).toBe("shared edit");
    expect([...vault.files]).toContainEqual([expect.stringContaining("(conflict "), "saved while the download was in flight"]);
  });

  it("shows the blocked file count once per room in a session", async () => {
    notices.length = 0;
    const vault = new FakeVaultAdapter();
    vault.files.set("Room/setup.sh", "local");
    const room: RoomSummary = { id: "r", name: "Room", type: "folder", sourcePath: "Room", mountName: "Room",
      ownerUserId: "owner", conflictPolicy: "keep_both", permissions: ["sync:push"], capabilities: [],
      crdtEnabled: false, blockExecutables: true, storedBytes: 0 };
    const controller = new RoomMountController({
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: { mountedRooms: {}, roomMountPaths: {}, mountRoot: "" } as RoomMountControllerDeps["settings"],
      visibleRooms: [room], vaultAdapter: vault, getSyncEngine: () => new VaultSyncEngine(vault, {} as RelayFileApi),
      ensureCrdtSession: vi.fn(), apiFor: () => ({ listFiles: async () => ({ files: [] }) }) as never,
      requireActiveServer: () => ({ id: "s", userId: "owner", deviceName: "device" }) as never,
      saveSettings: vi.fn(), renderOpenRoomsViews: vi.fn(), stopWatchingRoom: vi.fn(), watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(), unsubscribeRoom: vi.fn(), unbindCrdtRoom: vi.fn()
    });
    await controller.mountRoom(room);
    await controller.mountRoom(room);
    await controller.mountRoom({ ...room, id: "other" });
    expect(notices.filter((message) => message.includes("stays on this computer only"))).toHaveLength(2);
  });

  it("keeps root-mounted relative paths intact and skips the Obsidian config folder", async () => {
    const pushes: string[] = [];
    const settings: { mountedRooms: Record<string, MountedRoomState>; roomMountPaths: Record<string, string>; mountRoot: string } = {
      mountedRooms: {},
      roomMountPaths: {},
      mountRoot: "Vault Rooms"
    };
    const room: RoomSummary = {
      id: "room_1",
      name: "Root room",
      type: "folder",
      sourcePath: "",
      mountName: "Root room",
      ownerUserId: "user_1",
      conflictPolicy: "keep_both",
      permissions: ["sync:push"],
      capabilities: [],
      crdtEnabled: false,
      storedBytes: 0
    };
    const vaultAdapter: Pick<VaultAdapter, "list"> = {
      async list(prefix: string): Promise<string[]> {
        expect(prefix).toBe("");
        return [
          "Notes/A.md",
          "Notes/diagram.docx",
          ".obsidian/plugins/vault-rooms/data.json",
          ".env",
          "Notes/.secrets/key.bin",
          "node_modules/root-package/index.js",
          "Notes/node_modules/nested-package/index.js",
          "Notes/draft.tmp",
          "Notes/A (conflict B laptop 2026-08-03T120000).md"
        ];
      }
    };
    const syncEngine: Pick<VaultSyncEngine, "reconcileLocalEdits" | "pushLocalChange"> = {
      async reconcileLocalEdits(): Promise<boolean> { return false; },
      async pushLocalChange(_room: MountedRoomState, relativePath: string): Promise<void> {
        pushes.push(relativePath);
      }
    };
    const deps: RoomMountControllerDeps = {
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: settings as RoomMountControllerDeps["settings"],
      visibleRooms: [room],
      vaultAdapter: vaultAdapter as VaultAdapter,
      getSyncEngine: () => syncEngine as VaultSyncEngine,
      ensureCrdtSession: vi.fn(async () => undefined),
      apiFor: () =>
        ({
          async listFiles() {
            return { files: [] };
          },
          async readFile() {
            throw new Error("readFile should not be called");
          }
        }) as unknown as ReturnType<RoomMountControllerDeps["apiFor"]>,
      requireActiveServer: () => ({ id: "server_1", userId: "user_1", deviceName: "Owner" }) as ReturnType<RoomMountControllerDeps["requireActiveServer"]>,
      saveSettings: vi.fn(async () => undefined),
      renderOpenRoomsViews: vi.fn(),
      stopWatchingRoom: vi.fn(),
      watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(),
      unsubscribeRoom: vi.fn(),
      unbindCrdtRoom: vi.fn()
    };

    await new RoomMountController(deps).mountRoom(room);

    expect(pushes).toEqual(["Notes/A.md", "Notes/diagram.docx"]);
  });

  it("routes pre-existing Markdown through CRDT while attachments use whole-file sync", async () => {
    const crdtPaths: string[] = [];
    const pushedPaths: string[] = [];
    const settings: { mountedRooms: Record<string, MountedRoomState>; roomMountPaths: Record<string, string>; mountRoot: string } = {
      mountedRooms: {},
      roomMountPaths: {},
      mountRoot: "Vault Rooms"
    };
    const room: RoomSummary = {
      id: "room_1",
      name: "Live room",
      type: "folder",
      sourcePath: "Notes",
      mountName: "Live room",
      ownerUserId: "user_1",
      conflictPolicy: "keep_both",
      permissions: ["sync:push"],
      capabilities: [],
      crdtEnabled: true,
      storedBytes: 0
    };
    const deps: RoomMountControllerDeps = {
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: settings as RoomMountControllerDeps["settings"],
      visibleRooms: [room],
      vaultAdapter: {
        async list() {
          return ["Notes/Board.md", "Notes/diagram.docx"];
        }
      } as unknown as VaultAdapter,
      getSyncEngine: () =>
        ({
          async reconcileLocalEdits() {},
          async pushLocalChange(_state: MountedRoomState, relativePath: string) {
            pushedPaths.push(relativePath);
          }
        }) as unknown as VaultSyncEngine,
      ensureCrdtSession: async (_roomId, relativePath) => {
        crdtPaths.push(relativePath);
      },
      apiFor: () =>
        ({
          async listFiles() {
            return { files: [] };
          }
        }) as unknown as ReturnType<RoomMountControllerDeps["apiFor"]>,
      requireActiveServer: () => ({ id: "server_1", userId: "user_1", deviceName: "Owner" }) as ReturnType<RoomMountControllerDeps["requireActiveServer"]>,
      saveSettings: vi.fn(async () => undefined),
      renderOpenRoomsViews: vi.fn(),
      stopWatchingRoom: vi.fn(),
      watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(),
      unsubscribeRoom: vi.fn(),
      unbindCrdtRoom: vi.fn()
    };

    await new RoomMountController(deps).mountRoom(room);

    expect(crdtPaths).toEqual(["Board.md"]);
    expect(pushedPaths).toEqual(["diagram.docx"]);
    expect(settings.mountedRooms["room_1"]?.crdtEnabled).toBe(true);
  });

  it("shows a mount summary when one or more pre-existing files fail to sync", async () => {
    notices.length = 0;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const settings: { mountedRooms: Record<string, MountedRoomState>; roomMountPaths: Record<string, string>; mountRoot: string } = {
      mountedRooms: {},
      roomMountPaths: {},
      mountRoot: "Vault Rooms"
    };
    const room: RoomSummary = {
      id: "room_1",
      name: "Attachments",
      type: "folder",
      sourcePath: "Notes",
      mountName: "Attachments",
      ownerUserId: "user_1",
      conflictPolicy: "keep_both",
      permissions: ["sync:push"],
      capabilities: [],
      crdtEnabled: false,
      storedBytes: 0
    };
    const deps: RoomMountControllerDeps = {
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: settings as RoomMountControllerDeps["settings"],
      visibleRooms: [room],
      vaultAdapter: {
        async list() {
          return ["Notes/ok.csv", "Notes/fail.docx"];
        }
      } as unknown as VaultAdapter,
      getSyncEngine: () =>
        ({
          async reconcileLocalEdits() {},
          async pushLocalChange(_state: MountedRoomState, relativePath: string) {
            if (relativePath === "fail.docx") {
              throw new Error("simulated upload failure");
            }
          }
        }) as unknown as VaultSyncEngine,
      ensureCrdtSession: vi.fn(async () => undefined),
      apiFor: () =>
        ({
          async listFiles() {
            return { files: [] };
          }
        }) as unknown as ReturnType<RoomMountControllerDeps["apiFor"]>,
      requireActiveServer: () => ({ id: "server_1", userId: "user_1", deviceName: "Owner" }) as ReturnType<RoomMountControllerDeps["requireActiveServer"]>,
      saveSettings: vi.fn(async () => undefined),
      renderOpenRoomsViews: vi.fn(),
      stopWatchingRoom: vi.fn(),
      watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(),
      unsubscribeRoom: vi.fn(),
      unbindCrdtRoom: vi.fn()
    };

    await new RoomMountController(deps).mountRoom(room);

    expect(notices.at(-1)).toBe("Mounted Attachments, but 1 file couldn't sync. Check the console for details.");
    consoleError.mockRestore();
  });

  it("stops pushing pre-existing files once the connection itself is unusable, and counts the untried ones", async () => {
    // Real-device regression: an identity change made every push fail the TLS handshake, so mounting
    // a room logged one `certificate signature failure` (and raised one pin-mismatch prompt) per
    // file. Nothing recoverable remains once the connection is terminal - report the whole remainder.
    notices.length = 0;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const settings: { mountedRooms: Record<string, MountedRoomState>; roomMountPaths: Record<string, string>; mountRoot: string } = {
      mountedRooms: {},
      roomMountPaths: {},
      mountRoot: "Vault Rooms"
    };
    const room: RoomSummary = {
      id: "room_1",
      name: "Diagrams",
      type: "folder",
      sourcePath: "Notes",
      mountName: "Diagrams",
      ownerUserId: "user_1",
      conflictPolicy: "keep_both",
      permissions: ["sync:push"],
      capabilities: [],
      crdtEnabled: false,
      storedBytes: 0
    };
    // Mutated in place the way ServerConnectionManager.handlePinnedConnectionFailure does.
    const server = { id: "server_1", userId: "user_1", deviceName: "Owner", securityState: "ok" };
    const attempted: string[] = [];
    const deps: RoomMountControllerDeps = {
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: settings as RoomMountControllerDeps["settings"],
      visibleRooms: [room],
      vaultAdapter: {
        async list() {
          return ["Notes/a.canvas", "Notes/b.canvas", "Notes/c.canvas"];
        }
      } as unknown as VaultAdapter,
      getSyncEngine: () =>
        ({
          async reconcileLocalEdits() {},
          async pushLocalChange(_state: MountedRoomState, relativePath: string) {
            attempted.push(relativePath);
            server.securityState = "pin_mismatch";
            throw new Error("certificate signature failure");
          }
        }) as unknown as VaultSyncEngine,
      ensureCrdtSession: vi.fn(async () => undefined),
      apiFor: () =>
        ({
          async listFiles() {
            return { files: [] };
          }
        }) as unknown as ReturnType<RoomMountControllerDeps["apiFor"]>,
      requireActiveServer: () => server as ReturnType<RoomMountControllerDeps["requireActiveServer"]>,
      saveSettings: vi.fn(async () => undefined),
      renderOpenRoomsViews: vi.fn(),
      stopWatchingRoom: vi.fn(),
      watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(),
      unsubscribeRoom: vi.fn(),
      unbindCrdtRoom: vi.fn()
    };

    await new RoomMountController(deps).mountRoom(room);

    expect(attempted).toEqual(["a.canvas"]);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(notices.at(-1)).toBe("Mounted Diagrams, but 3 files couldn't sync. Check the console for details.");
    consoleError.mockRestore();
  });

  it("[third-hardware-testing-round item 1] does not attempt pushLocalChange for an untracked pre-existing local file when the room can't push (no sync:push permission)", async () => {
    const pushes: string[] = [];
    const settings: { mountedRooms: Record<string, MountedRoomState>; roomMountPaths: Record<string, string>; mountRoot: string } = {
      mountedRooms: {},
      roomMountPaths: {},
      mountRoot: "Vault Rooms"
    };
    const room: RoomSummary = {
      id: "room_1",
      name: "Reader room",
      type: "folder",
      sourcePath: "",
      mountName: "Reader room",
      ownerUserId: "user_owner",
      conflictPolicy: "keep_both",
      permissions: ["room:read", "file:read", "sync:subscribe"],
      capabilities: [],
      crdtEnabled: false,
      storedBytes: 0
    };
    let listCalled = false;
    const vaultAdapter: Pick<VaultAdapter, "list"> = {
      async list(prefix: string): Promise<string[]> {
        listCalled = true;
        expect(prefix).toBe("");
        return ["Notes/A.md"];
      }
    };
    const syncEngine: Pick<VaultSyncEngine, "reconcileLocalEdits" | "pushLocalChange"> = {
      async reconcileLocalEdits(): Promise<boolean> { return false; },
      async pushLocalChange(_room: MountedRoomState, relativePath: string): Promise<void> {
        pushes.push(relativePath);
      }
    };
    const deps: RoomMountControllerDeps = {
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: settings as RoomMountControllerDeps["settings"],
      visibleRooms: [room],
      vaultAdapter: vaultAdapter as VaultAdapter,
      getSyncEngine: () => syncEngine as VaultSyncEngine,
      ensureCrdtSession: vi.fn(async () => undefined),
      apiFor: () =>
        ({
          async listFiles() {
            return { files: [] };
          },
          async readFile() {
            throw new Error("readFile should not be called");
          }
        }) as unknown as ReturnType<RoomMountControllerDeps["apiFor"]>,
      requireActiveServer: () => ({ id: "server_1", userId: "user_2", deviceName: "Reader laptop" }) as ReturnType<RoomMountControllerDeps["requireActiveServer"]>,
      saveSettings: vi.fn(async () => undefined),
      renderOpenRoomsViews: vi.fn(),
      stopWatchingRoom: vi.fn(),
      watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(),
      unsubscribeRoom: vi.fn(),
      unbindCrdtRoom: vi.fn()
    };

    await new RoomMountController(deps).mountRoom(room);

    expect(listCalled).toBe(false);
    expect(pushes).toEqual([]);
    expect(settings.mountedRooms["room_1"]?.canPushLocalEdits).toBe(false);
  });

  it("[second-hardware-testing-round item 2] re-mounting an already-mounted CRDT room whose on-disk content has legitimately diverged (simulating live CRDT activity) does not fork a conflict copy or populate listRoomConflicts()", async () => {
    // Regression test for: reconcileLocalEdits (called at the top of every mountRoom()) used to have
    // no CRDT-awareness, so it saw the CRDT-managed file's on-disk hash differ from the CAS lane's
    // stale tracked hash (never updated by CRDT edits, which bypass this bookkeeping by design) and
    // wrongly marked the file dirty - the next VaultSyncEngine.applyRemoteChange call in this same
    // mountRoom() then forked a spurious "(conflict ...)" copy purely from that artifact.
    // The room is owned by this device (ownerUserId === the acting server's userId below), so
    // roomMountPathFor()/mountRoom() will recompute mountPath as the room's real sourcePath ("demo")
    // regardless of whatever mountPath happens to already be on the pre-seeded roomState - matching
    // production's "the owner's device always mounts in place at sourcePath" rule (mountPathForRoom's
    // doc comment in syncClient.ts). Every path below must agree with that recomputed value.
    const mountPath = "demo";
    const boardPath = `${mountPath}/Board.md`;
    const vaultAdapter = new FakeVaultAdapter();
    // Current on-disk content already diverges from the last CAS-lane-tracked hash below - standing
    // in for content the CRDT lane (yCollab edits / CrdtSessionManager's materialize write-back)
    // legitimately wrote here since the last time this bookkeeping was updated.
    await vaultAdapter.write(boardPath, "# live-edited via the CRDT lane\n");
    const api: RelayFileApi = {
      // The server reports a newer version than the last-tracked one (contract 1.6: materialization
      // bumps files.version/sha256) - realistic for a room with ongoing CRDT activity - and its
      // content already matches what's on disk (the materialize write-back already wrote it there),
      // so applying it is an idempotent overwrite, not a real conflict.
      async readFile() {
        return { relativePath: "Board.md", version: 3, sha256: "server-3", content: "# live-edited via the CRDT lane\n" };
      },
      async writeFile() {
        throw new Error("not used in this test");
      },
      async deleteFile() {
        throw new Error("not used in this test");
      }
    };
    const syncEngine = new VaultSyncEngine(vaultAdapter, api, () => new Date("2026-07-21T12:00:00Z"));
    const roomState: MountedRoomState = {
      roomId: "room_1",
      serverId: "server_1",
      mountPath,
      crdtEnabled: true,
      files: {
        "Board.md": {
          serverVersion: 2,
          serverSha256: "server-2",
          localSha256: await VaultSyncEngine.sha256("# synced\n"),
          dirty: false
        }
      }
    };
    const settings = {
      mountedRooms: { room_1: roomState },
      roomMountPaths: {},
      mountRoot: "Vault Rooms"
    };
    const room: RoomSummary = {
      id: "room_1",
      name: "Demo",
      type: "folder",
      sourcePath: "demo",
      mountName: "Projects Demo",
      ownerUserId: "user_owner",
      conflictPolicy: "keep_both",
      permissions: ["file:read", "file:write"],
      capabilities: [],
      crdtEnabled: true,
      storedBytes: 0
    };
    // Minimal duck-typed vault tree for listRoomConflicts()'s traversal (vaultTraversal.ts's
    // isFile/isFolder only check for "extension"/"children" - no real obsidian TFile/TFolder needed).
    const boardFile = { path: boardPath, extension: "md" };
    const mountFolder = { path: mountPath, children: [boardFile] };
    const app = {
      vault: {
        configDir: ".obsidian",
        getAbstractFileByPath: (path: string) => (path === mountPath ? mountFolder : undefined)
      }
    } as unknown as App;
    const deps: RoomMountControllerDeps = {
      app,
      settings: settings as unknown as RoomMountControllerDeps["settings"],
      visibleRooms: [room],
      vaultAdapter,
      getSyncEngine: () => syncEngine,
      ensureCrdtSession: vi.fn(async () => undefined),
      apiFor: () => ({ listFiles: async () => ({ files: [{ relativePath: "Board.md", version: 3, sha256: "server-3", deleted: false }] }), ...api }) as unknown as ReturnType<RoomMountControllerDeps["apiFor"]>,
      requireActiveServer: () => ({ id: "server_1", userId: "user_owner", deviceName: "Owner" }) as ReturnType<RoomMountControllerDeps["requireActiveServer"]>,
      saveSettings: vi.fn(async () => undefined),
      renderOpenRoomsViews: vi.fn(),
      stopWatchingRoom: vi.fn(),
      watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(),
      unsubscribeRoom: vi.fn(),
      unbindCrdtRoom: vi.fn()
    };
    const controller = new RoomMountController(deps);

    await controller.mountRoom(room);

    expect(controller.listRoomConflicts("room_1")).toEqual([]);
    expect([...vaultAdapter.files.keys()].some((path) => path.includes("(conflict "))).toBe(false);
    expect(roomState.files["Board.md"]).toMatchObject({ serverVersion: 3, serverSha256: "server-3", dirty: false });
  });

  it("marks a room unmounted, unsubscribes and unbinds it, then waits for CRDT disposal before saving", async () => {
    const events: string[] = [];
    let finishDispose!: () => void;
    const disposeBlocked = new Promise<void>((resolve) => {
      finishDispose = resolve;
    });
    const roomState: MountedRoomState = {
      roomId: "room_1",
      serverId: "server_1",
      mountPath: "demo",
      crdtEnabled: true,
      files: {}
    };
    const room: RoomSummary = {
      id: "room_1",
      name: "Demo",
      type: "folder",
      sourcePath: "demo",
      mountName: "Demo",
      ownerUserId: "user_1",
      conflictPolicy: "keep_both",
      permissions: ["sync:subscribe", "sync:push"],
      capabilities: [],
      crdtEnabled: true,
      storedBytes: 0
    };
    const saveSettings = vi.fn(async () => {
      events.push("save");
    });
    const deps: RoomMountControllerDeps = {
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: {
        mountedRooms: { room_1: roomState },
        roomMountPaths: {},
        mountRoot: "Vault Rooms"
      } as unknown as RoomMountControllerDeps["settings"],
      visibleRooms: [room],
      vaultAdapter: new FakeVaultAdapter(),
      getSyncEngine: () => ({}) as VaultSyncEngine,
      ensureCrdtSession: vi.fn(async () => undefined),
      apiFor: vi.fn() as unknown as RoomMountControllerDeps["apiFor"],
      requireActiveServer: vi.fn() as unknown as RoomMountControllerDeps["requireActiveServer"],
      saveSettings,
      renderOpenRoomsViews: vi.fn(),
      stopWatchingRoom: () => events.push("stop-watcher"),
      watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(),
      unsubscribeRoom: () => events.push("unsubscribe"),
      unbindCrdtRoom: () => events.push("unbind"),
      disposeCrdtRoom: async () => {
        events.push("dispose-start");
        await disposeBlocked;
        events.push("dispose-end");
      }
    };

    const unmounting = new RoomMountController(deps).unmountRoom("room_1");
    await Promise.resolve();

    expect(roomState.unmounted).toBe(true);
    expect(events).toEqual(["stop-watcher", "unsubscribe", "unbind", "dispose-start"]);
    expect(saveSettings).not.toHaveBeenCalled();

    finishDispose();
    await unmounting;

    expect(events).toEqual(["stop-watcher", "unsubscribe", "unbind", "dispose-start", "dispose-end", "save"]);
  });

  it("keeps the verified Markdown baseline before unmount discards the CRDT cache", async () => {
    const vault = new FakeVaultAdapter();
    const text = "last materialized by CRDT";
    await vault.write("Room/Note.md", text);
    const state: MountedRoomState = { roomId: "r", serverId: "s", mountPath: "Room", canPushLocalEdits: true, crdtEnabled: true, files: {
      "Note.md": { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: false, fileIdentity: { fileId: "note", epoch: 0 } }
    } };
    let cacheExists = true;
    const engine = new VaultSyncEngine(vault, {} as RelayFileApi, undefined, undefined, {
      matchesBaseline: async (_room, _path, _epoch, disk) => cacheExists && disk === text
    });
    const controller = new RoomMountController({
      settings: { mountedRooms: { r: state } }, visibleRooms: [], vaultAdapter: vault, getSyncEngine: () => engine,
      stopWatchingRoom: vi.fn(), unsubscribeRoom: vi.fn(), unbindCrdtRoom: vi.fn(), saveSettings: vi.fn(), renderOpenRoomsViews: vi.fn(),
      disposeCrdtRoom: async () => { cacheExists = false; }
    } as unknown as RoomMountControllerDeps);

    await controller.unmountRoom("r");
    expect(state.files["Note.md"]?.localSha256).toBe(await VaultSyncEngine.sha256(text));
    expect(state.pendingCrdtTextPaths).toBeUndefined();
    expect(await engine.reconcileLocalEdits(state)).toBe(false);

    await vault.write("Room/Note.md", "edited while unmounted");
    expect(await engine.reconcileLocalEdits(state)).toBe(true);
    expect(state.pendingCrdtTextPaths).toEqual(["Note.md"]);
  });
});


describe("portable mount reconciliation", () => {
  it("enumerates an NFD mount alias by segment boundary and propagates durable recovery history", async () => {
    const state: MountedRoomState = { roomId: "r", mountPath: "Rooms/Café", files: { "Note.md": {
      serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: true
    } }, pathCollisionKeys: ["note.md"] };
    const room: RoomSummary = { id: "r", name: "Room", type: "folder", sourcePath: "Rooms/Café", mountName: "Room",
      ownerUserId: "owner", conflictPolicy: "keep_both", permissions: ["sync:push"], capabilities: [], crdtEnabled: true, storedBytes: 0 };
    const pushLocalChange = vi.fn();
    const handleCrdtRoomSnapshot = vi.fn(async () => undefined);
    const engine = { reconcileLocalEdits: vi.fn(), pushLocalChange, preserveRecoveredLocalFile: vi.fn(), applyRemoteChange: vi.fn() };
    const controller = new RoomMountController({
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: { mountedRooms: { r: state }, roomMountPaths: {}, mountRoot: "" } as unknown as RoomMountControllerDeps["settings"],
      visibleRooms: [room], vaultAdapter: { list: async () => ["rooms/cafe\u0301/New.txt"] } as unknown as VaultAdapter,
      getSyncEngine: () => engine as unknown as VaultSyncEngine, handleCrdtRoomSnapshot,
      ensureCrdtSession: vi.fn(), apiFor: () => ({ listFiles: async () => ({ files: [
        { relativePath: "note.md", version: 5, sha256: "survivor", deleted: false, crdtEpoch: 0 }
      ] }), readFile: vi.fn(async () => ({ relativePath: "note.md", version: 5, sha256: "survivor", content: "survivor" })) }) as unknown as ReturnType<RoomMountControllerDeps["apiFor"]>,
      requireActiveServer: () => ({ id: "s", userId: "owner", deviceName: "owner" }) as ReturnType<RoomMountControllerDeps["requireActiveServer"]>,
      saveSettings: vi.fn(), renderOpenRoomsViews: vi.fn(), stopWatchingRoom: vi.fn(), watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(), unsubscribeRoom: vi.fn(), unbindCrdtRoom: vi.fn()
    });
    await controller.mountRoom(room);
    expect(pushLocalChange).toHaveBeenCalledWith(state, "New.txt", "owner");
    expect(handleCrdtRoomSnapshot).toHaveBeenCalledWith("r", expect.any(Array), expect.arrayContaining(["note.md", "Note.md"]));
    expect(engine.preserveRecoveredLocalFile).toHaveBeenCalled();
  });

  it("skips quarantined reads and does not push case/NFD aliases as new files", async () => {
    const state: MountedRoomState = { roomId: "r", mountPath: "Room", files: {} };
    const room: RoomSummary = { id: "r", name: "Room", type: "folder", sourcePath: "Room", mountName: "Room",
      ownerUserId: "owner", conflictPolicy: "keep_both", permissions: ["sync:push"], capabilities: [], crdtEnabled: true, storedBytes: 0 };
    const readFile = vi.fn(async () => { throw new Error("must not read quarantined paths"); });
    const ensureCrdtSession = vi.fn();
    const pushLocalChange = vi.fn();
    const controller = new RoomMountController({
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: { mountedRooms: { r: state }, roomMountPaths: {}, mountRoot: "" } as unknown as RoomMountControllerDeps["settings"],
      visibleRooms: [room], vaultAdapter: { list: async () => ["Room/cafe\u0301.MD", "Room/NOTE.MD"] } as unknown as VaultAdapter,
      getSyncEngine: () => ({ reconcileLocalEdits: vi.fn(), pushLocalChange }) as unknown as VaultSyncEngine,
      ensureCrdtSession, apiFor: () => ({ listFiles: async () => ({ files: [
        { relativePath: "Café.md", version: 1, sha256: "cafe", deleted: false },
        { relativePath: "Note.md", version: 1, sha256: "one", deleted: false, pathCollision: true },
        { relativePath: "note.md", version: 1, sha256: "two", deleted: false, pathCollision: true }
      ] }), readFile }) as unknown as ReturnType<RoomMountControllerDeps["apiFor"]>,
      requireActiveServer: () => ({ id: "s", userId: "owner", deviceName: "owner" }) as ReturnType<RoomMountControllerDeps["requireActiveServer"]>,
      saveSettings: vi.fn(), renderOpenRoomsViews: vi.fn(), stopWatchingRoom: vi.fn(), watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(), unsubscribeRoom: vi.fn(), unbindCrdtRoom: vi.fn()
    });
    state.files["Café.md"] = { serverVersion: 1, serverSha256: "cafe", localSha256: "cafe", dirty: false };
    await controller.mountRoom(room);
    expect(readFile).not.toHaveBeenCalled();
    expect(ensureCrdtSession).not.toHaveBeenCalled();
    expect(pushLocalChange).not.toHaveBeenCalled();
    expect(state.pathCollisionKeys).toEqual(["note.md"]);
  });
});


describe("mount recovery edits during download", () => {
  it("keeps held bundle Markdown on disk for CRDT reconciliation across a remount", async () => {
    const vault = new FakeVaultAdapter();
    const path = "Tool.app/Readme.md";
    const fileIdentity = { fileId: "readme", epoch: 0 };
    vault.files.set(`Room/${path}`, "held text");
    const state: MountedRoomState = { roomId: "r", mountPath: "Room", pendingCrdtTextPaths: [path], files: {
      [path]: { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: false, fileIdentity }
    } };
    const room: RoomSummary = { id: "r", name: "Room", type: "folder", sourcePath: "Room", mountName: "Room",
      ownerUserId: "owner", conflictPolicy: "keep_both", permissions: ["sync:push"], capabilities: [], crdtEnabled: true, storedBytes: 0 };
    const file = { relativePath: path, version: 2, sha256: "new", deleted: false, fileIdentity };
    const api = { readFile: async () => ({ ...file, content: "server text" }), listFiles: async () => ({ files: [file] }) };
    const controller = new RoomMountController({
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: { mountedRooms: { r: state }, roomMountPaths: {}, mountRoot: "" } as unknown as RoomMountControllerDeps["settings"],
      visibleRooms: [room], vaultAdapter: vault,
      getSyncEngine: () => new VaultSyncEngine(vault, api as never), ensureCrdtSession: vi.fn(), apiFor: () => api as never,
      requireActiveServer: () => ({ id: "s", userId: "owner", deviceName: "device" }) as never,
      saveSettings: vi.fn(), renderOpenRoomsViews: vi.fn(), stopWatchingRoom: vi.fn(), watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(), unsubscribeRoom: vi.fn(), unbindCrdtRoom: vi.fn()
    });
    await controller.mountRoom(room);
    expect(vault.files.get(`Room/${path}`)).toBe("held text");
    expect(state.pendingCrdtTextPaths).toEqual([path]);
  });

  it("keeps the edit made while awaiting the survivor on remount", async () => {
    const vault = new FakeVaultAdapter();
    vault.files.set("Room/Note.md", "initial text");
    const state: MountedRoomState = { roomId: "r", mountPath: "Room", pathCollisionKeys: ["note.md"], files: {
      "Note.md": { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: true }
    } };
    const room: RoomSummary = { id: "r", name: "Room", type: "folder", sourcePath: "Room", mountName: "Room",
      ownerUserId: "owner", conflictPolicy: "keep_both", permissions: ["sync:push"], capabilities: [], crdtEnabled: false, storedBytes: 0 };
    let finishPull!: (value: unknown) => void;
    const readFile = vi.fn(() => new Promise(resolve => { finishPull = resolve; }));
    const api = { readFile, listFiles: async () => ({ files: [{ relativePath: "note.md", version: 6, sha256: "survivor", deleted: false }] }) };
    const controller = new RoomMountController({
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: { mountedRooms: { r: state }, roomMountPaths: {}, mountRoot: "" } as unknown as RoomMountControllerDeps["settings"],
      visibleRooms: [room], vaultAdapter: vault,
      getSyncEngine: () => new VaultSyncEngine(vault, api as never), ensureCrdtSession: vi.fn(), apiFor: () => api as never,
      requireActiveServer: () => ({ id: "s", userId: "owner", deviceName: "device" }) as never,
      saveSettings: vi.fn(), renderOpenRoomsViews: vi.fn(), stopWatchingRoom: vi.fn(), watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(), unsubscribeRoom: vi.fn(), unbindCrdtRoom: vi.fn()
    });
    const mounting = controller.mountRoom(room);
    await vi.waitFor(() => expect(readFile).toHaveBeenCalled());
    vault.files.set("Room/Note.md", "edit during remount pull");
    finishPull({ relativePath: "note.md", version: 6, sha256: "survivor", content: "survivor" });
    await mounting;
    expect([...vault.files.values()]).toContain("edit during remount pull");
    expect(vault.files.get("Room/Note.md")).toBe("survivor");
  });
});

describe("remount with a pending journal delete", () => {
  it("does not re-create the locally deleted server-assigned path before the guarded delete replays", async () => {
    const vault = new FakeVaultAdapter();
    const data = "file acknowledged by relay and deleted locally";
    const assigned = "Note (other).md";
    const state: MountedRoomState = {
      roomId: "r",
      serverId: "s",
      mountPath: "Room",
      unmounted: true,
      files: {},
      pendingCrdtOperations: [
        {
          operationId: "op_old_relay",
          kind: "create",
          relativePath: "Note.md",
          queuedAt: "t0",
          attemptedAt: "t1",
          deleteAfterAck: true,
          heldDelete: { reason: "relay-upgrade", relativePath: assigned }
        }
      ]
    };
    const room: RoomSummary = {
      id: "r", name: "Room", type: "folder", sourcePath: "Room", mountName: "Room",
      ownerUserId: "owner", conflictPolicy: "keep_both", permissions: ["sync:push"], capabilities: [],
      crdtEnabled: true, blockExecutables: true, storedBytes: data.length
    };
    const sha256 = await VaultSyncEngine.sha256(data);
    const api = {
      listFiles: async () => ({ files: [{ relativePath: assigned, sha256, deleted: false, version: 1, crdtEpoch: 0 }] }),
      readFile: async () => ({ relativePath: assigned, content: data, version: 1, sha256 })
    };
    const controller = new RoomMountController({
      app: { vault: { configDir: ".obsidian" } } as App,
      settings: { mountedRooms: { r: state }, roomMountPaths: {}, mountRoot: "" } as unknown as RoomMountControllerDeps["settings"],
      visibleRooms: [room], vaultAdapter: vault, getSyncEngine: () => new VaultSyncEngine(vault, {
        ...api, writeFile: vi.fn(), deleteFile: vi.fn()
      }),
      ensureCrdtSession: vi.fn(), apiFor: () => api as never,
      requireActiveServer: () => ({ id: "s", userId: "owner", deviceName: "device" }) as never,
      saveSettings: vi.fn(), renderOpenRoomsViews: vi.fn(), stopWatchingRoom: vi.fn(), watchMountedRoom: vi.fn(),
      subscribeRoom: vi.fn(), unsubscribeRoom: vi.fn(), unbindCrdtRoom: vi.fn()
    });
    await controller.mountRoom(room);
    expect(await vault.exists("Room/" + assigned)).toBe(false);
  });
});

describe("mounting binary files", () => {
  const A = Uint8Array.from([0xff, 0x00, 0x80, 0x7f]);
  const B = Uint8Array.from([1, 2, 3]);
  const LOCAL = Uint8Array.from([9, 9]);
  const EDITED = Uint8Array.from([7, 7, 7]);
  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

  const relayError = (code: string) => Object.assign(new Error(code), { code });
  const offline = () => Object.assign(new Error("offline"), { code: "ECONNREFUSED" });

  function setup(phaseC = true) {
    notices.length = 0;
    const relay = new FakeBinaryRelay();
    relay.phaseC = phaseC;
    const vault = new FakeVaultAdapter();
    const engine = new VaultSyncEngine(vault, relay);
    const room: RoomSummary = { id: "r", name: "Room", type: "folder", sourcePath: "Room", mountName: "Room",
      ownerUserId: "owner", conflictPolicy: "keep_both", permissions: ["sync:push"], capabilities: [], crdtEnabled: false, storedBytes: 0 };
    const settings = { mountedRooms: {}, roomMountPaths: {}, mountRoot: "" } as unknown as RoomMountControllerDeps["settings"];
    let activeServerId: string | undefined = "s";
    const server = { id: "s", userId: "owner", deviceName: "device", securityState: "ok" };
    // As in main.ts, only a mounted room gets a watcher.
    const watching = new Set<string>();
    const deps: RoomMountControllerDeps = {
      app: { vault: { configDir: ".obsidian" } } as App, settings,
      visibleRooms: [room], vaultAdapter: vault, getSyncEngine: () => engine, ensureCrdtSession: vi.fn(),
      handleCrdtRoomSnapshot: vi.fn(async () => undefined), apiFor: () => relay as never,
      requireActiveServer: () => {
        if (!activeServerId) throw new Error("No active Vault Rooms server.");
        return (activeServerId === server.id ? server : { ...server, id: activeServerId }) as never;
      },
      saveSettings: vi.fn(async () => undefined), renderOpenRoomsViews: vi.fn(),
      stopWatchingRoom: vi.fn((id: string) => { watching.delete(id); }),
      watchMountedRoom: vi.fn((id: string) => { if (settings.mountedRooms[id] && !settings.mountedRooms[id].unmounted) watching.add(id); }),
      subscribeRoom: vi.fn(), unsubscribeRoom: vi.fn(), unbindCrdtRoom: vi.fn()
    };
    const switchServer = (id: string | undefined) => {
      activeServerId = id;
      relay.capability.invalidate();
    };
    // The live socket sees rooms the way main.ts shows them to it: an unmounted room does not exist.
    const socket = new RoomSyncSocket({ id: "s", baseUrl: "http://localhost:1", deviceName: "device", securityMode: "plain" } as never, {
      getMountedRoom: (id) => settings.mountedRooms[id]?.unmounted ? undefined : settings.mountedRooms[id],
      getApi: () => relay as never, syncEngine: engine, rawBinaryCapability: relay.capability,
      onApplied: () => undefined, onRevoked: () => undefined, onRoomDeleted: () => undefined, onAccessRevoked: () => undefined
    });
    const snapshot = () => (socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot", roomId: "r", files: [...relay.files.keys()].map((path) => ({ ...relay.entry(path), deleted: false }))
    }));
    return { relay, vault, engine, room, server, settings, deps, watching, switchServer, snapshot, controller: new RoomMountController(deps) };
  }

  /** A room tracked at version 1 and unmounted, edited on disk since, with version 2 on the relay. */
  function setupEditedWhileUnmounted(phaseC = true) {
    const world = setup(phaseC);
    world.relay.put("a.png", 1, A);
    const { sha256 } = world.relay.entry("a.png");
    world.settings.mountedRooms.r = { roomId: "r", serverId: "s", mountPath: "Room", unmounted: true, canPushLocalEdits: true, files: {
      "a.png": { serverVersion: 1, serverSha256: sha256, localSha256: sha256, dirty: false }
    } };
    world.relay.put("a.png", 2, B);
    world.vault.files.set("Room/a.png", base64(LOCAL));
    return world;
  }

  it.each([[true, "raw"], [false, "base64"]] as const)("pulls and pushes before hello_ok when the list says Phase C: %s", async (phaseC, encoding) => {
    const { relay, vault, room, settings, controller } = setup(phaseC);
    relay.put("a.png", 3, A);
    vault.files.set("Room/local.png", base64(B));
    await controller.mountRoom(room);
    expect(relay.calls).toEqual(["LIST", encoding === "raw" ? "GET raw a.png@3" : "GET base64 a.png", `PUT ${encoding} local.png@0`]);
    expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(A), "Room/local.png": base64(B) });
    const a = relay.entry("a.png").sha256;
    const local = relay.entry("local.png").sha256;
    expect(settings.mountedRooms.r?.files).toEqual({
      "a.png": { serverVersion: 3, serverSha256: a, localSha256: a, dirty: false },
      "local.png": { serverVersion: 1, serverSha256: local, localSha256: local, dirty: false }
    });
    expect(notices).toEqual(["Mounted Room"]);
  });

  it("falls back to base64 once when the relay was swapped to 0.3.0 after the list", async () => {
    const { relay, vault, room, controller } = setup();
    relay.put("a.png", 3, A);
    relay.put("b.png", 1, B);
    const writeBinary = vi.spyOn(vault, "writeBinary");
    const recoverFile = vi.spyOn(vault, "recoverFile");
    relay.onRequest = (call) => {
      if (call.startsWith("GET raw")) relay.phaseC = false;
    };
    await controller.mountRoom(room);
    expect(relay.calls).toEqual(["LIST", "GET raw a.png@3", "LIST", "GET base64 a.png", "GET base64 b.png"]);
    expect(relay.capability.httpEnabled(relay.capability.generation())).toBe(false);
    expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(A), "Room/b.png": base64(B) });
    expect(writeBinary.mock.calls.length + recoverFile.mock.calls.length).toBe(2);
  });

  it("leaves a file that changed during its pull to the room snapshot, and mounts the rest", async () => {
    const { relay, vault, room, settings, deps, controller, snapshot } = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    relay.put("a.png", 3, A);
    relay.put("b.png", 1, B);
    relay.onRequest = (call) => {
      if (call.startsWith("GET raw a.png")) relay.put("a.png", 4, B);
    };
    await controller.mountRoom(room);
    expect(Object.fromEntries(vault.files)).toEqual({ "Room/b.png": base64(B) });
    expect(Object.keys(settings.mountedRooms.r!.files)).toEqual(["b.png"]);
    expect(deps.subscribeRoom).toHaveBeenCalledWith("r");
    // The snapshot that answers the subscription fetches it, so there is nothing for the user to look into.
    expect(notices).toEqual(["Mounted Room"]);
    expect(warn).not.toHaveBeenCalled();
    await snapshot();
    expect(vault.files.get("Room/a.png")).toBe(base64(B));
    warn.mockRestore();
  });

  it("still reports a file whose download did not match the requested version", async () => {
    const { relay, vault, room, settings, controller } = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    relay.put("a.png", 3, A);
    relay.rawBinary.readFileRawRevision = async () => ({ kind: "invalid" });
    await controller.mountRoom(room);
    expect(vault.files.size).toBe(0);
    expect(settings.mountedRooms.r!.files).toEqual({});
    expect(notices).toEqual(["Mounted Room, but 1 file couldn't sync. Check the console for details."]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps a paused name paused when its survivor changed during the pull", async () => {
    const { relay, vault, room, settings, controller } = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vault.files.set("Room/a.png", base64(A));
    settings.mountedRooms.r = { roomId: "r", mountPath: "Room", pathCollisionKeys: ["a.png"], files: {} };
    relay.put("a.png", 3, A);
    relay.onRequest = (call) => {
      if (call.startsWith("GET raw")) relay.put("a.png", 4, B);
    };
    await controller.mountRoom(room);
    expect(settings.mountedRooms.r.pathRecoveryKeys).toEqual(["a.png"]);
    expect(vault.files.get("Room/a.png")).toBe(base64(A));
    warn.mockRestore();
  });

  it.each([
    ["the list", "LIST", "other"],
    ["a pull", "GET raw a.png", "other"],
    ["a push", "PUT raw first.png", "other"],
    ["a pull (signed out)", "GET raw a.png", undefined]
  ])("stops writing when the active server changes during %s", async (_name, during, nextServer) => {
    const { relay, vault, room, deps, switchServer, controller } = setup();
    relay.put("a.png", 3, A);
    relay.put("b.png", 1, B);
    vault.files.set("Room/first.png", base64(A));
    vault.files.set("Room/second.png", base64(B));
    let diskAtSwitch!: Record<string, string>;
    let callsAtSwitch!: string[];
    relay.onRequest = (call) => {
      if (!call.startsWith(during)) return;
      switchServer(nextServer);
      diskAtSwitch = Object.fromEntries(vault.files);
      callsAtSwitch = [...relay.calls];
    };
    await controller.mountRoom(room);
    expect(Object.fromEntries(vault.files)).toEqual(diskAtSwitch);
    expect(relay.calls).toEqual(callsAtSwitch);
    if (during === "LIST") expect(deps.handleCrdtRoomSnapshot).not.toHaveBeenCalled();
    expect(deps.watchMountedRoom).not.toHaveBeenCalled();
    expect(deps.subscribeRoom).not.toHaveBeenCalled();
    expect(deps.saveSettings).toHaveBeenCalled();
    expect(notices).toEqual(["Stopped mounting Room because the active server changed. Switch back and choose \"Add to this computer\" to finish."]);
  });

  describe.each([["raw", true], ["base64", false]] as const)("a room edited while it was unmounted (%s)", (_encoding, phaseC) => {
    it.each(["LIST", "GET"])("keeps the edit when the active server changes during %s", async (during) => {
      const { relay, vault, room, settings, switchServer, snapshot, controller } = setupEditedWhileUnmounted(phaseC);
      relay.onRequest = (call) => {
        if (call.startsWith(during)) switchServer("other");
      };
      await controller.mountRoom(room);
      relay.onRequest = () => undefined;
      // The panel offers "Add to this computer" again, which is what the notice asks for.
      expect(controller.isRoomMounted("r")).toBe(false);

      switchServer("s");
      await snapshot();
      expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(LOCAL) });
      expect(settings.mountedRooms.r!.files["a.png"]).toMatchObject({ serverVersion: 1 });

      await controller.mountRoom(room);
      expect(controller.isRoomMounted("r")).toBe(true);
      expect(vault.files.get("Room/a.png")).toBe(base64(B));
      expect([...vault.files.values()].sort()).toEqual([base64(B), base64(LOCAL)].sort());
    });

    it("keeps an edit made after the switch to a file that this mount had already finished", async () => {
      const { relay, vault, room, switchServer, snapshot, controller } = setupEditedWhileUnmounted(phaseC);
      vault.files.set("Room/a.png", base64(A));
      relay.put("b.png", 1, A);
      const writeBinary = vault.writeBinary.bind(vault);
      vault.writeBinary = async (path, data) => {
        await writeBinary(path, data);
        if (path === "Room/a.png") switchServer("other");
      };
      await controller.mountRoom(room);
      expect(relay.calls.filter((call) => call.includes("b.png"))).toEqual([]);
      expect(controller.isRoomMounted("r")).toBe(false);
      vault.files.set("Room/a.png", base64(LOCAL));
      relay.put("a.png", 3, A);

      vault.writeBinary = writeBinary;
      switchServer("s");
      await snapshot();
      expect(vault.files.get("Room/a.png")).toBe(base64(LOCAL));
      await controller.mountRoom(room);
      expect(vault.files.get("Room/a.png")).toBe(base64(A));
      expect([...vault.files.values()]).toContain(base64(LOCAL));
    });

    it("keeps the edit when a snapshot arrives before the mount has looked for local edits", async () => {
      const { relay, vault, room, deps, switchServer, snapshot, controller } = setupEditedWhileUnmounted(phaseC);
      relay.onRequest = async (call) => {
        if (call !== "LIST") return;
        relay.onRequest = () => undefined;
        switchServer("other");
        switchServer("s");
        await snapshot();
      };
      await controller.mountRoom(room);
      expect(controller.isRoomMounted("r")).toBe(true);
      expect(vault.files.get("Room/a.png")).toBe(base64(B));
      expect([...vault.files.values()].sort()).toEqual([base64(B), base64(LOCAL)].sort());
      // The live socket ignored the room until then; dropping its subscription makes the next one send a snapshot.
      expect(deps.unsubscribeRoom).toHaveBeenCalledWith("r");
      expect(vi.mocked(deps.unsubscribeRoom).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.subscribeRoom).mock.invocationCallOrder[0]!);
    });

    it.each(["LIST", "GET"])("keeps the edit when the mount fails during %s", async (during) => {
      const { relay, vault, room, deps, snapshot, controller } = setupEditedWhileUnmounted(phaseC);
      relay.onRequest = (call) => {
        if (call.startsWith(during)) throw offline();
      };
      await expect(controller.mountRoom(room)).rejects.toThrow("offline");
      relay.onRequest = () => undefined;
      expect(controller.isRoomMounted("r")).toBe(false);
      expect(deps.saveSettings).toHaveBeenCalled();
      await snapshot();
      expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(LOCAL) });
      await controller.mountRoom(room);
      expect([...vault.files.values()].sort()).toEqual([base64(B), base64(LOCAL)].sort());
    });
  });

  it.each(["LIST", "GET"])("stays unmounted when the room is unmounted during %s", async (during) => {
    const { relay, vault, room, deps, controller } = setupEditedWhileUnmounted();
    relay.onRequest = async (call) => {
      if (call.startsWith(during)) await controller.unmountRoom("r");
    };
    await controller.mountRoom(room);
    expect(controller.isRoomMounted("r")).toBe(false);
    expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(LOCAL) });
    expect(deps.subscribeRoom).not.toHaveBeenCalled();
    expect(notices).toEqual(["Unmounted Room"]);
  });

  it("stays unmounted when the room is unmounted while the mount looks for local edits", async () => {
    const { vault, room, deps, controller } = setupEditedWhileUnmounted();
    vi.mocked(deps.handleCrdtRoomSnapshot!).mockImplementation(() => controller.unmountRoom("r"));
    await controller.mountRoom(room);
    expect(controller.isRoomMounted("r")).toBe(false);
    expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(LOCAL) });
  });

  it("does not finish recovering paused names after the active server changed", async () => {
    const { relay, vault, room, settings, switchServer, controller } = setup();
    relay.put("a.png", 1, A);
    settings.mountedRooms.r = { roomId: "r", mountPath: "Room", pathRecoveryKeys: ["absent.png"], files: {} };
    vault.files.set("Room/absent.png", base64(LOCAL));
    const recoverFile = vault.recoverFile.bind(vault);
    vault.recoverFile = async (...args) => {
      await recoverFile(...args);
      switchServer("other");
    };
    await controller.mountRoom(room);
    expect(vault.files.get("Room/a.png")).toBe(base64(A));
    expect(vault.files.get("Room/absent.png")).toBe(base64(LOCAL));
    expect(settings.mountedRooms.r.pathRecoveryKeys).toEqual(["absent.png"]);
  });

  it("does not unmount a room that a later attempt finished mounting", async () => {
    const { relay, vault, room, switchServer, controller } = setupEditedWhileUnmounted();
    let releaseList!: () => void;
    relay.onRequest = (call) => {
      if (call !== "LIST") return;
      relay.onRequest = () => undefined;
      return new Promise<void>((resolve) => { releaseList = resolve; });
    };
    const first = controller.mountRoom(room);
    await controller.mountRoom(room);
    const disk = Object.fromEntries(vault.files);
    switchServer("other");
    releaseList();
    await first;
    expect(controller.isRoomMounted("r")).toBe(true);
    expect(Object.fromEntries(vault.files)).toEqual(disk);
    expect(notices).toEqual(["Mounted Room"]);
  });

  // After any mount attempt ends, a room is either mounted and watched, or unmounted.
  describe.each([["raw", true], ["base64", false]] as const)("overlapping mount attempts (%s)", (_encoding, phaseC) => {
    it.each([
      [2, "fails"], [3, "fails"], [2, "is abandoned by a server switch"], [3, "is abandoned by a server switch"]
    ] as const)("returns the room to unmounted when the last of %i attempts %s", async (attempts, ending) => {
      const { relay, vault, room, watching, switchServer, snapshot, controller } = setupEditedWhileUnmounted(phaseC);
      let started = 1;
      let lastFailed = false;
      relay.onRequest = async (call) => {
        // Every attempt gets past the check for local edits before the next one takes over.
        if (call.startsWith("GET") && started < attempts) {
          started += 1;
          await controller.mountRoom(room).catch(() => { lastFailed = true; });
        } else if (call === "LIST" && started === attempts) {
          if (ending === "fails") throw offline();
          switchServer("other");
        }
      };
      await controller.mountRoom(room);
      relay.onRequest = () => undefined;
      expect(started).toBe(attempts);
      expect(lastFailed).toBe(ending === "fails");
      expect(controller.isRoomMounted("r")).toBe(false);
      expect(watching.size).toBe(0);

      switchServer("s");
      vault.files.set("Room/a.png", base64(EDITED));
      relay.put("a.png", 3, A);
      await snapshot();
      expect(vault.files.get("Room/a.png")).toBe(base64(EDITED));
      await controller.mountRoom(room);
      expect(controller.isRoomMounted("r")).toBe(true);
      expect(watching.has("r")).toBe(true);
      expect(vault.files.get("Room/a.png")).toBe(base64(A));
      expect([...vault.files.values()]).toContain(base64(EDITED));
    });

    it("keeps a finished mount when another attempt, started while it saved its settings, fails", async () => {
      const { relay, room, deps, watching, controller } = setupEditedWhileUnmounted(phaseC);
      let second: Promise<unknown> | undefined;
      vi.mocked(deps.saveSettings).mockImplementation(async () => {
        if (second) return;
        relay.onRequest = () => { throw offline(); };
        second = controller.mountRoom(room).catch((error: unknown) => error);
        await second;
      });
      await controller.mountRoom(room);
      expect(await second).toMatchObject({ code: "ECONNREFUSED" });
      expect(controller.isRoomMounted("r")).toBe(true);
      expect(watching.has("r")).toBe(true);
    });

    it("keeps a mounted and watched room as it is when mounting it again fails", async () => {
      const { relay, room, watching, controller } = setupEditedWhileUnmounted(phaseC);
      await controller.mountRoom(room);
      relay.onRequest = () => { throw offline(); };
      await expect(controller.mountRoom(room)).rejects.toThrow("offline");
      expect(controller.isRoomMounted("r")).toBe(true);
      expect(watching.has("r")).toBe(true);
    });

    it.each(["the list request", "the check for local edits"])("returns a mounted room to unmounted when access is lost during %s of another mount", async (during) => {
      const { relay, vault, engine, room, settings, deps, watching, snapshot, controller } = setupEditedWhileUnmounted(phaseC);
      await controller.mountRoom(room);
      relay.put("a.png", 3, A);
      // What main.ts does on room_access_revoked and room_deleted.
      const loseAccess = () => {
        settings.mountedRooms.r!.unmounted = true;
        deps.stopWatchingRoom("r");
      };
      relay.onRequest = (call) => {
        if (call === "LIST" && during === "the list request") loseAccess();
        if (call.startsWith("GET")) throw relayError("PERMISSION_DENIED");
      };
      if (during === "the check for local edits") {
        const reconcile = engine.reconcileLocalEdits.bind(engine);
        vi.spyOn(engine, "reconcileLocalEdits").mockImplementationOnce(async (state) => {
          const changed = await reconcile(state);
          loseAccess();
          return changed;
        });
      }
      await expect(controller.mountRoom(room)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(controller.isRoomMounted("r")).toBe(false);
      expect(watching.size).toBe(0);

      relay.onRequest = () => undefined;
      vault.files.set("Room/a.png", base64(EDITED));
      await snapshot();
      expect(vault.files.get("Room/a.png")).toBe(base64(EDITED));
      await controller.mountRoom(room);
      expect(vault.files.get("Room/a.png")).toBe(base64(A));
      expect([...vault.files.values()]).toContain(base64(EDITED));
    });

    it("leaves no watcher that a reconnect started during a mount that then fails", async () => {
      const { relay, room, deps, watching, controller } = setupEditedWhileUnmounted(phaseC);
      relay.onRequest = (call) => {
        if (!call.startsWith("GET")) return;
        deps.watchMountedRoom("r");
        throw offline();
      };
      await expect(controller.mountRoom(room)).rejects.toThrow("offline");
      expect(controller.isRoomMounted("r")).toBe(false);
      expect(watching.size).toBe(0);
    });
  });

  describe.each([["raw", true], ["base64", false]] as const)("a file that cannot be synced while mounting (%s)", (_encoding, phaseC) => {
    const oneFailed = "Mounted Room, but 1 file couldn't sync. Check the console for details.";

    function setupThreeFiles() {
      const world = setup(phaseC);
      world.relay.put("a.png", 1, A);
      world.relay.put("b.png", 2, B);
      world.relay.put("c.png", 1, A);
      return { ...world, error: vi.spyOn(console, "error").mockImplementation(() => undefined) };
    }

    it.each(["cannot be read from the server", "is missing on the server", "cannot be written to disk"])("skips and reports a file that %s, and mounts the rest", async (problem) => {
      const { relay, vault, room, settings, watching, snapshot, controller, error } = setupThreeFiles();
      const recoverFile = vault.recoverFile.bind(vault);
      if (problem === "cannot be written to disk") {
        vault.recoverFile = async (path, ...rest) => {
          // A disk error code looks like a network one; it still concerns this file only.
          if (path === "Room/b.png") throw relayError("ENAMETOOLONG");
          await recoverFile(path, ...rest);
        };
      } else {
        relay.onRequest = (call) => {
          if (call.includes("b.png")) throw relayError(problem === "is missing on the server" ? "NOT_FOUND" : "VALIDATION_ERROR");
        };
      }
      await controller.mountRoom(room);
      expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(A), "Room/c.png": base64(A) });
      expect(Object.keys(settings.mountedRooms.r!.files)).toEqual(["a.png", "c.png"]);
      expect(controller.isRoomMounted("r")).toBe(true);
      expect(watching.has("r")).toBe(true);
      expect(notices).toEqual([oneFailed]);
      expect(error).toHaveBeenCalledOnce();
      expect(error.mock.calls[0]![0]).toContain('"b.png"');

      relay.onRequest = () => undefined;
      vault.recoverFile = recoverFile;
      await snapshot();
      expect(vault.files.get("Room/b.png")).toBe(base64(B));
      expect(settings.mountedRooms.r!.files["b.png"]).toMatchObject({ serverVersion: 2, dirty: false });
      error.mockRestore();
    });

    it("keeps the tracking of an older synced version, so the next snapshot replaces it", async () => {
      const { relay, vault, room, settings, snapshot, controller, error } = setupThreeFiles();
      const { sha256 } = relay.entry("a.png");
      const tracked = { serverVersion: 1, serverSha256: sha256, localSha256: sha256, dirty: false };
      settings.mountedRooms.r = { roomId: "r", serverId: "s", mountPath: "Room", unmounted: true, files: { "b.png": { ...tracked } } };
      vault.files.set("Room/b.png", base64(A));
      relay.onRequest = (call) => {
        if (call.includes("b.png")) throw relayError("VALIDATION_ERROR");
      };
      await controller.mountRoom(room);
      expect(settings.mountedRooms.r.files["b.png"]).toEqual(tracked);
      relay.onRequest = () => undefined;
      await snapshot();
      expect(vault.files.get("Room/b.png")).toBe(base64(B));
      error.mockRestore();
    });

    it("leaves an edit made while unmounted waiting to be pushed", async () => {
      const { relay, vault, room, settings, snapshot, controller } = setupEditedWhileUnmounted(phaseC);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      relay.onRequest = (call) => {
        if (call.startsWith("GET")) throw relayError("VALIDATION_ERROR");
      };
      await controller.mountRoom(room);
      relay.onRequest = () => undefined;
      expect(settings.mountedRooms.r!.files["a.png"]).toMatchObject({ serverVersion: 1, dirty: true });
      await snapshot();
      expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(LOCAL) });
      error.mockRestore();
    });

    it("skips and reports a deleted file that cannot be removed from disk", async () => {
      const { relay, vault, room, settings, controller, error } = setupThreeFiles();
      const { sha256 } = relay.entry("b.png");
      settings.mountedRooms.r = { roomId: "r", serverId: "s", mountPath: "Room", unmounted: true, files: {
        "b.png": { serverVersion: 1, serverSha256: sha256, localSha256: sha256, dirty: false }
      } };
      vault.files.set("Room/b.png", base64(B));
      relay.files.get("b.png")!.deleted = true;
      vault.delete = async () => { throw relayError("EBUSY"); };
      await controller.mountRoom(room);
      expect(Object.keys(Object.fromEntries(vault.files)).sort()).toEqual(["Room/a.png", "Room/b.png", "Room/c.png"]);
      expect(settings.mountedRooms.r.files["b.png"]).toMatchObject({ serverVersion: 1, serverSha256: sha256 });
      expect(notices).toEqual([oneFailed]);
      error.mockRestore();
    });

    it.each<[string, () => Error]>([
      ["the connection is refused", offline],
      ["the request times out", () => relayError("ETIMEDOUT")],
      ["Obsidian reports a network error", () => new Error("net::ERR_NETWORK_CHANGED")],
      ["the login is refused", () => relayError("UNAUTHORIZED")],
      ["access is refused", () => relayError("PERMISSION_DENIED")],
      ["the server requires TLS", () => relayError("TLS_REQUIRED")],
      ["the server presents another identity", () => new PinMismatchError("presented", "pinned")],
      ["the saved identity is unusable", () => new InvalidPinMaterialError()],
      ...["CERT_SIGNATURE_FAILURE", "CERT_UNTRUSTED", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_TLS_HANDSHAKE_TIMEOUT",
        "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE"
      ].map((code): [string, () => Error] => [`the certificate check fails with ${code}`, () => Object.assign(new Error("certificate failure"), { code })])
    ])("stops at the first file when %s", async (_name, failure) => {
      const { relay, vault, room, watching, controller } = setupThreeFiles();
      const thrown = failure();
      relay.onRequest = (call) => {
        if (call.includes("b.png")) throw thrown;
      };
      await expect(controller.mountRoom(room)).rejects.toBe(thrown);
      expect(relay.calls.filter((call) => call.includes("c.png"))).toEqual([]);
      expect(controller.isRoomMounted("r")).toBe(false);
      expect(watching.size).toBe(0);
      expect(notices).toEqual([]);

      relay.onRequest = () => undefined;
      await controller.mountRoom(room);
      expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(A), "Room/b.png": base64(B), "Room/c.png": base64(A) });
    });

    it.each(["securityState", "status"] as const)("stops when a failed request changes the connection's %s", async (field) => {
      const { relay, room, server, controller } = setupThreeFiles();
      relay.onRequest = (call) => {
        if (!call.includes("b.png")) return;
        // Set in place by ServerConnectionManager while it handles the failure.
        Object.assign(server, field === "status" ? { status: "revoked" } : { securityState: "pin_mismatch" });
        throw new Error("certificate signature failure");
      };
      await expect(controller.mountRoom(room)).rejects.toThrow("certificate signature failure");
      expect(relay.calls.filter((call) => call.includes("c.png"))).toEqual([]);
      expect(controller.isRoomMounted("r")).toBe(false);
    });

    it("stops when the room itself is gone", async () => {
      const { relay, room, controller } = setupThreeFiles();
      let gone = false;
      relay.onRequest = (call) => {
        if (call.includes("b.png")) gone = true;
        if (gone) throw relayError("NOT_FOUND");
      };
      await expect(controller.mountRoom(room)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(relay.calls.filter((call) => call.includes("c.png"))).toEqual([]);
      expect(controller.isRoomMounted("r")).toBe(false);
    });

    it("explains the server switch instead of the request it broke", async () => {
      const { relay, room, switchServer, controller } = setupThreeFiles();
      relay.onRequest = (call) => {
        if (!call.includes("b.png")) return;
        switchServer("other");
        throw offline();
      };
      await controller.mountRoom(room);
      expect(controller.isRoomMounted("r")).toBe(false);
      expect(notices).toEqual(["Stopped mounting Room because the active server changed. Switch back and choose \"Add to this computer\" to finish."]);
    });
  });

  it("does not resolve an in-flight conflict for a room that was forgotten", async () => {
    const { relay, vault, engine, settings, controller } = setup();
    relay.put("a.png", 3, B);
    relay.enableRaw();
    vault.files.set("Room/a.png", base64(A));
    const state: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {
      "a.png": { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: true }
    } };
    settings.mountedRooms.r = state;
    relay.onRequest = async (call) => {
      if (call.startsWith("GET")) await controller.forgetRoom("r");
    };
    await engine.pushLocalChange(state, "a.png", "device");
    expect(relay.calls).toEqual(["PUT raw a.png@1", "GET raw a.png@3"]);
    expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(A) });
  });
});
