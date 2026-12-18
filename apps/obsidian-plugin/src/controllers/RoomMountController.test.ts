import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { RoomSummary } from "../apiClient.js";
import { VaultSyncEngine, type MountedRoomState, type RelayFileApi, type VaultAdapter } from "../syncClient.js";
import { RoomMountController, type RoomMountControllerDeps } from "./RoomMountController.js";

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

  async readBinary(): Promise<ArrayBuffer> {
    throw new Error("not used in this test");
  }

  async writeBinary(): Promise<void> {
    throw new Error("not used in this test");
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

describe("RoomMountController", () => {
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
      async reconcileLocalEdits(): Promise<void> {},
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
      async reconcileLocalEdits(): Promise<void> {},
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
    vault.files.set(`Room/${path}`, "held text");
    const state: MountedRoomState = { roomId: "r", mountPath: "Room", pendingCrdtTextPaths: [path], files: {
      [path]: { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: false }
    } };
    const room: RoomSummary = { id: "r", name: "Room", type: "folder", sourcePath: "Room", mountName: "Room",
      ownerUserId: "owner", conflictPolicy: "keep_both", permissions: ["sync:push"], capabilities: [], crdtEnabled: true, storedBytes: 0 };
    const file = { relativePath: path, version: 2, sha256: "new", deleted: false };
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
