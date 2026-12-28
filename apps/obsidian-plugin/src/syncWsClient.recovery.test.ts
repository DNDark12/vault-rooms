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
    relay.onRequest = () => undefined;
    await vi.waitFor(() => expect(room.files["a.png"]?.serverVersion).toBe(2));
    expect(room.pathRecoveryKeys).toEqual([]);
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
    // The owner undoes the edit, so nothing is sent and the member's version has to come after all.
    vault.files.set("Room/a.png", V1);
    room.files["a.png"]!.dirty = false;
    answerSubscriptions(world, ws);
    await vi.waitFor(() => expect(world.disk()["Room/a.png"]).toEqual([...V2]));
  });
});
