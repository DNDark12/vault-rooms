// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { disk, notices } from "./obsidian.js";
import { liveText, post, settle, shared, times, until, type World } from "./world.js";

const pathsOnRelay = async (w: World, roomId: string): Promise<string[]> => {
  const response = await fetch(`${w.baseUrl}/api/rooms/${roomId}/files`, { headers: { authorization: `Bearer ${w.owner.deviceToken}` } });
  return ((await response.json()) as any).files.filter((file: any) => !file.deleted).map((file: any) => file.relativePath);
};


// The tab opens the note under its new name as soon as Obsidian reports the rename. The create that asked for the rename
// opens it as well, a moment later. Here the second read of the saved document takes 30 ms, so that the first gets ahead of
// it; without that delay it depends on the speed of the disk.
for (const slow of [false, true]) it(`a new note keeps its text once when its name was taken meanwhile and the note is open${slow ? ", one slow read" : ""}`, { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  const { docStore } = b.plugin.crdtSessionManager.deps, load = docStore.load.bind(docStore); let reads = 0;
  docStore.load = async (roomId: string, path: string, epoch: number) => { if (slow && path.startsWith("Untitled (") && ++reads === 2) await settle(30); return load(roomId, path, epoch); };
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
