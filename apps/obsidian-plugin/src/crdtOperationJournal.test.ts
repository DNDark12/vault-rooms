import { describe, expect, it, vi } from "vitest";
import type { MountedRoomState } from "./syncClient.js";
import { CrdtOperationJournal, JournalDeleteHeldError, type CrdtOperationJournalDeps } from "./crdtOperationJournal.js";
import { ConnectionLostError, CrdtRejectedError } from "./crdtSession.js";

function room(): MountedRoomState {
  return {
    roomId: "room_1",
    serverId: "server_1",
    mountPath: "Shared",
    files: {},
    crdtEnabled: true,
    canPushLocalEdits: true,
    pendingCrdtOperations: []
  };
}

function harness(initialRoom = room(), overrides: Partial<CrdtOperationJournalDeps> = {}) {
  const rooms = new Map([[initialRoom.roomId, initialRoom]]);
  const existingPaths = new Set<string>();
  const sends: Array<{ kind: "create" | "rename"; operationId: string; oldRelativePath?: string; relativePath: string }> = [];
  const deletes: string[] = [];
  const kept: Array<{ relativePath: string; movedTo: string }> = [];
  const held = vi.fn();
  const reconciled: string[] = [];
  const persistSnapshots: string[] = [];
  const unsupported = vi.fn();
  let sequence = 0;
  const journal = new CrdtOperationJournal({
    getRoom: (roomId) => rooms.get(roomId),
    persist: async () => {
      persistSnapshots.push(JSON.stringify(initialRoom.pendingCrdtOperations ?? []));
    },
    canReplay: (candidate) => candidate.serverId === "server_1" && candidate.canPushLocalEdits === true,
    pathExists: async (_roomId, relativePath) => existingPaths.has(relativePath),
    create: async (_roomId, relativePath, operationId) => {
      sends.push({ kind: "create", operationId, relativePath });
      return { relativePath };
    },
    rename: async (_roomId, oldRelativePath, relativePath, operationId) => {
      sends.push({ kind: "rename", operationId, oldRelativePath, relativePath });
      return { relativePath };
    },
    resolveCreate: async (_roomId, relativePath) => ({ relativePath }),
    resolveRename: async (_roomId, _oldRelativePath, relativePath) => ({ relativePath }),
    reconcilePath: async (_roomId, relativePath) => {
      reconciled.push(relativePath);
    },
    queueDelete: async (_roomId, relativePath) => {
      deletes.push(relativePath);
    },
    keepSharedPath: async () => undefined,
    onSharedPathKept: (_roomId, relativePath, movedTo) => {
      kept.push({ relativePath, movedTo });
    },
    onDeleteHeld: held,
    convertToCas: async () => undefined,
    onUnsupported: unsupported,
    onReplayError: vi.fn(),
    createOperationId: () => `op_${++sequence}`,
    now: () => `2026-08-03T00:00:0${sequence}.000Z`,
    ...overrides
  });
  return { journal, initialRoom, existingPaths, sends, deletes, kept, held, reconciled, persistSnapshots, unsupported };
}

describe("CrdtOperationJournal", () => {
  it("persists an offline create and replays it only after a receipt-capable room snapshot", async () => {
    const h = harness();
    h.existingPaths.add("Offline.md");

    await h.journal.recordCreate("room_1", "Offline.md");
    expect(h.sends).toEqual([]);
    expect(h.initialRoom.pendingCrdtOperations).toEqual([
      expect.objectContaining({ operationId: "op_1", kind: "create", relativePath: "Offline.md" })
    ]);

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(h.sends).toEqual([{ kind: "create", operationId: "op_1", relativePath: "Offline.md" }]);
    expect(h.initialRoom.pendingCrdtOperations).toEqual([]);
    expect(h.persistSnapshots.some((snapshot) => snapshot.includes("attemptedAt"))).toBe(true);
  });

  it.each([true, false])("holds attempted bundle renames without deleting reused names or blocking unrelated work (live=%s)", async (live) => {
    const state = room();
    state.crdtEnabled = live;
    state.blockExecutables = true;
    const held = [
      { kind: "rename" as const, oldRelativePath: "A.md", relativePath: "Kit.app/A.md", operationId: "into", queuedAt: "t", attemptedAt: "t1" },
      { kind: "rename" as const, oldRelativePath: "Kit.app/B.md", relativePath: "B.md", operationId: "out", queuedAt: "t", attemptedAt: "t2" },
      { kind: "rename" as const, oldRelativePath: "B.md", relativePath: "C.md", operationId: "later", queuedAt: "t" }
    ];
    state.pendingCrdtOperations = [...structuredClone(held),
      { kind: "create", relativePath: "Independent.md", operationId: "safe", queuedAt: "t" }];
    const convertToCas = vi.fn().mockResolvedValue(undefined);
    const resolveRename = vi.fn(async (_id: string, _old: string, path: string) => ({ relativePath: path }));
    const h = harness(state, { convertToCas, resolveRename });
    for (const path of ["Kit.app/A.md", "C.md", "Independent.md"]) h.existingPaths.add(path);
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(h.deletes).toEqual([]);
    expect(state.pendingCrdtOperations).toEqual(held);
    expect(resolveRename).not.toHaveBeenCalled();
    if (live) expect(h.sends.map((op) => op.operationId)).toEqual(["safe"]);
    else expect(convertToCas).toHaveBeenCalledTimes(1);
    state.blockExecutables = false;
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(h.deletes).toEqual([]);
    expect(state.pendingCrdtOperations).toEqual([]);
    if (live) expect(h.sends.map((op) => op.operationId)).toEqual(["safe", "into", "out", "later"]);
    else expect(resolveRename).toHaveBeenCalledWith("room_1", "A.md", "Kit.app/A.md", "into");
  });

  it("retains the receipt ID when the relay blocks a replay before the policy refresh", async () => {
    const state = room();
    const attempted = { kind: "rename" as const, oldRelativePath: "A.md", relativePath: "Kit.app/A.md", operationId: "lost", queuedAt: "t", attemptedAt: "t1" };
    state.pendingCrdtOperations = [{ ...attempted }, { kind: "create", relativePath: "Safe.md", operationId: "safe", queuedAt: "t" }];
    const rename = vi.fn().mockRejectedValue(new CrdtRejectedError("BLOCKED_FILE_TYPE", "blocked"));
    const h = harness(state, { rename });
    h.existingPaths.add("Kit.app/A.md");
    h.existingPaths.add("Safe.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(state.pendingCrdtOperations).toEqual([attempted]);
    expect(h.sends.map((op) => op.operationId)).toEqual(["safe"]);
    expect(h.deletes).toEqual([]);
  });

  it.each([true, false])("keeps the journal retryable when a guarded delete fails (live=%s)", async (live) => {
    const state = room();
    state.crdtEnabled = live;
    state.blockExecutables = live;
    const move = {
      operationId: "move", kind: "rename" as const, oldRelativePath: "A.md", queuedAt: "t",
      relativePath: live ? "Kit.app/A.md" : "B.md",
      ...(!live && { attemptedAt: "t1", deleteAfterAck: true as const })
    };
    state.pendingCrdtOperations = [{ ...move }];
    const offline = new Error("offline");
    const remove = vi.fn().mockRejectedValueOnce(offline).mockResolvedValue(undefined);
    const onReplayError = vi.fn();
    const h = harness(state, { keepSharedPath: remove, convertToCas: remove, onReplayError });
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(onReplayError).toHaveBeenCalledWith("room_1", move, offline);
    expect(state.pendingCrdtOperations).toEqual([move]);
    expect(h.kept).toEqual([]);
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(state.pendingCrdtOperations).toEqual([]);
    expect(h.kept).toEqual(live ? [{ relativePath: "A.md", movedTo: "Kit.app/A.md" }] : []);
  });

  it("settles queued operations for file types the room refuses instead of holding up the notes behind them", async () => {
    const blockingRoom = room();
    blockingRoom.blockExecutables = true;
    blockingRoom.pendingCrdtOperations = [
      // Queued before the room started blocking: a note inside an app bundle, then an ordinary note.
      { operationId: "q_1", kind: "create", relativePath: "Tool.app/Readme.md", queuedAt: "2026-08-03T00:00:00.000Z" },
      { operationId: "q_2", kind: "create", relativePath: "Plan.md", queuedAt: "2026-08-03T00:00:01.000Z" },
      // A shared note moved into a bundle leaves the room; a note moved out of one is a plain create.
      { operationId: "q_3", kind: "rename", oldRelativePath: "Shared.md", relativePath: "Kit.app/Shared.md", queuedAt: "2026-08-03T00:00:02.000Z" },
      { operationId: "q_4", kind: "rename", oldRelativePath: "Kit.app/Old.md", relativePath: "Old.md", queuedAt: "2026-08-03T00:00:03.000Z" }
    ];
    const onReplayError = vi.fn();
    const h = harness(blockingRoom, { onReplayError });
    for (const path of ["Tool.app/Readme.md", "Plan.md", "Kit.app/Shared.md", "Old.md"]) h.existingPaths.add(path);

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(h.sends).toEqual([
      { kind: "create", operationId: "q_2", relativePath: "Plan.md" },
      { kind: "create", operationId: "op_1", relativePath: "Old.md" }
    ]);
    // The unsent move never reached the relay, so the shared note stays in the room.
    expect(h.deletes).toEqual([]);
    expect(h.kept).toEqual([{ relativePath: "Shared.md", movedTo: "Kit.app/Shared.md" }]);
    expect(onReplayError).not.toHaveBeenCalled();
    expect(h.initialRoom.pendingCrdtOperations).toEqual([]);
  });

  it.each([true, false])("holds an unverifiable delete while dependent work waits and independent work replays (live=%s)", async (live) => {
    const state = room();
    state.crdtEnabled = live;
    state.pendingCrdtOperations = [
      { operationId: "gone", kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", queuedAt: "t0", attemptedAt: "t1", deleteAfterAck: true },
      { operationId: "again", kind: "create", relativePath: "B.md", queuedAt: "t2" },
      { operationId: "plan", kind: "create", relativePath: "Plan.md", queuedAt: "t3" }
    ];
    const hold = vi.fn().mockRejectedValue(new JournalDeleteHeldError("unverifiable"));
    const converted: string[] = [];
    const h = harness(state, live ? { queueDelete: hold } : {
      convertToCas: async (_roomId, operation) => {
        if (operation.operationId === "gone") throw new JournalDeleteHeldError("unverifiable");
        converted.push(operation.operationId);
      },
      queueDelete: hold
    });
    h.existingPaths.add("B.md");
    h.existingPaths.add("Plan.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(state.pendingCrdtOperations).toEqual([
      expect.objectContaining({ operationId: "gone", heldDelete: { reason: "unverifiable", relativePath: "B.md" } }),
      expect.objectContaining({ operationId: "again" })
    ]);
    if (live) expect(h.sends.map((send) => send.operationId)).toEqual(["gone", "plan"]);
    else expect(converted).toEqual(["plan"]);
    expect(h.held).toHaveBeenCalledTimes(1);

    // A later replay retries the held delete first; once it settles, the waiting create follows.
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(h.held).toHaveBeenCalledTimes(1);
    hold.mockResolvedValue(undefined);
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(state.pendingCrdtOperations).toEqual([]);
    if (live) expect(h.sends.map((send) => send.operationId)).toEqual(["gone", "plan", "again"]);
    else expect(converted).toEqual(["plan", "again"]);
  });

  it("preserves the adopt flag only for creates that already carry it in the legacy journal", async () => {
    const recoveredRoom = room();
    recoveredRoom.pendingCrdtOperations = [
      { operationId: "new_1", kind: "create", relativePath: "Offline.md", queuedAt: "2026-08-03T00:00:00.000Z", adoptIfExists: true },
      { operationId: "new_2", kind: "create", relativePath: "Fresh.md", queuedAt: "2026-08-03T00:00:01.000Z" }
    ];
    const createOptions: Array<{ relativePath: string; adoptIfExists?: boolean }> = [];
    const h = harness(recoveredRoom, {
      create: async (_roomId, relativePath, _operationId, options) => {
        createOptions.push({ relativePath, adoptIfExists: options?.adoptIfExists });
        return { relativePath };
      }
    });
    h.existingPaths.add("Offline.md");
    h.existingPaths.add("Fresh.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(createOptions).toEqual([
      { relativePath: "Offline.md", adoptIfExists: true },
      { relativePath: "Fresh.md", adoptIfExists: undefined }
    ]);
  });

  it.each(["renamed", "deleted"])("tells an open create once the file of the new note was %s", async (change) => {
    const away: Array<boolean | undefined> = [];
    const h = harness(room(), {
      create: async (_roomId, relativePath, _operationId, options) => {
        away.push(options?.isFileAway?.());
        if (change === "deleted") await h.journal.recordDelete("room_1", relativePath);
        else await h.journal.recordRename("room_1", relativePath, "Moved.md");
        away.push(options?.isFileAway?.());
        return { relativePath };
      }
    });
    h.existingPaths.add("New.md");
    h.existingPaths.add("Moved.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.recordCreate("room_1", "New.md");
    await h.journal.drain("room_1");
    expect(away).toEqual([false, true]);
  });

  it("resolves the same create payload if live editing was disabled before replay", async () => {
    const disabled = room();
    disabled.crdtEnabled = false;
    disabled.pendingCrdtOperations = [
      { kind: "create", operationId: "old", relativePath: "Held.md", queuedAt: "t0", attemptedAt: "t1", adoptIfExists: true }
    ];
    const resolveCreate = vi.fn().mockResolvedValue({ relativePath: "Held.md" });
    const h = harness(disabled, { resolveCreate });
    h.existingPaths.add("Held.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(resolveCreate).toHaveBeenCalledWith("room_1", "Held.md", "old", true);
  });

  it("converts an unattempted create to the CAS lane when live editing was disabled", async () => {
    const disabledRoom = room();
    disabledRoom.crdtEnabled = false;
    const convertToCas = vi.fn().mockResolvedValue(undefined);
    const h = harness(disabledRoom, { convertToCas } as never);
    h.existingPaths.add("Offline.md");
    await h.journal.recordCreate("room_1", "Offline.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(convertToCas).toHaveBeenCalledWith(
      "room_1",
      expect.objectContaining({ kind: "create", relativePath: "Offline.md" }),
      { committed: false, relativePath: "Offline.md" },
      expect.any(Function)
    );
    expect(disabledRoom.pendingCrdtOperations).toEqual([]);
    expect(h.sends).toEqual([]);
  });

  it("resolves an attempted rename before converting its rebased final path to CAS", async () => {
    const disabledRoom = room();
    disabledRoom.crdtEnabled = false;
    disabledRoom.pendingCrdtOperations = [
      {
        operationId: "op_attempted",
        kind: "rename",
        oldRelativePath: "A.md",
        relativePath: "B.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z"
      },
      {
        operationId: "op_follower",
        kind: "rename",
        oldRelativePath: "B.md",
        relativePath: "C.md",
        queuedAt: "2026-08-03T00:00:02.000Z"
      }
    ];
    const convertToCas = vi.fn().mockResolvedValue(undefined);
    const resolveRename = vi.fn().mockRejectedValue(
      new CrdtRejectedError("CRDT_DISABLED", "Live editing is turned off for this room.")
    );
    const h = harness(disabledRoom, { convertToCas, resolveRename } as never);
    h.existingPaths.add("C.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(resolveRename).toHaveBeenCalledWith("room_1", "A.md", "B.md", "op_attempted");
    expect(convertToCas).toHaveBeenCalledOnce();
    expect(convertToCas).toHaveBeenCalledWith(
      "room_1",
      expect.objectContaining({ kind: "rename", oldRelativePath: "A.md", relativePath: "C.md" }),
      { committed: false, relativePath: "C.md" },
      expect.any(Function)
    );
    expect(disabledRoom.pendingCrdtOperations).toEqual([]);
  });

  it("turns an uncommitted attempted create plus offline rename into one CAS create", async () => {
    const disabledRoom = room();
    disabledRoom.crdtEnabled = false;
    disabledRoom.pendingCrdtOperations = [
      {
        operationId: "op_attempted",
        kind: "create",
        relativePath: "A.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z"
      },
      {
        operationId: "op_follower",
        kind: "rename",
        oldRelativePath: "A.md",
        relativePath: "B.md",
        queuedAt: "2026-08-03T00:00:02.000Z"
      }
    ];
    const convertToCas = vi.fn().mockResolvedValue(undefined);
    const resolveCreate = vi.fn().mockRejectedValue(
      new CrdtRejectedError("CRDT_DISABLED", "Live editing is turned off for this room.")
    );
    const h = harness(disabledRoom, { convertToCas, resolveCreate });
    h.existingPaths.add("B.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(resolveCreate).toHaveBeenCalledWith("room_1", "A.md", "op_attempted", undefined);
    expect(convertToCas).toHaveBeenCalledOnce();
    expect(convertToCas).toHaveBeenCalledWith(
      "room_1",
      expect.objectContaining({ kind: "create", relativePath: "B.md" }),
      { committed: false, relativePath: "B.md" },
      expect.any(Function)
    );
    expect(disabledRoom.pendingCrdtOperations).toEqual([]);
  });

  it("rebases an offline rename onto a committed receipt path before moving it to CAS", async () => {
    const disabledRoom = room();
    disabledRoom.crdtEnabled = false;
    disabledRoom.pendingCrdtOperations = [
      {
        operationId: "op_attempted",
        kind: "create",
        relativePath: "A.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z"
      },
      {
        operationId: "op_follower",
        kind: "rename",
        oldRelativePath: "A.md",
        relativePath: "B.md",
        queuedAt: "2026-08-03T00:00:02.000Z"
      }
    ];
    const convertToCas = vi.fn().mockResolvedValue(undefined);
    const resolveCreate = vi.fn().mockResolvedValue({ relativePath: "A 1.md" });
    const h = harness(disabledRoom, { convertToCas, resolveCreate });
    h.existingPaths.add("B.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(convertToCas).toHaveBeenCalledOnce();
    expect(convertToCas).toHaveBeenCalledWith(
      "room_1",
      expect.objectContaining({ kind: "rename", oldRelativePath: "A 1.md", relativePath: "B.md" }),
      { committed: false, relativePath: "B.md" },
      expect.any(Function)
    );
    expect(disabledRoom.pendingCrdtOperations).toEqual([]);
  });

  it("coalesces only unattempted payloads and appends a new operation after the first send", async () => {
    const h = harness();
    h.existingPaths.add("Final.md");
    await h.journal.recordCreate("room_1", "Draft.md");
    await h.journal.recordRename("room_1", "Draft.md", "Final.md");
    expect(h.initialRoom.pendingCrdtOperations).toEqual([
      expect.objectContaining({ operationId: "op_1", kind: "create", relativePath: "Final.md" })
    ]);

    const attempted = room();
    attempted.pendingCrdtOperations = [
      {
        operationId: "op_existing",
        kind: "create",
        relativePath: "Draft.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z"
      }
    ];
    const afterSend = harness(attempted);
    await afterSend.journal.recordRename("room_1", "Draft.md", "Final.md");
    expect(attempted.pendingCrdtOperations).toEqual([
      expect.objectContaining({ operationId: "op_existing", kind: "create", relativePath: "Draft.md" }),
      expect.objectContaining({ operationId: "op_1", kind: "rename", oldRelativePath: "Draft.md", relativePath: "Final.md" })
    ]);
  });

  it("reduces chained renames and keeps independent operation order", async () => {
    const h = harness();
    await h.journal.recordRename("room_1", "A.md", "B.md");
    await h.journal.recordCreate("room_1", "Independent.md");
    await h.journal.recordRename("room_1", "B.md", "C.md");

    expect(h.initialRoom.pendingCrdtOperations).toEqual([
      expect.objectContaining({ operationId: "op_1", kind: "rename", oldRelativePath: "A.md", relativePath: "C.md" }),
      expect.objectContaining({ operationId: "op_2", kind: "create", relativePath: "Independent.md" })
    ]);
  });

  it("reduces deletes without losing an ambiguous attempted operation", async () => {
    const unattempted = harness();
    await unattempted.journal.recordCreate("room_1", "Gone.md");
    expect(await unattempted.journal.recordDelete("room_1", "Gone.md")).toEqual({ handled: true });
    expect(unattempted.initialRoom.pendingCrdtOperations).toEqual([]);

    const attemptedRoom = room();
    attemptedRoom.pendingCrdtOperations = [
      {
        operationId: "op_attempted",
        kind: "rename",
        oldRelativePath: "Old.md",
        relativePath: "New.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z"
      }
    ];
    const attempted = harness(attemptedRoom);
    expect(await attempted.journal.recordDelete("room_1", "New.md")).toEqual({ handled: true });
    expect(attemptedRoom.pendingCrdtOperations?.[0]).toMatchObject({ deleteAfterAck: true });
  });

  it("reduces rename deletes back to the server path, including a mixed attempted lineage", async () => {
    const unattempted = harness();
    await unattempted.journal.recordRename("room_1", "A.md", "B.md");
    expect(await unattempted.journal.recordDelete("room_1", "B.md")).toEqual({
      handled: false,
      relativePath: "A.md"
    });
    expect(unattempted.initialRoom.pendingCrdtOperations).toEqual([]);

    const mixedRoom = room();
    mixedRoom.pendingCrdtOperations = [
      {
        operationId: "op_attempted",
        kind: "rename",
        oldRelativePath: "A.md",
        relativePath: "B.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z"
      }
    ];
    const mixed = harness(mixedRoom);
    await mixed.journal.recordRename("room_1", "B.md", "C.md");
    expect(await mixed.journal.recordDelete("room_1", "C.md")).toEqual({ handled: true });
    expect(mixedRoom.pendingCrdtOperations).toEqual([
      expect.objectContaining({ operationId: "op_attempted", relativePath: "B.md", deleteAfterAck: true })
    ]);

    const ordinary = harness();
    expect(await ordinary.journal.recordDelete("room_1", "Existing.md")).toEqual({
      handled: false,
      relativePath: "Existing.md"
    });
  });

  it("resolves an attempted operation receipt before durably queueing its later delete", async () => {
    const attemptedRoom = room();
    attemptedRoom.pendingCrdtOperations = [
      {
        operationId: "op_attempted_create",
        kind: "create",
        relativePath: "Gone.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z",
        deleteAfterAck: true
      }
    ];
    const resolveCreate = vi.fn().mockResolvedValue({ relativePath: "Gone 1.md" });
    const h = harness(attemptedRoom, { resolveCreate });
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(resolveCreate).toHaveBeenCalledWith("room_1", "Gone.md", "op_attempted_create", undefined);
    // Opened, the note would move a file that has its old name by now.
    expect(h.sends).toEqual([]);
    expect(h.deletes).toEqual(["Gone 1.md"]);
    expect(attemptedRoom.pendingCrdtOperations).toEqual([]);
  });

  it("queues an attempted rename's delete exactly once", async () => {
    const attemptedRoom = room();
    attemptedRoom.pendingCrdtOperations = [
      {
        operationId: "op_attempted_rename",
        kind: "rename",
        oldRelativePath: "Old.md",
        relativePath: "Gone.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z",
        deleteAfterAck: true
      }
    ];
    const h = harness(attemptedRoom);

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(h.sends).toEqual([
      { kind: "rename", operationId: "op_attempted_rename", oldRelativePath: "Old.md", relativePath: "Gone.md" }
    ]);
    expect(h.deletes).toEqual(["Gone.md"]);
  });

  it("retains an attempted operation when the transport disconnects during replay", async () => {
    let rejectSend!: (error: Error) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const h = harness(room(), {
      create: async () => new Promise((_, reject) => {
        rejectSend = reject;
        markStarted();
      })
    });
    h.existingPaths.add("Offline.md");
    await h.journal.recordCreate("room_1", "Offline.md");

    h.journal.markSnapshotReady("room_1", true);
    await started;
    h.journal.markDisconnected();
    rejectSend(new Error("transport closed"));
    await h.journal.drain("room_1");

    expect(h.initialRoom.pendingCrdtOperations).toEqual([
      expect.objectContaining({ operationId: "op_1", relativePath: "Offline.md", attemptedAt: expect.any(String) })
    ]);
  });

  it("keeps the journal intact and warns instead of retrying against an older relay", async () => {
    const h = harness();
    h.existingPaths.add("Offline.md");
    await h.journal.recordCreate("room_1", "Offline.md");

    h.journal.markSnapshotReady("room_1", false);
    await h.journal.drain("room_1");

    expect(h.sends).toEqual([]);
    expect(h.initialRoom.pendingCrdtOperations).toHaveLength(1);
    expect(h.unsupported).toHaveBeenCalledWith("room_1");
  });

  it("shows the older-relay warning only once across reconnects", async () => {
    const h = harness();
    h.existingPaths.add("Offline.md");
    await h.journal.recordCreate("room_1", "Offline.md");

    h.journal.markSnapshotReady("room_1", false);
    await h.journal.drain("room_1");
    h.journal.markDisconnected();
    h.journal.markSnapshotReady("room_1", false);
    await h.journal.drain("room_1");

    expect(h.unsupported).toHaveBeenCalledOnce();
  });

  it.each([true, false])("releases the name of a new note whose file was deleted while nothing watched it (live=%s)", async (live) => {
    const state = room();
    state.crdtEnabled = live;
    const onReplayError = vi.fn();
    const onNameReleased = vi.fn();
    const onFileMissing = vi.fn(async () => undefined);
    const h = harness(state, { onReplayError, onNameReleased, onFileMissing });
    await h.journal.recordCreate("room_1", "Missing.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(h.sends).toEqual([]);
    expect(state.pendingCrdtOperations).toEqual([]);
    expect(onFileMissing).toHaveBeenCalledExactlyOnceWith("room_1", ["Missing.md"]);
    expect(onNameReleased).toHaveBeenCalledWith("room_1");
    // Nobody else has seen the note.
    expect(onReplayError).not.toHaveBeenCalled();
  });

  it("gives up the renames of a file that is gone, says so, and goes on with the others", async () => {
    const state = room();
    state.pendingCrdtOperations = [
      { operationId: "first", kind: "rename", oldRelativePath: "Shared.md", relativePath: "Draft.md", queuedAt: "t0" },
      { operationId: "other", kind: "create", relativePath: "Plan.md", queuedAt: "t1" },
      { operationId: "second", kind: "rename", oldRelativePath: "Draft.md", relativePath: "Final.md", queuedAt: "t2" }
    ];
    const onReplayError = vi.fn();
    const onFileMissing = vi.fn(async () => undefined);
    const h = harness(state, { onReplayError, onFileMissing });
    h.existingPaths.add("Plan.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(h.sends).toEqual([{ kind: "create", operationId: "other", relativePath: "Plan.md" }]);
    expect(state.pendingCrdtOperations).toEqual([]);
    expect(onFileMissing).toHaveBeenCalledExactlyOnceWith("room_1", expect.arrayContaining(["Shared.md", "Draft.md", "Final.md"]));
    expect(onReplayError).toHaveBeenCalledExactlyOnceWith("room_1", expect.objectContaining({ operationId: "first" }), expect.objectContaining({ code: "LOCAL_PATH_MISSING" }));
  });

  it("protects the shared name of a renamed note from its delete until that is recorded", async () => {
    const h = harness();
    await h.journal.recordRename("room_1", "Shared.md", "Draft.md");
    const recorded = h.journal.recordDelete("room_1", "Draft.md");
    expect(h.journal.isPathProtected("room_1", "shared.md")).toBe(true);
    expect(await recorded).toEqual({ handled: false, relativePath: "Shared.md" });
    expect(h.journal.isPathProtected("room_1", "Shared.md")).toBe(true);
    h.journal.deleteSettled("room_1", "Shared.md");
    expect(h.journal.isPathProtected("room_1", "Shared.md")).toBe(false);
  });

  it.each([false, true])("deletes a renamed note when the app closed right after the relay's answer (the name was taken: %s)", async (taken) => {
    const state = room();
    let saved = "";
    let answered = () => undefined as void;
    const answer = new Promise<void>((resolve) => { answered = resolve; });
    const h = harness(state, {
      rename: (_roomId, oldRelativePath) => {
        // The tracking moves to the new name, and the settings are saved before the journal goes on.
        h.journal.noteRenamed("room_1", oldRelativePath, taken ? "Plan (B).md" : "Plan.md");
        saved = JSON.stringify(state);
        answered();
        return new Promise(() => undefined);
      }
    });
    h.existingPaths.add("Plan.md");
    await h.journal.recordRename("room_1", "Draft.md", "Plan.md");
    h.journal.markSnapshotReady("room_1", true);
    await answer;

    const sent = vi.fn(async () => ({ relativePath: "Plan (B).md" }));
    const next = harness(JSON.parse(saved) as MountedRoomState, { rename: sent });
    await next.journal.recordDelete("room_1", "Plan.md");
    next.journal.markSnapshotReady("room_1", true);
    await next.journal.drain("room_1");
    expect(next.deletes).toEqual([taken ? "Plan (B).md" : "Plan.md"]);
    // Only the relay's answer tells the other name.
    expect(sent).toHaveBeenCalledTimes(taken ? 1 : 0);
  });

  it("asks the relay again under the same id when the room was unmounted while the relay worked on it", async () => {
    let unmounted = true;
    const ids: string[] = [];
    const h = harness(room(), {
      create: async (_roomId, relativePath, operationId) => {
        ids.push(operationId);
        if (unmounted) throw new CrdtRejectedError("SESSION_INVALIDATED", "The CRDT document identity changed while opening it.");
        return { relativePath };
      }
    });
    h.existingPaths.add("Plan.md");
    await h.journal.recordCreate("room_1", "Plan.md");
    await h.journal.drain("room_1");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(h.initialRoom.pendingCrdtOperations).toEqual([expect.objectContaining({ operationId: ids[0], attemptedAt: expect.any(String) })]);
    unmounted = false;
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(ids).toEqual([ids[0], ids[0]]);
    expect(h.initialRoom.pendingCrdtOperations).toEqual([]);
  });

  it("tries again soon when a file could not be read", async () => {
    const retryLater = vi.fn();
    let locked = true;
    const h = harness(room(), {
      retryLater,
      onReplayError: () => undefined,
      create: async (_roomId, relativePath) => {
        if (locked) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
        return { relativePath };
      }
    });
    h.existingPaths.add("Plan.md");
    await h.journal.recordCreate("room_1", "Plan.md");
    await h.journal.drain("room_1");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(retryLater).toHaveBeenCalledExactlyOnceWith("room_1");
    locked = false;
    h.journal.resume("room_1");
    await h.journal.drain("room_1");
    expect(h.initialRoom.pendingCrdtOperations).toEqual([]);
  });

  it("replays the same persisted operationId after a restart-style reconstruction", async () => {
    const persisted = room();
    persisted.pendingCrdtOperations = [
      { operationId: "op_persisted", kind: "create", relativePath: "Restart.md", queuedAt: "2026-08-03T00:00:00.000Z" }
    ];
    const h = harness(persisted);
    h.existingPaths.add("Restart.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(h.sends).toEqual([{ kind: "create", operationId: "op_persisted", relativePath: "Restart.md" }]);
  });

  it("makes an explicitly rejected payload editable again under a fresh operation ID", async () => {
    const rejected = new CrdtRejectedError("FILE_EXISTS", "That path already exists.");
    const pendingRoom = room();
    pendingRoom.pendingCrdtOperations = [
      {
        operationId: "op_rejected",
        kind: "rename",
        oldRelativePath: "Old.md",
        relativePath: "Taken.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z"
      }
    ];
    const h = harness(pendingRoom, { rename: async () => Promise.reject(rejected) });
    h.existingPaths.add("Taken.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(pendingRoom.pendingCrdtOperations?.[0]).not.toHaveProperty("attemptedAt");

    h.journal.markDisconnected();
    await h.journal.recordRename("room_1", "Taken.md", "Available.md");
    expect(pendingRoom.pendingCrdtOperations).toEqual([
      expect.objectContaining({
        operationId: "op_1",
        kind: "rename",
        oldRelativePath: "Old.md",
        relativePath: "Available.md"
      })
    ]);
  });

  it.each([true, false])("trusts a rename made while connected only when this device has the note (has it: %s)", async (known) => {
    const state = room();
    const rename = vi.fn(async (_roomId: string, _oldRelativePath: string, relativePath: string) => ({ relativePath }));
    const onRenameHeld = vi.fn();
    const h = harness(state, { rename, onRenameHeld, isRenameChecked: () => false, isNameShared: () => true, isNoteKnown: () => known });
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    h.existingPaths.add("New.md");
    await h.journal.recordRename("room_1", "Old.md", "New.md");
    await h.journal.drain("room_1");
    // Otherwise a teammate's rename took the note away first, and the old name may be another note's.
    expect(rename).toHaveBeenCalledTimes(known ? 1 : 0);
    expect(onRenameHeld).toHaveBeenCalledTimes(known ? 0 : 1);
  });

  it.each([true, false])("asks a relay that checks renames for a missing identity instead of renaming by name (told: %s)", async (told) => {
    const rename = vi.fn(async (_roomId: string, _oldRelativePath: string, relativePath: string) => ({ relativePath }));
    const onRenameHeld = vi.fn();
    const onNameReleased = vi.fn();
    const releaseRenamedNote = vi.fn(async () => undefined);
    let isIdentified = false;
    // The last snapshot is older than the note.
    let isNameShared = false;
    const h = harness(room(), { rename, onRenameHeld, onNameReleased, releaseRenamedNote, renamesAreChecked: () => true, isRenameChecked: () => isIdentified, isNameShared: () => isNameShared });
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    h.existingPaths.add("New.md");
    await h.journal.recordRename("room_1", "Old.md", "New.md");
    await h.journal.drain("room_1");
    h.journal.resume("room_1");
    await h.journal.drain("room_1");
    expect(onNameReleased).toHaveBeenCalledOnce();
    expect([rename, onRenameHeld, releaseRenamedNote].map((call) => call.mock.calls.length)).toEqual([0, 0, 0]);

    isIdentified = told;
    isNameShared = true;
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect([rename, onRenameHeld, releaseRenamedNote].map((call) => call.mock.calls.length)).toEqual(told ? [1, 0, 0] : [0, 1, 0]);
  });

  it("saves the answer to a rename that it made up itself before the text of the note is shared", async () => {
    const state = room();
    state.pendingCrdtOperations = [
      { operationId: "op_rename", kind: "rename", oldRelativePath: "Note (B).md", relativePath: "Note (B) 2.md", queuedAt: "today", generatedName: "Note (B) 2.md" }
    ];
    const saved: unknown[] = [];
    const h: ReturnType<typeof harness> = harness(state, { reconcilePath: async () => { saved.push(JSON.parse(h.persistSnapshots.at(-1)!)); } });
    h.existingPaths.add("Note (B) 2.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(saved).toEqual([[expect.objectContaining({ operationId: "op_rename", acknowledgedFor: "Note (B) 2.md" })]]);
    expect(state.pendingCrdtOperations).toEqual([]);
  });

  it.each([true, false])("does not take the rename of a new note for one of the file with the name it was given (live=%s)", async (live) => {
    const state = room();
    state.crdtEnabled = live;
    state.pendingCrdtOperations = [
      { operationId: "op_mine", kind: "create", relativePath: "Note.md", queuedAt: "today", attemptedAt: "today" },
      { operationId: "op_other", kind: "create", relativePath: "Note (B).md", queuedAt: "today" },
      { operationId: "op_edge", kind: "rename", oldRelativePath: "Mine.md", relativePath: "Edge.md", queuedAt: "today" },
      { operationId: "op_rename", kind: "rename", oldRelativePath: "Note.md", relativePath: "Mine.md", queuedAt: "today" }
    ];
    const done: unknown[] = [];
    const h = harness(state, {
      create: async (_roomId, relativePath) => {
        done.push(["create", relativePath]);
        return { relativePath: relativePath === "Note.md" ? "Note (B).md" : relativePath };
      },
      rename: async (_roomId, oldRelativePath, relativePath) => { done.push(["rename", oldRelativePath, relativePath]); return { relativePath }; },
      resolveCreate: async () => ({ relativePath: "Note (B).md" }),
      convertToCas: async (_roomId, operation) => {
        done.push(operation.kind === "create" ? ["create", operation.relativePath] : ["rename", operation.oldRelativePath, operation.relativePath]);
      }
    });
    for (const path of ["Note (B).md", "Edge.md", "Mine.md"]) h.existingPaths.add(path);
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(done).toEqual([
      ...(live ? [["create", "Note.md"]] : []), ["rename", "Mine.md", "Edge.md"], ["rename", "Note (B).md", "Mine.md"], ["create", "Note (B).md"]
    ]);
    expect(state.pendingCrdtOperations).toEqual([]);
  });

  it("keeps the order of what depends on the file with the name that a new note was given", async () => {
    const state = room();
    state.pendingCrdtOperations = [
      { operationId: "op_mine", kind: "create", relativePath: "Note.md", queuedAt: "today", attemptedAt: "today" },
      { operationId: "op_moved", kind: "rename", oldRelativePath: "One.md", relativePath: "Note (B).md", queuedAt: "today" },
      { operationId: "op_again", kind: "create", relativePath: "One.md", queuedAt: "today" },
      { operationId: "op_rename", kind: "rename", oldRelativePath: "Note.md", relativePath: "Mine.md", queuedAt: "today" }
    ];
    const done: string[] = [];
    const h = harness(state, {
      create: async (_roomId, relativePath) => { done.push(relativePath); return { relativePath: relativePath === "Note.md" ? "Note (B).md" : relativePath }; },
      rename: async (_roomId, oldRelativePath, relativePath) => { done.push(`${oldRelativePath} -> ${relativePath}`); return { relativePath }; }
    });
    for (const path of ["Note (B).md", "One.md", "Mine.md"]) h.existingPaths.add(path);
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(done).toEqual(["Note.md", "Note (B).md -> Mine.md", "One.md -> Note (B).md", "One.md"]);
  });

  it("waits for the identity of a new note before it sends the name that it made up", async () => {
    let known = false;
    const releaseRenamedNote = vi.fn().mockResolvedValue(undefined);
    const onNameReleased = vi.fn();
    const moveFile = vi.fn().mockResolvedValue(true);
    const h: ReturnType<typeof harness> = harness(room(), {
      renamesAreChecked: () => true, isRenameChecked: () => known, isNameShared: () => false, releaseRenamedNote, onNameReleased, moveFile,
      create: async (_roomId, _relativePath, _operationId, options) => {
        expect(await options!.moveToFreeName!("Note (B).md")).toBe("Note (B) 2.md");
        h.existingPaths.add("Note (B) 2.md");
        return { relativePath: "Note (B).md" };
      }
    });
    h.existingPaths.add("Note.md");
    await h.journal.recordCreate("room_1", "Note.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect([h.sends, releaseRenamedNote.mock.calls]).toEqual([[], []]);
    expect(onNameReleased).toHaveBeenCalled();
    known = true;
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(h.sends).toEqual([expect.objectContaining({ kind: "rename", oldRelativePath: "Note (B).md", relativePath: "Note (B) 2.md" })]);
    expect([releaseRenamedNote.mock.calls, h.initialRoom.pendingCrdtOperations]).toEqual([[], []]);
  });

  it.each([true, false])("shares a new note again when nothing tells whether its generated name got through (sent: %s)", async (sent) => {
    const state = room();
    state.pendingCrdtOperations = [
      { operationId: "op_rename", kind: "rename", oldRelativePath: "Note (B).md", relativePath: "Note (B) 2.md", queuedAt: "today", generatedName: "Note (B) 2.md", ...(sent && { attemptedAt: "today" }) },
      { operationId: "op_mine", kind: "rename", oldRelativePath: "Note (B) 2.md", relativePath: "Mine.md", queuedAt: "today" },
      { operationId: "op_other", kind: "create", relativePath: "Note (B).md", queuedAt: "today" }
    ];
    const releaseRenamedNote = vi.fn().mockResolvedValue(undefined);
    const onRenameHeld = vi.fn();
    const h = harness(state, { isRenameChecked: () => false, renamesAreChecked: () => false, isNameShared: () => true, releaseRenamedNote, onRenameHeld });
    for (const path of ["Mine.md", "Note (B).md"]) h.existingPaths.add(path);
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(releaseRenamedNote).toHaveBeenCalledExactlyOnceWith("room_1", "Note (B).md", "Mine.md", { mayFollow: true });
    expect(h.sends.map(({ kind, relativePath }) => [kind, relativePath])).toEqual([["create", "Mine.md"], ["create", "Note (B).md"]]);
    expect(onRenameHeld).not.toHaveBeenCalled();
    expect(state.pendingCrdtOperations).toEqual([]);
  });

  it("does not send a rename whose note left its name while the attempt was saved", async () => {
    const state = room();
    const rename = vi.fn(async (_roomId: string, _oldRelativePath: string, relativePath: string) => ({ relativePath }));
    let leave = () => undefined as void;
    const h = harness(state, { rename, releaseRenamedNote: async () => undefined, isRenameChecked: () => false, isNameShared: () => true, persist: async () => {
      if (state.pendingCrdtOperations?.[0]?.attemptedAt) leave();
    } });
    leave = () => h.journal.noteRemoteDelete("room_1", "Old.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    h.existingPaths.add("New.md");
    await h.journal.recordRename("room_1", "Old.md", "New.md");
    await h.journal.drain("room_1");
    expect(rename).not.toHaveBeenCalled();
    expect(state.pendingCrdtOperations).toMatchObject([{ kind: "rename", relativePath: "New.md" }]);
    expect(state.pendingCrdtOperations![0]!.attemptedAt).toBeUndefined();
  });

  it("holds only a note that can be the one it asked the relay to create", async () => {
    const state = room();
    state.pendingCrdtOperations = [{ operationId: "c1", kind: "create", relativePath: "Note.md", queuedAt: "t", attemptedAt: "t" }];
    const known = new Set(["Note (Ann).md"]);
    const { journal } = harness(state, { isNoteKnown: (_roomId, relativePath) => known.has(relativePath) });
    const held = (relativePath: string) => journal.isPathProtected("room_1", relativePath);
    expect(["Note.md", "Note (Bob).md", "note (Bob) 2.md"].map(held)).toEqual([true, true, true]);
    expect(["Note (Ann).md", "Notes.md", "Other (Bob).md", "Note (Bob).canvas"].map(held)).toEqual([false, false, false, false]);
    state.pendingCrdtOperations[0]!.acknowledgedFor = "Note.md";
    expect(held("Note (Bob).md")).toBe(false);
  });

  describe("a rename to a name that another note has", () => {
    const taken = () => new CrdtRejectedError("FILE_EXISTS", "A file already exists at the new path.");
    const rename = (oldRelativePath: string, relativePath: string, operationId: string, queuedAt: string, more = {}) =>
      ({ operationId, kind: "rename" as const, oldRelativePath, relativePath, queuedAt, ...more });

    /** The relay has another note at each name in `names`. */
    function relayWith(names: string[], operations: MountedRoomState["pendingCrdtOperations"], overrides: Partial<CrdtOperationJournalDeps> = {}) {
      const state = room();
      state.pendingCrdtOperations = operations;
      const sent: string[] = [];
      const errors: string[] = [];
      const onNameReleased = vi.fn();
      const h = harness(state, {
        rename: async (_roomId, oldRelativePath, relativePath) => {
          sent.push(`${oldRelativePath} > ${relativePath}`);
          if (names.includes(relativePath)) throw taken();
          return { relativePath };
        },
        onReplayError: (_roomId, operation) => { errors.push(operation.relativePath); },
        onNameReleased,
        ...overrides
      });
      for (const operation of operations ?? []) h.existingPaths.add(operation.relativePath);
      const connect = async () => {
        h.journal.markSnapshotReady("room_1", true);
        await h.journal.drain("room_1");
      };
      return { ...h, state, sent, errors, onNameReleased, connect };
    }

    it("waits alone, says so once per snapshot, and goes on when the name is free", async () => {
      const names = ["Taken.md"];
      const h = relayWith(names, [
        rename("Old.md", "Taken.md", "r1", "t"),
        { operationId: "c1", kind: "create", relativePath: "Free.md", queuedAt: "t" }
      ]);
      await h.connect();
      h.existingPaths.add("Later.md");
      await h.journal.recordCreate("room_1", "Later.md");
      await h.journal.drain("room_1");
      expect(h.sends.map((send) => send.relativePath)).toEqual(["Free.md", "Later.md"]);
      expect(h.errors).toEqual(["Taken.md"]);
      expect(h.state.pendingCrdtOperations).toEqual([expect.objectContaining({ oldRelativePath: "Old.md", relativePath: "Taken.md" })]);
      await h.connect();
      expect(h.errors).toEqual(["Taken.md", "Taken.md"]);
      expect(h.onNameReleased).not.toHaveBeenCalled();

      names.length = 0;
      h.journal.noteRemoteDelete("room_1", "Taken.md");
      await h.journal.drain("room_1");
      expect(h.state.pendingCrdtOperations).toEqual([]);
      // What happened under the name meanwhile was skipped here.
      expect(h.onNameReleased).toHaveBeenCalledOnce();
    });

    it("waits until this device's delete of the note with that name reached the relay", async () => {
      const names = ["Taken.md"];
      const h = relayWith(names, [
        rename("Old.md", "Taken.md", "r1", "t"),
        rename("Third.md", "Old.md", "r2", "t"),
        { operationId: "c1", kind: "create", relativePath: "Free.md", queuedAt: "t" }
      ]);
      h.state.files["Taken.md"] = { serverVersion: 1, serverSha256: "s1", localSha256: "s1", dirty: false, localDeleted: true };
      await h.connect();
      // Not even tried, so the user is not told that the name is taken. A note that wants the old name waits with it.
      expect(h.sent).toEqual([]);
      expect(h.errors).toEqual([]);
      expect(h.sends.map((send) => send.relativePath)).toEqual(["Free.md"]);

      names.length = 0;
      delete h.state.files["Taken.md"];
      h.journal.noteRemoteDelete("room_1", "Unrelated.md");
      await h.journal.drain("room_1");
      h.journal.noteRemoteDelete("room_1", "Taken.md");
      await h.journal.drain("room_1");
      expect(h.sent).toEqual(["Old.md > Taken.md", "Third.md > Old.md"]);
      expect(h.state.pendingCrdtOperations).toEqual([]);
    });

    it("asks the relay when that delete was given up", async () => {
      const h = relayWith(["Taken.md"], [rename("Old.md", "Taken.md", "r1", "t")]);
      h.state.files["Taken.md"] = { serverVersion: 1, serverSha256: "s1", localSha256: "s1", dirty: false, localDeleted: true, syncError: "refused" };
      await h.connect();
      expect(h.errors).toEqual(["Taken.md"]);
    });

    it("takes the name the file was given after the rename was sent", async () => {
      const h = relayWith(["Taken.md"], [
        rename("Old.md", "Taken.md", "r1", "2026-08-03T00:00:00.000Z", { attemptedAt: "2026-08-03T00:00:01.000Z" }),
        rename("Taken.md", "Final.md", "r2", "2026-08-03T00:00:02.000Z")
      ]);
      await h.connect();
      expect(h.sent).toEqual(["Old.md > Taken.md", "Old.md > Final.md"]);
      expect(h.state.pendingCrdtOperations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    it.each([false, true])("takes the name the file was given since, after the note that has to leave it first (refused before: %s)", async (refusedBefore) => {
      let seconds = 0;
      const names = ["Taken.md"];
      const sent: string[] = [];
      let leaves: () => void = () => undefined;
      const h = relayWith(names, [], {
        now: () => new Date(Date.UTC(2026, 7, 3, 0, 0, seconds++)).toISOString(),
        rename: async (_roomId, oldRelativePath, relativePath) => {
          if (names.includes(relativePath)) throw taken();
          if (refusedBefore && relativePath === "Else.md") await new Promise<void>((resolve) => { leaves = resolve; });
          sent.push(`${oldRelativePath} > ${relativePath}`);
          return { relativePath };
        }
      });
      const move = async (oldRelativePath: string, relativePath: string) => {
        h.existingPaths.delete(oldRelativePath);
        h.existingPaths.add(relativePath);
        await h.journal.recordRename("room_1", oldRelativePath, relativePath);
      };
      if (refusedBefore) await h.connect();
      await move("Old.md", "Taken.md");
      if (refusedBefore) await vi.waitFor(() => expect(h.errors).toEqual(["Taken.md"]));
      await move("Next.md", "Else.md");
      if (refusedBefore) await vi.waitFor(() => expect(h.state.pendingCrdtOperations?.[0]?.attemptedAt).toBeDefined());
      await move("Taken.md", "Next.md");
      leaves();
      if (!refusedBefore) await h.connect();
      await h.journal.drain("room_1");
      expect(sent).toEqual(["Next.md > Else.md", "Old.md > Next.md"]);
      expect(h.state.pendingCrdtOperations).toEqual([]);
    });

    it("keeps two notes apart that take each other's names while the name in between is taken", async () => {
      let seconds = 0;
      const h = relayWith(["Taken.md"], [], { now: () => new Date(Date.UTC(2026, 7, 3, 0, 0, seconds++)).toISOString() });
      const move = async (oldRelativePath: string, relativePath: string) => {
        h.existingPaths.delete(oldRelativePath);
        h.existingPaths.add(relativePath);
        await h.journal.recordRename("room_1", oldRelativePath, relativePath);
        await h.journal.drain("room_1");
      };
      await h.connect();
      await move("One.md", "Taken.md");
      await move("Two.md", "One.md");
      await move("Taken.md", "Two.md");
      await h.connect();
      expect(new Set(h.sent)).toEqual(new Set(["One.md > Taken.md"]));
      expect(h.state.pendingCrdtOperations?.map((operation) => operation.relativePath)).toEqual(["Taken.md", "One.md", "Two.md"]);

      // The user picks a free name.
      await move("Two.md", "Free.md");
      expect(h.sent.slice(-2)).toEqual(["One.md > Free.md", "Two.md > One.md"]);
      expect(h.state.pendingCrdtOperations).toEqual([]);
    });

    it("does not take the name of another note that had left the wanted one before", async () => {
      const operations = [
        rename("Old.md", "Taken.md", "r1", "2026-08-02T00:00:00.000Z"),
        rename("Taken.md", "Other.md", "r2", "2026-08-02T00:00:01.000Z")
      ];
      const h = relayWith(["Taken.md"], operations);
      await h.connect();
      expect(h.sent).toEqual(["Old.md > Taken.md"]);
      expect(h.state.pendingCrdtOperations?.map((operation) => operation.relativePath)).toEqual(["Taken.md", "Other.md"]);
    });

    it("sends the name the user picks while the refusal is saved", async () => {
      let pick = false;
      const h = relayWith(["Taken.md"], [rename("Old.md", "Taken.md", "r1", "t")], {
        persist: async () => {
          const operation = h.state.pendingCrdtOperations?.[0];
          if (!pick || operation?.attemptedAt) return;
          pick = false;
          operation!.relativePath = "Picked.md";
        }
      });
      h.existingPaths.add("Picked.md");
      pick = true;
      await h.connect();
      expect(h.sent).toEqual(["Old.md > Taken.md", "Old.md > Picked.md"]);
      expect(h.state.pendingCrdtOperations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    it("deletes the note under its old name when its file was deleted after the rename was sent", async () => {
      const convertToCas = vi.fn().mockResolvedValue(undefined);
      const h = relayWith(["Taken.md"], [
        rename("Old.md", "Taken.md", "r1", "t", { attemptedAt: "t", deleteAfterAck: true }),
        { operationId: "c1", kind: "create", relativePath: "Free.md", queuedAt: "t" }
      ], { convertToCas });
      await h.connect();
      expect(convertToCas).toHaveBeenCalledExactlyOnceWith("room_1", expect.objectContaining({ oldRelativePath: "Old.md", deleteAfterAck: true }), { committed: false, relativePath: "Taken.md" });
      expect(h.sends.map((send) => send.relativePath)).toEqual(["Free.md"]);
      expect(h.state.pendingCrdtOperations).toEqual([]);
      expect(h.onNameReleased).toHaveBeenCalledOnce();
    });

    it("tells the caller that the name is free when the user deletes the waiting file", async () => {
      const h = relayWith(["Taken.md"], [rename("Old.md", "Taken.md", "r1", "t")]);
      await h.connect();
      expect(await h.journal.recordDelete("room_1", "Taken.md")).toEqual({ handled: false, relativePath: "Old.md", nameReleased: true });
      expect(h.state.pendingCrdtOperations).toEqual([]);
    });
  });

  it("quarantines a receipt owned by another device without changing its operation ID", async () => {
    const pendingRoom = room();
    pendingRoom.pendingCrdtOperations = [
      {
        operationId: "op_other_device",
        kind: "create",
        relativePath: "Offline.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z"
      }
    ];
    const mismatch = new CrdtRejectedError(
      "CRDT_OPERATION_DEVICE_MISMATCH",
      "This operation receipt belongs to another device."
    );
    const h = harness(pendingRoom, { create: async () => Promise.reject(mismatch) });
    h.existingPaths.add("Offline.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(pendingRoom.pendingCrdtOperations).toEqual([
      expect.objectContaining({
        operationId: "op_other_device",
        relativePath: "Offline.md",
        attemptedAt: "2026-08-03T00:00:01.000Z"
      })
    ]);
  });

  it("reconciles disk content only after an attempted create's rename follower reaches its final path", async () => {
    const pendingRoom = room();
    pendingRoom.pendingCrdtOperations = [
      {
        operationId: "op_create",
        kind: "create",
        relativePath: "Draft.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z"
      },
      {
        operationId: "op_rename",
        kind: "rename",
        oldRelativePath: "Draft.md",
        relativePath: "Final.md",
        queuedAt: "2026-08-03T00:00:02.000Z"
      }
    ];
    const h = harness(pendingRoom);
    h.existingPaths.add("Final.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(h.sends).toEqual([
      { kind: "create", operationId: "op_create", relativePath: "Draft.md" },
      { kind: "rename", operationId: "op_rename", oldRelativePath: "Draft.md", relativePath: "Final.md" }
    ]);
    expect(h.reconciled).toEqual(["Final.md"]);
    expect(pendingRoom.pendingCrdtOperations).toEqual([]);
  });

  it("keeps the receipt identity immutable when a coded local follow-up fails after ACK", async () => {
    const followUpError = Object.assign(new Error("Disk temporarily unavailable."), { code: "EIO" });
    const onReplayError = vi.fn();
    const h = harness(room(), {
      reconcilePath: async () => Promise.reject(followUpError),
      onReplayError
    });
    h.existingPaths.add("Offline.md");
    await h.journal.recordCreate("room_1", "Offline.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(h.initialRoom.pendingCrdtOperations).toEqual([
      expect.objectContaining({ operationId: "op_1", relativePath: "Offline.md", attemptedAt: expect.any(String) })
    ]);
    expect(onReplayError).toHaveBeenCalledWith(
      "room_1",
      expect.objectContaining({ operationId: "op_1" }),
      followUpError
    );
  });

  it("keeps the assigned name of an acknowledged create when the local follow-up fails", async () => {
    const followUpError = Object.assign(new Error("Disk temporarily unavailable."), { code: "EIO" });
    let deleteAttempts = 0;
    const pendingRoom = room();
    pendingRoom.pendingCrdtOperations = [
      {
        operationId: "op_create",
        kind: "create",
        relativePath: "Draft.md",
        queuedAt: "2026-08-03T00:00:00.000Z",
        attemptedAt: "2026-08-03T00:00:01.000Z",
        deleteAfterAck: true
      },
      {
        operationId: "op_rename",
        kind: "rename",
        oldRelativePath: "Draft.md",
        relativePath: "Final.md",
        queuedAt: "2026-08-03T00:00:02.000Z"
      }
    ];
    const onReplayError = vi.fn();
    const h = harness(pendingRoom, {
      resolveCreate: async () => ({ relativePath: "Draft 1.md" }),
      queueDelete: async () => {
        deleteAttempts += 1;
        if (deleteAttempts === 1) throw followUpError;
      },
      onReplayError
    });
    h.existingPaths.add("Final.md");

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(pendingRoom.pendingCrdtOperations).toEqual([
      expect.objectContaining({
        operationId: "op_create",
        relativePath: "Draft 1.md",
        acknowledgedFor: "Draft.md",
        attemptedAt: "2026-08-03T00:00:01.000Z",
        deleteAfterAck: true
      }),
      expect.objectContaining({
        operationId: "op_rename",
        oldRelativePath: "Draft 1.md",
        relativePath: "Final.md"
      })
    ]);
    expect(onReplayError).toHaveBeenCalledWith(
      "room_1",
      expect.objectContaining({ operationId: "op_create" }),
      followUpError
    );

    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");

    expect(h.sends).toEqual([
      {
        kind: "rename",
        operationId: "op_rename",
        oldRelativePath: "Draft 1.md",
        relativePath: "Final.md"
      }
    ]);
    expect(pendingRoom.pendingCrdtOperations).toEqual([]);
    expect(onReplayError).toHaveBeenCalledOnce();
  });

  it.each([true, false])("holds only the operation that cannot go on, says so once per connection, and tries it again later (live=%s)", async (live) => {
    const state = room();
    state.crdtEnabled = live;
    state.pendingCrdtOperations = [
      { operationId: "locked", kind: "create", relativePath: "Locked.md", queuedAt: "t0" },
      { operationId: "plan", kind: "create", relativePath: "Plan.md", queuedAt: "t2" },
      { operationId: "todo", kind: "create", relativePath: "Todo.md", queuedAt: "t3" }
    ];
    const done: string[] = [];
    const onReplayError = vi.fn();
    let locked = true;
    const share = (relativePath: string) => {
      if (locked && relativePath === "Locked.md") throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      done.push(relativePath);
      return { relativePath };
    };
    const h = harness(state, {
      onReplayError,
      create: async (_roomId, relativePath) => share(relativePath),
      convertToCas: async (_roomId, operation) => { share(operation.relativePath); }
    });
    h.existingPaths.add("Locked.md").add("Plan.md").add("Todo.md");
    for (let snapshot = 0; snapshot < 3; snapshot += 1) {
      h.journal.markSnapshotReady("room_1", true);
      await h.journal.drain("room_1");
    }
    expect(done).toEqual(["Plan.md", "Todo.md"]);
    expect(state.pendingCrdtOperations?.map((operation) => operation.operationId)).toEqual(["locked"]);
    expect(onReplayError).toHaveBeenCalledOnce();
    expect(onReplayError).toHaveBeenCalledWith("room_1", expect.objectContaining({ operationId: "locked" }), expect.objectContaining({ code: "EBUSY" }));

    locked = false;
    h.journal.markDisconnected();
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(state.pendingCrdtOperations).toEqual([]);
  });

  it("goes on with the other notes when the relay refuses one", async () => {
    const state = room();
    state.pendingCrdtOperations = [
      { operationId: "locked", kind: "create", relativePath: "Locked/A.md", queuedAt: "t0" },
      { operationId: "plan", kind: "create", relativePath: "Plan.md", queuedAt: "t1" }
    ];
    const created: string[] = [];
    let allowed = false;
    const h = harness(state, {
      create: async (_roomId, relativePath) => {
        if (relativePath.startsWith("Locked/") && !allowed) throw new CrdtRejectedError("PERMISSION_DENIED", "no");
        created.push(relativePath);
        return { relativePath };
      }
    });
    h.existingPaths.add("Locked/A.md").add("Plan.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(created).toEqual(["Plan.md"]);
    expect(state.pendingCrdtOperations).toHaveLength(1);
    allowed = true;
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(created).toEqual(["Plan.md", "Locked/A.md"]);
  });

  it("stops at the first operation when the connection is lost", async () => {
    const state = room();
    state.pendingCrdtOperations = ["A.md", "B.md"].map((relativePath) => ({ operationId: relativePath, kind: "create" as const, relativePath, queuedAt: "t" }));
    const create = vi.fn(async () => { throw new ConnectionLostError(); });
    const h = harness(state, { create });
    h.existingPaths.add("A.md").add("B.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(create).toHaveBeenCalledOnce();
    expect(state.pendingCrdtOperations?.map((operation) => operation.operationId)).toEqual(["A.md", "B.md"]);
  });

  it("does not miss that a refused name becomes free while the refusal is saved", async () => {
    const state = room();
    state.files["A.md"] = { serverVersion: 1, serverSha256: "a", localSha256: "a", dirty: false, fileIdentity: { fileId: "a", epoch: 0 } };
    state.pendingCrdtOperations = [{ operationId: "move", kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", queuedAt: "t" }];
    let refusals = 0;
    let released = false;
    const h = harness(state, {
      rename: async (_roomId, _old, relativePath) => {
        if (refusals++ === 0) throw new CrdtRejectedError("FILE_EXISTS", "taken");
        return { relativePath };
      },
      persist: async () => {
        if (refusals !== 1 || released) return;
        released = true;
        h.journal.noteRemoteDelete("room_1", "B.md");
      }
    });
    h.existingPaths.add("B.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(released).toBe(true);
    expect(state.pendingCrdtOperations).toEqual([]);
  });

  it.each([2, 3])("gives a note a name of its own for the time that %i notes take each other's names", async (count) => {
    const state = room();
    const identity = (fileId: string) => ({ serverVersion: 1, serverSha256: fileId, localSha256: fileId, dirty: false, fileIdentity: { fileId, epoch: 0 } });
    state.files["one.md"] = identity("one");
    state.files["two.md"] = identity("two");
    const target = count === 3 ? "two.md" : "one.md";
    state.pendingCrdtOperations = [
      { operationId: "new", kind: "create", relativePath: "new.md", queuedAt: "t0" },
      { operationId: "first", kind: "rename", oldRelativePath: "one.md", relativePath: "new (B).md", queuedAt: "t1" },
      ...(count === 3 ? [{ operationId: "second", kind: "rename" as const, oldRelativePath: "two.md", relativePath: "one.md", queuedAt: "t2" }] : []),
      { operationId: "last", kind: "rename", oldRelativePath: "new.md", relativePath: target, queuedAt: "t3" }
    ];
    const names = new Set(["new.md", "one.md", "two.md"]);
    const renames: string[] = [];
    const h = harness(state, {
      create: async () => { names.add("new (B).md"); return { relativePath: "new (B).md" }; },
      rename: async (_roomId, oldRelativePath, relativePath) => {
        // The old name of every note that has not left it yet is taken.
        expect(names.has(relativePath)).toBe(false);
        names.delete(oldRelativePath);
        names.add(relativePath);
        renames.push(`${oldRelativePath} > ${relativePath}`);
        return { relativePath };
      }
    });
    for (const path of ["new (B).md", "one.md", "two.md"]) h.existingPaths.add(path);
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    const temporary = /> (Renaming \S+\.md)$/.exec(renames[0]!)?.[1];
    expect(renames).toEqual([
      `new (B).md > ${temporary}`, "one.md > new (B).md", ...(count === 3 ? ["two.md > one.md"] : []), `${temporary} > ${target}`
    ]);
    expect(state.pendingCrdtOperations).toEqual([]);
  });
});


describe("portable journal identity", () => {
  it("coalesces an unattempted alias rename and protects every spelling", async () => {
    const h = harness();
    await h.journal.recordCreate("room_1", "Café.md");
    await h.journal.recordRename("room_1", "cafe\u0301.MD", "Final.md");
    expect(h.initialRoom.pendingCrdtOperations).toHaveLength(1);
    expect(h.initialRoom.pendingCrdtOperations?.[0]?.relativePath).toBe("Final.md");
    expect(h.journal.isPathProtected("room_1", "FINAL.MD")).toBe(true);
  });

  it("retains quarantined operations without sending or marking attempted", async () => {
    const h = harness();
    h.initialRoom.pathCollisionKeys = ["note.md"];
    h.existingPaths.add("Note.md");
    await h.journal.recordCreate("room_1", "Note.md");
    h.journal.markSnapshotReady("room_1", true);
    await h.journal.drain("room_1");
    expect(h.sends).toEqual([]);
    expect(h.initialRoom.pendingCrdtOperations?.[0]?.attemptedAt).toBeUndefined();
  });
});

describe("policy rejections the client cannot explain yet", () => {
  it("retains an attempted receipt ID when a custom extension is blocked before the client sees the new list", async () => {
    const state = room();
    state.blockExecutables = true;
    state.blockedFileExtensions = ["exe"];
    const attempted = { kind: "create" as const, relativePath: "A.md", operationId: "committed-without-ack", queuedAt: "t", attemptedAt: "t1" };
    state.pendingCrdtOperations = [{ ...attempted }];
    const h = harness(state, { create: vi.fn().mockRejectedValue(new CrdtRejectedError("BLOCKED_FILE_TYPE", "blocked by newer policy")) });
    h.existingPaths.add("A.md");
    h.journal.markSnapshotReady(state.roomId, true);
    await h.journal.drain(state.roomId);
    expect(state.pendingCrdtOperations).toEqual([attempted]);
  });
});

it("gives up a rename that the user has no permission for, and shares the file as a new note", async () => {
  const onRenameRefused = vi.fn();
  const releaseRenamedNote = vi.fn(async () => undefined);
  const h = harness(room(), { rename: vi.fn().mockRejectedValue(new CrdtRejectedError("PERMISSION_DENIED", "no")), releaseRenamedNote, onRenameRefused });
  h.existingPaths.add("B.md");
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.recordRename("room_1", "A.md", "B.md");
  await h.journal.drain("room_1");
  expect(onRenameRefused).toHaveBeenCalledExactlyOnceWith("room_1", "A.md", "B.md");
  expect(h.sends).toMatchObject([{ kind: "create", relativePath: "B.md" }]);
  expect(h.initialRoom.pendingCrdtOperations).toEqual([]);
});

it("keeps and sends a change that could not be saved at once", async () => {
  const persist = vi.fn().mockRejectedValueOnce(Object.assign(new Error("EBUSY"), { code: "EBUSY" })).mockResolvedValue(undefined);
  const retryLater = vi.fn();
  const h = harness(room(), { persist, retryLater });
  h.existingPaths.add("A.md");
  await h.journal.recordCreate("room_1", "A.md");
  expect(retryLater).toHaveBeenCalledWith("room_1");
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.drain("room_1");
  expect(h.sends).toMatchObject([{ kind: "create", relativePath: "A.md" }]);
});

it.each([false, true])("uses a guarded receipt delete on a legacy relay after a lost rename reply (old name reused: %s)", async (reused) => {
  const state = room();
  state.pendingCrdtOperations = [{
    kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", operationId: "lost", queuedAt: "t",
    attemptedAt: "t1", deleteAfterAck: true
  }];
  const queueDelete = vi.fn().mockResolvedValue(undefined);
  const h = harness(state, {
    renamesAreChecked: () => false,
    isRenameChecked: () => false,
    isNameShared: (_room, path) => path === "B.md" || (reused && path === "A.md"),
    sharedRenameDestination: () => "B.md",
    queueDelete,
    releaseRenamedNote: async () => false
  });
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.drain("room_1");
  expect(queueDelete).toHaveBeenCalledExactlyOnceWith("room_1", "B.md", "lost");
  expect(h.sends).toEqual([]);
  expect(state.pendingCrdtOperations).toEqual([]);
});

it("retries a failed journal save even when the structural queue is empty", async () => {
  const persist = vi.fn().mockRejectedValueOnce(new Error("temporarily busy")).mockResolvedValue(undefined);
  const retryLater = vi.fn();
  const onJournalSettled = vi.fn();
  const h = harness(room(), { persist, retryLater, onJournalSettled });
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.drain("room_1");
  onJournalSettled.mockClear();
  await h.journal.recordDelete("room_1", "Tracked.md");
  expect(retryLater).toHaveBeenCalledExactlyOnceWith("room_1");
  expect(onJournalSettled).not.toHaveBeenCalled();
  h.journal.resume("room_1");
  await h.journal.drain("room_1");
  expect(persist).toHaveBeenCalledTimes(2);
  expect(onJournalSettled).toHaveBeenCalledExactlyOnceWith("room_1");
});

it("leaves an unproven legacy rename and follow-up delete pending without replaying the rename", async () => {
  const state = room();
  state.pendingCrdtOperations = [
    { kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", operationId: "lost", queuedAt: "t", attemptedAt: "t1", deleteAfterAck: true },
    { kind: "create", relativePath: "Independent.md", operationId: "separate", queuedAt: "t2" }
  ];
  const h = harness(state, {
    renamesAreChecked: () => false,
    isRenameChecked: () => false,
    isNameShared: () => false,
    sharedRenameDestination: () => undefined,
    releaseRenamedNote: async () => false
  });
  h.existingPaths.add("Independent.md");
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.drain("room_1");
  expect(h.sends.map((operation) => operation.operationId)).toEqual(["separate"]);
  expect(h.deletes).toEqual([]);
  expect(h.held).toHaveBeenCalledWith("room_1", expect.objectContaining({ operationId: "lost" }), { reason: "relay-upgrade", relativePath: "B.md" });
  expect(state.pendingCrdtOperations?.map((operation) => operation.operationId)).toEqual(["lost"]);
});

it("drops a renamed and deleted note on a legacy relay that has it nowhere any more, without moving its successor", async () => {
  const state = room();
  state.pendingCrdtOperations = [
    { kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", operationId: "lost", queuedAt: "t", attemptedAt: "t1", deleteAfterAck: true }
  ];
  const releaseRenamedNote = vi.fn(async () => false);
  const onNameReleased = vi.fn();
  const h = harness(state, {
    renamesAreChecked: () => false,
    isRenameChecked: () => false,
    isNameShared: () => true,
    isNoteGone: (_room, path) => path === "A.md",
    sharedRenameDestination: () => undefined,
    releaseRenamedNote, onNameReleased
  });
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.drain("room_1");
  expect(h.sends).toEqual([]);
  expect(h.deletes).toEqual([]);
  expect(h.held).not.toHaveBeenCalled();
  expect(state.pendingCrdtOperations).toEqual([]);
  expect(releaseRenamedNote).toHaveBeenCalledExactlyOnceWith("room_1", "A.md", "B.md", { mayFollow: true });
  // The teammate's note under that name can arrive now.
  expect(onNameReleased).toHaveBeenCalledWith("room_1");
});

it("judges a rename that follows an uncertain answer by a new snapshot only", async () => {
  const state = room();
  state.pendingCrdtOperations = [
    { kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", operationId: "first", queuedAt: "t", attemptedAt: "t1" }
  ];
  const sent: string[] = [];
  const h = harness(state, {
    renamesAreChecked: () => true,
    isRenameChecked: () => true,
    isNoteKnown: () => true,
    // The snapshot is older than the first rename, which only got through when it was sent again.
    sharedRenameDestination: (_room, path) => sent.length < 2 && path === "B.md" && !fresh ? "A.md" : undefined,
    rename: async (_room, from, to) => { sent.push(`${from} > ${to}`); return { relativePath: to, movedOn: to === "B.md" }; },
    releaseRenamedNote: async () => true
  });
  let fresh = false;
  for (const path of ["B.md", "C.md"]) h.existingPaths.add(path);
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.drain("room_1");
  // Renamed again before the new snapshot arrives.
  await h.journal.recordRename("room_1", "B.md", "C.md");
  await h.journal.drain("room_1");
  expect(sent).toEqual(["A.md > B.md"]);
  expect(state.pendingCrdtOperations).toMatchObject([{ oldRelativePath: "B.md", relativePath: "C.md" }]);
  fresh = true;
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.drain("room_1");
  expect(sent).toEqual(["A.md > B.md", "B.md > C.md"]);
  expect(state.pendingCrdtOperations).toEqual([]);
});

it("tells the earlier names of a file from its queued renames, and stops at another file", () => {
  const state = room();
  state.pendingCrdtOperations = [
    { kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", operationId: "1", queuedAt: "t", attemptedAt: "t1" },
    { kind: "rename", oldRelativePath: "X.md", relativePath: "A.md", operationId: "2", queuedAt: "t" },
    { kind: "rename", oldRelativePath: "B.md", relativePath: "C.md", operationId: "3", queuedAt: "t" },
    { kind: "create", relativePath: "B.md", operationId: "4", queuedAt: "t" }
  ];
  const { journal } = harness(state);
  expect(journal.namesOf("room_1", "C.md")).toEqual(["C.md", "B.md", "A.md"]);
  expect(journal.namesOf("room_1", "A.md")).toEqual(["A.md", "X.md"]);
  expect(journal.namesOf("room_1", "B.md")).toEqual(["B.md"]);
  expect(journal.namesOf("room_1", "Other.md")).toEqual(["Other.md"]);
});

it("does not take a note for gone because of a snapshot from before its rename was tried", async () => {
  const state = room();
  const releaseRenamedNote = vi.fn(async () => false);
  const onNameReleased = vi.fn();
  let fails = true;
  const h = harness(state, {
    renamesAreChecked: () => false,
    isRenameChecked: () => false,
    isNameShared: () => false,
    // Created after the snapshot, so that one does not have it.
    isNoteGone: () => true,
    sharedRenameDestination: () => undefined,
    rename: async () => { if (fails) throw new Error("the cache is busy"); return { relativePath: "B.md" }; },
    releaseRenamedNote, onNameReleased
  });
  h.existingPaths.add("B.md");
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.recordRename("room_1", "A.md", "B.md");
  await h.journal.drain("room_1");
  expect(state.pendingCrdtOperations).toMatchObject([{ relativePath: "B.md", attemptedAt: expect.any(String) }]);
  fails = false;
  h.existingPaths.delete("B.md");
  await h.journal.recordDelete("room_1", "B.md");
  await h.journal.drain("room_1");
  // Still queued, and a new snapshot is asked for.
  expect(releaseRenamedNote).not.toHaveBeenCalled();
  expect(state.pendingCrdtOperations).toMatchObject([{ relativePath: "B.md", deleteAfterAck: true }]);
  expect(onNameReleased).toHaveBeenCalledWith("room_1");
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.drain("room_1");
  expect(releaseRenamedNote).toHaveBeenCalledOnce();
  expect(state.pendingCrdtOperations).toEqual([]);
});

it("does not judge the next rename by a snapshot that arrived before the uncertain answer", async () => {
  const state = room();
  state.pendingCrdtOperations = [
    { kind: "rename", oldRelativePath: "A.md", relativePath: "B.md", operationId: "first", queuedAt: "t", attemptedAt: "t1" }
  ];
  const sent: string[] = [];
  const h = harness(state, {
    renamesAreChecked: () => true,
    isRenameChecked: () => true,
    isNoteKnown: () => true,
    rename: async (_room, from, to) => { sent.push(`${from} > ${to}`); return { relativePath: to, movedOn: to === "B.md" }; },
    releaseRenamedNote: async () => true
  });
  for (const path of ["B.md", "C.md"]) h.existingPaths.add(path);
  h.journal.markSnapshotReady("room_1", true);
  const early = performance.now();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await h.journal.drain("room_1");
  await h.journal.recordRename("room_1", "B.md", "C.md");
  h.journal.markSnapshotReady("room_1", true, early);
  await h.journal.drain("room_1");
  expect(sent).toEqual(["A.md > B.md"]);
  h.journal.markSnapshotReady("room_1", true);
  await h.journal.drain("room_1");
  expect(sent).toEqual(["A.md > B.md", "B.md > C.md"]);
});
