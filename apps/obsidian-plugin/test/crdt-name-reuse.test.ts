// @vitest-environment jsdom
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { keepRecreatedNote } from "../src/syncClient.js";
import { MOUNT, NOTE, settle, setupCrdtRoomWithTwoDevices, waitFor, withoutFileIdentities, withoutRenameChecks, type Device } from "./crdtTwoClientWorld.js";

type Message = { type: string; relativePath?: string; oldRelativePath?: string };
const depsOf = (device: Device) => (device.crdt as unknown as { deps: { send: (message: Message) => boolean | void } }).deps;

/** Calls `before` ahead of the first message that matches, and sends the message when it is done. Later messages wait
 *  too, so the order stays. */
function beforeSending(device: Device, matches: (message: Message) => boolean, before: () => Promise<unknown>): () => boolean {
  const deps = depsOf(device);
  const send = deps.send;
  let waiting: Promise<unknown> | undefined;
  deps.send = (message) => {
    if (!waiting && matches(message)) waiting = before();
    if (!waiting) return send(message);
    waiting = waiting.then(() => { send(message); });
    return true;
  };
  return () => waiting !== undefined;
}

/** Loses the connection right after the first message that matches, so the relay's answer never arrives. */
function loseAnswerTo(device: Device, matches: (message: Message) => boolean): () => boolean {
  const deps = depsOf(device);
  const send = deps.send;
  let lost = false;
  deps.send = (message) => {
    const sent = send(message);
    if (!lost && matches(message)) {
      lost = true;
      device.socket.disconnect();
    }
    return sent;
  };
  return () => lost;
}

const filesOf = (device: Device) =>
  Object.fromEntries([...device.vault.files].map(([path, text]) => [path.slice(MOUNT.length + 1), text]));

/** Both devices hold these notes, all closed, and nothing waits to be saved. */
async function withNotes(notes: Record<string, string>): Promise<{ a: Device; b: Device }> {
  const { a, b } = await setupCrdtRoomWithTwoDevices();
  for (const [path, text] of Object.entries(notes)) await a.createNote(path, text);
  await waitFor(() => JSON.stringify(filesOf(b)) === JSON.stringify(notes), "B to have every note");
  await settle(2_500);
  return { a, b };
}

/** A rename that has reached the relay by the time this resolves. */
async function renameOnline(device: Device, oldPath: string, path: string): Promise<void> {
  await device.recordOfflineRename(oldPath, path);
  await waitFor(() => device.pendingOperationIds().length === 0, `the rename to ${path}`);
}

async function edit(device: Device, path: string, text: string): Promise<void> {
  device.vault.files.set(`${MOUNT}/${path}`, text);
  await device.crdt.ensureSession(device.room.roomId, path);
}

/** Keeps the first text of a new note on its way until it is released. */
function holdText(device: Device, path: string): { isHeld: () => boolean; release: () => void } {
  const deps = (device.crdt as unknown as { deps: { send: (message: { type: string; relativePath?: string }) => boolean | void } }).deps;
  const send = deps.send;
  const underWay: (() => void)[] = [];
  deps.send = (message) => {
    if (message.type !== "crdt_sync_step2" || message.relativePath !== path) return send(message);
    underWay.push(() => send(message));
    return true;
  };
  return { isHeld: () => underWay.length > 0, release: () => { deps.send = send; for (const arrive of underWay) arrive(); } };
}

async function goOffline(device: Device): Promise<void> {
  device.socket.disconnect();
  await settle(100);
}

/** The relay and both devices hold exactly these notes, and nothing is left to send. */
async function expectEverywhere(a: Device, b: Device, notes: Record<string, string>): Promise<void> {
  await waitFor(() => [a, b].every((device) => device.pendingOperationIds().length === 0), "the queues to empty");
  const everything = async () => {
    const relay: Record<string, string> = {};
    // A note can leave its name between the two requests.
    for (const path of await a.serverPaths()) relay[path] = await a.serverTextAt(path).catch(() => "gone");
    return { relay, a: filesOf(a), b: filesOf(b) };
  };
  const expected = { relay: notes, a: notes, b: notes };
  await waitFor(async () => isDeepStrictEqual(await everything(), expected), "every place to hold the notes").catch(() => undefined);
  await settle(1_000);
  expect(await everything()).toEqual(expected);
  expect([a.room.pendingCrdtTextPaths ?? [], b.room.pendingCrdtTextPaths ?? []]).toEqual([[], []]);
}

describe("CRDT two-client: a name that goes from one note to another", () => {
  it("goes on with the queue when the connection is lost right after a rename was accepted", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    await goOffline(b);
    await b.recordOfflineRename("one.md", "moved.md");
    await b.recordOfflineCreate("new.md", "new\n");
    const deps = depsOf(b);
    const send = deps.send;
    let dropped = false;
    deps.send = (message) => {
      if (dropped || message.type !== "crdt_sync_step1" || message.relativePath !== "moved.md") return send(message);
      dropped = true;
      b.socket.disconnect();
      setTimeout(() => b.connect(), 200);
      return false;
    };
    b.connect();
    await waitFor(() => dropped, "the connection to be lost");
    await expectEverywhere(a, b, { "moved.md": "one\n", "new.md": "new\n" });
  });

  it("follows a teammate's rename to a name that a queued rename still asks for", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n", "three.md": "three\n", "two.md": "two\n" });
    await goOffline(b);
    await b.recordOfflineRename("one.md", "tmp.md");
    await b.recordOfflineRename("three.md", "one.md");
    const taken = beforeSending(b, (message) => message.type === "crdt_rename" && message.relativePath === "one.md", async () => {
      await waitFor(() => "tmp.md" in filesOf(a), "A to see that the name is free");
      await renameOnline(a, "two.md", "one.md");
    });
    b.connect();
    await waitFor(() => taken() && b.refusedNames.length > 0, "B to learn that the name is taken");
    await settle(1_000);
    await edit(a, "one.md", "two\nmore\n");
    await waitFor(async () => (await a.serverTextAt("one.md")) === "two\nmore\n", "relay to receive the edit");
    await settle(1_500);
    expect(filesOf(b)["one.md"]).toBe("three\n");
    await renameOnline(a, "one.md", "else.md");
    await expectEverywhere(a, b, { "else.md": "two\nmore\n", "one.md": "three\n", "tmp.md": "one\n" });
  });

  it("keeps a teammate's new note out of a renamed one that a queued rename has yet to move away", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    await goOffline(b);
    await b.recordOfflineRename("one.md", "mine.md");
    await renameOnline(a, "one.md", "theirs.md");
    const text = () => b.receivedCrdtTypes().filter((type) => type === "remote_crdt_update").length;
    const delayed = beforeSending(b, (message) => message.type === "crdt_rename", async () => {
      const before = text();
      await a.createNote("one.md", "new\n");
      await waitFor(() => text() > before, "B to receive the text of the new note");
    });
    b.connect();
    await waitFor(delayed, "B to send the rename");
    await expectEverywhere(a, b, { "mine.md": "one\n", "one.md": "new\n", "theirs.md": "one\n" });
  });

  it("leaves one file when two devices rename the same note in opposite directions", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    await goOffline(b);
    await renameOnline(a, "one.md", "two.md");
    await b.recordOfflineRename("one.md", "two.md");
    await goOffline(a);
    await a.recordOfflineRename("two.md", "one.md");
    // The relay has carried out A's rename, and B undoes it before A is done with its own.
    const delayed = beforeSending(a, (message) => message.type === "crdt_sync_step1" && message.relativePath === "one.md", async () => {
      b.connect();
      await waitFor(() => b.pendingOperationIds().length === 0, "B's rename");
    });
    a.connect();
    await waitFor(delayed, "A's rename to be accepted");
    await expectEverywhere(a, b, { "two.md": "one\n" });
  });

  it.each(["create", "rename"].flatMap((operation) => [`crdt_${operation}`, "crdt_sync_step1"].flatMap((request) =>
    [true, false].map((taken) => ({ operation, request, taken })))))(
    "follows a note that a teammate renamed while its $operation was not finished (no answer to: $request, its name taken: $taken)", { timeout: 30_000 }, async ({ operation, request, taken }) => {
    const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
    const lost = loseAnswerTo(b, (message) => message.type === request && (request !== "crdt_sync_step1" || message.relativePath === "new.md"));
    if (operation === "create") await b.recordOfflineCreate("new.md", "new\n");
    else await b.recordOfflineRename("one.md", "new.md");
    await waitFor(() => lost() && "new.md" in filesOf(a), "the relay to accept it");
    await settle(300);
    await renameOnline(a, "new.md", "moved.md");
    if (taken) await renameOnline(a, "two.md", "new.md");
    b.connect();
    // The text of the created note had not arrived, so it goes into a note of its own.
    await expectEverywhere(a, b, operation === "create"
      ? { "one.md": "one\n", "moved.md": "", ...(taken ? { "new.md": "two\n", "new (B).md": "new\n" } : { "two.md": "two\n", "new.md": "new\n" }) }
      : { "moved.md": "one\n", [taken ? "new.md" : "two.md"]: "two\n" });
  });

  it.each(["create", "rename"].flatMap((operation) => [`crdt_${operation}`, "crdt_sync_step1"].map((request) => ({ operation, request }))))(
    "does not mix two notes on a relay without identities when its answer to a $operation is lost (no answer to: $request)", { timeout: 30_000 }, async ({ operation, request }) => {
    const restore = withoutFileIdentities();
    try {
      const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
      const lost = loseAnswerTo(b, (message) => message.type === request && (request !== "crdt_sync_step1" || message.relativePath === "new.md"));
      if (operation === "create") await b.recordOfflineCreate("new.md", "new\n");
      else await b.recordOfflineRename("one.md", "new.md");
      await waitFor(() => lost() && "new.md" in filesOf(a), "the relay to accept it");
      await settle(300);
      await renameOnline(a, "new.md", "moved.md");
      await renameOnline(a, "two.md", "new.md");
      b.connect();
      await waitFor(() => b.pendingOperationIds().length === 0, "B's queue to empty");
      await settle(3_000);
      const everywhere = [...Object.values(filesOf(a)), ...Object.values(filesOf(b)), ...await Promise.all((await a.serverPaths()).map((path) => a.serverTextAt(path)))];
      expect(new Set(everywhere.filter((text) => text !== ""))).toEqual(new Set(["one\n", "two\n", ...(operation === "create" ? ["new\n"] : [])]));
      expect(filesOf(b)["new.md"]).toBe("two\n");
    } finally {
      restore();
    }
  });

  it.each([
    { mine: "two.md", open: true }, { mine: "two.md", open: false }, { mine: "three.md", open: true }, { mine: "three.md", open: false }
  ])("keeps the teammate's name when the user renames the file while that name is being applied (user: $mine, open: $open)", { timeout: 30_000 }, async ({ mine, open }) => {
    let { a, b } = await withNotes({ "one.md": "one\n" });
    if (!open) {
      a = await a.restart();
      a.connect();
      await settle(300);
    }
    const deps = (a.crdt as unknown as { deps: { renameDiskFile: (roomId: string, from: string, to: string) => Promise<void> } }).deps;
    const renameDiskFile = deps.renameDiskFile;
    deps.renameDiskFile = async (...args) => {
      deps.renameDiskFile = renameDiskFile;
      await a.recordOfflineRename("one.md", mine);
      return renameDiskFile(...args);
    };
    await renameOnline(b, "one.md", "two.md");
    await expectEverywhere(a, b, { "two.md": "one\n", ...(mine === "three.md" && { "three.md": "one\n" }) });
  });

  it.each([{ when: "before", open: true }, { when: "before", open: false }, { when: "after", open: true }, { when: "after", open: false }])(
    "keeps no file behind of a note deleted right $when its new name was applied (open: $open)", { timeout: 30_000 }, async ({ when, open }) => {
    let { a, b } = await withNotes({ "one.md": "one\n" });
    if (!open) {
      a = await a.restart();
      a.connect();
      await settle(300);
    }
    const deps = (a.crdt as unknown as { deps: { renameDiskFile: (roomId: string, from: string, to: string) => Promise<void> } }).deps;
    const renameDiskFile = deps.renameDiskFile;
    deps.renameDiskFile = async (...args) => {
      deps.renameDiskFile = renameDiskFile;
      if (when === "before") await a.recordOfflineDelete("one.md");
      await renameDiskFile(...args);
      if (when === "after") void a.recordOfflineDelete("two.md");
    };
    await renameOnline(b, "one.md", "two.md");
    await settle(1_000);
    // The relay may have kept the note, as its name changed before the delete arrived. The file is back then.
    expect(Object.keys(filesOf(a))).toEqual(await b.serverPaths());
    await goOffline(a);
    if ((await b.serverPaths()).length > 0) await b.recordOfflineDelete("two.md");
    await waitFor(async () => (await b.serverPaths()).length === 0, "the delete");
    a.connect();
    await expectEverywhere(a, b, {});
  });

  it.each([true, false])("keeps a new file apart from the note that is getting its name from a teammate (open: %s)", { timeout: 30_000 }, async (open) => {
    let { a, b } = await withNotes({ "one.md": "one\n" });
    if (!open) {
      a = await a.restart();
      a.connect();
      await settle(300);
    }
    const deps = (a.crdt as unknown as { deps: { renameDiskFile: (...args: unknown[]) => Promise<void> } }).deps;
    const renameDiskFile = deps.renameDiskFile;
    let created: Promise<unknown> | undefined;
    deps.renameDiskFile = async (...args) => {
      deps.renameDiskFile = renameDiskFile;
      a.vault.files.set(`${MOUNT}/two.md`, "mine\n");
      await renameDiskFile(...args);
      // The plugin hears of the new file, and takes it for a change of the note that has the name.
      created = a.crdt.ensureSession(a.room.roomId, "two.md");
    };
    await renameOnline(b, "one.md", "two.md");
    await waitFor(() => created !== undefined, "the rename to reach A");
    await created;
    await settle(1_000);
    const { "two.md": shared, ...copies } = filesOf(a);
    expect(shared).toBe("one\n");
    expect(Object.keys(copies)).toEqual([expect.stringContaining("conflict")]);
    expect(Object.values(copies)).toEqual(["mine\n"]);
    expect(filesOf(b)).toEqual({ "two.md": "one\n" });
    expect(await b.serverTextAt("two.md")).toBe("one\n");
  });

  it("asks an older relay only a few times about a rename that waits for another name", { timeout: 30_000 }, async () => {
    const restore = withoutRenameChecks();
    try {
      const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
      let requests = 0;
      const refreshRoom = a.socket.refreshRoom.bind(a.socket);
      a.socket.refreshRoom = (roomId) => { requests += 1; refreshRoom(roomId); };
      const renamed = beforeSending(a, (message) => message.type === "crdt_rename", () => renameOnline(b, "one.md", "three.md"));
      await a.recordOfflineRename("two.md", "three.md");
      await a.recordOfflineRename("one.md", "two.md");
      await waitFor(renamed, "B to take the name first");
      await settle(1_500);
      expect(a.pendingOperationIds()).toHaveLength(2);
      expect(requests).toBeLessThan(10);

      await a.recordOfflineRename("three.md", "four.md");
      await waitFor(() => a.pendingOperationIds().length === 0, "A to finish");
      await settle(1_500);
      // The two devices gave the first note different names, so it is there twice.
      await expectEverywhere(a, b, { "two.md": "one\n", "three.md": "one\n", "four.md": "two\n" });
    } finally {
      restore();
    }
  });

  it("sends an edit of a note that a teammate gave the name of one deleted on this device", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
    await b.crdt.ensureSession(b.room.roomId, "one.md");
    await goOffline(b);
    await edit(b, "one.md", "one\nB\n");
    await b.recordOfflineDelete("two.md");
    await a.recordOfflineDelete("two.md");
    await waitFor(async () => (await a.serverPaths()).length === 1, "the delete");
    await renameOnline(a, "one.md", "two.md");
    b.connect();
    await expectEverywhere(a, b, { "two.md": "one\nB\n" });
    await edit(a, "two.md", "one\nB\nA\n");
    await expectEverywhere(a, b, { "two.md": "one\nB\nA\n" });
  });

  it("deletes a note that came back under the new name a teammate gave it", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    await b.crdt.ensureSession(b.room.roomId, "one.md");
    // Both at once: the relay renames the note, and refuses the delete under its old name.
    await Promise.all([a.recordOfflineDelete("one.md"), renameOnline(b, "one.md", "two.md")]);
    await edit(b, "two.md", "one\nmore\n");
    await waitFor(() => filesOf(a)["two.md"] === "one\nmore\n", "the note to come back to A");
    await a.recordOfflineDelete("two.md");
    await expectEverywhere(a, b, {});
  });

  it.each(["leaves it alone", "deletes the other note", "edits it", "renames it", "deletes it"])(
    "shares a new note whose name was taken when the relay's answer is lost (then somebody %s)", { timeout: 30_000 }, async (then) => {
    const { a, b } = await withNotes({ "z.md": "z\n" });
    await goOffline(b);
    await b.recordOfflineCreate("d.md", "B's\n");
    await a.createNote("d.md", "A's\n");
    const lost = loseAnswerTo(b, (message) => message.type === "crdt_create" && message.relativePath === "d.md");
    b.connect();
    await waitFor(lost, "the create to be sent");
    await waitFor(() => "d (B).md" in filesOf(a), "the relay to accept it");
    if (then === "deletes the other note") {
      await a.recordOfflineDelete("d.md");
      await waitFor(async () => !(await a.serverPaths()).includes("d.md"), "the delete");
    }
    if (then === "edits it") b.vault.files.set(`${MOUNT}/d.md`, "B's, longer\n");
    if (then === "renames it") await b.recordOfflineRename("d.md", "e.md");
    if (then === "deletes it") await b.recordOfflineDelete("d.md");
    b.connect();
    await expectEverywhere(a, b, {
      "z.md": "z\n",
      ...(then !== "deletes the other note" && { "d.md": "A's\n" }),
      ...(then === "renames it" ? { "e.md": "B's\n" } : then !== "deletes it" && { "d (B).md": then === "edits it" ? "B's, longer\n" : "B's\n" })
    });
  });

  it.each([true, false])("leaves the file alone that took the name of a deleted note whose create was not answered (name taken: %s)", { timeout: 30_000 }, async (taken) => {
    const { a, b } = await withNotes({ "z.md": "z\n" });
    await goOffline(b);
    await b.recordOfflineCreate("d.md", "B's\n");
    if (taken) await a.createNote("d.md", "A's\n");
    const lost = loseAnswerTo(b, (message) => message.type === "crdt_create" && message.relativePath === "d.md");
    b.connect();
    await waitFor(lost, "the create to be sent");
    await waitFor(() => Object.keys(filesOf(a)).length === (taken ? 3 : 2), "the relay to accept it");
    if (taken) {
      await a.recordOfflineDelete("d.md");
      await waitFor(async () => !(await a.serverPaths()).includes("d.md"), "the delete");
    }
    await b.recordOfflineDelete("d.md");
    await b.recordOfflineRename("z.md", "d.md");
    b.connect();
    await expectEverywhere(a, b, { "d.md": "z\n" });
  });

  it.each([{ taken: true, open: true }, { taken: false, open: true }, { taken: false, open: false }])(
    "shares the text of a new note renamed before the relay's answer (name taken: $taken, open: $open)", { timeout: 30_000 }, async ({ taken, open }) => {
    const { a, b } = await withNotes({ "z.md": "z\n" });
    await goOffline(b);
    await b.recordOfflineCreate("Untitled.md", "B's\n");
    if (taken) await a.createNote("Untitled.md", "A's\n");
    const lost = loseAnswerTo(b, (message) => message.type === "crdt_create");
    b.connect();
    await waitFor(lost, "the create to be sent");
    await waitFor(() => Object.keys(filesOf(a)).length === (taken ? 3 : 2), "the relay to accept it");
    await b.recordOfflineRename("Untitled.md", NOTE);
    if (open) await b.openEditor();
    b.connect();
    await expectEverywhere(a, b, { "z.md": "z\n", [NOTE]: "B's\n", ...(taken && { "Untitled.md": "A's\n" }) });
    if (!open) return;
    await b.openEditor();
    b.type("typed\n");
    await waitFor(async () => await a.serverTextAt(NOTE) === "B's\ntyped\n", "the relay to have the typed text");
    expect(b.editorText()).toBe("B's\ntyped\n");
  });

  it.each([
    ["", "typed\n"], ["", "typed"], ["B's\n", "typed\n"]
  ])("keeps what is typed in a new note before its editor is attached (saved text: %j, typed: %j)", { timeout: 30_000 }, async (saved, typed) => {
    const { a, b } = await withNotes({ "z.md": "z\n" });
    await goOffline(b);
    await b.recordOfflineCreate(NOTE, saved);
    await b.openEditor();
    // Obsidian saves it two seconds later.
    b.type(typed);
    b.connect();
    await waitFor(async () => (await a.serverPaths()).includes(NOTE) && b.pendingOperationIds().length === 0, "the note to be shared");
    b.socket.refreshRoom(b.room.roomId);
    await settle(1_000);
    expect(b.editorText()).toBe(`${saved}${typed}`);
    b.type("more\n");
    b.saveEditor();
    await waitFor(async () => await a.serverTextAt(NOTE) === `${saved}${typed}more\n`, "the relay to have the typed text");
  });

  it.each([
    ["at the start", 0], ["inside a line", 3], ["at the end", 5]
  ])("keeps what is typed %s of a new note before its editor is attached", { timeout: 30_000 }, async (_where, at) => {
    const { a, b } = await withNotes({ "z.md": "z\n" });
    await goOffline(b);
    await b.recordOfflineCreate(NOTE, "hello");
    await b.openEditor();
    b.replace(at, at, "EXTRA");
    const typed = b.editorText();
    b.connect();
    await waitFor(() => b.pendingOperationIds().length === 0, "the note to be shared");
    b.socket.refreshRoom(b.room.roomId);
    await waitFor(async () => await a.serverTextAt(NOTE) === typed, "the relay to have the typed text");
    expect([b.editorBound(), b.editorText(), b.conflictCopies()]).toEqual([true, typed, []]);
  });

  it.each(["new", "nocheck", "noident"])("does not fill a teammate's new note with the text of a note that was made again under its name (%s)", { timeout: 30_000 }, async (relay) => {
    const restore = relay === "noident" ? withoutFileIdentities() : relay === "nocheck" ? withoutRenameChecks() : () => undefined;
    try {
      const { a, b } = await withNotes({ [NOTE]: "one\n" });
      await goOffline(b);
      await b.recordOfflineDelete(NOTE);
      // Made again in the same place, as main.ts records it.
      b.vault.files.set(`${MOUNT}/${NOTE}`, "B's\n");
      keepRecreatedNote(b.room, NOTE);
      b.recordOfflineModify(NOTE);
      await a.recordOfflineRename(NOTE, "moved.md");
      await waitFor(async () => (await a.serverPaths()).includes("moved.md"), "A's rename");
      // A's new note is on the relay, and its text is still on the way when B connects.
      const text = holdText(a, NOTE);
      void a.recordOfflineCreate(NOTE, "A's\n");
      await waitFor(text.isHeld, "A's text to be sent");
      b.connect();
      await settle(400);
      text.release();
      await waitFor(() => b.vault.files.get(`${MOUNT}/${NOTE}`) === "A's\n", "B to receive A's note");
      await waitFor(async () => await a.serverTextAt(NOTE) === "A's\n" && await a.serverTextAt("moved.md") === "one\n", "the relay to have both notes");
      expect([...b.vault.files.values()].sort()).toEqual(["A's\n", "B's\n", "one\n"]);
    } finally {
      restore();
    }
  });

  it("merges what is typed in a shared note before its editor is attached with a teammate's text", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ [NOTE]: "one\ntwo\n" });
    await b.openEditor();
    await waitFor(() => b.editorBound(), "the editor to be attached");
    b.controller.unbindAll();
    // Typed in the middle, partly over old text, and not saved yet.
    b.replace(1, 3, "NE");
    await edit(a, NOTE, "one\ntwo\nA's\n");
    await waitFor(() => b.sessionState()?.text === "one\ntwo\nA's\n", "B to receive A's text");
    await b.controller.syncOpenViews([{ vaultPath: `${MOUNT}/${NOTE}`, view: b.view }]);
    expect(b.editorText()).toBe("oNE\ntwo\nA's\n");
    await waitFor(async () => await a.serverTextAt(NOTE) === "oNE\ntwo\nA's\n", "the relay to have both");
    expect(b.conflictCopies()).toEqual([]);
  });

  it("merges what is typed in a shared note whose file is replaced before its editor is attached", { timeout: 30_000 }, async () => {
    const { a, b: first } = await withNotes({ [NOTE]: "one\ntwo\n" });
    const b = await first.restart();
    await b.openEditor();
    b.replace(1, 3, "NE");
    await edit(a, NOTE, "one\ntwo\nA's\n");
    await waitFor(async () => await a.serverTextAt(NOTE) === "one\ntwo\nA's\n", "the relay to have A's text");
    b.connect();
    await waitFor(() => b.editorBound(), "the editor to be attached");
    expect([b.editorText(), b.conflictCopies()]).toEqual(["oNE\ntwo\nA's\n", []]);
    await waitFor(async () => await a.serverTextAt(NOTE) === "oNE\ntwo\nA's\n", "the relay to have both");
  });

  it("shares a new note again when the one it became was downloaded beside it", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "z.md": "z\n" });
    await goOffline(b);
    await b.recordOfflineCreate("d.md", "B's\n");
    await a.createNote("d.md", "A's\n");
    const lost = loseAnswerTo(b, (message) => message.type === "crdt_create" && message.relativePath === "d.md");
    b.connect();
    await waitFor(lost, "the create to be sent");
    // Queued operations wait while the room is read-only, and downloads go on.
    b.room.canPushLocalEdits = false;
    b.connect();
    await waitFor(() => "d (B).md" in filesOf(b), "B to download the note");
    b.room.canPushLocalEdits = true;
    b.socket.disconnect();
    b.connect();
    await expectEverywhere(a, b, { "d.md": "A's\n", "d (B).md": "", "d (B) 2.md": "B's\n", "z.md": "z\n" });
  });

  it("downloads the note that took a deleted one's name on a relay without identities", { timeout: 30_000 }, async () => {
    const restoreParse = withoutFileIdentities();
    try {
      const { a, b } = await withNotes({ "one.md": "one\n" });
      await b.crdt.ensureSession(b.room.roomId, "one.md");
      await goOffline(b);
      await edit(b, "one.md", "one\nB offline\n");
      await a.recordOfflineDelete("one.md");
      await waitFor(async () => (await a.serverPaths()).length === 0, "the delete");
      await a.createNote("one.md", "new\n");
      b.connect();
      await waitFor(() => filesOf(b)["one.md"] === "new\n", "B to have the new note");
      expect(Object.values(filesOf(b)).sort()).toEqual(["new\n", "one\nB offline\n"]);
      expect(await a.serverTextAt("one.md")).toBe("new\n");
    } finally {
      restoreParse();
    }
  });

  it("downloads a teammate's new note under a name that a finished rename still held", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    const lost = loseAnswerTo(b, (message) => message.type === "crdt_sync_step1" && message.relativePath === "two.md");
    await b.recordOfflineRename("one.md", "two.md");
    await waitFor(() => lost() && "two.md" in filesOf(a), "A to follow the rename");
    await a.recordOfflineCreate("one.md", "new\n");
    await waitFor(() => a.pendingOperationIds().length === 0, "A's new note");
    await settle(300);
    b.connect();
    await expectEverywhere(a, b, { "one.md": "new\n", "two.md": "one\n" });
  });

  it("does not open the saved document of a deleted note as the note that takes its name", { timeout: 30_000 }, async () => {
    const { a, b: first } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
    await goOffline(first);
    const b = await first.restart();
    await a.deleteNote("one.md");
    b.connect();
    await waitFor(() => !("one.md" in filesOf(b)), "B to delete the note");
    await settle(500);
    await renameOnline(a, "two.md", "one.md");
    await edit(a, "one.md", "two\nmore\n");
    await expectEverywhere(a, b, { "one.md": "two\nmore\n" });
  });

  it("does not ask for a note under a name that it has left", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
    await goOffline(b);
    await renameOnline(a, "one.md", "moved.md");
    // Another note can have the name by the time B's request arrives.
    beforeSending(b, (message) => message.type === "crdt_sync_step1", () => renameOnline(a, "two.md", "one.md"));
    b.connect();
    await expectEverywhere(a, b, { "moved.md": "one\n", "one.md": "two\n" });
  });

  it("shares text from the last run when the note is renamed before the text arrives", { timeout: 30_000 }, async () => {
    const { a, b: first } = await withNotes({ "one.md": "one\n" });
    await goOffline(first);
    first.vault.files.set(`${MOUNT}/one.md`, "one\nB\n");
    first.recordOfflineModify("one.md");
    const b = await first.restart();
    beforeSending(b, (message) => message.type === "crdt_sync_step1" && message.relativePath === "one.md", () => renameOnline(a, "one.md", "moved.md"));
    b.connect();
    await expectEverywhere(a, b, { "moved.md": "one\nB\n" });
  });

  it.each(["", "B\n"])("does not mix two notes when one takes the other's name while a request for it is on its way (written offline: %j)", { timeout: 30_000 }, async (written) => {
    const { a, b: first } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
    await goOffline(first);
    if (written) {
      first.vault.files.set(`${MOUNT}/one.md`, `one\n${written}`);
      first.recordOfflineModify("one.md");
    }
    const b = await first.restart();
    const delayed = beforeSending(b, (message) => message.type === "crdt_sync_step1" && message.relativePath === "one.md", async () => {
      await renameOnline(a, "one.md", "moved.md");
      await renameOnline(a, "two.md", "one.md");
    });
    b.connect();
    await waitFor(delayed, "B to ask for the note");
    await expectEverywhere(a, b, { "moved.md": `one\n${written}`, "one.md": "two\n" });
  });

  it("does not put text into another note that takes the name while the text is on its way", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
    const delayed = beforeSending(b, (message) => message.type === "crdt_update", async () => {
      await renameOnline(a, "one.md", "moved.md");
      await renameOnline(a, "two.md", "one.md");
    });
    await edit(b, "one.md", "one\nB\n");
    await waitFor(delayed, "B to send the text");
    await expectEverywhere(a, b, { "moved.md": "one\nB\n", "one.md": "two\n" });
  });

  it.each([
    ["a relay that checks renames", "new", false], ["a tracked note without an identity", "new", true],
    ["relay 0.3.0", "unchecked", false], ["relay 0.2.9", "unidentified", false]
  ])("does not rename the note that takes the name while a rename is on its way (%s)", { timeout: 40_000 }, async (_name, relay, untracked) => {
    const restore = relay === "unchecked" ? withoutRenameChecks() : relay === "unidentified" ? withoutFileIdentities() : () => undefined;
    try {
      for (const open of [false, true]) {
        const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
        if (open) for (const path of ["one.md", "two.md"]) await b.crdt.ensureSession(b.room.roomId, path);
        if (untracked) delete b.room.files["one.md"]!.fileIdentity;
        const delayed = beforeSending(b, (message) => message.type === "crdt_rename", async () => {
          await renameOnline(a, "one.md", "moved.md");
          await renameOnline(a, "two.md", "one.md");
        });
        await b.recordOfflineRename("one.md", "dest.md");
        await waitFor(delayed, "the rename to be sent");
        // Both devices renamed the first note, so it can end up under both names.
        await expectEverywhere(a, b, { "dest.md": "one\n", "moved.md": "one\n", "one.md": "two\n" });
        expect([a.conflictCopies(), b.conflictCopies()]).toEqual([[], []]);
      }
    } finally {
      restore();
    }
  });

  it.each([
    ["a relay that checks renames", "new"], ["relay 0.3.0", "unchecked"], ["relay 0.2.9", "unidentified"]
  ])("does not rename a new note whose text is still on its way (%s)", { timeout: 40_000 }, async (_name, relay) => {
    const restore = relay === "unchecked" ? withoutRenameChecks() : relay === "unidentified" ? withoutFileIdentities() : () => undefined;
    try {
      for (const open of [false, true]) {
        const { a, b } = await withNotes({ "one.md": "one\n" });
        if (open) await b.crdt.ensureSession(b.room.roomId, "one.md");
        const text = holdText(a, "one.md");
        const delayed = beforeSending(b, (message) => message.type === "crdt_rename", async () => {
          await renameOnline(a, "one.md", "moved.md");
          void a.recordOfflineCreate("one.md", "A's\n");
          await waitFor(text.isHeld, "A's text to be sent");
        });
        await b.recordOfflineRename("one.md", "dest.md");
        await waitFor(delayed, "the rename to be sent");
        await settle(400);
        text.release();
        await expectEverywhere(a, b, { "dest.md": "one\n", "moved.md": "one\n", "one.md": "A's\n" });
        expect([a.conflictCopies(), b.conflictCopies()]).toEqual([[], []]);
      }
    } finally {
      restore();
    }
  });
});
