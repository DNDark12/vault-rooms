// @vitest-environment jsdom
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { depsOf, beforeSending, loseAnswerTo, beforeMoving, filesOf, withNotes, withRelay, renameOnline, goOffline, expectEverywhere } from "./crdtNotes.js";
import { MOUNT, settle, waitFor } from "./crdtTwoClientWorld.js";

describe("CRDT two-client: a name that goes from one note to another", () => {
  it.each([
    { relay: "a relay that checks renames", other: "created" }, { relay: "a relay that checks renames", other: "renamed" },
    { relay: "a relay that checks renames", other: "not queued" }, { relay: "a relay that checks renames", other: "created", answerLost: true },
    { relay: "a relay that checks renames", other: "renamed", answerLost: true },
    { relay: "relay 0.3.0", other: "created" }, { relay: "relay 0.3.0", other: "renamed" }, { relay: "relay 0.3.0", other: "created", answerLost: true },
    { relay: "relay 0.2.9", other: "created" }, { relay: "relay 0.2.9", other: "renamed" }, { relay: "relay 0.2.9", other: "created", answerLost: true }
  ])("keeps a new note apart from the file that already has the name given to it ($relay, $other, answer lost: $answerLost)", { timeout: 40_000 }, async ({ relay, other, answerLost }) => {
    const restore = withRelay(relay);
    try {
      const { a, b } = await withNotes({ "one.md": "one\n" });
      await goOffline(b);
      await b.recordOfflineCreate("new.md", "mine\n");
      if (other === "created") await b.recordOfflineCreate("new (B).md", "other\n");
      else if (other === "renamed") await b.recordOfflineRename("one.md", "new (B).md");
      else b.vault.files.set(`${MOUNT}/new (B).md`, "other\n");
      await a.createNote("new.md", "theirs\n");
      const lost = answerLost && loseAnswerTo(b, (message) => message.type === "crdt_create");
      b.connect();
      if (lost) {
        await waitFor(lost, "the new note to be sent");
        await settle(500);
        b.connect();
      }
      const shared = { "new.md": "theirs\n", "new (B) 2.md": "mine\n", ...(other === "renamed" ? { "new (B).md": "one\n" } : { "one.md": "one\n" }) };
      if (other === "renamed" && relay !== "a relay that checks renames") {
        // An offline rename waits on these relays, whether or not its name is asked for by another note.
        const waiting = { "one.md": "one\n", "new.md": "theirs\n", "new (B) 2.md": "mine\n" };
        await waitFor(() => b.heldRenames.length > 0 && isDeepStrictEqual(filesOf(a), waiting), "A to have the new note");
        expect(filesOf(b)).toEqual({ "new.md": "theirs\n", "new (B) 2.md": "mine\n", "new (B).md": "one\n" });
        return;
      }
      if (answerLost && relay !== "a relay that checks renames") {
        // The note is shared again as a new one, and the first one stays behind without any text.
        await expectEverywhere(a, b, { "one.md": "one\n", "new.md": "theirs\n", "new (B).md": "", "new (B) 2.md": "mine\n", "new (B) (B).md": "other\n" });
        return;
      }
      if (other !== "not queued") return await expectEverywhere(a, b, { ...shared, ...(other === "created" && { "new (B).md": "other\n" }) });
      await waitFor(() => isDeepStrictEqual(filesOf(a), shared), "A to have the notes");
      expect(filesOf(b)).toEqual({ ...shared, "new (B).md": "other\n" });
    } finally {
      restore();
    }
  });

  it("gives a new note the first name that is free here", { timeout: 40_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    await goOffline(b);
    await b.recordOfflineCreate("new.md", "mine\n");
    await b.recordOfflineCreate("new (B).md", "other\n");
    await b.recordOfflineCreate("new (B) 2.md", "another\n");
    await a.createNote("new.md", "theirs\n");
    b.connect();
    await expectEverywhere(a, b, { "one.md": "one\n", "new.md": "theirs\n", "new (B) 3.md": "mine\n", "new (B).md": "other\n", "new (B) 2.md": "another\n" });
  });

  it.each(["a relay that checks renames", "relay 0.3.0", "relay 0.2.9"].flatMap((relay) => ["before it is renamed", "before the answer", "after its text is sent"].flatMap((lost) =>
    [true, false].map((restarted) => ({ relay, lost, restarted })))))(
    "shares a new note that got a free name here when the connection is lost $lost ($relay, restarted: $restarted)", { timeout: 40_000 }, async ({ relay, lost, restarted }) => {
      const restore = withRelay(relay);
      try {
        const { a, b: first } = await withNotes({ "one.md": "one\n" });
        let b = first;
        await goOffline(b);
        await b.recordOfflineCreate("new.md", "mine\n");
        await b.recordOfflineCreate("new (B).md", "other\n");
        await a.createNote("new.md", "theirs\n");
        const deps = depsOf(b);
        const send = deps.send;
        let isLost = false;
        deps.send = (message) => {
          const isNext = lost === "after its text is sent" ? message.type === "crdt_update" && message.relativePath === "new (B) 2.md" : message.type === "crdt_rename";
          if (isLost || !isNext) return send(message);
          isLost = true;
          const sent = lost === "before it is renamed" ? false : send(message);
          b.socket.disconnect();
          return sent;
        };
        b.connect();
        await waitFor(() => isLost, "the connection to be lost");
        await settle(500);
        expect(filesOf(b)).toMatchObject({ "new (B) 2.md": "mine\n", "new (B).md": "other\n" });
        if (restarted) {
          b = await b.restart();
          await b.scanLocalEdits();
        }
        b.connect();
        const shared = { "one.md": "one\n", "new.md": "theirs\n" };
        // Without a check, nothing tells whether the note has its new name. It is shared again, and the one without text stays.
        await expectEverywhere(a, b, relay === "a relay that checks renames" || lost === "after its text is sent"
          ? { ...shared, "new (B) 2.md": "mine\n", "new (B).md": "other\n" }
          : lost === "before it is renamed"
          ? { ...shared, "new (B).md": "", "new (B) 2.md": "mine\n", "new (B) (B).md": "other\n" }
          : { ...shared, "new (B) 2.md": "", "new (B) 2 (B).md": "mine\n", "new (B).md": "other\n" });
        expect(b.heldRenames).toEqual([]);
      } finally {
        restore();
      }
    });

  it.each(["a relay that checks renames", "relay 0.3.0", "relay 0.2.9"].flatMap((relay) => ["created", "renamed"].map((other) => ({ relay, other }))))(
    "keeps a new note renamed before the relay answered apart from the file with the name it was given ($relay, $other)", { timeout: 40_000 }, async ({ relay, other }) => {
      const restore = withRelay(relay);
      try {
        const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
        await goOffline(b);
        await b.recordOfflineCreate("new.md", "mine\n");
        if (other === "created") await b.recordOfflineCreate("new (B).md", "other\n");
        await a.createNote("new.md", "theirs\n");
        const lost = loseAnswerTo(b, (message) => message.type === "crdt_create");
        b.connect();
        await waitFor(lost, "the new note to be sent");
        await settle(300);
        if (other === "renamed") await b.recordOfflineRename("one.md", "new (B).md");
        // Its new name is free only once another note has left it.
        await b.recordOfflineRename("two.md", "three.md");
        await b.recordOfflineRename("new.md", "two.md");
        b.connect();
        if (relay !== "a relay that checks renames") {
          // Renames made offline wait on these relays, and so does a name that they free. Nothing else waits. The note is
          // shared again as a new one after a lost answer, and the first one stays behind without any text.
          const shared = { "new.md": "theirs\n", ...(other === "created" && { "one.md": "one\n", "new (B).md": "", "new (B) (B).md": "other\n" }) };
          await waitFor(() => isDeepStrictEqual(filesOf(a), { "one.md": "one\n", "two.md": "two\n", ...shared, ...(other === "renamed" && { "new (B).md": "" }) }), "A to have what does not wait").catch(() => undefined);
          expect(filesOf(a)).toEqual({ "one.md": "one\n", "two.md": "two\n", ...shared, ...(other === "renamed" && { "new (B).md": "" }) });
          await waitFor(() => Object.keys(shared).every((path) => path in filesOf(b)), "B to have the teammate's note");
          expect(filesOf(b)).toEqual({ ...shared, "three.md": "two\n", "two.md": "mine\n", ...(other === "renamed" && { "new (B).md": "one\n" }) });
          expect(b.pushErrors).toEqual([]);
          return;
        }
        await expectEverywhere(a, b, { "new.md": "theirs\n", "two.md": "mine\n", "three.md": "two\n", ...(other === "created" ? { "one.md": "one\n", "new (B).md": "other\n" } : { "new (B).md": "one\n" }) });
      } finally {
        restore();
      }
    });

  it.each(["a relay that checks renames", "relay 0.3.0", "relay 0.2.9"])("gives a new note the next name when a teammate takes the free one first (%s)", { timeout: 40_000 }, async (relay) => {
    const restore = withRelay(relay);
    try {
      const { a, b } = await withNotes({ "one.md": "one\n" });
      await goOffline(b);
      await b.recordOfflineCreate("new.md", "mine\n");
      await b.recordOfflineCreate("new (B).md", "other\n");
      await a.createNote("new.md", "theirs\n");
      const delayed = beforeSending(b, (message) => message.type === "crdt_rename", async () => {
        await a.createNote("new (B) 2.md", "taken\n");
      });
      b.connect();
      await waitFor(delayed, "the rename to be sent");
      await expectEverywhere(a, b, { "one.md": "one\n", "new.md": "theirs\n", "new (B) 2.md": "taken\n", "new (B) 3.md": "mine\n", "new (B).md": "other\n" });
      expect(b.refusedNames).toEqual([]);
    } finally {
      restore();
    }
  });

  it("does not move the file that takes the name of a new note just as its own one is moved", { timeout: 40_000 }, async () => {
    const { a, b } = await withNotes({ "one.md": "one\n" });
    const moved = beforeMoving(b, async () => {
      await b.recordOfflineRename("new.md", "mine.md");
      await b.recordOfflineRename("one.md", "new.md");
    });
    beforeSending(b, (message) => message.type === "crdt_create", () => a.createNote("new.md", "theirs\n"));
    await b.recordOfflineCreate("new.md", "mine\n");
    await waitFor(() => moved() && b.refusedNames.length > 0, "B to learn that the name is taken");
    expect(filesOf(b)).toEqual({ "mine.md": "mine\n", "new.md": "one\n" });
    await renameOnline(a, "new.md", "theirs.md");
    await expectEverywhere(a, b, { "mine.md": "mine\n", "new.md": "one\n", "theirs.md": "theirs\n" });
  });

  it.each(["renamed", "deleted"])("does not move the file that takes the name of a %s note just as a teammate's rename is applied", { timeout: 40_000 }, async (change) => {
    const { a, b } = await withNotes({ "one.md": "one\n", "two.md": "two\n" });
    const moved = beforeMoving(b, async () => {
      if (change === "renamed") await b.recordOfflineRename("one.md", "mine.md");
      else await b.recordOfflineDelete("one.md");
      await b.recordOfflineRename("two.md", "one.md");
    });
    await a.recordOfflineRename("one.md", "theirs.md");
    await waitFor(moved, "the teammate's rename to arrive");
    await expectEverywhere(a, b, { "one.md": "two\n", "theirs.md": "one\n", ...(change === "renamed" && { "mine.md": "one\n" }) });
  });
});
