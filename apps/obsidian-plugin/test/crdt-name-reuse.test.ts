// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { depsOf, beforeSending, loseAnswerTo, filesOf, withNotes, renameOnline, edit, goOffline, expectEverywhere } from "./crdtNotes.js";
import { VaultSyncEngine } from "../src/syncClient.js";
import { MOUNT, NOTE, settle, waitFor, withoutFileIdentities, withoutRenameChecks } from "./crdtTwoClientWorld.js";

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

  it.each([false, true])("keeps a teammate's new note out of a renamed one that a queued rename has yet to move away (edited: %s)", { timeout: 30_000 }, async (edited) => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    await goOffline(b);
    if (edited) b.vault.files.set(`${MOUNT}/one.md`, "one\nB\n");
    await b.recordOfflineRename("one.md", "mine.md");
    await renameOnline(a, "one.md", "theirs.md");
    if (edited) {
      const text = () => b.receivedCrdtTypes().filter((type) => type === "remote_crdt_update").length;
      const delayed = beforeSending(b, (message) => message.type.startsWith("crdt_"), async () => {
        const before = text();
        await a.createNote("one.md", "new\n");
        await waitFor(() => text() > before, "B to receive the text of the new note");
      });
      b.connect();
      await waitFor(delayed, "B to go on with its queue");
    } else {
      // Without an edit, the file follows the teammate's name and nothing is left to send.
      b.connect();
      await a.createNote("one.md", "new\n");
    }
    await expectEverywhere(a, b, { ...(edited ? { "mine.md": "one\nB\n" } : {}), "one.md": "new\n", "theirs.md": "one\n" });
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
      // The two devices gave the first note different names. It keeps the one it has on the relay.
      await expectEverywhere(a, b, { "three.md": "one\n", "four.md": "two\n" });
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
    // B would keep a copy of text that the relay has not confirmed when the delete arrives.
    await waitFor(async () => (await b.serverTextAt("two.md")) === "one\nmore\n", "the relay to have B's edit in its file");
    await a.recordOfflineDelete("two.md");
    await expectEverywhere(a, b, {});
  });

  it("deletes a note that came back under a new name before a snapshot tracked it", { timeout: 30_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    await b.crdt.ensureSession(b.room.roomId, "one.md");
    // The refusal of the first delete brings the snapshot that tracks the new name, so it has to come last.
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const pushLocalDelete = VaultSyncEngine.prototype.pushLocalDelete;
    const held = vi.spyOn(VaultSyncEngine.prototype, "pushLocalDelete").mockImplementation(async function (this: VaultSyncEngine, ...args) {
      if (args[0] === a.room && args[1] === "one.md") await released;
      return pushLocalDelete.apply(this, args);
    });
    await a.recordOfflineDelete("one.md");
    await renameOnline(b, "one.md", "two.md");
    await edit(b, "two.md", "one\nmore\n");
    await waitFor(() => [a, b].every((device) => filesOf(device)["two.md"] === "one\nmore\n"), "the note to come back to A");
    expect(a.room.files["two.md"]).toBeUndefined();
    await a.recordOfflineDelete("two.md");
    await waitFor(async () => (await a.serverPaths()).length === 0, "the note to leave the relay");
    release();
    await settle(1_500);
    held.mockRestore();
    expect(await a.serverPaths()).toEqual([]);
    expect(filesOf(a)).toEqual({});
    // B's edit was not confirmed yet, so B keeps it as a copy.
    expect(filesOf(b)["two.md"]).toBeUndefined();
    expect(Object.values(filesOf(b))).toEqual(["one\nmore\n"]);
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
});
