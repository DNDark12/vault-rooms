// Two-client CRDT integration harness (built after the seventeenth hardware-testing round, 2026-07-24).
//
// Why this file exists: 482 unit tests were green while real two-device use was corrupting notes -
// duplicating content on every unmount/remount, and eventually doubling every keystroke ("type 1, get
// 11"). None of the existing suites could catch that, because each one stubs out a different half of the
// path: crdt-sync-flow.test.ts drives the relay with raw WS messages (no client objects),
// crdtSession.test.ts drives the session manager with a fake socket (no relay), and
// crdtEditorBinding.test.ts drives real CM6 views against a hand-built manager (no relay, no watcher).
// The bugs lived in the *seams* between them, and specifically in the editor path - which is why
// "reproduce it by writing to the file on disk" cannot work: that only exercises the watcher.
//
// So this harness wires the REAL pieces together for both devices - a real listening relay, real
// RoomSyncSocket over a real WebSocket, real CrdtSessionManager, real CrdtDocStore, real
// CrdtEditorController bound to a real CodeMirror 6 EditorView - and "types" by dispatching CM6
// transactions, which is the exact route a keystroke takes in Obsidian. Unmount/remount is modelled the
// way main.ts does it: dispose the room's CRDT state, then resubscribe and reopen.

import { createHash } from "node:crypto";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterAll, afterEach } from "vitest";
import type { DataAdapter } from "obsidian";
import WsWebSocket from "ws";
import * as Y from "yjs";
import { portablePathKey, type SyncClientMessage, type SyncServerMessage } from "@vault-rooms/protocol";
import { createApp } from "vault-rooms-relay/app";
import { RelayApiClient } from "../src/apiClient.js";
import { CrdtDocStore } from "../src/crdtDocStore.js";
import { CrdtEditorController } from "../src/crdtEditorBinding.js";
import { CrdtOperationJournal } from "../src/crdtOperationJournal.js";
import { CrdtSessionManager } from "../src/crdtSession.js";
import { migrateVaultRoomsSettings, type ServerConnection } from "../src/settings.js";
import { RoomPushCoordinator } from "../src/pushCoordinator.js";
import { VaultSyncEngine, canBeRestoredNote, documentFollowsFile, getMountedFileEntry, isJournalPathProtected, isNoteFileAway, markDocumentSaved, markTextShared, markTyped, moveNoteTracking, sharedNoteIdentity, trackNoteInFile, isConflictCopyPath, sameFileIdentity, type MountedRoomState, type VaultAdapter, type VaultChangeEvent } from "../src/syncClient.js";
import { RoomSyncSocket } from "../src/syncWsClient.js";

// RoomSyncSocket's reconnect backoff uses window.setTimeout; jsdom provides window, but the relay side
// of this test also runs in the same process, so keep the same shim the sibling client-stack test uses.
(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;
// This file needs jsdom (CodeMirror 6 requires a DOM) but jsdom's environment leaves a WebSocket
// implementation whose Event class disagrees with undici's, which throws
// `The "event" argument must be an instance of Event. Received an instance of Event` the moment a
// connection opens. Swap in the real `ws` client - the same library the embedded relay already uses - so
// the transport under test is a genuine WebSocket rather than an environment artefact.
(globalThis as unknown as { WebSocket: unknown }).WebSocket = WsWebSocket;
// y-codemirror.next only publishes a local cursor for a *focused* view: its update() gates on
// `view.hasFocus`, which is `dom.ownerDocument.hasFocus() && root.activeElement === contentDOM`. jsdom
// reports `document.hasFocus() === false` unconditionally, so without this shim no cursor is ever
// advertised and every presence assertion below fails for an environment reason rather than a real one.
// The views are also parented into document.body so `activeElement` can actually become the contentDOM.
// Note losing focus does not *clear* a published cursor (that branch also requires hasFocus), so two
// devices taking focus in turn within one jsdom document both keep their carets - which is what lets a
// single document stand in for two machines here.
Object.defineProperty(globalThis.document, "hasFocus", { value: () => true, configurable: true });

// Relay and clients share this thread. With no timer pending, Node can leave a finished HTTP response unread until
// something else wakes the thread, which stalled single reads for up to 20 seconds.
const heartbeat = setInterval(() => undefined, 50);
afterAll(() => clearInterval(heartbeat));

/** The part of a relay these tests use, so that they can also run on the one embedded in the plugin. */
export type TestRelay = {
  /** Only on the standalone relay. */
  testRepo?: unknown;
  baseUrl: string;
  bootstrapPin: string;
  inject: (request: { method: "POST" | "PATCH"; url: string; headers?: Record<string, string>; payload: object }) => Promise<{ statusCode: number; json: () => any }>;
  close: () => Promise<unknown>;
};
const relays: TestRelay[] = [];
const sockets: RoomSyncSocket[] = [];
const views: EditorView[] = [];

afterEach(async () => {
  for (const view of views.splice(0)) view.destroy();
  for (const socket of sockets.splice(0)) socket.disconnect();
  for (const relay of relays.splice(0)) await relay.close();
});

async function startStandaloneRelay(): Promise<TestRelay> {
  const app = await createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:0" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a listening address");
  return {
    testRepo: (app as unknown as { testRepo: unknown }).testRepo,
    baseUrl: `http://127.0.0.1:${address.port}`,
    bootstrapPin: (app as unknown as { bootstrapPin: string }).bootstrapPin,
    inject: (request) => app.inject({ ...request, remoteAddress: "127.0.0.1" }),
    close: () => app.close()
  };
}

/** The hosted runners are several times slower than a desktop. */
const WAIT_MS = process.env.CI ? 15_000 : 5_000;

export async function waitFor(check: () => boolean | Promise<boolean>, description: string, timeoutMs = WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** In-memory vault: `files` doubles as "what the user sees on disk". */
class FakeVaultAdapter implements VaultAdapter {
  readonly files = new Map<string, string>();
  caseInsensitive = false;
  private actualPath(path: string): string {
    return this.caseInsensitive ? [...this.files.keys()].find((candidate) => portablePathKey(candidate) === portablePathKey(path)) ?? path : path;
  }
  onWrite: ((path: string, content: string) => void) | undefined;
  onLeft: ((path: string) => void) | undefined;
  private listener: ((event: VaultChangeEvent) => void) | null = null;

  async read(path: string): Promise<string> {
    return this.files.get(this.actualPath(path)) ?? "";
  }
  async write(path: string, content: string): Promise<void> {
    const existed = this.files.has(this.actualPath(path));
    this.files.set(this.actualPath(path), content);
    this.onWrite?.(path, content);
    this.listener?.({ type: existed ? "modify" : "create", path });
  }
  async writeTextIfUnchanged(path: string, expected: string, replacement: string): Promise<boolean> {
    if (this.files.get(this.actualPath(path)) !== expected) return false;
    await this.write(path, replacement);
    return true;
  }
  async readBinary(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }
  async writeBinary(): Promise<void> {}
  async delete(path: string): Promise<void> {
    this.files.delete(this.actualPath(path));
    this.onLeft?.(path);
    this.listener?.({ type: "delete", path });
  }
  async rename(oldPath: string, newPath: string, isCurrent?: () => boolean): Promise<boolean> {
    const content = this.files.get(this.actualPath(oldPath));
    if (content === undefined || isCurrent?.() === false) return false;
    // Like the plugin's adapter, never replaces another file.
    if (this.actualPath(newPath) !== this.actualPath(oldPath) && this.files.has(this.actualPath(newPath))) return false;
    this.files.delete(this.actualPath(oldPath));
    this.files.set(newPath, content);
    if (newPath !== oldPath) this.onLeft?.(oldPath);
    this.listener?.({ type: "rename", path: newPath, oldPath });
    return true;
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(this.actualPath(path));
  }
  async list(prefix: string): Promise<string[]> {
    return [...this.files.keys()].filter((path) => path.startsWith(prefix));
  }
  onChange(cb: (event: VaultChangeEvent) => void): () => void {
    this.listener = cb;
    return () => {
      this.listener = null;
    };
  }
}

export class FakeDataAdapter {
  readonly store = new Map<string, ArrayBuffer>();
  async exists(path: string): Promise<boolean> {
    // A folder exists too. Without this, unmounting never deletes the saved documents as Obsidian does.
    return this.store.has(path) || [...this.store.keys()].some((key) => key.startsWith(`${path}/`));
  }
  async readBinary(path: string): Promise<ArrayBuffer> {
    const data = this.store.get(path);
    if (!data) throw new Error(`Missing ${path}`);
    return data.slice(0);
  }
  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.store.set(path, data.slice(0));
  }
  async mkdir(): Promise<void> {}
  async remove(path: string): Promise<void> {
    this.store.delete(path);
  }
  async rename(from: string, to: string): Promise<void> {
    const data = this.store.get(from);
    if (data) {
      // Obsidian's desktop adapter refuses to replace a file.
      if (this.store.has(to)) throw new Error("Destination file already exists!");
      this.store.set(to, data);
      this.store.delete(from);
    }
  }
  async rmdir(): Promise<void> {}
  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    return { files: [...this.store.keys()].filter((key) => key.startsWith(`${path}/`)), folders: [] };
  }
}

export const MOUNT = "Room";
export const NOTE = "note.md";
export const vaultPath = `${MOUNT}/${NOTE}`;

export type Device = {
  name: string;
  baseUrl: string;
  token: string;
  vault: FakeVaultAdapter;
  room: MountedRoomState;
  crdt: CrdtSessionManager;
  controller: CrdtEditorController;
  socket: RoomSyncSocket;
  /** Text the user currently sees in their editor. */
  editorText: () => string;
  /** Types at the end of the note, exactly as a keystroke does in Obsidian. */
  type: (text: string) => void;
  /** Replaces one editor range, used to model both peers editing the same line while offline. */
  replace: (from: number, to: number, text: string) => void;
  saveEditor: () => void;
  reloadEditorOnVaultWrites: () => void;
  openEditor: () => Promise<void>;
  remount: () => Promise<void>;
  /** The order of RoomMountController.unmountRoom and mountRoom around the saved documents. */
  unmount: () => Promise<void>;
  mount: () => Promise<void>;
  renameNote: (relativePath: string) => Promise<void>;
  createNote: (relativePath: string, text: string) => Promise<void>;
  deleteNote: (relativePath: string) => Promise<void>;
  conflictCopies: () => string[];
  /** Saves a closed note the way another program does; main.ts's vault watcher then reports it. */
  saveClosedNote: (text: string) => void;
  /** Loses the connection the way a network does: the client reconnects by itself after `retryMs`. */
  dropConnection: (retryMs: number) => void;
  /** While true, sends report success but never leave: a dead link the socket has not noticed yet. */
  setDeadLink: (dead: boolean) => void;
  crdtMessageCount: () => number;
  serverText: () => Promise<string>;
  sessionOpen: () => boolean;
  editorBound: () => boolean;
  receivedCrdtTypes: () => string[];
  sessionState: () => { text: string; bound: boolean; epoch: number } | undefined;
  recordOfflineCreate: (relativePath: string, text: string) => Promise<void>;
  recordOfflineRename: (oldRelativePath: string, relativePath: string) => Promise<void>;
  /** Deletes a file the way a user does, also while connected; main.ts's vault watcher then reports it. */
  recordOfflineDelete: (relativePath: string) => Promise<void>;
  recordOfflineModify: (relativePath: string) => void;
  /** Saves a file that is not a live note. The watcher reports it. */
  saveFile: (relativePath: string, text: string) => void;
  /** Tells this device that it owns the room and that the owner's version of a file always wins. */
  winConflicts: () => void;
  scanLocalEdits: () => Promise<boolean>;
  connect: () => void;
  restart: () => Promise<Device>;
  markFirstOperationAttempted: () => void;
  pendingOperationIds: () => string[];
  /** Names that a queued rename asked for and another note has. Any other replay error while connected fails the test. */
  refusedNames: string[];
  /** Collects what the user would be told about operations that fail, instead of failing the test. */
  expectReplayErrors: () => string[];
  /** New names of the queued renames that wait because the relay cannot check which note they move. */
  heldRenames: string[];
  /** Notes of someone else that a rename of this device moved, as "old -> new". */
  misplacedNotes: string[];
  /** Notes this device deleted that stay shared, because a teammate changed them before the delete was confirmed. */
  undoneDeletes: string[];
  /** Codes of the errors that sending a local delete ended with. */
  pushErrors: string[];
  serverPaths: () => Promise<string[]>;
  serverTextAt: (relativePath: string) => Promise<string>;
  /** Live cursors. Counted separately from content traffic so an idle window can be asserted without
   *  WebSocket ping/pong or CRDT updates muddying it. */
  presenceSentCount: () => number;
  presenceReceivedCount: () => number;
  /** Rendered remote carets in this device's real CM6 view - the observable end of the whole path. */
  remoteCaretCount: () => number;
  remoteCaretNames: () => string[];
  /** Moves the local selection the way a click or arrow key does. */
  select: (from: number, to: number) => void;
  /** Wraps the current selection in `**`, the way Obsidian's bold command does. */
  boldSelection: () => void;
  view: EditorView;
  openSecondPane: () => Promise<EditorView>;
  closeSecondPane: () => Promise<void>;
};

export function buildDevice(input: {
  baseUrl: string;
  deviceToken: string;
  name: string;
  roomId: string;
  vault?: FakeVaultAdapter;
  persistedRoom?: MountedRoomState;
  docAdapter?: FakeDataAdapter;
}): Device {
  const vault = input.vault ?? new FakeVaultAdapter();
  const server: ServerConnection = {
    id: "server_1",
    baseUrl: input.baseUrl,
    userId: input.name,
    userDisplayName: input.name,
    deviceId: `device_${input.name}`,
    deviceName: input.name,
    deviceToken: input.deviceToken,
    isServerOwner: false,
    status: "active",
    securityMode: "plain"
  };
  const api = new RelayApiClient(input.baseUrl, input.deviceToken);
  const room: MountedRoomState = input.persistedRoom ?? {
    roomId: input.roomId,
    serverId: server.id,
    mountPath: MOUNT,
    files: {},
    crdtEnabled: true,
    canPushLocalEdits: true
  };
  const sentCrdtMessages: SyncClientMessage[] = [];
  const receivedCrdtMessages: SyncServerMessage[] = [];
  const presenceSent: SyncClientMessage[] = [];
  const presenceReceived: SyncServerMessage[] = [];
  const PRESENCE_TYPES = new Set(["presence_snapshot", "remote_presence", "presence_rejected"]);
  let editorOpen = false;
  let deadLink = false;
  let onSessionOpened = (): void => undefined;
  let onSessionRetiring = (_roomId: string, _relativePath: string): void => undefined;

  let socket: RoomSyncSocket;
  const docAdapter = input.docAdapter ?? new FakeDataAdapter();
  const docStore = new CrdtDocStore(docAdapter as unknown as DataAdapter, `crdt-${input.name}`);
  const refusedNames: string[] = [];
  let expectedReplayErrors: string[] | undefined;
  let isOwnVersionKept = false;
  const heldRenames: string[] = [];
  const misplacedNotes: string[] = [];
  const undoneDeletes: string[] = [];
  let journal: CrdtOperationJournal;
  const crdt: CrdtSessionManager = new CrdtSessionManager({
    send: (message) => {
      sentCrdtMessages.push(message);
      if (message.type === "presence_set") presenceSent.push(message);
      return deadLink || socket.sendCrdtMessage(message);
    },
    docStore,
    isRoomCrdtEnabled: () => !room.unmounted,
    readDiskText: async (_roomId, relativePath) => vault.files.get(`${MOUNT}/${relativePath}`) ?? null,
    writeDiskText: async (_roomId, relativePath, text) => {
      vault.files.set(`${MOUNT}/${relativePath}`, text);
    },
    writeDiskTextIfUnchanged: (_roomId, relativePath, expected, text) => vault.writeTextIfUnchanged(`${MOUNT}/${relativePath}`, expected, text),
    renameDiskFile: async (_roomId, oldRelativePath, newRelativePath, { replaces, isCurrent } = {}) => {
      if (isCurrent?.() === false) return false;
      if (replaces && portablePathKey(oldRelativePath) !== portablePathKey(newRelativePath) &&
          await vault.exists(`${MOUNT}/${oldRelativePath}`) && await vault.exists(`${MOUNT}/${newRelativePath}`)) {
        if (isCurrent?.() === false) return false;
        await syncEngine.keepFileInTheWay(room, newRelativePath, server.deviceName);
      }
      return vault.rename(`${MOUNT}/${oldRelativePath}`, `${MOUNT}/${newRelativePath}`, isCurrent);
    },
    isPathProtectedByJournal: (roomId, relativePath) => journal?.isPathProtected(roomId, relativePath) ?? false,
    isPathQueued: (_roomId, relativePath) => isJournalPathProtected(room, relativePath),
    diskBaselineHash: (_roomId, relativePath) => getMountedFileEntry(room, relativePath)?.[1]?.localSha256 ?? undefined,
    preserveRecoveredText: (_roomId, relativePath, text, expectedSha256) =>
      syncEngine.preserveRecoveredText(room, relativePath, text, expectedSha256, server.deviceName),
    documentFollowsFile: (_roomId, relativePath) => documentFollowsFile(getMountedFileEntry(room, relativePath)?.[1]),
    onDocumentSaved: (_roomId, relativePath, fileSha256) => { markDocumentSaved(room, relativePath, fileSha256); },
    onTextShared: (_roomId, relativePath, sha256, isCertain, isDeleted) => { markTextShared(room, relativePath, sha256, isCertain, isDeleted); },
    documentFileHash: (_roomId, relativePath) => getMountedFileEntry(room, relativePath)?.[1]?.documentFileSha256,
    isReadOnly: () => !room.canPushLocalEdits,
    typedAs: (_roomId, relativePath) => getMountedFileEntry(room, relativePath)?.[1].typedAs,
    onTyped: (_roomId, relativePath, clientId) => markTyped(getMountedFileEntry(room, relativePath)?.[1], clientId),
    noteIdentity: (_roomId, relativePath) => sharedNoteIdentity(room, relativePath),
    renamesAreChecked: () => socket.supportsGuardedRenames(),
    onAnotherNoteRenamed: (_roomId, oldRelativePath, relativePath) => { misplacedNotes.push(`${oldRelativePath} -> ${relativePath}`); },
    isNoteFileAway: (_roomId, relativePath) => isNoteFileAway(room, relativePath),
    isLocalDeletePending: (_roomId, relativePath) => {
      const tracked = getMountedFileEntry(room, relativePath)?.[1];
      return Boolean(tracked?.localDeleted && !tracked.renamedToRelativePath);
    },
    onNoteRenamed: (roomId, oldRelativePath, relativePath) => {
      journal?.noteRenamed(roomId, oldRelativePath, relativePath);
      moveNoteTracking(room, oldRelativePath, relativePath);
    },
    requestSnapshot: (roomId) => socket.requestSnapshot(roomId),
    unidentifiedNote: (_roomId, relativePath) => syncEngine.unidentifiedNote(room, relativePath),
    onForeignNoteAdopted: (_roomId, relativePath) => clearPending(relativePath),
    onUnsentChanged: (_roomId, relativePath, unsent) => {
      const others = (room.unsentCrdtTextPaths ?? []).filter((path) => path !== relativePath);
      room.unsentCrdtTextPaths = unsent ? [...others, relativePath] : others;
    },
    onDocumentCreated: (_roomId, relativePath, baseline) => {
      const entry = getMountedFileEntry(room, relativePath);
      if (entry?.[1].serverSha256 || entry?.[1].localDeleted) return;
      room.files[entry?.[0] ?? relativePath] = {
        serverVersion: baseline.version, serverSha256: baseline.sha256, localSha256: null, dirty: false,
        fileIdentity: { fileId: baseline.fileId, epoch: baseline.epoch }
      };
    },
    onSessionOpened: () => onSessionOpened(),
    beforeMaterializingEditor: (session) => controller.capturePendingTyping(session),
    undoForDetachedSave: (session, base, saved) => controller.undoForDetachedSave(session, base, saved),
    onBeforePathReassigned: async (roomId, operationId, requestedPath, relativePath, identity) => {
      const path = `${MOUNT}/${requestedPath}`;
      if (!await vault.exists(path) || await vault.exists(`${MOUNT}/${relativePath}`)) return;
      const sha256 = await VaultSyncEngine.sha256(await vault.read(path));
      await journal.recordAssignedFile(roomId, operationId, { relativePath, sha256, identity });
    },
    onSessionRetiring: (roomId, relativePath) => onSessionRetiring(roomId, relativePath)
  });
  const syncEngine: VaultSyncEngine = new VaultSyncEngine(vault, api, undefined, {
    guardedDeletes: () => true,
    guardedCrdtContentDeletes: () => socket.supportsGuardedCrdtContentDeletes(),
    guardedCrdtHistoryDeletes: () => socket.supportsGuardedCrdtHistoryDeletes()
  }, {
    hasDocument: (roomId, path, epoch) => crdt.hasDocument(roomId, path, epoch),
    flushUnsent: (roomId, path, onCopied) => crdt.flushUnsent(roomId, path, onCopied),
    markUnconfirmed: (roomId) => crdt.markUnconfirmed(roomId),
    matchesBaseline: (roomId, path, epoch, text) => crdt.matchesDiskBaseline(roomId, path, epoch, text),
    retireReplacedDocument: async (roomId, path, replacementEpoch, savedEpoch) => {
      await crdt.forgetLocalDelete(roomId, path, savedEpoch);
      if (replacementEpoch !== undefined) crdt.registerKnownEpoch(roomId, path, replacementEpoch);
    }
  });
  const buildJournal = (): CrdtOperationJournal => new CrdtOperationJournal({
    getRoom: (roomId) => roomId === room.roomId ? room : undefined,
    persist: async () => { socket.onQueuedOperationsChanged(); },
    canReplay: (candidate) => !candidate.unmounted && candidate.crdtEnabled === true && candidate.canPushLocalEdits === true,
    pathExists: async (_roomId, relativePath) => vault.files.has(`${MOUNT}/${relativePath}`),
    isAssignedFileStillHere: async (roomId, assigned) => {
      if (!crdt.hasSharedIdentity(roomId, assigned.relativePath, assigned.identity)) return false;
      const path = `${MOUNT}/${assigned.relativePath}`;
      return await vault.exists(path) && await VaultSyncEngine.sha256(await vault.read(path)) === assigned.sha256;
    },
    create: async (roomId, relativePath, operationId, options) => {
      const session = await crdt.ensureSession(roomId, relativePath, { ...options, brandNewNote: true, operationId });
      return { relativePath: session.relativePath };
    },
    moveFile: (_roomId, relativePath, newRelativePath, isCurrent) =>
      vault.rename(`${MOUNT}/${relativePath}`, `${MOUNT}/${newRelativePath}`, isCurrent),
    rename: (roomId, oldRelativePath, relativePath, operationId, options) =>
      crdt.renameSession(roomId, oldRelativePath, relativePath, { operationId, ...options }),
    onNoteRenamed: () => undefined,
    resolveCreate: (roomId, relativePath, operationId) =>
      crdt.resolveCreateOperation(roomId, relativePath, operationId),
    resolveRename: (roomId, oldRelativePath, relativePath, operationId) =>
      crdt.resolveRenameOperation(roomId, oldRelativePath, relativePath, operationId),
    hasNoteMovedOn: (roomId, relativePath) => crdt.hasNoteMovedOn(roomId, relativePath),
    sharedRenameDestination: (roomId, relativePath) => crdt.sharedRenameDestination(roomId, relativePath),
    isNoteReplaced: (roomId, relativePath, renamedTo) => crdt.isNoteReplaced(roomId, relativePath, renamedTo),
    isNoteGone: (roomId, relativePath, identity) => crdt.isNoteGone(roomId, relativePath, identity),
    isRenameChecked: (roomId, relativePath) => crdt.isRenameChecked(roomId, relativePath),
    renamesAreChecked: () => socket.supportsGuardedRenames(),
    isNameShared: (roomId, relativePath) => crdt.isNameShared(roomId, relativePath),
    isNoteKnown: (roomId, relativePath) => getMountedFileEntry(room, relativePath) !== undefined || crdt.hasKnownDocument(roomId, relativePath),
    onRenameHeld: (_roomId, operation) => { heldRenames.push(operation.relativePath); },
    releaseRenamedNote: async (roomId, oldRelativePath, relativePath, { mayFollow }) => {
      const destination = mayFollow ? crdt.sharedRenameDestination(roomId, oldRelativePath) : undefined;
      await crdt.releaseRenamedNote(roomId, oldRelativePath, relativePath);
      const followed = destination !== undefined && await syncEngine.followSharedRename(room, oldRelativePath, relativePath, destination, server.deviceName,
        () => vault.rename(`${MOUNT}/${relativePath}`, `${MOUNT}/${destination}`));
      syncEngine.releaseCrdtFileTracking(room, oldRelativePath, relativePath);
      return followed;
    },
    onRenameRefused: () => undefined,
    onNameReleased: (roomId) => { socket.requestSnapshot(roomId); },
    retryLater: () => coordinator.retryLater(),
    reconcilePath: (roomId, relativePath) => crdt.syncNote(roomId, relativePath),
    keepSharedPath: async () => undefined,
    onSharedPathKept: () => undefined,
    onDeleteHeld: () => undefined,
    queueDelete: async (roomId, relativePath, operationId) => {
      const entry = getMountedFileEntry(room, relativePath);
      const taken = room.pendingCrdtOperations?.some((operation) =>
        operation.operationId !== operationId && !operation.deleteAfterAck && portablePathKey(operation.relativePath) === portablePathKey(relativePath));
      if (!taken && await vault.exists(`${MOUNT}/${relativePath}`)) return;
      for (let attempt = 1; ; attempt += 1) {
        try {
          const { version, sha256 } = await api.readFile(roomId, relativePath);
          const operation = room.pendingCrdtOperations?.find((candidate) => candidate.operationId === operationId);
          const allowed = operation?.deleteExpectedHashes && [...new Set(operation.kind === "create"
            ? [...operation.deleteExpectedHashes, await VaultSyncEngine.sha256("")]
            : operation.deleteExpectedHashes)];
          const checksContent = socket.supportsGuardedCrdtContentDeletes();
          if (allowed && (!allowed.length || (!checksContent && !allowed.includes(sha256)))) {
            undoneDeletes.push(relativePath);
            socket.requestSnapshot(roomId);
            break;
          }
          await api.deleteJournalFile(roomId, relativePath, version, operationId, checksContent ? allowed : undefined);
          break;
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === "VERSION_CONFLICT" && attempt < 3) continue;
          if (code === "CRDT_DELETE_TARGET_CHANGED") {
            undoneDeletes.push(relativePath);
            socket.requestSnapshot(roomId);
            break;
          }
          if (code !== "NOT_FOUND" && code !== "FILE_DELETED" && code !== "CRDT_STALE_EPOCH") throw error;
          break;
        }
      }
      await crdt.forgetLocalDelete(roomId, relativePath);
      if (entry && room.files[entry[0]] === entry[1]) delete room.files[entry[0]];
    },
    // Only for a rename that the relay refused, of a file deleted since.
    convertToCas: async (roomId, operation) => {
      if (operation.kind !== "rename" || !getMountedFileEntry(room, operation.oldRelativePath)?.[1].serverSha256) return;
      await crdt.forgetLocalDelete(roomId, operation.oldRelativePath);
      coordinator.handleLocalChange("delete", operation.oldRelativePath);
    },
    onUnsupported: () => {
      throw new Error("The test relay did not advertise CRDT operation receipts.");
    },
    onReplayError: (_roomId, operation, error) => {
      if ((error as { code?: unknown }).code === "FILE_EXISTS") {
        refusedNames.push(operation.relativePath);
        return;
      }
      // The operation is sent again on the next connection.
      if (socket.getState() !== "connected") return;
      if (expectedReplayErrors) return void expectedReplayErrors.push(error.message);
      throw new Error(`Failed to replay ${operation.operationId}: ${error.message}`);
    }
  });
  journal = buildJournal();
  // Without the connection, a delete cannot reach the relay over HTTP either.
  const deleteFile = api.deleteFile.bind(api);
  api.deleteFile = async (...args) => {
    if (socket.getState() !== "connected") throw Object.assign(new Error("offline"), { code: "DELETE_NEEDS_RELAY_UPGRADE" });
    return deleteFile(...args);
  };
  const pushErrors: string[] = [];
  const coordinator = new RoomPushCoordinator({
    room, syncEngine, deviceName: input.name, debounceMs: 200, onPersist: () => undefined,
    onError: (_relativePath, error) => {
      const code = (error as { code?: unknown }).code;
      if (code === "CRDT_DELETE_TARGET_CHANGED" || code === "FILE_DELETED") socket.refreshRoom(room.roomId);
      if (socket.getState() === "connected") pushErrors.push(String(code ?? error));
    },
    onDeleted: (relativePath) => {
      crdt.forgetKnownDocument(room.roomId, relativePath);
      journal.noteRemoteDelete(room.roomId, relativePath);
    },
    onNewLiveNote: (relativePath) => void journal.recordCreate(room.roomId, relativePath).then(() => clearPending(relativePath)),
    isStillMounted: () => !room.unmounted,
    isConnected: () => socket.getState() === "connected",
    onRetry: () => {
      journal.resume(room.roomId);
      if (room.pendingCrdtTextPaths?.length) socket.requestSnapshot(room.roomId);
    }
  });
  const controller = new CrdtEditorController({
    getSessionManager: () => crdt,
    resolveCrdtTarget: (path) => (path === vaultPath ? { roomId: input.roomId, relativePath: NOTE } : undefined),
    getViewPath: () => editorOpen ? vaultPath : undefined
  });
  // Obsidian closes the tab of a deleted file, and the tab of a renamed one shows its new name.
  vault.onLeft = (path) => {
    if (path !== vaultPath || !editorOpen) return;
    editorOpen = false;
    controller.unbindAll();
  };
  socket = new RoomSyncSocket(server, {
    crdt: {
      handleServerMessage: async (message) => {
        receivedCrdtMessages.push(message);
        if (PRESENCE_TYPES.has(message.type)) presenceReceived.push(message);
        await crdt.handleServerMessage(message);
      },
      handleRoomSnapshot: (roomId, files) => crdt.handleRoomSnapshot(roomId, files),
      onConnected: () => crdt.onConnected(),
    onDisconnected: () => crdt.onDisconnected(),
      onRoomVerified: (roomId, replacedPaths) => crdt.onRoomVerified(roomId, replacedPaths),
      missingDocuments: (roomId) => crdt.missingDocuments(roomId),
      holdMissingDocument: (roomId, relativePath) => crdt.holdMissingDocument(roomId, relativePath),
      recoverMissingDocuments: (roomId) => crdt.recoverMissingDocuments(roomId),
      confirmText: (roomId, relativePath, sha256) => crdt.confirmText(roomId, relativePath, sha256),
      isAwaitingVerification: (roomId, relativePath) => crdt.isAwaitingVerification(roomId, relativePath),
      rememberSharedRename: (roomId, relativePath, identity) => crdt.rememberSharedRename(roomId, relativePath, identity),
      registerKnownEpoch: (roomId, relativePath, epoch) => crdt.registerKnownEpoch(roomId, relativePath, epoch),
      isSessionOpen: (roomId, relativePath) => crdt.isSessionOpen(roomId, relativePath)
    },
    getMountedRoom: (roomId) => (roomId === room.roomId && !room.unmounted ? room : undefined),
    getApi: () => api,
    syncEngine,
    isOwnVersionKept: () => isOwnVersionKept,
    onApplied: () => undefined,
    onRevoked: () => undefined,
    onRoomDeleted: () => undefined,
    onAccessRevoked: () => undefined,
    onStateChange: (state) => {
      if (state !== "connected") journal.markDisconnected();
      else coordinator.retryPending({ beforeSnapshot: true });
    },
    isCrdtPathProtected: (roomId, relativePath) => journal.isPathProtected(roomId, relativePath),
    onProtectedRemoteDelete: (roomId, relativePath, inSnapshot) => journal.noteRemoteDelete(roomId, relativePath, inSnapshot),
    onRoomSnapshotApplied: (roomId, receiptsSupported, files, arrivedAt) => {
      journal.markSnapshotReady(roomId, receiptsSupported, arrivedAt);
      coordinator.retryPending();
      if (editorOpen) void controller.syncOpenViews([{ vaultPath, view }]);
      void replayPending(files, true);
    },
    onSavedDocumentQueued: (_roomId, file) => void replayPending([file], false)
  });
  sockets.push(socket);
  const replayPending = async (files: Parameters<VaultSyncEngine["canOpenPendingText"]>[2], complete: boolean): Promise<void> => {
    for (const relativePath of [...(room.pendingCrdtTextPaths ?? [])]) {
      if (room.unmounted || !await syncEngine.canOpenPendingText(room, relativePath, files, complete)) continue;
      const session = await crdt.ensureSession(room.roomId, relativePath, { brandNewNote: false }).catch(() => undefined);
      if (!session || await session.initialSync === false) continue;
      if (room.unmounted) return;
      clearPending(session.relativePath);
      if (editorOpen) await controller.syncOpenViews([{ vaultPath, view }]);
    }
  };

  const clearPending = (relativePath: string): void => {
    room.pendingCrdtTextPaths = room.pendingCrdtTextPaths?.filter((path) => path !== relativePath);
  };

  const view = new EditorView({
    state: EditorState.create({ doc: "", extensions: [controller.extension()] }),
    parent: document.body
  });
  views.push(view);
  let secondPane: EditorView | undefined;
  onSessionOpened = () => {
    if (editorOpen) {
      const open = secondPane ? [{ vaultPath, view }, { vaultPath, view: secondPane }] : [{ vaultPath, view }];
      void controller.syncOpenViews(open);
    }
  };
  onSessionRetiring = (roomId, relativePath) => {
    controller.unbindTarget(roomId, relativePath);
  };

  const readServerText = async (relativePath: string): Promise<string> => {
    const file = await api.readFile(room.roomId, relativePath);
    if (!("content" in file)) throw new Error(`Expected a text body for ${relativePath}`);
    return file.content;
  };

  return {
    name: input.name,
    baseUrl: input.baseUrl,
    token: input.deviceToken,
    vault,
    room,
    crdt,
    controller,
    socket,
    editorText: () => view.state.doc.toString(),
    type: (text) => {
      const at = view.state.doc.length;
      view.dispatch({ changes: { from: at, to: at, insert: text } });
    },
    replace: (from, to, text) => {
      view.dispatch({ changes: { from, to, insert: text } });
    },
    saveEditor: () => {
      vault.files.set(vaultPath, view.state.doc.toString());
      // Obsidian reports its own save too, and main.ts hands it on.
      if (crdt.isSessionOpen(room.roomId, NOTE)) void crdt.ensureSession(room.roomId, NOTE).catch(() => undefined);
    },
    reloadEditorOnVaultWrites: () => {
      vault.onWrite = (path, content) => {
        if (path !== vaultPath || !controller.isBound(view)) return;
        const current = view.state.doc.toString();
        if (current !== content) {
          view.dispatch({ changes: { from: 0, to: current.length, insert: content } });
        }
      };
    },
    openEditor: async () => {
      editorOpen = true;
      if (!controller.isBound(view)) {
        const diskText = vault.files.get(vaultPath) ?? "";
        const editorText = view.state.doc.toString();
        if (editorText !== diskText) {
          view.dispatch({ changes: { from: 0, to: editorText.length, insert: diskText } });
        }
      }
      await controller.syncOpenViews([{ vaultPath, view }]);
    },
    remount: async () => {
      // Production ordering: gate inbound first, remove reconnect desire/server subscription,
      // unbind only this room, await persisted/session retirement, then make the room live again.
      room.unmounted = true;
      socket.unsubscribe(room.roomId);
      controller.unbindRoom(room.roomId);
      await crdt.disposeRoom(room.roomId);
      room.unmounted = false;
      socket.subscribe(room.roomId);
      await new Promise((resolve) => setTimeout(resolve, 150));
      await controller.syncOpenViews([{ vaultPath, view }]);
    },
    unmount: async () => {
      room.unmounted = true;
      editorOpen = false;
      socket.unsubscribe(room.roomId);
      controller.unbindRoom(room.roomId);
      await syncEngine.reconcileLocalEdits(room);
      await syncEngine.queueUnsentText(room);
      await crdt.disposeRoom(room.roomId, [], [...(room.pendingCrdtTextPaths ?? []), ...(room.unsentCrdtTextPaths ?? [])]);
    },
    mount: async () => {
      await syncEngine.reconcileLocalEdits(room);
      room.unmounted = false;
      socket.subscribe(room.roomId);
    },
    renameNote: async (relativePath) => {
      editorOpen = false;
      controller.unbindRoom(room.roomId);
      await vault.rename(vaultPath, `${MOUNT}/${relativePath}`);
      await crdt.renameSession(room.roomId, NOTE, relativePath);
    },
    createNote: async (relativePath, text) => {
      vault.files.set(`${MOUNT}/${relativePath}`, text);
      await (await crdt.ensureSession(room.roomId, relativePath, { brandNewNote: true })).initialSync;
    },
    deleteNote: async (relativePath) => {
      editorOpen = false;
      controller.unbindRoom(room.roomId);
      const file = (await api.listFiles(room.roomId)).files.find((candidate) => candidate.relativePath === relativePath)!;
      await api.deleteFile(room.roomId, relativePath, file.version, { identity: file.fileIdentity });
      await crdt.forgetLocalDelete(room.roomId, relativePath);
      vault.files.delete(`${MOUNT}/${relativePath}`);
    },
    saveClosedNote: (text) => {
      vault.files.set(vaultPath, text);
      if (!crdt.isSessionOpen(room.roomId, NOTE) && !room.pendingCrdtTextPaths?.includes(NOTE)) (room.pendingCrdtTextPaths ??= []).push(NOTE);
      void crdt.ensureSession(room.roomId, NOTE, { brandNewNote: false }).then(async (session) => {
        if (await session.initialSync === false) return;
        clearPending(NOTE);
      }).catch(() => undefined);
    },
    dropConnection: (retryMs) => {
      const live = socket as unknown as { reconnectDelayMs: number; socket: { close(): void } };
      live.reconnectDelayMs = retryMs;
      live.socket.close();
    },
    setDeadLink: (dead) => { deadLink = dead; },
    conflictCopies: () => [...vault.files].filter(([path]) => isConflictCopyPath(path)).map(([, text]) => text),
    crdtMessageCount: () => sentCrdtMessages.length,
    serverText: () => readServerText(NOTE),
    sessionOpen: () => crdt.isSessionOpen(room.roomId, NOTE),
    editorBound: () => controller.isBound(view),
    receivedCrdtTypes: () => receivedCrdtMessages.map((message) => message.type),
    presenceSentCount: () => presenceSent.length,
    presenceReceivedCount: () => presenceReceived.length,
    remoteCaretCount: () => view.dom.querySelectorAll(".cm-ySelectionCaret").length,
    remoteCaretNames: () =>
      Array.from(view.dom.querySelectorAll(".cm-ySelectionInfo"), (node) => node.textContent ?? ""),
    select: (from, to) => {
      // focus() before dispatch: the selection only becomes a published cursor if the view is focused
      // at the moment y-codemirror's update() runs.
      view.focus();
      view.dispatch({ selection: { anchor: from, head: to } });
    },
    boldSelection: () => {
      const range = view.state.selection.main;
      const text = view.state.doc.sliceString(range.from, range.to);
      view.dispatch({ changes: { from: range.from, to: range.to, insert: `**${text}**` } });
    },
    view,
    openSecondPane: async () => {
      // Seeded with the note's current text, because that is what Obsidian hands a newly opened pane -
      // and yCollab's documented usage is `doc: ytext.toString()`. An empty pane would leave every
      // remote position pointing past the end of its document, so no caret could render.
      const extra = new EditorView({
        state: EditorState.create({ doc: view.state.doc.toString(), extensions: [controller.extension()] }),
        parent: document.body
      });
      views.push(extra);
      secondPane = extra;
      await controller.syncOpenViews([
        { vaultPath, view },
        { vaultPath, view: extra }
      ]);
      return extra;
    },
    closeSecondPane: async () => {
      secondPane = undefined;
      await controller.syncOpenViews([{ vaultPath, view }]);
    },
    sessionState: () => {
      const sessions = (crdt as unknown as { sessions: Map<string, { ytext: Y.Text; boundToEditor: boolean; epoch: number }> }).sessions;
      const session = [...sessions.values()].find((candidate) => candidate.epoch >= 0);
      return session ? { text: session.ytext.toString(), bound: session.boundToEditor, epoch: session.epoch } : undefined;
    },
    recordOfflineCreate: async (relativePath, text) => {
      vault.files.set(`${MOUNT}/${relativePath}`, text);
      const canBeRestored = canBeRestoredNote(room, relativePath);
      await journal.recordCreate(room.roomId, relativePath);
      if (!canBeRestored || !await syncEngine.keepRestoredNote(room, relativePath, () => journal.withdrawCreate(room.roomId, relativePath))) return;
      (room.pendingCrdtTextPaths ??= []).push(relativePath);
      socket.requestSnapshot(room.roomId);
    },
    recordOfflineRename: async (oldRelativePath, relativePath) => {
      // Obsidian reports a change in the moment it is made, so a replay never sees the file gone first.
      const renamed = vault.rename(`${MOUNT}/${oldRelativePath}`, `${MOUNT}/${relativePath}`);
      await journal.recordRename(room.roomId, oldRelativePath, relativePath);
      await renamed;
      clearPending(oldRelativePath);
    },
    recordOfflineDelete: async (relativePath) => {
      const evidence = journal.deleteEvidence(room.roomId, relativePath, (name, identity) =>
        crdt.textsSeenAtDelete(room.roomId, name, identity).map((text) => createHash("sha256").update(text, "utf8").digest("hex")));
      const deleted = vault.delete(`${MOUNT}/${relativePath}`);
      const disposition = await journal.recordDelete(room.roomId, relativePath, evidence.hashes);
      await deleted;
      clearPending(relativePath);
      if (disposition.handled) return;
      trackNoteInFile(room, disposition.relativePath, crdt.noteInFile(room.roomId, disposition.relativePath));
      const currentIdentity = sharedNoteIdentity(room, disposition.relativePath);
      if (!evidence.identity || (currentIdentity && sameFileIdentity(evidence.identity, currentIdentity))) {
        coordinator.handleLocalChange("delete", disposition.relativePath, undefined, evidence.hashes);
        await crdt.forgetLocalDelete(room.roomId, disposition.relativePath);
      } else socket.requestSnapshot(room.roomId);
      journal.deleteSettled(room.roomId, disposition.relativePath);
      socket.onQueuedOperationsChanged();
      if (disposition.nameReleased) socket.requestSnapshot(room.roomId);
    },
    recordOfflineModify: (relativePath) => {
      const paths = (room.pendingCrdtTextPaths ??= []);
      if (!paths.includes(relativePath)) paths.push(relativePath);
    },
    scanLocalEdits: async () => {
      const changed = await syncEngine.reconcileLocalEdits(room);
      return await syncEngine.queueUnsentText(room) || changed;
    },
    connect: () => {
      socket.connect();
      socket.subscribe(room.roomId);
    },
    restart: async () => {
      // Lets the reaction to the last save of a file finish.
      await new Promise((resolve) => setTimeout(resolve, 20));
      socket.disconnect();
      coordinator.dispose();
      controller.unbindAll();
      crdt.dispose();
      view.destroy();
      const viewIndex = views.indexOf(view);
      if (viewIndex >= 0) views.splice(viewIndex, 1);
      const persisted = JSON.parse(JSON.stringify({
        servers: [server],
        activeServerId: server.id,
        mountedRooms: { [room.roomId]: room },
        roomMountPaths: { [room.roomId]: room.mountPath }
      }));
      const restartedRoom = migrateVaultRoomsSettings(persisted).settings.mountedRooms[room.roomId];
      if (!restartedRoom) throw new Error("The persisted room was lost during settings migration.");
      return buildDevice({ ...input, vault, persistedRoom: restartedRoom, docAdapter });
    },
    markFirstOperationAttempted: () => {
      const operation = room.pendingCrdtOperations?.[0];
      if (!operation) throw new Error("Expected a pending CRDT operation.");
      operation.attemptedAt = "2026-08-03T00:00:01.000Z";
    },
    pendingOperationIds: () => (room.pendingCrdtOperations ?? []).map((operation) => operation.operationId),
    refusedNames,
    expectReplayErrors: () => (expectedReplayErrors = []),
    saveFile: (relativePath, text) => {
      const path = `${MOUNT}/${relativePath}`;
      const type = vault.files.has(path) ? "modify" : "create";
      vault.files.set(path, text);
      coordinator.handleLocalChange(type, relativePath);
    },
    winConflicts: () => { isOwnVersionKept = true; },
    heldRenames,
    misplacedNotes,
    undoneDeletes,
    pushErrors,
    serverPaths: async () => (await api.listFiles(room.roomId)).files
      .filter((file) => !file.deleted)
      .map((file) => file.relativePath),
    serverTextAt: readServerText
  };
}

export async function setupCrdtRoomWithTwoDevices(startRelay = startStandaloneRelay): Promise<{ app: TestRelay; room: { id: string }; a: Device; b: Device }> {
  const relay = await startRelay();
  relays.push(relay);
  const { baseUrl } = relay;
  const owner = (await relay.inject({
    method: "POST", url: "/api/bootstrap", payload: { displayName: "A", deviceName: "A", teamName: "Demo", pin: relay.bootstrapPin }
  })).json();
  const room = (
    await relay.inject({
      method: "POST",
      url: "/api/rooms",
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { name: "Room", type: "folder", sourcePath: "Room", mountName: MOUNT, capabilities: [] }
    })
  ).json().room;
  await relay.inject({
    method: "PATCH",
    url: `/api/rooms/${room.id}`,
    headers: { authorization: `Bearer ${owner.deviceToken}` },
    payload: { name: room.name, type: room.type, sourcePath: room.sourcePath, mountName: room.mountName, crdtEnabled: true }
  });

  const invite = (
    await relay.inject({
      method: "POST",
      url: `/api/teams/${owner.team.id}/invites`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { role: "member", expiresInMinutes: 60, maxUses: 1 }
    })
  ).json();
  const member = (
    await relay.inject({ method: "POST", url: "/api/join", payload: { inviteToken: invite.inviteToken, displayName: "B", deviceName: "B" } })
  ).json();
  await relay.inject({
    method: "POST",
    url: `/api/rooms/${room.id}/acl`,
    headers: { authorization: `Bearer ${owner.deviceToken}` },
    payload: { subjectType: "user", subjectId: member.user.id, effect: "allow", preset: "editor", pathPattern: "**/*" }
  });

  const a = buildDevice({ baseUrl, deviceToken: owner.deviceToken, name: "A", roomId: room.id });
  const b = buildDevice({ baseUrl, deviceToken: member.deviceToken, name: "B", roomId: room.id });
  for (const device of [a, b]) {
    device.socket.connect();
    device.socket.subscribe(room.id);
  }
  await waitFor(() => a.socket.getState() === "connected" && b.socket.getState() === "connected", "both devices to connect");
  return { app: relay, room, a, b };
}

/** Text both devices start with in `sharedNote`. */
export const BASE = "shared baseline\n";
export const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Both devices hold the note, their editors are saved and their documents are on disk. */
export async function sharedNote(startRelay?: () => Promise<TestRelay>) {
  const { a, b } = await setupCrdtRoomWithTwoDevices(startRelay);
  a.vault.files.set(vaultPath, "");
  await a.crdt.ensureSession(a.room.roomId, NOTE, { brandNewNote: true });
  await a.openEditor();
  a.type(BASE);
  await waitFor(async () => (await a.serverText()) === BASE, "relay to materialize the baseline");
  await b.openEditor();
  await waitFor(() => b.editorBound() && b.editorText() === BASE, "B to receive the baseline");
  a.saveEditor();
  b.saveEditor();
  await settle(1_000);
  return { a, b };
}

export async function typeOffline(b: Device): Promise<void> {
  b.socket.disconnect();
  b.type("B offline\n");
  b.saveEditor();
  await settle(1_000);
}

/** B has the shared note, but closed and with no document in memory. */
export async function sharedNoteClosedOnB() {
  const { a, b: first } = await sharedNote();
  const b = await first.restart();
  await b.scanLocalEdits();
  b.connect();
  await waitFor(() => b.socket.getState() === "connected", "B to reconnect");
  await settle(500);
  return { a, b };
}

/** A moves the shared note away and creates another one under its name, at the same epoch. */
export async function replaceNote(a: Device): Promise<void> {
  await a.renameNote("moved.md");
  await a.createNote(NOTE, "replacement\n");
  await waitFor(async () => (await a.serverText()) === "replacement\n", "relay to hold the replacement");
}

/** Relay 0.3.0 sends file identities, but renames whatever note has the name, and does not say that it checks. */
export function withoutRenameChecks(): () => void {
  const parse = JSON.parse;
  JSON.parse = (text: string, reviver?: Parameters<typeof parse>[1]) => {
    const value = parse(text, reviver) as { type?: string; fileIdentity?: unknown; capabilities?: { guardedRenames?: unknown } } | null;
    if (value?.type === "crdt_rename") delete value.fileIdentity;
    if (value?.type === "hello_ok") delete value.capabilities?.guardedRenames;
    return value;
  };
  return () => { JSON.parse = parse; };
}

/** Relays up to 0.2.9 send no file identities, and no baseline for a created note, so they cannot check renames either.
 *  Drops all of it from everything received; returns the undo. */
export function withoutFileIdentities(): () => void {
  const parse = JSON.parse;
  const strip = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (!Array.isArray(value)) delete (value as { fileIdentity?: unknown }).fileIdentity;
    Object.values(value).forEach(strip);
  };
  JSON.parse = (text: string, reviver?: Parameters<typeof parse>[1]) => {
    const value = parse(text, reviver) as { type?: string; baseline?: unknown; capabilities?: { guardedRenames?: unknown } } | null;
    strip(value);
    if (value?.type === "hello_ok") delete value.capabilities?.guardedRenames;
    if (value?.type === "crdt_created") delete value.baseline;
    return value;
  };
  return () => { JSON.parse = parse; };
}
