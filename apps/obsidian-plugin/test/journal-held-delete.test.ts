import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "vault-rooms-relay/app";
import { RelayApiClient } from "../src/apiClient.js";
import { CrdtOperationJournal } from "../src/crdtOperationJournal.js";
import VaultRoomsPlugin from "../src/main.js";
import { migrateVaultRoomsSettings, type ServerConnection, type VaultRoomsSettings } from "../src/settings.js";
import { VaultSyncEngine, type HeldJournalDelete, type PendingCrdtOperation, type VaultAdapter } from "../src/syncClient.js";

/**
 * A delete that follows an acknowledged CRDT operation must never remove a note it cannot identify.
 * This suite runs the plugin's real delete code and journal against a real listening relay over HTTP,
 * and restarts by reloading the saved settings through the real sanitizer. Structural create/rename
 * calls go straight to the relay's repository: the WebSocket path for them has its own coverage, and
 * what matters here is the delete seam between client and relay.
 */

(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

// main.ts pulls in UI and the embedded relay (a wasm import vitest cannot load); none of it runs here.
// RelayApiClient keeps the shared mock's real-HTTP requestUrl.
vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Notice: vi.fn(),
  Plugin: class Plugin {}
}));
vi.mock("../src/controllers/ServerConnectionManager.js", () => ({ ServerConnectionManager: class ServerConnectionManager {} }));
vi.mock("../src/VaultRoomsSettingTab.js", () => ({ VaultRoomsSettingTab: class VaultRoomsSettingTab {} }));
vi.mock("../src/modals/ConfirmModal.js", () => ({ confirmModal: vi.fn() }));
vi.mock("../src/modals/CreateRoomModal.js", () => ({ CreateRoomModal: class CreateRoomModal {} }));
vi.mock("../src/modals/CreateInviteModal.js", () => ({ CreateInviteModal: class CreateInviteModal {} }));
vi.mock("../src/modals/GuidedOnboardingModal.js", () => ({ GuidedOnboardingModal: class GuidedOnboardingModal {} }));
vi.mock("../src/modals/InviteMemberModal.js", () => ({ InviteMemberModal: class InviteMemberModal {} }));
vi.mock("../src/modals/JoinTeamModal.js", () => ({ JoinTeamModal: class JoinTeamModal {} }));
vi.mock("../src/modals/RoomSettingsModal.js", () => ({ RoomSettingsModal: class RoomSettingsModal {} }));
vi.mock("../src/modals/SetupTeamModal.js", () => ({ SetupTeamModal: class SetupTeamModal {} }));
vi.mock("../src/views/VaultRoomsView.js", () => ({ VAULT_ROOMS_VIEW_TYPE: "vault-rooms", VaultRoomsView: class VaultRoomsView {} }));

type App = Awaited<ReturnType<typeof createApp>>;
type Repo = {
  createCrdtFile(input: { roomId: string; relativePath: string; actorUserId: string }): { fileId: string; epoch: number };
  createCrdtFileIdempotent(input: { roomId: string; relativePath: string; actorUserId: string; deviceId: string; operationId: string }): {
    result: { relativePath: string };
  };
  renameCrdtFileIdempotent(input: {
    roomId: string; oldRelativePath: string; relativePath: string; actorUserId: string; deviceId: string; operationId: string;
  }): { result: { relativePath: string } };
  deleteFile(input: { roomId: string; relativePath: string; baseVersion: number; actorUserId: string }): unknown;
  getFile(roomId: string, relativePath: string): { id: string; crdt_epoch: number; version: number; deleted_at: string | null } | undefined;
};

const apps: App[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function startRelay(roomPayload: Record<string, unknown>) {
  const app = await createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:0" });
  apps.push(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP address");
  const pin = (app as unknown as { bootstrapPin: string }).bootstrapPin;
  const owner = (await app.inject({
    method: "POST", url: "/api/bootstrap", remoteAddress: "127.0.0.1",
    payload: { displayName: "Owner", deviceName: "Laptop", teamName: "Team", pin }
  })).json();
  const headers = { authorization: `Bearer ${owner.deviceToken}` };
  const me = (await app.inject({ method: "GET", url: "/api/me", headers })).json();
  const room = (await app.inject({
    method: "POST", url: "/api/rooms", headers,
    payload: { name: "Shared", type: "folder", sourcePath: "Shared", mountName: "Shared", capabilities: [], crdtEnabled: true, ...roomPayload }
  })).json().room as { id: string };
  const repo = (app as unknown as { testRepo: Repo }).testRepo;
  const actor = { roomId: room.id, actorUserId: me.user.id as string, deviceId: me.device.id as string };
  const server: ServerConnection = {
    id: "conn_1",
    baseUrl: `http://127.0.0.1:${address.port}`,
    userId: actor.actorUserId,
    userDisplayName: "Owner",
    deviceId: actor.deviceId,
    deviceName: "Laptop",
    deviceToken: owner.deviceToken,
    isServerOwner: true,
    status: "active",
    securityMode: "plain",
    appliedRotationIds: []
  };
  return { app, repo, room, actor, server };
}

/** One plugin "process". A restart builds a new one from the JSON the previous one saved. */
function startClient(input: {
  server: ServerConnection;
  repo: Repo;
  actor: { roomId: string; actorUserId: string; deviceId: string };
  settings: VaultRoomsSettings;
  guarded: { value: boolean };
  disk: Set<string>;
}) {
  const saved = { json: "" };
  const held: HeldJournalDelete[] = [];
  const kept: Array<{ relativePath: string; movedTo: string }> = [];
  const errors: Error[] = [];
  const refreshRoom = vi.fn();
  const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
  plugin.settings = input.settings;
  const save = async () => {
    saved.json = JSON.stringify(plugin.settings);
  };
  const api = new RelayApiClient(input.server.baseUrl, input.server.deviceToken);
  Object.assign(plugin, {
    getActiveServer: () => input.server,
    apiFor: () => api,
    vaultAdapter: { exists: async (path: string) => input.disk.has(path) },
    roomCoordinators: new Map([[input.actor.roomId, { handleLocalChange: vi.fn() }]]),
    syncSocket: { supportsGuardedJournalDeletes: () => input.guarded.value, supportsGuardedCrdtContentDeletes: () => false, refreshRoom, onQueuedOperationsChanged: () => undefined },
    saveSettings: save
  });
  const internals = plugin as unknown as {
    queueJournalResolvedDelete(roomId: string, relativePath: string, operationId: string): Promise<void>;
    keepJournalSourceShared(roomId: string, relativePath: string): Promise<void>;
    convertJournalOperationToCas(roomId: string, operation: PendingCrdtOperation, outcome: { committed: boolean; relativePath: string }): Promise<void>;
  };
  const { repo, actor } = input;
  const journal = new CrdtOperationJournal({
    getRoom: (roomId) => plugin.settings.mountedRooms[roomId],
    persist: save,
    canReplay: () => true,
    pathExists: async (_roomId, relativePath) => input.disk.has(`Shared/${relativePath}`),
    create: async (roomId, relativePath, operationId) =>
      ({ relativePath: repo.createCrdtFileIdempotent({ ...actor, roomId, relativePath, operationId }).result.relativePath }),
    rename: async (roomId, oldRelativePath, relativePath, operationId) =>
      ({ relativePath: repo.renameCrdtFileIdempotent({ ...actor, roomId, oldRelativePath, relativePath, operationId }).result.relativePath }),
    resolveCreate: async (roomId, relativePath, operationId) =>
      ({ relativePath: repo.createCrdtFileIdempotent({ ...actor, roomId, relativePath, operationId }).result.relativePath }),
    resolveRename: async (roomId, oldRelativePath, relativePath, operationId) =>
      ({ relativePath: repo.renameCrdtFileIdempotent({ ...actor, roomId, oldRelativePath, relativePath, operationId }).result.relativePath }),
    reconcilePath: async () => undefined,
    queueDelete: (roomId, relativePath, operationId) => internals.queueJournalResolvedDelete(roomId, relativePath, operationId),
    keepSharedPath: (roomId, relativePath) => internals.keepJournalSourceShared(roomId, relativePath),
    onSharedPathKept: (_roomId, relativePath, movedTo) => {
      kept.push({ relativePath, movedTo });
    },
    onDeleteHeld: (_roomId, _operation, heldDelete) => {
      held.push({ ...heldDelete });
    },
    convertToCas: (roomId, operation, outcome) => internals.convertJournalOperationToCas(roomId, operation, outcome),
    onUnsupported: () => {
      throw new Error("The relay did not advertise operation receipts.");
    },
    onReplayError: (_roomId, _operation, error) => {
      errors.push(error);
    }
  });
  const replay = async () => {
    journal.markSnapshotReady(actor.roomId, true);
    await journal.drain(actor.roomId);
  };
  return { plugin, saved, held, kept, errors, refreshRoom, replay, journal, api };
}

function restart(previous: { saved: { json: string } }): VaultRoomsSettings {
  return migrateVaultRoomsSettings(JSON.parse(previous.saved.json)).settings;
}

function settingsFor(server: ServerConnection, roomId: string, pendingCrdtOperations: PendingCrdtOperation[], extra: Record<string, unknown> = {}): VaultRoomsSettings {
  return {
    servers: [server],
    activeServerId: server.id,
    mountRoot: "Vault Rooms",
    debounceMs: 300,
    mountedRooms: {
      [roomId]: { roomId, serverId: server.id, mountPath: "Shared", files: {}, crdtEnabled: true, canPushLocalEdits: true, pendingCrdtOperations, ...extra }
    },
    roomMountPaths: {},
    server: { maxFileBytes: 1024, autoStart: false }
  };
}

describe("held journal deletes against a real relay", () => {
  it("keeps a replacement note when an older rename receipt cannot name its file, and holds across a restart", async () => {
    const { app, repo, room, actor, server } = await startRelay({ blockExecutables: false });
    repo.createCrdtFile({ ...actor, relativePath: "A.md" });
    // This device renamed A to B, the ACK was lost, and the user then deleted B here.
    repo.renameCrdtFileIdempotent({ ...actor, oldRelativePath: "A.md", relativePath: "B.md", operationId: "legacy_move" });
    // The receipt predates file IDs.
    const db = (repo as unknown as { db: { prepare(sql: string): { get(...args: unknown[]): unknown; run(...args: unknown[]): unknown } } }).db;
    const row = db.prepare("select result_json from crdt_operation_receipts where operation_id = ?").get("legacy_move") as { result_json: string };
    const { fileId: _fileId, ...legacy } = JSON.parse(row.result_json) as Record<string, unknown>;
    db.prepare("update crdt_operation_receipts set result_json = ? where operation_id = ?").run(JSON.stringify(legacy), "legacy_move");
    // Meanwhile a teammate deleted B and wrote a new note there.
    repo.deleteFile({ ...actor, relativePath: "B.md", baseVersion: repo.getFile(room.id, "B.md")!.version });
    const replacement = repo.createCrdtFile({ ...actor, relativePath: "B.md" });

    const disk = new Set(["Shared/Plan.md"]);
    const guarded = { value: true };
    const first = startClient({
      server, repo, actor, guarded, disk,
      settings: settingsFor(server, room.id, [
        { operationId: "legacy_move", kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", queuedAt: "t0", attemptedAt: "t1", deleteAfterAck: true },
        { operationId: "plan", kind: "create", relativePath: "Plan.md", queuedAt: "t2" }
      ])
    });
    await first.replay();

    expect(repo.getFile(room.id, "B.md")).toMatchObject({ id: replacement.fileId, crdt_epoch: replacement.epoch, deleted_at: null });
    expect(first.held).toEqual([{ reason: "unverifiable", relativePath: "B.md" }]);
    expect(first.errors).toEqual([]);
    // The independent note still reached the relay.
    expect(repo.getFile(room.id, "Plan.md")?.deleted_at).toBeNull();
    expect(first.plugin.settings.mountedRooms[room.id]!.pendingCrdtOperations).toEqual([
      expect.objectContaining({ operationId: "legacy_move", heldDelete: { reason: "unverifiable", relativePath: "B.md" } })
    ]);

    // Restart: the held state is reloaded from disk and the replacement is still never deleted.
    const second = startClient({ server, repo, actor, guarded, disk, settings: restart(first) });
    expect(second.plugin.settings.mountedRooms[room.id]!.pendingCrdtOperations).toEqual([
      expect.objectContaining({ operationId: "legacy_move", attemptedAt: "t1", deleteAfterAck: true, heldDelete: { reason: "unverifiable", relativePath: "B.md" } })
    ]);
    await second.replay();
    expect(repo.getFile(room.id, "B.md")).toMatchObject({ id: replacement.fileId, deleted_at: null });
    expect(second.plugin.settings.mountedRooms[room.id]!.pendingCrdtOperations).toHaveLength(1);
    // The held state was saved, so the restart does not announce it again.
    expect(second.held).toEqual([]);

    // A teammate removes B: the remote delete settles the held entry without waiting for a reconnect.
    repo.deleteFile({ ...actor, relativePath: "B.md", baseVersion: repo.getFile(room.id, "B.md")!.version });
    second.journal.noteRemoteDelete(room.id, "B.md");
    await second.journal.drain(room.id);
    expect(second.plugin.settings.mountedRooms[room.id]!.pendingCrdtOperations).toEqual([]);
    expect(second.errors).toEqual([]);
    void app;
  });

  it("holds the delete on a relay without guarded deletes, then deletes only the acknowledged note once it has them", async () => {
    const { repo, room, actor, server } = await startRelay({ blockExecutables: false });
    repo.createCrdtFile({ ...actor, relativePath: "A.md" });
    repo.renameCrdtFileIdempotent({ ...actor, oldRelativePath: "A.md", relativePath: "B.md", operationId: "move" });
    const ours = repo.getFile(room.id, "B.md")!;

    const disk = new Set(["Shared/Plan.md"]);
    const guarded = { value: false };
    const first = startClient({
      server, repo, actor, guarded, disk,
      settings: settingsFor(server, room.id, [
        { operationId: "move", kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", queuedAt: "t0", attemptedAt: "t1", deleteAfterAck: true },
        { operationId: "plan", kind: "create", relativePath: "Plan.md", queuedAt: "t2" }
      ])
    });
    await first.replay();
    expect(first.held).toEqual([{ reason: "relay-upgrade", relativePath: "B.md" }]);
    expect(repo.getFile(room.id, "B.md")?.deleted_at).toBeNull();
    expect(repo.getFile(room.id, "Plan.md")?.deleted_at).toBeNull();

    // A second replay on the same relay neither deletes nor notifies again.
    await first.replay();
    expect(first.held).toHaveLength(1);
    expect(repo.getFile(room.id, "B.md")?.deleted_at).toBeNull();
    // The held name stays protected, so a snapshot keeps the note off this computer.
    expect(first.journal.isPathProtected(room.id, "B.md")).toBe(true);

    // After a restart against an upgraded relay, the receipt-checked delete goes through.
    guarded.value = true;
    const second = startClient({ server, repo, actor, guarded, disk, settings: restart(first) });
    await second.replay();
    expect(repo.getFile(room.id, "B.md")).toMatchObject({ id: ours.id });
    expect(repo.getFile(room.id, "B.md")?.deleted_at).not.toBeNull();
    expect(second.plugin.settings.mountedRooms[room.id]!.pendingCrdtOperations).toEqual([]);
    expect(second.errors).toEqual([]);
  });

  it("keeps a shared note in the room when an unsent move took it to a type the room refuses", async () => {
    const { repo, room, actor, server } = await startRelay({ blockExecutables: true });
    repo.createCrdtFile({ ...actor, relativePath: "A.md" });
    const shared = repo.getFile(room.id, "A.md")!;

    const disk = new Set(["Shared/Kit.app/A.md", "Shared/Plan.md"]);
    const client = startClient({
      server, repo, actor, guarded: { value: true }, disk,
      settings: settingsFor(server, room.id, [
        { operationId: "move", kind: "rename", oldRelativePath: "A.md", relativePath: "Kit.app/A.md", queuedAt: "t0" },
        { operationId: "plan", kind: "create", relativePath: "Plan.md", queuedAt: "t1" }
      ], {
        blockExecutables: true,
        files: { "A.md": { serverVersion: shared.version, serverSha256: null, localSha256: null, dirty: false } }
      })
    });
    await client.replay();

    expect(repo.getFile(room.id, "A.md")).toMatchObject({ id: shared.id, deleted_at: null });
    expect(repo.getFile(room.id, "Plan.md")?.deleted_at).toBeNull();
    // Untracked, so the next snapshot downloads A again instead of reading its absence as a delete.
    expect(client.plugin.settings.mountedRooms[room.id]!.files["A.md"]).toBeUndefined();
    expect(client.kept).toEqual([{ relativePath: "A.md", movedTo: "Kit.app/A.md" }]);
    expect(client.plugin.settings.mountedRooms[room.id]!.pendingCrdtOperations).toEqual([]);
    expect(client.errors).toEqual([]);

    // Nothing is left to replay, so a later replay does not notify again.
    await client.replay();
    expect(client.kept).toHaveLength(1);
  });

  it("protects a server-assigned name and deletes only that note once the relay is upgraded", async () => {
    const { repo, room, actor, server } = await startRelay({ blockExecutables: false });
    const other = repo.createCrdtFile({ ...actor, relativePath: "Note.md" });
    // This device's create landed under another name because Note.md was taken; the user then deleted it here.
    const assigned = repo.createCrdtFileIdempotent({ ...actor, relativePath: "Note.md", operationId: "new_note" }).result.relativePath;
    expect(assigned).not.toBe("Note.md");

    const disk = new Set<string>();
    const guarded = { value: false };
    const first = startClient({
      server, repo, actor, guarded, disk,
      settings: settingsFor(server, room.id, [
        { operationId: "new_note", kind: "create", relativePath: "Note.md", queuedAt: "t0", attemptedAt: "t1", deleteAfterAck: true }
      ])
    });
    await first.replay();
    expect(first.held).toEqual([{ reason: "relay-upgrade", relativePath: assigned }]);
    // A snapshot must not download the assigned note, which would read as the user recreating it.
    expect(first.journal.isPathProtected(room.id, assigned)).toBe(true);

    guarded.value = true;
    const second = startClient({ server, repo, actor, guarded, disk, settings: restart(first) });
    await second.replay();
    expect(repo.getFile(room.id, assigned)?.deleted_at).not.toBeNull();
    expect(repo.getFile(room.id, "Note.md")).toMatchObject({ id: other.fileId, deleted_at: null });
    expect(second.plugin.settings.mountedRooms[room.id]!.pendingCrdtOperations).toEqual([]);
    expect(second.errors).toEqual([]);
  });

  it("settles a delete held for a relay upgrade once a teammate removed the note", async () => {
    const { repo, room, actor, server } = await startRelay({ blockExecutables: false });
    repo.createCrdtFile({ ...actor, relativePath: "A.md" });
    repo.renameCrdtFileIdempotent({ ...actor, oldRelativePath: "A.md", relativePath: "B.md", operationId: "move" });
    const client = startClient({
      server, repo, actor, guarded: { value: false }, disk: new Set(),
      settings: settingsFor(server, room.id, [
        { operationId: "move", kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", queuedAt: "t0", attemptedAt: "t1", deleteAfterAck: true }
      ])
    });
    await client.replay();
    expect(client.held).toEqual([{ reason: "relay-upgrade", relativePath: "B.md" }]);

    repo.deleteFile({ ...actor, relativePath: "B.md", baseVersion: repo.getFile(room.id, "B.md")!.version });
    client.journal.noteRemoteDelete(room.id, "B.md");
    await client.journal.drain(room.id);
    expect(client.plugin.settings.mountedRooms[room.id]!.pendingCrdtOperations).toEqual([]);
    expect(client.errors).toEqual([]);
  });

  it("keeps the old name shared when the watcher sees a move into a refused type, even if the name was reused", async () => {
    const { repo, room, actor, server } = await startRelay({ blockExecutables: true });
    repo.createCrdtFile({ ...actor, relativePath: "A.md" });
    const source = repo.getFile(room.id, "A.md")!;
    const disk = new Set(["Shared/Kit.app/A.md"]);
    const client = startClient({
      server, repo, actor, guarded: { value: true }, disk,
      settings: settingsFor(server, room.id, [], {
        blockExecutables: true,
        files: { "A.md": { serverVersion: source.version, serverSha256: "s1", localSha256: "s1", dirty: false } }
      })
    });
    let emit: (event: { type: "rename"; path: string; oldPath: string }) => void = () => undefined;
    const adapter = {
      exists: async (path: string) => disk.has(path),
      onChange(callback: typeof emit) {
        emit = callback;
        return () => undefined;
      }
    };
    const remove = vi.spyOn(client.api, "deleteFile");
    Object.assign(client.plugin, {
      visibleRooms: [],
      app: { vault: { configDir: ".obsidian" } },
      selfInflictedRenames: new Set<string>(),
      vaultAdapter: adapter,
      syncEngine: new VaultSyncEngine(adapter as never, client.api),
      crdtOperationJournal: client.journal,
      roomWatchers: new Map(),
      roomCoordinators: new Map(),
      renderOpenRoomsViews: vi.fn()
    });
    (client.plugin as unknown as { watchMountedRoom(roomId: string): void }).watchMountedRoom(room.id);

    // Offline, the user moves A into a bundle; meanwhile a teammate moves A away and writes a new note there.
    emit({ type: "rename", oldPath: "Shared/A.md", path: "Shared/Kit.app/A.md" });
    repo.renameCrdtFileIdempotent({ ...actor, oldRelativePath: "A.md", relativePath: "Elsewhere.md", operationId: "teammate_move" });
    const replacement = repo.createCrdtFile({ ...actor, relativePath: "A.md" });
    await vi.waitFor(() => expect(client.plugin.settings.mountedRooms[room.id]!.files["A.md"]).toBeUndefined());
    // Past the push debounce: nothing reaches the relay.
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(remove).not.toHaveBeenCalled();
    expect(repo.getFile(room.id, "A.md")).toMatchObject({ id: replacement.fileId, deleted_at: null });
    expect(client.plugin.settings.mountedRooms[room.id]!.pendingCrdtOperations).toEqual([]);
    expect(client.refreshRoom).toHaveBeenCalledWith(room.id);
  });
});

describe("ordinary Markdown deletes against a real relay", () => {
  it("keeps a teammate's replacement after a local delete is replayed from saved settings", async () => {
    const { repo, room, actor, server } = await startRelay({ blockExecutables: false });
    const original = repo.createCrdtFile({ ...actor, relativePath: "Original.md" });
    const api = new RelayApiClient(server.baseUrl, server.deviceToken);
    const adapter: VaultAdapter = {
      read: vi.fn(), write: vi.fn(), readBinary: vi.fn(), writeBinary: vi.fn(), delete: vi.fn(),
      rename: vi.fn(), exists: async () => false, list: async () => [], onChange: () => () => undefined
    };
    const engine = new VaultSyncEngine(adapter, api);
    const settings = settingsFor(server, room.id, []);
    const roomState = settings.mountedRooms[room.id]!;
    const content = await api.readFile(room.id, "Original.md");
    await engine.applyRemoteChange(roomState, content, "QA");
    roomState.files["Original.md"]!.localDeleted = true;
    const restored = restart({ saved: { json: JSON.stringify(settings) } }).mountedRooms[room.id]!;
    expect(restored.files["Original.md"]!.fileIdentity).toEqual({ fileId: original.fileId, epoch: original.epoch });

    repo.renameCrdtFileIdempotent({ ...actor, oldRelativePath: "Original.md", relativePath: "Moved.md", operationId: "teammate-move" });
    const replacement = repo.createCrdtFile({ ...actor, relativePath: "Original.md" });
    await expect(engine.pushLocalDelete(restored, "Original.md")).rejects.toMatchObject({ code: "CRDT_DELETE_TARGET_CHANGED" });
    expect(restored.files["Original.md"]).toBeUndefined();
    expect(repo.getFile(room.id, "Original.md")).toMatchObject({ id: replacement.fileId, deleted_at: null });
  });
});
