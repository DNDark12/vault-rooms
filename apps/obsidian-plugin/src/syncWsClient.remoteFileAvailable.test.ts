import { requestUrl } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holdRequest, openSyncWorld, settle, type SyncWorld } from "../test/syncSocketWorld.js";
import type { RawRevisionRead } from "./apiClient.js";
import type { CrdtWsBridge } from "./crdtSession.js";
import type { MountedRoomState } from "./syncClient.js";

(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

const V1 = Uint8Array.from([1]);
const V2 = Uint8Array.from([2, 2]);
const V3 = Uint8Array.from([3, 3, 3]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(requestUrl).mockReset();
});

/** `big.bin` is synced at version 1 and the relay holds version 2. */
async function outdatedWorld(options?: Parameters<typeof openSyncWorld>[0]) {
  const world = await openSyncWorld(options);
  world.relay.put("big.bin", 1, V1);
  world.track("big.bin");
  world.relay.put("big.bin", 2, V2);
  const ws = await world.connect();
  await world.hello(ws);
  return { ...world, ws };
}

/**
 * Makes the relay answer from the revision it had when the request arrived, as a real one does while the
 * body is still travelling.
 */
function holdAnswer(world: SyncWorld): { started: Promise<void>; release: () => void } {
  let release!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const read = world.relay.rawBinary.readFileRawRevision;
  let first = true;
  world.relay.rawBinary.readFileRawRevision = async (...args): Promise<RawRevisionRead> => {
    const hold = first;
    first = false;
    const answer = await read(...args);
    if (hold) {
      markStarted();
      await gate;
    }
    return answer;
  };
  return { started, release };
}

describe("remote_file_available", () => {
  it("pulls the announced revision and records the tracking a JSON change would", async () => {
    const pulled = await outdatedWorld();
    pulled.ws.receive(pulled.notice("big.bin"));
    await vi.waitFor(() => expect(pulled.room.files["big.bin"]?.serverVersion).toBe(2));
    expect(pulled.relay.calls).toEqual(["GET raw big.bin@2"]);
    expect(pulled.onApplied).toHaveBeenCalledOnce();

    const legacy = await outdatedWorld();
    legacy.ws.receive(legacy.json("big.bin"));
    await vi.waitFor(() => expect(legacy.room.files["big.bin"]?.serverVersion).toBe(2));
    expect(pulled.room.files).toEqual(legacy.room.files);
    expect(pulled.disk()).toEqual({ "Room/big.bin": [...V2] });
    expect(pulled.disk()).toEqual(legacy.disk());
  });

  it.each(["before the notice", "while it downloads"])("keeps both copies of a file edited %s, as a JSON change does", async (when) => {
    const { ws, relay, room, vault, notice, disk } = await outdatedWorld();
    const edit = () => {
      vault.files.set("Room/big.bin", Uint8Array.from([9]));
      room.files["big.bin"]!.dirty = true;
    };
    if (when === "before the notice") edit();
    const pull = holdRequest(relay, "GET");
    ws.receive(notice("big.bin"));
    await pull.started;
    if (when === "while it downloads") edit();
    pull.release();
    await vi.waitFor(() => expect(room.files["big.bin"]).toMatchObject({ serverVersion: 2, dirty: false }));
    const { "Room/big.bin": current, ...copies } = disk();
    expect(current).toEqual([...V2]);
    expect(Object.keys(copies)).toEqual([expect.stringContaining("conflict")]);
    expect(Object.values(copies)).toEqual([[9]]);
  });

  it("treats a pending local delete as a JSON change does", async () => {
    const outcomes = [];
    for (const message of ["notice", "json"] as const) {
      const world = await outdatedWorld();
      world.vault.files.clear();
      world.room.files["big.bin"]!.localDeleted = true;
      world.ws.receive(world[message]("big.bin"));
      await vi.waitFor(() => expect(world.room.files["big.bin"]?.serverVersion).toBe(2));
      outcomes.push({ files: world.room.files, disk: world.disk() });
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
  });

  it("does not hold up later messages while it downloads", async () => {
    const { ws, relay, room, notice, json } = await outdatedWorld();
    relay.put("small.png", 1, V3);
    const pull = holdRequest(relay, "GET");
    ws.receive(notice("big.bin"));
    await pull.started;
    ws.receive(json("small.png"));
    await vi.waitFor(() => expect(room.files["small.png"]?.serverVersion).toBe(1));
    expect(room.files["big.bin"]?.serverVersion).toBe(1);
    pull.release();
    await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(2));
  });

  it("fetches one revision once, however often it is announced", async () => {
    const { ws, relay, room, notice } = await outdatedWorld();
    const pull = holdRequest(relay, "GET");
    ws.receive(notice("big.bin"));
    ws.receive(notice("big.bin"));
    await pull.started;
    ws.receive(notice("big.bin"));
    await settle();
    pull.release();
    await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(2));
    ws.receive(notice("big.bin"));
    await settle();
    expect(relay.calls).toEqual(["GET raw big.bin@2"]);
  });

  it("leaves paused collisions and snapshot handling alone while an unrelated file arrives", async () => {
    const crdt = { handleRoomSnapshot: vi.fn(), isSessionOpen: () => false, onConnected: () => undefined, onDisconnected: () => undefined, registerKnownEpoch: () => undefined };
    const paused = { pathCollisionKeys: ["a.png"], pathRecoveryKeys: ["b.png"], pathCollisionPaths: ["A.png", "a.png", "b.png"] };
    const world = await outdatedWorld({ room: structuredClone(paused), deps: { crdt: crdt as unknown as CrdtWsBridge } });
    const { ws, relay, room, vault, sync, notice, disk, onRoomSnapshotApplied } = world;
    const engine = (sync as unknown as { deps: { syncEngine: { recoverAbsentSnapshotPaths: () => Promise<boolean> } } }).deps.syncEngine;
    const recoverAbsent = vi.spyOn(engine, "recoverAbsentSnapshotPaths");
    relay.put("a.png", 4, V3);
    relay.put("b.png", 4, V3);
    vault.files.set("Room/A.png", Uint8Array.from([7]));
    vault.files.set("Room/b.png", Uint8Array.from([8]));

    ws.receive(notice("big.bin"));
    await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(2));

    expect(relay.calls).toEqual(["GET raw big.bin@2"]);
    expect({ pathCollisionKeys: room.pathCollisionKeys, pathRecoveryKeys: room.pathRecoveryKeys, pathCollisionPaths: room.pathCollisionPaths }).toEqual(paused);
    expect(disk()).toEqual({ "Room/A.png": [7], "Room/b.png": [8], "Room/big.bin": [...V2] });
    expect(crdt.handleRoomSnapshot).not.toHaveBeenCalled();
    expect(recoverAbsent).not.toHaveBeenCalled();
    expect(onRoomSnapshotApplied).not.toHaveBeenCalled();
  });

  it.each([
    ["the room is not mounted", (world: SyncWorld) => { world.room.unmounted = true; }],
    ["the room is still mounting", (world: SyncWorld) => { world.sync.unsubscribe("r"); }],
    ["the name is paused", (world: SyncWorld) => { world.room.pathCollisionKeys = ["big.bin"]; }],
    ["the room refuses the file type", (world: SyncWorld) => { world.room.blockExecutables = true; world.room.blockedFileExtensions = ["bin"]; }],
    ["the revision is already here", (world: SyncWorld) => { world.room.files["big.bin"]!.serverVersion = 2; }],
    ["the file was deleted later", (world: SyncWorld) => { world.room.files["big.bin"] = { serverVersion: 3, serverSha256: null, localSha256: null, dirty: false }; }]
  ])("downloads nothing when %s", async (_name, arrange) => {
    const world = await outdatedWorld();
    arrange(world);
    const tracking = structuredClone(world.room.files);
    world.ws.receive(world.notice("big.bin"));
    await settle();
    expect(world.relay.calls).toEqual([]);
    expect(world.room.files).toEqual(tracking);
    expect(world.disk()).toEqual({ "Room/big.bin": [...V1] });
  });

  it.each([
    ["read access is refused", "PERMISSION_DENIED"],
    ["the file is gone", "NOT_FOUND"],
    ["the file was deleted", "FILE_DELETED"]
  ])("changes nothing when %s", async (_name, code) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { ws, relay, room, notice, disk, onApplied } = await outdatedWorld();
    const tracking = structuredClone(room.files);
    relay.onRequest = () => { throw Object.assign(new Error(code), { code }); };
    ws.receive(notice("big.bin"));
    await settle();
    expect(relay.calls).toEqual(["GET raw big.bin@2"]);
    expect(room.files).toEqual(tracking);
    expect(disk()).toEqual({ "Room/big.bin": [...V1] });
    expect(onApplied).not.toHaveBeenCalled();
    expect(ws.sent).toEqual([]);
    expect(error).not.toHaveBeenCalled();

    // The failed attempt does not swallow a later announcement of the same revision.
    relay.onRequest = () => undefined;
    ws.receive(notice("big.bin"));
    await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(2));
  });

  it("changes nothing when the version moved on", async () => {
    const { ws, relay, room, notice, disk, onApplied } = await outdatedWorld();
    const tracking = structuredClone(room.files);
    relay.onRequest = () => relay.put("big.bin", 3, V3);
    ws.receive(notice("big.bin"));
    await settle();
    expect(room.files).toEqual(tracking);
    expect(disk()).toEqual({ "Room/big.bin": [...V1] });
    expect(onApplied).not.toHaveBeenCalled();
    expect(ws.sent).toEqual([]);
  });

  describe("a download that fails", () => {
    /** Every way a pull can fail without the relay saying that the file is out of reach. */
    const FAILURES: Array<[string, (world: SyncWorld) => void]> = [
      ["times out", ({ relay }) => { relay.onRequest = () => { throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }); }; }],
      ["meets a server error", ({ relay }) => { relay.onRequest = () => { throw Object.assign(new Error("failed"), { code: "INTERNAL_ERROR" }); }; }],
      ["fails its check", ({ relay }) => { relay.rawBinary.readFileRawRevision = async () => { relay.calls.push("GET invalid"); return { kind: "invalid" }; }; }]
    ];

    function silenceLogs(): void {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
    }

    it.each(FAILURES)("writes nothing itself when it %s, and the snapshot it asks for brings the file", async (_name, fail) => {
      silenceLogs();
      const world = await outdatedWorld();
      const { ws, relay, room, notice, snapshot, disk, onApplied } = world;
      const tracking = structuredClone(room.files);
      const read = relay.rawBinary.readFileRawRevision;
      fail(world);
      ws.receive(notice("big.bin"));
      await settle();
      expect(room.files).toEqual(tracking);
      expect(disk()).toEqual({ "Room/big.bin": [...V1] });
      expect(onApplied).not.toHaveBeenCalled();
      expect(ws.subscriptions()).toEqual(["r"]);

      relay.onRequest = () => undefined;
      relay.rawBinary.readFileRawRevision = read;
      ws.receive(snapshot());
      await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(2));
      expect(disk()).toEqual({ "Room/big.bin": [...V2] });
      expect(ws.subscriptions()).toEqual(["r"]);
    });

    it.each(FAILURES)("asks for a bounded number of snapshots when it always %s", async (_name, fail) => {
      silenceLogs();
      const world = await outdatedWorld();
      const { ws, relay, notice, snapshot, disk } = world;
      fail(world);
      ws.receive(notice("big.bin"));
      await settle();
      expect(ws.subscriptions()).toEqual(["r"]);
      // The snapshot's own pull fails as well, and that asks for nothing more.
      for (let round = 0; round < 3; round += 1) {
        ws.receive(snapshot());
        await settle();
      }
      expect(relay.calls).toHaveLength(4);
      expect(ws.subscriptions()).toEqual(["r"]);
      expect(disk()).toEqual({ "Room/big.bin": [...V1] });
      // Later announcements share one open request.
      for (let round = 0; round < 3; round += 1) {
        ws.receive(notice("big.bin"));
        await settle();
      }
      expect(ws.subscriptions()).toEqual(["r", "r"]);
    });

    it("asks for a snapshot when the newer of two downloads fails", async () => {
      silenceLogs();
      const world = await outdatedWorld();
      const { ws, relay, notice } = world;
      const first = holdAnswer(world);
      ws.receive(notice("big.bin"));
      await first.started;
      relay.put("big.bin", 3, V3);
      relay.onRequest = () => { throw Object.assign(new Error("failed"), { code: "INTERNAL_ERROR" }); };
      ws.receive(notice("big.bin"));
      await settle();
      first.release();
      await settle();
      expect(ws.subscriptions()).toEqual(["r"]);
    });

    describe.each(["error", "failed check"])("(%s)", (failure) => {
      it.each([
        ["the connection was closed", (world: SyncWorld) => { world.sync.disconnect(); }],
        ["the connection was replaced", async (world: SyncWorld) => { await world.hello(await world.connect()); }],
        ["the room was unmounted", (world: SyncWorld) => { world.room.unmounted = true; }],
        ["the room was unmounted and mounted again", (world: SyncWorld) => { world.sync.unsubscribe("r"); world.sync.subscribe("r"); }]
      ])("asks for nothing once %s", async (_name, overtake) => {
        silenceLogs();
        const world = await outdatedWorld();
        const refresh = vi.spyOn(world.sync, "refreshRoom");
        let fail!: () => void;
        const answer = new Promise<RawRevisionRead>((resolve, reject) => {
          fail = () => (failure === "error" ? reject(new Error("timeout")) : resolve({ kind: "invalid" }));
        });
        const read = vi.fn(() => answer);
        world.relay.rawBinary.readFileRawRevision = read;
        world.ws.receive(world.notice("big.bin"));
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        await overtake(world);
        fail();
        await settle();
        expect(refresh).not.toHaveBeenCalled();
        world.sync.disconnect();
      });
    });
  });

  it("ignores a notice on a connection that did not negotiate raw binary", async () => {
    const world = await openSyncWorld();
    world.relay.put("big.bin", 1, V1);
    const ws = await world.connect();
    ws.receive(world.notice("big.bin"));
    await world.hello(ws, {});
    ws.receive(world.notice("big.bin"));
    await settle();
    expect(world.relay.calls).toEqual([]);
    expect(world.disk()).toEqual({});
  });

  it("pulls over base64 once the relay turned out not to support raw HTTP", async () => {
    const { ws, relay, room, notice, disk } = await outdatedWorld();
    relay.phaseC = false;
    ws.receive(notice("big.bin"));
    await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(2));
    expect(relay.calls).toEqual(["GET raw big.bin@2", "LIST", "GET base64 big.bin"]);
    relay.put("big.bin", 3, V3);
    ws.receive(notice("big.bin"));
    await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(3));
    expect(relay.calls.slice(3)).toEqual(["GET base64 big.bin"]);
    expect(disk()).toEqual({ "Room/big.bin": [...V3] });
  });

  describe("when something overtakes the download", () => {
    it("writes only the newer of two announced revisions", async () => {
      const world = await outdatedWorld();
      const { ws, relay, room, vault, notice, disk } = world;
      const writes: string[] = [];
      vault.beforeWrite = (path) => { writes.push(path); };
      const first = holdAnswer(world);
      ws.receive(notice("big.bin"));
      await first.started;
      relay.put("big.bin", 3, V3);
      const second = holdRequest(relay, "GET raw big.bin@3");
      ws.receive(notice("big.bin"));
      await second.started;
      // The older body arrives while the newer one is still on its way.
      first.release();
      await settle();
      expect(writes).toEqual([]);
      second.release();
      await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(3));
      expect(writes).toEqual(["Room/big.bin"]);
      expect(disk()).toEqual({ "Room/big.bin": [...V3] });
    });

    it.each(["frame", "json"] as const)("keeps a newer revision that arrived as a %s", async (encoding) => {
      const world = await outdatedWorld();
      const { ws, relay, room, notice, disk } = world;
      const pull = holdAnswer(world);
      ws.receive(notice("big.bin"));
      await pull.started;
      relay.put("big.bin", 3, V3);
      ws.receive(world[encoding]("big.bin"));
      await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(3));
      pull.release();
      await settle();
      expect(room.files["big.bin"]?.serverVersion).toBe(3);
      expect(disk()).toEqual({ "Room/big.bin": [...V3] });
    });

    // The watcher sees the relay's own delete and drops the tombstone from tracking.
    it.each([
      ["a synced file", true, true],
      ["a synced file whose tombstone is still tracked", true, false],
      ["a file this device never had", false, true]
    ])("does not bring back %s after a tombstone", async (_name, synced, watcherDropsTracking) => {
      const world = await outdatedWorld();
      const { ws, room, vault, notice, tombstone, disk } = world;
      if (!synced) {
        delete room.files["big.bin"];
        vault.files.clear();
      }
      if (watcherDropsTracking) vault.afterDelete = () => { setImmediate(() => { delete room.files["big.bin"]; }); };
      const pull = holdAnswer(world);
      ws.receive(notice("big.bin"));
      await pull.started;
      ws.receive(tombstone("big.bin", 3));
      await settle();
      if (!synced && watcherDropsTracking) delete room.files["big.bin"];
      pull.release();
      await settle();
      expect(disk()).toEqual({});
      expect(room.files["big.bin"]?.serverSha256 ?? null).toBeNull();
    });

    it("does not recreate the old name after a rename", async () => {
      const world = await outdatedWorld();
      const { ws, relay, room, vault, notice, tombstone, frame, disk } = world;
      vault.afterDelete = () => { setImmediate(() => { delete room.files["big.bin"]; }); };
      const pull = holdAnswer(world);
      ws.receive(notice("big.bin"));
      await pull.started;
      relay.put("renamed.bin", 3, V2);
      ws.receive(tombstone("big.bin", 3));
      ws.receive(frame("renamed.bin"));
      await vi.waitFor(() => expect(room.files["renamed.bin"]?.serverVersion).toBe(3));
      await settle();
      pull.release();
      await settle();
      expect(disk()).toEqual({ "Room/renamed.bin": [...V2] });
      expect(Object.keys(room.files)).toEqual(["renamed.bin"]);
    });

    it("does not bring back a file a snapshot reported as deleted", async () => {
      const world = await outdatedWorld();
      const { ws, relay, room, vault, notice, snapshot, disk } = world;
      delete room.files["big.bin"];
      vault.files.clear();
      const pull = holdAnswer(world);
      ws.receive(notice("big.bin"));
      await pull.started;
      relay.files.set("big.bin", { version: 3, bytes: V2, deleted: true });
      ws.receive(snapshot());
      await settle();
      pull.release();
      await settle();
      expect(disk()).toEqual({});
    });

    it.each(["snapshot", "frame"] as const)("does not bring back a file that a %s delivered and this device then deleted", async (delivery) => {
      const world = await outdatedWorld();
      const { ws, room, vault, notice, disk } = world;
      delete room.files["big.bin"];
      vault.files.clear();
      const pull = holdAnswer(world);
      ws.receive(notice("big.bin"));
      await pull.started;
      ws.receive(delivery === "snapshot" ? world.snapshot() : world.frame("big.bin"));
      await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(2));
      await settle();
      vault.files.clear();
      delete room.files["big.bin"];
      pull.release();
      await settle();
      expect(disk()).toEqual({});
    });

    it("still delivers a recreated file when the watcher drops the old tombstone during the download", async () => {
      const world = await outdatedWorld();
      const { ws, relay, room, vault, notice, tombstone, disk } = world;
      ws.receive(tombstone("big.bin", 3));
      await vi.waitFor(() => expect(vault.files.size).toBe(0));
      relay.put("big.bin", 4, V3);
      const pull = holdAnswer(world);
      ws.receive(notice("big.bin"));
      await pull.started;
      delete room.files["big.bin"];
      pull.release();
      await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(4));
      expect(disk()).toEqual({ "Room/big.bin": [...V3] });
    });

    it("does not bring back a file this device deleted from the room", async () => {
      const world = await outdatedWorld();
      const { ws, room, vault, notice, disk } = world;
      const pull = holdAnswer(world);
      ws.receive(notice("big.bin"));
      await pull.started;
      // What an accepted push of a local delete leaves behind.
      vault.files.delete("Room/big.bin");
      delete room.files["big.bin"];
      pull.release();
      await settle();
      expect(disk()).toEqual({});
      expect(room.files).toEqual({});
    });

    it.each([
      ["the name is paused", (world: SyncWorld) => { world.room.pathCollisionKeys = ["big.bin"]; }],
      ["the room refuses the file type", (world: SyncWorld) => { world.room.blockExecutables = true; world.room.blockedFileExtensions = ["bin"]; }],
      ["the room is unmounted", (world: SyncWorld) => { world.room.unmounted = true; }],
      // Tombstones missed while unsubscribed leave no trace here, so the old body may name a deleted file.
      ["the room is unmounted and mounted again", (world: SyncWorld) => { world.sync.unsubscribe("r"); world.sync.subscribe("r"); }],
      ["the connection is closed", (world: SyncWorld) => { world.sync.disconnect(); }]
    ])("writes nothing when %s", async (_name, overtake) => {
      const world = await outdatedWorld();
      const tracking = structuredClone(world.room.files);
      const pull = holdAnswer(world);
      world.ws.receive(world.notice("big.bin"));
      await pull.started;
      overtake(world);
      pull.release();
      await settle();
      expect(world.room.files).toEqual(tracking);
      expect(world.disk()).toEqual({ "Room/big.bin": [...V1] });
    });

    it("writes nothing when the room was dropped and tracked anew", async () => {
      let replacement: MountedRoomState | undefined;
      const world: SyncWorld = await openSyncWorld({ deps: { getMountedRoom: () => replacement ?? world.room } });
      world.relay.put("big.bin", 2, V2);
      const ws = await world.connect();
      await world.hello(ws);
      const pull = holdAnswer(world);
      ws.receive(world.notice("big.bin"));
      await pull.started;
      replacement = { roomId: "r", mountPath: "Room", files: {} };
      pull.release();
      await settle();
      expect(replacement.files).toEqual({});
      expect(world.disk()).toEqual({});
    });

    it("starts its own download on a new connection instead of waiting for the old one", async () => {
      const world = await outdatedWorld();
      const { room, relay, notice } = world;
      const pull = holdAnswer(world);
      world.ws.receive(notice("big.bin"));
      await pull.started;
      world.ws.emit("close", { code: 1006 });
      const next = await world.connect();
      await world.hello(next);
      next.receive(notice("big.bin"));
      await vi.waitFor(() => expect(room.files["big.bin"]?.serverVersion).toBe(2));
      expect(relay.calls).toEqual(["GET raw big.bin@2", "GET raw big.bin@2"]);
      pull.release();
      await settle();
      world.sync.disconnect();
    });
  });
});
