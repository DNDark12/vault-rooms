// @vitest-environment jsdom
import { isDeepStrictEqual } from "node:util";
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { notices } from "./obsidian.js";
import { type Dev, post, settle, shared, until, type World } from "./world.js";

const WRITES = ["file:write", "file:create", "file:delete", "sync:push"];
const viewOnly = (w: World, pathPattern: string) => post(w, "POST", `/api/rooms/${w.roomId}/acl`,
  { subjectType: "user", subjectId: w.members[0].user.id, effect: "deny", permissions: WRITES, pathPattern });
const said = (part: string) => notices.some((notice) => String((notice as any).message ?? notice).includes(part));
const conflictCopies = (dev: Dev) => Object.entries(dev.texts()).filter(([path]) => path.includes("conflict")).map(([, text]) => text);
const moveRoom = async (dev: Dev, w: World, folder: string) => {
  dev.plugin.settings.roomMountPaths[w.roomId] = folder;
  await dev.mountRoom();
};

it("does not share deleted files again when a forgotten room is mounted in its old folder", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n", "old.md": "old\n", "old.canvas": "{}" });
  await b.plugin.forgetRoom(w.roomId);
  await a.remove("old.md"); await a.remove("old.canvas");
  await until(async () => Object.keys(await w.relayTexts()).join() === "k.md", "both deletes to reach the relay");
  notices.length = 0;
  await b.mountRoom(); await settle(3_000);
  expect(Object.keys(await w.relayTexts())).toEqual(["k.md"]);
  expect(Object.keys(a.texts())).toEqual(["k.md"]);
  expect(b.texts()).toMatchObject({ "old.md": "old\n", "old.canvas": "{}" });
  expect(said("stayed on this computer only")).toBe(true);
  // An edit says that the file is wanted.
  b.writeNow("old.md", "old\nstill needed\n"); b.writeNow("old.canvas", '{"b":1}');
  await until(() => a.texts()["old.md"] === "old\nstill needed\n" && a.texts()["old.canvas"] === '{"b":1}', "the edited files on A");
});

it("shares what is in the folder when a room is mounted for the first time, also under a deleted name", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n", "old.md": "old\n" }, { members: 2 });
  await a.remove("old.md");
  await until(async () => Object.keys(await w.relayTexts()).join() === "k.md", "the delete to reach the relay");
  const c = w.devs[2]!;
  await c.start(); await c.vault.createFolder("Shared"); await c.write("old.md", "my own\n"); await c.mountRoom();
  await until(() => a.texts()["old.md"] === "my own\n" && b.texts()["old.md"] === "my own\n", "C's file on the others");
});

it("keeps the files of a room out of another one that is mounted in the folder it left", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "k.md": "private to the first room\n" });
  await moveRoom(b, w, "Elsewhere");
  const { room } = await post(w, "POST", "/api/rooms", { name: "Second", type: "folder", sourcePath: "Second", mountName: "Second", capabilities: [] });
  await post(w, "POST", `/api/rooms/${room.id}/acl`, { subjectType: "user", subjectId: w.members[0].user.id, effect: "allow", preset: "editor", pathPattern: "**/*" });
  await b.plugin.refreshRooms({ notify: false });
  b.plugin.settings.roomMountPaths[room.id] = b.mount;
  await b.plugin.mountRoom(b.plugin.visibleRooms.find((candidate: any) => candidate.id === room.id));
  await settle(1_500);
  const listed = await post(w, "GET", `/api/rooms/${room.id}/files`, undefined);
  expect(listed.files).toEqual([]);
});

for (const crdtEnabled of [true, false]) {
  it(`shares a delete that waits when the room gets another folder (live editing ${crdtEnabled})`, { timeout: 60_000 }, async () => {
    const { w, a, b } = await shared({ "k.md": "k\n", "gone.md": "gone\n", "gone.canvas": "{}" }, { crdtEnabled });
    // Deleted just before the move, so the request has not been sent yet.
    const coordinator = b.plugin.roomCoordinators.get(w.roomId);
    coordinator.debounce = () => undefined;
    await b.remove("gone.md"); await b.remove("gone.canvas");
    await until(() => b.room.files["gone.md"]?.localDeleted === true && b.room.files["gone.canvas"]?.localDeleted === true, "both deletes to wait");
    await moveRoom(b, w, "Elsewhere"); await settle(2_500);
    expect(Object.keys(await w.relayTexts())).toEqual(["k.md"]);
    expect(Object.keys(a.texts())).toEqual(["k.md"]);
    expect(Object.keys(b.vault.texts()).filter((path) => path.startsWith("Elsewhere/"))).toEqual(["Elsewhere/k.md"]);
  });
}

it("can change the folder of a room with a file that the relay refuses for good", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "k.md": "k\n", "big.canvas": "{}" });
  Object.assign(b.room.files["big.canvas"]!, { dirty: true, syncError: "too large" });
  notices.length = 0;
  await moveRoom(b, w, "Elsewhere"); await settle(1_000);
  expect(b.room.mountPath).toBe("Elsewhere");
  expect(said("big.canvas")).toBe(true);
});

it("names files that were added while the room was not mounted when it moves to another folder without them", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "k.md": "k\n" });
  await b.plugin.unmountRoom(w.roomId); await b.write("added.md", "added\n"); notices.length = 0;
  await moveRoom(b, w, "Elsewhere"); await settle(3_000);
  expect("added.md" in await w.relayTexts() || said("added.md")).toBe(true);
});

it("sends text that was queued for live editing when the folder changes after live editing was switched off", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n", "plan.md": "plan\n" });
  await b.plugin.unmountRoom(w.roomId);
  b.writeNow("plan.md", "plan\nwritten while unmounted\n");
  b.room.pendingCrdtTextPaths = ["plan.md"];
  await post(w, "PATCH", `/api/rooms/${w.roomId}`, { name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", crdtEnabled: false });
  await settle(1_000);
  await b.plugin.refreshRooms({ notify: false });
  await moveRoom(b, w, "Elsewhere");
  expect(b.room.mountPath).toBe("Elsewhere");
  await until(() => a.texts()["plan.md"]?.includes("written while unmounted") === true, "the text on A");
});

it("names the files with unshared changes when access is taken away", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "k.md": "k\n", "board.canvas": "{}" });
  b.plugin.roomCoordinators.get(w.roomId).debounce = () => undefined;
  b.writeNow("board.canvas", '{"b":"mine"}');
  await until(() => b.room.files["board.canvas"]?.dirty === true, "the edit to wait");
  notices.length = 0;
  await post(w, "POST", `/api/rooms/${w.roomId}/acl`, { subjectType: "user", subjectId: w.members[0].user.id, effect: "deny", preset: "editor", pathPattern: "**/*" });
  await until(() => conflictCopies(b).includes('{"b":"mine"}'), "the copy");
  await until(() => said('"board.canvas"'), "the notice");
});

it("does not share a folder again with a room that lost access offline once another room uses it", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "k.md": "k\n" });
  const { room } = await post(w, "POST", "/api/rooms", { name: "Second", type: "folder", sourcePath: "Second", mountName: "Second", capabilities: [] });
  await post(w, "POST", `/api/rooms/${room.id}/acl`, { subjectType: "user", subjectId: w.members[0].user.id, effect: "allow", preset: "editor", pathPattern: "**/*" });
  b.offline(); await settle(300);
  const { aclRule } = await post(w, "POST", `/api/rooms/${w.roomId}/acl`, { subjectType: "user", subjectId: w.members[0].user.id, effect: "deny", preset: "editor", pathPattern: "**/*" });
  b.online();
  await until(() => b.plugin.visibleRooms.map((visible: { id: string }) => visible.id).join() === room.id, "only the second room to be listed");
  for (const path of Object.keys(b.texts())) await b.vault.delete(b.vault.getAbstractFileByPath(b.path(path))!);
  b.plugin.settings.roomMountPaths[room.id] = b.mount;
  await b.plugin.mountRoom(b.plugin.visibleRooms[0]);
  expect(b.plugin.settings.mountedRooms[room.id].mountPath).toBe(b.mount);
  await post(w, "DELETE", `/api/rooms/${w.roomId}/acl/${aclRule.id}`, undefined);
  await b.plugin.refreshRooms({ notify: false });
  await b.write("secret.canvas", '{"for":"second"}'); await settle(3_000);
  expect(Object.keys(await w.relayTexts())).not.toContain("secret.canvas");
  expect(Object.keys(b.texts())).toEqual(["secret.canvas"]);
});

it("keeps unshared changes as copies when only one folder becomes view-only", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "Plans/live.md": "live\n", "Plans/board.canvas": "{}", "open.canvas": "{}" });
  b.offline(); await settle(300);
  b.writeNow("Plans/live.md", "live\nB offline\n"); b.writeNow("Plans/board.canvas", '{"b":1}'); b.writeNow("open.canvas", '{"b":2}'); await settle(1_500);
  await viewOnly(w, "Plans/**/*");
  notices.length = 0;
  b.online();
  await until(() => conflictCopies(b).length === 2, "two conflict copies");
  await settle(1_500);
  expect(conflictCopies(b).sort()).toEqual(["live\nB offline\n", '{"b":1}']);
  expect(said("you can only view some files in this room now")).toBe(true);
  await until(() => a.texts()["open.canvas"] === '{"b":2}', "the other edit on A");
  a.writeNow("Plans/live.md", "live\nA later\n"); a.writeNow("Plans/board.canvas", '{"a":1}');
  await until(() => b.texts()["Plans/live.md"] === "live\nA later\n" && b.texts()["Plans/board.canvas"] === '{"a":1}', "A's text on B");
  expect((await w.relayTexts())["Plans/live.md"]).toBe("live\nA later\n");
});

it("tries again to keep unshared changes when a file could not be read, and goes on with other rooms", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "k.md": "k\n", "board.canvas": "{}" });
  b.offline(); await settle(300);
  b.writeNow("board.canvas", '{"b":"mine"}'); await settle(800);
  await viewOnly(w, "**/*");
  const engine = b.plugin.syncEngine;
  const keep = engine.keepUnsharedEdits.bind(engine);
  let failures = 1;
  engine.keepUnsharedEdits = async (...args: unknown[]) => {
    if (failures-- > 0) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
    return keep(...args);
  };
  b.online();
  await until(() => failures <= 0, "the first try");
  await settle(500);
  await b.plugin.refreshRooms({ notify: false });
  await until(() => conflictCopies(b).includes('{"b":"mine"}'), "the copy");
  expect(b.room.canPushLocalEdits).toBe(false);
});

for (const [name, text] of [["note.md", "text\n"], ["board.canvas", "{}"]] as const) {
  it(`keeps ${name} shared when it is moved into a folder that the user may only view`, { timeout: 60_000 }, async () => {
    const { w, a, b } = await shared({ [name]: text, "Locked/k.md": "k\n" });
    await viewOnly(w, "Locked/**/*");
    await until(() => b.room.writePaths !== undefined, "the new rule on B");
    notices.length = 0;
    await b.rename(name, `Locked/${name}`);
    await until(() => b.texts()[name] === text, "the shared file to download again");
    await settle(2_000);
    expect(said("you can only view files at")).toBe(true);
    expect(await w.relayTexts()).toEqual({ [name]: text, "Locked/k.md": "k\n" });
    expect(a.texts()).toEqual({ [name]: text, "Locked/k.md": "k\n" });
  });

  it(`shares a copy when ${name} is moved out of a folder that the user may only view`, { timeout: 60_000 }, async () => {
    const { w, a, b } = await shared({ [`Locked/${name}`]: text, "k.md": "k\n" });
    await viewOnly(w, "Locked/**/*");
    await until(() => b.room.writePaths !== undefined, "the new rule on B");
    notices.length = 0;
    await b.rename(`Locked/${name}`, name);
    const expected = { [`Locked/${name}`]: text, "k.md": "k\n", [name]: text };
    await until(() => Object.keys(a.texts()).length === 3 && Object.keys(b.texts()).length === 3, "both files on both computers");
    await settle(2_000);
    expect(said("so it is still shared")).toBe(true);
    expect([await w.relayTexts(), a.texts(), b.texts()]).toEqual([expected, expected, expected]);
  });
}

for (const text of ["one\n", ""]) for (const edited of [false, true]) for (const replaced of [false, true]) {
  it(`keeps one note when both users rename it, unless one also edited it (text: ${JSON.stringify(text)}, edited: ${edited}, old name taken: ${replaced})`, { timeout: 60_000 }, async () => {
    const { w, a, b } = await shared({ "one.md": text, "two.md": "two\n" });
    b.offline(); await settle(300);
    await a.rename("one.md", "moved.md");
    await until(async () => "moved.md" in await w.relayTexts(), "A's rename");
    if (replaced) {
      await a.rename("two.md", "one.md");
      await until(async () => !("two.md" in await w.relayTexts()), "A's second rename");
    }
    if (edited) { b.writeNow("one.md", `${text}B offline\n`); await settle(600); }
    await b.rename("one.md", "dest.md"); await settle(600);
    b.online();
    const expected = { "moved.md": text, [replaced ? "one.md" : "two.md"]: "two\n", ...(edited ? { "dest.md": `${text}B offline\n` } : {}) };
    const everywhere = async () => [await w.relayTexts(), a.texts(), b.texts()];
    await until(async () => isDeepStrictEqual(await everywhere(), [expected, expected, expected]), "the same files everywhere").catch(() => undefined);
    await settle(1_500);
    expect(await everywhere()).toEqual([expected, expected, expected]);
    expect(b.room.pendingCrdtOperations ?? []).toEqual([]);
  });
}
