import { describe, expect, it, vi } from "vitest";
import VaultRoomsPlugin from "./main.js";
import { countPausedLocalRooms } from "./views/panelModel.js";
import { DEFAULT_SETTINGS, type ServerConnection, type VaultRoomsSettings } from "./settings.js";
import type { MountedRoomState } from "./syncClient.js";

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

type SetupInternals = {
  settings: VaultRoomsSettings;
  serverConnectionManager: Record<string, unknown>;
  saveSettings: () => Promise<void>;
  retireCrdtSessions: () => Promise<void>;
  connectSyncSocket: () => Promise<void>;
  refreshTeams: () => Promise<void>;
  refreshRooms: () => Promise<void>;
  openRoomsPanel: () => Promise<void>;
  renderOpenRoomsViews: () => void;
};

const LOST: ServerConnection = {
  id: "dev_lost", baseUrl: "http://127.0.0.1:8787", userId: "usr_owner", userDisplayName: "Owner", deviceId: "dev_lost",
  deviceName: "Mac", deviceToken: "", isServerOwner: true, status: "revoked", securityMode: "plain", appliedRotationIds: [],
  credentialsMissing: true, revokedForMissingCredentials: true
};

// Recovery applies its change inside the save queue, so tests use the real saveSettings over a fake saveData.
function setUp(saveData = vi.fn().mockResolvedValue(undefined)) {
  const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
  const internals = plugin as unknown as SetupInternals;
  const room: MountedRoomState = {
    roomId: "notes", serverId: "dev_lost", mountPath: "Vault Rooms/notes", crdtEnabled: false, canPushLocalEdits: true,
    pendingCrdtOperations: [{ kind: "create", relativePath: "Draft.md", operationId: "original", queuedAt: "t0", attemptedAt: "t1" }],
    files: { "Plan.md": { serverVersion: 3, serverSha256: "s3", localSha256: "s3", dirty: false } }
  };
  internals.settings = { ...structuredClone(DEFAULT_SETTINGS), servers: [{ ...LOST }], activeServerId: "dev_lost",
    embeddedServerConnectionId: "dev_lost", mountedRooms: { notes: room } };
  const upsertServer = vi.fn((baseUrl: string, response: { user: { id: string; displayName: string }; device: { id: string; displayName: string }; deviceToken: string; isServerOwner: boolean }) => {
    internals.settings.servers = [...internals.settings.servers, { ...LOST, id: response.device.id, deviceId: response.device.id,
      baseUrl, deviceToken: response.deviceToken, status: "active", credentialsMissing: undefined, revokedForMissingCredentials: undefined }];
    internals.settings.activeServerId = response.device.id;
  });
  const revokeRecoveredEmbeddedOwnerDevice = vi.fn().mockResolvedValue(undefined);
  internals.serverConnectionManager = {
    getServerStatus: () => ({ running: true, bootstrapped: true, localUrl: "http://127.0.0.1:8790" }),
    recoverEmbeddedOwnerDevice: vi.fn().mockResolvedValue({
      user: { id: "usr_owner", displayName: "Owner" }, device: { id: "dev_recovered", displayName: "Mac" },
      deviceToken: "tr_recovered", isServerOwner: true, receiptIds: new Map([["original", "copied"]])
    }),
    revokeRecoveredEmbeddedOwnerDevice,
    upsertServer,
    ownEmbeddedServerId: () => internals.settings.embeddedServerConnectionId
  };
  internals.saveSettings = VaultRoomsPlugin.prototype.saveSettings.bind(plugin);
  Object.assign(plugin, { app: {}, saveData });
  internals.retireCrdtSessions = vi.fn().mockResolvedValue(undefined);
  internals.connectSyncSocket = vi.fn().mockResolvedValue(undefined);
  internals.refreshTeams = vi.fn().mockResolvedValue(undefined);
  internals.refreshRooms = vi.fn().mockResolvedValue(undefined);
  internals.openRoomsPanel = vi.fn().mockResolvedValue(undefined);
  internals.renderOpenRoomsViews = vi.fn();
  return { plugin, internals, room, revokeRecoveredEmbeddedOwnerDevice, saveData };
}

describe("Recover access for this computer's own server", () => {
  it("shares a single recovery until settings commit and allows retry after failure", async () => {
    let fail!: (reason: Error) => void;
    const save = vi.fn().mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }))
      .mockResolvedValue(undefined);
    const { plugin, internals, room, revokeRecoveredEmbeddedOwnerDevice } = setUp(save);
    const first = plugin.setupServer("", "Mac");
    const second = plugin.setupServer("", "Mac");
    await vi.waitFor(() => expect(save).toHaveBeenCalled());
    const third = plugin.setupServer("", "Mac");
    fail(new Error("disk full"));
    const results = await Promise.allSettled([first, second, third]);
    expect(internals.serverConnectionManager.recoverEmbeddedOwnerDevice).toHaveBeenCalledTimes(1);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(revokeRecoveredEmbeddedOwnerDevice).toHaveBeenCalledTimes(1);
    expect(room.pendingCrdtOperations?.[0]?.operationId).toBe("original");
    await Promise.all([plugin.setupServer("", "Mac"), plugin.setupServer("", "Mac")]);
    expect(internals.serverConnectionManager.recoverEmbeddedOwnerDevice).toHaveBeenCalledTimes(2);
    expect(room.serverId).toBe("dev_recovered");
    expect(room.pendingCrdtOperations?.[0]?.operationId).toBe("copied");
  });

  it("re-links the rooms mounted here to the recovered connection instead of leaving them paused", async () => {
    const { plugin, internals, room } = setUp();

    await plugin.setupServer("", "Mac");

    expect(internals.settings.activeServerId).toBe("dev_recovered");
    expect(internals.settings.servers.map((server) => server.id)).toEqual(["dev_recovered"]);
    expect(room.serverId).toBe("dev_recovered");
    expect(internals.serverConnectionManager.recoverEmbeddedOwnerDevice).toHaveBeenCalledWith("Mac", [
      expect.objectContaining({ deviceId: "dev_lost", roomId: "notes", operationId: "original" })
    ]);
    expect(room.pendingCrdtOperations?.[0]?.operationId).toBe("copied");
    expect(room.files["Plan.md"]).toMatchObject({ serverVersion: 3, serverSha256: "s3" });
    // The panel counts a room as paused while its connection is not the active one.
    const activeRooms = Object.values(internals.settings.mountedRooms).filter((mounted) => mounted.serverId === internals.settings.activeServerId);
    expect(activeRooms).toHaveLength(1);
    expect(countPausedLocalRooms(internals.settings.mountedRooms, "dev_lost")).toBe(0);
  });

  it("does not move a previous loopback relay when the running plain relay has a different identity", async () => {
    const { plugin, internals, room } = setUp();
    internals.settings.servers[0]!.serverId = "other-server";
    internals.serverConnectionManager.getServerStatus = () => ({
      running: true, bootstrapped: true, localUrl: "http://127.0.0.1:8790", serverId: "this-server"
    });
    await plugin.setupServer("", "Mac");
    expect(room.serverId).toBe("dev_lost");
    expect(internals.settings.servers).toHaveLength(2);
  });

  it("revokes the replacement if closing live sessions fails before settings can be saved", async () => {
    const { plugin, internals, room, revokeRecoveredEmbeddedOwnerDevice, saveData } = setUp();
    internals.retireCrdtSessions = vi.fn().mockRejectedValue(new Error("flush failed"));
    await expect(plugin.setupServer("", "Mac")).rejects.toThrow("flush failed");
    expect(revokeRecoveredEmbeddedOwnerDevice).toHaveBeenCalledWith("dev_recovered");
    expect(room.serverId).toBe("dev_lost");
    expect(saveData).not.toHaveBeenCalled();
  });

  it("puts the rooms back on the old connection when saving the recovery fails", async () => {
    const { plugin, internals, room, revokeRecoveredEmbeddedOwnerDevice } = setUp(vi.fn().mockRejectedValue(new Error("disk full")));

    await expect(plugin.setupServer("", "Mac")).rejects.toThrow("disk full");

    expect(room.serverId).toBe("dev_lost");
    expect(room.pendingCrdtOperations?.[0]?.operationId).toBe("original");
    expect(internals.settings.servers.map((server) => server.id)).toEqual(["dev_lost"]);
    expect(revokeRecoveredEmbeddedOwnerDevice).toHaveBeenCalledWith("dev_recovered");
  });

  it("does not let a save queued earlier persist a replacement that recovery is about to revoke", async () => {
    const { plugin, internals, room } = setUp();
    let release!: () => void;
    const blockedSave = new Promise<void>((resolve) => { release = resolve; });
    let durable!: VaultRoomsSettings;
    const saveData = vi.fn()
      .mockImplementationOnce(() => blockedSave)
      .mockImplementationOnce(async (settings: VaultRoomsSettings) => { durable = structuredClone(settings); })
      .mockRejectedValueOnce(new Error("disk full"));
    Object.assign(plugin, { saveData });
    const earlier = plugin.saveSettings();
    await vi.waitFor(() => expect(saveData).toHaveBeenCalledTimes(1));
    const queued = plugin.saveSettings();
    const recovery = plugin.setupServer("", "Mac");
    const failed = expect(recovery).rejects.toThrow("disk full");
    await vi.waitFor(() => expect(internals.serverConnectionManager.recoverEmbeddedOwnerDevice).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Recovery changes settings only in its own turn of the save queue.
    expect(room.serverId).toBe("dev_lost");
    release();
    await Promise.all([earlier, queued, failed]);
    expect(room.serverId).toBe("dev_lost");
    expect(durable.activeServerId).toBe("dev_lost");
  });

  it("does not let a save queued as recovery resumes persist the pending device", async () => {
    const { plugin, internals } = setUp();
    let release!: () => void;
    const pause = new Promise<void>((resolve) => { release = resolve; });
    let background!: Promise<void>;
    let durable!: VaultRoomsSettings;
    // Independent of queue order: the first write waits, and any write of the recovered device fails.
    const saveData = vi.fn(async (settings: VaultRoomsSettings) => {
      if (saveData.mock.calls.length === 1) await pause;
      if (settings.activeServerId === "dev_recovered") throw new Error("disk full");
      durable = structuredClone(settings);
    });
    Object.assign(plugin, { saveData });
    const earlier = plugin.saveSettings();
    await vi.waitFor(() => expect(saveData).toHaveBeenCalledTimes(1));
    const recovery = plugin.setupServer("", "Mac");
    const failed = expect(recovery).rejects.toThrow("disk full");
    await vi.waitFor(() => expect(internals.retireCrdtSessions).toHaveBeenCalled());
    await Promise.resolve();
    // Queue an unrelated save after the earlier one finishes and before recovery resumes.
    void earlier.then(() => queueMicrotask(() => { background = plugin.saveSettings(); }));
    release();
    await failed;
    await background;
    expect(saveData).toHaveBeenCalledTimes(3);
    expect(internals.settings.activeServerId).toBe("dev_lost");
    expect(durable.activeServerId).toBe("dev_lost");
  });
});
