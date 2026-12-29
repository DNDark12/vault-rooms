// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { beforeSending, depsOf, edit, expectEverywhere, filesOf, goOffline, loseAnswerTo, renameOnline, withNotes, type Message } from "./crdtNotes.js";
import { BASE, MOUNT, settle, setupCrdtRoomWithTwoDevices, sharedNote, waitFor, type Device } from "./crdtTwoClientWorld.js";

/** Everything that is written anywhere, conflict copies included. */
async function allText(a: Device, b: Device): Promise<{ relay: Record<string, string>; a: Record<string, string>; b: Record<string, string> }> {
  const relay: Record<string, string> = {};
  for (const path of await a.serverPaths()) relay[path] = await a.serverTextAt(path);
  return { relay, a: filesOf(a), b: filesOf(b) };
}

/** Lets `during` happen after the relay let this device into the room, and before its file list arrives. */
async function connectSlowly(device: Device, during: () => Promise<unknown>): Promise<void> {
  const socket = device.socket as unknown as { handleMessage: (raw: string) => Promise<void> };
  const handleMessage = socket.handleMessage.bind(socket);
  let list: string | undefined;
  socket.handleMessage = async (raw) => {
    if (list !== undefined || (JSON.parse(raw) as Message).type !== "room_snapshot") return handleMessage(raw);
    list = raw;
  };
  device.connect();
  await waitFor(() => list !== undefined, "the file list");
  await during();
  await handleMessage(list!);
}

describe("CRDT two-client: text of both devices is kept", () => {
  it("keeps a line that is part of the one a teammate added at the same place", { timeout: 40_000 }, async () => {
    const { a, b: first } = await withNotes({ "list.md": "- one\n- two\n" });
    await goOffline(first);
    const b = await first.restart();
    b.vault.files.set(`${MOUNT}/list.md`, "- one\n- An\n- two\n");
    b.recordOfflineModify("list.md");
    await edit(a, "list.md", "- one\n- Anh\n- two\n");
    await settle(1_500);
    b.connect();
    await waitFor(async () => (await a.serverTextAt("list.md")).includes("- An\n"), "the relay to have B's line");
    await waitFor(() => filesOf(a)["list.md"]!.includes("- An\n") && filesOf(b)["list.md"]!.includes("- Anh\n"), "both devices to have both lines");
  });

  it.each([
    ["the relay", "without"], ["the relay", "with"], ["this device's document", "without"], ["this device's document", "with"]
  ])("keeps such a line when %s has other typing of this device as well, in a file %s that typing", { timeout: 40_000 }, async (where, inFile) => {
    const { a, b: first } = await sharedNote();
    const { docStore } = (first.crdt as unknown as { deps: { docStore: { save: (...args: unknown[]) => Promise<void> } } }).deps;
    const save = docStore.save;
    // Obsidian is stopped right after B's typing. The file and the document are saved in only some of the cases.
    if (where === "the relay") docStore.save = async () => undefined;
    const [path, file] = Object.entries(filesOf(first))[0]!;
    first.replace(0, 0, "B typed this\n");
    await waitFor(() => a.editorText().startsWith("B typed this\n"), "A to have B's typing");
    if (where === "the relay") await goOffline(first);
    a.replace(a.editorText().length, a.editorText().length, "\nAnh");
    await waitFor(async () => (await a.serverText()).endsWith("\nAnh"), "the relay to have A's line");
    await settle(600);
    const b = await first.restart();
    docStore.save = save;
    b.vault.files.set(`${MOUNT}/${path}`, `${inFile === "with" ? "B typed this\n" : ""}${file}\nAn`);
    b.recordOfflineModify(path);
    b.connect();
    await settle(4_000);
    const everywhere = await allText(a, b);
    const shared = everywhere.relay[path]!.split("\n");
    expect(shared).toEqual(expect.arrayContaining(["Anh", ...file.split("\n")]));
    expect(shared.filter((line) => line === "B typed this")).toHaveLength(1);
    expect([a.editorText(), everywhere.b[path]]).toEqual([everywhere.relay[path], everywhere.relay[path]]);
    expect(Object.values(everywhere.b).join("\n").split("\n")).toContain("An");
  });

  it("keeps what a teammate has just typed when the note was renamed here before it arrived in the file", { timeout: 40_000 }, async () => {
    const { a: first, b } = await withNotes({ "one.md": "one\n" });
    await edit(b, "one.md", "one\nB typed this\n");
    await settle(200);
    first.socket.disconnect();
    await first.recordOfflineRename("one.md", "two.md");
    const a = await first.restart();
    a.vault.files.set(`${MOUNT}/two.md`, "one\nA edits\n");
    a.recordOfflineModify("two.md");
    a.connect();
    await waitFor(async () => (await a.serverPaths()).join() === "two.md", "the rename to arrive");
    await settle(2_500);
    const { relay } = await allText(a, b);
    expect(relay["two.md"]).toContain("B typed this");
    expect(JSON.stringify(await allText(a, b))).toContain("A edits");
  });

  it.each(["after", "before"])("keeps what a teammate typed in a note whose new name another note got first (restarted %s the refusal)", { timeout: 40_000 }, async (when) => {
    const { a: first, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
    await edit(b, "one.md", "one\nB typed this\n");
    await settle(100);
    await b.recordOfflineRename("two.md", "same.md");
    await first.recordOfflineRename("one.md", "same.md");
    await settle(when === "after" ? 200 : 5);
    const a = await first.restart();
    const name = Object.keys(filesOf(a)).find((path) => filesOf(a)[path]!.startsWith("one"))!;
    a.vault.files.set(`${MOUNT}/${name}`, "one\nA edits\n");
    a.recordOfflineModify(name);
    await a.scanLocalEdits();
    a.connect();
    await settle(1_500);
    await b.recordOfflineRename("same.md", "elsewhere.md");
    await settle(3_000);
    const everywhere = await allText(a, b);
    expect(everywhere.relay["elsewhere.md"]).toBe("two\n");
    expect(Object.values(everywhere.relay).join()).toContain("B typed this");
    expect(JSON.stringify(everywhere)).toContain("A edits");
  });

  it("does not repeat part of a line that was being typed when Obsidian was killed", { timeout: 40_000 }, async () => {
    const { a, b: first } = await sharedNote();
    const { docStore } = (first.crdt as unknown as { deps: { docStore: { save: (...args: unknown[]) => Promise<void> } } }).deps;
    const save = docStore.save;
    // The file has the start of the line and the relay has all of it. The saved document has neither.
    docStore.save = async () => undefined;
    first.replace(7, 7, "X ");
    first.saveEditor();
    await settle(200);
    first.replace(8, 8, "Y");
    const text = `${BASE.slice(0, 7)}XY ${BASE.slice(7)}`;
    await waitFor(() => a.editorText() === text, "A to have the line");
    const b = await first.restart();
    docStore.save = save;
    b.connect();
    await waitFor(() => Object.values(filesOf(b)).includes(text), "B to have the line again");
    await settle(1_500);
    expect(a.editorText()).toBe(text);
    expect(await a.serverText()).toBe(text);
  });
});

describe("CRDT two-client: an old note's text stays out of a new note of the same name", () => {
  it("does not fill a new, empty note from a file saved before the file list came", { timeout: 40_000 }, async () => {
    const { a, b: first } = await withNotes({ "x.md": "old text\n" });
    await renameOnline(first, "x.md", "y.md");
    await settle(1_500);
    const b = await first.restart();
    await renameOnline(a, "y.md", "w.md");
    await a.createNote("y.md", "");
    await settle(300);
    await connectSlowly(b, async () => {
      void edit(b, "y.md", "old text\nmore\n").catch(() => undefined);
      await settle(800);
    });
    await waitFor(() => "w.md" in filesOf(b), "B to follow the rename");
    await settle(2_500);
    const everywhere = await allText(a, b);
    expect(everywhere.relay["y.md"]).toBe("");
    expect(JSON.stringify(everywhere)).toContain("more");
  });

  it("does not fill a new, empty note that has the name this device just gave to an older one", { timeout: 40_000 }, async () => {
    const { a, b } = await withNotes({ "x.md": "old text\n" });
    const lost = loseAnswerTo(a, (message) => message.type === "crdt_rename");
    await a.recordOfflineRename("x.md", "z.md");
    await waitFor(lost, "the answer to be lost");
    await waitFor(() => "z.md" in filesOf(b), "B to follow the rename");
    await renameOnline(b, "z.md", "x.md");
    // The new note reaches the relay while the older file list is on its way.
    await connectSlowly(a, async () => {
      await b.createNote("z.md", "");
      await settle(300);
    });
    await expectEverywhere(a, b, { "x.md": "old text\n", "z.md": "" });
  });
});

describe("CRDT two-client: a new note gets a name that this device's queue needs as well", () => {
  it.each([
    ["two notes", "", "live"], ["two notes", "one\nedited\n", "live"], ["two notes", "one\nedited\n", "lost"],
    ["three notes", "", "live"], ["three notes", "one\nedited\n", "lost"]
  ])("lets %s take each other's names (edit %j, answer %s)", { timeout: 40_000 }, async (count, edited, answer) => {
    const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
    const rename = async () => {
      await b.recordOfflineRename("one.md", "new (B).md");
      if (count === "three notes") await b.recordOfflineRename("two.md", "one.md");
      await b.recordOfflineRename("new.md", count === "three notes" ? "two.md" : "one.md");
      if (edited) {
        b.vault.files.set(`${MOUNT}/new (B).md`, edited);
        b.recordOfflineModify("new (B).md");
      }
    };
    if (answer === "live") {
      beforeSending(b, (message) => message.type === "crdt_create", async () => {
        await a.createNote("new.md", "theirs\n");
        await rename();
      });
      await b.recordOfflineCreate("new.md", "mine\n");
    } else {
      await goOffline(b);
      await b.recordOfflineCreate("new.md", "mine\n");
      await a.createNote("new.md", "theirs\n");
      const lost = loseAnswerTo(b, (message) => message.type === "crdt_create");
      b.connect();
      await waitFor(lost, "the answer to be lost");
      await settle(300);
      await rename();
      b.connect();
    }
    const one = edited || "one\n";
    await expectEverywhere(a, b, count === "three notes"
      ? { "new (B).md": one, "one.md": "two\n", "two.md": "mine\n", "new.md": "theirs\n" }
      : { "new (B).md": one, "one.md": "mine\n", "two.md": "two\n", "new.md": "theirs\n" });
    expect(b.refusedNames).toEqual([]);
  });
});

describe("CRDT two-client: one operation that cannot go on", () => {
  it.each(["refused by the relay", "without its file"])("does not hold up the notes behind it (%s)", { timeout: 40_000 }, async (kind) => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    await goOffline(b);
    const errors = b.expectReplayErrors();
    await b.recordOfflineCreate("Locked/first.md", "first\n");
    await b.recordOfflineCreate("second.md", "second\n");
    await b.recordOfflineRename("one.md", "uno.md");
    const deps = depsOf(b);
    const send = deps.send;
    if (kind === "without its file") b.vault.files.delete(`${MOUNT}/Locked/first.md`);
    else deps.send = (message) => {
      if (message.type !== "crdt_create" || message.relativePath !== "Locked/first.md") return send(message);
      const { requestId } = message as Message & { requestId: string };
      queueMicrotask(() => void b.crdt.handleServerMessage({ type: "crdt_rejected", requestId, roomId: b.room.roomId, relativePath: "Locked/first.md", code: "PERMISSION_DENIED", message: "no" } as never));
      return true;
    };
    b.connect();
    await waitFor(async () => (await a.serverPaths()).sort().join() === "second.md,uno.md", "the other notes to arrive");
    await waitFor(() => filesOf(a)["second.md"] === "second\n", "A to have the new note");
    // Nothing is left to share of a new note whose file is gone, so it does not keep its name either.
    const waits = kind === "without its file" ? 0 : 1;
    expect(b.pendingOperationIds()).toHaveLength(waits);
    expect(errors).toHaveLength(waits);
    // The permission is given, or the file is back.
    deps.send = send;
    b.socket.disconnect();
    if (waits === 0) await b.recordOfflineCreate("Locked/first.md", "first\n");
    b.connect();
    await expectEverywhere(a, b, { "uno.md": "one\n", "second.md": "second\n", "Locked/first.md": "first\n" });
  });
});

describe("CRDT two-client: a file where the owner's version always wins", () => {
  /** A owns the room, and both have the file. */
  async function roomWhereOwnerWins(): Promise<{ a: Device; b: Device }> {
    const { app, room, a, b } = await setupCrdtRoomWithTwoDevices();
    await app.inject({
      method: "PATCH", url: `/api/rooms/${room.id}`, headers: { authorization: `Bearer ${a.token}` },
      payload: { name: "Room", type: "folder", sourcePath: "Room", mountName: MOUNT, crdtEnabled: true, conflictPolicy: "owner_wins" }
    });
    a.winConflicts();
    a.saveFile("data.json", "{}");
    await waitFor(() => filesOf(b)["data.json"] === "{}", "B to have the file");
    return { a, b };
  }

  it("gets the member's version when the owner undoes the edit before it is sent", { timeout: 40_000 }, async () => {
    const { a, b } = await roomWhereOwnerWins();
    // The owner goes on editing, so nothing is sent yet.
    const edits = setInterval(() => a.saveFile("data.json", '{"by":"owner"}'), 50);
    b.saveFile("data.json", '{"by":"member"}');
    await waitFor(async () => (await b.serverTextAt("data.json")).includes("member"), "the relay to have the member's version");
    await settle(200);
    clearInterval(edits);
    expect(a.room.files["data.json"]).toMatchObject({ serverVersion: 1, dirty: true });
    a.saveFile("data.json", "{}");
    a.socket.requestSnapshot(a.room.roomId);
    await waitFor(() => filesOf(a)["data.json"] === '{"by":"member"}', "the owner to have the member's version");
    await settle(1_000);
    const everywhere = await allText(a, b);
    const member = { "data.json": '{"by":"member"}' };
    expect(everywhere).toEqual({ relay: member, a: member, b: member });
  });

  // The member's version arrives before the owner's edit is sent, while it is, or after.
  it.each([0, 100, 160, 190, 210, 240, 300])("has the owner's edit made %i ms after the member's", { timeout: 40_000 }, async (delay) => {
    const { a, b } = await roomWhereOwnerWins();
    b.saveFile("data.json", '{"by":"member"}');
    await settle(delay);
    a.saveFile("data.json", '{"by":"owner"}');
    await waitFor(async () => (await a.serverTextAt("data.json")).includes("owner"), "the relay to have the owner's edit");
    await waitFor(() => filesOf(b)["data.json"] === '{"by":"owner"}', "B to have the owner's edit");
    await settle(1_500);
    expect(filesOf(a)["data.json"]).toBe('{"by":"owner"}');
    expect(await a.serverTextAt("data.json")).toBe('{"by":"owner"}');
    expect(a.pushErrors).toEqual([]);
  });
});

describe("CRDT two-client: a file that both created while one was offline", () => {
  it.each([["two texts", '{"by":"b"}', 1], ["the same text", '{"by":"a"}', 0]])("keeps both, and sends later edits (%s)", { timeout: 40_000 }, async (_case, text, copies) => {
    const { a, b } = await setupCrdtRoomWithTwoDevices();
    b.socket.disconnect();
    a.saveFile("data.json", '{"by":"a"}');
    await waitFor(async () => (await a.serverPaths()).includes("data.json"), "the relay to have A's file");
    // B does not know of it. Only the WebSocket is gone here, so the upload meets A's file at once.
    b.saveFile("data.json", text);
    await settle(400);
    b.connect();
    await waitFor(() => Object.keys(filesOf(b)).length === 1 + copies && filesOf(b)["data.json"] === '{"by":"a"}', "B to have A's file");
    await settle(800);
    expect(Object.values(filesOf(b)).filter((content) => content === '{"by":"b"}')).toHaveLength(copies);
    b.saveFile("data.json", '{"by":"both"}');
    await waitFor(() => filesOf(a)["data.json"] === '{"by":"both"}', "A to have B's later edit");
  });
});
