import { describe, expect, it } from "vitest";
import { openSqlJsDb } from "../../relay-server/src/db/sqlJsAdapter.js";
import { createRelayCore } from "vault-rooms-relay/embedded-core";
import { CrdtOperationJournal } from "./crdtOperationJournal.js";
import { moveRoomsToRecoveredOwner, ownerRecoveryOperations } from "./ownerRecovery.js";
import { DEFAULT_SETTINGS, migrateVaultRoomsSettings, type ServerConnection, type VaultRoomsSettings } from "./settings.js";
import type { MountedRoomState } from "./syncClient.js";

function connection(id: string, overrides: Partial<ServerConnection> = {}): ServerConnection {
  return {
    id, baseUrl: "http://127.0.0.1:8787", userId: "usr_owner", userDisplayName: "Owner", deviceId: id,
    deviceName: "Mac", deviceToken: "", isServerOwner: true, status: "active", securityMode: "plain", appliedRotationIds: [],
    ...overrides
  };
}

function mounted(roomId: string, serverId: string): MountedRoomState {
  return {
    roomId, serverId, mountPath: `Vault Rooms/${roomId}`, crdtEnabled: true, canPushLocalEdits: true,
    files: { "Plan.md": { serverVersion: 3, serverSha256: "s3", localSha256: "s3", dirty: true } },
    pendingCrdtOperations: [
      { operationId: "old_create", kind: "create", relativePath: "Offline.md", queuedAt: "t0", attemptedAt: "t1" },
      { operationId: "old_rename", kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", queuedAt: "t2", attemptedAt: "t3" },
      { operationId: "queued", kind: "create", relativePath: "Later.md", queuedAt: "t4" }
    ]
  };
}

function settingsWith(servers: ServerConnection[], mountedRooms: Record<string, MountedRoomState>): VaultRoomsSettings {
  return { ...structuredClone(DEFAULT_SETTINGS), servers, mountedRooms };
}

describe("moving rooms to a recovered owner connection", () => {
  it("re-links this computer's rooms, keeps their tracking, and resends the old device's attempted operations", () => {
    const lost = connection("dev_lost", { credentialsMissing: true, status: "revoked", revokedForMissingCredentials: true });
    const teammateRelay = connection("dev_member", { baseUrl: "http://192.168.1.20:8787", userId: "usr_me", isServerOwner: false });
    const recovered = connection("dev_recovered", { baseUrl: "http://127.0.0.1:8790" });
    const settings = settingsWith([lost, teammateRelay, recovered], {
      notes: mounted("notes", "dev_lost"),
      shared: mounted("shared", "dev_member")
    });
    settings.activeServerId = "dev_recovered";
    const ids = new Map([["old_create", "new_1"], ["old_rename", "new_2"]]);

    expect(moveRoomsToRecoveredOwner(settings, recovered, ids)).toEqual(["dev_lost"]);

    expect(settings.servers.map((server) => server.id)).toEqual(["dev_member", "dev_recovered"]);
    const notes = settings.mountedRooms.notes!;
    expect(notes.serverId).toBe("dev_recovered");
    expect(notes.files["Plan.md"]).toEqual({ serverVersion: 3, serverSha256: "s3", localSha256: "s3", dirty: true });
    expect(notes.pendingCrdtOperations).toEqual([
      { operationId: "new_1", kind: "create", relativePath: "Offline.md", queuedAt: "t0", attemptedAt: "t1" },
      { operationId: "new_2", kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", queuedAt: "t2", attemptedAt: "t3" },
      { operationId: "queued", kind: "create", relativePath: "Later.md", queuedAt: "t4" }
    ]);
    // A room on someone else's relay is not touched.
    expect(settings.mountedRooms.shared).toEqual(mounted("shared", "dev_member"));
  });

  it("leaves connections for another owner account or another relay identity alone", () => {
    const otherOwner = connection("dev_other_owner", { userId: "usr_someone_else" });
    const otherRelay = connection("dev_other_relay", { serverId: "srv_old" });
    const recovered = connection("dev_recovered", { serverId: "srv_this" });
    const settings = settingsWith([otherOwner, otherRelay, recovered], {
      a: mounted("a", "dev_other_owner"),
      b: mounted("b", "dev_other_relay")
    });

    expect(moveRoomsToRecoveredOwner(settings, recovered)).toEqual([]);
    expect(settings.servers).toHaveLength(3);
    expect(settings.mountedRooms.a!.serverId).toBe("dev_other_owner");
    expect(settings.mountedRooms.b!.serverId).toBe("dev_other_relay");
  });
});

describe("embedded owner receipt recovery", () => {
  it("keeps the exact create payload through settings reload", () => {
    const room = mounted("notes", "dev_old");
    room.pendingCrdtOperations = [
      { kind: "create", relativePath: "A.md", operationId: "op_a", queuedAt: "t0", attemptedAt: "t1", adoptIfExists: true },
      { kind: "rename", oldRelativePath: "B.md", relativePath: "D.md", operationId: "op_b", queuedAt: "t0", attemptedAt: "t1", acknowledgedFor: "C.md" }
    ];
    const settings = settingsWith([connection("dev_old")], { notes: room });
    const loaded = migrateVaultRoomsSettings(JSON.parse(JSON.stringify(settings))).settings;
    expect(loaded.mountedRooms.notes?.pendingCrdtOperations).toEqual(room.pendingCrdtOperations);
  });

  it("asks for the receipt of the name that the relay carried out, not of the one the file has by now", () => {
    const room = mounted("notes", "dev_old");
    room.pendingCrdtOperations = [
      { kind: "rename", oldRelativePath: "B.md", relativePath: "D.md", operationId: "op_b", queuedAt: "t0", attemptedAt: "t1", acknowledgedFor: "C.md" },
      { kind: "rename", oldRelativePath: "E.md", relativePath: "F.md", operationId: "op_e", queuedAt: "t0", attemptedAt: "t1" }
    ];
    const settings = settingsWith([connection("dev_old")], { notes: room });
    expect(ownerRecoveryOperations(settings).map(({ operationId, relativePath }) => [operationId, relativePath])).toEqual([["op_b", "C.md"], ["op_e", "F.md"]]);
  });

  it("retains the original payload and ID when the relay never committed an attempted create", () => {
    const room = mounted("notes", "old");
    const recovered = connection("new");
    const settings = settingsWith([connection("old"), recovered], { notes: room });
    const attempted = structuredClone(room.pendingCrdtOperations![0]);
    moveRoomsToRecoveredOwner(settings, recovered, new Map());
    expect(room.pendingCrdtOperations![0]).toEqual(attempted);
  });

  it("recovers the owner and copies valid receipts even when another entry is invalid", async () => {
    const db = await openSqlJsDb(":memory:");
    try {
      const { repo } = createRelayCore(db);
      const owner = repo.bootstrapServer({ displayName: "Host", deviceName: "Old", tokenSecurity: "plain" });
      const { id: roomId } = repo.createRoom({ name: "Notes", type: "folder", mountName: "Notes", sourcePath: "Notes", ownerUserId: owner.user.id, capabilities: [] });
      const operation = { kind: "create" as const, roomId, deviceId: owner.device.id, relativePath: "A.md", operationId: "op_a" };
      repo.createCrdtFileIdempotent({ ...operation, actorUserId: owner.user.id });
      const rename = { ...operation, kind: "rename" as const, oldRelativePath: "A.md", relativePath: "B.md", operationId: "op_b" };
      repo.renameCrdtFileIdempotent({ ...rename, actorUserId: owner.user.id });
      const recovered = repo.recoverServerOwnerDevice({
        deviceName: "New", tokenSecurity: "plain",
        pending: [{ ...rename, relativePath: "Other.md" }, { ...operation, operationId: "" }, operation]
      });
      expect([...recovered.receiptIds.keys()]).toEqual(["op_a"]);
      expect(repo.replayCrdtCreateReceipt({
        ...operation, deviceId: recovered.device.id, operationId: recovered.receiptIds.get("op_a")!
      })?.result.relativePath).toBe("A.md");
      expect(repo.replayCrdtRenameReceipt(rename)?.relativePath).toBe("B.md");
    } finally {
      await db.close();
    }
  });

  it("replays the assigned collision path and committed rename after restart, then drains later notes", async () => {
    const db = await openSqlJsDb(":memory:");
    try {
      const { repo } = createRelayCore(db);
      const owner = repo.bootstrapServer({ displayName: "Host", deviceName: "Old", tokenSecurity: "plain" });
      const { id: roomId } = repo.createRoom({ name: "Notes", type: "folder", mountName: "Notes", sourcePath: "Notes", ownerUserId: owner.user.id, capabilities: [] });
      const actor = { roomId, actorUserId: owner.user.id, actorDisplayName: "Host", deviceId: owner.device.id };
      const original = repo.createCrdtFile({ ...actor, relativePath: "Plan.md" });
      const created = repo.createCrdtFileIdempotent({ ...actor, relativePath: "Plan.md", operationId: "old_create" });
      expect(created.result.relativePath).not.toEqual(original.relativePath);
      const before = repo.createCrdtFile({ ...actor, relativePath: "A.md" });
      repo.renameCrdtFileIdempotent({ ...actor, oldRelativePath: "A.md", relativePath: "B.md", operationId: "old_rename" });
      const room = mounted(roomId, owner.device.id);
      room.pendingCrdtOperations![0] = { kind: "create", relativePath: "Plan.md", operationId: "old_create", queuedAt: "t0", attemptedAt: "t1", deleteAfterAck: true };
      const settings = settingsWith([connection(owner.device.id, { userId: owner.user.id })], { [roomId]: room });
      const recovery = repo.recoverServerOwnerDevice({ deviceName: "New", tokenSecurity: "plain", pending: ownerRecoveryOperations(settings) });
      const recovered = connection(recovery.device.id, { userId: owner.user.id });
      settings.servers.push(recovered);
      moveRoomsToRecoveredOwner(settings, recovered, recovery.receiptIds);
      const loaded = migrateVaultRoomsSettings(JSON.parse(JSON.stringify(settings))).settings.mountedRooms[roomId]!;
      const newActor = { ...actor, deviceId: recovered.id };
      const deleted: string[] = [];
      const errors: Error[] = [];
      const journal = new CrdtOperationJournal({
        getRoom: () => loaded, canReplay: () => true, persist: async () => undefined,
        pathExists: async (_, path) => path !== "Plan.md",
        create: async (_, relativePath, operationId, options) => repo.createCrdtFileIdempotent({ ...newActor, relativePath, operationId, ...options }).result,
        rename: async (_, oldRelativePath, relativePath, operationId) => repo.renameCrdtFileIdempotent({ ...newActor, oldRelativePath, relativePath, operationId }).result,
        keepSharedPath: async () => undefined,
        onSharedPathKept: () => undefined,
        onDeleteHeld: () => undefined,
        queueDelete: async (_, path, operationId) => {
          expect(operationId).toBe(recovery.receiptIds.get("old_create"));
          const target = repo.getFile(roomId, path)!;
          deleted.push(target.id);
          repo.deleteFile({ roomId, relativePath: path, baseVersion: target.version, actorUserId: owner.user.id, receipt: { operationId: operationId!, deviceId: recovered.id } });
        },
        reconcilePath: async () => undefined,
        resolveCreate: async (_, relativePath, operationId) => repo.createCrdtFileIdempotent({ ...newActor, relativePath, operationId }).result,
        resolveRename: async () => { throw new Error("unexpected CAS"); },
        convertToCas: async () => { throw new Error("unexpected CAS"); },
        onUnsupported: () => { throw new Error("missing receipts"); },
        onReplayError: (_, _op, error) => errors.push(error)
      });
      journal.markSnapshotReady(roomId, true);
      await journal.drain(roomId);
      expect(deleted).toEqual([created.result.fileId]);
      expect(repo.getFile(roomId, "Plan.md")).toMatchObject({ id: original.fileId, deleted_at: null });
      expect(repo.getFile(roomId, created.result.relativePath)?.deleted_at).toBeTruthy();
      expect(errors).toEqual([]);
      expect(loaded.pendingCrdtOperations).toEqual([]);
      expect(repo.getFile(roomId, "B.md")?.id).toBe(before.fileId);
      expect(repo.getFile(roomId, "Later.md")).toBeTruthy();
      expect(repo.replayCrdtCreateReceipt({ ...actor, relativePath: "Plan.md", operationId: "old_create" })?.result).toEqual(created.result);
      expect(() => repo.replayCrdtCreateReceipt({ ...newActor, relativePath: "Plan.md", operationId: "old_create" }))
        .toThrow(expect.objectContaining({ code: "CRDT_OPERATION_DEVICE_MISMATCH" }));
    } finally {
      await db.close();
    }
  });
});
