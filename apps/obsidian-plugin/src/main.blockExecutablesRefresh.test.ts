import { describe, expect, it, vi } from "vitest";
import VaultRoomsPlugin from "./main.js";
import type { RoomSummary } from "./apiClient.js";
import { RoomPushCoordinator } from "./pushCoordinator.js";
import { isRoomBlockedFileType, VaultSyncEngine, type MountedRoomState, type VaultAdapter } from "./syncClient.js";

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

type RefreshInternals = {
  settings: { mountedRooms: Record<string, MountedRoomState> };
  visibleRooms: RoomSummary[];
  roomCoordinators: Map<string, { retryPending: () => void }>;
  saveSettings: () => Promise<void>;
  persistRoomFlagsForMountedRooms: () => Promise<void>;
  applyRoomFilePolicy: (roomId: string, blockExecutables: boolean, blockedFileExtensions?: string[]) => void;
  syncSocket: { refreshRoom: (roomId: string) => void };
  renderOpenRoomsViews: () => void;
  crdtOperationJournal: { resume: (roomId: string) => void };
  crdtSessionManager?: { resumeRoom: (roomId: string) => Promise<void> };
};

function setUp(persistedBlock: boolean, relayBlock: boolean) {
  const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
  const internals = plugin as unknown as RefreshInternals;
  const roomState: MountedRoomState = {
    roomId: "room_1", serverId: "server_1", mountPath: "Shared", files: {}, crdtEnabled: false,
    canPushLocalEdits: true, blockExecutables: persistedBlock
  };
  internals.settings = { mountedRooms: { room_1: roomState } };
  internals.visibleRooms = [{
    id: "room_1", name: "Shared", type: "folder", sourcePath: "Shared", mountName: "Shared", ownerUserId: "usr_owner",
    conflictPolicy: "keep_both", permissions: ["file:read", "file:write", "sync:push"], capabilities: [], crdtEnabled: false,
    storedBytes: 0, blockExecutables: relayBlock
  }];
  const retryPending = vi.fn();
  internals.roomCoordinators = new Map([["room_1", { retryPending }]]);
  internals.saveSettings = vi.fn().mockResolvedValue(undefined);
  return { internals, roomState, retryPending };
}

describe("room refresh when Block programs and scripts changes", () => {
  it.each([true, false])("resumes a relay-blocked write after a refresh (observed blocked flag: %s)", async (observedBlock) => {
    const { internals, roomState } = setUp(false, observedBlock);
    const path = "Tool.app/notes.txt";
    roomState.files[path] = { serverVersion: 3, serverSha256: "s3", localSha256: "s3", dirty: false };
    roomState.files["invalid.sh"] = { serverVersion: 0, serverSha256: null, localSha256: null, dirty: true, syncError: "Invalid name" };
    const writeFile = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("Blocked by the relay"), { status: 422, code: "BLOCKED_FILE_TYPE" }))
      .mockResolvedValue({ ok: true, relativePath: path, version: 4, sha256: "s4" });
    const vault: VaultAdapter = {
      exists: async () => true, read: async () => "held text", write: vi.fn(), readBinary: vi.fn(),
      writeBinary: vi.fn(), delete: vi.fn(), rename: vi.fn(), list: vi.fn(), onChange: vi.fn()
    };
    const engine = new VaultSyncEngine(vault, { writeFile, readFile: vi.fn(), deleteFile: vi.fn() });
    const onError = vi.fn();
    const coordinator = new RoomPushCoordinator({
      room: roomState, syncEngine: engine, deviceName: "Laptop", onPersist: vi.fn(), onError,
      debounceMs: 0, isStillMounted: () => true, schedule: (run) => { run(); return 1; }, cancel: vi.fn()
    });
    internals.roomCoordinators.set(roomState.roomId, coordinator);
    coordinator.handleLocalChange("modify", path);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(roomState.files[path]?.dirty).toBe(true);
    coordinator.retryPending();
    if (observedBlock) await internals.persistRoomFlagsForMountedRooms();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeFile).toHaveBeenCalledTimes(1);

    internals.visibleRooms[0]!.blockExecutables = false;
    await internals.persistRoomFlagsForMountedRooms();
    await vi.waitFor(() => expect(roomState.files[path]?.serverVersion).toBe(4));
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(writeFile).toHaveBeenLastCalledWith("room_1", path, 3, "held text");
    expect(roomState.files["invalid.sh"]?.syncError).toBe("Invalid name");
    coordinator.dispose();
  });

  it("sends the edits held while blocked once a manager turns blocking off", async () => {
    const { internals, roomState, retryPending } = setUp(true, false);
    await internals.persistRoomFlagsForMountedRooms();
    expect(roomState.blockExecutables).toBe(false);
    expect(internals.saveSettings).toHaveBeenCalled();
    expect(retryPending).toHaveBeenCalledTimes(1);
  });

  it("only records the setting when blocking is turned on", async () => {
    const { internals, roomState, retryPending } = setUp(false, true);
    await internals.persistRoomFlagsForMountedRooms();
    expect(roomState.blockExecutables).toBe(true);
    expect(retryPending).not.toHaveBeenCalled();
  });
});

describe("a pushed Block programs and scripts change", () => {
  it("applies at once without a room refresh, and resumes the room only when blocking turns off", () => {
    // The member's room list is stale: it still says the room blocks.
    const { internals, roomState, retryPending } = setUp(true, true);
    const refreshRoom = vi.fn();
    const resumeRoom = vi.fn().mockResolvedValue(undefined);
    internals.syncSocket = { refreshRoom };
    internals.crdtSessionManager = { resumeRoom };
    internals.renderOpenRoomsViews = vi.fn();

    internals.applyRoomFilePolicy("room_1", false);
    // Open notes send what was typed while they were blocked.
    expect(resumeRoom).toHaveBeenCalledWith("room_1");
    expect(roomState.blockExecutables).toBe(false);
    expect(internals.visibleRooms[0]!.blockExecutables).toBe(false);
    expect(internals.saveSettings).toHaveBeenCalledTimes(1);
    // Hidden files download and held writes retry through the existing sync paths.
    expect(retryPending).toHaveBeenCalledTimes(1);
    expect(refreshRoom).toHaveBeenCalledWith("room_1");

    // A repeat of the same policy changes nothing.
    internals.applyRoomFilePolicy("room_1", false);
    expect(retryPending).toHaveBeenCalledTimes(1);
    expect(internals.saveSettings).toHaveBeenCalledTimes(1);

    internals.applyRoomFilePolicy("room_1", true);
    expect(roomState.blockExecutables).toBe(true);
    expect(retryPending).toHaveBeenCalledTimes(1);
    expect(refreshRoom).toHaveBeenCalledTimes(1);
    expect(resumeRoom).toHaveBeenCalledTimes(1);
  });
});

describe("a pushed blocked file type list", () => {
  it("resumes the room when a type leaves the list, and only records a type added to it", () => {
    const { internals, roomState, retryPending } = setUp(true, true);
    const refreshRoom = vi.fn();
    internals.syncSocket = { refreshRoom };
    internals.renderOpenRoomsViews = vi.fn();
    const resume = vi.fn();
    internals.crdtOperationJournal = { resume };

    // From the built-in list to one without .html: hidden pages download now.
    internals.applyRoomFilePolicy("room_1", true, ["exe", "sh"]);
    expect(roomState.blockedFileExtensions).toEqual(["exe", "sh"]);
    expect(internals.visibleRooms[0]!.blockedFileExtensions).toEqual(["exe", "sh"]);
    expect(retryPending).toHaveBeenCalledTimes(1);
    expect(refreshRoom).toHaveBeenCalledTimes(1);

    internals.applyRoomFilePolicy("room_1", true, ["exe", "sh", "xyz"]);
    expect(roomState.blockedFileExtensions).toEqual(["exe", "sh", "xyz"]);
    expect(retryPending).toHaveBeenCalledTimes(1);
    // A journal that stopped on a type the relay refused replays once the type is known to be blocked.
    expect(resume).toHaveBeenCalledWith("room_1");

    // A message without a list keeps the one this device knows.
    internals.applyRoomFilePolicy("room_1", true, undefined);
    expect(roomState.blockedFileExtensions).toEqual(["exe", "sh", "xyz"]);
    expect(internals.saveSettings).toHaveBeenCalledTimes(2);
  });
});

describe("room lists that arrive late", () => {
  it("keeps the WebSocket policy when an older REST room response completes later", async () => {
    const { internals, roomState } = setUp(true, true);
    roomState.blockedFileExtensions = ["exe"];
    internals.visibleRooms[0]!.blockedFileExtensions = ["exe"];
    const staleRooms = structuredClone(internals.visibleRooms);
    const plugin = internals as unknown as VaultRoomsPlugin;
    let finish!: (result: { rooms: RoomSummary[] }) => void;
    const inFlight = new Promise<{ rooms: RoomSummary[] }>((resolve) => { finish = resolve; });
    Object.assign(plugin, {
      app: { plugins: { enabledPlugins: new Set() } },
      requireActiveServer: () => ({ id: "server_1" }),
      apiFor: () => ({ listRooms: () => inFlight }),
      scanMountedRoomLocalCollisions: async () => undefined,
      reconcilePendingCrdtText: async () => undefined,
      handleActiveEditorChanged: () => undefined
    });
    internals.syncSocket = { refreshRoom: vi.fn() };
    internals.renderOpenRoomsViews = vi.fn();
    const pending = plugin.refreshRooms({ notify: false });
    internals.applyRoomFilePolicy("room_1", true, ["exe", "sh"]);
    expect(isRoomBlockedFileType(roomState, "example.sh")).toBe(true);
    finish({ rooms: staleRooms });
    await pending;
    expect(isRoomBlockedFileType(roomState, "example.sh")).toBe(true);
  });

  it("ignores a room list that arrives after this device switched to another server", async () => {
    const { internals, roomState } = setUp(true, true);
    const plugin = internals as unknown as VaultRoomsPlugin;
    let active = "server_1";
    let finish!: (result: { rooms: RoomSummary[] }) => void;
    const inFlight = new Promise<{ rooms: RoomSummary[] }>((resolve) => { finish = resolve; });
    Object.assign(plugin, {
      app: { plugins: { enabledPlugins: new Set() } },
      requireActiveServer: () => ({ id: active }),
      apiFor: () => ({ listRooms: () => inFlight })
    });
    const before = internals.visibleRooms;
    const pending = plugin.refreshRooms({ notify: false });
    active = "server_2";
    finish({ rooms: [{ ...before[0]!, blockExecutables: false }] });
    await pending;
    expect(internals.visibleRooms).toBe(before);
    expect(roomState.blockExecutables).toBe(true);
  });
});
