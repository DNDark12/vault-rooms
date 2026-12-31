// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { beforeSending, loseAnswerTo, filesOf, withNotes, renameOnline, edit, holdText, goOffline, renameAfter, expectEverywhere } from "./crdtNotes.js";
import { MOUNT, NOTE, settle, waitFor, withoutFileIdentities, withoutRenameChecks } from "./crdtTwoClientWorld.js";

describe("CRDT two-client: a name that goes from one note to another", () => {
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
      await b.recordOfflineCreate(NOTE, "B's\n");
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
    // A's text can arrive after that.
    await waitFor(() => b.editorText() === "oNE\ntwo\nA's\n", "the editor to have both");
    expect(b.conflictCopies()).toEqual([]);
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

  it.each([true, false])("shares a renamed new note again when the one it became was downloaded beside it (name used again: %s)", { timeout: 30_000 }, async (reused) => {
    const { a, b } = await withNotes({ "z.md": "z\n" });
    await goOffline(b);
    await b.recordOfflineCreate("d.md", "B's\n");
    await a.createNote("d.md", "A's\n");
    const lost = loseAnswerTo(b, (message) => message.type === "crdt_create" && message.relativePath === "d.md");
    b.connect();
    await waitFor(lost, "the create to be sent");
    b.room.canPushLocalEdits = false;
    b.connect();
    await waitFor(() => "d (B).md" in filesOf(b), "B to download the note");
    await b.recordOfflineRename("d.md", "mine.md");
    if (reused) await b.recordOfflineRename("z.md", "d.md");
    b.room.canPushLocalEdits = true;
    b.socket.disconnect();
    b.connect();
    await waitFor(async () => (await a.serverPaths()).includes("mine.md"), "the new note to get its last name");
    await renameOnline(a, "d.md", "theirs.md");
    await expectEverywhere(a, b, { "d (B).md": "", "mine.md": "B's\n", "theirs.md": "A's\n", [reused ? "d.md" : "z.md"]: "z\n" });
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
  ])("does not mix or move back the note that takes the name while a rename is on its way (%s)", { timeout: 40_000 }, async (_name, relay, untracked) => {
    const restore = relay === "unchecked" ? withoutRenameChecks() : relay === "unidentified" ? withoutFileIdentities() : () => undefined;
    try {
      for (const open of [false, true]) {
        const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
        if (open) for (const path of ["one.md", "two.md"]) await b.crdt.ensureSession(b.room.roomId, path);
        if (untracked) delete b.room.files["one.md"]!.fileIdentity;
        await renameAfter(b, "one.md", "dest.md", async () => {
          await renameOnline(a, "one.md", "moved.md");
          await renameOnline(a, "two.md", "one.md");
        });
        // Both devices renamed the first note. It keeps the name on the relay, or ends up under both names when this device
        // cannot tell that it is the same note. An old relay has moved the second one by the time anyone can tell, and
        // cannot be asked to undo exactly that.
        const isFollowed = relay !== "unidentified" && !untracked;
        await expectEverywhere(a, b, relay === "new" ? { ...(isFollowed ? {} : { "dest.md": "one\n" }), "moved.md": "one\n", "one.md": "two\n" }
          : { ...(isFollowed ? {} : { "dest (B).md": "one\n" }), "dest.md": "two\n", "moved.md": "one\n" });
        expect(b.misplacedNotes).toEqual(relay === "new" ? [] : ["one.md -> dest.md"]);
        expect([a.conflictCopies(), b.conflictCopies()]).toEqual([[], []]);
      }
    } finally {
      restore();
    }
  });

  it.each([
    ["a relay that checks renames", "new"], ["relay 0.3.0", "unchecked"], ["relay 0.2.9", "unidentified"]
  ])("does not mix a new note, whose text is still on its way, with a renamed one (%s)", { timeout: 40_000 }, async (_name, relay) => {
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
        await expectEverywhere(a, b, relay === "new" ? { "moved.md": "one\n", "one.md": "A's\n" }
          : { ...(relay === "unidentified" ? { "dest (B).md": "one\n" } : {}), "dest.md": "A's\n", "moved.md": "one\n" });
        expect(b.misplacedNotes).toEqual(relay === "new" ? [] : ["one.md -> dest.md"]);
        expect([a.conflictCopies(), b.conflictCopies()]).toEqual([[], []]);
      }
    } finally {
      restore();
    }
  });
});
