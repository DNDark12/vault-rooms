// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { disk, notices, TFile } from "./obsidian.js";
import { heldFile, liveText, openLive, post, settle, shared, times, until, type World } from "./world.js";

it("does not forget a relay deletion when an identical local-only copy is removed", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "n.md": "old\n", "keep.md": "keep\n" });
  await a.remove("n.md");
  await until(() => Boolean(b.room.files["n.md"]?.deletedSha256) && !b.texts()["n.md"], "B to apply A's delete");
  const deletedSha256 = b.room.files["n.md"]!.deletedSha256;
  await b.stop();
  await b.write("n.md", "old\n");
  await b.start();
  await settle(1_500);
  expect((await w.relayTexts())["n.md"]).toBeUndefined();
  await b.remove("n.md");
  await settle(500);
  expect.soft(b.room.files["n.md"]?.deletedSha256).toBe(deletedSha256);
  await b.stop();
  await b.write("n.md", "old\n");
  await b.start();
  await settle(3_000);
  expect(b.texts()["n.md"]).toBe("old\n");
  expect((await w.relayTexts())["n.md"]).toBeUndefined();
});

it.each(["replacement", "whole-file replacement", "byte-identical", "in-place edit", "unchanged"] as const)(
  "reconciles an offline relay deletion with a local %s before receiving the delete",
  { timeout: 60_000 },
  async (kind) => {
    const live = kind !== "whole-file replacement";
    const { w, a, b } = await shared({ "n.md": "old\n", "keep.md": "keep\n" }, { crdtEnabled: live });
    await b.stop();
    const final = "old\nteammate\n";
    if (live) a.type(await openLive(a, "n.md"), 4, "teammate\n");
    else await a.write("n.md", final);
    await until(async () => (await w.relayTexts())["n.md"] === final, "the relay to save the final edit");
    await a.remove("n.md");
    await until(async () => (await w.relayTexts())["n.md"] === undefined, "the relay to delete the original");
    const newText = "local text\n";
    if (kind === "replacement" || kind === "whole-file replacement" || kind === "byte-identical") {
      await b.remove("n.md");
      await b.write("n.md", kind === "byte-identical" ? final : newText);
    } else if (kind === "in-place edit") {
      await b.write("n.md", newText);
    }
    await b.start();
    if (kind === "replacement" || kind === "whole-file replacement") {
      await until(async () => (await w.relayTexts())["n.md"] === newText, "the new file to sync under the deleted name", 6_000);
      expect(b.texts()["n.md"]).toBe(newText);
    } else {
      await settle(2_500);
      expect((await w.relayTexts())["n.md"]).toBeUndefined();
      expect(b.texts()["n.md"]).toBe(kind === "byte-identical" ? final : undefined);
      const copies = Object.entries(b.texts()).filter(([path]) => path.includes("conflict")).map(([, text]) => text);
      expect(copies).toEqual(kind === "in-place edit" ? [newText] : []);
    }
  }
);

it.each([true, false])("does not republish a replacement that a previous startup matched to a live note (CRDT: %s)", { timeout: 60_000 }, async (crdtEnabled) => {
  const { w, a, b } = await shared({ "n.md": "old\n", "keep.md": "keep\n" }, { crdtEnabled });
  await b.stop();
  await b.remove("n.md");
  await b.write("n.md", "old\n");
  const replacement = b.vault.getAbstractFileByPath(b.path("n.md"));
  const creationTime = replacement instanceof TFile ? replacement.stat.ctime : undefined;
  await b.start();
  expect(creationTime).toBeDefined();
  await until(() => b.room.files["n.md"]?.localFileCreatedAt === creationTime, "B to establish the current disk baseline at startup", 4_000);
  await b.stop();
  if (crdtEnabled) a.type(await openLive(a, "n.md"), 4, "last edit\n");
  else await a.write("n.md", "old\nlast edit\n");
  await until(async () => (await w.relayTexts())["n.md"] === "old\nlast edit\n", "the relay to save the last edit");
  await a.remove("n.md");
  await until(async () => !("n.md" in await w.relayTexts()), "the relay to delete the live note");
  await b.start();
  await settle(3_000);
  expect((await w.relayTexts())["n.md"]).toBeUndefined();
  expect(b.texts()["n.md"]).toBeUndefined();
});

it("shares a different replacement when the last live edit and delete happened while disconnected", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "n.md": "old\n", "keep.md": "keep\n" });
  const tab = await openLive(a, "n.md");
  b.offline();
  await until(() => b.plugin.syncState !== "connected", "B to disconnect");
  a.type(tab, 4, "last live update\n");
  await until(async () => (await w.relayTexts())["n.md"] === "old\nlast live update\n", "the relay to save the last text");
  await a.remove("n.md");
  await until(async () => !("n.md" in await w.relayTexts()), "the relay to delete the note");
  b.online();
  await until(() => b.room.files["n.md"]?.serverSha256 === null && !("n.md" in b.texts()), "B to apply the snapshot delete");
  await b.stop();
  await b.write("n.md", "old\n");
  await b.start();
  await until(async () => (await w.relayTexts())["n.md"] === "old\n", "the different replacement to sync", 7_000);
});

it("keeps a byte-identical recreation local after this device deleted the note", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "n.md": "old\n", "keep.md": "keep\n" });
  await b.remove("n.md");
  await until(async () => !("n.md" in await w.relayTexts()) && !("n.md" in a.texts()), "the delete to reach A and the relay");
  await b.stop();
  await b.write("n.md", "old\n");
  await b.start();
  await settle(4_000);
  expect(b.texts()["n.md"]).toBe("old\n");
  expect(await w.relayTexts()).toEqual({ "keep.md": "keep\n" });
});

it("keeps a byte-identical recreation local after deleting a note whose rename was still queued", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "n.md": "old\n", "keep.md": "keep\n" });
  const original = w.relay.testRepo.getFile(w.roomId, "n.md");
  const socket = b.plugin.syncSocket;
  const receive = socket.handleMessage.bind(socket);
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let held = false;
  socket.handleMessage = async (raw: string) => {
    if (!held && JSON.parse(raw).type === "crdt_renamed") { held = true; await waiting; }
    return receive(raw);
  };
  try {
    await b.rename("n.md", "m.md");
    await until(() => held && w.relay.testRepo.getFile(w.roomId, "m.md")?.id === original.id, "the relay to rename the note before B gets the reply");
    await b.remove("m.md");
    await until(() => b.room.pendingCrdtOperations?.some(op => op.deleteAfterAck) === true, "the delete to follow the rename");
  } finally {
    release();
  }
  await until(async () => {
    const file = w.relay.testRepo.getFile(w.roomId, "m.md");
    return file?.id === original.id && Boolean(file.deleted_at) && !("m.md" in a.texts()) && !b.room.pendingCrdtOperations?.length;
  }, "the journal rename and delete to settle");
  await b.stop();
  await b.write("m.md", "old\n");
  await b.start();
  await settle(4_000);
  expect(b.texts()["m.md"]).toBe("old\n");
  expect(await w.relayTexts()).toEqual({ "keep.md": "keep\n" });
});

it.each([false, true])("compares new files with the final deleted live text (new empty file: %s)", { timeout: 60_000 }, async (isNew) => {
  const { w, a, b } = await shared({ "n.md": "", "keep.md": "keep\n" });
  await openLive(b, "n.md");
  const tab = await openLive(a, "n.md");
  const lastText = "A appended before delete\n";
  a.type(tab, 0, lastText);
  await until(async () => b.texts()["n.md"] === lastText && (await w.relayTexts())["n.md"] === lastText, "both saved notes to contain the last edit", 8_000);
  await a.remove("n.md");
  await until(() => b.room.files["n.md"]?.serverSha256 === null, "B to track the deleted note");
  await b.stop();
  await b.write("n.md", isNew ? "" : lastText);
  await b.start();
  if (isNew) await until(async () => (await w.relayTexts())["n.md"] === "", "the genuinely different empty file to sync", 6_000);
  else await settle(3_000);
  expect(await w.relayTexts()).toEqual({ "keep.md": "keep\n", ...(isNew && { "n.md": "" }) });
});

it("shares the other new files and retries a replacement held during the startup scan", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "n.md": "old\n", "keep.md": "keep\n" });
  await a.remove("n.md");
  await until(() => b.room.files["n.md"]?.serverSha256 === null, "B to track the deleted note");
  await b.stop();
  await b.write("n.md", "replacement\n");
  await b.write("neighbor.md", "neighbor\n");
  const read = b.vault.read.bind(b.vault);
  let attempted = false;
  let held = true;
  b.vault.read = async (file) => {
    if (held && file.path === b.path("n.md")) { attempted = true; throw heldFile(); }
    return read(file);
  };
  await b.start();
  await until(() => attempted, "startup to read the held replacement");
  const neighborArrived = await until(async () => (await w.relayTexts())["neighbor.md"] === "neighbor\n", "unrelated file to sync while the replacement is held", 5_000).then(() => true, () => false);
  held = false;
  await until(async () => (await w.relayTexts())["n.md"] === "replacement\n", "the replacement to sync after release", 6_000);
  expect(neighborArrived).toBe(true);
});

const pathsOnRelay = async (w: World, roomId: string): Promise<string[]> => {
  const response = await fetch(`${w.baseUrl}/api/rooms/${roomId}/files`, { headers: { authorization: `Bearer ${w.owner.deviceToken}` } });
  return ((await response.json()) as any).files.filter((file: any) => !file.deleted).map((file: any) => file.relativePath);
};


// The tab opens the note under its new name as soon as Obsidian reports the rename. The create that asked for the rename
// opens it as well, a moment later. Here the second read of the saved document takes 30 ms, so that the first gets ahead of
// it; without that delay it depends on the speed of the disk.
for (const slow of [false, true]) it(`a new note keeps its text once when its name was taken meanwhile and the note is open${slow ? ", one slow read" : ""}`, { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  const { docStore } = b.plugin.crdtSessionManager.deps, load = docStore.loadDocument.bind(docStore); let reads = 0;
  docStore.loadDocument = async (roomId: string, path: string, epoch: number) => { if (slow && path.startsWith("Untitled (") && ++reads === 2) await settle(30); return load(roomId, path, epoch); };
  b.offline(); await settle(300);
  await a.write("Untitled.md", "Ann's list\n"); await settle(1_500);
  await b.write("Untitled.md", ""); const tab = b.open("Untitled.md"); await settle(300);
  b.type(tab, 0, "Bob's words\n"); await settle(3_500);
  b.online(); await settle(8_000);
  const relay = await w.relayTexts();
  const name = Object.keys(relay).find((path) => path !== "Untitled.md" && path.startsWith("Untitled"))!;
  expect(times(relay[name], "Bob's words")).toBe(1);
});

it("a new note under the name of a deleted one is not mixed with the deleted note", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "three.md": "alpha one\nalpha two\n" });
  a.offline(); b.offline(); await settle(300);
  await b.rename("three.md", "one.md"); await settle(600);
  b.writeNow("one.md", "alpha one\nalpha two\nfrom B\n"); await settle(1_500);
  await a.remove("three.md"); await settle(1_500);
  await a.write("three.md", "gamma one\ngamma two\n"); await settle(1_500);
  a.online(); await settle(3_000);
  b.online(); await settle(8_000);
  const all = [await w.relayTexts(), a.texts(), b.texts()];
  const texts = all.flatMap((files) => Object.values(files));
  expect.soft(texts.filter((text) => text.includes("gamma") && text.includes("from B"))).toEqual([]);
  expect.soft(texts.some((text) => text.includes("alpha one"))).toBe(true);
});

it("a sentence that was cut off when Obsidian ended is there once after it is finished", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "a.md": "# Shopping\nmilk\n" });
  await b.plugin.crdtSessionManager.ensureSessionIfKnown(w.roomId, "a.md");
  a.writeNow("a.md", "# Shopping\nmilk\nbread and\n");
  await until(() => liveText(b, w, "a.md").includes("bread and"), "the line at B");
  a.crash(); a.blocked = true;
  await a.start(false); await settle(800);
  a.writeNow("a.md", "# Shopping\nmilk\nbread and butter\n"); await settle(1_000);
  a.online(); await settle(6_000);
  const relay = await w.relayTexts();
  expect(times(relay["a.md"], "bread and")).toBe(1);
  expect(relay["a.md"]).toContain("bread and butter");
});

it("a room made again with the same name can be added after the old one was deleted", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "a.md": "one\n" });
  await post(w, "DELETE", `/api/rooms/${w.roomId}`, undefined);
  await until(() => !b.plugin.isRoomMounted(w.roomId), "B to hear that the room is gone");
  const { room } = await post(w, "POST", "/api/rooms", { name: "Room", type: "folder", sourcePath: "Room2", mountName: "Room", capabilities: [] });
  await post(w, "POST", `/api/rooms/${room.id}/acl`, { subjectType: "user", subjectId: w.members[0].user.id, effect: "allow", preset: "editor", pathPattern: "**/*" });
  await b.plugin.refreshRooms({ notify: false });
  notices.length = 0;
  const newRoom = b.plugin.visibleRooms.find((candidate: any) => candidate.id === room.id);
  await b.plugin.mountRoom(newRoom);
  expect(b.plugin.isRoomMounted(room.id)).toBe(true);
  // The files of the old room were not meant for the members of the new one.
  await settle(2_000);
  expect(await pathsOnRelay(w, room.id)).toEqual([]);
  expect(b.texts()["a.md"]).toBe("one\n");
  expect(b.plugin.settings.mountedRooms[room.id].mountPath).toBe("Shared/Room 2");
  expect(notices.join()).toContain('uses the folder "Shared/Room 2"');
  // It keeps that folder, and shares what is written there.
  await b.plugin.unmountRoom(room.id);
  await b.plugin.mountRoom(newRoom);
  expect(b.plugin.settings.mountedRooms[room.id].mountPath).toBe("Shared/Room 2");
  await b.vault.createFolder("Shared/Room 2");
  await b.vault.create("Shared/Room 2/new.md", "new\n");
  await until(async () => (await pathsOnRelay(w, room.id)).join() === "new.md", "the new file on the relay");
});

it.each(["Forget room", "Forget server", "Delete room", "Forget room with a nested replacement"])(
  "%s keeps the previous room's files local after restarting",
  { timeout: 60_000 },
  async (action) => {
    const { w, a, b } = await shared({ "Sub/old.md": "previous room\n" });
    const dev = action === "Delete room" ? a : b;
    const creator = dev === a ? w.members[0] : w.owner;
    const oldPath = dev.room.mountPath;
    if (action === "Forget server") {
      const connection = dev.plugin.getActiveServer();
      await dev.plugin.forgetServer(connection.id);
      dev.plugin.settings.servers.push({ ...connection, id: "new-connection" });
      await dev.plugin.saveSettings();
    } else if (action === "Delete room") {
      await dev.plugin.deleteRoom(dev.plugin.visibleRooms.find((room: any) => room.id === w.roomId));
    } else {
      await dev.plugin.forgetRoom(w.roomId);
    }
    expect(dev.plugin.settings.mountedRooms[w.roomId]).toBeUndefined();
    await dev.stop();
    await dev.start();

    const creatorWorld = { ...w, owner: creator };
    const { room } = await post(creatorWorld, "POST", "/api/rooms", {
      name: "Replacement", type: "folder", sourcePath: "Replacement", mountName: "Replacement",
      crdtEnabled: false, capabilities: []
    });
    await post(creatorWorld, "POST", `/api/rooms/${room.id}/acl`, {
      subjectType: "user", subjectId: dev.login.user.id, effect: "allow", preset: "editor", pathPattern: "**/*"
    });
    await dev.plugin.refreshRooms({ notify: false });
    dev.plugin.settings.roomMountPaths[room.id] = action.endsWith("nested replacement") ? `${oldPath}//Sub` : oldPath;
    await dev.plugin.mountRoom(dev.plugin.visibleRooms.find((candidate: any) => candidate.id === room.id));

    expect.soft(dev.plugin.mountedPathFor(room.id)).toBe(`${oldPath} 2`);
    expect.soft(await pathsOnRelay(creatorWorld, room.id)).toEqual([]);
    expect(dev.texts()["Sub/old.md"]).toBe("previous room\n");
  }
);

it("reuses the same room's moved folder after forgetting the server", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "old.md": "same room\n" });
  await b.vault.rename(b.vault.getAbstractFileByPath("Shared/Room")!, "Shared/Moved");
  const connection = b.plugin.getActiveServer();
  await b.plugin.forgetServer(connection.id);
  b.plugin.settings.servers.push({ ...connection, id: "new-connection" });
  await b.plugin.saveSettings();
  await b.stop();
  await b.start();
  await b.mountRoom();
  expect(b.plugin.mountedPathFor(w.roomId)).toBe("Shared/Moved");
  expect(b.vault.texts()["Shared/Moved/old.md"]).toBe("same room\n");
});

it.each(["Shared//Room/Sub", "Shared\\Room\\Sub"])("a folder inside another room is refused however it is written (%s)", { timeout: 60_000 }, async (path) => {
  const { w, b } = await shared({ "Sub/a.md": "one\n" });
  const { room } = await post(w, "POST", "/api/rooms", { name: "Two", type: "folder", sourcePath: "Room2", mountName: "Two", capabilities: [] });
  await post(w, "POST", `/api/rooms/${room.id}/acl`, { subjectType: "user", subjectId: w.members[0].user.id, effect: "allow", preset: "editor", pathPattern: "**/*" });
  await b.plugin.refreshRooms({ notify: false });
  b.plugin.settings.roomMountPaths[room.id] = path;
  await b.plugin.mountRoom(b.plugin.visibleRooms.find((candidate: any) => candidate.id === room.id));
  await settle(1_000);
  expect([b.plugin.isRoomMounted(room.id), await pathsOnRelay(w, room.id)]).toEqual([false, []]);
});

it("a folder that B may write to but not read does not hold up B's other notes", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "k.md": "k\n" });
  await post(w, "POST", `/api/rooms/${w.roomId}/acl`, { subjectType: "user", subjectId: w.members[0].user.id, effect: "deny", permissions: ["file:read"], pathPattern: "Inbox/**" });
  await settle(1_000);
  await b.write("Inbox/idea.md", "for the inbox\n"); await settle(1_500);
  await b.write("mine.md", "ordinary\n"); await settle(4_000);
  b.offline(); await settle(500); b.online(); await settle(6_000);
  const relay = await w.relayTexts();
  expect(relay["mine.md"]).toBe("ordinary\n");
});

it("in a room without live editing the open tab stays on the shared note after a conflict", { timeout: 60_000 }, async () => {
  const { a, b } = await shared({ "one.md": "one\n" }, { crdtEnabled: false });
  const tabA = a.open("one.md"), tabB = b.open("one.md"); await settle(500);
  a.type(tabA, 0, "from A "); b.type(tabB, 0, "from B ");
  await settle(8_000);
  expect(tabB.file.path).toBe(b.path("one.md"));
});

it("keeps the text if Obsidian crashes just after moving a new note to its assigned name", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  b.offline();
  await settle(300);
  await a.write("Untitled.md", "A's text\n");
  await b.write("Untitled.md", "B's draft at the assigned name\n");
  await until(async () => (await w.relayTexts())["Untitled.md"] === "A's text\n", "A's note to take the original name");
  const rename = b.vault.rename.bind(b.vault);
  let assigned: string | undefined;
  b.vault.rename = async (file, path) => {
    const original = file.path;
    await rename(file, path);
    if (original === b.path("Untitled.md") && path !== original) {
      assigned = path.slice(b.mount.length + 1);
      b.crash();
    }
  };
  b.online();
  await until(() => assigned !== undefined, "B to move the note to the assigned name");
  await b.start();
  await settle(6_000);
  const relay = await w.relayTexts();
  expect(relay["Untitled.md"]).toBe("A's text\n");
  expect(relay[assigned!]).toBe("B's draft at the assigned name\n");
});
