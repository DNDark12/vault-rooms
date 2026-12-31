import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { DataAdapter } from "obsidian";
import * as Y from "yjs";
import type { SyncClientMessage, SyncServerMessage } from "@vault-rooms/protocol";
import { CRDT_TEXT_KEY } from "vault-rooms-relay/embedded-core";
import { CrdtDocStore } from "./crdtDocStore.js";
import { reconcileYTextWithDiskText } from "./crdtReconcile.js";
import { CrdtRejectedError, CrdtSessionManager, type CrdtSession, type CrdtSessionManagerDeps } from "./crdtSession.js";

(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

/** Minimal in-memory DataAdapter stand-in, same pattern as crdtDocStore.test.ts. */
class FakeDataAdapter {
  readonly store = new Map<string, ArrayBuffer>();
  readonly folders = new Set<string>();

  async exists(path: string): Promise<boolean> {
    return this.store.has(path) || this.folders.has(path);
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const data = this.store.get(path);
    if (!data) throw new Error(`Missing file: ${path}`);
    return data.slice(0);
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.store.set(path, data.slice(0));
  }

  async mkdir(path: string): Promise<void> {
    this.folders.add(path);
  }

  async remove(path: string): Promise<void> {
    this.store.delete(path);
  }

  async rename(from: string, to: string): Promise<void> {
    const data = this.store.get(from);
    if (!data) throw new Error(`Missing file: ${from}`);
    if (this.store.has(to)) throw new Error("Destination file already exists!");
    this.store.set(to, data);
    this.store.delete(from);
  }

  async rmdir(path: string): Promise<void> {
    this.folders.delete(path);
  }

  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    const prefix = `${path}/`;
    return { files: [...this.store.keys()].filter((key) => key.startsWith(prefix)), folders: [] };
  }
}

function makeDocStore(adapter = new FakeDataAdapter()): CrdtDocStore {
  return new CrdtDocStore(adapter as unknown as DataAdapter, "vault-rooms/crdt");
}

type Harness = {
  manager: CrdtSessionManager;
  sent: SyncClientMessage[];
  disk: Map<string, string>;
  writes: Array<{ roomId: string; relativePath: string; text: string }>;
  renames: Array<{ roomId: string; oldRelativePath: string; newRelativePath: string }>;
};

function createHarness(overrides: Partial<CrdtSessionManagerDeps> = {}, docStore = makeDocStore()): Harness {
  const sent: SyncClientMessage[] = [];
  const disk = new Map<string, string>();
  const writes: Array<{ roomId: string; relativePath: string; text: string }> = [];
  const renames: Array<{ roomId: string; oldRelativePath: string; newRelativePath: string }> = [];
  let counter = 0;
  const manager = new CrdtSessionManager({
    // Returns true: the harness's socket is always "open". A test that needs the dropped-send path
    // overrides `send` explicitly.
    send: (message) => {
      sent.push(message);
      return true;
    },
    docStore,
    isRoomCrdtEnabled: () => true,
    readDiskText: async (roomId, relativePath) => disk.get(`${roomId}/${relativePath}`) ?? null,
    writeDiskText: async (roomId, relativePath, text) => {
      writes.push({ roomId, relativePath, text });
      disk.set(`${roomId}/${relativePath}`, text);
    },
    renameDiskFile: async (roomId, oldRelativePath, newRelativePath) => {
      renames.push({ roomId, oldRelativePath, newRelativePath });
      const key = `${roomId}/${oldRelativePath}`;
      const content = disk.get(key);
      if (content === undefined) return false;
      disk.delete(key);
      disk.set(`${roomId}/${newRelativePath}`, content);
      return true;
    },
    createRequestId: () => `req_${++counter}`,
    ...overrides
  });
  return { manager, sent, disk, writes, renames };
}

function ack(harness: Harness, message: SyncServerMessage): Promise<void> {
  return harness.manager.handleServerMessage(message);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/**
 * Opens a session for a path the server does *not* already have a document for, so its on-disk text
 * seeds the fresh document. Since the seventeenth hardware-testing round the client only seeds when the
 * server answers `crdt_created` with `adopted: false` - a document the server already holds gets its
 * content from the handshake instead, because seeding on top of that is what duplicated notes on every
 * remount. Tests that just need "a session whose doc contains the disk text" go through this helper
 * rather than pre-seeding an epoch via `handleRoomSnapshot` (which now means "the server already has
 * this document" and therefore correctly does not seed).
 */
async function openFreshlyCreatedSession(harness: Harness, roomId: string, relativePath: string, epoch = 0) {
  const opening = harness.manager.ensureSession(roomId, relativePath, { brandNewNote: true });
  await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
  const createMessage = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;
  await ack(harness, {
    type: "crdt_created",
    requestId: createMessage.requestId,
    roomId,
    relativePath,
    documentId: "file_test",
    epoch,
    adopted: false
  });
  return opening;
}

/** Answers the note's first handshake with an empty document. */
async function finishHandshake(harness: Harness, session: CrdtSession): Promise<void> {
  const { roomId, relativePath, epoch } = session;
  const step1 = harness.sent.find((message) => message.type === "crdt_sync_step1" && message.relativePath === relativePath) as Extract<SyncClientMessage, { type: "crdt_sync_step1" }>;
  await ack(harness, {
    type: "crdt_sync_step2", requestId: step1.requestId, roomId, relativePath, epoch, update: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())).toString("base64")
  });
}

describe("CrdtSessionManager - first create", () => {
  it("forces a receipt-backed create with its stable operationId even when reconnect snapshot knows that path", async () => {
    const harness = createHarness({ isPathProtectedByJournal: (_roomId, relativePath) => relativePath === "Offline.md" });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Offline.md", crdtEpoch: 3 }]);
    await expect(harness.manager.ensureSessionIfKnown("room_1", "Offline.md")).resolves.toBeUndefined();

    const opening = harness.manager.ensureSession("room_1", "Offline.md", {
      brandNewNote: true,
      operationId: "op_offline_create"
    });
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
    const createMessage = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;
    expect(createMessage.operationId).toBe("op_offline_create");
    await ack(harness, {
      type: "crdt_created",
      requestId: createMessage.requestId,
      roomId: "room_1",
      relativePath: "Offline.md",
      documentId: "file_1",
      epoch: 3,
      adopted: false
    });
    await opening;
  });

  it("sends crdt_create when no epoch is known yet, and resolves ensureSession once crdt_created arrives", async () => {
    const harness = createHarness();
    const sessionPromise = harness.manager.ensureSession("room_1", "Board.md");

    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
    const createMessage = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;
    await ack(harness, { type: "crdt_created", requestId: createMessage.requestId, roomId: "room_1", relativePath: "Board.md", documentId: "file_1", epoch: 0 });

    const session = await sessionPromise;
    expect(session.epoch).toBe(0);
  });

  it("rejects a receipt-backed create with the server code intact", async () => {
    const harness = createHarness();
    const opening = harness.manager.ensureSession("room_1", "Taken.md", {
      brandNewNote: true,
      operationId: "op_taken"
    });
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
    const createMessage = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;

    await ack(harness, {
      type: "crdt_rejected",
      requestId: createMessage.requestId,
      roomId: "room_1",
      relativePath: "Taken.md",
      code: "FILE_EXISTS",
      message: "A file already exists at this path."
    });

    await expect(opening).rejects.toEqual(expect.objectContaining<CrdtRejectedError>({
      name: "CrdtRejectedError",
      code: "FILE_EXISTS",
      message: "A file already exists at this path."
    }));
  });

  it("preserves the adopt flag on receipt lookup after a mode change", async () => {
    const harness = createHarness({ isRoomCrdtEnabled: () => false });
    const result = harness.manager.resolveCreateOperation("room_1", "Held.md", "op_old", true);
    const sent = harness.sent.find((message) => message.type === "crdt_create")!;
    await ack(harness, {
      type: "crdt_created", requestId: sent.requestId, roomId: "room_1", relativePath: "Held.md",
      documentId: "file_old", epoch: 0, adopted: true
    });
    await result;
    expect(sent).toMatchObject({ operationId: "op_old", adoptIfExists: true });
  });

  it("resolves structural receipts without opening a CRDT session after room mode changed", async () => {
    const harness = createHarness({ isRoomCrdtEnabled: () => false });
    const resolver = harness.manager as unknown as {
      resolveCreateOperation: (roomId: string, relativePath: string, operationId: string) => Promise<{ relativePath: string }>;
      resolveRenameOperation: (roomId: string, oldRelativePath: string, relativePath: string, operationId: string) => Promise<{ relativePath: string }>;
    };

    const create = resolver.resolveCreateOperation("room_1", "Created.md", "op_create");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
    const createMessage = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;
    await ack(harness, {
      type: "crdt_created",
      requestId: createMessage.requestId,
      roomId: "room_1",
      relativePath: "Created.md",
      documentId: "file_1",
      epoch: 0,
      adopted: false
    });
    await expect(create).resolves.toEqual({ relativePath: "Created.md" });

    const rename = resolver.resolveRenameOperation("room_1", "Created.md", "Renamed.md", "op_rename");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    const renameMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    await ack(harness, {
      type: "crdt_renamed",
      requestId: renameMessage.requestId,
      roomId: "room_1",
      oldRelativePath: "Created.md",
      relativePath: "Renamed.md",
      epoch: 0
    });
    await expect(rename).resolves.toEqual({ relativePath: "Renamed.md" });
    expect(harness.manager.isSessionOpen("room_1", "Created.md")).toBe(false);
    expect(harness.manager.isSessionOpen("room_1", "Renamed.md")).toBe(false);
  });

  it("throws for a path/room that is not CRDT-eligible", async () => {
    const harness = createHarness({ isRoomCrdtEnabled: () => false });
    await expect(harness.manager.ensureSession("room_1", "Board.md")).rejects.toThrow();
  });

  // Thirteenth hardware-testing round (2026-07-24): edits took ~3s to appear on the other device (or
  // arrived in a lump when the editor lost focus). A live remote_crdt_update was silently dropped when
  // no session existed for the path, so the receiving device had to wait for the server's *debounced*
  // materialize to arrive as a remote_file_change instead. Live receipt must not depend on the
  // editor-binding pass having run first.
  it("opens a session on a live remote_crdt_update for a path it has none for, instead of dropping it", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 2 }]);
    expect(harness.manager.isSessionOpen("room_1", "note.md")).toBe(false);

    const doc = new Y.Doc();
    doc.getText(CRDT_TEXT_KEY).insert(0, "typed on the other device a moment ago");
    await ack(harness, {
      type: "remote_crdt_update",
      roomId: "room_1",
      relativePath: "note.md",
      epoch: 2,
      update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
      updatedBy: { userId: "user_2", displayName: "Teammate" }
    });

    // The session is opened (and its handshake will pull in what this update carried) rather than the
    // update being discarded and the device left waiting on the materialize debounce.
    await vi.waitFor(() => expect(harness.manager.isSessionOpen("room_1", "note.md")).toBe(true));
    const session = await harness.manager.ensureSession("room_1", "note.md");
    expect(session.epoch).toBe(2);
    expect(session.ytext.toString()).toBe("typed on the other device a moment ago");
    // No crdt_create either - the epoch was already known from the room snapshot.
    expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(false);
  });

  it("does not reopen a note this device deleted until its delete settles, so a teammate's edit cannot write it back", async () => {
    let deletePending = true;
    const harness = createHarness({ isLocalDeletePending: (_roomId, relativePath) => deletePending && relativePath === "note.md" });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 2 }]);
    const doc = new Y.Doc();
    doc.getText(CRDT_TEXT_KEY).insert(0, "typed on the other device a moment ago");
    const edit = {
      type: "remote_crdt_update" as const,
      roomId: "room_1",
      relativePath: "note.md",
      epoch: 2,
      update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
      updatedBy: { userId: "user_2", displayName: "Teammate" }
    };

    await ack(harness, edit);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.manager.isSessionOpen("room_1", "note.md")).toBe(false);
    expect(harness.sent).toEqual([]);

    // The relay refused the delete and tracking was dropped: the shared note comes back as usual.
    deletePending = false;
    await ack(harness, edit);
    await vi.waitFor(() => expect(harness.manager.isSessionOpen("room_1", "note.md")).toBe(true));
  });

  // Ninth hardware-testing round (2026-07-24): breaking the receive->create feedback loop. Applying an
  // announce/materialize writes the file to disk, which fires this device's own watcher "create" and
  // calls ensureSession. Without a known epoch that issued a crdt_create for a path the server already
  // had a document at; once collisions auto-renamed instead of failing, every such collision produced
  // a new suffixed name that was announced back, escalating forever between the two devices.
  it("adopts an announced document instead of creating one, after registerKnownEpoch", async () => {
    const harness = createHarness();
    harness.disk.set("room_1/announced.md", "content the peer sent us");

    // Exactly what syncWsClient does on a remote_file_change carrying crdtEpoch.
    harness.manager.registerKnownEpoch("room_1", "announced.md", 3);

    const session = await harness.manager.ensureSession("room_1", "announced.md");

    // No crdt_create at all - the epoch was already known, so this adopts the existing document.
    expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(false);
    expect(session.epoch).toBe(3);
  });

  it.each([
    ["Live.md", "live.md"],
    ["Café.md", "Cafe\u0301.md"]
  ])("keeps an editor alias %s → %s from undoing a pending portable rename", async (oldPath, newPath) => {
    const reassigned = vi.fn();
    const harness = createHarness({ onPathReassigned: reassigned });
    harness.disk.set(`room_1/${oldPath}`, "unique editor text");
    const session = await openFreshlyCreatedSession(harness, "room_1", oldPath, 3);
    harness.manager.bindToEditor("room_1", oldPath);
    // Obsidian moves the active pane before the vault rename event reaches the journal.
    // The portable key already has this session, whose spelling is still the old server name.
    harness.disk.delete(`room_1/${oldPath}`);
    harness.disk.set(`room_1/${newPath}`, "unique editor text");
    expect(await harness.manager.ensureSession("room_1", newPath)).toBe(session);
    expect(harness.renames).toEqual([]);
    expect(reassigned).not.toHaveBeenCalled();

    const renaming = harness.manager.renameSession("room_1", oldPath, newPath);
    await vi.waitFor(() => expect(harness.sent.some(message => message.type === "crdt_rename")).toBe(true));
    const request = harness.sent.find(message => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    await ack(harness, { type: "crdt_renamed", requestId: request.requestId, roomId: "room_1", oldRelativePath: oldPath, relativePath: newPath, epoch: 3 });
    await expect(renaming).resolves.toEqual({ relativePath: newPath });
    expect(session.relativePath).toBe(newPath);
    expect(session.ytext.toString()).toBe("unique editor text");
    expect(harness.disk.get(`room_1/${newPath}`)).toBe("unique editor text");
    expect(harness.renames).toEqual([]);
    await harness.manager.dispose();
  });

  it("adopts the stored spelling of a portable alias without reporting a different-file collision", async () => {
    const reassigned = vi.fn();
    const harness = createHarness({ onPathReassigned: reassigned });
    harness.manager.registerKnownEpoch("room_1", "Live.md", 3);
    const session = await harness.manager.ensureSession("room_1", "live.md");
    expect(session.relativePath).toBe("Live.md");
    expect(harness.renames).toEqual([]);
    expect(reassigned).not.toHaveBeenCalled();
    await harness.manager.dispose();
  });

  // Tenth hardware-testing round (2026-07-24): the WS log showed an endless
  // crdt_update -> crdt_rejected stream while the note refused to sync. A rejection with no
  // currentEpoch (NOT_FOUND: no document at this path at all) had no recovery, so the session kept
  // pushing updates the server kept refusing and the edits were stranded forever.
  it("re-establishes the document when the server reports NOT_FOUND for a path it is pushing to", async () => {
    const harness = createHarness();
    harness.disk.set("room_1/note.md", "text the user typed and must not lose");
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 4 }]);
    await harness.manager.ensureSession("room_1", "note.md");
    harness.sent.length = 0;

    // The server says there is no document here (and offers no newer epoch to move to).
    await ack(harness, {
      type: "crdt_rejected",
      roomId: "room_1",
      relativePath: "note.md",
      code: "NOT_FOUND",
      message: "No CRDT document exists at this path yet - send crdt_create first."
    });

    // Recovery re-establishes it rather than leaving the session pushing into the void.
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
    const created = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;
    expect(created).toMatchObject({ roomId: "room_1", relativePath: "note.md" });
    await ack(harness, { type: "crdt_created", requestId: created.requestId, roomId: "room_1", relativePath: "note.md", documentId: "file_9", epoch: 5 });

    // The user's on-disk text is what seeds the re-established document, so nothing is lost.
    const session = await harness.manager.ensureSession("room_1", "note.md");
    expect(session.epoch).toBe(5);
    expect(session.ytext.toString()).toBe("text the user typed and must not lose");
  });

  it("registerKnownEpoch never downgrades a newer epoch and never disturbs an open session", async () => {
    const harness = createHarness();
    harness.manager.registerKnownEpoch("room_1", "note.md", 5);
    harness.manager.registerKnownEpoch("room_1", "note.md", 2);
    const session = await harness.manager.ensureSession("room_1", "note.md");
    expect(session.epoch).toBe(5);

    // A late announce for a path this device already has open must not disturb it.
    harness.manager.registerKnownEpoch("room_1", "note.md", 9);
    expect(await harness.manager.ensureSession("room_1", "note.md")).toBe(session);
    expect(session.epoch).toBe(5);
  });

  // Seventh hardware-testing round (2026-07-24): every new Obsidian note starts with the same default
  // name, so two devices creating one collide constantly. The first creator keeps the name; this
  // device is told its note was filed under a different path, and must move its local file to match
  // so the file the user sees and the document being synced are the same thing.
  it.each(["Untitled (B).md", "Untitled.md"])("leaves the file alone that took the name of a new note before the relay called it %s", async (assigned) => {
    const onPathReassigned = vi.fn();
    const harness = createHarness({ onPathReassigned });
    harness.disk.set("room_1/Untitled.md", "mine\n");
    let isAway = false;
    const opening = harness.manager.ensureSession("room_1", "Untitled.md", { brandNewNote: true, isFileAway: () => isAway });
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
    isAway = true;
    harness.disk.set("room_1/Untitled.md", "another\n");
    const { requestId } = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;
    await ack(harness, { type: "crdt_created", requestId, roomId: "room_1", relativePath: assigned, documentId: "file_1", epoch: 0, adopted: false });
    const session = await opening;
    expect([session.relativePath, session.ytext.toJSON()]).toEqual([assigned, ""]);
    expect([...harness.disk]).toEqual([["room_1/Untitled.md", "another\n"]]);
    expect(onPathReassigned).not.toHaveBeenCalled();
  });

  it("writes a note that a teammate renamed when its own file was renamed before the two were compared", async () => {
    let queued = false;
    const harness = createHarness({
      isPathProtectedByJournal: (_roomId, relativePath) => queued && relativePath === "Old.md",
      renameDiskFile: async (_roomId, _oldRelativePath, _newRelativePath, options) => {
        harness.disk.set("room_1/Mine.md", harness.disk.get("room_1/Old.md")!);
        harness.disk.set("room_1/Old.md", "another\n");
        queued = true;
        expect(options).toMatchObject({ replaces: true });
        return options?.isCurrent?.() !== false;
      }
    });
    harness.disk.set("room_1/Old.md", "");
    harness.manager.registerKnownEpoch("room_1", "Old.md", 0);
    await harness.manager.ensureSession("room_1", "Old.md");
    await ack(harness, { type: "remote_crdt_rename", roomId: "room_1", oldRelativePath: "Old.md", relativePath: "New.md", epoch: 0, renamedBy: { userId: "u", displayName: "A" } });
    const relay = new Y.Doc();
    relay.getText("content").insert(0, "text\n");
    const step1 = harness.sent.find((message) => message.type === "crdt_sync_step1" && message.relativePath === "New.md") as Extract<SyncClientMessage, { type: "crdt_sync_step1" }>;
    await ack(harness, {
      type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "New.md", epoch: 0, update: Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64")
    });
    await vi.waitFor(() => expect(harness.disk.get("room_1/New.md")).toBe("text\n"), 3_000);
    expect([harness.disk.get("room_1/Old.md"), harness.disk.get("room_1/Mine.md")]).toEqual(["another\n", ""]);
  });

  it("tells the last text of a deleted note, also when the relay has not confirmed it", async () => {
    const onTextShared = vi.fn();
    const harness = createHarness({ onTextShared });
    harness.disk.set("room_1/Plan.md", "");
    harness.manager.registerKnownEpoch("room_1", "Plan.md", 0);
    const session = await harness.manager.ensureSession("room_1", "Plan.md");
    session.ytext.insert(0, "offline\n");
    session.unsent = true;
    harness.manager.onDisconnected();
    const sha256 = createHash("sha256").update("offline\n").digest("hex");
    await vi.waitFor(() => expect(onTextShared).toHaveBeenLastCalledWith("room_1", "Plan.md", sha256, false, false));
    await harness.manager.forgetLocalDelete("room_1", "Plan.md");
    expect(onTextShared).toHaveBeenLastCalledWith("room_1", "Plan.md", sha256, false, true);
  });

  it("moves the file of a note that a teammate renamed while the relay may give its old name to a new note", async () => {
    const harness = createHarness({
      isPathProtectedByJournal: (_roomId, relativePath) => relativePath === "Untitled (B).md",
      isPathQueued: () => false,
      renameDiskFile: async (_roomId, oldRelativePath, newRelativePath, options) => {
        if (options?.isCurrent?.() === false) return false;
        harness.disk.set(`room_1/${newRelativePath}`, harness.disk.get(`room_1/${oldRelativePath}`)!);
        harness.disk.delete(`room_1/${oldRelativePath}`);
        return true;
      }
    });
    harness.disk.set("room_1/Untitled (B).md", "text\n");
    harness.manager.registerKnownEpoch("room_1", "Untitled (B).md", 0);
    await ack(harness, { type: "remote_crdt_rename", roomId: "room_1", oldRelativePath: "Untitled (B).md", relativePath: "Plan.md", epoch: 0, renamedBy: { userId: "u", displayName: "A" } });
    expect([...harness.disk]).toEqual([["room_1/Plan.md", "text\n"]]);
  });

  it.each([true, false])("never opens a new note with the text of the file that has the name given to it (a free name: %s)", async (isFree) => {
    const onPathReassigned = vi.fn();
    const onSessionOpened = vi.fn();
    const harness = createHarness({ onPathReassigned, onSessionOpened, renameDiskFile: async () => false });
    harness.disk.set("room_1/Untitled.md", "mine\n");
    harness.disk.set("room_1/Untitled (B).md", "another\n");
    const moveToFreeName = vi.fn(async () => isFree ? "Untitled (B) 2.md" : undefined);
    const opening = harness.manager.ensureSession("room_1", "Untitled.md", { brandNewNote: true, isFileAway: () => false, moveToFreeName });
    const failure = opening.then(() => undefined, (error: Error) => error.message);
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
    const { requestId } = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;
    await ack(harness, { type: "crdt_created", requestId, roomId: "room_1", relativePath: "Untitled (B).md", documentId: "file_1", epoch: 0, adopted: false });
    if (isFree) {
      expect((await opening).ytext.toJSON()).toBe("");
      expect(onPathReassigned).toHaveBeenCalledExactlyOnceWith("room_1", "Untitled.md", "Untitled (B) 2.md");
    } else {
      expect(await failure).toMatch(/another file has it/);
      expect(harness.manager.isSessionOpen("room_1", "Untitled (B).md")).toBe(false);
    }
    expect(moveToFreeName).toHaveBeenCalledExactlyOnceWith("Untitled (B).md");
    // An editor that shows the other file would attach to this note.
    expect(onSessionOpened).not.toHaveBeenCalled();
  });

  it("adopts a server-assigned path when the requested name was already taken, moving the local file", async () => {
    const reassignments: Array<{ requested: string; assigned: string }> = [];
    const harness = createHarness({
      onPathReassigned: (_roomId, requested, assigned) => reassignments.push({ requested, assigned })
    });
    harness.disk.set("room_1/Untitled.md", "my brand-new note");

    const sessionPromise = harness.manager.ensureSession("room_1", "Untitled.md");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
    const createMessage = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;
    expect(createMessage).toMatchObject({ relativePath: "Untitled.md" });

    await ack(harness, {
      type: "crdt_created",
      requestId: createMessage.requestId,
      roomId: "room_1",
      relativePath: "Untitled (B laptop).md",
      documentId: "file_2",
      epoch: 0
    });
    const session = await sessionPromise;

    // The session lives at the assigned path, the vault file moved there with its content, and the
    // user was told why their note is now called something else.
    expect(session.relativePath).toBe("Untitled (B laptop).md");
    expect(harness.manager.isSessionOpen("room_1", "Untitled (B laptop).md")).toBe(true);
    expect(harness.manager.isSessionOpen("room_1", "Untitled.md")).toBe(false);
    expect(harness.renames).toContainEqual({ roomId: "room_1", oldRelativePath: "Untitled.md", newRelativePath: "Untitled (B laptop).md" });
    expect(harness.disk.get("room_1/Untitled (B laptop).md")).toBe("my brand-new note");
    expect(harness.disk.has("room_1/Untitled.md")).toBe(false);
    expect(reassignments).toEqual([{ requested: "Untitled.md", assigned: "Untitled (B laptop).md" }]);

    // A later edit forwards under the assigned path, not the one originally requested.
    harness.sent.length = 0;
    session.doc.transact(() => session.ytext.insert(0, "!"), null);
    const update = harness.sent.find((message) => message.type === "crdt_update") as Extract<SyncClientMessage, { type: "crdt_update" }>;
    expect(update).toMatchObject({ relativePath: "Untitled (B laptop).md" });
  });
});

describe("CrdtSessionManager - persistence across a simulated restart", () => {
  it("does not duplicate content when disk is unchanged after reload", async () => {
    const adapter = new FakeDataAdapter();
    const docStore = makeDocStore(adapter);
    const harness = createHarness({}, docStore);
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    harness.disk.set("room_1/Board.md", "hello world");
    const relay = new Y.Doc();
    relay.getText("content").insert(0, "hello world");
    const answer = async ({ sent, manager }: Harness) => {
      const step1 = sent.find((message) => message.type === "crdt_sync_step1") as Extract<SyncClientMessage, { type: "crdt_sync_step1" }>;
      await manager.handleServerMessage({
        type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "Board.md", epoch: 0,
        update: Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64")
      });
    };

    const session = await harness.manager.ensureSession("room_1", "Board.md");
    await answer(harness);
    // Simulate a local edit (the editor binding would normally produce this via yCollab).
    session.doc.transact(() => session.ytext.insert(session.ytext.length, "!"), null);
    // Force the debounced persist to run synchronously for the test.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await docStore.save("room_1", "Board.md", 0, Y.encodeStateAsUpdate(session.doc));

    harness.manager.dispose();

    // "Restart": a fresh manager instance, same docStore/disk content.
    const restarted = createHarness({}, docStore);
    restarted.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    restarted.disk.set("room_1/Board.md", "hello world!");
    const restartedSession = await restarted.manager.ensureSession("room_1", "Board.md");

    expect(restartedSession.ytext.toString()).toBe("hello world!");
    await answer(restarted);
    expect(restartedSession.ytext.toString()).toBe("hello world!");
    expect(restarted.disk.get("room_1/Board.md")).toBe("hello world!");
  });
});

describe("CrdtSessionManager - bidirectional handshake and outbound recovery", () => {
  it("answers a server-initiated step1 with a step2 carrying an edit made before the handshake started", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    session.doc.transact(() => session.ytext.insert(0, "local edit"), null);

    // Server independently asks what the client has beyond its own (empty) state vector.
    const emptyServerSv = Y.encodeStateVector(new Y.Doc());
    await ack(harness, {
      type: "crdt_sync_step1",
      roomId: "room_1",
      relativePath: "Board.md",
      epoch: 0,
      stateVector: Buffer.from(emptyServerSv).toString("base64")
    });

    const reply = harness.sent.find((message) => message.type === "crdt_sync_step2") as Extract<SyncClientMessage, { type: "crdt_sync_step2" }>;
    expect(reply).toBeDefined();
    const appliedDoc = new Y.Doc();
    Y.applyUpdate(appliedDoc, Buffer.from(reply.update, "base64"));
    expect(appliedDoc.getText(CRDT_TEXT_KEY).toString()).toBe("local edit");
  });

  it("re-runs the handshake (outbound recovery) when the connection reconnects", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "Board.md");
    harness.sent.length = 0;

    harness.manager.onConnected();

    expect(harness.sent.some((message) => message.type === "crdt_sync_step1")).toBe(true);
  });

  it("sends edits made while a room blocked the note once it is unblocked, without a reconnect", async () => {
    let blocked = false;
    const harness = createHarness({ isPathBlocked: (_roomId, relativePath) => blocked && relativePath === "Board.md" });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }, { relativePath: "Other.md", crdtEpoch: 0 }]);
    harness.disk.set("room_1/Other.md", "");
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    await harness.manager.ensureSession("room_1", "Other.md");
    harness.manager.bindToEditor("room_1", "Board.md");
    blocked = true;
    harness.sent.length = 0;
    session.doc.transact(() => session.ytext.insert(0, "typed while blocked"), null);
    expect(harness.sent.some((message) => message.type === "crdt_update")).toBe(false);
    // Still blocked: nothing to resume.
    await harness.manager.resumeRoom("room_1");
    expect(harness.sent.filter((message) => message.type === "crdt_sync_step1").map((message) => message.relativePath)).toEqual(["Other.md"]);

    blocked = false;
    harness.sent.length = 0;
    await harness.manager.resumeRoom("room_1");
    await harness.manager.resumeRoom("room_2");
    expect(harness.sent.filter((message) => message.type === "crdt_sync_step1").map((message) => message.relativePath).sort()).toEqual(["Board.md", "Other.md"]);
    await ack(harness, {
      type: "crdt_sync_step1", roomId: "room_1", relativePath: "Board.md", epoch: 0,
      stateVector: Buffer.from(Y.encodeStateVector(new Y.Doc())).toString("base64")
    });
    const reply = harness.sent.find((message) => message.type === "crdt_sync_step2") as Extract<SyncClientMessage, { type: "crdt_sync_step2" }>;
    const relay = new Y.Doc();
    Y.applyUpdate(relay, Buffer.from(reply.update, "base64"));
    expect(relay.getText(CRDT_TEXT_KEY).toString()).toBe("typed while blocked");
  });

  it.each([false, true])("keeps a disk edit made while blocked when the handshake brings a missed remote edit (live update during resume: %s)", async (liveUpdate) => {
    let blocked = false;
    const harness = createHarness({ isPathBlocked: () => blocked });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    harness.disk.set("room_1/Board.md", "");
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    session.doc.transact(() => session.ytext.insert(0, "base"), null);
    harness.disk.set("room_1/Board.md", "base");
    const relay = new Y.Doc();
    Y.applyUpdate(relay, Y.encodeStateAsUpdate(session.doc));
    const initialStep1 = harness.sent.find((message) => message.type === "crdt_sync_step1") as Extract<SyncClientMessage, { type: "crdt_sync_step1" }>;
    await ack(harness, {
      type: "crdt_sync_step2", requestId: initialStep1.requestId, roomId: "room_1", relativePath: "Board.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(relay, Buffer.from(initialStep1.stateVector, "base64"))).toString("base64")
    });
    // The initial sync established a baseline before the teammate made an edit this device missed.
    const relayBefore = Y.encodeStateVector(relay);
    relay.getText(CRDT_TEXT_KEY).insert(0, "remote ");
    const missed = Y.encodeStateAsUpdate(relay, relayBefore);

    blocked = true;
    harness.disk.set("room_1/Board.md", "base local");
    blocked = false;
    harness.sent.length = 0;
    const resuming = harness.manager.resumeRoom("room_1");
    if (liveUpdate) {
      await ack(harness, {
        type: "remote_crdt_update", roomId: "room_1", relativePath: "Board.md", epoch: 0,
        update: Buffer.from(missed).toString("base64"), updatedBy: { userId: "usr_peer", displayName: "Peer" }
      });
    }
    await resuming;
    const step1 = harness.sent.find((message) => message.type === "crdt_sync_step1") as Extract<SyncClientMessage, { type: "crdt_sync_step1" }>;
    await ack(harness, { type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "Board.md", epoch: 0, update: Buffer.from(missed).toString("base64") });

    await vi.waitFor(() => expect(harness.disk.get("room_1/Board.md")).toBe("remote base local"));
    expect(session.ytext.toString()).toBe("remote base local");
    // The local half reached the relay as well.
    for (const message of harness.sent) {
      if (message.type === "crdt_update") Y.applyUpdate(relay, Buffer.from(message.update, "base64"));
    }
    expect(relay.getText(CRDT_TEXT_KEY).toString()).toBe("remote base local");
  });

  it.each([
    { diskEdited: false, editorOpened: false },
    { diskEdited: true, editorOpened: false },
    { diskEdited: false, editorOpened: true }
  ])("keeps a teammate's edit that was not yet on disk when the note was blocked (%o)", async ({ diskEdited, editorOpened }) => {
    let blocked = false;
    const preserveRecoveredText = vi.fn().mockResolvedValue(undefined);
    const harness = createHarness({ isPathBlocked: () => blocked, preserveRecoveredText });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    harness.disk.set("room_1/Board.md", "");
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    const relay = new Y.Doc();
    relay.getText(CRDT_TEXT_KEY).insert(0, "base");
    const step1 = harness.sent.find((message) => message.type === "crdt_sync_step1") as Extract<SyncClientMessage, { type: "crdt_sync_step1" }>;
    await ack(harness, { type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "Board.md", epoch: 0, update: Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64") });
    await session.initialSync;
    expect(harness.disk.get("room_1/Board.md")).toBe("base");
    if (editorOpened) {
      // Open in an editor and closed again; Obsidian saved the text it showed.
      harness.manager.bindToEditor("room_1", "Board.md");
      harness.manager.unbindFromEditor("room_1", "Board.md");
    }

    // A teammate's edit lands just before the room blocks Markdown; its write to disk is skipped.
    const before = Y.encodeStateVector(relay);
    relay.getText(CRDT_TEXT_KEY).insert(0, "peer ");
    await ack(harness, {
      type: "remote_crdt_update", roomId: "room_1", relativePath: "Board.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(relay, before)).toString("base64"), updatedBy: { userId: "usr_peer", displayName: "Peer" }
    });
    blocked = true;
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(harness.disk.get("room_1/Board.md")).toBe("base");
    if (diskEdited) harness.disk.set("room_1/Board.md", "base local");
    blocked = false;
    harness.sent.length = 0;
    await harness.manager.resumeRoom("room_1");

    await vi.waitFor(() => expect(harness.disk.get("room_1/Board.md")).toBe("peer base"));
    expect(session.ytext.toString()).toBe("peer base");
    for (const message of harness.sent) {
      if (message.type === "crdt_update") Y.applyUpdate(relay, Buffer.from(message.update, "base64"));
    }
    expect(relay.getText(CRDT_TEXT_KEY).toString()).toBe("peer base");
    // Both sides changed while blocked: the disk edit is kept next to the note, not merged blindly.
    expect(preserveRecoveredText.mock.calls).toEqual(diskEdited ? [["room_1", "Board.md", "base local", null]] : []);
  });

  async function syncedBoard(overrides: Partial<CrdtSessionManagerDeps>) {
    const harness = createHarness(overrides);
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    harness.disk.set("room_1/Board.md", "");
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    const relay = new Y.Doc();
    relay.getText(CRDT_TEXT_KEY).insert(0, "base");
    const step1 = harness.sent.find((message) => message.type === "crdt_sync_step1") as Extract<SyncClientMessage, { type: "crdt_sync_step1" }>;
    await ack(harness, { type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "Board.md", epoch: 0, update: Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64") });
    await session.initialSync;
    const teammateEdit = async (text: string) => {
      const before = Y.encodeStateVector(relay);
      relay.getText(CRDT_TEXT_KEY).insert(0, text);
      await ack(harness, {
        type: "remote_crdt_update", roomId: "room_1", relativePath: "Board.md", epoch: 0,
        update: Buffer.from(Y.encodeStateAsUpdate(relay, before)).toString("base64"), updatedBy: { userId: "usr_peer", displayName: "Peer" }
      });
    };
    const relayText = () => {
      for (const message of harness.sent) {
        if (message.type === "crdt_update") Y.applyUpdate(relay, Buffer.from(message.update, "base64"));
      }
      return relay.getText(CRDT_TEXT_KEY).toString();
    };
    return { harness, session, relay, teammateEdit, relayText };
  }

  it("keeps a teammate's edit when the editor closed before Obsidian saved it", async () => {
    let blocked = false;
    const { harness, session, teammateEdit, relayText } = await syncedBoard({ isPathBlocked: () => blocked });
    harness.manager.bindToEditor("room_1", "Board.md");
    await teammateEdit("peer ");
    // Closed before Obsidian's save reached disk.
    harness.manager.unbindFromEditor("room_1", "Board.md");
    await new Promise((resolve) => setTimeout(resolve, 0));
    blocked = true;
    blocked = false;
    await harness.manager.resumeRoom("room_1");
    await vi.waitFor(() => expect(harness.disk.get("room_1/Board.md")).toBe("peer base"));
    expect(session.ytext.toString()).toBe("peer base");
    expect(relayText()).toBe("peer base");
  });

  it("writes text that arrived while the editor was open to a file that nobody saved since", async () => {
    const { harness, session, teammateEdit, relayText } = await syncedBoard({});
    await vi.waitFor(() => expect(harness.disk.get("room_1/Board.md")).toBe("base"));
    harness.manager.bindToEditor("room_1", "Board.md");
    await teammateEdit("peer ");
    harness.manager.unbindFromEditor("room_1", "Board.md");
    await harness.manager.ensureSession("room_1", "Board.md");
    await vi.waitFor(() => expect(harness.disk.get("room_1/Board.md")).toBe("peer base"));
    expect(session.ytext.toString()).toBe("peer base");
    expect(relayText()).toBe("peer base");
  });

  it("waits for the editor-close disk read when Markdown is immediately unblocked", async () => {
    let blocked = false;
    let holdNextRead = false;
    let diskText = "base";
    const finishCloseRead = deferred();
    const { harness, teammateEdit, relayText } = await syncedBoard({
      isPathBlocked: () => blocked,
      readDiskText: async () => {
        const text = diskText;
        if (holdNextRead) {
          holdNextRead = false;
          await finishCloseRead.promise;
        }
        return text;
      },
      writeDiskText: async (_roomId, _path, text) => {
        diskText = text;
      }
    });
    try {
      harness.manager.bindToEditor("room_1", "Board.md");
      await teammateEdit("peer ");
      blocked = true;
      holdNextRead = true;
      harness.manager.unbindFromEditor("room_1", "Board.md");
      blocked = false;
      harness.sent.length = 0;
      const resumed = harness.manager.resumeRoom("room_1");
      const reopened = harness.manager.ensureSession("room_1", "Board.md");

      // Give any unguarded disk diff, including one started by the snapshot, time to finish.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(relayText()).toBe("peer base");
      expect(harness.sent).toEqual([]);
      finishCloseRead.resolve();

      await resumed;
      await reopened;
      expect(diskText).toBe("peer base");
      expect(relayText()).toBe("peer base");
      expect(harness.sent.map(({ type }) => type)).toEqual(["crdt_sync_step1"]);
    } finally {
      finishCloseRead.resolve();
      harness.manager.dispose();
    }
  });

  it("keeps a save made while the earlier disk edit was being copied", async () => {
    let blocked = false;
    const harness0 = { disk: undefined as Map<string, string> | undefined };
    const preserveRecoveredText = vi.fn(async (_roomId: string, _path: string, text: string) => {
      if (text === "base local") harness0.disk!.set("room_1/Board.md", "base local, saved again");
    });
    const { harness, session, teammateEdit, relayText } = await syncedBoard({ isPathBlocked: () => blocked, preserveRecoveredText });
    harness0.disk = harness.disk;
    await teammateEdit("peer ");
    blocked = true;
    await new Promise((resolve) => setTimeout(resolve, 900));
    harness.disk.set("room_1/Board.md", "base local");
    blocked = false;
    await harness.manager.resumeRoom("room_1");
    expect(preserveRecoveredText.mock.calls.map((call) => call[2])).toEqual(["base local", "base local, saved again"]);
    expect(harness.disk.get("room_1/Board.md")).toBe("peer base");
    expect(session.ytext.toString()).toBe("peer base");
    expect(relayText()).toBe("peer base");
  });

  it("protects the last save from a handshake after all unblock attempts see another edit", async () => {
    let blocked = false;
    let diskText = "base";
    const copies: string[] = [];
    const { harness, session, relay, teammateEdit } = await syncedBoard({
      isPathBlocked: () => blocked,
      readDiskText: async () => diskText,
      writeDiskText: async (_roomId, _path, text) => { diskText = text; },
      preserveRecoveredText: async (_roomId, _path, text) => {
        copies.push(text);
        if (copies.length <= 5) diskText = `local save ${copies.length}`;
      }
    });
    const replyToHandshake = async (step1: Extract<SyncClientMessage, { type: "crdt_sync_step1" }>) => {
      await ack(harness, {
        type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "Board.md", epoch: 0,
        update: Buffer.from(Y.encodeStateAsUpdate(relay, Buffer.from(step1.stateVector, "base64"))).toString("base64")
      });
    };
    vi.useFakeTimers();
    try {
      await teammateEdit("peer ");
      blocked = true;
      relay.getText(CRDT_TEXT_KEY).insert(0, "missed ");
      diskText = "local save 0";
      harness.sent.length = 0;
      blocked = false;
      const resuming = harness.manager.resumeRoom("room_1");

      await vi.advanceTimersByTimeAsync(0);
      expect(copies).toHaveLength(5);
      const earlyHandshake = harness.sent.find((message) => message.type === "crdt_sync_step1");
      if (earlyHandshake) await replyToHandshake(earlyHandshake);
      expect(diskText).toBe("local save 5");
      expect(earlyHandshake).toBeUndefined();

      harness.manager.onConnected();
      expect(harness.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000);
      await resuming;
      const handshake = harness.sent.find((message) => message.type === "crdt_sync_step1");
      if (!handshake) throw new Error("Expected handshake after the last save was kept");
      await replyToHandshake(handshake);
      expect(copies.at(-1)).toBe("local save 5");
      expect(session.ytext.toJSON()).toBe("missed peer base");
      expect(diskText).toBe("missed peer base");
      expect(harness.sent.filter((message) => message.type === "crdt_update")).toEqual([]);
    } finally {
      harness.manager.dispose();
      relay.destroy();
      vi.useRealTimers();
    }
  });

  it("does not write the note back when its type is blocked again while the disk edit is being kept", async () => {
    let blocked = false;
    const preserveRecoveredText = vi.fn(async () => { blocked = true; });
    const harness = createHarness({ isPathBlocked: () => blocked, preserveRecoveredText });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    harness.disk.set("room_1/Board.md", "");
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    const relay = new Y.Doc();
    relay.getText(CRDT_TEXT_KEY).insert(0, "base");
    const step1 = harness.sent.find((message) => message.type === "crdt_sync_step1") as Extract<SyncClientMessage, { type: "crdt_sync_step1" }>;
    await ack(harness, { type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "Board.md", epoch: 0, update: Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64") });
    await session.initialSync;
    const before = Y.encodeStateVector(relay);
    relay.getText(CRDT_TEXT_KEY).insert(0, "peer ");
    await ack(harness, {
      type: "remote_crdt_update", roomId: "room_1", relativePath: "Board.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(relay, before)).toString("base64"), updatedBy: { userId: "usr_peer", displayName: "Peer" }
    });
    blocked = true;
    await new Promise((resolve) => setTimeout(resolve, 900));
    harness.disk.set("room_1/Board.md", "base local");
    blocked = false;
    await harness.manager.resumeRoom("room_1");
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(preserveRecoveredText).toHaveBeenCalledOnce();
    expect(harness.disk.get("room_1/Board.md")).toBe("base local");
  });

  it("keeps a note deleted while blocked off disk after unblock, even when a teammate's edit arrives first", async () => {
    let blocked = false;
    let deletePending = false;
    const harness = createHarness({
      isPathBlocked: () => blocked,
      isLocalDeletePending: (_roomId, relativePath) => deletePending && relativePath === "Gone.md"
    });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Gone.md", crdtEpoch: 0 }, { relativePath: "Kept.md", crdtEpoch: 0 }]);
    harness.disk.set("room_1/Gone.md", "");
    harness.disk.set("room_1/Kept.md", "kept");
    const gone = await harness.manager.ensureSession("room_1", "Gone.md");
    await harness.manager.ensureSession("room_1", "Kept.md");
    gone.doc.transact(() => gone.ytext.insert(0, "base"), null);
    const relay = new Y.Doc();
    Y.applyUpdate(relay, Y.encodeStateAsUpdate(gone.doc));
    relay.getText(CRDT_TEXT_KEY).insert(0, "peer ");

    blocked = true;
    // As the plugin does for a held delete: the delete waits for the REST retry, the document retires now.
    harness.disk.delete("room_1/Gone.md");
    deletePending = true;
    await harness.manager.forgetLocalDelete("room_1", "Gone.md");
    blocked = false;
    harness.sent.length = 0;
    await harness.manager.resumeRoom("room_1");
    await ack(harness, {
      type: "remote_crdt_update", roomId: "room_1", relativePath: "Gone.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64"), updatedBy: { userId: "usr_peer", displayName: "Peer" }
    });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const step1s = harness.sent.filter((message) => message.type === "crdt_sync_step1") as Array<Extract<SyncClientMessage, { type: "crdt_sync_step1" }>>;
    expect(step1s.map((message) => message.relativePath)).toEqual(["Kept.md"]);
    expect(harness.manager.isSessionOpen("room_1", "Gone.md")).toBe(false);
    expect(harness.disk.has("room_1/Gone.md")).toBe(false);
  });

  it("does not reconnect-handshake a live session whose old path is protected by the operation journal", async () => {
    let protectedByJournal = false;
    const harness = createHarness({
      isPathProtectedByJournal: (_roomId, relativePath) => protectedByJournal && relativePath === "Old.md"
    });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Old.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "Old.md");
    harness.sent.length = 0;
    protectedByJournal = true;

    harness.manager.onConnected();

    expect(harness.sent.some((message) => message.type === "crdt_sync_step1")).toBe(false);
  });

  it.each([
    ["the tracked note", { fileId: "fil_1", epoch: 2 }, true, { fileId: "fil_1", epoch: 2 }],
    ["a closed note", { fileId: "fil_1", epoch: 1 }, false, { fileId: "fil_1", epoch: 1 }],
    ["no note when the tracking is older than the open document", { fileId: "fil_1", epoch: 1 }, true, undefined],
    ["no note when none is tracked", undefined, true, undefined]
  ])("names %s in a rename", async (_name, tracked, open, sent) => {
    const harness = createHarness({ noteIdentity: () => tracked });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Old.md", crdtEpoch: 2 }]);
    if (open) await harness.manager.ensureSession("room_1", "Old.md");
    void harness.manager.renameSession("room_1", "Old.md", "New.md").catch(() => undefined);
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    const rename = harness.sent.find((message) => message.type === "crdt_rename")!;
    expect("fileIdentity" in rename ? rename.fileIdentity : undefined).toEqual(sent);
  });

  it("keeps a teammate's update that arrives before the first handshake is answered", async () => {
    const harness = createHarness();
    harness.disk.set("room_1/Board.md", "shared");
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    const step1 = harness.sent.find((message) => message.type === "crdt_sync_step1")!;
    const relay = new Y.Doc();
    relay.getText(CRDT_TEXT_KEY).insert(0, "shared");
    const answer = Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64");
    const before = Y.encodeStateVector(relay);
    relay.getText(CRDT_TEXT_KEY).insert(6, " and new");
    await ack(harness, {
      type: "remote_crdt_update", roomId: "room_1", relativePath: "Board.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(relay, before)).toString("base64"), updatedBy: { userId: "user_2", displayName: "Teammate" }
    });
    await ack(harness, { type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "Board.md", epoch: 0, update: answer });
    expect(session.ytext.toJSON()).toBe("shared and new");
    await harness.manager.dispose();
    relay.destroy();
  });

  it("preserves an uncached held edit before the first handshake materializes the existing document", async () => {
    const preserved: string[] = [];
    // Like the real one, it keeps the same text only once.
    const preserve = async (_roomId: string, _path: string, text: string) => { if (!preserved.includes(text)) preserved.push(text); };
    const harness = createHarness({ preserveRecoveredText: preserve });
    const relativePath = "Tool.app/Readme.md";
    harness.disk.set(`r/${relativePath}`, "held edit");
    await harness.manager.handleRoomSnapshot("r", [{ relativePath, crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("r", relativePath, { brandNewNote: false });
    const step1 = harness.sent.find((message) => message.type === "crdt_sync_step1")!;
    const remote = new Y.Doc();
    remote.getText(CRDT_TEXT_KEY).insert(0, "server text");
    await ack(harness, { type: "crdt_sync_step2", requestId: step1.requestId, roomId: "r", relativePath,
      epoch: 0, update: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64") });
    await session.initialSync;
    expect(harness.disk.get(`r/${relativePath}`)).toBe("server text");
    expect(preserved).toEqual(["held edit"]);
  });

  it("applies the server's step2 answer to our own step1 and merges it into the doc", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    const ourStep1 = harness.sent.find((message) => message.type === "crdt_sync_step1") as Extract<SyncClientMessage, { type: "crdt_sync_step1" }>;

    const remoteDoc = new Y.Doc();
    remoteDoc.getText(CRDT_TEXT_KEY).insert(0, "server content");
    await ack(harness, {
      type: "crdt_sync_step2",
      requestId: ourStep1.requestId,
      roomId: "room_1",
      relativePath: "Board.md",
      epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(remoteDoc)).toString("base64")
    });

    expect(session.ytext.toString()).toBe("server content");
  });

  it("keeps a disk edit that restores a character deleted only in the saved CRDT document", async () => {
    const store = makeDocStore();
    const relay = new Y.Doc();
    const cache = new Y.Doc();
    const path = "Board.md";
    const baseline = "shared";
    relay.getText(CRDT_TEXT_KEY).insert(0, baseline);
    const relayState = Y.encodeStateAsUpdate(relay);
    Y.applyUpdate(cache, relayState);
    cache.getText(CRDT_TEXT_KEY).delete(0, 1);
    await store.save("room_1", path, 0, Y.encodeStateAsUpdate(cache));
    const harness = createHarness({ diskBaselineHash: () => createHash("sha256").update(baseline).digest("hex") }, store);
    harness.disk.set(`room_1/${path}`, "shared and edited");
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: path, crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", path);
    const step1 = harness.sent.find(message => message.type === "crdt_sync_step1")!;
    await ack(harness, {
      type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: path, epoch: 0,
      update: Buffer.from(relayState).toString("base64")
    });
    expect(session.ytext.toJSON()).toBe("shared and edited");
    await harness.manager.dispose();
    cache.destroy();
    relay.destroy();
  });

  it("does not reconcile a stale disk snapshot over a live bound editor after step2", async () => {
    const harness = createHarness();
    harness.disk.set("room_1/Board.md", "");
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    harness.manager.bindToEditor("room_1", "Board.md");
    const ourStep1 = harness.sent.find((message) => message.type === "crdt_sync_step1") as Extract<
      SyncClientMessage,
      { type: "crdt_sync_step1" }
    >;

    session.doc.transact(() => session.ytext.insert(0, "hello"), null);
    const outboundUpdatesBeforeStep2 = harness.sent.filter((message) => message.type === "crdt_update").length;

    await ack(harness, {
      type: "crdt_sync_step2",
      requestId: ourStep1.requestId,
      roomId: "room_1",
      relativePath: "Board.md",
      epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())).toString("base64")
    });

    expect(session.ytext.toString()).toBe("hello");
    expect(harness.sent.filter((message) => message.type === "crdt_update")).toHaveLength(outboundUpdatesBeforeStep2);
  });
});

describe("CrdtSessionManager - stale epoch resync", () => {
  it("reopens an editor-owned session after the retiring callback unbinds the old document", async () => {
    let manager!: CrdtSessionManager;
    const harness = createHarness({
      onSessionRetiring: (roomId, relativePath) => manager.unbindFromEditor(roomId, relativePath)
    });
    manager = harness.manager;
    manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    await manager.ensureSession("room_1", "Board.md");
    manager.bindToEditor("room_1", "Board.md");

    await ack(harness, {
      type: "crdt_rejected",
      roomId: "room_1",
      relativePath: "Board.md",
      code: "CRDT_STALE_EPOCH",
      message: "stale",
      currentEpoch: 1
    });

    expect(manager.isSessionOpen("room_1", "Board.md")).toBe(true);
    expect(
      harness.sent.some(
        (message) =>
          message.type === "crdt_sync_step1" &&
          message.roomId === "room_1" &&
          message.relativePath === "Board.md" &&
          message.epoch === 1
      )
    ).toBe(true);
  });

  it("drops the local session and deletes its persisted state when the server reports a superseded epoch", async () => {
    const adapter = new FakeDataAdapter();
    const docStore = makeDocStore(adapter);
    const harness = createHarness({}, docStore);
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    await docStore.save("room_1", "Board.md", 0, Y.encodeStateAsUpdate(session.doc));
    expect(await docStore.load("room_1", "Board.md", 0)).not.toBeNull();

    await ack(harness, {
      type: "crdt_rejected",
      roomId: "room_1",
      relativePath: "Board.md",
      code: "CRDT_STALE_EPOCH",
      message: "stale",
      currentEpoch: 1
    });

    expect(harness.manager.isSessionOpen("room_1", "Board.md")).toBe(false);
    expect(await docStore.load("room_1", "Board.md", 0)).toBeNull();

    const resynced = await harness.manager.ensureSession("room_1", "Board.md");
    expect(resynced.epoch).toBe(1);
  });
});

describe("CrdtSessionManager - materialization when not bound to an editor", () => {
  it("writes materialized text to disk for a remote update when unbound, but not while bound to an editor", async () => {
    let flushMaterialize: (() => void) | undefined;
    const harness = createHarness({
      schedule: (fn) => {
        flushMaterialize = fn;
        return 1;
      },
      cancel: () => undefined
    });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    await finishHandshake(harness, await harness.manager.ensureSession("room_1", "Board.md"));

    const remoteDoc = new Y.Doc();
    remoteDoc.getText(CRDT_TEXT_KEY).insert(0, "from teammate");
    await ack(harness, {
      type: "remote_crdt_update",
      roomId: "room_1",
      relativePath: "Board.md",
      epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(remoteDoc)).toString("base64"),
      updatedBy: { userId: "user_2", displayName: "Teammate" }
    });

    flushMaterialize?.();
    expect(harness.writes).toContainEqual({ roomId: "room_1", relativePath: "Board.md", text: "from teammate" });
  });

  it("does not materialize to disk while the session is bound to an open editor", async () => {
    let flushMaterialize: (() => void) | undefined;
    const harness = createHarness({
      schedule: (fn) => {
        flushMaterialize = fn;
        return 1;
      },
      cancel: () => undefined
    });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "Board.md");
    harness.manager.bindToEditor("room_1", "Board.md");

    const remoteDoc = new Y.Doc();
    remoteDoc.getText(CRDT_TEXT_KEY).insert(0, "from teammate");
    await ack(harness, {
      type: "remote_crdt_update",
      roomId: "room_1",
      relativePath: "Board.md",
      epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(remoteDoc)).toString("base64"),
      updatedBy: { userId: "user_2", displayName: "Teammate" }
    });

    flushMaterialize?.();
    expect(harness.writes).toHaveLength(0);
  });
});

describe("CrdtSessionManager - local delete forgets stale state", () => {
  it("[audit fix] forgetting a local delete drops the session/known-epoch and lets a recreate allocate a fresh epoch", async () => {
    const adapter = new FakeDataAdapter();
    const docStore = makeDocStore(adapter);
    const harness = createHarness({}, docStore);
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    await docStore.save("room_1", "Board.md", 0, Y.encodeStateAsUpdate(session.doc));
    expect(await docStore.load("room_1", "Board.md", 0)).not.toBeNull();

    await harness.manager.forgetLocalDelete("room_1", "Board.md");

    expect(harness.manager.isSessionOpen("room_1", "Board.md")).toBe(false);
    expect(await docStore.load("room_1", "Board.md", 0)).toBeNull();

    // A local recreate at the same path must allocate a fresh epoch via crdt_create, never
    // silently reuse the stale pre-delete epoch/session - the resurrection risk this fix closes.
    const recreatePromise = harness.manager.ensureSession("room_1", "Board.md");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
    const createMessage = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;
    await ack(harness, { type: "crdt_created", requestId: createMessage.requestId, roomId: "room_1", relativePath: "Board.md", documentId: "file_1", epoch: 1 });
    const recreated = await recreatePromise;
    expect(recreated.epoch).toBe(1);
    expect(recreated.ytext.toString()).toBe("");
  });
});

describe("CrdtSessionManager - reconciling an already-open unbound session", () => {
  it("[audit fix] re-reconciles disk text for an already-open, unbound session instead of silently dropping an external edit", async () => {
    const harness = createHarness();
    harness.disk.set("room_1/Board.md", "original");
    const session = await openFreshlyCreatedSession(harness, "room_1", "Board.md");
    expect(session.ytext.toString()).toBe("original");

    // Simulate an external tool editing the file on disk while the session stays open and unbound
    // (no editor currently has it open) - the vault watcher would re-fire ensureSession for the
    // same path on the resulting "modify" event.
    harness.disk.set("room_1/Board.md", "original + external edit");
    const again = await harness.manager.ensureSession("room_1", "Board.md");

    expect(again).toBe(session);
    expect(again.ytext.toString()).toBe("original + external edit");
  });

  it("[audit fix] does not re-reconcile disk while the session is bound to an open editor", async () => {
    const harness = createHarness();
    harness.disk.set("room_1/Board.md", "original");
    const session = await openFreshlyCreatedSession(harness, "room_1", "Board.md");
    harness.manager.bindToEditor("room_1", "Board.md");

    harness.disk.set("room_1/Board.md", "should not be pulled in while bound");
    const again = await harness.manager.ensureSession("room_1", "Board.md");

    expect(again).toBe(session);
    expect(again.ytext.toString()).toBe("original");
  });
});

describe("CrdtSessionManager - reconcile vs. concurrent remote update race", () => {
  it("[bug fix 2026-07-23] does not delete a teammate's concurrently merged edit when a disk reconcile straddles its arrival", async () => {
    // Reproduces a real 2-device bug: A types "11", B types "22" right after it on the same line at
    // nearly the same time. B ends up with the full merge ("1122"); A ends up with only its own
    // "11" - the teammate's insert silently vanishes, alongside Obsidian's own "changed externally,
    // merged automatically" notice firing on A's device. Root cause (two-part): (1) reconcile ran
    // while disk was legitimately stale relative to an already-applied-but-not-yet-materialized
    // remote update - flushMaterialize forces that write first; (2) even after flushing, a *further*
    // remote update landing mid-read would still be diffed against stale disk - the revision-guarded
    // retry in reconcileAgainstDisk closes that by detecting the doc changed mid-read and re-reading
    // (re-flushing) instead of diffing against stale disk content.
    const disk = new Map<string, string>();
    disk.set("room_1/Board.md", "11");
    const writes: Array<{ roomId: string; relativePath: string; text: string }> = [];
    let readCount = 0;
    let releaseSecondRead: (() => void) | undefined;
    const harness = createHarness({
      readDiskText: async (roomId, relativePath) => {
        readCount++;
        if (readCount === 2) {
          await new Promise<void>((resolve) => {
            releaseSecondRead = resolve;
          });
        }
        return disk.get(`${roomId}/${relativePath}`) ?? null;
      },
      writeDiskText: async (roomId, relativePath, text) => {
        writes.push({ roomId, relativePath, text });
        disk.set(`${roomId}/${relativePath}`, text);
      }
    });
    // First open: a document the server did not already have, so it is seeded from disk ("11") -
    // consumes readCount 1. (Opened through the create path rather than a pre-seeded snapshot epoch,
    // because a known epoch now means "the server already holds this document" and correctly does not
    // seed - see openFreshlyCreatedSession.)
    const session = await openFreshlyCreatedSession(harness, "room_1", "Board.md");
    expect(session.ytext.toString()).toBe("11");

    // Second ensureSession: session already open and unbound, hits the fast-path reconcile, whose
    // first readDiskText call is readCount 2 - it will hang until releaseSecondRead() is called.
    const reconcilePromise = harness.manager.ensureSession("room_1", "Board.md");
    await vi.waitFor(() => expect(readCount).toBe(2));

    // While that disk read is still in flight, B's edit arrives and merges live into the doc, right
    // after A's "11" - built from a clone that shares session.doc's lineage (not an independent
    // fresh Y.Doc) so the merge position is deterministic instead of depending on Yjs's arbitrary
    // concurrent-insert tie-breaking between two unrelated docs.
    const cloneDoc = new Y.Doc();
    Y.applyUpdate(cloneDoc, Y.encodeStateAsUpdate(session.doc));
    const stateVectorBeforeRemoteEdit = Y.encodeStateVector(session.doc);
    cloneDoc.getText(CRDT_TEXT_KEY).insert(2, "22");
    const remoteUpdate = Y.encodeStateAsUpdate(cloneDoc, stateVectorBeforeRemoteEdit);
    await ack(harness, {
      type: "remote_crdt_update",
      roomId: "room_1",
      relativePath: "Board.md",
      epoch: 0,
      update: Buffer.from(remoteUpdate).toString("base64"),
      updatedBy: { userId: "user_2", displayName: "Teammate" }
    });
    expect(session.ytext.toString()).toBe("1122");

    // Now let the stale ("11") disk read resolve. Without the fix, this diffs "1122" against "11"
    // and deletes "22" for good; with it, reconcileAgainstDisk detects the mid-read change, flushes
    // the materialize the remote update just scheduled (writing "1122" to disk), and retries against
    // a now-fresh, matching read - finding nothing left to reconcile.
    releaseSecondRead?.();
    await reconcilePromise;

    expect(session.ytext.toString()).toBe("1122");
    expect(writes).toContainEqual({ roomId: "room_1", relativePath: "Board.md", text: "1122" });
  });
});

describe("CrdtSessionManager - atomic rename (fourth hardware-testing round, 2026-07-23)", () => {
  it("includes the journal operationId on a receipt-backed rename", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "old.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "old.md");

    const renamePromise = harness.manager.renameSession("room_1", "old.md", "new.md", { operationId: "op_offline_rename" });
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    const renameMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    expect(renameMessage.operationId).toBe("op_offline_rename");
    await ack(harness, {
      type: "crdt_renamed",
      requestId: renameMessage.requestId,
      roomId: "room_1",
      oldRelativePath: "old.md",
      relativePath: "new.md",
      epoch: 0
    });
    await renamePromise;
  });

  it("renameSession sends crdt_rename, then rekeys the session in place - same Y.Doc, no re-seed, epoch preserved", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "old-title.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "old-title.md");
    session.doc.transact(() => session.ytext.insert(0, "content that must survive the rename"), null);

    const renamePromise = harness.manager.renameSession("room_1", "old-title.md", "new-title.md");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    const renameMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    expect(renameMessage).toMatchObject({ roomId: "room_1", oldRelativePath: "old-title.md", relativePath: "new-title.md" });

    await ack(harness, {
      type: "crdt_renamed",
      requestId: renameMessage.requestId,
      roomId: "room_1",
      oldRelativePath: "old-title.md",
      relativePath: "new-title.md",
      epoch: 0
    });
    await renamePromise;

    // Old key is gone, new key resolves to the *same* session/doc/ytext object - not a fresh one.
    expect(harness.manager.isSessionOpen("room_1", "old-title.md")).toBe(false);
    expect(harness.manager.isSessionOpen("room_1", "new-title.md")).toBe(true);
    const rekeyed = await harness.manager.ensureSession("room_1", "new-title.md");
    expect(rekeyed).toBe(session);
    expect(rekeyed.ytext.toString()).toBe("content that must survive the rename");
    expect(rekeyed.epoch).toBe(0);

    // A further local edit now forwards crdt_update tagged with the *new* path - not the old one
    // the doc.on("update") listener originally captured (see openSession's doc comment on why this
    // must read from `session` dynamically, not the closure's original params).
    harness.sent.length = 0;
    session.doc.transact(() => session.ytext.insert(session.ytext.length, "!"), null);
    const update = harness.sent.find((message) => message.type === "crdt_update") as Extract<SyncClientMessage, { type: "crdt_update" }>;
    expect(update).toMatchObject({ roomId: "room_1", relativePath: "new-title.md" });
  });

  it("a rejected crdt_rename (e.g. FILE_EXISTS) rejects renameSession's promise without touching the old session", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "old-title.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "old-title.md");

    const renamePromise = harness.manager.renameSession("room_1", "old-title.md", "taken.md");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    const renameMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;

    await ack(harness, {
      type: "crdt_rejected",
      requestId: renameMessage.requestId,
      roomId: "room_1",
      relativePath: "taken.md",
      code: "FILE_EXISTS",
      message: "A file already exists at the new path."
    });

    await expect(renamePromise).rejects.toThrow(/A file already exists/);
    expect(harness.manager.isSessionOpen("room_1", "old-title.md")).toBe(true);
    expect(await harness.manager.ensureSession("room_1", "old-title.md")).toBe(session);
  });

  it("applies a remote_crdt_rename by moving the on-disk file, even with no local session ever opened for it", async () => {
    const harness = createHarness();
    harness.disk.set("room_1/old-title.md", "never opened this file locally");

    await ack(harness, {
      type: "remote_crdt_rename",
      roomId: "room_1",
      oldRelativePath: "old-title.md",
      relativePath: "new-title.md",
      epoch: 0,
      renamedBy: { userId: "user_2", displayName: "Teammate" }
    });

    expect(harness.renames).toContainEqual({ roomId: "room_1", oldRelativePath: "old-title.md", newRelativePath: "new-title.md" });
    expect(harness.disk.get("room_1/new-title.md")).toBe("never opened this file locally");
    expect(harness.disk.has("room_1/old-title.md")).toBe(false);
  });

  it("applies a remote_crdt_rename to a locally-open session too (this device also had the file open), preserving its content", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "old-title.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "old-title.md");
    session.doc.transact(() => session.ytext.insert(0, "both devices had this open"), null);

    await ack(harness, {
      type: "remote_crdt_rename",
      roomId: "room_1",
      oldRelativePath: "old-title.md",
      relativePath: "new-title.md",
      epoch: 0,
      renamedBy: { userId: "user_2", displayName: "Teammate" }
    });

    expect(harness.manager.isSessionOpen("room_1", "old-title.md")).toBe(false);
    const rekeyed = await harness.manager.ensureSession("room_1", "new-title.md");
    expect(rekeyed).toBe(session);
    expect(rekeyed.ytext.toString()).toBe("both devices had this open");
    // The vault file still gets moved on disk too - a session being open doesn't own the vault's
    // own notion of this file's identity/filename, only the CRDT content does.
    expect(harness.renames).toContainEqual({ roomId: "room_1", oldRelativePath: "old-title.md", newRelativePath: "new-title.md" });
  });
});

describe("CrdtSessionManager - rename ordering (sixth hardware-testing round, 2026-07-24)", () => {
  it("waits for an in-flight crdt_create of the OLD path before sending crdt_rename (create-then-immediately-retitle)", async () => {
    // The reported duplicate: a brand-new "Untitled" note retitled a keystroke later. Its crdt_create
    // was still in flight, so the rename hit a path the server didn't have yet (NOT_FOUND) and the
    // queued create then materialized the OLD path afterwards - leaving the original next to the
    // renamed note on every other device.
    const harness = createHarness();
    const opening = harness.manager.ensureSession("room_1", "Untitled.md");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));

    const renamePromise = harness.manager.renameSession("room_1", "Untitled.md", "a.md");
    // Nothing may be sent while the create is unacked - sending now is exactly what raced.
    await Promise.resolve();
    expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(false);

    const createMessage = harness.sent.find((message) => message.type === "crdt_create") as Extract<SyncClientMessage, { type: "crdt_create" }>;
    await ack(harness, { type: "crdt_created", requestId: createMessage.requestId, roomId: "room_1", relativePath: "Untitled.md", documentId: "file_1", epoch: 0 });
    await opening;

    // Only once the old path really exists server-side does the rename go out.
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    const renameMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    expect(renameMessage).toMatchObject({ oldRelativePath: "Untitled.md", relativePath: "a.md" });
    await ack(harness, {
      type: "crdt_renamed",
      requestId: renameMessage.requestId,
      roomId: "room_1",
      oldRelativePath: "Untitled.md",
      relativePath: "a.md",
      epoch: 0
    });
    await renamePromise;
    expect(harness.manager.isSessionOpen("room_1", "a.md")).toBe(true);
    expect(harness.manager.isSessionOpen("room_1", "Untitled.md")).toBe(false);
  });

  it("serializes a chain of renames so each starts from the path the previous one established", async () => {
    // Obsidian fires one rename per inline-title commit, so retitling in steps ("a" -> "ab" -> "abc")
    // arrives as a burst the caller never awaits. Run concurrently these overlapped and 404'd.
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "a.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "a.md");
    harness.sent.length = 0;

    const first = harness.manager.renameSession("room_1", "a.md", "ab.md");
    const second = harness.manager.renameSession("room_1", "ab.md", "abc.md");

    // Only the first rename is in flight; the second waits its turn.
    await vi.waitFor(() => expect(harness.sent.filter((message) => message.type === "crdt_rename")).toHaveLength(1));
    const firstMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    expect(firstMessage).toMatchObject({ oldRelativePath: "a.md", relativePath: "ab.md" });

    await ack(harness, { type: "crdt_renamed", requestId: firstMessage.requestId, roomId: "room_1", oldRelativePath: "a.md", relativePath: "ab.md", epoch: 0 });
    await first;

    await vi.waitFor(() => expect(harness.sent.filter((message) => message.type === "crdt_rename")).toHaveLength(2));
    const secondMessage = harness.sent.filter((message) => message.type === "crdt_rename")[1] as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    expect(secondMessage).toMatchObject({ oldRelativePath: "ab.md", relativePath: "abc.md" });
    await ack(harness, {
      type: "crdt_renamed",
      requestId: secondMessage.requestId,
      roomId: "room_1",
      oldRelativePath: "ab.md",
      relativePath: "abc.md",
      epoch: 0
    });
    await second;
    expect(harness.manager.isSessionOpen("room_1", "abc.md")).toBe(true);
  });

  // Eleventh hardware-testing round (2026-07-24), diagnosed from a real WS trace: Obsidian's rename
  // moves the open editor's file, which fires active-leaf-change and re-runs the pane bind pass, so
  // ensureSession was called for the rename's DESTINATION while the rename was still in flight. That
  // allocated a competing brand-new document there ~5ms early, and the rename then collided with its
  // own device's creation (`crdt_create "X1.md"` -> `crdt_created` -> `crdt_rename … -> "X1.md"` ->
  // `crdt_rejected FILE_EXISTS`).
  it("does not create a competing document when ensureSession races a rename to the same destination", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Untitled.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "Untitled.md");
    harness.sent.length = 0;

    const renamePromise = harness.manager.renameSession("room_1", "Untitled.md", "Untitled1.md");
    // The editor rebind for the destination path, exactly as it arrives on real hardware.
    const bindPromise = harness.manager.ensureSession("room_1", "Untitled1.md");

    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    // Crucially: no crdt_create for the destination - it waits for the rename instead of racing it.
    expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(false);

    const renameMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    await ack(harness, {
      type: "crdt_renamed",
      requestId: renameMessage.requestId,
      roomId: "room_1",
      oldRelativePath: "Untitled.md",
      relativePath: "Untitled1.md",
      epoch: 0
    });
    await renamePromise;

    // The rebind resolves onto the *renamed* document, still with no create ever sent.
    const bound = await bindPromise;
    expect(bound.relativePath).toBe("Untitled1.md");
    expect(bound.epoch).toBe(0);
    expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(false);
  });

  it("adopts a server-disambiguated rename target, moving the local file and reporting it", async () => {
    const reassignments: Array<{ requested: string; assigned: string }> = [];
    const harness = createHarness({
      onPathReassigned: (_roomId, requested, assigned) => reassignments.push({ requested, assigned })
    });
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "a.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "a.md");
    harness.disk.set("room_1/b.md", "the note the user just renamed");

    const renamePromise = harness.manager.renameSession("room_1", "a.md", "b.md");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    const renameMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;

    // The ack reports a path *different* from the one requested. That difference is the whole subject of
    // this test, so the assigned name must not be edited to match the requested one - doing so (a
    // find-and-replace that scrubbed a real display name out of the fixture) turned this into an
    // assertion that a no-op "b.md -> b.md" rename moves a file and fires a reassignment callback, which
    // it correctly does not. Kept as a neutral placeholder name for that reason.
    await ack(harness, {
      type: "crdt_renamed",
      requestId: renameMessage.requestId,
      roomId: "room_1",
      oldRelativePath: "a.md",
      relativePath: "b (Teammate).md",
      epoch: 0
    });
    await renamePromise;

    expect(harness.manager.isSessionOpen("room_1", "b (Teammate).md")).toBe(true);
    expect(harness.renames).toContainEqual({ roomId: "room_1", oldRelativePath: "b.md", newRelativePath: "b (Teammate).md" });
    expect(harness.disk.get("room_1/b (Teammate).md")).toBe("the note the user just renamed");
    expect(reassignments).toEqual([{ requested: "b.md", assigned: "b (Teammate).md" }]);
  });

  // Eighteenth round follow-up: a crdt_rename in flight when the socket dropped left its promise pending
  // forever, so main.ts's fallback never ran and the session stayed keyed to the old path while the file
  // on disk had already moved. Losing the connection must fail the request, not strand it.
  it("rejects an in-flight rename when the connection drops, so the caller's fallback can run", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "a.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "a.md");

    const renamePromise = harness.manager.renameSession("room_1", "a.md", "b.md");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));

    harness.manager.onDisconnected();

    await expect(renamePromise).rejects.toThrow(/connection to the server was lost/i);
    // The old session is left intact - nothing was renamed, so nothing should have been rekeyed.
    expect(harness.manager.isSessionOpen("room_1", "a.md")).toBe(true);
  });

  it("writes text that waits for the materialize timer when it retires a document it keeps", async () => {
    for (const retire of ["dispose", "keep", "drop"]) {
      const saved: string[] = [];
      const harness = createHarness({ onDocumentSaved: (_roomId, relativePath) => saved.push(relativePath) });
      const remote = new Y.Doc();
      harness.disk.set("room_1/note.md", "");
      await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
      await harness.manager.ensureSession("room_1", "note.md");
      const step1 = harness.sent.find(message => message.type === "crdt_sync_step1")!;
      await ack(harness, {
        type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "note.md", epoch: 0,
        update: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64")
      });
      remote.getText(CRDT_TEXT_KEY).insert(0, "teammate");
      await ack(harness, {
        type: "remote_crdt_update", roomId: "room_1", relativePath: "note.md", epoch: 0,
        update: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64")
      } as SyncServerMessage);
      expect(harness.disk.get("room_1/note.md")).toBe("");
      if (retire === "dispose") await harness.manager.dispose();
      else await harness.manager.disposeRoom("room_1", [], retire === "keep" ? ["note.md"] : []);
      expect(harness.disk.get("room_1/note.md")).toBe(retire === "drop" ? "" : "teammate");
      expect(saved).toEqual(retire === "dispose" ? ["note.md"] : []);
      remote.destroy();
    }
  });

  it("keeps a save that lands while the relay's text replaces a file without edits", async () => {
    const store = makeDocStore();
    const relay = new Y.Doc();
    const path = "room_1/note.md";
    const copies: string[] = [];
    relay.getText(CRDT_TEXT_KEY).insert(0, "one\n");
    await store.save("room_1", "note.md", 0, Y.encodeStateAsUpdate(relay));
    relay.getText(CRDT_TEXT_KEY).insert(4, "two\n");
    const written = "one\ntwo\n";
    let saveDuringWrite = true;
    const harness: Harness = createHarness({
      diskBaselineHash: () => createHash("sha256").update(written).digest("hex"),
      preserveRecoveredText: async (_roomId, _relativePath, text) => { copies.push(text); },
      writeDiskTextIfUnchanged: async (_roomId, _relativePath, expected, text) => {
        if (saveDuringWrite) {
          saveDuringWrite = false;
          harness.disk.set(path, `${written}last save\n`);
        }
        if (harness.disk.get(path) !== expected) return false;
        harness.disk.set(path, text);
        return true;
      }
    }, store);
    harness.disk.set(path, written);
    relay.getText(CRDT_TEXT_KEY).insert(8, "three\n");
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "note.md");
    const step1 = harness.sent.find(message => message.type === "crdt_sync_step1")!;
    await ack(harness, {
      type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "note.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64")
    });
    expect(session.ytext.toJSON()).toBe("one\ntwo\nthree\n");
    expect(harness.disk.get(path)).toBe("one\ntwo\nthree\n");
    expect(copies).toEqual([`${written}last save\n`]);
    await harness.manager.dispose();
    relay.destroy();
  });

  it("stops when the file cannot be written although nothing changed it", async () => {
    const store = makeDocStore();
    const relay = new Y.Doc();
    let attempts = 0;
    relay.getText(CRDT_TEXT_KEY).insert(0, "one\n");
    await store.save("room_1", "note.md", 0, Y.encodeStateAsUpdate(relay));
    relay.getText(CRDT_TEXT_KEY).insert(4, "two\n");
    const harness = createHarness({
      diskBaselineHash: () => createHash("sha256").update("one\ntwo\n").digest("hex"),
      preserveRecoveredText: async () => undefined,
      writeDiskTextIfUnchanged: async () => {
        // An endless loop here would hang the test run instead of failing.
        if (++attempts > 5) throw new Error("still trying");
        return false;
      }
    }, store);
    harness.disk.set("room_1/note.md", "one\ntwo\n");
    relay.getText(CRDT_TEXT_KEY).insert(8, "three\n");
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "note.md");
    const step1 = harness.sent.find(message => message.type === "crdt_sync_step1")!;
    await ack(harness, {
      type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "note.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64")
    });
    // Twice before the ordinary write goes ahead.
    expect(attempts).toBe(2);
    expect(session.settledDiskText).toBeUndefined();
    expect(harness.disk.get("room_1/note.md")).toBe("one\ntwo\nthree\n");
    await harness.manager.dispose();
    relay.destroy();
  });

  it("keeps the open document when a local note at the new name is still being created", async () => {
    const harness = createHarness();
    const session = await openFreshlyCreatedSession(harness, "room_1", "note.md");
    const opening = harness.manager.ensureSession("room_1", "moved.md").then(() => "opened", () => "stopped");
    await vi.waitFor(() => expect(harness.sent.filter(message => message.type === "crdt_create")).toHaveLength(2));
    const create = harness.sent.filter(message => message.type === "crdt_create")[1]!;
    await ack(harness, {
      type: "remote_crdt_rename", roomId: "room_1", oldRelativePath: "note.md", relativePath: "moved.md", epoch: 0,
      renamedBy: { userId: "usr_1", displayName: "A" }
    });
    await ack(harness, { type: "crdt_created", requestId: create.requestId, roomId: "room_1", relativePath: "moved.md", documentId: "doc_1", epoch: 0, adopted: true });
    expect(await opening).toBe("stopped");
    expect(await harness.manager.ensureSession("room_1", "moved.md")).toBe(session);
  });

  it("does not give a moved note the reply for the note that took its name", async () => {
    const harness = createHarness();
    const session = await openFreshlyCreatedSession(harness, "room_1", "note.md");
    session.ytext.insert(0, "moved text");
    const step1 = harness.sent.find(message => message.type === "crdt_sync_step1")!;
    await ack(harness, {
      type: "remote_crdt_rename", roomId: "room_1", oldRelativePath: "note.md", relativePath: "moved.md", epoch: 0,
      renamedBy: { userId: "usr_1", displayName: "A" }
    });
    const replacement = new Y.Doc();
    replacement.getText(CRDT_TEXT_KEY).insert(0, "replacement");
    await ack(harness, {
      type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "note.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(replacement)).toString("base64")
    });
    expect(session.ytext.toJSON()).toBe("moved text");
    expect(harness.sent.at(-1)).toMatchObject({ type: "crdt_sync_step1", relativePath: "moved.md" });
    replacement.destroy();
  });

  it("copies the disk edit when neither the saved document nor the relay is its base", async () => {
    const store = makeDocStore();
    const relay = new Y.Doc();
    const cache = new Y.Doc();
    const path = "Board.md";
    const baseline = "shared\n";
    const copies: string[] = [];
    relay.getText(CRDT_TEXT_KEY).insert(0, baseline);
    Y.applyUpdate(cache, Y.encodeStateAsUpdate(relay));
    cache.getText(CRDT_TEXT_KEY).delete(0, 1);
    relay.getText(CRDT_TEXT_KEY).insert(baseline.length, "A later\n");
    await store.save("room_1", path, 0, Y.encodeStateAsUpdate(cache));
    const harness = createHarness({
      diskBaselineHash: () => createHash("sha256").update(baseline).digest("hex"),
      preserveRecoveredText: async (_roomId, _relativePath, text) => { copies.push(text); }
    }, store);
    harness.disk.set(`room_1/${path}`, "hared\nB unwatched\n");
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: path, crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", path);
    const step1 = harness.sent.find(message => message.type === "crdt_sync_step1")!;
    await ack(harness, {
      type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: path, epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64")
    });
    expect(session.ytext.toJSON()).toBe("hared\nA later\n");
    expect(copies).toEqual(["hared\nB unwatched\n"]);
    await harness.manager.dispose();
    cache.destroy();
    relay.destroy();
  });

  it("keeps a teammate's text and a disk edit when the note is renamed before the relay has answered", async () => {
    const store = makeDocStore();
    const relay = new Y.Doc();
    const baseline = "one\ntwo\n";
    relay.getText(CRDT_TEXT_KEY).insert(0, "one\n");
    await store.save("room_1", "note.md", 0, Y.encodeStateAsUpdate(relay));
    relay.getText(CRDT_TEXT_KEY).insert(4, "two\n");
    relay.getText(CRDT_TEXT_KEY).insert(8, "A later\n");
    const copies: string[] = [];
    const harness = createHarness({
      diskBaselineHash: () => createHash("sha256").update(baseline).digest("hex"),
      preserveRecoveredText: async (_roomId, _relativePath, text) => { copies.push(text); }
    }, store);
    harness.disk.set("room_1/note.md", `${baseline}B unwatched\n`);
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "note.md");
    const answer = () => {
      const step1 = harness.sent.filter(message => message.type === "crdt_sync_step1").at(-1)!;
      return ack(harness, {
        type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: step1.relativePath, epoch: 0,
        update: Buffer.from(Y.encodeStateAsUpdate(relay)).toString("base64")
      });
    };
    const firstSync = session.initialSync;
    // Obsidian has moved the file; the relay has not confirmed the rename yet.
    harness.disk.set("room_1/moved.md", harness.disk.get("room_1/note.md")!);
    harness.disk.delete("room_1/note.md");
    const renaming = harness.manager.renameSession("room_1", "note.md", "moved.md");
    await vi.waitFor(() => expect(harness.sent.at(-1)!.type).toBe("crdt_rename"));
    const rename = harness.sent.at(-1) as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    await answer();
    await ack(harness, { type: "crdt_renamed", requestId: rename.requestId, roomId: "room_1", oldRelativePath: "note.md", relativePath: "moved.md", epoch: 0 });
    await renaming;
    await answer();
    expect(session.ytext.toJSON()).toBe(`${baseline}A later\n`);
    expect(copies).toEqual([`${baseline}B unwatched\n`]);
    // Other queued notes did not have to wait for the rename.
    expect(await firstSync).toBe(false);
    expect(await session.initialSync).toBe(true);
    await harness.manager.dispose();
    relay.destroy();
  });

  it.each(["editor save", "slow write"])("makes no copy of the document's own text (%s)", async (when) => {
    const copies: string[] = [];
    const timers = new Map<number, () => void>();
    let nextTimer = 0;
    let slow: Promise<void> | undefined;
    const harness: Harness = createHarness({
      schedule: (fn) => { timers.set(++nextTimer, fn); return nextTimer; },
      cancel: (id) => { timers.delete(id); },
      preserveRecoveredText: async (_roomId, _relativePath, text) => { copies.push(text); },
      writeDiskTextIfUnchanged: async (roomId, relativePath, expected, text) => {
        const waiting = slow;
        slow = undefined;
        await waiting;
        if (harness.disk.get(`${roomId}/${relativePath}`) !== expected) return false;
        harness.disk.set(`${roomId}/${relativePath}`, text);
        return true;
      }
    });
    const fire = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } };
    const session = await openFreshlyCreatedSession(harness, "room_1", "note.md");
    harness.disk.set("room_1/note.md", "");
    await finishHandshake(harness, session);
    harness.manager.bindToEditor("room_1", "note.md");
    session.ytext.insert(0, "typed\n");
    harness.manager.unbindFromEditor("room_1", "note.md");
    await session.editorCloseRead;
    const receive = async (text: string) => {
      const remote = new Y.Doc();
      Y.applyUpdate(remote, Y.encodeStateAsUpdate(session.doc));
      remote.getText(CRDT_TEXT_KEY).insert(0, text);
      await ack(harness, {
        type: "remote_crdt_update", roomId: "room_1", relativePath: "note.md", epoch: 0, update: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64"),
        updatedBy: { userId: "usr_1", displayName: "A" }
      } as SyncServerMessage);
      remote.destroy();
    };
    if (when === "editor save") harness.disk.set("room_1/note.md", "typed\n");
    let release!: () => void;
    if (when === "slow write") slow = new Promise<void>((resolve) => { release = resolve; });
    await receive("A one\n");
    fire();
    await receive("A two\n");
    fire();
    if (when === "slow write") {
      // The second write must wait for the first, or it would take the older text for someone else's.
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
    }
    await vi.waitFor(() => expect(harness.disk.get("room_1/note.md")).toBe("A two\nA one\ntyped\n"));
    expect(copies).toEqual([]);
  });

  it("keeps a save that lands while unsent text is written before a delete", async () => {
    const copies: string[] = [];
    let saved = false;
    const harness: Harness = createHarness({
      preserveRecoveredText: async (_roomId, _relativePath, text) => { copies.push(text); },
      readDiskText: async (roomId, relativePath) => {
        const text = harness.disk.get(`${roomId}/${relativePath}`) ?? null;
        if (session?.unsent && !saved) {
          saved = true;
          harness.disk.set("room_1/note.md", "saved late\n");
        }
        return text;
      },
      writeDiskTextIfUnchanged: async (roomId, relativePath, expected, text) => {
        if (harness.disk.get(`${roomId}/${relativePath}`) !== expected) return false;
        harness.disk.set(`${roomId}/${relativePath}`, text);
        return true;
      }
    });
    let session: Awaited<ReturnType<CrdtSessionManager["ensureSession"]>> | undefined;
    session = await openFreshlyCreatedSession(harness, "room_1", "note.md");
    harness.disk.set("room_1/note.md", "");
    harness.manager.onDisconnected();
    session.ytext.insert(0, "unsent\n");
    session.unsent = true;
    expect(await harness.manager.flushUnsent("room_1", "note.md")).toBe(true);
    expect(harness.disk.get("room_1/note.md")).toBe("unsent\n");
    expect(copies).toContain("saved late\n");
  });

  it("sends nothing for open notes after a reconnect until a snapshot says which note holds each name", async () => {
    const unsent: Array<[string, boolean]> = [];
    const harness = createHarness({ onUnsentChanged: (_roomId, relativePath, value) => unsent.push([relativePath, value]) });
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "kept.md", crdtEpoch: 0 }, { relativePath: "taken.md", crdtEpoch: 0 }]);
    const kept = await harness.manager.ensureSession("room_1", "kept.md");
    const taken = await harness.manager.ensureSession("room_1", "taken.md");
    harness.manager.onDisconnected();
    harness.sent.length = 0;

    harness.manager.onConnected();
    kept.ytext.insert(0, "kept text");
    taken.ytext.insert(0, "old note");
    expect(harness.sent.filter((message) => message.type.startsWith("crdt_"))).toEqual([]);
    expect(unsent).toEqual([["kept.md", true], ["taken.md", true]]);

    harness.manager.onRoomVerified("room_1", ["taken.md"]);
    expect(harness.sent.filter((message) => message.type.startsWith("crdt_"))).toEqual([
      expect.objectContaining({ type: "crdt_sync_step1", relativePath: "kept.md" })
    ]);
    await ack(harness, {
      type: "crdt_sync_step1", roomId: "room_1", relativePath: "kept.md", epoch: 0,
      stateVector: Buffer.from(Y.encodeStateVector(new Y.Doc())).toString("base64")
    } as SyncServerMessage);
    expect(unsent.at(-1)).toEqual(["kept.md", false]);

    // The other name belongs to a different note: its text goes to the file, and nothing opens until it is retired.
    await expect(harness.manager.ensureSession("room_1", "taken.md")).rejects.toMatchObject({ code: "SESSION_INVALIDATED" });
    expect(await harness.manager.flushUnsent("room_1", "taken.md")).toBe(true);
    expect(harness.disk.get("room_1/taken.md")).toBe("old note");
    await harness.manager.forgetLocalDelete("room_1", "taken.md");
    expect(harness.manager.isAwaitingVerification("room_1", "taken.md")).toBe(false);
    expect(unsent.at(-1)).toEqual(["taken.md", false]);
  });

  it("holds a note opened while disconnected, or before the snapshot, until that snapshot arrives", async () => {
    const harness = createHarness();
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "first.md", crdtEpoch: 0 }, { relativePath: "second.md", crdtEpoch: 0 }]);
    harness.manager.onDisconnected();
    await harness.manager.ensureSession("room_1", "first.md");
    harness.manager.onConnected();
    await harness.manager.ensureSession("room_1", "second.md");
    expect(harness.sent.filter((message) => message.type.startsWith("crdt_"))).toEqual([]);

    harness.manager.onRoomVerified("room_1", []);
    expect(harness.sent.filter((message) => message.type.startsWith("crdt_")).map((message) => "relativePath" in message && message.relativePath))
      .toEqual(["first.md", "second.md"]);
  });

  it("counts sent text as unsent when the room closes, unless the relay has published it", async () => {
    const unsent: Array<[string, boolean]> = [];
    const harness = createHarness({ onUnsentChanged: (_roomId, relativePath, value) => unsent.push([relativePath, value]) });
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "heard.md", crdtEpoch: 0 }, { relativePath: "unheard.md", crdtEpoch: 0 }]);
    const heard = await harness.manager.ensureSession("room_1", "heard.md");
    const unheard = await harness.manager.ensureSession("room_1", "unheard.md");
    heard.ytext.insert(0, "text");
    unheard.ytext.insert(0, "text");
    const published = createHash("sha256").update("text").digest("hex");
    await harness.manager.confirmText("room_1", "heard.md", published);
    unheard.ytext.insert(4, " and more");
    await harness.manager.confirmText("room_1", "unheard.md", published);
    expect(unsent).toEqual([]);

    await harness.manager.dispose();
    expect(unsent).toEqual([["unheard.md", true]]);
    expect(await heard.initialSync).toBe(false);
  });

  it.each([true, false])("takes no update for a note that a queued operation keeps from the relay (file differs from the document: %s)", async (differs) => {
    const saved = new Y.Doc();
    saved.getText("content").insert(0, "mine");
    const docStore = makeDocStore();
    await docStore.save("room_1", "note.md", 0, Y.encodeStateAsUpdate(saved));
    let queued = true;
    const harness = createHarness({
      isPathProtectedByJournal: () => queued,
      diskBaselineHash: () => createHash("sha256").update("older").digest("hex"),
      preserveRecoveredText: async () => undefined
    }, docStore);
    harness.disk.set("room_1/note.md", differs ? "mine, edited" : "mine");
    queued = false;
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "note.md");
    queued = true;
    harness.manager.onDisconnected();
    harness.sent.length = 0;
    await harness.manager.handleRoomSnapshot("room_1", []);
    harness.manager.onRoomVerified("room_1", []);
    expect(harness.sent.filter((message) => message.type === "crdt_sync_step1")).toEqual([]);

    // A teammate gives the name, free on the relay by now, to a new note.
    const other = new Y.Doc();
    other.getText("content").insert(0, "another note");
    await harness.manager.handleServerMessage({
      type: "remote_crdt_update", roomId: "room_1", relativePath: "note.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(other)).toString("base64"), updatedBy: { userId: "u", displayName: "A" }
    } as SyncServerMessage);
    expect(session.ytext.toJSON()).toBe("mine");
    expect(session.heldUpdates ?? []).toEqual([]);
  });

  it("greets a note left out at the reconnect once no queued operation holds its name", async () => {
    let queued = false;
    const harness = createHarness({ isPathProtectedByJournal: () => queued });
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "note.md");
    queued = true;
    harness.manager.onDisconnected();
    harness.sent.length = 0;
    const greetings = () => harness.sent.filter((message) => message.type === "crdt_sync_step1").length;
    const snapshot = async () => {
      await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
      harness.manager.onRoomVerified("room_1", []);
    };
    await snapshot();
    expect(greetings()).toBe(0);
    queued = false;
    await snapshot();
    expect(greetings()).toBe(1);
    await snapshot();
    expect(greetings()).toBe(1);
  });

  it("sends nothing under a name that has no note any more, until a snapshot has one there", async () => {
    const harness = createHarness({ requestSnapshot: () => undefined });
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "note.md");
    harness.manager.onDisconnected();
    harness.sent.length = 0;
    const greetings = () => harness.sent.filter((message) => message.type === "crdt_sync_step1").length;

    await harness.manager.handleRoomSnapshot("room_1", []);
    harness.manager.onRoomVerified("room_1", []);
    expect(greetings()).toBe(0);
    expect(harness.manager.missingDocuments("room_1")).toEqual(["note.md"]);
    // Whoever waits for this note must not wait for an answer that no relay will send.
    expect(await session.initialSync).toBe(false);

    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    harness.manager.onRoomVerified("room_1", []);
    expect(greetings()).toBe(1);
    expect(harness.manager.missingDocuments("room_1")).toEqual([]);
  });

  describe("a rename that the relay does not check", () => {
    const encode = (doc: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
    const written = (text: string) => {
      const doc = new Y.Doc();
      doc.getText("content").insert(0, text);
      return doc;
    };
    type Sent<T extends SyncClientMessage["type"]> = Extract<SyncClientMessage, { type: T }>;

    /** Renames old.md to new.md up to the request for the note that the relay has moved. */
    async function renamed({ sendText, text = "mine\n", ...options }: { resent?: boolean; sendText?: boolean; text?: string; isSourceKnown?: () => boolean } = {}) {
      const preserveRecoveredText = vi.fn(async () => undefined);
      const onAnotherNoteRenamed = vi.fn();
      const harness = createHarness({ renamesAreChecked: () => false, preserveRecoveredText, onAnotherNoteRenamed });
      const last = <T extends SyncClientMessage["type"]>(type: T) => harness.sent.filter((message) => message.type === type).at(-1) as Sent<T> | undefined;
      harness.disk.set("room_1/old.md", text);
      const session = await openFreshlyCreatedSession(harness, "room_1", "old.md");
      await finishHandshake(harness, session);
      if (sendText) session.ytext.insert(0, "typed\n");
      harness.sent.length = 0;
      const renaming = harness.manager.renameSession("room_1", "old.md", "new.md", options);
      renaming.catch(() => undefined);
      await vi.waitFor(() => expect(last("crdt_rename")).toBeDefined());
      await ack(harness, {
        type: "crdt_renamed", requestId: last("crdt_rename")!.requestId, roomId: "room_1", oldRelativePath: "old.md", relativePath: "new.md", epoch: 0
      } as SyncServerMessage);
      const answer = (doc: Y.Doc) => ack(harness, {
        type: "crdt_sync_step2", requestId: last("crdt_sync_step1")!.requestId, roomId: "room_1", relativePath: "new.md", epoch: 0, update: encode(doc)
      } as SyncServerMessage);
      return { harness, session, renaming, last, answer, preserveRecoveredText, onAnotherNoteRenamed };
    }

    it("moves the document once the relay's note turns out to be the same", async () => {
      const { harness, session, renaming, last, answer } = await renamed();
      await vi.waitFor(() => expect(last("crdt_sync_step1")).toBeDefined());
      expect(session.relativePath).toBe("old.md");
      await answer(session.doc);
      await expect(renaming).resolves.toEqual({ relativePath: "new.md" });
      expect(session.relativePath).toBe("new.md");
      expect(harness.sent.filter((message) => message.type === "crdt_rename")).toHaveLength(1);
    });

    it("leaves another note where it is, also when an update of this note has reached it", async () => {
      const { harness, session, renaming, last, answer, onAnotherNoteRenamed } = await renamed();
      await vi.waitFor(() => expect(last("crdt_sync_step1")).toBeDefined());
      const other = written("theirs\n");
      // Typed after what the other note lacks, so it waits there without becoming text.
      const before = Y.encodeStateVector(session.doc);
      session.ytext.insert(session.ytext.length, "typed\n");
      Y.applyUpdate(other, Y.encodeStateAsUpdate(session.doc, before));
      expect(other.getText("content").toJSON()).toBe("theirs\n");
      await answer(other);
      await expect(renaming).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(onAnotherNoteRenamed).toHaveBeenCalledExactlyOnceWith("room_1", "old.md", "new.md");
      // Another rename, by name, could move a third note.
      expect(harness.sent.filter((message) => message.type === "crdt_rename")).toHaveLength(1);
      expect(session.ytext.toJSON()).toBe("mine\ntyped\n");
      expect(harness.sent.some((message) => message.type === "crdt_update" && message.relativePath === "new.md")).toBe(false);
    });

    it("takes an empty note for its own only while its first text may not have arrived", async () => {
      const unsent = await renamed();
      await vi.waitFor(() => expect(unsent.last("crdt_sync_step1")).toBeDefined());
      await unsent.answer(new Y.Doc());
      await expect(unsent.renaming).resolves.toEqual({ relativePath: "new.md" });

      const sent = await renamed({ sendText: true });
      await vi.waitFor(() => expect(sent.last("crdt_sync_step1")).toBeDefined());
      await sent.answer(new Y.Doc());
      await expect(sent.renaming).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it.each(["same", "empty"])("lets the note itself decide when it had left its name before the answer (the relay's note: %s)", async (relayNote) => {
      let calls = 0;
      const { session, renaming, last, answer, onAnotherNoteRenamed } = await renamed({ isSourceKnown: () => calls++ === 0 });
      await vi.waitFor(() => expect(last("crdt_sync_step1")).toBeDefined());
      // The note can have come back to its name. One without text would count as this device's new note otherwise.
      await answer(relayNote === "same" ? session.doc : new Y.Doc());
      if (relayNote === "same") await expect(renaming).resolves.toEqual({ relativePath: "new.md" });
      else await expect(renaming).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(onAnotherNoteRenamed).toHaveBeenCalledTimes(relayNote === "same" ? 0 : 1);
    });

    it("does not take another note for an empty one", async () => {
      let calls = 0;
      const { session, renaming, last, answer } = await renamed({ text: "", isSourceKnown: () => calls++ === 0 });
      await vi.waitFor(() => expect(last("crdt_sync_step1")).toBeDefined());
      await answer(written("theirs\n"));
      await expect(renaming).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(session.ytext.toJSON()).toBe("");
    });

    it("is not sent once the note has left its name", async () => {
      const harness = createHarness({ renamesAreChecked: () => false });
      await expect(harness.manager.renameSession("room_1", "old.md", "new.md", { isSourceKnown: () => false })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(harness.sent).toEqual([]);
    });

    it.each([["the text this device has", "known\n", false], ["other text", "theirs\n", true]])(
      "leaves a note without a document here in doubt unless the relay has %s", async (_what, text, inDoubt) => {
      const harness = createHarness({ renamesAreChecked: () => false, documentFileHash: () => createHash("sha256").update("known\n").digest("hex") });
      harness.manager.registerKnownEpoch("room_1", "old.md", 0);
      const find = <T extends SyncClientMessage["type"]>(type: T) => harness.sent.find((message) => message.type === type) as Sent<T> | undefined;
      const renaming = harness.manager.renameSession("room_1", "old.md", "new.md");
      await vi.waitFor(() => expect(find("crdt_rename")).toBeDefined());
      await ack(harness, { type: "crdt_renamed", requestId: find("crdt_rename")!.requestId, roomId: "room_1", oldRelativePath: "old.md", relativePath: "new.md", epoch: 0 } as SyncServerMessage);
      await vi.waitFor(() => expect(find("crdt_sync_step1")).toBeDefined());
      await ack(harness, { type: "crdt_sync_step2", requestId: find("crdt_sync_step1")!.requestId, roomId: "room_1", relativePath: "new.md", epoch: 0, update: encode(written(text)) } as SyncServerMessage);
      await expect(renaming).resolves.toEqual({ relativePath: "new.md" });
      expect((harness.manager as unknown as { doubtedKeys: Set<string> }).doubtedKeys.size).toBe(inDoubt ? 1 : 0);
    });

    it("does not take a lost connection for a refusal", async () => {
      const { harness, session, renaming, last } = await renamed();
      await vi.waitFor(() => expect(last("crdt_sync_step1")).toBeDefined());
      harness.manager.onDisconnected();
      const error = await renaming.then(() => undefined, (reason: Error) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(CrdtRejectedError);
      expect(session.relativePath).toBe("old.md");
    });

    it.each(["sent again", "without an answer"])("compares the note under the new name before they join (%s)", async (how) => {
      const { harness, session, renaming, last, answer, preserveRecoveredText } = await renamed({ resent: how === "sent again" });
      if (how === "without an answer") {
        await vi.waitFor(() => expect(last("crdt_sync_step1")).toBeDefined());
        await ack(harness, { type: "crdt_rejected", requestId: last("crdt_sync_step1")!.requestId, roomId: "room_1", relativePath: "new.md", code: "NOT_FOUND", message: "none" } as SyncServerMessage);
        harness.sent.length = 0;
      }
      await renaming;
      expect(session.unproven).toBe(true);
      harness.disk.set("room_1/new.md", "mine\n");
      await vi.waitFor(() => expect(last("crdt_sync_step1")).toBeDefined());
      await answer(written("theirs\n"));
      await vi.waitFor(() => expect(harness.disk.get("room_1/new.md")).toBe("theirs\n"));
      expect(preserveRecoveredText).toHaveBeenCalledWith("room_1", "new.md", "mine\n", null);
      expect(harness.sent.some((message) => message.type === "crdt_sync_step2" || message.type === "crdt_update")).toBe(false);
    });
  });

  describe("text typed before the editor is attached", () => {
    const openNote = async (file: string, relayText = file) => {
      const harness = createHarness();
      harness.disk.set("room_1/note.md", file);
      const session = await openFreshlyCreatedSession(harness, "room_1", "note.md");
      if (relayText !== file) {
        const teammate = new Y.Doc();
        Y.applyUpdate(teammate, Y.encodeStateAsUpdate(session.doc));
        reconcileYTextWithDiskText(teammate.getText("content"), relayText, undefined);
        Y.applyUpdate(session.doc, Y.encodeStateAsUpdate(teammate));
      }
      return { harness, session, take: (text: string, ...earlier: string[]) => harness.manager.takeTypedText(session, text, earlier) };
    };

    it.each([
      ["at the start", "hello", "EXTRAhello"], ["inside a line", "hello", "helEXTRAlo"], ["at the end", "hello", "helloEXTRA"],
      ["in an empty note", "", "typed"], ["over old text", "one two", "one 2"], ["as a deletion", "one\ntwo\n", "two\n"]
    ])("takes it in %s", async (_where, file, typed) => {
      const { session, take } = await openNote(file);
      expect(take(typed, file)).toBe(true);
      expect(session.ytext.toJSON()).toBe(typed);
    });

    it("keeps what a teammate wrote in the meantime", async () => {
      const { session, take } = await openNote("one\ntwo\n", "zero\none\ntwo\n");
      expect(take("one\n2\n", "one\ntwo\n", "one\n\n")).toBe(true);
      expect(session.ytext.toJSON()).toBe("zero\none\n2\n");
    });

    it("counts only what was typed after the text that the document already has", async () => {
      const { harness, session, take } = await openNote("a\n");
      harness.disk.set("room_1/note.md", "a\nb\n");
      await harness.manager.ensureSession("room_1", "note.md");
      session.ytext.insert(0, "A's\n");
      expect(take("a\nb\nc\n", "a\n", "a\nb\n")).toBe(true);
      expect(session.ytext.toJSON()).toBe("A's\na\nb\nc\n");
      // Taken back since it was saved.
      const undone = await openNote("a\n");
      undone.harness.disk.set("room_1/note.md", "a\nb\n");
      await undone.harness.manager.ensureSession("room_1", "note.md");
      expect(undone.take("a\n", "a\n", "a\nb\n")).toBe(true);
      expect(undone.session.ytext.toJSON()).toBe("a\n");
    });

    it("does not take text in again that the document got from the file", async () => {
      const { harness, session, take } = await openNote("a\n");
      harness.disk.set("room_1/note.md", "a\nb\n");
      await harness.manager.ensureSession("room_1", "note.md");
      // A teammate's text goes to the file, and the editor has not loaded it yet.
      const teammate = new Y.Doc();
      Y.applyUpdate(teammate, Y.encodeStateAsUpdate(session.doc));
      teammate.getText("content").insert(0, "A's\n");
      await harness.manager.handleServerMessage({
        type: "remote_crdt_update", roomId: "room_1", relativePath: "note.md", epoch: session.epoch,
        update: Buffer.from(Y.encodeStateAsUpdate(teammate)).toString("base64"), updatedBy: { userId: "a", displayName: "A" }
      } as SyncServerMessage);
      await vi.waitFor(() => expect(harness.disk.get("room_1/note.md")).toBe("A's\na\nb\n"), { timeout: 3_000 });
      await vi.waitFor(() => expect(session.baseText).toBe("A's\na\nb\n"));
      expect(take("a\nb\n", "a\n")).toBe(true);
      expect(session.ytext.toJSON()).toBe("A's\na\nb\n");
      expect(take("a\nb\nc\n", "a\n", "a\nb\n")).toBe(true);
      expect(session.ytext.toJSON()).toBe("A's\na\nb\nc\n");
    });

    it("does not merge what was typed in a file that is kept as a copy", async () => {
      const { session, take } = await openNote("relay\n");
      session.baseText = session.copiedText = "own\n";
      expect(take("own\n", "own\n")).toBe(true);
      expect(take("own\ntyped\n", "own\n")).toBe(false);
      expect(session.ytext.toJSON()).toBe("relay\n");
    });

    it("does not take an editor that only shows older text for a deletion", async () => {
      const { session, take } = await openNote("one\n", "one\ntwo\n");
      expect(take("one\n", "")).toBe(true);
      expect(session.ytext.toJSON()).toBe("one\ntwo\n");
    });

    it("leaves it to the caller when nothing shows which text it was typed in", async () => {
      const { session, take } = await openNote("one\n");
      expect(take("other\n", "oth\n")).toBe(false);
      expect(session.ytext.toJSON()).toBe("one\n");
      expect(take("on", "o")).toBe(false);
      expect(take("one\n", "on")).toBe(true);
    });

    it("takes typing in once when two panes of the note show parts of it", async () => {
      const { session, take } = await openNote("one\n");
      session.ytext.insert(0, "A's\n");
      expect(take("one\ntyped\n", "one\n")).toBe(true);
      expect(take("one\nty\n", "one\n")).toBe(true);
      expect(session.ytext.toJSON()).toBe("A's\none\ntyped\n");
      expect(take("one\ntyped more\n", "one\n", "one\nty\n")).toBe(true);
      expect(session.ytext.toJSON()).toBe("A's\none\ntyped more\n");
    });

    it.each([["another line", "A's\none\n"], ["the same line", "A's one\n"]])("takes in once what Obsidian put into the editor from the file (%s)", async (_place, withTeammate) => {
      const { session, take } = await openNote("one\n");
      reconcileYTextWithDiskText(session.ytext, withTeammate, null);
      expect(take(`${withTeammate}typed\n`, "one\n", "one\ntyped\n")).toBe(true);
      expect(session.ytext.toJSON()).toBe(`${withTeammate}typed\n`);
    });
  });

  it.each(["the caller", "the tracking"])("deletes the saved document of a note that was not opened, at the epoch known to %s", async (source) => {
    const docStore = makeDocStore();
    const saved = new Y.Doc();
    saved.getText("content").insert(0, "deleted note");
    await docStore.save("room_1", "note.md", 3, Y.encodeStateAsUpdate(saved));
    const { manager } = createHarness({ noteIdentity: () => source === "the tracking" ? { fileId: "file_1", epoch: 3 } : undefined }, docStore);
    await manager.forgetLocalDelete("room_1", "note.md", source === "the caller" ? 3 : undefined);
    // Left there, the next note of this name and epoch would open with its text.
    expect(await docStore.load("room_1", "note.md", 3)).toBeNull();
  });

  describe("a document that can be another note's", () => {
    const NOTE = { fileId: "file_1", epoch: 0 };
    const stateOf = (text: string) => {
      const doc = new Y.Doc();
      if (text) doc.getText("content").insert(0, text);
      return Y.encodeStateAsUpdate(doc);
    };
    const snapshotOf = (identified: boolean) => [{ relativePath: "note.md", crdtEpoch: 0, ...(identified && { fileIdentity: NOTE }) }];

    /** A device with a saved document "mine" for note.md, and a file with the same text. */
    async function withSavedNote(overrides: Partial<CrdtSessionManagerDeps> = {}) {
      const saved = stateOf("mine");
      const docStore = makeDocStore();
      await docStore.save("room_1", "note.md", 0, saved, false, NOTE.fileId);
      const preserveRecoveredText = vi.fn(async () => undefined);
      const harness = createHarness({ noteIdentity: () => NOTE, requestSnapshot: () => undefined, preserveRecoveredText, ...overrides }, docStore);
      harness.disk.set("room_1/note.md", "mine");
      const answer = async (state: Uint8Array) => {
        const step1 = harness.sent.filter((message) => message.type === "crdt_sync_step1").at(-1) as { requestId: string };
        await ack(harness, {
          type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "note.md", epoch: 0, update: Buffer.from(state).toString("base64")
        });
      };
      return { harness, saved, answer, preserveRecoveredText, isUnproven: () => harness.manager.isAwaitingVerification("room_1", "note.md") };
    }

    it.each([true, false])("waits for proof when it opens unless the snapshot names the note (named: %s)", async (named) => {
      const { harness, isUnproven } = await withSavedNote();
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(named));
      await harness.manager.ensureSession("room_1", "note.md");
      expect(isUnproven()).toBe(!named);
    });

    it.each(["file_1", "file_2"])("waits for proof when the relay opens another note than the tracked one (%s)", async (documentId) => {
      const { harness, isUnproven } = await withSavedNote();
      const opening = harness.manager.ensureSession("room_1", "note.md");
      await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
      const { requestId } = harness.sent.find((message) => message.type === "crdt_create") as { requestId: string };
      await ack(harness, { type: "crdt_created", requestId, roomId: "room_1", relativePath: "note.md", documentId, epoch: 0, adopted: true });
      await opening;
      expect(isUnproven()).toBe(documentId === "file_2");
    });

    it.each([true, false])("waits for proof after a reconnect to a relay that names no notes (names them: %s)", async (named) => {
      const { harness, saved, answer, isUnproven } = await withSavedNote();
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(true));
      await harness.manager.ensureSession("room_1", "note.md");
      await answer(saved);
      harness.manager.onDisconnected();
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(named));
      harness.manager.onRoomVerified("room_1", []);
      expect(isUnproven()).toBe(!named);
    });

    it.each([
      ["cannot be read", true], ["keeps changing", true], ["cannot be read", false]
    ])("tries again to give way to another note when its file %s (synced before: %s)", async (failure, syncedBefore) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      let failing = false;
      const disk = () => harness.disk;
      const { harness, saved, answer, preserveRecoveredText } = await withSavedNote({
        readDiskText: async (roomId, path) => {
          if (failing && failure === "cannot be read") throw new Error("EBUSY");
          return disk().get(`${roomId}/${path}`) ?? null;
        },
        writeDiskTextIfUnchanged: async (roomId, path, expected, text) => {
          if ((failing && failure === "keeps changing") || disk().get(`${roomId}/${path}`) !== expected) return false;
          disk().set(`${roomId}/${path}`, text);
          return true;
        }
      });
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(syncedBefore));
      await harness.manager.ensureSession("room_1", "note.md");
      if (syncedBefore) {
        await answer(saved);
        harness.manager.onDisconnected();
        await harness.manager.handleRoomSnapshot("room_1", snapshotOf(false));
        harness.manager.onRoomVerified("room_1", []);
      }
      const requests = () => harness.sent.filter((message) => message.type === "crdt_sync_step1").length;
      const asked = requests();
      failing = true;
      await answer(stateOf("another note"));
      expect(harness.disk.get("room_1/note.md")).toBe("mine");
      failing = false;
      await vi.waitFor(() => expect(requests()).toBe(asked + 1), 5_000);
      await answer(stateOf("another note"));
      expect(harness.disk.get("room_1/note.md")).toBe("another note");
      expect(preserveRecoveredText).toHaveBeenCalledWith("room_1", "note.md", "mine", null);
    }, 10_000);

    it("copies a file that is written all the time only once it is left alone", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      let writes = 0;
      let busy = true;
      const disk = () => harness.disk;
      const copies = new Set<string>();
      const { harness, answer } = await withSavedNote({
        readDiskText: async (roomId, path) => {
          if (busy) disk().set(`${roomId}/${path}`, `line ${++writes}`);
          return disk().get(`${roomId}/${path}`) ?? null;
        },
        writeDiskTextIfUnchanged: async (roomId, path, _expected, text) => {
          if (busy) return false;
          disk().set(`${roomId}/${path}`, text);
          return true;
        },
        preserveRecoveredText: async (_roomId, _path, text) => { copies.add(text); }
      });
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(false));
      await harness.manager.ensureSession("room_1", "note.md");
      const asked = () => harness.sent.filter((message) => message.type === "crdt_sync_step1").length;
      const retry = async () => {
        const before = asked();
        await answer(stateOf("another note"));
        await vi.waitFor(() => expect(asked()).toBe(before + 1), 15_000);
      };
      await retry();
      const afterFirst = copies.size;
      await retry();
      expect(copies.size).toBe(afterFirst);
      busy = false;
      await answer(stateOf("another note"));
      expect(harness.disk.get("room_1/note.md")).toBe("another note");
      expect(copies).toContain(`line ${writes}`);
    }, 40_000);

    it("does not copy what is typed at every try while the file of another note's name is held", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      let held = true;
      let copyFails = true;
      const mineSha256 = createHash("sha256").update("mine").digest("hex");
      const disk = () => harness.disk;
      const copies: string[] = [];
      const { harness, answer } = await withSavedNote({
        // The program lets others read the file.
        writeDiskTextIfUnchanged: async (roomId, path, expected, text) => {
          if (held) throw new Error("EBUSY");
          if (disk().get(`${roomId}/${path}`) !== expected) return false;
          disk().set(`${roomId}/${path}`, text);
          return true;
        },
        diskBaselineHash: () => mineSha256,
        preserveRecoveredText: async (_roomId, _path, text) => {
          if (copyFails) { copyFails = false; throw new Error("ENOSPC"); }
          if (!copies.includes(text)) copies.push(text);
        }
      });
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(false));
      const session = await harness.manager.ensureSession("room_1", "note.md");
      for (const typed of ["a", "b", "c"]) {
        session.doc.transact(() => session.ytext.insert(session.ytext.length, typed), "typing");
        const { length } = harness.sent.filter((message) => message.type === "crdt_sync_step1");
        await answer(stateOf("another note"));
        // The first copy fails. The next one is there before the file is touched, and no try adds another.
        expect(copies).toEqual(typed === "a" ? [] : ["mineab"]);
        copyFails = typed === "c";
        if (typed !== "c") await vi.waitFor(() => expect(harness.sent.filter((message) => message.type === "crdt_sync_step1").length).toBe(length + 1), 9_000);
        else held = false;
      }
      const asked = () => harness.sent.filter((message) => message.type === "crdt_sync_step1").length;
      let before = asked();
      await vi.waitFor(() => expect(asked()).toBe(before + 1), 15_000);
      before = asked();
      await answer(stateOf("another note"));
      expect(harness.disk.get("room_1/note.md")).toBe("another note");
      // The tab was loaded from the file again before the copy could be written.
      session.doc.transact(() => { session.ytext.delete(0, session.ytext.length); session.ytext.insert(0, "another note"); }, "reload");
      await vi.waitFor(() => expect(asked()).toBe(before + 1), 30_000);
      await answer(stateOf("another note"));
      expect(copies).toEqual(["mineab", "mineabc"]);
      expect(harness.disk.get("room_1/note.md")).toBe("another note");
    }, 60_000);

    it("waits for proof when the tracking learned the name's note only after the connection was lost", async () => {
      let tracked: typeof NOTE | undefined;
      const { harness, saved, answer, isUnproven } = await withSavedNote({ noteIdentity: () => tracked, unidentifiedNote: () => !tracked });
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(false));
      await harness.manager.ensureSession("room_1", "note.md");
      await answer(saved);
      expect(isUnproven()).toBe(false);
      harness.manager.onDisconnected();
      tracked = NOTE;
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(true));
      harness.manager.onRoomVerified("room_1", []);
      expect(isUnproven()).toBe(true);
    });

    it("stays the tracked note's while the relay has no text of it yet", async () => {
      const { harness, answer, preserveRecoveredText, isUnproven } = await withSavedNote();
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(true));
      const session = await harness.manager.ensureSession("room_1", "note.md");
      await answer(stateOf(""));
      expect(isUnproven()).toBe(false);
      expect(harness.manager.isSessionOpen("room_1", "note.md")).toBe(true);
      expect(session.ytext.toJSON()).toBe("mine");
      expect(preserveRecoveredText).not.toHaveBeenCalled();
    });

    it("stays the note created here, untracked as yet, while the relay has no text of it", async () => {
      const preserveRecoveredText = vi.fn(async () => undefined);
      const harness = createHarness({ unidentifiedNote: () => true, requestSnapshot: () => undefined, preserveRecoveredText });
      harness.disk.set("room_1/note.md", "mine");
      const session = await openFreshlyCreatedSession(harness, "room_1", "note.md");
      harness.manager.onDisconnected();
      harness.sent.length = 0;
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(false));
      harness.manager.onRoomVerified("room_1", []);
      expect(harness.manager.isAwaitingVerification("room_1", "note.md")).toBe(true);
      await finishHandshake(harness, session);
      expect(harness.manager.isAwaitingVerification("room_1", "note.md")).toBe(false);
      expect(session.ytext.toJSON()).toBe("mine");
      expect(preserveRecoveredText).not.toHaveBeenCalled();
    });

    // The file was recorded empty, or never, and the text that arrived just before the plugin stopped is only in the document.
    it.each([
      { file: "", recorded: "" }, { file: "mine\n", recorded: "" }, { file: "mine\n", recorded: undefined }
    ])("does not take text for deleted that had not reached the file before a restart ($file, $recorded)", async ({ file, recorded }) => {
      const saved = stateOf("mine\nand a teammate's\n");
      const docStore = makeDocStore();
      await docStore.save("room_1", "note.md", 0, saved);
      const { harness, answer, preserveRecoveredText } = await withSavedNote({
        docStore, diskBaselineHash: () => recorded === undefined ? undefined : createHash("sha256").update(recorded).digest("hex")
      });
      harness.disk.set("room_1/note.md", file);
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(true));
      const session = await harness.manager.ensureSession("room_1", "note.md");
      expect(session.ytext.toJSON()).toBe("mine\nand a teammate's\n");
      await answer(saved);
      expect(session.ytext.toJSON()).toBe("mine\nand a teammate's\n");
      await vi.waitFor(() => expect(harness.disk.get("room_1/note.md")).toBe("mine\nand a teammate's\n"));
      expect(preserveRecoveredText).not.toHaveBeenCalled();
    });

    it("takes no answer to a handshake that began before the note left its name", async () => {
      const { harness, answer } = await withSavedNote();
      await harness.manager.handleRoomSnapshot("room_1", snapshotOf(true));
      const session = await harness.manager.ensureSession("room_1", "note.md");
      harness.manager.holdMissingDocument("room_1", "note.md");
      await answer(stateOf("the next note there"));
      expect(session.ytext.toJSON()).toBe("mine");
    });
  });

  it("ends a queued operation's wait for a note when the connection is lost", async () => {
    const harness = createHarness();
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    const waiting = harness.manager.syncNote("room_1", "note.md");
    const outcome = expect(waiting).rejects.toThrow("The connection to the server was lost");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_sync_step1")).toBe(true));
    harness.manager.onDisconnected();
    await outcome;
    await expect(harness.manager.syncNote("room_1", "note.md")).rejects.toThrow("The connection to the server was lost");
  });

  it("counts text sent in answer to the relay's handshake as unsent when the relay then refuses it", async () => {
    const saved = new Y.Doc();
    saved.getText("content").insert(0, "from the last run");
    const docStore = makeDocStore();
    await docStore.save("room_1", "note.md", 0, Y.encodeStateAsUpdate(saved));
    const unsent: Array<[string, boolean]> = [];
    const harness = createHarness({ onUnsentChanged: (_roomId, relativePath, value) => unsent.push([relativePath, value]), requestSnapshot: () => undefined }, docStore);
    harness.disk.set("room_1/note.md", "from the last run");
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "note.md");
    expect(session.ytext.toJSON()).toBe("from the last run");
    const relayKnows = (doc: Y.Doc) => ({
      type: "crdt_sync_step1", roomId: "room_1", relativePath: "note.md", epoch: 0,
      stateVector: Buffer.from(Y.encodeStateVector(doc)).toString("base64")
    }) as SyncServerMessage;
    const refused = { type: "crdt_rejected", roomId: "room_1", relativePath: "note.md", code: "NOT_FOUND", message: "gone" } as SyncServerMessage;

    await harness.manager.handleServerMessage(relayKnows(new Y.Doc()));
    expect(harness.sent.some((message) => message.type === "crdt_sync_step2")).toBe(true);
    expect(unsent).toEqual([]);
    await harness.manager.handleServerMessage(refused);
    expect(unsent).toEqual([["note.md", true]]);
  });

  it("does not count a handshake answer without news for the relay as unsent text", async () => {
    const saved = new Y.Doc();
    saved.getText("content").insert(0, "shared");
    const docStore = makeDocStore();
    await docStore.save("room_1", "note.md", 0, Y.encodeStateAsUpdate(saved));
    const unsent: Array<[string, boolean]> = [];
    const harness = createHarness({ onUnsentChanged: (_roomId, relativePath, value) => unsent.push([relativePath, value]), requestSnapshot: () => undefined }, docStore);
    harness.disk.set("room_1/note.md", "shared");
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "note.md");
    await harness.manager.handleServerMessage({
      type: "crdt_sync_step1", roomId: "room_1", relativePath: "note.md", epoch: 0,
      stateVector: Buffer.from(Y.encodeStateVector(saved)).toString("base64")
    } as SyncServerMessage);
    await harness.manager.handleServerMessage({ type: "crdt_rejected", roomId: "room_1", relativePath: "note.md", code: "NOT_FOUND", message: "gone" } as SyncServerMessage);
    expect(unsent).toEqual([]);
  });

  it("records the file of a new note soon after it was created, without waiting for another change", async () => {
    const timers: Array<{ run: () => void; delayMs: number }> = [];
    const onDocumentSaved = vi.fn();
    const docStore = makeDocStore();
    const harness = createHarness({
      onDocumentSaved,
      schedule: (run, delayMs) => { timers.push({ run, delayMs }); return timers.length - 1; },
      cancel: (handle) => { timers[handle as number]!.run = () => undefined; }
    }, docStore);
    harness.disk.set("room_1/new.md", "new\n");
    const session = await openFreshlyCreatedSession(harness, "room_1", "new.md");
    const answer = async () => {
      const step1 = harness.sent.find((message) => message.type === "crdt_sync_step1") as { requestId: string };
      await harness.manager.handleServerMessage({
        type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "new.md", epoch: 0,
        update: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())).toString("base64")
      } as SyncServerMessage);
      expect(await session.initialSync).toBe(true);
    };
    for (const timer of timers.splice(0)) timer.run();
    await vi.waitFor(async () => expect(await docStore.load("room_1", "new.md", 0)).toBeTruthy());
    // Only a note that the relay has answered for counts as shared.
    expect(onDocumentSaved).not.toHaveBeenCalled();
    await answer();
    await vi.waitFor(() => expect(onDocumentSaved).toHaveBeenCalledWith("room_1", "new.md", createHash("sha256").update("new\n").digest("hex")));
  });

  it("does not send an unidentified document to a relay with no shared history", async () => {
    const copies: string[] = [];
    const harness = createHarness({
      unidentifiedNote: () => true,
      preserveRecoveredText: async (_roomId, _relativePath, text) => { copies.push(text); }
    });
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "note.md");
    harness.manager.onDisconnected();
    session.ytext.insert(0, "offline");
    harness.sent.length = 0;
    harness.manager.onConnected();
    harness.manager.onRoomVerified("room_1", []);
    const [step1] = harness.sent.filter((message) => message.type === "crdt_sync_step1") as Array<{ requestId: string }>;
    const empty = new Y.Doc();
    await harness.manager.handleServerMessage({
      type: "crdt_sync_step2", requestId: step1!.requestId, roomId: "room_1", relativePath: "note.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
    } as SyncServerMessage);
    harness.sent.length = 0;
    await harness.manager.handleServerMessage({
      type: "crdt_sync_step1", roomId: "room_1", relativePath: "note.md", epoch: 0,
      stateVector: Buffer.from(Y.encodeStateVector(empty)).toString("base64")
    } as SyncServerMessage);
    expect(copies).toEqual(["offline"]);
    expect(harness.sent.some((message) => message.type === "crdt_sync_step2")).toBe(false);
  });

  it("keeps a new disk save received while preserving the old note before adopting an empty replacement", async () => {
    const copies: string[] = [];
    const path = "room_1/note.md";
    const harness = createHarness({
      unidentifiedNote: () => true,
      preserveRecoveredText: async (_roomId, _relativePath, text) => {
        copies.push(text);
        if (text === "first disk edit") harness.disk.set(path, "last disk edit");
      }
    });
    await harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "note.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "note.md");
    harness.manager.onDisconnected();
    session.ytext.insert(0, "offline editor text");
    harness.disk.set(path, "first disk edit");
    harness.sent.length = 0;
    harness.manager.onConnected();
    harness.manager.onRoomVerified("room_1", []);
    const step1 = harness.sent.find(message => message.type === "crdt_sync_step1")!;
    const empty = new Y.Doc();
    await ack(harness, {
      type: "crdt_sync_step2", requestId: step1.requestId, roomId: "room_1", relativePath: "note.md", epoch: 0,
      update: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
    });
    empty.destroy();
    expect(harness.disk.get(path)).toBe("");
    expect(copies).toEqual(["offline editor text", "first disk edit", "last disk edit"]);
  });

  // A rejection can arrive for a path this device has already renamed away from: an edit typed in the
  // rename-ack window goes out under the old path, and the server answers NOT_FOUND once the rename has
  // committed. Recovering that would crdt_create the old path again - recreating exactly the duplicate the
  // rename protocol exists to prevent.
  it("does not re-create a document for a path it has already renamed away from", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "a.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "a.md");

    const renamePromise = harness.manager.renameSession("room_1", "a.md", "b.md");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    const renameMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    await ack(harness, {
      type: "crdt_renamed",
      requestId: renameMessage.requestId,
      roomId: "room_1",
      oldRelativePath: "a.md",
      relativePath: "b.md",
      epoch: 0
    });
    await renamePromise;
    harness.sent.length = 0;

    // The late rejection of an update that was sent under the old path, after the rename committed.
    await ack(harness, {
      type: "crdt_rejected",
      roomId: "room_1",
      relativePath: "a.md",
      code: "NOT_FOUND",
      message: "No CRDT document exists at this path yet - send crdt_create first."
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(false);
    expect(harness.manager.isSessionOpen("room_1", "a.md")).toBe(false);
    expect(harness.manager.isSessionOpen("room_1", "b.md")).toBe(true);
  });

  it("rejects an in-flight first-create when the connection drops", async () => {
    const harness = createHarness();
    const opening = harness.manager.ensureSession("room_1", "fresh.md", { brandNewNote: true });
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));

    harness.manager.onDisconnected();

    await expect(opening).rejects.toThrow(/connection to the server was lost/i);
  });

  // Same round: an edit typed while a rename awaited its ack was forwarded under the old path and
  // rejected there, then sat unsent until some later reconnect happened to run a handshake. Rekeying now
  // starts one immediately, which re-offers whatever the document holds under the path it really lives at.
  it("starts a handshake after a rename so an edit made in the ack window is re-offered", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "a.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "a.md");

    const renamePromise = harness.manager.renameSession("room_1", "a.md", "b.md");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    const renameMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;

    // Typed in the window between sending crdt_rename and receiving its ack.
    session.doc.transact(() => session.ytext.insert(0, "typed mid-rename"), null);
    harness.sent.length = 0;

    await ack(harness, {
      type: "crdt_renamed",
      requestId: renameMessage.requestId,
      roomId: "room_1",
      oldRelativePath: "a.md",
      relativePath: "b.md",
      epoch: 0
    });
    await renamePromise;

    // A handshake goes out for the *new* path, which is what carries the mid-rename edit to the server.
    const step1 = harness.sent.find((message) => message.type === "crdt_sync_step1") as Extract<SyncClientMessage, { type: "crdt_sync_step1" }>;
    expect(step1).toMatchObject({ roomId: "room_1", relativePath: "b.md", epoch: 0 });
    expect(session.ytext.toString()).toBe("typed mid-rename");
  });

  it("rejects a failed rename with the server's error code so the caller can tell FILE_EXISTS from NOT_FOUND", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "a.md", crdtEpoch: 0 }]);
    await harness.manager.ensureSession("room_1", "a.md");

    const renamePromise = harness.manager.renameSession("room_1", "a.md", "taken.md");
    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_rename")).toBe(true));
    const renameMessage = harness.sent.find((message) => message.type === "crdt_rename") as Extract<SyncClientMessage, { type: "crdt_rename" }>;
    await ack(harness, {
      type: "crdt_rejected",
      requestId: renameMessage.requestId,
      roomId: "room_1",
      relativePath: "taken.md",
      code: "FILE_EXISTS",
      message: "A file already exists at the new path."
    });

    await expect(renamePromise).rejects.toMatchObject({ code: "FILE_EXISTS" });
  });
});

describe("CrdtSessionManager - concurrent ensureSession calls for a brand-new path", () => {
  it("[audit fix] coalesces concurrent callers onto a single crdt_create instead of one per caller", async () => {
    const harness = createHarness();

    const first = harness.manager.ensureSession("room_1", "Board.md");
    const second = harness.manager.ensureSession("room_1", "Board.md");

    await vi.waitFor(() => expect(harness.sent.some((message) => message.type === "crdt_create")).toBe(true));
    const createMessages = harness.sent.filter((message) => message.type === "crdt_create");
    expect(createMessages).toHaveLength(1);

    const createMessage = createMessages[0] as Extract<SyncClientMessage, { type: "crdt_create" }>;
    await ack(harness, { type: "crdt_created", requestId: createMessage.requestId, roomId: "room_1", relativePath: "Board.md", documentId: "file_1", epoch: 0 });

    const [firstSession, secondSession] = await Promise.all([first, second]);
    expect(firstSession).toBe(secondSession);
  });
});

describe("CrdtSessionManager - room disposal", () => {
  it.each(["room", "manager"])("invalidates a pending disk read when the %s is disposed", async (target) => {
    const started = deferred();
    const gate = deferred();
    const h = createHarness({ readDiskText: async () => { started.resolve(); await gate.promise; return "retired local identity"; } });
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0 }]);
    const opening = h.manager.ensureSession("r", "Note.md");
    const result = opening.then(() => "opened", (error: unknown) => error);
    await started.promise;
    await (target === "room" ? h.manager.disposeRoom("r") : h.manager.dispose());
    gate.resolve();
    expect(await result).toMatchObject({ code: "SESSION_INVALIDATED" });
    expect(h.manager.isSessionOpen("r", "Note.md")).toBe(false);
    await h.manager.dispose();
  });

  it("deletes all persisted state for a room and drops its in-memory sessions", async () => {
    const adapter = new FakeDataAdapter();
    const docStore = makeDocStore(adapter);
    const harness = createHarness({}, docStore);
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    await docStore.save("room_1", "Board.md", 0, Y.encodeStateAsUpdate(session.doc));

    await harness.manager.disposeRoom("room_1");

    expect(harness.manager.isSessionOpen("room_1", "Board.md")).toBe(false);
    expect(await docStore.load("room_1", "Board.md", 0)).toBeNull();
  });

  it("detaches the update forwarder and destroys every retired Y.Doc", async () => {
    const harness = createHarness();
    harness.manager.handleRoomSnapshot("room_1", [{ relativePath: "Board.md", crdtEpoch: 0 }]);
    const session = await harness.manager.ensureSession("room_1", "Board.md");
    const destroyed = vi.fn();
    session.doc.on("destroy", destroyed);
    harness.sent.length = 0;

    await harness.manager.disposeRoom("room_1");
    session.doc.transact(() => session.ytext.insert(0, "stale owner"), null);

    expect(destroyed).toHaveBeenCalledOnce();
    expect(harness.sent.filter((message) => message.type === "crdt_update")).toHaveLength(0);
  });
});


describe("portable CRDT identity", () => {
  it("adopts snapshot spelling and shares a session for case/NFD aliases", async () => {
    const h = createHarness();
    h.disk.set("r/cafe\u0301.MD", "disk");
    h.manager.handleRoomSnapshot("r", [{ relativePath: "Café.md", crdtEpoch: 3 }]);
    const opening = h.manager.ensureSession("r", "cafe\u0301.MD");
    await vi.waitFor(() => expect(h.sent.length).toBeGreaterThan(0));
    expect(h.sent.some((m) => m.type === "crdt_create")).toBe(false);
    const session = await opening;
    expect(session.relativePath).toBe("Café.md");
    expect(session.ytext.toString()).toBe("");
    expect(h.manager.isSessionOpen("r", "CAFÉ.MD")).toBe(true);
    expect(await h.manager.ensureSession("r", "Café.md")).toBe(session);
    h.manager.dispose();
  });

  it("blocks quarantined aliases before session creation and reconnect handshake", async () => {
    const h = createHarness();
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    h.manager.handleRoomSnapshot("r", [{ relativePath: "note.md", crdtEpoch: 2, pathCollision: true }]);
    const sentBefore = h.sent.length;
    h.manager.onConnected();
    expect(h.sent).toHaveLength(sentBefore);
    await expect(h.manager.ensureSession("r", "NOTE.MD")).rejects.toMatchObject({ code: "PATH_COLLISION" });
    expect(h.sent).toHaveLength(sentBefore);
    expect(session.ytext.toString()).toBe("");
    h.manager.dispose();
  });
});


describe("CRDT collision recovery", () => {
  it("preserves and retires quarantined cached identities absent from the authoritative snapshot", async () => {
    const store = makeDocStore();
    const doc = new Y.Doc();
    doc.getText(CRDT_TEXT_KEY).insert(0, "absent unique cache");
    await store.save("r", "Gone.md", 0, Y.encodeStateAsUpdate(doc));
    await store.save("other", "Elsewhere.md", 0, Y.encodeStateAsUpdate(doc));
    const preserved = vi.fn(async () => undefined);
    const h = createHarness({ preserveRecoveredText: preserved }, store);
    await h.manager.handleRoomSnapshot("other", [{ relativePath: "Elsewhere.md", pathCollision: true }]);
    await h.manager.handleRoomSnapshot("r", [], ["Gone.md"]);
    expect(preserved).toHaveBeenCalledWith("r", "Gone.md", "absent unique cache", null);
    expect(await store.load("r", "Gone.md", 0)).toBeNull();
    expect(await h.manager.ensureSessionIfKnown("r", "Gone.md")).toBeUndefined();
    h.manager.registerKnownEpoch("r", "Gone.md", 7);
    expect((await h.manager.ensureSession("r", "Gone.md")).epoch).toBe(7);
    expect(await store.load("other", "Elsewhere.md", 0)).not.toBeNull();
    await expect(h.manager.ensureSession("other", "Elsewhere.md")).rejects.toMatchObject({ code: "PATH_COLLISION" });
    doc.destroy();
    await h.manager.dispose();
  });

  it("retains an absent quarantined cache and pause when preservation fails", async () => {
    const store = makeDocStore();
    const doc = new Y.Doc();
    doc.getText(CRDT_TEXT_KEY).insert(0, "absent unique cache");
    await store.save("r", "Gone.md", 0, Y.encodeStateAsUpdate(doc));
    const h = createHarness({ preserveRecoveredText: async () => { throw new Error("copy failed"); } }, store);
    await expect(h.manager.handleRoomSnapshot("r", [], ["Gone.md"])).rejects.toThrow("copy failed");
    expect(await store.load("r", "Gone.md", 0)).not.toBeNull();
    await expect(h.manager.ensureSession("r", "GONE.MD")).rejects.toMatchObject({ code: "PATH_COLLISION" });
    doc.destroy();
    await h.manager.dispose();
  });

  it("flushes a quarantined edit still waiting for debounce during global disposal", async () => {
    const store = makeDocStore();
    const timers = new Map<number, () => void>();
    let nextTimer = 0;
    const h = createHarness({
      schedule: (fn) => { const id = ++nextTimer; timers.set(id, fn); return id; },
      cancel: (id) => { timers.delete(id); }
    }, store);
    h.disk.set("r/Note.md", "disk before quarantine");
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    await store.save("r", "Note.md", 0, Y.encodeStateAsUpdate(session.doc));
    session.ytext.insert(session.ytext.length, " UNIQUE EDIT");
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, pathCollision: true }]);
    expect(timers.size).toBeGreaterThan(0);
    const disposing = h.manager.dispose();
    expect(timers.size).toBe(0);
    await disposing;
    const preserved = vi.fn(async () => undefined);
    const restarted = createHarness({ preserveRecoveredText: preserved }, store);
    await restarted.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }], ["Note.md"]);
    expect(preserved).toHaveBeenCalledWith("r", "Note.md", "disk before quarantine UNIQUE EDIT", "survivor");
    await restarted.manager.dispose();
  });

  it("saves a newer revision that arrives while the final disposal save is pending", async () => {
    const store = makeDocStore();
    const h = createHarness({}, store);
    h.disk.set("r/Note.md", "initial text");
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    const started = deferred();
    const gate = deferred();
    const originalSave = store.save.bind(store);
    const save = vi.spyOn(store, "save").mockImplementationOnce(async (...args) => {
      started.resolve();
      await gate.promise;
      await originalSave(...args);
    });
    const disposing = h.manager.dispose();
    await started.promise;
    session.ytext.insert(session.ytext.length, " LATE UNIQUE EDIT");
    gate.resolve();
    await disposing;
    expect(save).toHaveBeenCalledTimes(2);
    const restored = new Y.Doc();
    Y.applyUpdate(restored, (await store.load("r", "Note.md", 0))!);
    expect(restored.getText(CRDT_TEXT_KEY).toString()).toBe("initial text LATE UNIQUE EDIT");
    restored.destroy();
  });

  it("rejects global disposal without destroying the last unsaved quarantined document on write failure", async () => {
    const store = makeDocStore();
    const h = createHarness({}, store);
    h.disk.set("r/Note.md", "unique unsaved");
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", pathCollision: true }]);
    const destroyed = vi.fn();
    session.doc.on("destroy", destroyed);
    const save = vi.spyOn(store, "save").mockRejectedValue(new Error("disk full"));
    await expect(Promise.resolve(h.manager.dispose())).rejects.toThrow("disk full");
    expect(destroyed).not.toHaveBeenCalled();
    expect(h.manager.isSessionOpen("r", "Note.md")).toBe(true);
    expect(session.ytext.toString()).toBe("unique unsaved");
    save.mockRestore();
    await h.manager.dispose();
    expect(destroyed).toHaveBeenCalledOnce();
  });

  it("rejects repair snapshots after failed global disposal until retry persists the held document", async () => {
    const store = makeDocStore();
    const h = createHarness({}, store);
    h.disk.set("r/Note.md", "cached text");
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    await store.save("r", "Note.md", 0, Y.encodeStateAsUpdate(session.doc));
    const cached = await store.load("r", "Note.md", 0);
    session.ytext.insert(session.ytext.length, " UNIQUE HELD EDIT");
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", pathCollision: true }]);
    const save = vi.spyOn(store, "save").mockRejectedValue(new Error("disk full"));
    await expect(h.manager.dispose()).rejects.toThrow("disk full");
    await expect(h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }]))
      .rejects.toMatchObject({ code: "SESSION_INVALIDATED" });
    expect(h.manager.isSessionOpen("r", "Note.md")).toBe(true);
    expect(session.ytext.toString()).toBe("cached text UNIQUE HELD EDIT");
    expect(await store.load("r", "Note.md", 0)).toEqual(cached);
    await expect(h.manager.ensureSession("r", "NOTE.MD")).rejects.toMatchObject({ code: "PATH_COLLISION" });
    save.mockRestore();
    await h.manager.dispose();
    const preserved = vi.fn(async () => undefined);
    const restarted = createHarness({ preserveRecoveredText: preserved }, store);
    await restarted.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }], ["Note.md"]);
    expect(preserved).toHaveBeenCalledWith("r", "Note.md", "cached text UNIQUE HELD EDIT", "survivor");
    await restarted.manager.dispose();
  });

  it("serializes a room-disposal save before owner repair removes the ambiguous cache", async () => {
    const store = makeDocStore();
    const h = createHarness({ preserveRecoveredText: async () => undefined }, store);
    h.disk.set("r/Note.md", "ambiguous");
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    await store.save("r", "Note.md", 0, Y.encodeStateAsUpdate(session.doc));
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", pathCollision: true }]);
    const save = store.save.bind(store);
    const started = deferred();
    const gate = deferred();
    vi.spyOn(store, "save").mockImplementation(async (...args) => {
      started.resolve();
      await gate.promise;
      await save(...args);
    });
    const disposing = h.manager.disposeRoom("r");
    await started.promise;
    let repaired = false;
    const repairing = h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }])
      .then(() => { repaired = true; });
    await vi.waitFor(() => expect(repaired).toBe(true), { timeout: 100, interval: 5 }).catch(() => undefined);
    const repairedBeforeSave = repaired;
    gate.resolve();
    await Promise.all([disposing, repairing]);
    expect(repairedBeforeSave).toBe(false);
    expect(await store.load("r", "Note.md", 0)).toBeNull();
    const restarted = createHarness({}, store);
    await restarted.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0 }]);
    const adopted = await restarted.manager.ensureSession("r", "Note.md");
    const survivor = new Y.Doc();
    survivor.getText(CRDT_TEXT_KEY).insert(0, "surviving identity");
    Y.applyUpdate(survivor, Y.encodeStateAsUpdate(adopted.doc, Y.encodeStateVector(survivor)));
    expect(survivor.getText(CRDT_TEXT_KEY).toString()).toBe("surviving identity");
    survivor.destroy();
    await restarted.manager.dispose();
    await h.manager.dispose();
  });

  it("serializes a non-awaited unload save before recovery in a new manager and distinct store", async () => {
    const adapter = new FakeDataAdapter();
    const oldStore = makeDocStore(adapter);
    const newStore = makeDocStore(adapter);
    const old = createHarness({}, oldStore);
    old.disk.set("r/Note.md", "initial ambiguous disk");
    const session = await openFreshlyCreatedSession(old, "r", "Note.md");
    await oldStore.save("r", "Note.md", 0, Y.encodeStateAsUpdate(session.doc));
    session.ytext.insert(session.ytext.length, " UNIQUE OLD LIVE EDIT");
    await old.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", pathCollision: true }]);
    const started = deferred();
    const gate = deferred();
    const save = oldStore.save.bind(oldStore);
    vi.spyOn(oldStore, "save").mockImplementation(async (...args) => {
      started.resolve();
      await gate.promise;
      await save(...args);
    });
    const preserved = vi.fn(async () => undefined);
    const fresh = createHarness({ preserveRecoveredText: preserved }, newStore);
    const retirement = old.manager.dispose(); // Obsidian unload cannot await this promise.
    let repaired = false;
    const repairing = fresh.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }], ["Note.md"])
      .then(() => { repaired = true; });
    await started.promise;
    await vi.waitFor(() => expect(repaired).toBe(true), { timeout: 100, interval: 5 }).catch(() => undefined);
    const repairedBeforeSave = repaired;
    gate.resolve();
    await Promise.all([retirement, repairing]);
    const resurrected = await newStore.load("r", "Note.md", 0);
    fresh.disk.set("r/Note.md", "SURVIVOR");
    const adopted = await fresh.manager.ensureSession("r", "Note.md");
    const survivor = new Y.Doc();
    survivor.getText(CRDT_TEXT_KEY).insert(0, "SURVIVOR");
    Y.applyUpdate(survivor, Y.encodeStateAsUpdate(adopted.doc));
    const finalText = survivor.getText(CRDT_TEXT_KEY).toString();
    survivor.destroy();
    await fresh.manager.dispose();
    expect(repairedBeforeSave).toBe(false);
    expect(resurrected).toBeNull();
    expect(finalText).toBe("SURVIVOR");
    expect(preserved).toHaveBeenCalledWith("r", "Note.md", "initial ambiguous disk UNIQUE OLD LIVE EDIT", "survivor");
  });

  it("fails a queued new-manager repair when the old final save fails and recovers after retirement retry", async () => {
    const adapter = new FakeDataAdapter();
    const oldStore = makeDocStore(adapter);
    const newStore = makeDocStore(adapter);
    const old = createHarness({}, oldStore);
    old.disk.set("r/Note.md", "old cache");
    const session = await openFreshlyCreatedSession(old, "r", "Note.md");
    await oldStore.save("r", "Note.md", 0, Y.encodeStateAsUpdate(session.doc));
    const cached = await oldStore.load("r", "Note.md", 0);
    session.ytext.insert(session.ytext.length, " UNIQUE HELD EDIT");
    await old.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", pathCollision: true }]);
    const started = deferred();
    const gate = deferred();
    const save = vi.spyOn(oldStore, "save").mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      throw new Error("disk full");
    });
    const preserved = vi.fn(async () => undefined);
    const fresh = createHarness({ preserveRecoveredText: preserved }, newStore);
    const retirement = old.manager.dispose();
    const retirementResult = retirement.then(() => "retired", (error: unknown) => error);
    const repairing = fresh.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }], ["Note.md"]);
    const repairResult = repairing.then(() => "repaired", (error: unknown) => error);
    await started.promise;
    gate.resolve();
    expect(await retirementResult).toMatchObject({ message: "disk full" });
    const result = await repairResult;
    const cacheAfterFailure = await newStore.load("r", "Note.md", 0);
    const preservedDuringFailure = preserved.mock.calls.length;
    expect(old.manager.isSessionOpen("r", "Note.md")).toBe(true);
    save.mockRestore();
    await old.manager.dispose();
    await fresh.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }]);
    await fresh.manager.dispose();
    expect(result).toMatchObject({ message: "disk full" });
    expect(cacheAfterFailure).toEqual(cached);
    expect(preservedDuringFailure).toBe(0);
    expect(preserved).toHaveBeenCalledWith("r", "Note.md", "old cache UNIQUE HELD EDIT", "survivor");
  });

  it.each([false, true])("hands off a settled failed retirement to a later manager (repeated write failure: %s)", async (repeatedFailure) => {
    const adapter = new FakeDataAdapter();
    const oldStore = makeDocStore(adapter);
    const newStore = makeDocStore(adapter);
    const old = createHarness({}, oldStore);
    old.disk.set("r/Note.md", "old cached text");
    const session = await openFreshlyCreatedSession(old, "r", "Note.md");
    await oldStore.save("r", "Note.md", 0, Y.encodeStateAsUpdate(session.doc));
    const cached = await oldStore.load("r", "Note.md", 0);
    session.ytext.insert(session.ytext.length, " UNIQUE RETAINED EDIT");
    await old.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", pathCollision: true }]);
    const destroyed = vi.fn();
    session.doc.on("destroy", destroyed);
    const save = vi.spyOn(oldStore, "save");
    if (repeatedFailure) save.mockRejectedValue(new Error("disk full"));
    else save.mockRejectedValueOnce(new Error("disk full"));
    await expect(old.manager.dispose()).rejects.toThrow("disk full");
    const preserved = vi.fn(async () => undefined);
    const fresh = createHarness({ preserveRecoveredText: preserved }, newStore);
    const repair = () => fresh.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }], ["Note.md"]);
    if (repeatedFailure) {
      await expect(repair()).rejects.toThrow("disk full");
      expect(preserved).not.toHaveBeenCalled();
      expect(await newStore.load("r", "Note.md", 0)).toEqual(cached);
      expect(destroyed).not.toHaveBeenCalled();
      await expect(fresh.manager.ensureSession("r", "NOTE.MD")).rejects.toMatchObject({ code: "PATH_COLLISION" });
      save.mockRestore();
    }
    await repair();
    expect(preserved).toHaveBeenCalledWith("r", "Note.md", "old cached text UNIQUE RETAINED EDIT", "survivor");
    expect(destroyed).toHaveBeenCalledOnce();
    expect(old.manager.isSessionOpen("r", "Note.md")).toBe(false);
    expect(await newStore.load("r", "Note.md", 0)).toBeNull();
    save.mockRestore();
    await old.manager.dispose();
    expect(await newStore.load("r", "Note.md", 0)).toBeNull();
    await fresh.manager.dispose();
  });

  it("invalidates a queued rename whose pending source open was retired by repair", async () => {
    const store = makeDocStore();
    const doc = new Y.Doc();
    doc.getText(CRDT_TEXT_KEY).insert(0, "ambiguous");
    await store.save("r", "Note.md", 0, Y.encodeStateAsUpdate(doc));
    const started = deferred();
    const gate = deferred();
    const h = createHarness({
      readDiskText: async () => { started.resolve(); await gate.promise; return "ambiguous"; },
      preserveRecoveredText: async () => undefined
    }, store);
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0 }]);
    const opening = h.manager.ensureSession("r", "Note.md");
    const opened = opening.then(() => "opened", (error: unknown) => error);
    await started.promise;
    const renaming = h.manager.renameSession("r", "Note.md", "Next.md");
    const result = renaming.then(() => "renamed", (error: unknown) => error);
    await Promise.resolve();
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", pathCollision: true }]);
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }]);
    gate.resolve();
    expect(await opened).toMatchObject({ code: "SESSION_INVALIDATED" });
    await vi.waitFor(() => expect(h.sent.some((message) => message.type === "crdt_rename")).toBe(true), { timeout: 100, interval: 5 }).catch(() => undefined);
    const outbound = h.sent.filter((message) => message.type === "crdt_rename");
    if (outbound[0]) await ack(h, { type: "crdt_rejected", requestId: outbound[0].requestId, roomId: "r", relativePath: "Next.md", code: "PATH_COLLISION", message: "settle regression request" });
    const renameResult = await result;
    await h.manager.dispose();
    doc.destroy();
    expect(outbound).toEqual([]);
    expect(renameResult).toMatchObject({ code: "SESSION_INVALIDATED" });
  });

  it("invalidates an in-flight open even after quarantine and owner repair have cleared the pause", async () => {
    const store = makeDocStore();
    const oldDoc = new Y.Doc();
    oldDoc.getText(CRDT_TEXT_KEY).insert(0, "ALIEN");
    await store.save("r", "Note.md", 0, Y.encodeStateAsUpdate(oldDoc));
    const started = deferred();
    const gate = deferred();
    const preserved = vi.fn(async () => undefined);
    let firstRead = true;
    const h = createHarness({
      preserveRecoveredText: preserved,
      readDiskText: async () => {
        if (!firstRead) return null;
        firstRead = false;
        started.resolve();
        await gate.promise;
        return "ALIEN";
      }
    }, store);
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0 }]);
    const opening = h.manager.ensureSession("r", "Note.md");
    const result = opening.then(() => "opened", (error: unknown) => error);
    await started.promise;
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", pathCollision: true }]);
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }]);
    expect(preserved).toHaveBeenCalledWith("r", "Note.md", "ALIEN", "survivor");
    expect(await store.load("r", "Note.md", 0)).toBeNull();
    gate.resolve();
    expect(await result).toMatchObject({ code: "SESSION_INVALIDATED" });
    const fresh = await h.manager.ensureSession("r", "Note.md");
    expect(h.manager.isSessionOpen("r", "Note.md")).toBe(true);
    h.manager.bindToEditor("r", "Note.md");
    const survivor = new Y.Doc();
    survivor.getText(CRDT_TEXT_KEY).insert(0, "SURVIVOR");
    await h.manager.handleServerMessage({ type: "remote_crdt_update", roomId: "r", relativePath: "Note.md", epoch: 0, update: Buffer.from(Y.encodeStateAsUpdate(survivor)).toString("base64"), updatedBy: { userId: "peer", displayName: "Peer" } });
    expect(fresh.ytext.toString()).toBe("SURVIVOR");
    oldDoc.destroy();
    survivor.destroy();
    await h.manager.dispose();
  });

  it("preserves exact cached aliases and the latest live text before local collision repair", async () => {
    const store = makeDocStore();
    const preserved = vi.fn(async () => undefined);
    const h = createHarness({ preserveRecoveredText: preserved }, store);
    h.disk.set("r/Café.md", "live text");
    const live = await openFreshlyCreatedSession(h, "r", "Café.md");
    live.ytext.insert(live.ytext.length, " pending edit");
    const old = new Y.Doc();
    old.getText(CRDT_TEXT_KEY).insert(0, "old epoch");
    await store.save("r", "Café.md", 2, Y.encodeStateAsUpdate(old), true);
    const alias = new Y.Doc();
    alias.getText(CRDT_TEXT_KEY).insert(0, "exact NFD alias");
    await store.save("r", "cafe\u0301.MD", 0, Y.encodeStateAsUpdate(alias));
    await h.manager.preserveLocalPathAliases("r", ["Café.md", "cafe\u0301.MD"]);
    expect(preserved).toHaveBeenCalledWith("r", "Café.md", "live text pending edit", null);
    expect(preserved).toHaveBeenCalledWith("r", "Café.md", "old epoch", null);
    expect(preserved).toHaveBeenCalledWith("r", "cafe\u0301.MD", "exact NFD alias", null);
    expect(await store.loadAllEpochs("r", "Café.md")).toEqual([]);
    expect(await store.loadAllEpochs("r", "cafe\u0301.MD")).toEqual([]);
    expect(h.manager.isSessionOpen("r", "Café.md")).toBe(false);
    old.destroy();
    alias.destroy();
    await h.manager.dispose();
  });

  it("keeps aliases, the live document and the pause when local preservation fails", async () => {
    const store = makeDocStore();
    const h = createHarness({ preserveRecoveredText: async () => { throw new Error("copy failed"); } }, store);
    h.disk.set("r/Note.md", "live unique text");
    const live = await openFreshlyCreatedSession(h, "r", "Note.md");
    await store.save("r", "Note.md", 0, Y.encodeStateAsUpdate(live.doc));
    await expect(h.manager.preserveLocalPathAliases("r", ["Note.md", "note.md"])).rejects.toThrow("copy failed");
    expect(await store.load("r", "Note.md", 0)).not.toBeNull();
    expect(h.manager.isSessionOpen("r", "Note.md")).toBe(true);
    expect(live.ytext.toString()).toBe("live unique text");
    await expect(h.manager.ensureSession("r", "NOTE.MD")).rejects.toMatchObject({ code: "PATH_COLLISION" });
    await h.manager.dispose();
  });

  it("persists unsaved quarantined text and retains paused caches when the room is unmounted", async () => {
    const store = makeDocStore();
    const h = createHarness({}, store);
    h.disk.set("r/Note.md", "local text");
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "note.md", crdtEpoch: 0, pathCollision: true }]);
    const prior = new Y.Doc();
    prior.getText(CRDT_TEXT_KEY).insert(0, "different prior epoch");
    await store.save("r", "Note.md", 2, Y.encodeStateAsUpdate(prior));
    session.ytext.insert(session.ytext.length, " unsaved edit");
    await h.manager.disposeRoom("r");
    const saved = await store.load("r", "Note.md", 0);
    expect(saved).not.toBeNull();
    const doc = new Y.Doc();
    Y.applyUpdate(doc, saved!);
    expect(doc.getText(CRDT_TEXT_KEY).toString()).toBe("local text unsaved edit");
    expect(await store.load("r", "Note.md", 2)).not.toBeNull();
    expect(h.manager.isSessionOpen("r", "Note.md")).toBe(false);
    const restarted = createHarness({}, store);
    await restarted.manager.disposeRoom("r", ["note.md", "Note.md"]);
    expect(await store.load("r", "Note.md", 0)).not.toBeNull();
    h.manager.dispose();
    restarted.manager.dispose();
    doc.destroy();
    prior.destroy();
  });

  it("waits for an in-flight save and persists the latest blocked text before teardown", async () => {
    const store = makeDocStore();
    const save = store.save.bind(store);
    let finishSave!: () => void;
    const saving = new Promise<void>((resolve) => { finishSave = resolve; });
    vi.spyOn(store, "save").mockImplementation(async (...args) => { await saving; await save(...args); });
    const timers: Array<() => void> = [];
    const h = createHarness({ schedule: (fn) => { timers.push(fn); return timers.length; }, cancel: vi.fn() }, store);
    h.disk.set("r/Note.md", "local");
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    session.ytext.insert(session.ytext.length, " queued");
    timers[0]!();
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, pathCollision: true }]);
    session.ytext.insert(session.ytext.length, " latest");
    let disposed = false;
    const disposing = h.manager.disposeRoom("r").then(() => { disposed = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(disposed).toBe(false);
    expect(h.manager.isSessionOpen("r", "Note.md")).toBe(true);
    finishSave();
    await disposing;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, (await store.load("r", "Note.md", 0))!);
    expect(doc.getText(CRDT_TEXT_KEY).toString()).toBe("local queued latest");
    doc.destroy();
    h.manager.dispose();
  });

  it("keeps a blocked session recoverable when saving it during unmount fails", async () => {
    const store = makeDocStore();
    const h = createHarness({}, store);
    h.disk.set("r/Note.md", "unique unsaved");
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "note.md", crdtEpoch: 0, pathCollision: true }]);
    const save = vi.spyOn(store, "save").mockRejectedValue(new Error("disk full"));
    await expect(h.manager.disposeRoom("r")).rejects.toThrow("disk full");
    expect(h.manager.isSessionOpen("r", "Note.md")).toBe(true);
    expect(session.ytext.toString()).toBe("unique unsaved");
    await expect(h.manager.ensureSession("r", "NOTE.MD")).rejects.toMatchObject({ code: "PATH_COLLISION" });
    save.mockRestore();
    await h.manager.dispose();
  });

  it("keeps the cache and path paused if no text-preservation callback is available", async () => {
    const store = makeDocStore();
    const doc = new Y.Doc();
    doc.getText(CRDT_TEXT_KEY).insert(0, "must keep");
    await store.save("r", "Note.md", 0, Y.encodeStateAsUpdate(doc));
    const h = createHarness({}, store);
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, pathCollision: true }]);
    await expect(h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }])).rejects.toThrow("preserv");
    expect(await store.load("r", "Note.md", 0)).not.toBeNull();
    await expect(h.manager.ensureSession("r", "NOTE.md")).rejects.toMatchObject({ code: "PATH_COLLISION" });
    h.manager.dispose();
    doc.destroy();
  });

  it("waits for an already running persisted write before removing the ambiguous cache", async () => {
    const store = makeDocStore();
    const save = store.save.bind(store);
    let finishSave!: () => void;
    const blockedSave = new Promise<void>((resolve) => { finishSave = resolve; });
    vi.spyOn(store, "save").mockImplementation(async (...args) => { await blockedSave; await save(...args); });
    const timers: Array<() => void> = [];
    const h = createHarness({ preserveRecoveredText: vi.fn(async () => undefined), schedule: (fn) => { timers.push(fn); return timers.length; }, cancel: vi.fn() }, store);
    h.disk.set("r/Note.md", "local text");
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    session.ytext.insert(session.ytext.length, " saved edit");
    timers[0]!();
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, pathCollision: true }]);
    let recovered = false;
    const recovery = h.manager.handleRoomSnapshot("r", [{ relativePath: "Note.md", crdtEpoch: 0, sha256: "survivor" }]).then(() => { recovered = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(recovered).toBe(false);
    finishSave();
    await recovery;
    expect(await store.load("r", "Note.md", 0)).toBeNull();
    h.manager.dispose();
  });

  it("preserves persisted aliases across restart before discarding every ambiguous epoch", async () => {
    const store = makeDocStore();
    const oldDoc = new Y.Doc();
    oldDoc.getText(CRDT_TEXT_KEY).insert(0, "unique old cache");
    await store.save("r", "Café.md", 2, Y.encodeStateAsUpdate(oldDoc));
    const sameEpochDoc = new Y.Doc();
    sameEpochDoc.getText(CRDT_TEXT_KEY).insert(0, "same epoch ambiguous");
    await store.save("r", "cafe\u0301.MD", 0, Y.encodeStateAsUpdate(sameEpochDoc));
    const preserved = vi.fn(async () => undefined);
    const h = createHarness({ preserveRecoveredText: preserved }, store);
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "cafe\u0301.MD", crdtEpoch: 0, sha256: "survivor" }], ["Café.md", "cafe\u0301.MD"]);
    expect(preserved).toHaveBeenCalledWith("r", "Café.md", "unique old cache", "survivor");
    expect(preserved).toHaveBeenCalledWith("r", "cafe\u0301.MD", "same epoch ambiguous", "survivor");
    expect(await store.load("r", "Café.md", 2)).toBeNull();
    expect(await store.load("r", "cafe\u0301.MD", 0)).toBeNull();
    const adopted = await h.manager.ensureSession("r", "CAFÉ.MD");
    expect(adopted.ytext.toString()).toBe("");
    h.manager.dispose();
    oldDoc.destroy();
    sameEpochDoc.destroy();
  });

  it("blocks edits and reconnect handshakes while recovery preservation is awaiting", async () => {
    let finish!: () => void;
    const preserving = new Promise<void>((resolve) => { finish = resolve; });
    const preserved = vi.fn(async () => preserving);
    const h = createHarness({ preserveRecoveredText: preserved });
    h.disk.set("r/Note.md", "ambiguous doc");
    const session = await openFreshlyCreatedSession(h, "r", "Note.md");
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "note.md", crdtEpoch: 0, pathCollision: true }]);
    const recovery = h.manager.handleRoomSnapshot("r", [{ relativePath: "note.md", crdtEpoch: 0, sha256: "survivor" }]);
    await vi.waitFor(() => expect(preserved).toHaveBeenCalled());
    const sentBefore = h.sent.length;
    session.ytext.insert(session.ytext.length, " extra edit");
    h.manager.onConnected();
    expect(h.sent).toHaveLength(sentBefore);
    await expect(h.manager.ensureSession("r", "NOTE.md")).rejects.toMatchObject({ code: "PATH_COLLISION" });
    finish();
    await recovery;
    expect(preserved).toHaveBeenCalledWith("r", "Note.md", "ambiguous doc extra edit", "survivor");
    h.manager.dispose();
  });

  it("preserves and retires an ambiguous doc before adopting a survivor with the same epoch", async () => {
    const preserved = vi.fn(async () => undefined);
    const h = createHarness({ preserveRecoveredText: preserved });
    h.disk.set("r/Note.md", "ambiguous doc");
    const old = await openFreshlyCreatedSession(h, "r", "Note.md");
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "note.md", crdtEpoch: 0, pathCollision: true }]);
    await h.manager.handleRoomSnapshot("r", [{ relativePath: "note.md", crdtEpoch: 0, sha256: "survivor" }]);
    const adopted = await h.manager.ensureSession("r", "NOTE.MD");
    expect(preserved).toHaveBeenCalledWith("r", "Note.md", "ambiguous doc", "survivor");
    expect(adopted).not.toBe(old);
    expect(adopted.ytext.toString()).toBe("");
    expect(adopted.relativePath).toBe("note.md");
    h.manager.dispose();
  });
});

it("reports an unidentified saved document as unsent before its handshake", async () => {
  const store = makeDocStore();
  const doc = new Y.Doc();
  doc.getText("content").insert(0, "cache text that has not synced");
  await store.save("room_1", "note.md", 0, Y.encodeStateAsUpdate(doc), false);
  doc.destroy();
  const onUnsentChanged = vi.fn();
  const h = createHarness({ noteIdentity: () => undefined, onUnsentChanged }, store);
  h.disk.set("room_1/note.md", "original disk text");
  const opening = h.manager.ensureSession("room_1", "note.md");
  await vi.waitFor(() => expect(h.sent.some((message) => message.type === "crdt_create")).toBe(true));
  const request = h.sent.find((message) => message.type === "crdt_create")!;
  await ack(h, { type: "crdt_created", requestId: request.requestId, roomId: "room_1", relativePath: "note.md", documentId: "file_1", epoch: 0, adopted: true });
  expect((await opening).unsent).toBe(true);
  expect(onUnsentChanged).toHaveBeenCalledExactlyOnceWith("room_1", "note.md", true);
});

it("merges distinct complete checklist lines inserted from the same saved base", async () => {
  const base = "heading\n";
  const doc = new Y.Doc();
  const ytext = doc.getText(CRDT_TEXT_KEY);
  ytext.insert(0, base);
  const relay = new Y.Doc();
  Y.applyUpdate(relay, Y.encodeStateAsUpdate(doc));
  const teammate = base + "- [ ] Task from A\n";
  relay.getText(CRDT_TEXT_KEY).insert(base.length, "- [ ] Task from A\n");
  const { manager } = createHarness({ documentFileHash: () => createHash("sha256").update(base).digest("hex") });
  const session = { roomId: "room_1", relativePath: "note.md", doc, ytext } as CrdtSession;
  try {
    expect(await manager["findEditOrigin"](session, relay, teammate, base + "- [ ] Task from B\n")).toBe("document");
    expect(await manager["findEditOrigin"](session, relay, teammate, base + "- [ ] Task from A\nDetails\n")).not.toBe("document");
  } finally {
    doc.destroy();
    relay.destroy();
  }
});
