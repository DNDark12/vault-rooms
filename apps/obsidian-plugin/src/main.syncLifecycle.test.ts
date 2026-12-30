import { beforeEach, describe, expect, it, vi } from "vitest";
import { Notice } from "obsidian";
import * as Y from "yjs";
import { CRDT_TEXT_KEY } from "vault-rooms-relay/embedded-core";
import { CrdtOperationJournal, type CrdtOperationJournalDeps } from "./crdtOperationJournal.js";
import type { CrdtSessionManager } from "./crdtSession.js";
import VaultRoomsPlugin from "./main.js";
import type { EmbeddedServerStatus } from "./serverManager.js";
import type { ServerConnection, VaultRoomsSettings } from "./settings.js";
import { RawBinaryCapability } from "./rawBinaryCapability.js";
import { VaultSyncEngine, type MountedRoomState } from "./syncClient.js";

const socketMocks = vi.hoisted(() => ({
  instances: [] as Array<{
    deps: Record<string, unknown>;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    subscribe: ReturnType<typeof vi.fn>;
  }>
}));
const updateMocks = vi.hoisted(() => ({ notifyIfUpdateAvailable: vi.fn().mockResolvedValue(undefined) }));

vi.mock("obsidian", () => ({
  Notice: vi.fn(),
  Plugin: class Plugin {},
  normalizePath: (path: string) => path,
  requestUrl: vi.fn()
}));
vi.mock("./syncWsClient.js", () => ({
  RoomSyncSocket: class RoomSyncSocket {
    readonly connect = vi.fn();
    readonly disconnect = vi.fn();
    readonly subscribe = vi.fn();
    readonly sendCrdtMessage = vi.fn();

    constructor(_server: unknown, readonly deps: Record<string, unknown>) {
      socketMocks.instances.push(this);
    }
  }
}));
vi.mock("./updateNotice.js", () => updateMocks);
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

const server = (): ServerConnection => ({
  id: "dev_owner",
  baseUrl: "http://127.0.0.1:8787",
  userId: "usr_owner",
  userDisplayName: "Owner",
  deviceId: "dev_owner",
  deviceName: "Owner laptop",
  deviceToken: "token",
  isServerOwner: true,
  status: "active",
  securityMode: "plain",
  appliedRotationIds: []
});

const settings = (active: ServerConnection): VaultRoomsSettings => ({
  servers: [active],
  activeServerId: active.id,
  mountRoot: "Vault Rooms",
  debounceMs: 300,
  mountedRooms: {},
  roomMountPaths: {},
  server: { maxFileBytes: 1024, autoStart: false }
});

beforeEach(() => {
  vi.clearAllMocks();
  socketMocks.instances.length = 0;
});

describe("VaultRoomsPlugin embedded-server sync lifecycle", () => {
  function journalDeletePlugin(options: { guarded: boolean; readFile: ReturnType<typeof vi.fn>; deleteJournalFile?: ReturnType<typeof vi.fn> }) {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    plugin.settings.mountedRooms.r = { roomId: "r", serverId: active.id, mountPath: "Shared", files: {
      "Old.md": { serverVersion: 2, serverSha256: "old", localSha256: "old", dirty: false }
    } };
    const deleteJournalFile = options.deleteJournalFile ?? vi.fn().mockResolvedValue({ ok: true });
    const handleLocalChange = vi.fn();
    const saveSettings = vi.fn();
    Object.assign(plugin, {
      getActiveServer: () => active, apiFor: () => ({ readFile: options.readFile, deleteJournalFile }),
      vaultAdapter: { exists: async () => false }, roomCoordinators: new Map([["r", { handleLocalChange }]]),
      syncSocket: { supportsGuardedJournalDeletes: () => options.guarded, supportsGuardedCrdtContentDeletes: () => false },
      saveSettings
    });
    const internals = plugin as unknown as {
      queueJournalResolvedDelete(roomId: string, path: string, operationId?: string): Promise<void>;
    };
    return { plugin, internals, deleteJournalFile, handleLocalChange, saveSettings };
  }

  it("guards journal deletes with the server's current version, since live edits never update the tracked one", async () => {
    const readFile = vi.fn().mockResolvedValue({ version: 7, sha256: "new" });
    const { internals, deleteJournalFile } = journalDeletePlugin({ guarded: true, readFile });
    await internals.queueJournalResolvedDelete("r", "Old.md", "receipt");
    expect(deleteJournalFile).toHaveBeenCalledWith("r", "Old.md", 7, "receipt");
    // An untracked note still leaves the room instead of being dropped from the queue.
    await internals.queueJournalResolvedDelete("r", "Assigned.md", "receipt");
    expect(deleteJournalFile).toHaveBeenCalledWith("r", "Assigned.md", 7, "receipt");
  });

  it("retries a guarded delete after a live edit moves the version between read and delete", async () => {
    const readFile = vi.fn().mockResolvedValueOnce({ version: 7, sha256: "a" }).mockResolvedValueOnce({ version: 8, sha256: "b" });
    const deleteJournalFile = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "VERSION_CONFLICT" }))
      .mockResolvedValueOnce({ ok: true });
    const { plugin, internals } = journalDeletePlugin({ guarded: true, readFile, deleteJournalFile });
    await internals.queueJournalResolvedDelete("r", "Old.md", "receipt");
    expect(deleteJournalFile).toHaveBeenLastCalledWith("r", "Old.md", 8, "receipt");
    expect(plugin.settings.mountedRooms.r!.files["Old.md"]).toBeUndefined();
  });

  it("holds instead of deleting when the relay cannot verify an older rename receipt", async () => {
    const readFile = vi.fn().mockResolvedValue({ version: 4, sha256: "a" });
    const deleteJournalFile = vi.fn().mockRejectedValue(Object.assign(new Error("unverifiable"), { code: "CRDT_RECEIPT_UNVERIFIABLE" }));
    const { plugin, internals } = journalDeletePlugin({ guarded: true, readFile, deleteJournalFile });
    await expect(internals.queueJournalResolvedDelete("r", "Old.md", "legacy_rename"))
      .rejects.toEqual(expect.objectContaining({ code: "JOURNAL_DELETE_HELD", reason: "unverifiable" }));
    // Never retried without the receipt.
    expect(deleteJournalFile).toHaveBeenCalledTimes(1);
    expect(deleteJournalFile).toHaveBeenCalledWith("r", "Old.md", 4, "legacy_rename");
    expect(plugin.settings.mountedRooms.r!.files["Old.md"]).toBeDefined();
  });

  it("holds the delete when the relay does not accept guarded deletes", async () => {
    const readFile = vi.fn().mockResolvedValue({ version: 9, sha256: "current" });
    const { plugin, internals, deleteJournalFile, handleLocalChange } = journalDeletePlugin({ guarded: false, readFile });
    await expect(internals.queueJournalResolvedDelete("r", "Old.md", "receipt"))
      .rejects.toEqual(expect.objectContaining({ code: "JOURNAL_DELETE_HELD", reason: "relay-upgrade" }));
    // Reading is harmless; only the delete waits for the upgrade.
    expect(readFile).toHaveBeenCalledWith("r", "Old.md");
    expect(deleteJournalFile).not.toHaveBeenCalled();
    expect(handleLocalChange).not.toHaveBeenCalled();
    expect(plugin.settings.mountedRooms.r!.files["Old.md"]).toMatchObject({ serverVersion: 2 });
  });

  it("settles a delete held for a relay upgrade once the note is already gone", async () => {
    const readFile = vi.fn().mockRejectedValue(Object.assign(new Error("deleted"), { code: "FILE_DELETED" }));
    const { plugin, internals, deleteJournalFile } = journalDeletePlugin({ guarded: false, readFile });
    await internals.queueJournalResolvedDelete("r", "Old.md", "receipt");
    expect(deleteJournalFile).not.toHaveBeenCalled();
    expect(plugin.settings.mountedRooms.r!.files["Old.md"]).toBeUndefined();
  });

  function retiringConnection(dispose: ReturnType<typeof vi.fn>) {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    plugin.visibleRooms = [];
    const manager = { dispose };
    const internals = plugin as unknown as {
      crdtSessionManager: typeof manager | null;
      crdtEditorController: { unbindAll: ReturnType<typeof vi.fn> };
      roomWatchers: Map<string, () => void>;
      roomCoordinators: Map<string, unknown>;
      vaultAdapter: { list?: ReturnType<typeof vi.fn> };
      crdtDocStore: Record<string, never>;
      syncSocket: null;
      serverConnectionManager: { apiFor: () => Record<string, never>; rawBinaryCapabilityFor: () => RawBinaryCapability; stopSilently: ReturnType<typeof vi.fn> };
      renderOpenRoomsViews: ReturnType<typeof vi.fn>;
      handleActiveEditorChanged: ReturnType<typeof vi.fn>;
      activeServerIsOwnStoppedServer: () => boolean;
      getActiveServer: () => ServerConnection;
      connectSyncSocket: (options?: { preserveCrdtSessions?: boolean }) => Promise<void>;
      resetSessionState: ReturnType<typeof vi.fn>;
      saveSettings: ReturnType<typeof vi.fn>;
      refreshRooms: ReturnType<typeof vi.fn>;
      refreshTeams: ReturnType<typeof vi.fn>;
    };
    internals.crdtSessionManager = manager;
    internals.crdtEditorController = { unbindAll: vi.fn() };
    internals.roomWatchers = new Map();
    internals.roomCoordinators = new Map();
    internals.vaultAdapter = {};
    internals.crdtDocStore = {};
    internals.syncSocket = null;
    internals.serverConnectionManager = { apiFor: () => ({}), rawBinaryCapabilityFor: () => new RawBinaryCapability("test-server"), stopSilently: vi.fn().mockResolvedValue(undefined) };
    internals.renderOpenRoomsViews = vi.fn();
    internals.handleActiveEditorChanged = vi.fn();
    internals.activeServerIsOwnStoppedServer = () => false;
    internals.getActiveServer = () => active;
    internals.resetSessionState = vi.fn();
    internals.saveSettings = vi.fn().mockResolvedValue(undefined);
    internals.refreshRooms = vi.fn().mockResolvedValue(undefined);
    internals.refreshTeams = vi.fn().mockResolvedValue(undefined);
    return { plugin, internals, manager, active };
  }

  it("awaits manager persistence before replacing it or unbinding all editors", async () => {
    let finish!: () => void;
    const { internals, manager } = retiringConnection(vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })));
    const connecting = Promise.resolve(internals.connectSyncSocket());
    expect(internals.crdtSessionManager).toBe(manager);
    expect(internals.crdtEditorController.unbindAll).not.toHaveBeenCalled();
    expect(socketMocks.instances).toHaveLength(0);
    finish();
    await connecting;
    expect(internals.crdtSessionManager).not.toBe(manager);
    expect(socketMocks.instances).toHaveLength(1);
  });

  it.each([false, true])("detects edits on the inactive server before subscribing (live editing %s)", async (crdtEnabled) => {
    const { plugin, internals, active } = retiringConnection(vi.fn().mockResolvedValue(undefined));
    const oldHash = await VaultSyncEngine.sha256("last synchronized");
    const relativePath = crdtEnabled ? "draft.md" : "draft.txt";
    const entry = { serverVersion: 1, serverSha256: oldHash, localSha256: oldHash, dirty: false };
    const returning: MountedRoomState = { roomId: "r", serverId: active.id, mountPath: "Shared", crdtEnabled, canPushLocalEdits: true, files: { [relativePath]: { ...entry } } };
    const other = { roomId: "other", serverId: "other-server", mountPath: "Other", crdtEnabled, canPushLocalEdits: true, files: { [relativePath]: { ...entry } } };
    plugin.settings.mountedRooms = { r: returning, other };
    const read = vi.fn(async () => "saved while another server was active");
    internals.vaultAdapter = { list: vi.fn().mockResolvedValue([`Shared/${relativePath}`]) };
    Object.assign(internals.vaultAdapter, { read, exists: vi.fn().mockResolvedValue(true), onChange: vi.fn(() => () => undefined) });
    Object.assign(internals, { app: { vault: { configDir: ".obsidian" } } });
    await internals.connectSyncSocket();
    expect(returning.files[relativePath]?.dirty).toBe(!crdtEnabled);
    if (crdtEnabled) expect(returning.pendingCrdtTextPaths).toEqual([relativePath]);
    expect(other.files[relativePath]).toEqual(entry);
    expect(read).toHaveBeenCalledExactlyOnceWith(`Shared/${relativePath}`);
    expect(socketMocks.instances[0]?.subscribe).toHaveBeenCalledExactlyOnceWith("r");
  });

  it("discovers local disk collisions before a reconnect can bind editors or subscribe", async () => {
    const { plugin, internals, active } = retiringConnection(vi.fn().mockResolvedValue(undefined));
    plugin.settings.mountedRooms.r = { roomId: "r", serverId: active.id, mountPath: "Shared", files: {} };
    const list = vi.fn().mockResolvedValue(["Shared/Board.md", "Shared/board.md"]);
    internals.vaultAdapter = { list };
    Object.assign(internals.vaultAdapter, { exists: vi.fn().mockResolvedValue(true) });
    const order: string[] = [];
    list.mockImplementation(async () => { order.push("scan"); return ["Shared/Board.md", "Shared/board.md"]; });
    internals.handleActiveEditorChanged = vi.fn(() => order.push("bind"));
    (plugin as unknown as { watchMountedRoom: () => void }).watchMountedRoom = vi.fn();
    await internals.connectSyncSocket();
    expect(plugin.settings.mountedRooms.r.pathLocalCollisionKeys).toEqual(["board.md"]);
    expect(order.indexOf("scan")).toBeLessThan(order.indexOf("bind"));
    expect(internals.saveSettings).toHaveBeenCalledOnce();
  });

  it("retains the previous manager and server selection when final persistence fails", async () => {
    const error = new Error("final cache write failed");
    const failed = Promise.reject(error);
    void failed.catch(() => undefined);
    const { plugin, internals, manager, active } = retiringConnection(vi.fn(() => failed));
    const disconnect = vi.fn();
    Object.assign(internals, { syncState: "connected", syncSocket: { disconnect } });
    plugin.settings.servers.push({ ...active, id: "other" });
    await expect(plugin.activateServer("other")).rejects.toThrow("final cache write failed");
    expect(plugin.settings.activeServerId).toBe(active.id);
    expect(internals.crdtSessionManager).toBe(manager);
    expect(internals.saveSettings).not.toHaveBeenCalled();
    expect(socketMocks.instances).toHaveLength(0);
    expect(plugin.getSyncState()).toBe("offline");
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("retries a failed retirement before a same-server preservation reconnect", async () => {
    const dispose = vi.fn().mockRejectedValueOnce(new Error("cache write failed")).mockResolvedValue(undefined);
    const { plugin, internals, manager, active } = retiringConnection(dispose);
    plugin.settings.servers.push({ ...active, id: "other" });
    await expect(plugin.activateServer("other")).rejects.toThrow("cache write failed");
    await internals.connectSyncSocket({ preserveCrdtSessions: true });
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(socketMocks.instances[0]?.deps.crdt).not.toBe(manager);
  });

  it("reports a failed non-awaiting unload save and retains its manager", async () => {
    const error = new Error("unload cache write failed");
    const failed = Promise.reject(error);
    void failed.catch(() => undefined);
    const { plugin, internals, manager } = retiringConnection(vi.fn(() => failed));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    plugin.onunload();
    await vi.waitFor(() => expect(Notice).toHaveBeenCalledWith(expect.stringContaining("unload cache write failed"), 10000));
    expect(internals.crdtSessionManager).toBe(manager);
    vi.mocked(console.error).mockRestore();
  });

  it("initializes local sync lifecycle after layout ready even while the own relay is stopped", async () => {
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    const connectSyncSocket = vi.fn();
    const refreshRooms = vi.fn().mockResolvedValue(undefined);
    const internals = plugin as unknown as {
      connectSyncSocket: typeof connectSyncSocket;
      refreshRooms: typeof refreshRooms;
      initializeSyncAfterLayoutReady: () => Promise<void>;
    };
    internals.connectSyncSocket = connectSyncSocket;
    internals.refreshRooms = refreshRooms;
    (plugin as unknown as { manifest: { version: string } }).manifest = { version: "0.2.5" };

    await internals.initializeSyncAfterLayoutReady();

    expect(connectSyncSocket).toHaveBeenCalledOnce();
    expect(refreshRooms).toHaveBeenCalledWith({ notify: false });
    expect(updateMocks.notifyIfUpdateAvailable).toHaveBeenCalledOnce();
    expect(updateMocks.notifyIfUpdateAvailable).toHaveBeenCalledWith("0.2.5");
  });

  it("asks for a CRDT-preserving reconnect when the same embedded server starts again", async () => {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    const connectSyncSocket = vi.fn();
    const internals = plugin as unknown as {
      serverConnectionManager: { startEmbeddedServer: () => Promise<EmbeddedServerStatus>; rawBinaryCapabilityFor: () => RawBinaryCapability };
      getActiveServer: () => ServerConnection;
      connectSyncSocket: (options?: { preserveCrdtSessions?: boolean }) => void;
      refreshTeams: () => Promise<void>;
      refreshRooms: () => Promise<void>;
      renderOpenRoomsViews: () => void;
    };
    internals.serverConnectionManager = {
      startEmbeddedServer: vi.fn(async () => ({ running: true, localUrl: active.baseUrl }) as EmbeddedServerStatus),
      rawBinaryCapabilityFor: () => new RawBinaryCapability("test-server")
    };
    internals.getActiveServer = () => active;
    internals.connectSyncSocket = connectSyncSocket;
    internals.refreshTeams = vi.fn(async () => undefined);
    internals.refreshRooms = vi.fn(async () => undefined);
    internals.renderOpenRoomsViews = vi.fn();

    await plugin.startEmbeddedServer();

    expect(connectSyncSocket).toHaveBeenCalledWith({ preserveCrdtSessions: true });
  });

  it.each([false, true])("moves a colliding committed receipt path before handing its content to CAS (another file has it: %s)", async (taken) => {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    plugin.settings.mountedRooms.room_1 = {
      roomId: "room_1",
      serverId: active.id,
      mountPath: "Shared",
      files: {},
      crdtEnabled: false,
      canPushLocalEdits: true
    };
    const rename = vi.fn().mockResolvedValue(true);
    const handleLocalChange = vi.fn();
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    const relayText = "the acknowledged note";
    const relayHash = await VaultSyncEngine.sha256(relayText);
    const internals = plugin as unknown as {
      selfInflictedRenames: Set<string>;
      vaultAdapter: { rename: typeof rename; exists: (path: string) => Promise<boolean>; read: () => Promise<string> };
      roomCoordinators: Map<string, { handleLocalChange: typeof handleLocalChange }>;
      getActiveServer: () => ServerConnection;
      apiFor: () => { readFile: () => Promise<{ version: number; sha256: string }> };
      saveSettings: typeof saveSettings;
      convertJournalOperationToCas: (
        roomId: string,
        operation: { operationId: string; kind: "create"; relativePath: string; queuedAt: string },
        outcome: { committed: boolean; relativePath: string }
      ) => Promise<void>;
    };
    internals.selfInflictedRenames = new Set();
    internals.vaultAdapter = { rename, exists: async (path) => path === "Shared/Note.md" || (taken && path === "Shared/Note 1.md"), read: async () => relayText };
    internals.roomCoordinators = new Map([["room_1", { handleLocalChange }]]);
    internals.getActiveServer = () => active;
    internals.apiFor = () => ({ readFile: async () => ({ version: 4, sha256: relayHash }) });
    internals.saveSettings = saveSettings;

    await internals.convertJournalOperationToCas(
      "room_1",
      {
        operationId: "op_create",
        kind: "create",
        relativePath: "Note.md",
        queuedAt: "2026-08-03T00:00:00.000Z"
      },
      { committed: true, relativePath: "Note 1.md" }
    );

    if (taken) {
      expect(rename).not.toHaveBeenCalled();
      expect(handleLocalChange).toHaveBeenCalledWith("create", "Note.md");
    } else {
      expect(rename).toHaveBeenCalledWith("Shared/Note.md", "Shared/Note 1.md", undefined);
      expect(handleLocalChange).not.toHaveBeenCalledWith("create", "Note.md");
    }
    expect(handleLocalChange).toHaveBeenCalledWith("modify", "Note 1.md");
    expect(plugin.settings.mountedRooms.room_1?.files["Note 1.md"]).toEqual(
      expect.objectContaining({ serverVersion: 4, serverSha256: relayHash })
    );
    expect(saveSettings).toHaveBeenCalledOnce();
  });

  it.each(["before", "during"])("leaves the file alone that took the name of a new note deleted %s its conversion to CAS", async (when) => {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    const room = plugin.settings.mountedRooms.room_1 = {
      roomId: "room_1", serverId: active.id, mountPath: "Shared", files: {}, crdtEnabled: true, canPushLocalEdits: true
    } as MountedRoomState;
    const files = new Map([["Shared/Note.md", "original"]]);
    const replace = async () => {
      files.delete("Shared/Note.md");
      await journal.recordDelete("room_1", "Note.md");
      files.set("Shared/Note.md", "replacement");
      await journal.recordCreate("room_1", "Note.md");
    };
    const changes: unknown[][] = [];
    const deleted: string[] = [];
    Object.assign(plugin, {
      selfInflictedRenames: new Set(),
      crdtSessionManager: null,
      syncSocket: { supportsGuardedJournalDeletes: () => true, supportsGuardedCrdtContentDeletes: () => false },
      roomCoordinators: new Map([["room_1", { handleLocalChange: (...change: unknown[]) => changes.push(change) }]]),
      getActiveServer: () => active,
      saveSettings: async () => undefined,
      apiFor: () => ({
        readFile: async () => ({ version: 1, sha256: await VaultSyncEngine.sha256("") }),
        deleteJournalFile: async (_roomId: string, relativePath: string) => { deleted.push(relativePath); }
      }),
      vaultAdapter: {
        exists: async (path: string) => files.has(path),
        rename: async (from: string, to: string, isCurrent?: () => boolean) => {
          if (when === "during" && !deleted.length && files.get(from) === "original") await replace();
          if (isCurrent?.() === false) return false;
          files.set(to, files.get(from)!);
          return files.delete(from);
        }
      }
    });
    const errors: string[] = [];
    const internals = plugin as unknown as { convertJournalOperationToCas: CrdtOperationJournalDeps["convertToCas"]; queueJournalResolvedDelete: CrdtOperationJournalDeps["queueDelete"] };
    const journal: CrdtOperationJournal = new CrdtOperationJournal({
      getRoom: () => room, canReplay: () => true, persist: async () => undefined,
      pathExists: async (_roomId, relativePath) => files.has(`Shared/${relativePath}`),
      create: async () => { throw new Error("The connection was lost."); },
      resolveCreate: async () => ({ relativePath: "Note (B).md" }),
      convertToCas: (...args) => internals.convertJournalOperationToCas(...args),
      onReplayError: (_roomId, _operation, error) => { errors.push(error.message); }
    } as Partial<CrdtOperationJournalDeps> as CrdtOperationJournalDeps);
    journal.markSnapshotReady("room_1", true);
    await journal.recordCreate("room_1", "Note.md");
    await journal.drain("room_1");
    journal.markDisconnected();
    if (when === "before") await replace();
    errors.length = 0;
    room.crdtEnabled = false;
    journal.markSnapshotReady("room_1", true);
    await journal.drain("room_1");
    await journal.drain("room_1");
    expect([...files]).toEqual([["Shared/Note.md", "replacement"]]);
    expect(deleted).toEqual(["Note (B).md"]);
    expect(changes).toEqual([["create", "Note.md", undefined]]);
    expect([room.pendingCrdtOperations, errors]).toEqual([[], []]);
  });

  it("leaves no mark of its own rename when the file has moved already", async () => {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    plugin.settings.mountedRooms.room_1 = { roomId: "room_1", serverId: active.id, mountPath: "Shared", files: {}, crdtEnabled: true };
    const rename = vi.fn().mockResolvedValue(true);
    const files = new Set(["Shared/New.md"]);
    const internals = plugin as unknown as {
      selfInflictedRenames: Set<string>;
      vaultAdapter: { rename: typeof rename; exists: (path: string) => Promise<boolean> };
      syncEngine: { keepFileInTheWay: (room: unknown, relativePath: string, deviceName: string) => Promise<void> };
      renameCrdtDiskFile: (roomId: string, oldRelativePath: string, newRelativePath: string, copyName?: string, isCurrent?: () => boolean) => Promise<boolean>;
    };
    internals.selfInflictedRenames = new Set();
    internals.vaultAdapter = { rename, exists: async (path) => files.has(path) };
    const keepFileInTheWay = vi.fn(async (_room: unknown, relativePath: string) => { files.delete(`Shared/${relativePath}`); });
    internals.syncEngine = { keepFileInTheWay };

    expect(await internals.renameCrdtDiskFile("room_1", "Old.md", "New.md")).toBe(false);
    files.add("Shared/Old.md");
    expect(await internals.renameCrdtDiskFile("room_1", "Old.md", "New.md")).toBe(false);
    // The file at the old name is another one by now, so the new name stays with the file that has it.
    expect(await internals.renameCrdtDiskFile("room_1", "Old.md", "New.md", "Laptop", () => false)).toBe(false);
    expect(internals.selfInflictedRenames.size).toBe(0);
    expect(rename).not.toHaveBeenCalled();

    expect(keepFileInTheWay).not.toHaveBeenCalled();
    rename.mockResolvedValueOnce(false);
    expect(await internals.renameCrdtDiskFile("room_1", "Old.md", "Other.md")).toBe(false);
    expect(internals.selfInflictedRenames.size).toBe(0);
    rename.mockClear();

    expect(await internals.renameCrdtDiskFile("room_1", "Old.md", "New.md", "Laptop")).toBe(true);
    expect(keepFileInTheWay).toHaveBeenCalledWith(plugin.settings.mountedRooms.room_1, "New.md", "Laptop");
    expect(internals.selfInflictedRenames.size).toBe(1);
    expect(rename).toHaveBeenCalledOnce();
  });

  it("converts an uncommitted offline rename using the original tracked baseline for the delete", async () => {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    plugin.settings.mountedRooms.room_1 = {
      roomId: "room_1",
      serverId: active.id,
      mountPath: "Shared",
      files: { "Old.md": { serverVersion: 3, serverSha256: "old-sha", localSha256: "old-sha", dirty: false } },
      crdtEnabled: false,
      canPushLocalEdits: true
    };
    const changes: Array<[string, string]> = [];
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    const internals = plugin as unknown as {
      roomCoordinators: Map<string, { handleLocalChange: (kind: string, path: string) => void }>;
      getActiveServer: () => ServerConnection;
      apiFor: () => { readFile: (_roomId: string, path: string) => Promise<{ version: number; sha256: string }> };
      saveSettings: typeof saveSettings;
      convertJournalOperationToCas: (
        roomId: string,
        operation: { operationId: string; kind: "rename"; oldRelativePath: string; relativePath: string; queuedAt: string },
        outcome: { committed: boolean; relativePath: string }
      ) => Promise<void>;
    };
    internals.roomCoordinators = new Map([["room_1", {
      handleLocalChange: (kind, path) => changes.push([kind, path])
    }]]);
    internals.getActiveServer = () => active;
    const readFile = vi.fn().mockResolvedValue({ version: 5, sha256: "replacement-sha" });
    internals.apiFor = () => ({ readFile });
    internals.saveSettings = saveSettings;

    await internals.convertJournalOperationToCas(
      "room_1",
      {
        operationId: "op_rename",
        kind: "rename",
        oldRelativePath: "Old.md",
        relativePath: "Final.md",
        queuedAt: "2026-08-03T00:00:00.000Z"
      },
      { committed: false, relativePath: "Final.md" }
    );

    expect(readFile).not.toHaveBeenCalled();
    expect(changes).toEqual([["delete", "Old.md"], ["create", "Final.md"]]);
    expect(plugin.settings.mountedRooms.room_1?.files["Old.md"]).toEqual(
      expect.objectContaining({ serverVersion: 3, serverSha256: "old-sha" })
    );
    expect(saveSettings).toHaveBeenCalledOnce();
  });

  it("deletes the note under its old name, document included, when its refused rename was deleted too", async () => {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    plugin.settings.mountedRooms.room_1 = {
      roomId: "room_1", serverId: active.id, mountPath: "Shared", crdtEnabled: true, canPushLocalEdits: true,
      files: { "Old.md": { serverVersion: 3, serverSha256: "old-sha", localSha256: "old-sha", dirty: false } }
    };
    const steps: string[] = [];
    Object.assign(plugin, {
      roomCoordinators: new Map([["room_1", { handleLocalChange: (kind: string, path: string) => steps.push(`${kind} ${path}`) }]]),
      crdtSessionManager: { forgetLocalDelete: async (_roomId: string, path: string) => { steps.push(`forget ${path}`); } },
      getActiveServer: () => active,
      saveSettings: vi.fn().mockResolvedValue(undefined)
    });
    await (plugin as unknown as { convertJournalOperationToCas: (roomId: string, operation: object, outcome: object) => Promise<void> })
      .convertJournalOperationToCas("room_1", {
        operationId: "op_rename", kind: "rename", oldRelativePath: "Old.md", relativePath: "Taken.md", queuedAt: "t", deleteAfterAck: true
      }, { committed: false, relativePath: "Taken.md" });
    expect(steps).toEqual(["forget Old.md", "delete Old.md"]);
  });

  it("replaces only the socket while retaining the live Y.Doc manager, editor bindings, and watchers", async () => {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    plugin.visibleRooms = [];

    const previousSocket = { disconnect: vi.fn() };
    const manager = { dispose: vi.fn() };
    const unbindAll = vi.fn();
    const unsubscribeWatcher = vi.fn();
    const existingSyncEngine = { marker: "same-server-engine" };
    const internals = plugin as unknown as {
      syncSocket: typeof previousSocket | null;
      syncState: string;
      syncEngine: unknown;
      crdtSessionManager: typeof manager | null;
      crdtEditorController: { unbindAll: () => void };
      roomWatchers: Map<string, () => void>;
      roomCoordinators: Map<string, unknown>;
      serverConnectionManager: { apiFor: () => Record<string, never>; rawBinaryCapabilityFor: () => RawBinaryCapability };
      getActiveServer: () => ServerConnection;
      activeServerIsOwnStoppedServer: () => boolean;
      handleActiveEditorChanged: () => void;
      renderOpenRoomsViews: () => void;
      connectSyncSocket: (options?: { preserveCrdtSessions?: boolean }) => Promise<void>;
    };
    internals.syncSocket = previousSocket;
    internals.syncState = "offline";
    internals.syncEngine = existingSyncEngine;
    internals.crdtSessionManager = manager;
    internals.crdtEditorController = { unbindAll };
    internals.roomWatchers = new Map([["room_1", unsubscribeWatcher]]);
    internals.roomCoordinators = new Map();
    internals.serverConnectionManager = { apiFor: () => ({}), rawBinaryCapabilityFor: () => new RawBinaryCapability("test-server") };
    internals.getActiveServer = () => active;
    internals.activeServerIsOwnStoppedServer = () => false;
    internals.handleActiveEditorChanged = vi.fn();
    internals.renderOpenRoomsViews = vi.fn();

    await internals.connectSyncSocket({ preserveCrdtSessions: true });

    expect(previousSocket.disconnect).toHaveBeenCalledOnce();
    expect(manager.dispose).not.toHaveBeenCalled();
    expect(unbindAll).not.toHaveBeenCalled();
    expect(unsubscribeWatcher).not.toHaveBeenCalled();
    expect(internals.syncEngine).toBe(existingSyncEngine);
    expect(socketMocks.instances).toHaveLength(1);
    expect(socketMocks.instances[0]?.deps.crdt).toBe(manager);
    expect(socketMocks.instances[0]?.connect).toHaveBeenCalledOnce();
  });

  it("reports a dropped CRDT send when hosting is paused instead of leaving create requests pending", async () => {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    plugin.visibleRooms = [];
    const internals = plugin as unknown as {
      syncSocket: { disconnect: () => void } | null;
      syncState: string;
      syncEngine: unknown;
      crdtDocStore: unknown;
      crdtSessionManager: unknown;
      crdtEditorController: { unbindAll: () => void };
      roomWatchers: Map<string, () => void>;
      roomCoordinators: Map<string, unknown>;
      vaultAdapter: Record<string, never>;
      serverConnectionManager: { apiFor: () => Record<string, never>; rawBinaryCapabilityFor: () => RawBinaryCapability };
      getActiveServer: () => ServerConnection;
      activeServerIsOwnStoppedServer: () => boolean;
      handleActiveEditorChanged: () => void;
      renderOpenRoomsViews: () => void;
      disconnectSyncSocket: () => void;
      connectSyncSocket: () => Promise<void>;
    };
    internals.syncSocket = null;
    internals.syncState = "offline";
    internals.syncEngine = {};
    internals.crdtDocStore = {};
    internals.crdtSessionManager = null;
    internals.crdtEditorController = { unbindAll: vi.fn() };
    internals.roomWatchers = new Map();
    internals.roomCoordinators = new Map();
    internals.vaultAdapter = {};
    internals.serverConnectionManager = { apiFor: () => ({}), rawBinaryCapabilityFor: () => new RawBinaryCapability("test-server") };
    internals.getActiveServer = () => active;
    internals.activeServerIsOwnStoppedServer = () => false;
    internals.handleActiveEditorChanged = vi.fn();
    internals.renderOpenRoomsViews = vi.fn();

    await internals.connectSyncSocket();
    const manager = socketMocks.instances[0]?.deps.crdt as {
      deps: { send: (message: Record<string, unknown>) => boolean | void };
    };
    internals.disconnectSyncSocket();

    expect(manager.deps.send({ type: "crdt_create" })).toBe(false);
  });
});


describe("owner path collision integration", () => {
  it("lists collision groups and refreshes the mounted snapshot after a stable-ID rename", async () => {
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.settings = settings(active);
    plugin.settings.mountedRooms.r = { roomId: "r", serverId: active.id, mountPath: "Room", files: {} };
    const listPathCollisions = vi.fn(async () => ({ groups: [{ pathKey: "note.md", files: [] }] }));
    const renameRoomFile = vi.fn(async () => ({ ok: true, fileId: "f", oldRelativePath: "Note.md", relativePath: "Recovered.md", epoch: 0, version: 8 }));
    const refreshRoom = vi.fn();
    const internals = plugin as unknown as { requireActiveServer(): ServerConnection; apiFor(): unknown; syncSocket: unknown };
    internals.requireActiveServer = () => active;
    internals.apiFor = () => ({ listPathCollisions, renameRoomFile });
    internals.syncSocket = { refreshRoom };
    expect(await plugin.listRoomPathCollisions("r")).toEqual([{ pathKey: "note.md", files: [] }]);
    await plugin.renameRoomFile("r", { fileId: "f", relativePath: "Recovered.md" });
    expect(renameRoomFile).toHaveBeenCalledWith("r", { fileId: "f", relativePath: "Recovered.md" });
    expect(refreshRoom).toHaveBeenCalledWith("r");
  });
});

describe("pending CRDT edits after a room policy change", () => {
  it("preserves a tracked cold Markdown edit when the room removes md from the block list", async () => {
    (globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.visibleRooms = [];
    plugin.settings = settings(active);
    const text = "held unsynced local edit";
    const disk = new Map([["Room/Note.md", text]]);
    plugin.settings.mountedRooms.r = {
      roomId: "r", serverId: active.id, mountPath: "Room", crdtEnabled: true, canPushLocalEdits: true,
      blockExecutables: true, blockedFileExtensions: ["md"], pendingCrdtTextPaths: ["Note.md"],
      files: { "Note.md": { serverVersion: 1, serverSha256: "previous", localSha256: "previous", dirty: false } }
    };
    Object.assign(plugin, {
      syncSocket: null, syncState: "offline", crdtSessionManager: null,
      crdtDocStore: { loadDocument: async () => null, save: async () => undefined, withRoomAccess: async (_id: string, cb: () => unknown) => cb() },
      crdtEditorController: { unbindAll: vi.fn(), unbindTarget: vi.fn(), capturePendingTyping: async () => false },
      crdtOperationJournal: { isPathProtected: () => false, markDisconnected: vi.fn() },
      roomWatchers: new Map(), roomCoordinators: new Map(),
      vaultAdapter: {
        list: async () => [...disk.keys()], exists: async (path: string) => disk.has(path),
        read: async (path: string) => disk.get(path),
        write: async (path: string, value: string) => { disk.set(path, value); }
      },
      serverConnectionManager: { apiFor: () => ({}), rawBinaryCapabilityFor: () => new RawBinaryCapability("test-server") },
      getActiveServer: () => active, activeServerIsOwnStoppedServer: () => false,
      handleActiveEditorChanged: vi.fn(), renderOpenRoomsViews: vi.fn(), watchMountedRoom: vi.fn(),
      saveSettings: vi.fn().mockResolvedValue(undefined)
    });
    const internals = plugin as unknown as {
      connectSyncSocket(): Promise<void>;
      applyRoomFilePolicy(roomId: string, blockExecutables: boolean, extensions: string[]): void;
    };
    await internals.connectSyncSocket();
    const manager = socketMocks.instances[0]!.deps.crdt as CrdtSessionManager;
    const sock = socketMocks.instances[0] as typeof socketMocks.instances[number] & {
      refreshRoom: () => void;
      sendCrdtMessage: ReturnType<typeof vi.fn>;
    };
    sock.refreshRoom = vi.fn();
    sock.sendCrdtMessage.mockReturnValue(true);
    internals.applyRoomFilePolicy("r", true, []);
    await manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0 }]);
    const session = await manager.ensureSession("r", "Note.md");
    const step1 = sock.sendCrdtMessage.mock.calls.find(([message]) => message.type === "crdt_sync_step1")?.[0];
    const remote = new Y.Doc();
    remote.getText(CRDT_TEXT_KEY).insert(0, "relay original");
    await manager.handleServerMessage({
      type: "crdt_sync_step2", requestId: step1!.requestId, roomId: "r", relativePath: "Note.md",
      epoch: 0, update: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64")
    });
    await session.initialSync;
    try {
      expect([...disk.values()]).toContain(text);
    } finally {
      await manager.dispose();
      remote.destroy();
    }
  });
});

describe("a Markdown delete waiting to reach the relay", () => {
  it("keeps a teammate's live edit from reopening the note until the delete settles", async () => {
    (globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;
    const active = server();
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    plugin.visibleRooms = [];
    plugin.settings = settings(active);
    plugin.settings.mountedRooms.r = {
      roomId: "r", serverId: active.id, mountPath: "Room", crdtEnabled: true, canPushLocalEdits: true,
      files: { "Note.md": { serverVersion: 1, serverSha256: "previous", localSha256: "previous", dirty: false, localDeleted: true } }
    };
    Object.assign(plugin, {
      syncSocket: null, syncState: "offline", crdtSessionManager: null,
      crdtDocStore: { loadDocument: async () => null, save: async () => undefined, withRoomAccess: async (_id: string, cb: () => unknown) => cb() },
      crdtEditorController: { unbindAll: vi.fn(), unbindTarget: vi.fn(), capturePendingTyping: async () => false },
      crdtOperationJournal: { isPathProtected: () => false, markDisconnected: vi.fn() },
      roomWatchers: new Map(), roomCoordinators: new Map(),
      vaultAdapter: { list: async () => [], exists: async () => false, read: async () => "", write: async () => undefined },
      serverConnectionManager: { apiFor: () => ({}), rawBinaryCapabilityFor: () => new RawBinaryCapability("test-server") },
      getActiveServer: () => active, activeServerIsOwnStoppedServer: () => false,
      handleActiveEditorChanged: vi.fn(), renderOpenRoomsViews: vi.fn(), watchMountedRoom: vi.fn(),
      saveSettings: vi.fn().mockResolvedValue(undefined)
    });
    await (plugin as unknown as { connectSyncSocket(): Promise<void> }).connectSyncSocket();
    const manager = socketMocks.instances[0]!.deps.crdt as CrdtSessionManager;
    (socketMocks.instances[0] as unknown as { sendCrdtMessage: ReturnType<typeof vi.fn> }).sendCrdtMessage.mockReturnValue(true);
    await manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0 }]);
    const remote = new Y.Doc();
    remote.getText(CRDT_TEXT_KEY).insert(0, "teammate edit");
    const edit = {
      type: "remote_crdt_update" as const, roomId: "r", relativePath: "Note.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64"), updatedBy: { userId: "usr_peer", displayName: "Peer" }
    };
    try {
      await manager.handleServerMessage(edit);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(manager.isSessionOpen("r", "Note.md")).toBe(false);
      // The relay refused the delete and dropped tracking: the next edit brings the note back.
      delete plugin.settings.mountedRooms.r!.files["Note.md"];
      await manager.handleServerMessage(edit);
      await vi.waitFor(() => expect(manager.isSessionOpen("r", "Note.md")).toBe(true));
    } finally {
      await manager.dispose();
      remote.destroy();
    }
  });
});

describe("ordinary Markdown deletes and the relay's capabilities", () => {
  it("lets the sync engine check the current socket for guarded deletes", () => {
    const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
    const support = (plugin as unknown as { relayDeleteSupport(): { guardedDeletes(): boolean } }).relayDeleteSupport();
    // No socket yet: treat the relay as one that cannot check the delete.
    expect(support.guardedDeletes()).toBe(false);
    let guarded = false;
    Object.assign(plugin, { syncSocket: { supportsGuardedMarkdownDeletes: () => guarded, supportsGuardedCrdtContentDeletes: () => false } });
    expect(support.guardedDeletes()).toBe(false);
    guarded = true;
    expect(support.guardedDeletes()).toBe(true);
  });
});
