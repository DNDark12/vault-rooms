import { describe, expect, it, vi } from "vitest";
import { Notice } from "obsidian";
import VaultRoomsPlugin from "./main.js";
import { RoomMountController, type RoomMountControllerDeps } from "./controllers/RoomMountController.js";
import { CrdtRejectedError, type CrdtSessionManager } from "./crdtSession.js";
import type { ServerConnection, VaultRoomsSettings } from "./settings.js";
import { VaultSyncEngine, type MountedRoomState, type RelayFileApi, type VaultAdapter, type VaultChangeEvent } from "./syncClient.js";

// pushCoordinator's/RoomPushCoordinator's default timer fallback calls window.setTimeout/clearTimeout
// (see syncWsClient.test.ts/pushCoordinator.test.ts for the same shim) - vitest's "node" test
// environment has no window global otherwise.
(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

vi.mock("obsidian", () => ({
  Notice: vi.fn(),
  Plugin: class Plugin {},
  normalizePath: (path: string) => path,
  requestUrl: vi.fn()
}));
vi.mock("./controllers/ServerConnectionManager.js", () => ({ ServerConnectionManager: class ServerConnectionManager {} }));
vi.mock("./VaultRoomsSettingTab.js", () => ({ VaultRoomsSettingTab: class VaultRoomsSettingTab {} }));
vi.mock("./modals/ConfirmModal.js", () => ({ confirmModal: vi.fn() }));
vi.mock("./modals/CreateRoomModal.js", () => ({ CreateRoomModal: class CreateRoomModal {} }));
vi.mock("./modals/CreateInviteModal.js", () => ({ CreateInviteModal: class CreateInviteModal {} }));
vi.mock("./modals/GuidedOnboardingModal.js", () => ({ GuidedOnboardingModal: class GuidedOnboardingModal {} }));
vi.mock("./modals/InviteMemberModal.js", () => ({ InviteMemberModal: class InviteMemberModal {} }));
vi.mock("./modals/JoinTeamModal.js", () => ({ JoinTeamModal: class JoinTeamModal {} }));
vi.mock("./modals/RoomSettingsModal.js", () => ({ RoomSettingsModal: class RoomSettingsModal {} }));
vi.mock("./modals/SetupTeamModal.js", () => ({ SetupTeamModal: class SetupTeamModal {} }));
vi.mock("./views/VaultRoomsView.js", () => ({ VAULT_ROOMS_VIEW_TYPE: "vault-rooms", VaultRoomsView: class VaultRoomsView {} }));

/** Captures the callback registered via registerMountedRoomWatcher() (through the real
 *  fileWatcher.ts, unmocked) so the test can fire a raw vault event exactly like Obsidian would. */
class FakeVaultAdapter implements VaultAdapter {
  private listener: ((event: VaultChangeEvent) => void) | undefined;

  async read(): Promise<string> {
    return "";
  }
  async write(_path: string, _content?: string): Promise<void> {}
  async readBinary(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }
  async writeBinary(): Promise<void> {}
  async delete(): Promise<void> {}
  async rename(): Promise<boolean> {
    return true;
  }
  async exists(): Promise<boolean> {
    return true;
  }
  async list(): Promise<string[]> {
    return [];
  }
  onChange(cb: (event: VaultChangeEvent) => void): () => void {
    this.listener = cb;
    return () => {
      this.listener = undefined;
    };
  }
  emit(event: VaultChangeEvent): void {
    this.listener?.(event);
  }
}

function serverConnection(): ServerConnection {
  return {
    id: "dev_1",
    baseUrl: "http://127.0.0.1:8787",
    userId: "usr_1",
    userDisplayName: "B laptop",
    deviceId: "dev_1",
    deviceName: "B laptop",
    deviceToken: "token",
    isServerOwner: false,
    status: "active",
    securityMode: "plain"
  };
}

function settingsWithRoom(server: ServerConnection, roomState: MountedRoomState): VaultRoomsSettings {
  return {
    servers: [server],
    activeServerId: server.id,
    mountRoot: "Vault Rooms",
    debounceMs: 300,
    mountedRooms: { [roomState.roomId]: roomState },
    roomMountPaths: {},
    server: { maxFileBytes: 1024, autoStart: false }
  };
}

type WatchMountedRoomInternals = {
  app: { vault: { configDir: string } };
  /** Normally a class field initializer; these tests build the plugin via Object.create, so field
   *  initializers never run and it has to be supplied explicitly (see setUp). */
  selfInflictedRenames: Set<string>;
  vaultAdapter: VaultAdapter;
  syncEngine: VaultSyncEngine;
  crdtSessionManager: CrdtSessionManager;
  crdtOperationJournal: {
    recordCreate: ReturnType<typeof vi.fn>;
    recordRename: ReturnType<typeof vi.fn>;
    deleteEvidence: () => { hashes: string[] };
    recordDelete: ReturnType<typeof vi.fn>;
    deleteSettled: ReturnType<typeof vi.fn>;
    isPathProtected: ReturnType<typeof vi.fn>;
  };
  roomWatchers: Map<string, () => void>;
  roomCoordinators: Map<string, { retryPending(): void }>;
  reconcilePendingCrdtText(roomId: string, files?: Array<{ relativePath: string; version: number; sha256: string | null; deleted: boolean }>, complete?: boolean): Promise<void>;
  saveSettings: () => Promise<void>;
  getActiveServer: () => ServerConnection;
  watchMountedRoom: (roomId: string) => void;
  resolveCrdtTarget: (vaultPath: string) => { roomId: string; relativePath: string } | undefined;
  handleActiveEditorChanged: () => void;
  renderOpenRoomsViews: () => void;
};

/**
 * Reproduces bug #3 from the real 2-machine LAN test (cold restart of Obsidian on the joining
 * device produced "(conflict ...)" copy files for CRDT-managed notes): `visibleRooms` (the
 * network-confirmed room list) is empty/stale immediately after plugin startup, before
 * `refreshRooms()`'s REST round trip resolves. `watchMountedRoom`'s vault-watcher callback used to
 * look up CRDT mode via `this.visibleRooms.find(...)` alone - if that lookup misses, a CRDT-managed
 * `.md` file's local edit silently falls through to the legacy whole-file CAS-lane
 * (`RoomPushCoordinator`) instead of the CRDT lane (`CrdtSessionManager.ensureSession`), marking it
 * "dirty" in the old per-file tracked state. A later remote CRDT-lane update landing on that same
 * path then sees `dirty: true` and creates a spurious conflict copy before applying - see
 * VaultSyncEngine.applyRemoteChange.
 */
describe("VaultRoomsPlugin.watchMountedRoom CRDT-lane routing", () => {
  function setUp(options: {
    visibleRoomCrdtEnabled?: boolean;
    persistedCrdtEnabled: boolean;
    renameSession?: ReturnType<typeof vi.fn>;
    ensureSessionError?: Error;
    // Fifth hardware-testing round (2026-07-24): lets a test simulate the startup window where this
    // device can't (yet) push - visibleRooms empty, so canPushLocalEdits falls back to this persisted
    // value. Defaults true so every pre-existing test keeps its can-push behavior unchanged.
    persistedCanPush?: boolean;
  }) {
    const server = serverConnection();
    const roomState: MountedRoomState = {
      roomId: "room_1",
      serverId: server.id,
      mountPath: "Vault Rooms/demo/Projects Demo",
      files: {},
      crdtEnabled: options.persistedCrdtEnabled,
      // Persisted fallback for canPushLocalEdits (third-hardware-testing-round item 1) - true so
      // these CRDT-lane-routing tests (including the rename short-circuit) aren't incidentally
      // gated by it when visibleRooms is still empty, matching the "sync:push" included in the
      // visibleRooms fixture below for the same reason.
      canPushLocalEdits: options.persistedCanPush ?? true
    };
    const settings = settingsWithRoom(server, roomState);
    const vaultAdapter = new FakeVaultAdapter();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings;
    plugin.visibleRooms =
      options.visibleRoomCrdtEnabled === undefined
        ? []
        : [
            {
              id: "room_1",
              name: "Demo",
              type: "folder",
              sourcePath: "demo",
              mountName: "Projects Demo",
              ownerUserId: "usr_owner",
              conflictPolicy: "keep_both",
              // Includes "sync:push" so these CRDT-lane-routing tests aren't incidentally gated by
              // the third-hardware-testing-round item 1 canPushLocalEdits check (which is exercised
              // separately in main.canPushLocalEdits.test.ts) - this file is only about which lane a
              // local change routes to, not about push permission.
              permissions: ["file:read", "file:write", "sync:push"],
              capabilities: [],
              crdtEnabled: options.visibleRoomCrdtEnabled,
              storedBytes: 0
            }
          ];
    const ensureSession = options.ensureSessionError
      ? vi.fn().mockRejectedValue(options.ensureSessionError)
      : vi.fn().mockImplementation(async (_roomId: string, relativePath: string) => ({
          roomId: "room_1",
          relativePath,
          epoch: 0,
          boundToEditor: false,
          initialSync: Promise.resolve()
        }));
    const forgetLocalDelete = vi.fn().mockResolvedValue(undefined);
    const knownDocuments = new Set<string>();
    const renameSession = options.renameSession ?? vi.fn().mockResolvedValue(undefined);
    const recordCreate = vi.fn().mockResolvedValue(undefined);
    const recordRename = vi.fn((roomId: string, oldRelativePath: string, relativePath: string) =>
      renameSession(roomId, oldRelativePath, relativePath)
    );
    // A rejecting writeFile makes it loudly obvious (unhandled rejection / thrown assertion) if the
    // legacy CAS lane's debounced push were ever to actually run - though the primary assertions
    // below are synchronous and don't require the debounce timer to fire at all.
    const api: RelayFileApi = {
      readFile: vi.fn(),
      writeFile: vi.fn().mockRejectedValue(new Error("must not push a CRDT-managed file through the legacy CAS lane")),
      deleteFile: vi.fn()
    };
    const internals = plugin as unknown as WatchMountedRoomInternals;
    internals.app = { vault: { configDir: ".obsidian" } };
    internals.selfInflictedRenames = new Set<string>();
    internals.vaultAdapter = vaultAdapter;
    internals.syncEngine = new VaultSyncEngine(vaultAdapter, api);
    internals.crdtSessionManager = {
      ensureSession,
      forgetLocalDelete,
      renameSession,
      resumeRoom: vi.fn().mockResolvedValue(undefined),
      isSessionOpen: vi.fn().mockReturnValue(false),
      hasKnownDocument: (_roomId: string, relativePath: string) => knownDocuments.has(relativePath),
      noteInFile: () => undefined,
      textsSeenAtDelete: () => [],
      forgetKnownDocument: (_roomId: string, relativePath: string) => { knownDocuments.delete(relativePath); }
    } as unknown as CrdtSessionManager;
    internals.crdtOperationJournal = {
      recordCreate,
      recordRename,
      deleteEvidence: () => ({ hashes: [] }),
      recordDelete: vi.fn().mockResolvedValue({ handled: false, relativePath: "Board.md" }),
      deleteSettled: vi.fn(),
      isPathProtected: vi.fn().mockReturnValue(false)
    };
    internals.roomWatchers = new Map();
    internals.roomCoordinators = new Map();
    internals.saveSettings = vi.fn().mockResolvedValue(undefined);
    internals.getActiveServer = () => server;
    internals.handleActiveEditorChanged = vi.fn();
    internals.renderOpenRoomsViews = vi.fn();

    return { plugin, internals, roomState, vaultAdapter, ensureSession, forgetLocalDelete, renameSession, recordCreate, recordRename, knownDocuments };
  }

  it.each([
    { move: "renamed", folder: "Vault Rooms/demo/Projects Demo", to: "Vault Rooms/demo/Plans", mountPath: "Vault Rooms/demo/Plans" },
    { move: "moved with its parent", folder: "Vault Rooms/demo", to: "Archive/demo", mountPath: "Archive/demo/Projects Demo" }
  ])("follows its folder when that is $move, and shares no delete", async ({ folder, to, mountPath }) => {
    const { plugin, internals, roomState, vaultAdapter, ensureSession, recordCreate, recordRename } = setUp({ persistedCrdtEnabled: true });
    const controller = new RoomMountController({
      settings: plugin.settings, visibleRooms: [], saveSettings: internals.saveSettings, renderOpenRoomsViews: vi.fn()
    } as unknown as RoomMountControllerDeps);
    Object.assign(internals, { roomMountController: controller });
    const files = ["Board.md", "sub", "sub/plan.canvas"];
    for (const path of files.filter((name) => name.includes("."))) {
      roomState.files[path] = { serverVersion: 1, serverSha256: "a", localSha256: "a", dirty: false };
    }
    const tracked = structuredClone(roomState.files);
    const contents = files.map((path) => `Vault Rooms/demo/Projects Demo/${path}`);
    internals.watchMountedRoom("room_1");

    vaultAdapter.emit({ type: "rename", oldPath: folder, path: to, contents });
    for (const oldPath of contents) vaultAdapter.emit({ type: "rename", oldPath, path: `${to}${oldPath.slice(folder.length)}` });

    expect(roomState).toMatchObject({ mountPath, movedFromMountPath: "Vault Rooms/demo/Projects Demo", files: tracked });
    expect(internals.crdtOperationJournal.recordDelete).not.toHaveBeenCalled();
    for (const lane of [recordCreate, recordRename, ensureSession]) expect(lane).not.toHaveBeenCalled();

    // What the user does with the files from now on counts again.
    vaultAdapter.emit({ type: "rename", oldPath: `${mountPath}/Board.md`, path: "Elsewhere/Board.md" });
    expect(internals.crdtOperationJournal.recordDelete).toHaveBeenCalledWith("room_1", "Board.md", []);
    vaultAdapter.emit({ type: "delete", path: `${mountPath}/sub/plan.canvas` });
    expect(roomState.files["sub/plan.canvas"]?.localDeleted).toBe(true);
    internals.roomWatchers.get("room_1")?.();
  });

  it("adopts a teammate's note written to disk instead of journaling it as a new note", async () => {
    const { internals, roomState, vaultAdapter, ensureSession, recordCreate, knownDocuments } = setUp({ persistedCrdtEnabled: true });
    // Obsidian reports the create while vault.create() is still running, before the file is tracked.
    vaultAdapter.write = async (path: string) => {
      vaultAdapter.emit({ type: "create", path });
    };
    vaultAdapter.exists = async () => false;
    internals.watchMountedRoom("room_1");
    // remote_file_change registers the document's epoch before writing (see syncWsClient).
    knownDocuments.add("Two way.md");
    await internals.syncEngine.applyRemoteChange(roomState, { relativePath: "Two way.md", version: 1, sha256: "", content: "" }, "Owner");

    expect(recordCreate).not.toHaveBeenCalled();
    expect(ensureSession).toHaveBeenCalledWith("room_1", "Two way.md", { brandNewNote: false });
  });

  it("resolves an NFD mount alias without losing the start of the note name", () => {
    const { internals, roomState } = setUp({ persistedCrdtEnabled: true });
    roomState.mountPath = "Rooms/Café";
    expect(internals.resolveCrdtTarget("rooms/cafe\u0301/Note.md")).toEqual({ roomId: "room_1", relativePath: "Note.md" });
  });

  it("explains repeated attempted edits before the blocked CRDT watcher early return", () => {
    const { roomState, vaultAdapter, internals, ensureSession } = setUp({ persistedCrdtEnabled: true });
    roomState.pathCollisionKeys = ["board.md"];
    vi.mocked(Notice).mockClear();
    internals.watchMountedRoom(roomState.roomId);
    vaultAdapter.emit({ type: "modify", path: `${roomState.mountPath}/Board.md` });
    vaultAdapter.emit({ type: "modify", path: `${roomState.mountPath}/Board.md` });
    expect(Notice).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Notice).mock.calls[0]?.[0]).toContain("Review paused files");
    expect(ensureSession).not.toHaveBeenCalled();
    expect(roomState.files).toEqual({});
  });

  it("discovers disk aliases synchronously before a create can enter either sync lane", () => {
    const { roomState, vaultAdapter, internals, ensureSession, recordCreate } = setUp({ persistedCrdtEnabled: true });
    Object.assign(vaultAdapter, { pathCollisions: vi.fn(() => [{ key: "board.md", paths: ["Board.md", "board.md"] }]) });
    vi.mocked(Notice).mockClear();
    internals.watchMountedRoom(roomState.roomId);
    vaultAdapter.emit({ type: "create", path: `${roomState.mountPath}/Board.md` });
    expect(roomState.pathLocalCollisionKeys).toEqual(["board.md"]);
    expect(Notice).toHaveBeenCalledOnce();
    expect(recordCreate).not.toHaveBeenCalled();
    expect(ensureSession).not.toHaveBeenCalled();
    expect(roomState.files).toEqual({});
    expect(internals.renderOpenRoomsViews).toHaveBeenCalled();
  });

  it("suppresses every descendant rename performed by explicit local folder recovery", async () => {
    const { plugin, roomState, vaultAdapter, internals, recordRename } = setUp({ persistedCrdtEnabled: true });
    roomState.pathLocalCollisionKeys = ["folder"];
    roomState.pathRecoveryKeys = ["folder/note.md"];
    roomState.pathCollisionPaths = ["Folder", "folder", "Folder/Note.md"];
    const preserve = vi.fn().mockResolvedValue(undefined);
    Object.assign(internals.crdtSessionManager, { preserveLocalPathAliases: preserve });
    vi.spyOn(internals.syncEngine, "repairLocalPathCollision").mockImplementation(async (_room, _old, _new, options) => {
      await options.preserveCrdt(["Folder/Note.md", "folder/Other.md"]);
      vaultAdapter.emit({ type: "rename", oldPath: `${roomState.mountPath}/Folder/Note.md`, path: `${roomState.mountPath}/Saved/Note.md` });
    });
    Object.assign(plugin, { refreshRoomPausedPaths: vi.fn().mockResolvedValue(undefined), requireActiveServer: internals.getActiveServer });
    vi.mocked(Notice).mockClear();
    internals.watchMountedRoom(roomState.roomId);
    await plugin.repairLocalRoomPath(roomState.roomId, "Folder", "Saved");
    expect(preserve).toHaveBeenCalledWith(roomState.roomId, ["Folder/Note.md", "folder/Other.md"]);
    expect(Notice).not.toHaveBeenCalled();
    expect(recordRename).not.toHaveBeenCalled();
    expect(roomState.files).toEqual({});
  });

  it("skips every quarantined alias before journaling or opening CRDT", () => {
    const h = setUp({ persistedCrdtEnabled: true });
    h.roomState.pathCollisionKeys = ["note.md"];
    h.internals.watchMountedRoom("room_1");
    h.vaultAdapter.emit({ type: "create", path: `${h.roomState.mountPath}/NOTE.MD` });
    h.vaultAdapter.emit({ type: "modify", path: `${h.roomState.mountPath}/Note.md` });
    expect(h.recordCreate).not.toHaveBeenCalled();
    expect(h.ensureSession).not.toHaveBeenCalled();
    expect(h.roomState.files).toEqual({});
  });

  it("adopts a create event alias already tracked by the server", () => {
    const h = setUp({ persistedCrdtEnabled: true });
    h.roomState.files["Café.md"] = { serverVersion: 2, serverSha256: "known", localSha256: "known", dirty: false };
    h.internals.watchMountedRoom("room_1");
    h.vaultAdapter.emit({ type: "create", path: `${h.roomState.mountPath}/cafe\u0301.MD` });
    expect(h.recordCreate).not.toHaveBeenCalled();
    expect(h.ensureSession).toHaveBeenCalledWith("room_1", "cafe\u0301.MD", { brandNewNote: false });
  });

  it("does not journal an invalid CRDT new name", () => {
    const h = setUp({ persistedCrdtEnabled: true });
    h.internals.watchMountedRoom("room_1");
    h.vaultAdapter.emit({ type: "create", path: `${h.roomState.mountPath}/CON.md` });
    expect(h.recordCreate).not.toHaveBeenCalled();
    expect(h.roomState.files).toEqual({});
  });

  it("routes a local .md modify to the CRDT lane using the persisted crdtEnabled flag when visibleRooms is still empty at startup", () => {
    const { internals, roomState, vaultAdapter, ensureSession } = setUp({ persistedCrdtEnabled: true });

    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "modify", path: "Vault Rooms/demo/Projects Demo/Board.md" });

    // The third argument marks whether this is a note that did not exist a moment ago. A "modify" never
    // is, so it must adopt whatever document already holds the path rather than risk forking a renamed
    // duplicate (fifteenth hardware-testing round).
    expect(ensureSession).toHaveBeenCalledWith("room_1", "Board.md", { brandNewNote: false });
    // The legacy CAS-lane coordinator must never have marked this path dirty - that's exactly the
    // state that later causes VaultSyncEngine.applyRemoteChange to fabricate a conflict copy.
    expect(roomState.files["Board.md"]).toBeUndefined();
  });

  it("creates a queued note only when a full snapshot shows that the relay never had it", async () => {
    const { internals, roomState, vaultAdapter, ensureSession } = setUp({ persistedCrdtEnabled: true, visibleRoomCrdtEnabled: true });
    roomState.pendingCrdtTextPaths = ["Repaired.md"];
    roomState.files["Repaired.md"] = { serverVersion: 0, serverSha256: null, localSha256: null, dirty: true };
    vi.spyOn(vaultAdapter, "exists").mockResolvedValue(true);
    const other = { relativePath: "Other.md", version: 1, sha256: "s", deleted: false };

    const deleted = { ...other, relativePath: "Repaired.md", sha256: null, deleted: true };
    await internals.reconcilePendingCrdtText("room_1", [other]);
    // A teammate deleted this very note: opening it would bring it back.
    const unshared = roomState.files["Repaired.md"];
    roomState.files["Repaired.md"] = { ...unshared, serverSha256: "shared" };
    await internals.reconcilePendingCrdtText("room_1", [deleted], true);
    expect(ensureSession).not.toHaveBeenCalled();

    // Any other note that had the name before does not matter.
    roomState.files["Repaired.md"] = unshared;
    await internals.reconcilePendingCrdtText("room_1", [other, deleted], true);
    expect(ensureSession).toHaveBeenCalledWith("room_1", "Repaired.md", { brandNewNote: false });
    expect(roomState.pendingCrdtTextPaths).toEqual([]);
  });

  it("keeps an edit queued when its document is retired before it synced", async () => {
    const { internals, roomState, vaultAdapter, ensureSession } = setUp({ persistedCrdtEnabled: true, visibleRoomCrdtEnabled: true });
    let settle!: (synced: boolean) => void;
    ensureSession.mockResolvedValue({ initialSync: new Promise<boolean>((resolve) => { settle = resolve; }) });
    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "modify", path: `${roomState.mountPath}/Board.md` });
    await vi.waitFor(() => expect(roomState.pendingCrdtTextPaths).toEqual(["Board.md"]));

    settle(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(roomState.pendingCrdtTextPaths).toEqual(["Board.md"]);
  });

  it("clears the queue entry of a note that was renamed while it synced", async () => {
    const { internals, roomState, ensureSession } = setUp({ persistedCrdtEnabled: true, visibleRoomCrdtEnabled: true });
    const file = { relativePath: "Board.md", version: 1, sha256: "s1", deleted: false };
    roomState.files["Board.md"] = { serverVersion: 1, serverSha256: "s1", localSha256: "s1", dirty: false };
    roomState.pendingCrdtTextPaths = ["Board.md"];
    const session = { relativePath: "Board.md", initialSync: Promise.resolve().then(() => {
      session.relativePath = "Moved.md";
      roomState.pendingCrdtTextPaths = ["Moved.md"];
      return true;
    }) };
    ensureSession.mockResolvedValue(session as never);
    await internals.reconcilePendingCrdtText("room_1", [file]);
    expect(roomState.pendingCrdtTextPaths).toEqual([]);
  });

  it("durably queues a cold-start Markdown edit when the relay is unavailable before the first session opens", async () => {
    const { internals, roomState, vaultAdapter, ensureSession } = setUp({
      persistedCrdtEnabled: true,
      ensureSessionError: new Error("socket closed")
    });

    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "modify", path: "Vault Rooms/demo/Projects Demo/Board.md" });

    await vi.waitFor(() => expect(ensureSession).toHaveBeenCalled());
    expect(roomState.pendingCrdtTextPaths).toEqual(["Board.md"]);
    expect(internals.saveSettings).toHaveBeenCalled();
    expect(roomState.files["Board.md"]).toBeUndefined();
  });

  it("still routes to the CRDT lane once visibleRooms is populated and agrees with the persisted flag", () => {
    const { internals, roomState, vaultAdapter, ensureSession } = setUp({ visibleRoomCrdtEnabled: true, persistedCrdtEnabled: true });

    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "modify", path: "Vault Rooms/demo/Projects Demo/Board.md" });

    // The third argument marks whether this is a note that did not exist a moment ago. A "modify" never
    // is, so it must adopt whatever document already holds the path rather than risk forking a renamed
    // duplicate (fifteenth hardware-testing round).
    expect(ensureSession).toHaveBeenCalledWith("room_1", "Board.md", { brandNewNote: false });
    expect(roomState.files["Board.md"]).toBeUndefined();
  });

  it("records a brand-new Markdown note in the durable journal instead of sending crdt_create directly", () => {
    const { internals, vaultAdapter, ensureSession, recordCreate } = setUp({ persistedCrdtEnabled: true });

    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "create", path: "Vault Rooms/demo/Projects Demo/Offline.md" });

    expect(recordCreate).toHaveBeenCalledWith("room_1", "Offline.md");
    expect(ensureSession).not.toHaveBeenCalled();
  });

  it("holds shared bundle notes for CRDT reconciliation and never retries the edit over REST", async () => {
    const { plugin, internals, roomState, vaultAdapter, ensureSession } = setUp({ persistedCrdtEnabled: true, visibleRoomCrdtEnabled: true });
    const path = "Tool.app/Readme.md";
    const vaultPath = `${roomState.mountPath}/${path}`;
    roomState.blockExecutables = true;
    roomState.files[path] = { serverVersion: 1, serverSha256: "s1", localSha256: "s1", dirty: false };
    const push = vi.spyOn(internals.syncEngine, "pushLocalChange");
    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "modify", path: vaultPath });
    vaultAdapter.emit({ type: "modify", path: vaultPath });
    expect(roomState.pendingCrdtTextPaths).toEqual([path]);
    expect(internals.resolveCrdtTarget(vaultPath)).toBeUndefined();
    await internals.reconcilePendingCrdtText("room_1");
    expect(ensureSession).not.toHaveBeenCalled();

    const refreshRoom = vi.fn();
    Object.assign(internals, {
      requireActiveServer: internals.getActiveServer,
      apiFor: () => ({ listRooms: async () => ({ rooms: plugin.visibleRooms }) }),
      scanMountedRoomLocalCollisions: vi.fn(),
      syncSocket: { refreshRoom, onQueuedOperationsChanged: vi.fn() }
    });
    await plugin.refreshRooms({ notify: false });
    expect(refreshRoom).toHaveBeenCalledWith("room_1");
    expect(internals.crdtSessionManager.resumeRoom).toHaveBeenCalledWith("room_1");
    expect(roomState.pendingCrdtTextPaths).toEqual([path]);
    await internals.reconcilePendingCrdtText("room_1", [{ relativePath: path, version: 1, sha256: "s1", deleted: false }]);
    expect(roomState.pendingCrdtTextPaths).toEqual([]);
    expect(ensureSession).toHaveBeenCalledWith("room_1", path, { brandNewNote: false });
    expect(roomState.files[path]?.dirty).toBe(false);
    internals.roomCoordinators.get("room_1")!.retryPending();
    await Promise.resolve();
    await Promise.resolve();
    expect(push).not.toHaveBeenCalled();
  });

  it("keeps a note inside an app bundle out of the CRDT journal in a room that blocks programs", async () => {
    const { internals, roomState, vaultAdapter, ensureSession, forgetLocalDelete, recordCreate, recordRename } = setUp({ persistedCrdtEnabled: true });
    roomState.blockExecutables = true;
    roomState.files["Shared.md"] = { serverVersion: 1, serverSha256: "s1", localSha256: "s1", dirty: false };
    const recordDelete = (internals.crdtOperationJournal as unknown as { recordDelete: ReturnType<typeof vi.fn> }).recordDelete;
    recordDelete.mockResolvedValue({ handled: false, relativePath: "Shared.md" });
    const deleteFile = vi.spyOn((internals.syncEngine as unknown as { api: RelayFileApi }).api, "deleteFile");

    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "create", path: "Vault Rooms/demo/Projects Demo/Tool.app/Readme.md" });
    vaultAdapter.emit({ type: "modify", path: "Vault Rooms/demo/Projects Demo/Tool.app/Readme.md" });
    // A shared note moved into a bundle: no receipt names the moved note, so the old name stays shared.
    vaultAdapter.emit({ type: "rename", path: "Vault Rooms/demo/Projects Demo/Kit.app/Shared.md", oldPath: "Vault Rooms/demo/Projects Demo/Shared.md" });
    // Moved back out: a plain create of an ordinary note.
    vaultAdapter.emit({ type: "rename", path: "Vault Rooms/demo/Projects Demo/Readme.md", oldPath: "Vault Rooms/demo/Projects Demo/Tool.app/Readme.md" });

    expect(recordCreate.mock.calls).toEqual([["room_1", "Readme.md"]]);
    expect(recordRename).not.toHaveBeenCalled();
    expect(recordDelete).toHaveBeenCalledWith("room_1", "Shared.md", []);
    expect(ensureSession).not.toHaveBeenCalled();
    expect(roomState.files["Tool.app/Readme.md"]).toBeUndefined();
    expect(roomState.pendingCrdtOperations ?? []).toEqual([]);
    await vi.waitFor(() => expect(roomState.files["Shared.md"]).toBeUndefined());
    expect(forgetLocalDelete).toHaveBeenCalledWith("room_1", "Shared.md");
    expect(vi.mocked(Notice).mock.calls.at(-1)?.[0]).toContain('"Shared.md" is still shared in this room');
    expect(deleteFile).not.toHaveBeenCalled();
  });

  it("retires the live document of a shared note deleted while the room blocks Markdown", () => {
    const { internals, roomState, vaultAdapter, forgetLocalDelete } = setUp({ persistedCrdtEnabled: true });
    roomState.blockExecutables = true;
    roomState.blockedFileExtensions = ["md"];
    roomState.files["Board.md"] = { serverVersion: 3, serverSha256: "s3", localSha256: "s3", dirty: false };

    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "delete", path: `${roomState.mountPath}/Board.md` });
    // Never shared, so there is no delete to hold and no document to retire.
    vaultAdapter.emit({ type: "delete", path: `${roomState.mountPath}/Local.md` });

    expect(roomState.files["Board.md"]?.localDeleted).toBe(true);
    expect(forgetLocalDelete.mock.calls).toEqual([["room_1", "Board.md"]]);
  });

  it("downloads the note that had the name when the file waiting for that name is deleted", async () => {
    const { internals, roomState, vaultAdapter } = setUp({ persistedCrdtEnabled: true });
    const requestSnapshot = vi.fn();
    Object.assign(internals, { syncSocket: { requestSnapshot, onQueuedOperationsChanged: vi.fn() } });
    internals.crdtOperationJournal.recordDelete.mockResolvedValue({ handled: false, relativePath: "Old.md", nameReleased: true });
    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "delete", path: `${roomState.mountPath}/Taken.md` });
    await vi.waitFor(() => expect(requestSnapshot).toHaveBeenCalledExactlyOnceWith("room_1"));
  });

  it("retries the waiting rename once this device's own delete of that name got through", async () => {
    const { plugin, internals, roomState, vaultAdapter } = setUp({ persistedCrdtEnabled: true });
    plugin.settings.debounceMs = 0;
    const noteRemoteDelete = vi.fn();
    Object.assign(internals.crdtOperationJournal, { noteRemoteDelete });
    internals.crdtOperationJournal.recordDelete.mockResolvedValue({ handled: false, relativePath: "Taken.md" });
    const deleteFile = vi.spyOn((internals.syncEngine as unknown as { api: RelayFileApi }).api, "deleteFile")
      .mockResolvedValue({ ok: true, relativePath: "Taken.md", version: 4 });
    roomState.files["Taken.md"] = { serverVersion: 3, serverSha256: "s3", localSha256: "s3", dirty: false };
    roomState.pendingCrdtOperations = [{ operationId: "r1", kind: "rename", oldRelativePath: "Old.md", relativePath: "Taken.md", queuedAt: "t" }];
    // The renamed note's file is under the name already.
    vaultAdapter.exists = async () => true;
    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "delete", path: `${roomState.mountPath}/Taken.md` });
    await vi.waitFor(() => expect(noteRemoteDelete).toHaveBeenCalledExactlyOnceWith("room_1", "Taken.md"));
    expect(deleteFile).toHaveBeenCalledOnce();
    expect(roomState.files["Taken.md"]).toBeUndefined();
  });

  it("routes to the legacy CAS lane for a non-CRDT room (visibleRooms confirms crdtEnabled: false even though a stale persisted flag says true)", () => {
    const { internals, roomState, vaultAdapter, ensureSession } = setUp({ visibleRoomCrdtEnabled: false, persistedCrdtEnabled: true });

    internals.watchMountedRoom("room_1");
    vaultAdapter.emit({ type: "modify", path: "Vault Rooms/demo/Projects Demo/Board.md" });

    expect(ensureSession).not.toHaveBeenCalled();
    // The freshest network-confirmed visibleRooms entry (crdtEnabled: false) wins over the stale
    // persisted fallback - this file is correctly tracked by the legacy CAS lane instead.
    expect(roomState.files["Board.md"]?.dirty).toBe(true);
  });

  describe("[fourth hardware-testing round] rename short-circuit", () => {
    it("routes an in-room rename to renameSession instead of forgetLocalDelete+ensureSession, and no-ops the paired create", () => {
      const { internals, ensureSession, forgetLocalDelete, renameSession, recordRename } = setUp({ persistedCrdtEnabled: true });

      internals.watchMountedRoom("room_1");
      // FakeVaultAdapter's emit() drives the real (unmocked) fileWatcher.ts, which for an in-room
      // rename fires the synthetic delete-then-create pair with a RenameHint on each.
      (internals.vaultAdapter as unknown as { emit: (event: unknown) => void }).emit({
        type: "rename",
        path: "Vault Rooms/demo/Projects Demo/New.md",
        oldPath: "Vault Rooms/demo/Projects Demo/Old.md"
      });

      expect(recordRename).toHaveBeenCalledWith("room_1", "Old.md", "New.md");
      expect(renameSession).toHaveBeenCalledWith("room_1", "Old.md", "New.md");
      expect(forgetLocalDelete).not.toHaveBeenCalled();
      expect(ensureSession).not.toHaveBeenCalled();
    });

    // Superseded by the sixth-round behavior below: a rejection with no server error code (a transport
    // error, a dropped socket, anything unclassified) is now treated as non-recoverable rather than as
    // license to create a second document at the new path. Forking on *any* failure was the bug - the
    // original document is still alive at the old path, so creating another one duplicates the note.
    it("does not fork a second document when renameSession rejects with no server error code", async () => {
      const rejectingRenameSession = vi.fn().mockRejectedValue(new Error("socket closed"));
      const { internals, ensureSession, forgetLocalDelete, renameSession } = setUp({
        persistedCrdtEnabled: true,
        renameSession: rejectingRenameSession
      });

      internals.watchMountedRoom("room_1");
      (internals.vaultAdapter as unknown as { emit: (event: unknown) => void }).emit({
        type: "rename",
        path: "Vault Rooms/demo/Projects Demo/New.md",
        oldPath: "Vault Rooms/demo/Projects Demo/Old.md"
      });

      await vi.waitFor(() => expect(renameSession).toHaveBeenCalledWith("room_1", "Old.md", "New.md"));
      expect(ensureSession).not.toHaveBeenCalled();
      expect(forgetLocalDelete).not.toHaveBeenCalled();
    });
  });

  // Fifth hardware-testing round (2026-07-24): "A renames a note -> B (and the renamer) get a
  // brand-new file, the old one never goes away". Root cause: in the brief startup window before
  // refreshRooms() resolves, visibleRooms is empty so canPushLocalEdits falls back to false while
  // crdtEnabled falls back to a persisted true. The rename short-circuit used to require
  // canPushLocalEdits, so it was skipped - and the create half then fell through into the ungated
  // isCrdtManagedLocalChange path, firing ensureSession() -> crdt_create at the NEW path while the
  // old file still existed on the server. The fix: recognize BOTH halves of a CRDT rename regardless
  // of canPushLocalEdits (no-op when it can't push), and gate the create/modify ensureSession path by
  // canPushLocalEdits so it can never fork.
  describe("[fifth hardware-testing round] rename must never fork a new file when this device can't push", () => {
    it("does NOT fork via ensureSession when a CRDT rename happens while canPushLocalEdits is false (startup window)", () => {
      const { internals, ensureSession, forgetLocalDelete, renameSession } = setUp({
        persistedCrdtEnabled: true,
        persistedCanPush: false
      });

      internals.watchMountedRoom("room_1");
      (internals.vaultAdapter as unknown as { emit: (event: unknown) => void }).emit({
        type: "rename",
        path: "Vault Rooms/demo/Projects Demo/New.md",
        oldPath: "Vault Rooms/demo/Projects Demo/Old.md"
      });

      // The whole rename is a complete no-op: no crdt_rename is sent (can't push), and crucially the
      // create half never falls through to ensureSession (which would crdt_create a duplicate at the
      // new path). Nothing is pushed on the CAS lane either.
      expect(renameSession).not.toHaveBeenCalled();
      expect(ensureSession).not.toHaveBeenCalled();
      expect(forgetLocalDelete).not.toHaveBeenCalled();
    });

    // Sixth hardware-testing round (2026-07-24): "crdt_rename failed ... A file already exists at the
    // new path" for a name that never existed locally. The fallback used to call ensureSession(newPath)
    // on ANY rejection, which crdt_creates a second document while the original is still alive at the
    // old path - forking the note in two (and, once a stray sat at the target name, making every later
    // rename to it fail FILE_EXISTS forever). Creating is now only correct when the old path genuinely
    // wasn't on the server.
    it("does NOT fork a second document when the rename is rejected FILE_EXISTS", async () => {
      const rejecting = vi.fn().mockRejectedValue(new CrdtRejectedError("FILE_EXISTS", "A file already exists at the new path."));
      const { internals, ensureSession, forgetLocalDelete, renameSession } = setUp({ persistedCrdtEnabled: true, renameSession: rejecting });

      internals.watchMountedRoom("room_1");
      (internals.vaultAdapter as unknown as { emit: (event: unknown) => void }).emit({
        type: "rename",
        path: "Vault Rooms/demo/Projects Demo/New.md",
        oldPath: "Vault Rooms/demo/Projects Demo/Old.md"
      });

      await vi.waitFor(() => expect(renameSession).toHaveBeenCalledWith("room_1", "Old.md", "New.md"));
      // Nothing is created at the new path, and the old session is left intact - the note stays a
      // single document; the next reconnect snapshot reconciles this device.
      expect(ensureSession).not.toHaveBeenCalled();
      expect(forgetLocalDelete).not.toHaveBeenCalled();
    });

    it("does not create a second document when a journal replay rename reports NOT_FOUND", async () => {
      const rejecting = vi.fn().mockRejectedValue(new CrdtRejectedError("NOT_FOUND", "File not found."));
      const { internals, ensureSession, forgetLocalDelete } = setUp({ persistedCrdtEnabled: true, renameSession: rejecting });

      internals.watchMountedRoom("room_1");
      (internals.vaultAdapter as unknown as { emit: (event: unknown) => void }).emit({
        type: "rename",
        path: "Vault Rooms/demo/Projects Demo/New.md",
        oldPath: "Vault Rooms/demo/Projects Demo/Old.md"
      });

      await vi.waitFor(() => expect(rejecting).toHaveBeenCalledWith("room_1", "Old.md", "New.md"));
      expect(ensureSession).not.toHaveBeenCalled();
      expect(forgetLocalDelete).not.toHaveBeenCalled();
    });

    // Ninth hardware-testing round (2026-07-24): a rename the *plugin itself* performed (applying a
    // peer's rename, or adopting a server-assigned name for a colliding new note) fires an ordinary
    // Obsidian vault rename event. Treating it as a user rename pushed a crdt_rename the server could
    // only reject ("A file already exists at the new path"), and that echo is what let a single name
    // collision escalate without bound into `Untitled (a) (b) (a) (b)…` across two devices.
    it("ignores a rename this plugin performed itself, pushing no crdt_rename and forking nothing", () => {
      const { plugin, internals, ensureSession, forgetLocalDelete, renameSession } = setUp({ persistedCrdtEnabled: true });
      (plugin as unknown as { selfInflictedRenames: Set<string> }).selfInflictedRenames.add("room_1 old.md new.md");

      internals.watchMountedRoom("room_1");
      (internals.vaultAdapter as unknown as { emit: (event: unknown) => void }).emit({
        type: "rename",
        path: "Vault Rooms/demo/Projects Demo/New.md",
        oldPath: "Vault Rooms/demo/Projects Demo/Old.md"
      });

      expect(renameSession).not.toHaveBeenCalled();
      expect(ensureSession).not.toHaveBeenCalled();
      expect(forgetLocalDelete).not.toHaveBeenCalled();
      // Consumed, so a later genuine user rename of the same pair is still honored.
      expect((plugin as unknown as { selfInflictedRenames: Set<string> }).selfInflictedRenames.size).toBe(0);
    });

    it("still honors a genuine user rename of the same pair after the self-inflicted one was consumed", () => {
      const { plugin, internals, renameSession } = setUp({ persistedCrdtEnabled: true });
      (plugin as unknown as { selfInflictedRenames: Set<string> }).selfInflictedRenames.add("room_1 old.md new.md");
      internals.watchMountedRoom("room_1");
      const emit = (internals.vaultAdapter as unknown as { emit: (event: unknown) => void }).emit.bind(internals.vaultAdapter);

      const event = { type: "rename", path: "Vault Rooms/demo/Projects Demo/New.md", oldPath: "Vault Rooms/demo/Projects Demo/Old.md" };
      emit(event);
      expect(renameSession).not.toHaveBeenCalled();

      emit(event);
      expect(renameSession).toHaveBeenCalledWith("room_1", "Old.md", "New.md");
    });

    it("does NOT fork via ensureSession for a plain .md create/modify while canPushLocalEdits is false", () => {
      const { internals, ensureSession } = setUp({ persistedCrdtEnabled: true, persistedCanPush: false });

      internals.watchMountedRoom("room_1");
      (internals.vaultAdapter as unknown as { emit: (event: unknown) => void }).emit({
        type: "create",
        path: "Vault Rooms/demo/Projects Demo/Fresh.md"
      });

      // ensureSession allocates an epoch via crdt_create - a server-side write - so it must never run
      // for a room this device can't (yet) push to. It opens later, once canPushLocalEdits resolves.
      expect(ensureSession).not.toHaveBeenCalled();
    });
  });
});
