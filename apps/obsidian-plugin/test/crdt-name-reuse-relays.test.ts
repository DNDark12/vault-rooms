// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { depsOf, beforeSending, loseAnswerTo, filesOf, withNotes, withRelay, renameOnline, edit, renameAfter, expectEverywhere } from "./crdtNotes.js";
import { MOUNT, settle, waitFor } from "./crdtTwoClientWorld.js";

describe("CRDT two-client: a name that goes from one note to another", () => {
  describe.each(["a relay that checks renames", "a tracked note without an identity", "relay 0.3.0", "relay 0.2.9"])("renamed while another note takes the name, %s", (relay) => {
    it.each([
      ["an empty note", "", undefined, false], ["an empty note with an edit in its file", "", "draft\n", false],
      ["a note without a saved document", "orig\n", undefined, true],
      ["an edited note without a saved document", "orig\n", "orig\ndraft\n", true]
    ])("never joins %s with it", { timeout: 40_000 }, async (_name, text, draft, remounted) => {
      const restore = withRelay(relay);
      try {
        const { a, b } = await withNotes({ "one.md": text, "two.md": "two\n" });
        if (remounted) {
          await b.remount();
          await settle(1_000);
        }
        if (draft) b.vault.files.set(`${MOUNT}/one.md`, draft);
        if (relay === "a tracked note without an identity") delete b.room.files["one.md"]!.fileIdentity;
        await renameAfter(b, "one.md", "dest.md", async () => {
          await renameOnline(a, "one.md", "moved.md");
          await renameOnline(a, "two.md", "one.md");
        });
        const mine = draft ?? text;
        // Without text of its own, the note keeps the name that it has on the relay. A snapshot can bring its identity back
        // while its file still is what the relay has, which an empty note does not prove.
        const isFollowed = !draft && relay !== "relay 0.2.9" && (relay !== "a tracked note without an identity" || text !== "");
        await expectEverywhere(a, b, relay.startsWith("relay") ? { ...(isFollowed ? {} : { "dest (B).md": mine }), "dest.md": "two\n", "moved.md": text }
          : { ...(isFollowed ? {} : { "dest.md": mine }), "moved.md": text, "one.md": "two\n" });
      } finally {
        restore();
      }
    });
  });

  it.each([["", undefined], ["", "draft\n"], ["one\n", undefined], ["one\n", "one\ndraft\n"]])(
    "renames a tracked note without an identity, if need be once it was renamed back (text: %j, edited: %j)", { timeout: 40_000 }, async (text, draft) => {
    const { a, b } = await withNotes({ "one.md": text });
    if (draft) b.vault.files.set(`${MOUNT}/one.md`, draft);
    delete b.room.files["one.md"]!.fileIdentity;
    await b.recordOfflineRename("one.md", "dest.md");
    await waitFor(() => b.pendingOperationIds().length === 0 || b.heldRenames.length > 0, "the rename to go through or to wait");
    if (b.heldRenames.length > 0) {
      expect(filesOf(a)).toEqual({ "one.md": text });
      await renameOnline(b, "dest.md", "one.md");
      await waitFor(() => b.room.files["one.md"]?.fileIdentity !== undefined, "the identity");
      await renameOnline(b, "one.md", "dest.md");
    }
    await expectEverywhere(a, b, { "dest.md": draft ?? text });
    expect(b.conflictCopies()).toEqual([]);
  });

  it.each(["relay 0.3.0", "relay 0.2.9"])("still shares the text of an empty note that was edited and renamed (%s)", { timeout: 40_000 }, async (relay) => {
    const restore = withRelay(relay);
    try {
      const { a, b } = await withNotes({ "one.md": "" });
      b.vault.files.set(`${MOUNT}/one.md`, "draft\n");
      await b.recordOfflineRename("one.md", "dest.md");
      await expectEverywhere(a, b, { "dest.md": "draft\n" });
      expect([b.misplacedNotes, b.conflictCopies()]).toEqual([[], []]);
    } finally {
      restore();
    }
  });

  it.each(["relay 0.3.0", "relay 0.2.9"])("moves no third note after a rename moved another one (%s)", { timeout: 40_000 }, async (relay) => {
    const restore = withRelay(relay);
    try {
      const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n", "z.md": "third\n" });
      const renames: string[] = [];
      const deps = depsOf(b);
      const send = deps.send;
      deps.send = (message) => {
        if (message.type === "crdt_rename") renames.push(`${message.oldRelativePath} -> ${message.relativePath}`);
        return send(message);
      };
      beforeSending(b, (message) => message.type === "crdt_rename", async () => {
        await renameOnline(a, "one.md", "moved.md");
        await renameOnline(a, "two.md", "one.md");
      });
      await b.recordOfflineRename("one.md", "dest.md");
      await waitFor(() => "dest.md" in filesOf(a), "A to see the moved note");
      await renameOnline(a, "dest.md", "real.md");
      await waitFor(() => b.pendingOperationIds().length === 0, "B's queue to empty");
      await a.recordOfflineRename("z.md", "third.md");
      await expectEverywhere(a, b, expect.objectContaining({ "moved.md": "one\n", "real.md": "two\n", "third.md": "third\n" }) as unknown as Record<string, string>);
      expect(renames).toEqual(["one.md -> dest.md"]);
    } finally {
      restore();
    }
  });

  it.each([["relay 0.3.0", undefined], ["relay 0.3.0", "draft\n"], ["relay 0.2.9", undefined], ["relay 0.2.9", "draft\n"]])(
    "does not mix an empty note with another one when the answer to its rename is lost (%s, edited: %j)", { timeout: 40_000 }, async (relay, draft) => {
    const restore = withRelay(relay);
    try {
      const { a, b } = await withNotes({ "one.md": "", "two.md": "two\n" });
      if (draft) b.vault.files.set(`${MOUNT}/one.md`, draft);
      const lost = loseAnswerTo(b, (message) => message.type === "crdt_rename");
      const delayed = beforeSending(b, (message) => message.type === "crdt_rename", async () => {
        await renameOnline(a, "one.md", "moved.md");
        await renameOnline(a, "two.md", "one.md");
      });
      await b.recordOfflineRename("one.md", "dest.md");
      await waitFor(() => delayed() && lost(), "the rename to be sent");
      await settle(500);
      b.connect();
      await waitFor(() => Object.values(filesOf(b)).filter((text) => text === "two\n").length === 1 && b.pendingOperationIds().length === 0, "B to have the other note");
      await settle(1_500);
      const { "dest.md": dest, "moved.md": moved, ...copies } = filesOf(b);
      const shared = { "dest.md": "two\n", "moved.md": "" };
      expect({ "dest.md": dest, "moved.md": moved }).toEqual(shared);
      expect(Object.values(copies)).toEqual(draft ? [draft] : []);
      // Known to be another note, the draft is shared as one. On relay 0.2.9 it stays here as a copy.
      expect(filesOf(a)).toEqual({ ...shared, ...(draft && relay === "relay 0.3.0" ? { "dest (B).md": draft } : {}) });
    } finally {
      restore();
    }
  });

  it.each([{ taken: true, edited: false }, { taken: true, edited: true }, { taken: false, edited: false }, { taken: false, edited: true }])(
    "leaves another file alone that took the name of a new note before the relay answered (name taken: $taken, edited: $edited)", { timeout: 30_000 }, async ({ taken, edited }) => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    const delayed = beforeSending(b, (message) => message.type === "crdt_create", async () => {
      if (taken) await a.createNote("new.md", "theirs\n");
      await b.recordOfflineRename("new.md", "mine.md");
      await b.recordOfflineRename("one.md", "new.md");
      if (edited) b.vault.files.set(`${MOUNT}/new.md`, "one\nmore\n");
    });
    await b.recordOfflineCreate("new.md", "mine\n");
    await waitFor(delayed, "B to send the new note");
    await waitFor(async () => (await a.serverPaths()).includes("mine.md"), "the new note to get its last name");
    if (taken) {
      await waitFor(() => b.refusedNames.length > 0, "B to learn that the name is taken");
      expect(filesOf(b)).toEqual({ "mine.md": "mine\n", "new.md": edited ? "one\nmore\n" : "one\n" });
      await renameOnline(a, "new.md", "theirs.md");
    }
    await expectEverywhere(a, b, { "mine.md": "mine\n", "new.md": edited ? "one\nmore\n" : "one\n", ...(taken && { "theirs.md": "theirs\n" }) });
  });

  it.each([true, false])("leaves another file alone that took the name of a new note deleted before the relay answered (name taken: %s)", { timeout: 30_000 }, async (taken) => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    const delayed = beforeSending(b, (message) => message.type === "crdt_create", async () => {
      if (taken) await a.createNote("new.md", "theirs\n");
      await b.recordOfflineDelete("new.md");
      await b.recordOfflineRename("one.md", "new.md");
    });
    await b.recordOfflineCreate("new.md", "mine\n");
    await waitFor(delayed, "B to send the new note");
    if (taken) {
      await waitFor(() => b.refusedNames.length > 0, "B to learn that the name is taken");
      expect(filesOf(b)).toEqual({ "new.md": "one\n" });
      await renameOnline(a, "new.md", "theirs.md");
    }
    await expectEverywhere(a, b, { "new.md": "one\n", ...(taken && { "theirs.md": "theirs\n" }) });
  });
});
