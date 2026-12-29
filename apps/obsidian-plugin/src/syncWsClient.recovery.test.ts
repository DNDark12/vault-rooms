import { requestUrl } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdRequest, openSyncWorld, settle } from "../test/syncSocketWorld.js";
import type { VaultAdapter } from "./syncClient.js";

(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

const V1 = Uint8Array.from([1]);
const V2 = Uint8Array.from([2, 2]);
const OWN = Uint8Array.from([9, 9]);

/** The waits of the socket are a hundredth as long here. */
beforeEach(() => {
  const setTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => setTimeout(run, ms >= 1000 ? ms / 100 : ms)) as typeof globalThis.setTimeout);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(requestUrl).mockReset();
});

type World = Awaited<ReturnType<typeof openSyncWorld>>;
type Socket = Awaited<ReturnType<World["connect"]>>;

/** `a.png` and `b.png` are synced at version 1, and the relay holds version 2 of both. */
async function outdatedWorld(options?: Parameters<typeof openSyncWorld>[0]) {
  const world = await openSyncWorld(options);
  for (const path of ["a.png", "b.png"]) {
    world.relay.put(path, 1, V1);
    world.track(path);
    world.relay.put(path, 2, V2);
  }
  const ws = await world.connect();
  await world.hello(ws);
  return { ...world, ws };
}

/** Answers every request for the file list from now on. */
function answerSubscriptions(world: World, ws: Socket): void {
  const send = ws.send.bind(ws);
  ws.send = (raw) => {
    send(raw);
    if ((JSON.parse(raw) as { type: string }).type === "subscribe_room") ws.receive(world.snapshot());
  };
}

describe("a file that another program keeps open for a moment", () => {
  it.each(["a live change", "a raw notice", "a file list"])("gets the new version of %s once it is free", async (source) => {
    const world = await outdatedWorld();
    const { ws, vault, room, disk } = world;
    answerSubscriptions(world, ws);
    let attempts = 0;
    vault.beforeWrite = (path) => {
      if (path === "Room/a.png" && ++attempts <= 3) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    };
    ws.receive(source === "a live change" ? world.json("a.png") : source === "a raw notice" ? world.notice("a.png") : world.snapshot());
    await vi.waitFor(() => expect(room.files["a.png"]).toMatchObject({ serverVersion: 2, dirty: false }));
    expect(disk()).toEqual({ "Room/a.png": [...V2], "Room/b.png": [...V2] });
    // Nothing is left to try again.
    const asked = ws.subscriptions().length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ws.subscriptions()).toHaveLength(asked);
  });

  it("is tried less and less often while it stays locked, and not at all once the room is gone", async () => {
    const world = await outdatedWorld();
    const { ws, vault, sync } = world;
    answerSubscriptions(world, ws);
    vault.beforeWrite = (path) => { if (path === "Room/a.png") throw new Error("EBUSY"); };
    ws.receive(world.json("a.png"));
    // After 10, 20, 40, 80 and 160 ms here.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(ws.subscriptions().length).toBeGreaterThanOrEqual(2);
    expect(ws.subscriptions().length).toBeLessThanOrEqual(5);
    sync.unsubscribe("r");
    const asked = ws.subscriptions().length;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(ws.subscriptions()).toHaveLength(asked);
  });
});

describe("a download that hangs", () => {
  it("does not hold up the other files of the list, and is applied when it arrives", async () => {
    const world = await outdatedWorld();
    const { ws, relay, room } = world;
    const hanging = holdRequest(relay, "GET raw a.png");
    ws.receive(world.snapshot());
    await hanging.started;
    await vi.waitFor(() => expect(room.files["b.png"]?.serverVersion).toBe(2));
    expect(world.onRoomSnapshotApplied).toHaveBeenCalledOnce();
    expect(room.files["a.png"]?.serverVersion).toBe(1);
    hanging.release();
    await vi.waitFor(() => expect(room.files["a.png"]?.serverVersion).toBe(2));
    expect(world.disk()).toEqual({ "Room/a.png": [...V2], "Room/b.png": [...V2] });
  });

  it("is not started over by every file list, and is applied when it arrives", async () => {
    const world = await outdatedWorld();
    const { ws, relay, room } = world;
    const hanging = holdRequest(relay, "GET raw a.png");
    ws.receive(world.snapshot());
    await vi.waitFor(() => expect(room.files["b.png"]?.serverVersion).toBe(2));
    const hold = relay.onRequest;
    const requests: string[] = [];
    relay.onRequest = (request) => { requests.push(request); return hold(request); };
    for (let list = 0; list < 3; list += 1) {
      ws.receive(world.snapshot());
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    expect(requests).toEqual([]);
    expect(room.files["a.png"]?.serverVersion).toBe(1);
    hanging.release();
    await vi.waitFor(() => expect(room.files["a.png"]?.serverVersion).toBe(2));
  });

  it("is started again next to the first after a minute, and the first can still arrive", async () => {
    const world = await outdatedWorld();
    const { ws, relay, room } = world;
    const first = holdRequest(relay, "GET raw a.png");
    ws.receive(world.snapshot());
    await vi.waitFor(() => expect(room.files["b.png"]?.serverVersion).toBe(2));
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
    relay.onRequest = () => undefined;
    const second = holdRequest(relay, "GET raw a.png");
    ws.receive(world.snapshot());
    await second.started;
    await new Promise((resolve) => setTimeout(resolve, 150));
    first.release();
    await vi.waitFor(() => expect(room.files["a.png"]?.serverVersion).toBe(2));
    second.release();
    await settle();
    expect(world.disk()).toEqual({ "Room/a.png": [...V2], "Room/b.png": [...V2] });
  });

  it("uses the original download even if the parallel attempt fails first", async () => {
    const world = await outdatedWorld();
    const { ws, relay, room, sync } = world;
    const first = holdRequest(relay, "GET raw a.png");
    ws.receive(world.snapshot());
    await vi.waitFor(() => expect(room.files["b.png"]?.serverVersion).toBe(2));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    let fail!: (error: Error) => void;
    relay.onRequest = () => new Promise<void>((_resolve, reject) => { fail = reject; });
    ws.receive(world.snapshot());
    try {
      await vi.waitFor(() => expect(world.onRoomSnapshotApplied).toHaveBeenCalledTimes(2));
      fail(new Error("connection reset"));
      await settle();
      first.release();
      await vi.waitFor(() => expect(room.files["a.png"]?.serverVersion).toBe(2));
    } finally {
      sync.disconnect();
    }
  });

  it("does not overwrite an edit made while it was on its way", async () => {
    const world = await outdatedWorld();
    const { ws, relay, room, vault } = world;
    const hanging = holdRequest(relay, "GET raw a.png");
    ws.receive(world.snapshot());
    await vi.waitFor(() => expect(room.files["b.png"]?.serverVersion).toBe(2));
    vault.files.set("Room/a.png", OWN);
    room.files["a.png"]!.dirty = true;
    hanging.release();
    await vi.waitFor(() => expect(room.files["a.png"]?.serverVersion).toBe(2));
    expect(Object.values(world.disk())).toContainEqual([...OWN]);
  });

  it("does not hold up the next connection", async () => {
    const world = await outdatedWorld();
    const { relay, room, sync } = world;
    holdRequest(relay, "GET raw a.png@2");
    world.ws.receive(world.snapshot());
    await settle();
    sync.disconnect();
    const ws = await world.connect();
    await world.hello(ws);
    relay.onRequest = () => undefined;
    ws.receive(world.snapshot());
    await vi.waitFor(() => expect([room.files["a.png"]?.serverVersion, room.files["b.png"]?.serverVersion]).toEqual([2, 2]), { timeout: 90 });
  });

  it("tells about a paused name that waits for its download, and asks again", async () => {
    const world = await outdatedWorld({ room: { pathRecoveryKeys: ["a.png"], pathCollisionPaths: ["a.png"] } });
    const { ws, relay, room, vault } = world;
    (vault as VaultAdapter).recoverFile = async (path, copy, replacement) => {
      await vault.rename(path, copy);
      vault.files.set(path, (replacement as { bytes: Uint8Array }).bytes);
    };
    const hanging = holdRequest(relay, "GET raw a.png");
    answerSubscriptions(world, ws);
    ws.receive(world.snapshot());
    await hanging.started;
    await vi.waitFor(() => expect(room.files["b.png"]?.serverVersion).toBe(2));
    expect(room.pathRecoveryErrors).toEqual({ "a.png": expect.stringContaining("taking too long") });
    // The download hangs for good, so another one is started after a minute.
    const requests = vi.fn();
    relay.onRequest = requests;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(requests).not.toHaveBeenCalled();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
    await vi.waitFor(() => expect(room.files["a.png"]?.serverVersion).toBe(2));
    expect(room.pathRecoveryKeys).toEqual([]);
  });

  it.each(["arrives", "fails"])("uses the download of a paused name that takes longer every time, once it %s", async (outcome) => {
    const world = await outdatedWorld({ room: { pathRecoveryKeys: ["a.png"], pathCollisionPaths: ["a.png"] } });
    const { ws, relay, room, vault } = world;
    (vault as VaultAdapter).recoverFile = async (path, copy, replacement) => {
      await vault.rename(path, copy);
      vault.files.set(path, (replacement as { bytes: Uint8Array }).bytes);
    };
    let requests = 0;
    // Every download takes four times as long as a file list waits for it.
    relay.onRequest = async (request) => {
      if (!request.startsWith("GET raw a.png")) return;
      const attempt = ++requests;
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (outcome === "fails" && attempt === 1) throw new Error("connection reset");
    };
    answerSubscriptions(world, ws);
    ws.receive(world.snapshot());
    await vi.waitFor(() => expect(room.files["a.png"]?.serverVersion).toBe(2), { timeout: 4_000 });
    expect(requests).toBe(outcome === "fails" ? 2 : 1);
    expect(world.disk()["Room/a.png"]).toEqual([...V2]);
    expect([room.pathRecoveryKeys, room.pathRecoveryErrors ?? {}]).toEqual([[], {}]);
  });
});

describe("a room where the owner's version always wins", () => {
  it.each(["a live change", "a raw notice"])("keeps the owner's edit that still waits to be sent when %s arrives", async (source) => {
    const world = await outdatedWorld({ deps: { isOwnVersionKept: () => true } });
    const { ws, vault, room } = world;
    vault.files.set("Room/a.png", OWN);
    room.files["a.png"]!.dirty = true;
    ws.receive(source === "a live change" ? world.json("a.png") : world.notice("a.png"));
    await settle();
    expect(world.disk()).toEqual({ "Room/a.png": [...OWN], "Room/b.png": [...V1] });
    expect(room.files["a.png"]).toMatchObject({ serverVersion: 1, dirty: true });
    answerSubscriptions(world, ws);
    await undoEdit(world);
    await vi.waitFor(() => expect(world.disk()["Room/a.png"]).toEqual([...V2]));
    expect(room.files["a.png"]).toMatchObject({ serverVersion: 2, dirty: false });
  });

  it("gets the member's version when the edit is undone long after the last file list", async () => {
    const world = await outdatedWorld({ deps: { isOwnVersionKept: () => true } });
    const { ws, vault, room } = world;
    vault.files.set("Room/a.png", OWN);
    room.files["a.png"]!.dirty = true;
    ws.receive(world.json("a.png"));
    ws.receive(world.snapshot());
    answerSubscriptions(world, ws);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.disk()["Room/a.png"]).toEqual([...OWN]);
    await undoEdit(world);
    await vi.waitFor(() => expect(world.disk()["Room/a.png"]).toEqual([...V2]));
    // Nothing was passed over any more, so the next undone edit asks for nothing.
    const asked = ws.subscriptions().length;
    room.files["a.png"]!.dirty = true;
    await undoEdit(world, V2);
    expect(ws.subscriptions()).toHaveLength(asked);
  });
});

describe("an edit that is undone before it is sent", () => {
  it("does not keep back what the file list had for the file", async () => {
    const world = await outdatedWorld();
    const { ws, room } = world;
    room.files["a.png"]!.dirty = true;
    ws.receive(world.snapshot());
    await vi.waitFor(() => expect(room.files["b.png"]?.serverVersion).toBe(2));
    expect(room.files["a.png"]?.serverVersion).toBe(1);
    answerSubscriptions(world, ws);
    await undoEdit(world);
    await vi.waitFor(() => expect(world.disk()["Room/a.png"]).toEqual([...V2]));
  });

  it("does not keep back a delete either", async () => {
    const world = await outdatedWorld();
    const { ws, relay, room } = world;
    room.files["a.png"]!.dirty = true;
    relay.files.get("a.png")!.deleted = true;
    ws.receive(world.snapshot());
    await vi.waitFor(() => expect(world.disk()).toEqual({ "Room/b.png": [...V2] }));
  });
});

describe("a file that a teammate changed or deleted while this device was offline", () => {
  it("comes back with the teammate's version when it was deleted here", async () => {
    const onDeleteWithdrawn = vi.fn();
    const world = await outdatedWorld({ deps: { onDeleteWithdrawn } });
    const { ws, vault, room } = world;
    vault.files.delete("Room/a.png");
    room.files["a.png"]!.localDeleted = true;
    ws.receive(world.snapshot());
    await vi.waitFor(() => expect(world.disk()).toEqual({ "Room/a.png": [...V2], "Room/b.png": [...V2] }));
    expect(room.files["a.png"]).toMatchObject({ serverVersion: 2, dirty: false });
    expect(room.files["a.png"]?.localDeleted).toBeUndefined();
    expect(onDeleteWithdrawn).toHaveBeenCalledExactlyOnceWith(room.roomId, "a.png");
  });

  it("is kept as a conflict copy when it was edited here and deleted there", async () => {
    const world = await outdatedWorld();
    const { ws, relay, vault, room } = world;
    vault.files.set("Room/a.png", OWN);
    room.files["a.png"]!.dirty = true;
    relay.files.get("a.png")!.deleted = true;
    ws.receive(world.snapshot());
    await vi.waitFor(() => expect(world.disk()["Room/b.png"]).toEqual([...V2]));
    const { "Room/b.png": _other, ...rest } = world.disk();
    expect(Object.keys(rest)).toEqual([expect.stringMatching(/^Room\/a \(conflict .*\)\.png$/)]);
    expect(Object.values(rest)).toEqual([[...OWN]]);
  });
});

/** What the watcher does once the file is as it was. */
async function undoEdit({ vault, room, engine }: World, content = V1): Promise<void> {
  vault.files.set("Room/a.png", content);
  await engine.pushLocalChange(room, "a.png", "A laptop");
  await settle();
}
