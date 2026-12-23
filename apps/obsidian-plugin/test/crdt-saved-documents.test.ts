// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { RelayApiClient } from "../src/apiClient.js";
import { VaultSyncEngine } from "../src/syncClient.js";
import { BASE, MOUNT, NOTE, settle, sharedNote, sharedNoteClosedOnB, typeOffline, vaultPath, waitFor } from "./crdtTwoClientWorld.js";

describe("CRDT two-client: saved documents and whole-file sync", () => {
  it.each(["before", "after"])("never repeats a teammate's text when this device was closed and connects %s the edit", { timeout: 30_000 }, async (when) => {
    const { a, b: first } = await sharedNote();
    const b = await first.restart();
    await b.scanLocalEdits();
    const expected = `${BASE}A later\n`;
    if (when === "after") {
      a.type("A later\n");
      await waitFor(async () => (await a.serverText()) === expected, "relay to materialize A's edit");
      b.connect();
    } else {
      b.connect();
      await waitFor(() => b.socket.getState() === "connected", "B to connect");
      await settle(500);
      a.type("A later\n");
    }
    await waitFor(() => b.vault.files.get(vaultPath) === expected, "B to receive A's edit");
    await waitFor(async () => (await a.serverText()).includes("A later"), "relay to materialize A's edit");
    await b.openEditor();
    await waitFor(() => b.editorBound(), "B's editor to bind");
    await settle(1_000);
    expect(await a.serverText()).toBe(expected);
    expect(b.editorText()).toBe(expected);

    // The saved document followed the disk, so a later edit nobody watched still merges.
    const again = await b.restart();
    again.vault.files.set(vaultPath, `${expected}B unwatched\n`);
    await again.scanLocalEdits();
    again.connect();
    await waitFor(async () => (await a.serverText()) === `${expected}B unwatched\n`, "relay to receive the unwatched edit once");
    expect(again.conflictCopies()).toEqual([]);
  });

  it("merges an unwatched edit into a revision that arrived while the note stayed closed", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    let b = await first.restart();
    a.type("A later\n");
    const received = `${BASE}A later\n`;
    await waitFor(async () => (await a.serverText()) === received, "relay to materialize A's edit");
    await b.scanLocalEdits();
    b.connect();
    await waitFor(() => b.vault.files.get(vaultPath) === received, "B to receive A's edit");
    await settle(1_000);

    b = await b.restart();
    b.vault.files.set(vaultPath, `B unwatched\n${received}`);
    await b.scanLocalEdits();
    b.connect();
    await waitFor(async () => (await a.serverText()).includes("B unwatched"), "relay to receive the unwatched edit");
    await settle(500);
    expect(await a.serverText()).toBe(`B unwatched\n${received}`);
    expect(b.conflictCopies()).toEqual([]);
  });

  it.each([false, true])("does not repeat text an earlier version wrote past the cache (disk edited: %s)", { timeout: 30_000 }, async (edited) => {
    const { a, b: first } = await sharedNote();
    const b = await first.restart();
    const newer = `${BASE}A later\n`;
    a.type("A later\n");
    await waitFor(async () => (await a.serverText()) === newer, "relay to materialize A's edit");
    const [remote] = (await new RelayApiClient(a.baseUrl, a.token).listFiles(a.room.roomId)).files;
    const expected = edited ? `B unwatched\n${newer}` : newer;
    b.vault.files.set(vaultPath, expected);
    b.room.files[NOTE] = {
      serverVersion: remote!.version, serverSha256: remote!.sha256, localSha256: remote!.sha256, dirty: false, fileIdentity: remote!.fileIdentity
    };
    await b.scanLocalEdits();
    b.connect();
    if (edited) await waitFor(async () => (await a.serverText()).includes("B unwatched"), "relay to receive B's edit");
    await settle(500);
    await b.openEditor();
    await waitFor(() => b.editorBound(), "B's editor to bind");
    await settle(1_000);
    expect(await a.serverText()).toBe(expected);
    expect(b.editorText()).toBe(expected);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("keeps the edited file as a copy if the relay advanced past the materialized upgrade baseline", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    const b = await first.restart();
    const materialized = `${BASE}A first\n`;
    a.type("A first\n");
    await waitFor(async () => (await a.serverText()) === materialized, "relay to materialize the earlier client's disk baseline");
    const [remote] = (await new RelayApiClient(a.baseUrl, a.token).listFiles(a.room.roomId)).files;
    const local = `B unwatched\n${materialized}`;
    b.vault.files.set(vaultPath, local);
    b.room.files[NOTE] = {
      serverVersion: remote!.version, serverSha256: remote!.sha256, localSha256: remote!.sha256, dirty: false, fileIdentity: remote!.fileIdentity
    };
    a.type("A again\n");
    const shared = `${materialized}A again\n`;
    await waitFor(async () => (await a.serverText()) === shared, "relay to advance past the disk baseline");

    await b.scanLocalEdits();
    b.connect();
    await waitFor(() => b.vault.files.get(vaultPath) === shared, "B to receive the current shared revision");
    expect(await a.serverText()).toBe(shared);
    expect(b.conflictCopies()).toEqual([local]);
  });

  it.each(["B", "A"])("merges an unwatched edit when the note was last edited live by %s", { timeout: 30_000 }, async (author) => {
    const { a, b: first } = await sharedNote();
    let b = await first.restart();
    await b.scanLocalEdits();
    b.connect();
    await b.openEditor();
    await waitFor(() => b.editorBound(), "B's editor to bind");
    // The tracked hash was taken when B connected, so this text makes it older than the saved document.
    (author === "B" ? b : a).type("live\n");
    const live = `${BASE}live\n`;
    await waitFor(async () => b.editorText() === live && (await a.serverText()) === live, "both sides to hold the live text");
    b.saveEditor();
    await settle(1_000);

    b = await b.restart();
    b.vault.files.set(vaultPath, `B unwatched\n${live}`);
    a.type("A later\n");
    await waitFor(async () => (await a.serverText()).includes("A later"), "relay to materialize A's edit");
    await b.scanLocalEdits();
    b.connect();
    const merged = `B unwatched\n${live}A later\n`;
    await waitFor(() => b.vault.files.get(vaultPath) === merged, "B to materialize the merged text");
    await waitFor(async () => (await a.serverText()) === merged, "relay to hold the merged text");
    expect(b.conflictCopies()).toEqual([]);
  });

  it("keeps a teammate's text that arrived just before this device quit", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNoteClosedOnB();
    const received = `${BASE}A first\n`;
    a.type("A first\n");
    await waitFor(() => first.vault.files.get(vaultPath) === received, "B to receive the first edit");
    await settle(1_000);
    a.type("A last\n");
    const session = await first.crdt.ensureSession(first.room.roomId, NOTE);
    await waitFor(() => session.ytext.toJSON() === `${received}A last\n`, "B's document to receive the last edit");
    const b = await first.restart();
    await waitFor(async () => (await a.serverText()) === `${received}A last\n`, "relay to materialize the last edit");
    await b.scanLocalEdits();
    b.connect();
    await b.openEditor();
    await waitFor(() => b.editorBound(), "B's editor to bind");
    await settle(1_000);
    expect(await a.serverText()).toBe(`${received}A last\n`);
    expect(b.editorText()).toBe(`${received}A last\n`);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("sends an unwatched edit that removes the text typed since the last scan", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    let b = await first.restart();
    await b.scanLocalEdits();
    b.connect();
    await b.openEditor();
    await waitFor(() => b.editorBound(), "B's editor to bind");
    b.type("typed live\n");
    await waitFor(async () => (await a.serverText()) === `${BASE}typed live\n`, "relay to hold the live text");
    b.saveEditor();
    await settle(1_000);
    b = await b.restart();
    b.vault.files.set(vaultPath, BASE);
    await b.scanLocalEdits();
    b.connect();
    await b.openEditor();
    await waitFor(() => b.editorBound(), "B's editor to bind again");
    await waitFor(async () => (await a.serverText()) === BASE, "relay to receive the removal");
    expect(b.vault.files.get(vaultPath)).toBe(BASE);
  });

  it("does not repeat a teammate's text when an earlier version left both unsent text and a newer file", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    await typeOffline(first);
    const b = await first.restart();
    const newer = `${BASE}A later\n`;
    a.type("A later\n");
    await waitFor(async () => (await a.serverText()) === newer, "relay to materialize A's edit");
    const [remote] = (await new RelayApiClient(a.baseUrl, a.token).listFiles(a.room.roomId)).files;
    b.vault.files.set(vaultPath, `B unwatched\n${newer}`);
    b.room.files[NOTE] = {
      serverVersion: remote!.version, serverSha256: remote!.sha256, localSha256: remote!.sha256, dirty: false, fileIdentity: remote!.fileIdentity
    };
    await b.scanLocalEdits();
    b.connect();
    await waitFor(async () => (await a.serverText()).includes("B offline"), "relay to receive the unsent text");
    await settle(1_500);
    expect((await a.serverText()).split("\n").sort()).toEqual(["", "A later", "B offline", "shared baseline"]);
    expect(b.vault.files.get(vaultPath)).toBe(await a.serverText());
    expect(b.conflictCopies()).toEqual([`B unwatched\n${newer}`]);
  });

  it("keeps a save made by another program just before a teammate's text is written", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNoteClosedOnB();
    a.type("A first\n");
    await waitFor(() => b.vault.files.get(vaultPath)?.includes("A first") === true, "B to receive A's text");
    const saved = `${b.vault.files.get(vaultPath)}B external\n`;
    a.type("A second\n");
    const session = await b.crdt.ensureSession(b.room.roomId, NOTE);
    await waitFor(() => session.ytext.toJSON().includes("A second"), "B's document to receive A's text");
    b.saveClosedNote(saved);
    await waitFor(() => b.vault.files.get(vaultPath)?.includes("A second") === true, "B to write A's text");
    await waitFor(async () => (await a.serverText()).includes("A second"), "relay to store A's text", 8_000);
    await settle(1_500);
    expect(b.vault.files.get(vaultPath)).toContain("A second");
    expect([...b.conflictCopies(), await a.serverText()].join()).toContain("B external");
  });

  it("keeps unsent text when a teammate only deleted text and the file is newer than the document", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    await typeOffline(first);
    const b = await first.restart();
    (await a.crdt.ensureSession(a.room.roomId, NOTE)).ytext.delete(0, "shared ".length);
    await waitFor(async () => (await a.serverText()) === "baseline\n", "relay to store A's delete");
    const [remote] = (await new RelayApiClient(a.baseUrl, a.token).listFiles(a.room.roomId)).files;
    b.vault.files.set(vaultPath, "baseline\nB unwatched\n");
    b.room.files[NOTE] = {
      serverVersion: remote!.version, serverSha256: remote!.sha256, localSha256: remote!.sha256, dirty: false, fileIdentity: remote!.fileIdentity
    };
    await b.scanLocalEdits();
    b.connect();
    await waitFor(async () => (await a.serverText()).includes("B offline"), "relay to receive the unsent text");
    await settle(1_500);
    expect(await a.serverText()).not.toContain("shared");
    expect([...b.conflictCopies(), await a.serverText()].join()).toContain("B unwatched");
  });

  it("keeps both the unsent text and a separate disk edit when a teammate deletes the note", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    await typeOffline(b);
    b.vault.files.set(vaultPath, `${BASE}B offline\nexternal\n`);
    b.type("not saved\n");
    await a.deleteNote(NOTE);
    b.socket.connect();
    await waitFor(() => !b.vault.files.has(vaultPath), "B to apply the delete");
    await settle(500);
    expect(b.conflictCopies().sort()).toEqual([`${BASE}B offline\nexternal\n`, `${BASE}B offline\nnot saved\n`]);
  });

  it.each([false, true])("opens a note that reuses a moved note's name without the old text (unsent text: %s)", { timeout: 30_000 }, async (unsent) => {
    const { a, b: first } = await sharedNote();
    if (unsent) await typeOffline(first);
    const b = await first.restart();
    await a.renameNote("moved.md");
    await a.createNote(NOTE, "replacement\n");
    await waitFor(async () => (await a.serverText()) === "replacement\n", "relay to store the replacement");
    await b.scanLocalEdits();
    b.connect();
    await waitFor(() => b.vault.files.get(vaultPath) === "replacement\n", "B to receive the replacement");
    await b.openEditor();
    await waitFor(() => b.editorBound(), "B's editor to bind");
    await settle(1_000);
    expect(await a.serverText()).toBe("replacement\n");
    expect(await a.serverTextAt("moved.md")).toBe(BASE);
    expect(b.conflictCopies()).toEqual(unsent ? [`${BASE}B offline\n`] : []);
  });

  it("uploads a queued note the relay has never seen", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    const b = await first.restart();
    b.vault.files.set(`${MOUNT}/repaired.md`, "repaired\n");
    b.room.files["repaired.md"] = { serverVersion: 0, serverSha256: null, localSha256: null, dirty: true };
    b.recordOfflineModify("repaired.md");
    b.connect();
    await waitFor(async () => (await b.serverPaths()).includes("repaired.md"), "relay to receive the repaired note");
    await waitFor(async () => (await a.serverTextAt("repaired.md")) === "repaired\n", "relay to hold its text");
    expect(b.room.pendingCrdtTextPaths).toEqual([]);
  });

  it.each([false, true])("keeps merging a note tracked before file identities existed (local edit: %s)", { timeout: 30_000 }, async (edited) => {
    const { a, b: first } = await sharedNote();
    const b = await first.restart();
    const hash = await VaultSyncEngine.sha256("");
    b.room.files[NOTE] = { serverVersion: 1, serverSha256: hash, localSha256: hash, dirty: false };
    if (edited) b.vault.files.set(vaultPath, `B unwatched\n${BASE}`);
    a.type("A later\n");
    await waitFor(async () => (await a.serverText()).includes("A later"), "relay to materialize A's edit");
    await b.scanLocalEdits();
    b.connect();
    const merged = `${edited ? "B unwatched\n" : ""}${BASE}A later\n`;
    await waitFor(() => b.vault.files.get(vaultPath) === merged, "B to materialize the merged text");
    await waitFor(async () => (await a.serverText()) === merged, "relay to hold the merged text");
    expect(b.conflictCopies()).toEqual([]);
  });

  it("makes no copy when the editor saves just after an unmount", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    b.type("last second\n");
    await waitFor(async () => (await a.serverText()).includes("last second"), "relay to receive the text");
    await b.unmount();
    b.vault.files.set(vaultPath, b.editorText());
    await b.mount();
    await waitFor(() => b.sessionOpen() || b.room.pendingCrdtTextPaths?.length !== 1, "B to settle the note");
    await settle(1_000);
    expect(b.conflictCopies()).toEqual([]);
    expect(await a.serverText()).toBe(`${BASE}last second\n`);
  });
});
