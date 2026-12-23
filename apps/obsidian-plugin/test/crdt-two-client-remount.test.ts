// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { portablePathKey } from "@vault-rooms/protocol";
import { MOUNT, NOTE, setupCrdtRoomWithTwoDevices, vaultPath, waitFor } from "./crdtTwoClientWorld.js";

describe("CRDT two-client: paused transport with concurrent same-line edits", () => {
  it("merges an unwatched disk edit after a restart with a teammate's live edit", { timeout: 30_000 }, async () => {
    const { a, b: oldB } = await setupCrdtRoomWithTwoDevices();
    a.vault.files.set(vaultPath, "");
    await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
    await a.openEditor();
    a.type("shared baseline\n");
    await waitFor(async () => (await a.serverText()) === "shared baseline\n", "relay to materialize the baseline");
    await oldB.openEditor();
    await waitFor(() => oldB.editorBound() && oldB.editorText() === "shared baseline\n", "B to receive the baseline");
    oldB.saveEditor();
    await oldB.scanLocalEdits();
    expect(oldB.room.pendingCrdtTextPaths).toBeUndefined();

    const b = await oldB.restart();
    b.vault.files.set(vaultPath, "B offline\nshared baseline\n");
    a.type("A online\n");
    const merged = "B offline\nshared baseline\nA online\n";
    await waitFor(async () => (await a.serverText()).includes("A online"), "relay to materialize A's edit");

    await b.scanLocalEdits();
    expect(b.room.pendingCrdtTextPaths).toEqual([NOTE]);
    b.connect();
    await waitFor(async () => (await a.serverText()) === merged, "relay to keep both edits");
    await waitFor(() => b.vault.files.get(vaultPath) === merged, "B to materialize the merged edit");
    expect(a.editorText()).toBe(merged);
    expect(b.room.pendingCrdtTextPaths).toEqual([]);
  });
  it("keeps a one-sided edit made after cold restart and before the first connection", { timeout: 30_000 }, async () => {
    const fixture = await setupCrdtRoomWithTwoDevices();
    let { a, b } = fixture;

    a.vault.files.set(vaultPath, "");
    await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
    await a.openEditor();
    a.type("shared line");
    await waitFor(async () => (await a.serverText()) === "shared line", "relay to materialize the initial line");
    await b.openEditor();
    await waitFor(() => b.editorBound() && b.editorText() === "shared line", "B to converge before restart");
    a.saveEditor();
    b.saveEditor();

    a = await a.restart();
    b = await b.restart();
    await a.openEditor();
    await b.openEditor();
    a.replace(0, "shared line".length, "A only offline edit");
    a.saveEditor();
    a.recordOfflineModify(NOTE);

    a.connect();
    b.connect();
    await waitFor(() => a.socket.getState() === "connected" && b.socket.getState() === "connected", "both cold devices to connect");
    await waitFor(() => a.editorText() === b.editorText(), "the one-sided cold edit to converge");
    await waitFor(async () => (await a.serverText()) === "A only offline edit", "relay to retain the one-sided cold edit");

    expect(a.editorText()).toBe("A only offline edit");
    expect(b.editorText()).toBe("A only offline edit");
    expect(a.room.pendingCrdtTextPaths).toEqual([]);
  });

  it("keeps edits made after a cold restart but before either device's first connection", { timeout: 30_000 }, async () => {
    const fixture = await setupCrdtRoomWithTwoDevices();
    let { a, b } = fixture;

    a.vault.files.set(vaultPath, "");
    await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
    await a.openEditor();
    a.type("shared line");
    await waitFor(async () => (await a.serverText()) === "shared line", "relay to materialize the initial line");
    await b.openEditor();
    await waitFor(() => b.editorBound() && b.editorText() === "shared line", "B to converge before restart");
    a.saveEditor();
    b.saveEditor();

    a = await a.restart();
    b = await b.restart();
    await a.openEditor();
    await b.openEditor();
    a.replace("shared line".length, "shared line".length, " + A offline");
    b.replace("shared line".length, "shared line".length, " + B offline");
    a.saveEditor();
    b.saveEditor();
    a.recordOfflineModify(NOTE);
    b.recordOfflineModify(NOTE);

    a.connect();
    b.connect();
    await waitFor(() => a.socket.getState() === "connected" && b.socket.getState() === "connected", "both cold devices to connect");
    await waitFor(() => a.editorBound() && b.editorBound(), "both cold editors to bind after epoch discovery");
    await waitFor(() => a.editorText() === b.editorText(), "cold-start edits to converge");
    await waitFor(async () => (await a.serverText()) === a.editorText(), "relay to materialize both cold-start edits");

    expect(a.editorText()).toContain("A offline");
    expect(a.editorText()).toContain("B offline");
    expect(a.room.pendingCrdtTextPaths).toEqual([]);
    expect(b.room.pendingCrdtTextPaths).toEqual([]);
  });

  it("keeps a single device's offline edit when both clients reconnect", { timeout: 30_000 }, async () => {
    const { a, b } = await setupCrdtRoomWithTwoDevices();

    a.vault.files.set(vaultPath, "");
    await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
    await a.openEditor();
    a.type("shared line");
    await waitFor(async () => (await a.serverText()) === "shared line", "relay to materialize the initial line");
    await b.openEditor();
    await waitFor(() => b.editorBound() && b.editorText() === "shared line", "B to converge before the pause");
    a.saveEditor();
    b.saveEditor();
    a.reloadEditorOnVaultWrites();
    b.reloadEditorOnVaultWrites();

    a.socket.disconnect();
    b.socket.disconnect();
    a.replace(0, "shared line".length, "A offline edit");

    a.socket.connect();
    b.socket.connect();
    await waitFor(() => a.socket.getState() === "connected" && b.socket.getState() === "connected", "both devices to reconnect");
    await waitFor(() => a.editorText() === b.editorText(), "both editors to converge after A's offline edit");
    await waitFor(async () => (await a.serverText()) === "A offline edit", "relay to retain A's offline edit");

    expect(a.editorText()).toBe("A offline edit");
    expect(b.editorText()).toBe("A offline edit");
  });

  it("keeps both offline edits when the preserved sessions reconnect", { timeout: 30_000 }, async () => {
    const { a, b } = await setupCrdtRoomWithTwoDevices();

    a.vault.files.set(vaultPath, "");
    await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
    await a.openEditor();
    a.type("shared line");
    await waitFor(async () => (await a.serverText()) === "shared line", "relay to materialize the initial line");
    await b.openEditor();
    await waitFor(() => b.editorBound() && b.editorText() === "shared line", "B to converge before the pause");
    a.saveEditor();
    b.saveEditor();
    a.reloadEditorOnVaultWrites();
    b.reloadEditorOnVaultWrites();

    // Pause only the transport. The production Pause/Start fix keeps these exact managers and
    // editor bindings alive, then replaces the sockets around them.
    a.socket.disconnect();
    b.socket.disconnect();
    a.replace(0, "shared line".length, "A offline edit");
    b.replace(0, "shared line".length, "B offline edit");
    expect(a.editorText()).toBe("A offline edit");
    expect(b.editorText()).toBe("B offline edit");

    a.socket.connect();
    b.socket.connect();
    await waitFor(() => a.socket.getState() === "connected" && b.socket.getState() === "connected", "both devices to reconnect");
    await waitFor(() => a.editorText() === b.editorText(), "both editors to merge the offline replacements");
    await waitFor(async () => (await a.serverText()) === a.editorText(), "relay to materialize the merged text");

    expect(a.editorText()).toContain("A offline edit");
    expect(a.editorText()).toContain("B offline edit");

    const idleSent = [a.crdtMessageCount(), b.crdtMessageCount()];
    const idleReceived = [a.receivedCrdtTypes(), b.receivedCrdtTypes()];
    await new Promise((resolve) => setTimeout(resolve, 1_750));
    expect([a.crdtMessageCount(), b.crdtMessageCount()]).toEqual(idleSent);
    expect([a.receivedCrdtTypes(), b.receivedCrdtTypes()]).toEqual(idleReceived);
  });
});

describe("CRDT two-client: offline structural journal", () => {
  it("does not resurrect an open session's old path after an offline rename reconnects", { timeout: 30_000 }, async () => {
    const { app, room, a } = await setupCrdtRoomWithTwoDevices();
    const repo = (app as unknown as {
      testRepo: { getFile: (roomId: string, relativePath: string) => { id: string; crdt_epoch: number; deleted_at: string | null } | null };
    }).testRepo;

    a.vault.files.set(vaultPath, "existing note");
    await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
    await waitFor(() => repo.getFile(room.id, NOTE) !== null, "the existing note to be created");

    a.socket.disconnect();
    await a.recordOfflineRename(NOTE, "renamed.md");
    a.socket.connect();

    await waitFor(() => a.pendingOperationIds().length === 0, "the offline rename receipt to clear the journal");
    expect(repo.getFile(room.id, "renamed.md")).not.toBeNull();
    // The rename leaves a tombstone at the old path; a resurrected session would revive it.
    expect(repo.getFile(room.id, NOTE)).toMatchObject({ deleted_at: expect.any(String) });
  });

  it("preserves an existing note's document identity and epoch across offline rename and restart", { timeout: 30_000 }, async () => {
    const { app, room, a: originalA } = await setupCrdtRoomWithTwoDevices();
    let a = originalA;
    const repo = (app as unknown as {
      testRepo: { getFile: (roomId: string, relativePath: string) => { id: string; crdt_epoch: number; deleted_at: string | null } | null };
    }).testRepo;

    a.vault.files.set(vaultPath, "existing note");
    await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
    await waitFor(() => repo.getFile(room.id, NOTE) !== null, "the existing note to be created");
    const before = repo.getFile(room.id, NOTE)!;

    a.socket.disconnect();
    await a.recordOfflineRename(NOTE, "renamed.md");
    a = await a.restart();
    a.socket.connect();
    a.socket.subscribe(room.id);

    await waitFor(() => a.pendingOperationIds().length === 0, "the offline rename receipt to clear the journal");
    const after = repo.getFile(room.id, "renamed.md");
    expect(after).toMatchObject({ id: before.id, crdt_epoch: before.crdt_epoch });
    expect(repo.getFile(room.id, NOTE)).toMatchObject({ deleted_at: expect.any(String) });
  });

  it("replays an offline create/rename once after a full client restart", { timeout: 30_000 }, async () => {
    const { a: originalA, b } = await setupCrdtRoomWithTwoDevices();
    let a = originalA;

    a.socket.disconnect();
    await a.recordOfflineCreate("draft.md", "created while offline");
    await a.recordOfflineRename("draft.md", "final.md");
    const [persistedOperationId] = a.pendingOperationIds();
    expect(persistedOperationId).toBeTruthy();

    a = await a.restart();
    expect(a.pendingOperationIds()).toEqual([persistedOperationId]);
    a.socket.connect();
    a.socket.subscribe(a.room.roomId);

    await waitFor(() => a.socket.getState() === "connected", "A to reconnect");
    await waitFor(() => a.pendingOperationIds().length === 0, "the persisted operation receipt to clear the journal");
    await waitFor(async () => (await a.serverPaths()).includes("final.md"), "the relay to create the final path");
    await waitFor(async () => (await a.serverTextAt("final.md")) === "created while offline", "the relay to materialize the offline text");

    expect(await a.serverPaths()).toEqual(["final.md"]);

    const idleSent = [a.crdtMessageCount(), b.crdtMessageCount()];
    const idleReceived = [a.receivedCrdtTypes(), b.receivedCrdtTypes()];
    await new Promise((resolve) => setTimeout(resolve, 1_750));
    expect([a.crdtMessageCount(), b.crdtMessageCount()]).toEqual(idleSent);
    expect([a.receivedCrdtTypes(), b.receivedCrdtTypes()]).toEqual(idleReceived);
  });

  it("preserves final disk text when a create became ambiguous before an offline rename", { timeout: 30_000 }, async () => {
    const { a: originalA } = await setupCrdtRoomWithTwoDevices();
    let a = originalA;

    a.socket.disconnect();
    await a.recordOfflineCreate("draft.md", "content after an ambiguous create");
    a.markFirstOperationAttempted();
    await a.recordOfflineRename("draft.md", "final.md");
    expect(a.pendingOperationIds()).toHaveLength(2);

    a = await a.restart();
    a.socket.connect();
    a.socket.subscribe(a.room.roomId);

    await waitFor(() => a.pendingOperationIds().length === 0, "both persisted structural operations to receive ACKs");
    await waitFor(
      async () => (await a.serverTextAt("final.md")) === "content after an ambiguous create",
      "the final path to reconcile its local disk text"
    );
    expect(await a.serverPaths()).toEqual(["final.md"]);
  });
});

describe("CRDT two-client: unmount/remount then type", () => {
  it("does not duplicate content across a remount, and a keystroke lands exactly once", { timeout: 30_000 }, async () => {
    const { a, b } = await setupCrdtRoomWithTwoDevices();

    // A creates the note and opens it, the way the vault "create" event + editor bind do.
    a.vault.files.set(vaultPath, "");
    await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
    await a.openEditor();
    a.type("hello");
    await waitFor(() => a.editorText() === "hello", "A's own keystrokes to land");
    // A keystroke must land exactly once - "type 1, get 11" was the reported corruption.
    expect(a.editorText()).toBe("hello");
    expect(a.sessionState()).toMatchObject({ text: "hello", bound: true });
    await waitFor(async () => (await a.serverText()) === "hello", "relay to materialize the initial text");

    // B opens the same note and converges on A's text.
    await b.openEditor();
    await waitFor(() => b.sessionOpen(), "B to open its CRDT session");
    await waitFor(() => b.receivedCrdtTypes().includes("remote_crdt_update"), "B to receive A's live CRDT update");
    await waitFor(() => b.editorBound(), "B's editor to bind to its hydrated session");
    expect(b.sessionState()).toMatchObject({ text: "hello", bound: true });
    await waitFor(() => b.editorText() === "hello", "B to receive A's text");
    a.saveEditor();
    b.saveEditor();

    // Now the reported scenario: A unmounts and remounts, then types again.
    await a.remount();
    expect(a.editorText()).toBe("hello");

    const aMessagesBeforeEdit = a.crdtMessageCount();
    a.type("!");
    await waitFor(() => a.editorText() === "hello!", "A's post-remount keystroke to land");
    await waitFor(() => a.crdtMessageCount() > aMessagesBeforeEdit, "A to send its post-remount CRDT update");
    await waitFor(async () => (await a.serverText()) === "hello!", "relay to materialize A's post-remount edit");
    await waitFor(() => b.editorText() === "hello!", "B to receive A's post-remount edit");
    // Exactly one "!" - not "!!" - and no repeated copy of "hello".
    expect(a.editorText()).toBe("hello!");

    // Both devices agree, and neither holds a duplicated copy of the content.
    expect(a.editorText()).toBe(b.editorText());
    expect(a.editorText()).toBe("hello!");
  });

  it("survives remounting on both devices in turn without the note growing", { timeout: 30_000 }, async () => {
    const { a, b } = await setupCrdtRoomWithTwoDevices();

    a.vault.files.set(vaultPath, "");
    await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
    await a.openEditor();
    a.type("base");
    await waitFor(async () => (await a.serverText()) === "base", "relay to materialize the initial text");
    await b.openEditor();
    await waitFor(() => b.sessionOpen(), "B to open its CRDT session");
    await waitFor(() => b.editorBound(), "B's editor to bind to its hydrated session");
    await waitFor(() => b.editorText() === "base", "B to receive the initial text");
    a.saveEditor();
    b.saveEditor();

    // The exact cycle from the report: remount A, then remount B.
    await a.remount();
    await b.remount();

    expect(a.editorText()).toBe("base");
    expect(b.editorText()).toBe("base");
    expect(a.vault.files.get(vaultPath)).toBe("base");
    expect(b.vault.files.get(vaultPath)).toBe("base");

    const idleCounts = [a.crdtMessageCount(), b.crdtMessageCount()];
    const idleReceivedTypes = [a.receivedCrdtTypes(), b.receivedCrdtTypes()];
    await new Promise((resolve) => setTimeout(resolve, 1_750));
    expect([a.crdtMessageCount(), b.crdtMessageCount()]).toEqual(idleCounts);
    expect([a.receivedCrdtTypes(), b.receivedCrdtTypes()]).toEqual(idleReceivedTypes);
    expect(await a.serverText()).toBe("base");

    b.type("+b");
    await waitFor(() => a.editorText() === "base+b", "A to receive B's post-remount edit");
    expect(a.editorText()).toBe(b.editorText());
  });
});

// The same seam argument as the rest of this file: presence spans the relay, two sockets, two session
// managers, and two real CM6 views, and the interesting failures (ghost carets, duplicated content,
// idle chatter) only appear when all of those are real at once.
describe("CRDT two-client: live cursors", () => {
  /** Brings both devices to a converged open note - the precondition every presence test needs. */
  async function converged() {
    const fixture = await setupCrdtRoomWithTwoDevices();
    const { a, b } = fixture;
    a.vault.files.set(vaultPath, "");
    await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
    await a.openEditor();
    a.type("hello world");
    await waitFor(() => a.editorText() === "hello world", "A's text to land");
    await waitFor(async () => (await a.serverText()) === "hello world", "relay to materialize");
    await b.openEditor();
    await waitFor(() => b.editorBound(), "B's editor to bind");
    await waitFor(() => b.editorText() === "hello world", "B to converge");
    a.saveEditor();
    b.saveEditor();
    return fixture;
  }

  it("exchanges authenticated caret and selection state without changing text", { timeout: 30_000 }, async () => {
    const { a, b } = await converged();

    a.select(2, 6);
    await waitFor(() => b.remoteCaretCount() > 0, "B to render A's caret");

    // Identity is server-stamped: A never sent a display name, and B renders the authenticated one.
    expect(b.remoteCaretNames()).toEqual(["A"]);
    // Cursor traffic must never touch content, on either side or at the relay.
    expect(a.editorText()).toBe("hello world");
    expect(b.editorText()).toBe("hello world");
    expect(await a.serverText()).toBe("hello world");

    // Symmetric in the other direction.
    b.select(0, 3);
    await waitFor(() => a.remoteCaretCount() > 0, "A to render B's caret");
    expect(a.remoteCaretNames()).toEqual(["B"]);
    expect(a.editorText()).toBe("hello world");
  });

  it("coalesces a burst of selection movement into far fewer sends", { timeout: 30_000 }, async () => {
    const { a, b } = await converged();

    const before = a.presenceSentCount();
    for (let index = 0; index < 10; index += 1) {
      a.select(index % 8, (index % 8) + 1);
    }
    await waitFor(() => b.remoteCaretCount() > 0, "B to render A's caret");

    // Ten selection changes inside one 50 ms window must not become ten frames.
    expect(a.presenceSentCount() - before).toBeLessThan(10);
    expect(a.presenceSentCount()).toBeGreaterThan(before);
  });

  it("emits no presence traffic while both cursors are steady", { timeout: 30_000 }, async () => {
    const { a, b } = await converged();
    a.select(2, 6);
    b.select(1, 4);
    await waitFor(() => a.remoteCaretCount() > 0 && b.remoteCaretCount() > 0, "both carets to render");

    const counts = [a.presenceSentCount(), a.presenceReceivedCount(), b.presenceSentCount(), b.presenceReceivedCount()];
    // Longer than two 800 ms cycles, with margin. Only application-level presence frames are counted -
    // WebSocket ping/pong is deliberately excluded, since the socket keepalive is unrelated.
    await new Promise((resolve) => setTimeout(resolve, 2_500));

    expect([a.presenceSentCount(), a.presenceReceivedCount(), b.presenceSentCount(), b.presenceReceivedCount()]).toEqual(
      counts
    );
    // And the carets are still on screen - "no traffic" must not mean "expired".
    expect(a.remoteCaretCount()).toBeGreaterThan(0);
    expect(b.remoteCaretCount()).toBeGreaterThan(0);
  });

  it("leaves no ghost caret after an unmount/remount cycle", { timeout: 30_000 }, async () => {
    const { a, b } = await converged();
    a.select(2, 6);
    await waitFor(() => b.remoteCaretCount() === 1, "B to render A's caret");

    // A remount replaces A's Y.Doc and therefore its renderer key. Without the retraction in
    // teardownSession, B would keep the old caret alongside the new one.
    await a.remount();
    await waitFor(() => b.remoteCaretCount() === 0, "B to drop A's retired caret");

    await waitFor(() => a.editorBound(), "A's editor to rebind after remount");
    a.select(3, 7);
    await waitFor(() => b.remoteCaretCount() === 1, "B to render A's new caret");

    // Exactly one caret, and content is untouched by any of it.
    expect(b.remoteCaretCount()).toBe(1);
    expect(b.remoteCaretNames()).toEqual(["A"]);
    expect(a.editorText()).toBe("hello world");
    expect(b.editorText()).toBe("hello world");
    expect(await a.serverText()).toBe("hello world");
  });

  it("keeps one caret when a second pane closes and clears it after the last", { timeout: 30_000 }, async () => {
    const { a, b } = await converged();
    b.select(1, 4);
    await waitFor(() => a.remoteCaretCount() === 1, "A to render B's caret");

    const second = await a.openSecondPane();
    a.select(2, 6);
    await waitFor(() => b.remoteCaretCount() === 1, "B to render A's caret from the first pane");

    // A freshly bound pane starts empty and only computes remote decorations on a later update pass, so
    // the caret shows up when the peer next moves - which is also how it behaves in Obsidian.
    b.select(5, 9);
    await waitFor(
      () => second.dom.querySelectorAll(".cm-ySelectionCaret").length === 1,
      "second pane to render B's caret"
    );
    // Both panes render it: they share one presence store behind two facades.
    expect(a.remoteCaretCount()).toBe(1);

    await a.closeSecondPane();
    // One pane is still open on the note, so A's presence survives.
    expect(b.remoteCaretCount()).toBe(1);

    await a.controller.syncOpenViews([]);
    await waitFor(() => b.remoteCaretCount() === 0, "B to drop A's caret after the last pane closes");
  });

  it("clears a peer's caret when its socket drops", { timeout: 30_000 }, async () => {
    const { a, b } = await converged();
    a.select(2, 6);
    await waitFor(() => b.remoteCaretCount() === 1, "B to render A's caret");

    a.socket.disconnect();

    // The relay owns disconnect cleanup - B does not wait for an Awareness timeout.
    await waitFor(() => b.remoteCaretCount() === 0, "B to drop the disconnected peer's caret");
    expect(b.editorText()).toBe("hello world");
  });

  it("preserves exactly-once bidirectional typing while cursors are active", { timeout: 30_000 }, async () => {
    const { a, b } = await converged();
    a.select(2, 6);
    b.select(1, 4);
    await waitFor(() => a.remoteCaretCount() > 0 && b.remoteCaretCount() > 0, "both carets to render");

    a.type("!");
    await waitFor(() => b.editorText() === "hello world!", "B to receive A's keystroke");
    b.type("?");
    await waitFor(() => a.editorText() === "hello world!?", "A to receive B's keystroke");

    // The original no-duplication invariant, still intact with presence in the loop.
    expect(a.editorText()).toBe("hello world!?");
    expect(b.editorText()).toBe("hello world!?");
    await waitFor(async () => (await a.serverText()) === "hello world!?", "relay to materialize both edits");
  });

  it("moves presence to the new path on rename without leaving a stale caret", { timeout: 30_000 }, async () => {
    const { a, b } = await converged();
    b.select(1, 4);
    await waitFor(() => a.remoteCaretCount() === 1, "A to render B's caret");

    // Obsidian renames the file itself before the watcher fires, so the vault move comes first.
    await a.vault.rename(vaultPath, `${MOUNT}/renamed.md`);
    await a.crdt.renameSession(a.room.roomId, NOTE, "renamed.md");

    // The relay clears the old path's entries as part of the rename, so B's caret for the old path
    // comes down rather than showing at two paths at once.
    await waitFor(() => a.remoteCaretCount() === 0, "A to drop the old-path caret");
    expect(a.editorText()).toBe("hello world");
    expect(await b.serverText().catch(() => "missing")).toBe("missing");
  });

  it("applies a selection-based format once while both cursors are live", { timeout: 30_000 }, async () => {
    const { a, b } = await converged();

    // Both peers have a live caret, and B's selection overlaps the range A is about to rewrite - the
    // case where a naive cursor implementation would either double-apply the edit or leave B's caret
    // pointing into text that no longer exists.
    b.select(0, 5);
    a.select(6, 11);
    await waitFor(() => a.remoteCaretCount() > 0 && b.remoteCaretCount() > 0, "both carets to render");

    a.boldSelection();

    // Applied exactly once, on both sides and at the relay - "bold" is a replace, so a duplicated
    // transaction would show as `**world****world**` rather than a longer note.
    await waitFor(() => b.editorText() === "hello **world**", "B to receive the formatted text");
    expect(a.editorText()).toBe("hello **world**");
    await waitFor(async () => (await a.serverText()) === "hello **world**", "relay to materialize the format");

    // B's caret survives the rewrite (relative positions adjust) and typing still lands once.
    b.type("!");
    await waitFor(() => a.editorText() === "hello **world**!", "A to receive B's keystroke after the format");
    expect(b.editorText()).toBe("hello **world**!");
  });
});


describe("portable CRDT two-client identity", () => {
  it("keeps one document across aliases and a case-only rename on insensitive vaults", { timeout: 30_000 }, async () => {
    const { app, room, a, b } = await setupCrdtRoomWithTwoDevices();
    a.vault.caseInsensitive = b.vault.caseInsensitive = true;
    await a.vault.write(`${MOUNT}/Café.md`, "portable text");
    const original = await a.crdt.ensureSession(room.id, "Café.md", { brandNewNote: true });
    await original.initialSync;
    await waitFor(() => b.crdt.isSessionOpen(room.id, "Café.md"), "peer CRDT session");
    const alias = await b.crdt.ensureSession(room.id, "cafe\u0301.MD");
    await alias.initialSync;
    expect(alias.relativePath).toBe("Café.md");
    expect(alias.ytext.toString()).toBe("portable text");
    const repo = (app as unknown as { testRepo: { getFile(roomId: string, relativePath: string): { id: string } | null } }).testRepo;
    const identity = repo.getFile(room.id, "Café.md")!.id;
    await a.vault.rename(`${MOUNT}/Café.md`, `${MOUNT}/café.md`);
    await a.crdt.renameSession(room.id, "Café.md", "café.md");
    await waitFor(() => [...b.vault.files.keys()].includes(`${MOUNT}/café.md`), "peer's physical case-only rename");
    expect(a.crdt.isSessionOpen(room.id, "CAFÉ.MD")).toBe(true);
    expect(repo.getFile(room.id, "cafe\u0301.MD")!.id).toBe(identity);
    alias.ytext.insert(alias.ytext.length, " from peer");
    await waitFor(() => original.ytext.toString() === "portable text from peer", "post-rename text convergence");
    expect([...b.vault.files.keys()].filter((path) => portablePathKey(path) === portablePathKey(`${MOUNT}/Café.md`))).toEqual([`${MOUNT}/café.md`]);
  });
});
