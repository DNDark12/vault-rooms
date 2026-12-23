import * as Y from "yjs";
import { assertPortablePath, isCrdtEligiblePath, portablePathKey, type SyncClientMessage, type SyncServerMessage } from "@vault-rooms/protocol";
import { CRDT_TEXT_KEY } from "vault-rooms-relay/embedded-core";
import type { CrdtDocStore, CrdtRoomAccessOptions } from "./crdtDocStore.js";
import { reconcileYTextWithDiskText } from "./crdtReconcile.js";
import { CrdtPresenceSession } from "./crdtPresence.js";

/** Origin tag applied when hydrating a Y.Doc from persisted state (contract 1.12) - never sent
 *  back to the server, same reasoning as REMOTE_ORIGIN below (it's not a new edit, just replaying
 *  what the doc already durably had). */
const HYDRATE_ORIGIN = Symbol("crdt-hydrate");
/** Origin tag applied to updates that arrived from the server (handshake diffs or fanout) - the
 *  `doc.on("update")` listener skips re-sending anything tagged with this, so remote-applied
 *  updates never echo back to the server that just sent them. */
export const REMOTE_ORIGIN = Symbol("crdt-remote");
/** Exported for tests/editor-binding code that want to tag their own local-origin transactions
 *  explicitly (anything that isn't REMOTE_ORIGIN/HYDRATE_ORIGIN is already treated as local by the
 *  update listener - see the doc comment on CrdtSessionManager - but a named constant reads better
 *  than `undefined` at call sites that want to be explicit about it). */
export const LOCAL_ORIGIN = Symbol("crdt-local");

const PERSIST_DEBOUNCE_MS = 800;
const MATERIALIZE_DEBOUNCE_MS = 800;
/** Bound on reconcileAgainstDisk's retry loop (see its doc comment) - a real run would only ever
 *  need more than one attempt under a continuous flood of incoming updates for several disk-read
 *  round trips in a row; this just guarantees the loop can't spin forever. */
const MAX_RECONCILE_ATTEMPTS = 5;

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function fromBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

async function textSha256(text: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");
}

const EMPTY_STATE_VECTOR = Y.encodeStateVector(new Y.Doc());
const EMPTY_TEXT_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** A full relay state must include shared Yjs history before an unidentified cache can join it. */
function sharesHistory(doc: Y.Doc, relayState: Uint8Array): boolean {
  const local = Y.decodeStateVector(Y.encodeStateVector(doc));
  const relay = Y.parseUpdateMeta(relayState).to;
  return [...relay.keys()].some((client) => local.has(client));
}

/** True when turning the document into `diskText` would delete text the relay has never had. The file may simply be
 *  older than that text, which cannot be told from a deletion. */
function deletesUnsentText(doc: Y.Doc, diskText: string, relayClocks: Map<number, number>): boolean {
  const trial = new Y.Doc();
  try {
    Y.applyUpdate(trial, Y.encodeStateAsUpdate(doc));
    let deletes = false;
    trial.on("afterTransaction", (transaction: Y.Transaction) => {
      transaction.deleteSet.clients.forEach((items, client) => {
        if (items.some(({ clock, len }) => clock + len > (relayClocks.get(client) ?? 0))) deletes = true;
      });
    });
    reconcileYTextWithDiskText(trial.getText(CRDT_TEXT_KEY), diskText, LOCAL_ORIGIN);
    return deletes;
  } finally {
    trial.destroy();
  }
}

function sessionKey(roomId: string, relativePath: string): string {
  return `${roomId}\0${portablePathKey(relativePath)}`;
}

/** CRDT rejection that preserves the server error code for recovery decisions. */
export class CrdtRejectedError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "CrdtRejectedError";
  }
}

export type CrdtSession = {
  roomId: string;
  relativePath: string;
  epoch: number;
  doc: Y.Doc;
  ytext: Y.Text;
  /** Whether this session is currently bound to an open CM6 editor (crdtEditorBinding.ts). While
   *  bound, remote updates are applied to the doc but not separately materialized to disk (the
   *  editor + Obsidian's own save own the on-disk copy) - matching the research spec's "remote
   *  updates apply into the editor without touching the file on disk until Obsidian's own save." */
  boundToEditor: boolean;
  /** Bumped by the `doc.on("update", ...)` listener on *every* applied update, regardless of
   *  origin (local, remote, hydrate). Lets `reconcileAgainstDisk` detect whether a concurrent
   *  `remote_crdt_update`/handshake merge landed in the Y.Doc while a `readDiskText` await was in
   *  flight - see that method's doc comment for the data-loss bug this closes. */
  revision: number;
  /** Text this manager last read from or wrote to the note's file while no editor owned it; undefined when
   *  unknown. resumeRoom compares against it to tell which side moved while the note was blocked. */
  diskText?: string;
  /** Disk text that holds no local edit but differs from the saved document. The first handshake decides the
   *  text; comparing the two before it would send a teammate's words again, or undo them. */
  settledDiskText?: string;
  /** The disk has changed and its tracked baseline may be newer than the cache. */
  deferredDiskHash?: string;
  /** A handshake has joined the document and its file, so the next saved document is the file's base. */
  synced?: boolean;
  /** Local changes were sent on this connection and the relay has not shown a text that includes them. */
  sentSinceConnect?: boolean;
  /** The document holds local changes the relay may not have. */
  unsent?: boolean;
  /** No file identity says that the relay's note at this path is this document's. Nothing is sent or merged until
   *  a handshake shows that they share history. */
  unproven?: boolean;
  editorCloseRead?: Promise<void>;
  /** The document's text when its editor closed. Obsidian may still write it to the file. */
  closedEditorText?: string;
  /** The last write of the document's text to its file, while it runs. */
  diskWrite?: Promise<void>;
  unblockReconcile?: Promise<void>;
  /** Exact callback registered with Y.Doc, retained so retirement can remove it before destroy. */
  updateHandler: (update: Uint8Array, origin: unknown) => void;
  /** Resolves after the first server step2 has hydrated/reconciled this document. Editor binding
   *  waits for this so an already-populated CM6 view is never attached to a still-empty replacement
   *  Y.Doc during remount. False when the document was retired first, so the relay may lack its text. */
  initialSync: Promise<boolean>;
  resolveInitialSync: (synced: boolean) => void;
  /** Live cursors. Bound to this session's immutable Y.Doc: when an epoch bump or recovery replaces
   *  the doc, the whole presence session is destroyed and rebuilt alongside it rather than being
   *  re-pointed, because yCollab freezes (ytext, awareness) together into one CodeMirror facet. */
  presence: CrdtPresenceSession;
};

type ResolvedCrdtCreate = {
  epoch: number;
  relativePath: string;
  documentCreatedNow: boolean;
  baseline?: { fileId: string; version: number; sha256: string };
};

export type CrdtSessionManagerDeps = {
  /** Returns false when the socket wasn't open and the message was dropped. Anything that waits for a reply
   *  must treat that as an immediate failure - see `performRename`/`ensureEpoch`. */
  send: (message: SyncClientMessage) => boolean | void;
  docStore: CrdtDocStore;
  isRoomCrdtEnabled: (roomId: string) => boolean;
  /** Persist unique quarantined text before discarding its old identity. Recovery refuses to
   * remove any cached/live document when this callback is absent. */
  preserveRecoveredText?: (roomId: string, relativePath: string, text: string, expectedSha256: string | null) => Promise<void>;
  /** A held disk edit has no shared Y.Doc history to merge against when adopting an uncached note. */
  preserveUncachedDiskText?: (roomId: string, relativePath: string, text: string) => Promise<void>;
  /** Hash of the last known disk text, which came from the relay or matched the document. */
  diskBaselineHash?: (roomId: string, relativePath: string) => string | undefined;
  /** True when the saved document, not `diskBaselineHash`, is the base of a disk edit. */
  documentFollowsFile?: (roomId: string, relativePath: string) => boolean;
  /** A synced document was saved; the caller records that it follows the file. */
  onDocumentSaved?: (roomId: string, relativePath: string) => void;
  /** The tracking predates identities or came from a relay that does not supply them. */
  unidentifiedNote?: (roomId: string, relativePath: string) => boolean;
  /** The old edits were preserved and the replacement is on disk. */
  onForeignNoteAdopted?: (roomId: string, relativePath: string) => Promise<void> | void;
  /** Reports whether a note's document holds local changes the relay may not have, so the caller can save that. */
  onUnsentChanged?: (roomId: string, relativePath: string, unsent: boolean) => void;
  isPathBlocked?: (roomId: string, relativePath: string) => boolean;
  /** Pending structural journal paths must not adopt a reconnect snapshot before their receipt is
   *  resolved, or an unrelated server document can overwrite the offline local note. */
  isPathProtectedByJournal?: (roomId: string, relativePath: string) => boolean;
  /** A note this device deleted whose delete has not reached the relay yet. A teammate's live edit must not
   *  reopen its document: materializing would write the note back, and the delete would then be dropped. */
  isLocalDeletePending?: (roomId: string, relativePath: string) => boolean;
  /** Reads the current on-disk text for reconciliation. Returns null if the file doesn't exist
   *  locally (nothing to reconcile against yet - e.g. a brand-new remote document not yet
   *  downloaded). */
  readDiskText: (roomId: string, relativePath: string) => Promise<string | null>;
  /** Writes materialized text for a document without an open editor. */
  writeDiskText: (roomId: string, relativePath: string, text: string) => Promise<void>;
  writeDiskTextIfUnchanged?: (roomId: string, relativePath: string, expected: string, text: string) => Promise<boolean>;
  /** Applies a remote CRDT rename to the vault file. */
  renameDiskFile: (roomId: string, oldRelativePath: string, newRelativePath: string) => Promise<void>;
  onSessionChanged?: (roomId: string, relativePath: string) => void;
  /** Synchronously removes editor bindings before a session's Y.Doc is destroyed. */
  onSessionRetiring?: (roomId: string, relativePath: string) => void;
  /** Lets the editor controller attach open views after a replacement/new session becomes live. */
  onSessionOpened?: (roomId: string, relativePath: string) => void;
  /** A local create confirmed by the relay, before its first materialized update. */
  onDocumentCreated?: (roomId: string, relativePath: string, baseline: NonNullable<ResolvedCrdtCreate["baseline"]> & { epoch: number }) => void;
  /** Called when the server assigned this device's brand-new note a different path than the one it
   *  asked for, because another device had already created a note at that path first (every new
   *  Obsidian note starts with the same default name, so this is routine, not an error). The local
   *  file has already been moved to `relativePath` by the time this fires - main.ts uses it to tell
   *  the user why the note they just made is now called something else. */
  onPathReassigned?: (roomId: string, requestedRelativePath: string, relativePath: string) => void;
  createRequestId?: () => string;
  schedule?: (fn: () => void, ms: number) => number;
  cancel?: (id: number) => void;
};

/** The subset of RoomSyncSocket's wiring the CRDT lane needs - kept as a small structural interface
 *  (rather than importing RoomSyncSocket's own types back) so syncWsClient.ts can depend on this
 *  without a circular import. */
export interface CrdtWsBridge {
  handleServerMessage(message: SyncServerMessage): Promise<void>;
  handleRoomSnapshot(roomId: string, files: Array<{ relativePath: string; crdtEpoch?: number; pathCollision?: boolean; sha256?: string | null; deleted?: boolean }>, previousCollisionPaths?: string[]): void | Promise<void>;
  /** Re-runs the outbound half of the bidirectional handshake for every currently-active session -
   *  call this once the socket (re)connects (contract 1.3, blocker 1: this is what recovers a local
   *  edit made while offline, since the server's reply to this step1 request is what will surface
   *  it wants the client's missing update). */
  onConnected(): void;
  /** Called when the connection is lost, so requests waiting on a server reply can be failed instead of
   *  hanging forever - see the implementation for the orphaned-rename bug that caused. */
  onDisconnected(): void;
  /** Records a document's epoch learned from a `remote_file_change` announce/materialize, so the disk
   *  write it triggers can't make this device try to create a document the server already has - see
   *  the implementation's doc comment for the feedback loop this prevents. */
  registerKnownEpoch(roomId: string, relativePath: string, epoch: number): void;
  /** Call with every snapshot, after `handleRoomSnapshot`: documents that waited for it reconnect now, except
   *  those of `replacedPaths`, whose name the relay has given to another note. Those send nothing until
   *  `forgetLocalDelete` retires them. */
  onRoomVerified?(roomId: string, replacedPaths: string[]): void;
  /** True while the relay may hold another note under this open document's name. */
  isAwaitingVerification?(roomId: string, relativePath: string): boolean;
  /** Call with the hash of every text the relay publishes for an open document. */
  confirmText?(roomId: string, relativePath: string, sha256: string): Promise<void>;
  /** Whether a live CRDT session owns this path. */
  isSessionOpen(roomId: string, relativePath: string): boolean;
}

/**
 * Owns per-file CRDT session state on the client: persistent hydration (contract 1.12, strategy A),
 * the bidirectional handshake (contract 1.3) both as the initiator (on session open / reconnect)
 * and as the responder (to the server's own independently-sent step1), first-create + stale-epoch
 * resync (contracts 1.5/1.9/1.10), and origin-tagged update forwarding so remote-applied updates
 * never echo back to the server that sent them.
 *
 * A session is only ever created for a path that is both CRDT-eligible (`.md`) and in a room with
 * `crdtEnabled` - `ensureSession` throws if called for anything else, since every caller (the editor
 * binding, the file-watcher's CRDT-lane branch) is expected to have already checked this via
 * `isCrdtManagedLocalChange`/equivalent before calling in.
 */
export class CrdtSessionManager implements CrdtWsBridge {
  private readonly sessions = new Map<string, CrdtSession>();
  private readonly knownEpoch = new Map<string, number>();
  private readonly knownPaths = new Map<string, string>();
  private readonly collisionKeys = new Set<string>();
  private readonly collisionPaths = new Map<string, Set<string>>();
  private readonly recoveringCollisionKeys = new Set<string>();
  private readonly pendingCreate = new Map<
    string,
    {
      key: string;
      resolve: (created: ResolvedCrdtCreate) => void;
      reject: (error: Error) => void;
    }
  >();
  /** Coalesces concurrent `ensureSession` callers for the same (roomId, relativePath) onto one
   *  in-flight open (see `ensureSession`'s doc comment for why this needs to wrap the whole open,
   *  not just the epoch fetch). */
  private readonly pendingSessionOpen = new Map<string, Promise<CrdtSession>>();
  private readonly pendingHandshake = new Map<string, string>();
  /** Correlates an in-flight `crdt_rename` request with its `crdt_renamed`/`crdt_rejected` answer -
   *  see `renameSession`. */
  private readonly pendingRename = new Map<
    string,
    { resolve: (acked: { epoch: number; relativePath: string }) => void; reject: (error: Error) => void }
  >();
  /** One promise chain per room, serializing `renameSession` calls - see its doc comment for the
   *  duplicate-file race this closes. Keyed by room (not by path) deliberately: a rename chain's
   *  whole point is that each link's path depends on the previous link's outcome. */
  private readonly renameChains = new Map<string, Promise<unknown>>();
  /** Paths with an in-flight `recoverMissingDocument` attempt - see that method for why re-entrancy
   *  here has to be blocked rather than retried. */
  private readonly recoveringPaths = new Set<string>();
  /** Destination paths of in-flight renames. `ensureSession` waits for the rename rather than creating
   *  a competing document at a path a rename is about to move an existing document onto - see
   *  `renameSession` for the self-collision this closes. */
  private readonly pendingRenameTargets = new Set<string>();
  private readonly persistTimers = new Map<string, number>();
  /** Retirement, recovery and every cache writer share the same room queue. A completed repair
   * must never be followed by an older save that recreates the discarded identity. */
  private readonly cacheOperations = new Map<string, Promise<void>>();
  private readonly identityGenerations = new Map<string, number>();
  /** Rooms whose connection dropped. While away, a name can pass to another note at the same epoch, so nothing is
   *  sent for an open document until the next snapshot tells which note holds its name. */
  private readonly unverifiedRooms = new Set<string>();
  private readonly replacedKeys = new Set<string>();
  private readonly roomDisposals = new Map<string, Promise<void>>();
  private readonly materializeTimers = new Map<string, number>();
  private readonly schedule: (fn: () => void, ms: number) => number;
  private readonly cancel: (id: number) => void;
  private requestCounter = 0;
  private disposed = false;
  private disposePromise: Promise<void> | undefined;

  constructor(private readonly deps: CrdtSessionManagerDeps) {
    this.schedule = deps.schedule ?? ((fn, ms) => window.setTimeout(fn, ms));
    this.cancel = deps.cancel ?? ((id) => window.clearTimeout(id));
  }

  /** True when this device keeps a document for the note at this epoch, open or saved. */
  async hasDocument(roomId: string, relativePath: string, epoch: number): Promise<boolean> {
    if (this.sessions.get(sessionKey(roomId, relativePath))?.epoch === epoch) return true;
    return await this.withCacheAccess(roomId, () => this.deps.docStore.load(roomId, relativePath, epoch)) !== null;
  }

  private setUnsent(session: CrdtSession, unsent: boolean): void {
    if (Boolean(session.unsent) === unsent) return;
    session.unsent = unsent;
    this.deps.onUnsentChanged?.(session.roomId, session.relativePath, unsent);
  }

  /** Compare the exact tracked epoch without opening a session or sending traffic. */
  async matchesDiskBaseline(roomId: string, relativePath: string, epoch: number, text: string): Promise<boolean> {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    if (session?.epoch === epoch) return session.diskText === text || session.ytext.toJSON() === text;
    const persisted = await this.withCacheAccess(roomId, () => this.deps.docStore.load(roomId, relativePath, epoch));
    if (!persisted) return false;
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, persisted, HYDRATE_ORIGIN);
      return doc.getText(CRDT_TEXT_KEY).toJSON() === text;
    } finally {
      doc.destroy();
    }
  }

  /** Feeds per-file known epochs from a `room_snapshot` (contract 1.11) - the only source of epoch
   *  info for a document this device hasn't created itself in this session. */
  async handleRoomSnapshot(roomId: string, files: Array<{ relativePath: string; crdtEpoch?: number; pathCollision?: boolean; sha256?: string | null; deleted?: boolean }>, previousCollisionPaths: string[] = []): Promise<void> {
    if (this.disposed) throw new CrdtRejectedError("SESSION_INVALIDATED", "The CRDT session manager is retiring or disposed.");
    const previousCollisions = new Set([...this.collisionKeys].filter((key) => key.startsWith(`${roomId}\0`)));
    for (const path of previousCollisionPaths) {
      const key = sessionKey(roomId, path);
      previousCollisions.add(key);
      this.quarantinePath(roomId, path);
    }
    for (const file of files) {
      if (!file.pathCollision) continue;
      this.quarantinePath(roomId, file.relativePath);
    }
    const liveKeys = new Set(files.filter((file) => !file.deleted).map((file) => sessionKey(roomId, file.relativePath)));
    for (const file of files) {
      const key = sessionKey(roomId, file.relativePath);
      if (file.pathCollision || (file.deleted && liveKeys.has(key))) continue;
      if (!previousCollisions.has(key) && this.isPathBlocked(roomId, file.relativePath)) continue;
      if (previousCollisions.has(key)) {
        this.quarantinePath(roomId, file.relativePath);
        await this.withCacheAccess(roomId, () => this.preserveQuarantinedIdentity(roomId, key, file.sha256 ?? null));
      }
      if (!file.deleted && file.crdtEpoch !== undefined && !this.deps.isPathProtectedByJournal?.(roomId, file.relativePath)) {
        this.knownEpoch.set(sessionKey(roomId, file.relativePath), file.crdtEpoch);
        this.knownPaths.set(sessionKey(roomId, file.relativePath), file.relativePath);
      }
    }
    const representedKeys = new Set(files.map((file) => sessionKey(roomId, file.relativePath)));
    for (const key of previousCollisions) {
      if (representedKeys.has(key)) continue;
      this.invalidateOpen(key);
      await this.withCacheAccess(roomId, () => this.preserveQuarantinedIdentity(roomId, key, null));
    }
  }

  /** Call before changing local collision tracking or renaming an exact file. The caller keeps
   * its own path pause until that follow-up succeeds; failures retain this manager's pause too. */
  async preserveLocalPathAliases(roomId: string, relativePaths: string[]): Promise<void> {
    if (this.disposed) throw new Error("The CRDT session manager was disposed.");
    const keys = new Set<string>();
    for (const path of relativePaths) {
      keys.add(sessionKey(roomId, path));
      this.quarantinePath(roomId, path);
    }
    await this.withCacheAccess(roomId, async () => {
      for (const key of keys) await this.preserveQuarantinedIdentity(roomId, key, null);
    });
  }

  private async preserveQuarantinedIdentity(roomId: string, key: string, expectedSha256: string | null): Promise<void> {
    // Read the current owner only after prior saves/retirement have completed.
    const session = this.sessions.get(key);
    this.recoveringCollisionKeys.add(key);
    try {
      if (session) {
        this.deps.onSessionRetiring?.(roomId, session.relativePath);
        this.cancelSessionTimers(session);
      }
      const paths = new Set(this.collisionPaths.get(key));
      if (session) paths.add(session.relativePath);
      const knownPath = this.knownPaths.get(key);
      if (knownPath) paths.add(knownPath);
      const persisted: Array<{ path: string; epoch: number; text: string }> = [];
      for (const path of paths) {
        for (const saved of await this.deps.docStore.loadAllEpochs(roomId, path)) {
          const doc = new Y.Doc();
          try {
            Y.applyUpdate(doc, saved.state, HYDRATE_ORIGIN);
            persisted.push({ path, epoch: saved.epoch, text: doc.getText(CRDT_TEXT_KEY).toJSON() });
          } finally {
            doc.destroy();
          }
        }
      }
      if (!this.deps.preserveRecoveredText && (session || persisted.length > 0)) {
        throw new Error("Cannot recover a quarantined document without preserving its local text.");
      }
      const preserved = new Set<string>();
      const preserve = async (path: string, text: string) => {
        if (preserved.has(text)) return;
        await this.deps.preserveRecoveredText?.(roomId, path, text, expectedSha256);
        preserved.add(text);
      };
      for (const saved of persisted) await preserve(saved.path, saved.text);
      if (session) {
        do {
          await preserve(session.relativePath, session.ytext.toJSON());
        } while (!preserved.has(session.ytext.toJSON()));
        this.teardownSession(session);
        this.sessions.delete(key);
      }
      for (const saved of persisted) await this.deps.docStore.deleteEpoch(roomId, saved.path, saved.epoch);
      this.knownEpoch.delete(key);
      this.knownPaths.delete(key);
      this.collisionPaths.delete(key);
      this.collisionKeys.delete(key);
    } finally {
      this.recoveringCollisionKeys.delete(key);
    }
  }

  onRoomVerified(roomId: string, replacedPaths: string[]): void {
    for (const key of [...this.replacedKeys]) if (key.startsWith(`${roomId}\0`)) this.replacedKeys.delete(key);
    for (const path of replacedPaths) this.replacedKeys.add(sessionKey(roomId, path));
    if (!this.unverifiedRooms.delete(roomId)) return;
    for (const session of this.sessions.values()) {
      if (session.roomId === roomId) this.reconnectSession(session);
    }
  }

  isAwaitingVerification(roomId: string, relativePath: string): boolean {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    return this.isHeldForSnapshot(roomId, relativePath) || session?.unproven === true || session?.deferredDiskHash !== undefined;
  }

  private isHeldForSnapshot(roomId: string, relativePath: string): boolean {
    return this.unverifiedRooms.has(roomId) || this.replacedKeys.has(sessionKey(roomId, relativePath));
  }

  /** The relay published this text for the note. When the document holds the same, the relay has every local
   *  change: an update message alone is never acknowledged. */
  async confirmText(roomId: string, relativePath: string, sha256: string): Promise<void> {
    const key = sessionKey(roomId, relativePath);
    const session = this.sessions.get(key);
    if (!session || (!session.sentSinceConnect && !session.unsent)) return;
    const revision = session.revision;
    if (await textSha256(session.ytext.toJSON()) !== sha256 || session.revision !== revision || this.sessions.get(key) !== session) return;
    session.sentSinceConnect = false;
    this.setUnsent(session, false);
  }

  /** Counts changes the relay has not confirmed as unsent. Call before the room's documents go away: a dead link
   *  can accept them for minutes. */
  markUnconfirmed(roomId: string): void {
    for (const session of this.sessions.values()) {
      if (session.roomId === roomId && session.sentSinceConnect) this.setUnsent(session, true);
    }
  }

  private reconnectSession(session: CrdtSession): void {
    if (this.isPathBlocked(session.roomId, session.relativePath) || this.deps.isPathProtectedByJournal?.(session.roomId, session.relativePath)) return;
    this.startHandshake(session);
  }

  /** Before another note takes this document's name: writes text the relay may not have to the file, where it
   *  can be kept as a copy. Returns whether there was any. */
  async flushUnsent(roomId: string, relativePath: string): Promise<boolean> {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    if (!session?.unsent) return false;
    const diskText = await this.deps.readDiskText(roomId, relativePath);
    const text = session.ytext.toJSON();
    if (diskText === text) return true;
    // The file can hold an edit of its own that never reached the document.
    if (diskText !== null && diskText !== session.diskText && await textSha256(diskText) !== this.deps.diskBaselineHash?.(roomId, relativePath)) {
      await this.deps.preserveRecoveredText?.(roomId, relativePath, diskText, null);
    }
    await this.replaceDiskText(session, text, diskText ?? undefined, () => true);
    return true;
  }

  /** Re-runs the handshake for every live session - call on reconnect (blocker 1: outbound recovery
   *  of a local edit made while offline). */
  onConnected(): void {
    if (this.disposed) return;
    for (const session of this.sessions.values()) this.reconnectSession(session);
  }

  /**
   * Fails every request that was waiting on a server reply, because that reply is never coming once the
   * connection is gone. Only the two request kinds whose callers have real recovery logic are settled:
   * `renameSession`'s promise (main.ts decides between creating at the new path and leaving both paths
   * alone) and `ensureEpoch`'s create (its caller reports the failure and the next vault event retries).
   * Leaving them pending was a live bug: a `crdt_rename` interrupted by a dropped socket never resolved
   * *or* rejected, so main.ts's fallback never ran and the session stayed keyed to the old path while the
   * file on disk had already moved. Pending handshakes need no such treatment - `onConnected` restarts
   * one for every open session on reconnect.
   */
  onDisconnected(): void {
    // Presence is not re-announced from onConnected: it waits for each session's own handshake to
    // complete (see the crdt_sync_step2 handler). Local selections are retained across the gap so the
    // re-announce lands where the user actually is.
    // Every known room, not only those with an open document: one opened during the gap must wait too.
    for (const key of [...this.knownEpoch.keys(), ...this.sessions.keys()]) this.unverifiedRooms.add(key.slice(0, key.indexOf("\0")));
    for (const session of this.sessions.values()) {
      session.presence.setTransportReady(false);
      if (this.deps.unidentifiedNote?.(session.roomId, session.relativePath)) session.unproven = true;
      if (session.sentSinceConnect) this.setUnsent(session, true);
      session.sentSinceConnect = false;
    }
    const reason = new Error("The connection to the server was lost before this request was answered.");
    for (const [requestId, pending] of [...this.pendingRename.entries()]) {
      this.pendingRename.delete(requestId);
      pending.reject(reason);
    }
    for (const [requestId, pending] of [...this.pendingCreate.entries()]) {
      this.pendingCreate.delete(requestId);
      pending.reject(reason);
    }
    this.pendingHandshake.clear();
  }

  /** Re-runs the handshake for a room's open sessions after its blocked file types were relaxed. Edits made
   *  while a note was blocked stay in its document unsent, and the relay holds later updates that depend on
   *  them; the handshake's server step1 asks for exactly those.
   *
   *  A note not open in an editor may also have been rewritten on disk while blocked. That text enters the
   *  document first: once a remote update lands, materializing it would overwrite the disk edit. Live updates
   *  for the note are dropped until then, and the handshake that follows brings them back. */
  async resumeRoom(roomId: string): Promise<void> {
    if (this.disposed) return;
    const resuming = [...this.sessions.values()].filter((session) => session.roomId === roomId &&
      !this.isPathBlocked(roomId, session.relativePath) && !this.deps.isPathProtectedByJournal?.(roomId, session.relativePath));
    await Promise.all(resuming.map(async (session) => {
      const key = sessionKey(roomId, session.relativePath);
      if (session.unblockReconcile) return session.unblockReconcile;
      if (!session.boundToEditor) {
        session.unblockReconcile = this.resumeFromDisk(session);
        try {
          await session.unblockReconcile;
        } finally {
          session.unblockReconcile = undefined;
        }
      }
      if (this.sessions.get(key) === session) this.startHandshake(session);
    }));
  }

  /** Reads a note's disk text back after an unblock. A teammate's edit that arrived just before the block was
   *  never written to disk, so a plain diff would send the stale file as the user deleting it. The text last
   *  known on disk shows which side moved; when both did, the disk edit is kept as a recovered copy. */
  private async resumeFromDisk(session: CrdtSession): Promise<void> {
    const { roomId, relativePath } = session;
    const key = sessionKey(roomId, relativePath);
    const timer = this.materializeTimers.get(key);
    if (timer !== undefined) {
      this.cancel(timer);
      this.materializeTimers.delete(key);
    }
    for (let attempt = 0; ; attempt++) {
      if (attempt === MAX_RECONCILE_ATTEMPTS) {
        // Keep the session in unblock reconciliation. Starting the handshake here could
        // materialize over the newest save, which has not made it into a conflict copy.
        await new Promise<void>((resolve) => this.schedule(resolve, MATERIALIZE_DEBOUNCE_MS));
        attempt = 0;
      }
      const editorCloseRead = session.editorCloseRead;
      if (editorCloseRead) {
        await editorCloseRead;
        if (session.editorCloseRead) continue;
      }
      if (this.disposed || this.isPathBlocked(roomId, relativePath) || this.sessions.get(key) !== session || session.boundToEditor) return;
      const base = session.diskText;
      const revisionBeforeRead = session.revision;
      const diskText = await this.deps.readDiskText(roomId, relativePath);
      if (this.disposed || this.isPathBlocked(roomId, relativePath) || this.sessions.get(key) !== session || session.boundToEditor || diskText === null) return;
      if (session.editorCloseRead || session.revision !== revisionBeforeRead || session.diskText !== base) continue;
      const docText = session.ytext.toJSON();
      if (diskText === docText) {
        session.diskText = diskText;
      } else if (docText === base) {
        reconcileYTextWithDiskText(session.ytext, diskText, LOCAL_ORIGIN);
        session.diskText = diskText;
      } else {
        if (diskText !== base) {
          // Without a baseline, a difference is ambiguous. Preserve the disk text before publishing the document.
          if (!this.deps.preserveRecoveredText) return;
          await this.deps.preserveRecoveredText(roomId, relativePath, diskText, null);
          // The room may have blocked the type again, or the file been saved again, while the copy was written.
          if (this.disposed || this.isPathBlocked(roomId, relativePath) || this.sessions.get(key) !== session || session.boundToEditor) return;
          if (await this.deps.readDiskText(roomId, relativePath) !== diskText) continue;
          if (this.disposed || this.isPathBlocked(roomId, relativePath) || this.sessions.get(key) !== session || session.boundToEditor) return;
          if (session.editorCloseRead || session.diskText !== base) continue;
        }
        session.diskText = session.ytext.toJSON();
        await this.deps.writeDiskText(roomId, relativePath, session.diskText);
      }
      return;
    }
  }

  isSessionOpen(roomId: string, relativePath: string): boolean {
    return this.sessions.has(sessionKey(roomId, relativePath));
  }

  getUnblockingSession(roomId: string, relativePath: string): CrdtSession | undefined {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    return session?.unblockReconcile ? session : undefined;
  }

  async preserveUnblockEditorDraft(roomId: string, relativePath: string, text: string): Promise<void> {
    if (!this.deps.preserveRecoveredText) throw new Error("Cannot preserve the editor draft.");
    await this.deps.preserveRecoveredText(roomId, relativePath, text, null);
  }

  /** True when the relay already has a document at this path (an open session, a snapshot or an announce). */
  hasKnownDocument(roomId: string, relativePath: string): boolean {
    const key = sessionKey(roomId, relativePath);
    return this.sessions.has(key) || this.knownEpoch.has(key);
  }

  /** Presence half of main.ts's "Diagnose live editing" command - undefined when no session is open
   *  for this target, so the caller can distinguish "no session" from "session but no cursors". */
  describePresence(roomId: string, relativePath: string): ReturnType<CrdtPresenceSession["describe"]> | undefined {
    return this.sessions.get(sessionKey(roomId, relativePath))?.presence.describe();
  }

  /**
   * Records the epoch of a document this device learned about from the server *without* opening a
   * session for it - specifically a `remote_file_change` carrying `crdtEpoch` (a creation announce or
   * materialized fanout). This is what stops a receive→create feedback loop: applying that broadcast
   * writes the file to disk, which makes this device's own vault watcher fire a local "create", which
   * calls `ensureSession`. With no known epoch, `ensureSession` would `crdt_create` a path the server
   * already has a document at - and once collisions started auto-renaming rather than failing, each
   * such collision produced a new suffixed name that was announced back, escalating without bound
   * between the two devices (`Untitled (a) (b) (a) (b)…`). Knowing the epoch makes that same
   * `ensureSession` adopt the existing document instead. Never downgrades a newer epoch, and never
   * touches an already-open session (that path has its own epoch/handshake handling).
   */
  registerKnownEpoch(roomId: string, relativePath: string, epoch: number): void {
    if (this.isPathBlocked(roomId, relativePath) || !isCrdtEligiblePath(relativePath) || !this.deps.isRoomCrdtEnabled(roomId)) {
      return;
    }
    const key = sessionKey(roomId, relativePath);
    if (this.sessions.has(key)) {
      return;
    }
    const known = this.knownEpoch.get(key);
    if (known !== undefined && known >= epoch) {
      return;
    }
    this.knownEpoch.set(key, epoch);
    this.knownPaths.set(key, relativePath);
  }

  /**
   * Opens a session **only** for a document this device already knows an epoch for (from a room
   * snapshot, an announce, or an earlier open) - returning undefined instead of allocating a new
   * document when it doesn't.
   *
   * This is what the editor-binding pass uses. Binding an editor must never *create* a document,
   * because Obsidian moves the open editor's file as part of a rename and can deliver the resulting
   * workspace event *before* the vault rename event: the bind pass then allocated a fresh document at
   * the rename's destination path, and the rename that arrived milliseconds later collided with it
   * (`crdt_create` at .450, `crdt_rename` at .455, `crdt_rejected FILE_EXISTS` at .469 in a real WS
   * trace). Claiming the destination inside `renameSession` only helps when the rename is seen first,
   * which is why that guard alone did not close this. A document's existence is owned by the vault
   * "create" watcher event (and by the server's own snapshot/announce); the editor only ever attaches
   * to one. A brand-new note therefore binds a beat later - once its create event has established the
   * document - rather than racing it.
   */
  async ensureSessionIfKnown(roomId: string, relativePath: string): Promise<CrdtSession | undefined> {
    if (
      !this.deps.isRoomCrdtEnabled(roomId) ||
      !isCrdtEligiblePath(relativePath) ||
      this.isPathBlocked(roomId, relativePath) ||
      this.deps.isPathProtectedByJournal?.(roomId, relativePath)
    ) {
      return undefined;
    }
    const key = sessionKey(roomId, relativePath);
    if (this.replacedKeys.has(key) || (!this.sessions.has(key) && this.knownEpoch.get(key) === undefined)) {
      return undefined;
    }
    const session = await this.ensureSession(roomId, relativePath);
    await session.initialSync;
    return this.sessions.get(key) === session ? session : undefined;
  }

  /** Marks a session as currently bound to an open CM6 editor - see CrdtSession.boundToEditor. */
  bindToEditor(roomId: string, relativePath: string): void {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    if (!session) return;
    session.boundToEditor = true;
    // Obsidian's save owns the file from now on.
    session.diskText = undefined;
    session.editorCloseRead = undefined;
  }

  unbindFromEditor(roomId: string, relativePath: string): void {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    if (!session) return;
    session.boundToEditor = false;
    // Obsidian's save of the editor text may still be on its way, so read what the file holds. If the save
    // lands later it matches the document, which resumeRoom accepts as is.
    session.diskText = undefined;
    session.closedEditorText = session.ytext.toJSON();
    const key = sessionKey(roomId, relativePath);
    const read = this.deps.readDiskText(roomId, relativePath).then((text) => {
      if (session.editorCloseRead === read && text !== null && this.sessions.get(key) === session &&
          !session.boundToEditor && session.diskText === undefined) session.diskText = text;
    }, () => undefined).finally(() => {
      if (session.editorCloseRead === read) session.editorCloseRead = undefined;
    });
    session.editorCloseRead = read;
  }

  /**
   * Opens (or returns the already-open) CRDT session for (roomId, relativePath): allocates an
   * epoch via `crdt_create` if this device has never seen one for this path, hydrates persisted
   * state if any (contract 1.12), reconciles disk text against it *before* starting the handshake,
   * wires update forwarding, and kicks off the handshake. Safe to call repeatedly - returns the
   * existing live session unless its epoch has been superseded.
   */
  async ensureSession(
    roomId: string,
    relativePath: string,
    options: { brandNewNote?: boolean; operationId?: string } = {}
  ): Promise<CrdtSession> {
    if (!this.deps.isRoomCrdtEnabled(roomId) || !isCrdtEligiblePath(relativePath)) {
      throw new Error(`ensureSession called for a non-CRDT target: ${roomId}/${relativePath}`);
    }
    if (this.isPathBlocked(roomId, relativePath)) throw new CrdtRejectedError("PATH_COLLISION", "This path has a collision and cannot sync yet.");
    const key = sessionKey(roomId, relativePath);
    if (this.replacedKeys.has(key)) throw new CrdtRejectedError("SESSION_INVALIDATED", "Another note took this name and has not been downloaded yet.");
    const generation = this.identityGenerations.get(key) ?? 0;
    this.assertOpenCurrent(roomId, relativePath, key, generation);
    // A rename is already in flight to move an existing document onto this exact path. Creating one
    // here would race it and win, so the rename would then collide with this device's own brand-new
    // document (FILE_EXISTS) - the self-collision confirmed from a real WS trace, where Obsidian's
    // rename moved the open editor's file, the pane bind pass fired ensureSession for the destination,
    // and that allocated a competing document ~5ms before the rename arrived. Wait for the rename
    // instead: once it lands, the epoch for this path is known and the code below adopts it.
    if (this.pendingRenameTargets.has(key)) {
      await (this.renameChains.get(roomId) ?? Promise.resolve()).catch(() => undefined);
      this.assertOpenCurrent(roomId, relativePath, key, generation);
    }
    // Coalesce concurrent callers for the same path (e.g. the vault watcher's "create" event and
    // the editor-open path both firing for a brand-new note at nearly the same time) onto one
    // in-flight open, end to end - not just the crdt_create request. Without this, two callers that
    // both raced past the epoch fetch would each independently build their own Y.Doc/session and
    // stomp on each other in the `sessions` map, silently orphaning whichever one lost the race.
    const inFlight = this.pendingSessionOpen.get(key);
    if (inFlight) {
      return inFlight;
    }
    const opening = this.openSession(roomId, relativePath, key, generation, options.brandNewNote === true, options.operationId).finally(() => {
      if (this.pendingSessionOpen.get(key) === opening) this.pendingSessionOpen.delete(key);
    });
    this.pendingSessionOpen.set(key, opening);
    return opening;
  }

  /** Resolves a durable create receipt without opening or handshaking a live Y.Doc session. */
  async resolveCreateOperation(
    roomId: string,
    relativePath: string,
    operationId: string,
    adoptIfExists = false
  ): Promise<{ relativePath: string }> {
    const resolved = await this.ensureEpoch(roomId, relativePath, !adoptIfExists, operationId);
    return { relativePath: resolved.relativePath };
  }

  /** Resolves a durable rename receipt without rekeying local CRDT state after live editing was disabled. */
  async resolveRenameOperation(
    roomId: string,
    oldRelativePath: string,
    relativePath: string,
    operationId: string
  ): Promise<{ relativePath: string }> {
    const resolved = await this.requestRename(roomId, oldRelativePath, relativePath, operationId);
    return { relativePath: resolved.relativePath };
  }

  /** Renames a local CRDT session without changing its document identity. */
  async renameSession(
    roomId: string,
    oldRelativePath: string,
    newRelativePath: string,
    options: { operationId?: string } = {}
  ): Promise<{ relativePath: string }> {
    // Serialized per room, because Obsidian emits one rename event per *commit* of an inline title
    // edit - retitling a note in several steps ("Untitled" -> "a" -> "ab" -> "abc") fires a chain of
    // renames in quick succession, and the caller (main.ts's watcher) fires each one without
    // awaiting. Run concurrently, request N+1's `oldRelativePath` could reach the server before
    // request N had moved the file there, so it 404'd - and the old code's fallback then created a
    // *new* document at the new path, leaving the original behind as a duplicate. Chaining makes each
    // rename start from the path the previous one actually established. A failed link doesn't break
    // the chain (`.catch`) - the next rename still runs and is judged on its own answer.
    // Claim the destination *synchronously*, before anything is sent or awaited. Obsidian's own rename
    // moves the open editor's file, which fires active-leaf-change and re-runs the pane bind pass - so
    // `ensureSession` gets called for the destination path while this rename is still in flight. With
    // no session or known epoch there yet, that call allocated a brand-new document at the destination,
    // and the rename then collided with the document its own device had just created ~5ms earlier
    // (`FILE_EXISTS`).
    // `ensureSession` consults this set and waits for the rename instead of creating.
    if (this.isPathBlocked(roomId, oldRelativePath) || this.isPathBlocked(roomId, newRelativePath)) throw new CrdtRejectedError("PATH_COLLISION", "This path has a collision and cannot sync yet.");
    assertPortablePath(newRelativePath);
    const sourceKey = sessionKey(roomId, oldRelativePath);
    const destinationKey = sessionKey(roomId, newRelativePath);
    const sourceGeneration = this.identityGenerations.get(sourceKey) ?? 0;
    const destinationGeneration = this.identityGenerations.get(destinationKey) ?? 0;
    const assertCurrent = () => {
      this.assertOpenCurrent(roomId, oldRelativePath, sourceKey, sourceGeneration);
      this.assertOpenCurrent(roomId, newRelativePath, destinationKey, destinationGeneration);
    };
    assertCurrent();
    this.pendingRenameTargets.add(destinationKey);
    const previous = this.renameChains.get(roomId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => {
        assertCurrent();
        return this.performRename(roomId, oldRelativePath, newRelativePath, assertCurrent, options.operationId);
      })
      .finally(() => {
        this.pendingRenameTargets.delete(destinationKey);
      });
    this.renameChains.set(
      roomId,
      run.catch(() => undefined)
    );
    return run;
  }

  private async performRename(
    roomId: string,
    oldRelativePath: string,
    newRelativePath: string,
    assertCurrent: () => void,
    operationId?: string
  ): Promise<{ relativePath: string }> {
    // A brand-new note renamed immediately ("Untitled" created, then retitled a keystroke later) has
    // its `crdt_create` for the OLD path still in flight at this point. Renaming ahead of it made the
    // server 404 the rename (the old path didn't exist server-side *yet*) and then honour the
    // still-queued create afterwards - so the old path was (re)created server-side after the local
    // file had already moved on, surfacing on every other device as a leftover duplicate next to the
    // renamed file. Waiting for that open to settle first means the rename operates on a path the
    // server actually has. Its failure is not ours to handle (the ensureSession caller owns it).
    const opening = this.pendingSessionOpen.get(sessionKey(roomId, oldRelativePath));
    if (opening) {
      await opening.catch(() => undefined);
    }
    assertCurrent();
    const acked = await this.requestRename(roomId, oldRelativePath, newRelativePath, operationId);
    assertCurrent();
    await this.rekeyLocalState(roomId, oldRelativePath, acked.relativePath, acked.epoch, assertCurrent);
    assertCurrent();
    if (acked.relativePath !== newRelativePath) {
      // The requested name was already held by another live document, so the server filed this one
      // under a disambiguated name instead of rejecting (same policy as a colliding create). Move the
      // local file to match and tell the user - otherwise the note the user is looking at and the
      // document being synced would sit at different paths.
      await this.deps.renameDiskFile(roomId, newRelativePath, acked.relativePath);
      assertCurrent();
      this.deps.onPathReassigned?.(roomId, newRelativePath, acked.relativePath);
    }
    return { relativePath: acked.relativePath };
  }

  private requestRename(
    roomId: string,
    oldRelativePath: string,
    relativePath: string,
    operationId?: string
  ): Promise<{ epoch: number; relativePath: string }> {
    const requestId = this.createRequestId();
    return new Promise((resolve, reject) => {
      this.pendingRename.set(requestId, { resolve, reject });
      // A dropped send never produces a reply, so waiting on one would hang this promise - and with it the
      // room's rename chain and every later ensureSession for the destination path.
      if (this.deps.send({ type: "crdt_rename", requestId, operationId, roomId, oldRelativePath, relativePath }) === false) {
        this.pendingRename.delete(requestId);
        reject(new Error("Not connected to the server, so the rename was not sent."));
      }
    });
  }

  /**
   * Applies another device's confirmed rename (`remote_crdt_rename`) to this device's own state:
   * rekeys any locally-open session the same way `renameSession` does for the initiating device
   * (a no-op if this device never had the file open), and always moves the vault file on disk to
   * match - unlike `renameSession`, this device's own file watcher never fired for this rename, so
   * nothing else will move it.
   */
  private async applyRemoteRename(roomId: string, oldRelativePath: string, newRelativePath: string, epoch: number): Promise<void> {
    // An open that has not produced a session yet would finish under the old name and create that note again.
    // One for a local note at the new name would join this note with that note's text.
    for (const key of new Set([sessionKey(roomId, oldRelativePath), sessionKey(roomId, newRelativePath)])) {
      if (this.pendingSessionOpen.has(key) && !this.sessions.has(key)) this.invalidateOpen(key);
    }
    await this.rekeyLocalState(roomId, oldRelativePath, newRelativePath, epoch);
    await this.deps.renameDiskFile(roomId, oldRelativePath, newRelativePath);
  }

  /**
   * Moves every piece of in-memory/persisted bookkeeping keyed by (roomId, relativePath) from the
   * old path to the new one, for both `renameSession` and `applyRemoteRename`. Deliberately does
   * NOT try to move a pending persist/materialize timer's *entry* directly - each timer's own fired
   * callback closure captured its scheduling-time key, so relocating just the map entry would leave
   * the callback checking `this.sessions.get(oldKey)` (now empty) and silently bailing out when it
   * eventually fires. Cancelling and re-scheduling fresh (schedulePersist/scheduleMaterialize
   * recompute the key from the session's now-updated fields) sidesteps that - the cost is only a
   * restarted debounce window, never a lost write (the live Y.Doc still has everything either way).
   */
  private async rekeyLocalState(roomId: string, oldRelativePath: string, newRelativePath: string, epoch: number, assertCurrent?: () => void): Promise<void> {
    const oldKey = sessionKey(roomId, oldRelativePath);
    const newKey = sessionKey(roomId, newRelativePath);

    const session = this.sessions.get(oldKey);
    if (session) {
      this.sessions.delete(oldKey);
      const unsent = session.unsent === true;
      this.setUnsent(session, false);
      session.relativePath = newRelativePath;
      this.setUnsent(session, unsent);
      this.sessions.set(newKey, session);
      // Follows the document onto its new path without touching the Y.Doc (a rename deliberately
      // keeps doc, listener, and epoch). The relay clears the old path's entry as part of the rename,
      // so this side just stops advertising until the re-offered handshake below completes.
      session.presence.rekey(newRelativePath, epoch);

      const persistTimer = this.persistTimers.get(oldKey);
      if (persistTimer !== undefined) {
        this.cancel(persistTimer);
        this.persistTimers.delete(oldKey);
        this.schedulePersist(session);
      }
      const materializeTimer = this.materializeTimers.get(oldKey);
      if (materializeTimer !== undefined) {
        this.cancel(materializeTimer);
        this.materializeTimers.delete(oldKey);
        this.scheduleMaterialize(session);
      }
      // The relay may answer a handshake sent under the old name with the note that has taken that name
      // since. The one started below asks again under the new name.
      for (const [requestId, pendingKey] of this.pendingHandshake.entries()) {
        if (pendingKey === oldKey) this.pendingHandshake.delete(requestId);
      }
    }

    this.knownEpoch.delete(oldKey);
    this.knownPaths.delete(oldKey);
    this.knownEpoch.set(newKey, epoch);
    this.knownPaths.set(newKey, newRelativePath);
    await this.withCacheAccess(roomId, () => {
      assertCurrent?.();
      return this.deps.docStore.rename(roomId, oldRelativePath, newRelativePath, epoch);
    });
    assertCurrent?.();

    // Re-offer whatever the document holds now, under the path it actually lives at. An edit typed while
    // the rename was awaiting its ack was forwarded under the *old* path and rejected by the server
    // (NOT_FOUND, since the rename had already committed there). The edit survives in the Y.Doc, but
    // without this it would sit unsent until some later reconnect happened to run a handshake. The
    // handshake is a state-vector exchange, so it costs nothing when there is nothing outstanding.
    // Re-read from the map rather than trusting the pre-await reference: the room can be unmounted during the
    // docStore write above, in which case teardownSession has already destroyed this doc and swept its pending
    // handshakes - starting another would leak an entry and emit traffic for a room this device no longer has.
    if (session && this.sessions.get(newKey) === session) {
      this.startHandshake(session);
    }
  }

  private async openSession(
    roomId: string,
    requestedPath: string,
    requestedKey: string,
    requestedGeneration: number,
    brandNewNote: boolean,
    operationId?: string
  ): Promise<CrdtSession> {
    const created = await this.ensureEpoch(roomId, requestedPath, brandNewNote, operationId);
    this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
    const epoch = created.epoch;
    const relativePath = created.relativePath;
    const key = sessionKey(roomId, relativePath);
    const assignedGeneration = this.identityGenerations.get(key) ?? 0;
    this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
    // Case/normalization aliases still name this document. The vault rename journal owns any
    // pending spelling change; an editor opening the alias must not move the file back.
    if (key !== requestedKey) {
      // Name collision: someone else already owns this path, so the server gave *this* note its own
      // disambiguated one. Move the local vault file to match before opening the session, so the
      // file the user is looking at and the document being synced are the same thing. Everything
      // below then proceeds entirely under the assigned path.
      await this.deps.renameDiskFile(roomId, requestedPath, relativePath);
      this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
      this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
      this.deps.onPathReassigned?.(roomId, requestedPath, relativePath);
    }
    const existing = this.sessions.get(key);
    if (existing && existing.epoch === epoch) {
      if (!existing.boundToEditor) {
        // An already-open session that isn't bound to a live editor got here via a repeat
        // create/modify watcher event - the only way that happens is something wrote to disk
        // outside this Y.Doc (an external tool, a conflict-copy resolution, etc.). Without
        // reconciling here, that edit is silently dropped: it's applied to neither the doc nor
        // forwarded to the server, and a later remote update's materialize write-back would
        // overwrite disk with the doc's (stale) text, clobbering the external edit for good.
        // The snapshot can open a pending note while the unblock still owns its disk reconciliation.
        await (existing.unblockReconcile ?? this.reconcileAgainstDisk(existing, roomId, relativePath, LOCAL_ORIGIN));
        this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
        this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
        if (this.sessions.get(key) !== existing) throw new CrdtRejectedError("SESSION_INVALIDATED", "The CRDT document identity changed while opening it.");
      }
      return existing;
    }
    if (existing) {
      this.teardownSession(existing);
      this.sessions.delete(key);
    }

    const persisted = await this.withCacheAccess(roomId, () => this.deps.docStore.load(roomId, relativePath, epoch));
    this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
    this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
    const diskText = await this.deps.readDiskText(roomId, relativePath);
    if (!persisted && !created.documentCreatedNow && diskText !== null) {
      // Step 2 can materialize the server document before reconciliation reads disk again.
      await this.deps.preserveUncachedDiskText?.(roomId, relativePath, diskText);
    }
    this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
    this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
    // The file may be newer or older than the saved document while holding no edit of its own.
    const diskBaselineHash = this.deps.diskBaselineHash?.(roomId, relativePath);
    const documentIsBase = this.deps.documentFollowsFile?.(roomId, relativePath) ?? false;
    const settled = persisted !== null && diskText !== null && !documentIsBase && diskBaselineHash !== undefined && await textSha256(diskText) === diskBaselineHash;
    this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
    this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
    const doc = new Y.Doc();
    const ytext = doc.getText(CRDT_TEXT_KEY);
    let settledDiskText: string | undefined;
    let deferredDiskHash: string | undefined;
    // Text that enters the document before its update listener exists reaches the relay only by the handshake.
    let seeded = false;
    if (persisted) {
      Y.applyUpdate(doc, persisted, HYDRATE_ORIGIN);
      // Contract 1.12: reconcile local disk text against the persisted doc's identity *before* the
      // handshake - any divergence becomes a local-origin op now, so it rides the outbound step2
      // the handshake below will trigger once the server answers with its own step1.
      if (settled && ytext.toJSON() !== diskText) {
        settledDiskText = diskText;
      } else if (diskText !== null) {
        const cachedText = ytext.toJSON();
        if (cachedText !== diskText && diskBaselineHash && diskBaselineHash !== EMPTY_TEXT_SHA256 && !documentIsBase) {
          if (await textSha256(cachedText) !== diskBaselineHash) deferredDiskHash = diskBaselineHash;
          try {
            this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
            this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
          } catch (error) {
            doc.destroy();
            throw error;
          }
        }
        if (!deferredDiskHash) seeded = reconcileYTextWithDiskText(ytext, diskText, LOCAL_ORIGIN);
      }
    } else if (diskText && created.documentCreatedNow) {
      // Seed from disk ONLY when the server confirmed this request actually *created* the document, so
      // the local copy is its only content. Note the signal is the server's `adopted: false`, not the
      // caller's "is this a brand-new note" hint: recovery after a NOT_FOUND, for instance, is not a new
      // note but does genuinely (re)create the document, and its disk text must still be seeded.
      //
      // Seeding an adopted document duplicates content after unmount/remount.
      //
      // For every other case the server's document is authoritative, and local divergence is not lost:
      // the post-handshake reconcile (in the `crdt_sync_step2` handler) diffs the disk text against the
      // merged result and emits the difference as local ops - which is the mechanism contract 1.12
      // relies on for offline edits anyway.
      doc.transact(() => {
        ytext.insert(0, diskText);
      }, LOCAL_ORIGIN);
      seeded = true;
    }

    let resolveInitialSync!: (synced: boolean) => void;
    const initialSync = new Promise<boolean>((resolve) => {
      resolveInitialSync = resolve;
    });
    const session: CrdtSession = {
      roomId,
      relativePath,
      epoch,
      doc,
      ytext,
      boundToEditor: existing?.boundToEditor ?? false,
      revision: 0,
      // After hydrating or seeding, the document holds exactly the file's text.
      ...(diskText !== null && (persisted || created.documentCreatedNow) && !existing?.boundToEditor ? { diskText } : {}),
      ...(settledDiskText !== undefined ? { settledDiskText } : {}),
      ...(deferredDiskHash && { deferredDiskHash }),
      ...(persisted && this.deps.unidentifiedNote?.(roomId, relativePath) ? { unproven: true } : {}),
      updateHandler: () => undefined,
      initialSync,
      resolveInitialSync,
      presence: new CrdtPresenceSession({
        doc,
        roomId,
        relativePath,
        epoch,
        send: this.deps.send,
        schedule: (callback, delayMs) => this.schedule(callback, delayMs),
        cancel: (handle) => this.cancel(handle)
      })
    };
    this.sessions.set(key, session);
    if (seeded) this.setUnsent(session, true);
    if (created.documentCreatedNow && created.baseline) {
      this.deps.onDocumentCreated?.(roomId, relativePath, { ...created.baseline, epoch });
    }

    session.updateHandler = (update: Uint8Array, origin: unknown) => {
      // Bumped first, unconditionally, for every applied update regardless of origin - this is the
      // signal reconcileAgainstDisk uses to detect "something changed the doc while I was awaiting a
      // disk read" and must run before anything else in this handler could itself await.
      session.revision++;
      this.schedulePersist(session);
      // Reads roomId/relativePath off `session` rather than the outer closure params: a rename
      // (renameSession/applyRemoteRename) mutates `session.relativePath` in place, keeping the same
      // session/doc/listener alive rather than tearing down and recreating them - if this closure
      // kept referencing its original captured `relativePath`, every crdt_update sent after a
      // rename would still target the old (now-renamed-away) path forever, silently rejected
      // server-side. `epoch` is intentionally still captured directly - a rename never changes it
      // (only a genuinely new session/epoch would, which always goes through a fresh openSession
      // call with its own new closure).
      this.deps.onSessionChanged?.(session.roomId, session.relativePath);
      if (origin === REMOTE_ORIGIN || origin === HYDRATE_ORIGIN) {
        if (!session.boundToEditor) {
          this.scheduleMaterialize(session);
        }
        return;
      }
      if (this.disposed || this.roomDisposals.has(session.roomId)) return;
      if (this.isPathBlocked(session.roomId, session.relativePath) || this.isAwaitingVerification(session.roomId, session.relativePath)) {
        return this.setUnsent(session, true);
      }
      const sent = this.deps.send({
        type: "crdt_update",
        requestId: this.createRequestId(),
        roomId: session.roomId,
        relativePath: session.relativePath,
        epoch,
        update: toBase64(update)
      });
      if (sent === false) this.setUnsent(session, true);
      else session.sentSinceConnect = true;
    };
    doc.on("update", session.updateHandler);

    this.startHandshake(session);
    this.deps.onSessionOpened?.(session.roomId, session.relativePath);
    return session;
  }

  /**
   * Reconciles `session`'s on-disk text against its live `ytext`, guarding against a race that lost
   * a peer's concurrent edit on real hardware (2026-07-23): `readDiskText` is async, so a
   * `remote_crdt_update`/handshake merge can land in `session.doc` while this call is awaiting the
   * read. `reconcileYTextWithDiskText` diffs a *fresh* `ytext.toJSON()` against that now-stale
   * `diskText` snapshot - it has no way to tell "genuinely deleted on disk" apart from "arrived in
   * the doc after I started reading disk", so it emits a real `LOCAL_ORIGIN` delete for the just-
   * merged remote text, which then propagates back out over `doc.on("update")` as an actual
   * outbound edit - silently erasing the other peer's insert for everyone, not just locally.
   *
   * `session.revision` (bumped unconditionally, first thing, inside the `doc.on("update", ...)`
   * listener - see openSession) detects this: if it changed between starting and finishing the
   * disk read, something touched the doc mid-await, so the just-read `diskText` cannot be trusted
   * to diff against the doc's current state - retry with a fresh read instead of applying it.
   * Bounded by MAX_RECONCILE_ATTEMPTS purely as a belt-and-suspenders guard against pathological
   * back-to-back interleaving; falls through to one final unconditional attempt rather than silently
   * never reconciling at all.
   *
   * Also flushes any pending materialize write, on every attempt (not just the first) - before
   * that, disk can be legitimately, non-racily behind the doc (an already-settled remote merge
   * whose materialize just hasn't fired yet), which the revision check alone does not catch since
   * nothing changes *during* the read in that case - the doc was already ahead before this method
   * was even called. Re-flushing per attempt matters because a retry (triggered by the revision
   * check below) is itself proof a fresh update just landed and scheduled its own new materialize -
   * that one needs flushing too before the next read, not just whatever was pending at the very
   * start.
   */
  private async reconcileAgainstDisk(session: CrdtSession, roomId: string, relativePath: string, origin: unknown): Promise<void> {
    // The first handshake settles this file; until then its document cannot be compared with it.
    if (session.settledDiskText !== undefined || session.deferredDiskHash !== undefined || session.unproven) return;
    for (let attempt = 0; attempt < MAX_RECONCILE_ATTEMPTS; attempt++) {
      await this.flushMaterialize(session);
      const revisionBeforeRead = session.revision;
      const diskText = await this.deps.readDiskText(roomId, relativePath);
      if (this.disposed || session.unblockReconcile || this.isPathBlocked(roomId, relativePath) || this.sessions.get(sessionKey(roomId, relativePath)) !== session) return;
      if (diskText === null) return;
      if (session.revision !== revisionBeforeRead) {
        continue;
      }
      reconcileYTextWithDiskText(session.ytext, diskText, origin);
      session.diskText = diskText;
      return;
    }
    await this.flushMaterialize(session);
    const diskText = await this.deps.readDiskText(roomId, relativePath);
    if (this.disposed || session.unblockReconcile || this.isPathBlocked(roomId, relativePath) || this.sessions.get(sessionKey(roomId, relativePath)) !== session) return;
    if (diskText !== null) {
      reconcileYTextWithDiskText(session.ytext, diskText, origin);
      session.diskText = diskText;
    }
  }

  /** After the first handshake the document holds everything a settled file had, so it replaces the file. An
   *  edit saved while the handshake was under way is kept as a copy: there is no common text to merge it on. */
  private async adoptSettledDisk(session: CrdtSession): Promise<void> {
    const { roomId, relativePath } = session;
    const isCurrent = () => !this.disposed && !this.isPathBlocked(roomId, relativePath) && this.sessions.get(sessionKey(roomId, relativePath)) === session;
    while (session.settledDiskText !== undefined) {
      const diskText = await this.deps.readDiskText(roomId, relativePath);
      if (!isCurrent()) return;
      if (diskText !== null && diskText !== session.settledDiskText && diskText !== session.ytext.toJSON()) {
        if (!this.deps.preserveRecoveredText) return;
        await this.deps.preserveRecoveredText(roomId, relativePath, diskText, null);
        if (!isCurrent()) return;
        session.settledDiskText = diskText;
      }
      const text = session.ytext.toJSON();
      if (diskText !== null && diskText !== text && !session.boundToEditor && this.deps.writeDiskTextIfUnchanged) {
        const written = await this.deps.writeDiskTextIfUnchanged(roomId, relativePath, diskText, text);
        // A save landed after the read; keep it as a copy on the next pass. A write refused for another reason
        // is left to the ordinary one below.
        const saved = !written && await this.deps.readDiskText(roomId, relativePath) !== diskText;
        if (!isCurrent()) return;
        if (saved) continue;
        if (written) session.diskText = text;
      }
      session.settledDiskText = undefined;
      if (session.diskText !== session.ytext.toJSON()) this.scheduleMaterialize(session);
    }
  }

  /** Finds the text a disk edit started from before turning it into operations. The file may hold text the relay
   *  has and the saved document lacks; a comparison with the wrong base would send that text again. */
  private async mergeDeferredDiskEdit(session: CrdtSession, relayUpdate: Uint8Array): Promise<boolean> {
    const { roomId, relativePath } = session;
    const relay = new Y.Doc();
    try {
      Y.applyUpdate(relay, relayUpdate, REMOTE_ORIGIN);
      const relayText = relay.getText(CRDT_TEXT_KEY).toJSON();
      const relayIsDiskBaseline = await textSha256(relayText) === session.deferredDiskHash;
      const diskText = await this.deps.readDiskText(roomId, relativePath);
      const isCurrent = () => !this.disposed && this.sessions.get(sessionKey(session.roomId, session.relativePath)) === session &&
        !this.isPathBlocked(session.roomId, session.relativePath);
      if (!isCurrent()) return false;
      if (diskText === null) {
        // The file has moved and its rename is not confirmed yet. The handshake under the new name merges the
        // edit; without its base, the edit would later undo the relay's newer text. Other notes need not wait.
        session.resolveInitialSync(false);
        return false;
      }

      const relayClocks = Y.decodeStateVector(Y.encodeStateVector(relay));
      const cachedClocks = Y.decodeStateVector(Y.encodeStateVector(session.doc));
      const includes = (all: Map<number, number>, some: Map<number, number>) =>
        [...some].every(([client, clock]) => (all.get(client) ?? 0) >= clock);
      let editBase: "document" | "relay" | undefined;
      if (!session.boundToEditor) {
        if (includes(cachedClocks, relayClocks) && !deletesUnsentText(session.doc, diskText, relayClocks)) {
          // The relay has no text that is new to the document, so the file cannot hold any either.
          editBase = "document";
        } else if (relayIsDiskBaseline && includes(relayClocks, cachedClocks)) {
          editBase = "relay";
        } else if (diskText !== relayText) {
          if (!this.deps.preserveRecoveredText) return false;
          await this.deps.preserveRecoveredText(roomId, relativePath, diskText, null);
          if (!isCurrent()) return false;
        }
      }
      if (editBase === "document") reconcileYTextWithDiskText(session.ytext, diskText, LOCAL_ORIGIN);
      Y.applyUpdate(session.doc, relayUpdate, REMOTE_ORIGIN);
      // The joined document holds the relay's text under its original ids, less what was deleted only here. The
      // file never saw those deletes, so its text decides.
      if (editBase === "relay") reconcileYTextWithDiskText(session.ytext, diskText, LOCAL_ORIGIN);
      // The document replaces the file now. Compared with it instead, the file would delete the relay's newer text.
      if (!session.boundToEditor) session.settledDiskText = diskText;
      session.deferredDiskHash = undefined;
      return true;
    } finally {
      relay.destroy();
    }
  }

  /**
   * Recovers from "the server has no document at this path" (a `crdt_rejected` NOT_FOUND/FILE_DELETED
   * carrying no `currentEpoch`). Drops the stale session/known-epoch/persisted state for the path and
   * re-opens it, which re-establishes the document (adopting an existing one or creating it) and
   * re-seeds it from the on-disk text through the normal handshake - so the user's local content is
   * offered to the server instead of being stranded behind an endless rejection loop. Guarded by
   * `recoveringPaths` so a recovery that itself fails can't spin: the next rejection for that path is
   * ignored until this attempt settles.
   */
  private async recoverMissingDocument(roomId: string, relativePath: string): Promise<void> {
    if (this.isPathBlocked(roomId, relativePath) || !isCrdtEligiblePath(relativePath) || !this.deps.isRoomCrdtEnabled(roomId)) {
      return;
    }
    const key = sessionKey(roomId, relativePath);
    // Only re-establish a path this device still holds a session for. A rejection can also arrive for a path
    // we have already *moved away from*: an edit typed in the rename-ack window is forwarded under the old
    // path and the server answers NOT_FOUND once the rename has committed there. Recovering that would
    // `crdt_create` the old path again and recreate the very duplicate the rename protocol exists to avoid.
    // Nothing is lost by skipping it - the document itself lives on under the new key, and `rekeyLocalState`
    // starts a handshake there that re-offers whatever that edit added.
    if (!this.sessions.has(key)) {
      return;
    }
    if (this.recoveringPaths.has(key)) {
      return;
    }
    this.recoveringPaths.add(key);
    try {
      await this.forgetLocalDelete(roomId, relativePath);
      await this.ensureSession(roomId, relativePath);
    } catch (error) {
      console.warn(`Vault Rooms: could not re-establish the CRDT document for "${relativePath}"`, error);
    } finally {
      this.recoveringPaths.delete(key);
    }
  }

  /** Ordinary rooms follow contract 1.12 cleanup. Paused rooms retain their caches until owner
   * recovery can preserve them; a blocked session must be durable before destroying its doc. So must the
   * documents of `keepPaths`, which hold text the relay has not received. */
  async disposeRoom(roomId: string, previousCollisionPaths: string[] = [], keepPaths: string[] = []): Promise<void> {
    for (const path of previousCollisionPaths) {
      this.quarantinePath(roomId, path);
    }
    const inFlight = this.roomDisposals.get(roomId);
    if (inFlight) return inFlight;
    this.invalidateRoomOpens(roomId);
    this.unverifiedRooms.delete(roomId);
    for (const key of [...this.replacedKeys]) if (key.startsWith(`${roomId}\0`)) this.replacedKeys.delete(key);
    const kept = new Set(keepPaths.map((path) => sessionKey(roomId, path)));
    const materializing: Array<Promise<void> | undefined> = [];
    for (const session of this.sessions.values()) {
      if (session.roomId === roomId) {
        if (kept.has(sessionKey(roomId, session.relativePath))) materializing.push(this.materializeBeforeRetiring(session));
        this.deps.onSessionRetiring?.(roomId, session.relativePath);
        this.cancelSessionTimers(session);
      }
    }
    const retiring = this.withCacheAccess(roomId, async () => {
      const sessions = [...this.sessions.values()].filter((session) => session.roomId === roomId);
      const blocked = sessions.filter((session) => this.isPathBlocked(roomId, session.relativePath));
      const paused = blocked.length > 0 || [...this.collisionKeys].some((key) => key.startsWith(`${roomId}\0`));
      await Promise.all(materializing);
      for (const session of sessions) {
        if (!blocked.includes(session) && !kept.has(sessionKey(roomId, session.relativePath))) continue;
        let revision: number;
        do {
          revision = session.revision;
          await this.deps.docStore.save(roomId, session.relativePath, session.epoch, Y.encodeStateAsUpdate(session.doc), true);
        } while (session.revision !== revision);
      }
      for (const session of sessions) {
        this.teardownSession(session);
        this.sessions.delete(sessionKey(roomId, session.relativePath));
      }
      for (const key of [...this.knownEpoch.keys()]) {
        if (key.startsWith(`${roomId}\0`)) {
          this.knownEpoch.delete(key);
          this.knownPaths.delete(key);
        }
      }
      if (!paused) await this.deps.docStore.deleteRoom(roomId, keepPaths);
    }).finally(() => { this.roomDisposals.delete(roomId); });
    this.roomDisposals.set(roomId, retiring);
    return retiring;
  }

  /** Starts retirement synchronously, then persists captured edits before destroying documents.
   * Await during server switches. Obsidian unload cannot await: its caller must report rejection;
   * asynchronous adapter writes cannot make arbitrary process termination durable. */
  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    const rooms = new Set([...this.cacheOperations.keys(), ...[...this.sessions.values()].map((session) => session.roomId)]);
    for (const roomId of rooms) this.invalidateRoomOpens(roomId);
    for (const key of [...this.pendingSessionOpen.keys()]) this.invalidateOpen(key);
    for (const roomId of rooms) this.markUnconfirmed(roomId);
    const materializing: Array<Promise<void> | undefined> = [];
    const snapshots = [...this.sessions.values()].map((session) => {
      materializing.push(this.materializeBeforeRetiring(session));
      this.deps.onSessionRetiring?.(session.roomId, session.relativePath);
      this.cancelSessionTimers(session);
      return { session, revision: session.revision, state: Y.encodeStateAsUpdate(session.doc), retainPriorEpochs: this.isPathBlocked(session.roomId, session.relativePath) };
    });
    const writing = Promise.all([...rooms].map((roomId) => this.withCacheAccess(roomId, async () => {
      for (const snapshot of snapshots.filter(({ session }) => session.roomId === roomId)) {
        const { session } = snapshot;
        if (this.sessions.get(sessionKey(roomId, session.relativePath)) !== session) continue;
        let savedLatestRevision: boolean;
        do {
          await this.deps.docStore.save(roomId, session.relativePath, session.epoch, snapshot.state, snapshot.retainPriorEpochs);
          savedLatestRevision = session.revision === snapshot.revision;
          if (!savedLatestRevision) {
            snapshot.revision = session.revision;
            snapshot.state = Y.encodeStateAsUpdate(session.doc);
          }
        } while (!savedLatestRevision);
        this.reportDocumentSaved(session);
      }
      // A later plugin instance may execute this retained save after the original caller failed.
      // Retire its successfully persisted documents here so that handoff also stops presence.
      for (const { session } of snapshots.filter(({ session }) => session.roomId === roomId)) {
        const key = sessionKey(roomId, session.relativePath);
        if (this.sessions.get(key) !== session) continue;
        this.teardownSession(session);
        this.sessions.delete(key);
      }
    }, { retainFailure: true }))).then(async () => {
      await Promise.all(materializing);
      for (const session of this.sessions.values()) this.teardownSession(session);
      this.sessions.clear();
    });
    this.disposePromise = writing.catch((error: unknown) => {
      this.disposePromise = undefined;
      throw error;
    });
    return this.disposePromise;
  }

  async handleServerMessage(message: SyncServerMessage): Promise<void> {
    if (this.disposed) return;
    if ("roomId" in message && "relativePath" in message && message.type !== "crdt_created" && message.type !== "crdt_renamed" && message.type !== "crdt_rejected" &&
      (this.isPathBlocked(message.roomId, message.relativePath) || ("oldRelativePath" in message && this.isPathBlocked(message.roomId, message.oldRelativePath)))) return;
    switch (message.type) {
      case "crdt_created": {
        const pending = this.pendingCreate.get(message.requestId);
        if (!pending) return; // A retired open cannot restore known identity via its late reply.
        if (this.isPathBlocked(message.roomId, message.relativePath)) {
          this.pendingCreate.delete(message.requestId);
          pending.reject(new CrdtRejectedError("PATH_COLLISION", "This path has a collision and cannot sync yet."));
          return;
        }
        // Keyed by the path the server actually assigned, which may differ from the requested one on a
        // name collision (see ensureEpoch) - keying by the request's original path would leave
        // knownEpoch pointing at a path no document lives at.
        const key = sessionKey(message.roomId, message.relativePath);
        this.knownEpoch.set(key, message.epoch);
        this.knownPaths.set(key, message.relativePath);
        this.pendingCreate.delete(message.requestId);
        // `adopted` decides whether the local disk copy is this document's only content (created now)
        // or a duplicate of what the server already holds - see openSession's seeding branch.
        pending.resolve({
          epoch: message.epoch, relativePath: message.relativePath, documentCreatedNow: message.adopted !== true,
          ...(message.baseline && { baseline: { ...message.baseline, fileId: message.documentId } })
        });
        return;
      }
      case "crdt_rejected": {
        const pendingCreateEntry = message.requestId ? this.pendingCreate.get(message.requestId) : undefined;
        if (pendingCreateEntry && message.requestId) {
          this.pendingCreate.delete(message.requestId);
          pendingCreateEntry.reject(new CrdtRejectedError(message.code, message.message));
        }
        // A crdt_rename can be rejected too (FILE_EXISTS at the new path, NOT_FOUND at the old one,
        // PERMISSION_DENIED) - renameSession's caller (main.ts) is expected to fall back to the old
        // forgetLocalDelete+ensureSession behavior when this rejects, same as before this feature.
        const pendingRenameEntry = message.requestId ? this.pendingRename.get(message.requestId) : undefined;
        if (pendingRenameEntry && message.requestId) {
          this.pendingRename.delete(message.requestId);
          // Carries the server's code (not just its text) so main.ts's fallback can tell a genuinely
          // absent old path apart from an already-taken new path - see CrdtRejectedError.
          pendingRenameEntry.reject(new CrdtRejectedError(message.code, message.message));
        }
        if (message.currentEpoch !== undefined) {
          await this.resyncAtEpoch(message.roomId, message.relativePath, message.currentEpoch);
          return;
        }
        // No `currentEpoch` means the server isn't telling us to move to a newer epoch - for
        // NOT_FOUND/FILE_DELETED it's saying "there is no document at this path at all". Until now
        // that had *no recovery*: the session stayed alive pointing at a document the server doesn't
        // have, so every subsequent `crdt_update` was rejected the same way and the user's edits were
        // silently stranded forever. Re-establish the document instead: the local
        // text is safe on disk, so dropping the stale session/epoch and re-opening adopts (or creates)
        // the right document and re-seeds it from that disk text via the normal handshake.
        if (!pendingCreateEntry && !pendingRenameEntry && (message.code === "NOT_FOUND" || message.code === "FILE_DELETED")) {
          // Deliberately not awaited: recovery re-opens the session, which waits for a `crdt_created`
          // ack that can only arrive on a *later* message - awaiting it here would deadlock the socket's
          // message processing against its own reply. `recoveringPaths` provides the re-entrancy guard.
          void this.recoverMissingDocument(message.roomId, message.relativePath);
        }
        return;
      }
      case "crdt_renamed": {
        const pending = this.pendingRename.get(message.requestId);
        if (pending) {
          this.pendingRename.delete(message.requestId);
          // `message.relativePath` is the path the rename actually landed on, which differs from the
          // requested one when that name was already held by another live document.
          pending.resolve({ epoch: message.epoch, relativePath: message.relativePath });
        }
        return;
      }
      case "remote_crdt_rename": {
        await this.applyRemoteRename(message.roomId, message.oldRelativePath, message.relativePath, message.epoch);
        return;
      }
      // Presence routes only to an *already open* session for the exact room/path - never through
      // ensureSession, so a cursor message can never create a document or resurrect a retired one.
      case "presence_snapshot": {
        this.sessions.get(sessionKey(message.roomId, message.relativePath))?.presence.applySnapshot(message);
        return;
      }
      case "remote_presence": {
        this.sessions.get(sessionKey(message.roomId, message.relativePath))?.presence.applyRemote(message);
        return;
      }
      case "presence_rejected": {
        this.sessions.get(sessionKey(message.roomId, message.relativePath))?.presence.reject(message);
        return;
      }
      case "crdt_sync_step2": {
        const key = this.pendingHandshake.get(message.requestId);
        if (!key) return; // Not an answer to a request we're tracking (late/duplicate) - ignore.
        this.pendingHandshake.delete(message.requestId);
        const session = this.sessions.get(key);
        if (!session || session.unblockReconcile || session.epoch !== message.epoch) return;
        const relayUpdate = fromBase64(message.update);
        if (session.unproven) {
          if (!sharesHistory(session.doc, relayUpdate)) {
            await this.leaveForeignNote(session, relayUpdate);
            return;
          }
          session.unproven = false;
        }
        if (session.deferredDiskHash) {
          if (!await this.mergeDeferredDiskEdit(session, relayUpdate)) return;
        } else {
          Y.applyUpdate(session.doc, relayUpdate, REMOTE_ORIGIN);
        }
        // Post-handshake reconcile: catches "existing doc, no persisted local state" divergence -
        // any local disk content not already captured by the pre-handshake reconcile above is
        // diffed against the now-merged doc. A bound editor is the live source of truth, however:
        // Obsidian's autosave is allowed to lag behind its CM6/Y.Doc content, so reconciling that
        // stale disk snapshot here would emit a real local delete and clear the editor/server.
        if (!session.boundToEditor) {
          await this.adoptSettledDisk(session);
          await this.reconcileAgainstDisk(session, session.roomId, session.relativePath, LOCAL_ORIGIN);
        }
        session.synced = true;
        session.resolveInitialSync(true);
        // Only now is it safe to advertise a caret: gating on hello_ok alone would announce against a
        // document the server may be about to replace at a new epoch, and the relay would reject it.
        session.presence.setTransportReady(true);
        return;
      }
      case "crdt_sync_step1": {
        // Server-initiated (no requestId) - contract 1.3's other half of the handshake. Answer with
        // whatever the server's reported state vector shows it's missing, recovering any local edit
        // made while this connection was offline.
        const key = sessionKey(message.roomId, message.relativePath);
        const session = this.sessions.get(key);
        if (!session || session.unproven || session.deferredDiskHash || session.epoch !== message.epoch) return;
        const remoteSv = fromBase64(message.stateVector);
        const diff = Y.encodeStateAsUpdate(session.doc, remoteSv);
        const sent = this.deps.send({
          type: "crdt_sync_step2",
          requestId: this.createRequestId(),
          roomId: session.roomId,
          relativePath: session.relativePath,
          epoch: session.epoch,
          update: toBase64(diff)
        });
        if (sent !== false && session.unsent) {
          this.setUnsent(session, false);
          session.sentSinceConnect = true;
        }
        return;
      }
      case "remote_crdt_update": {
        const key = sessionKey(message.roomId, message.relativePath);
        const session = this.sessions.get(key);
        // Either way the handshake that follows brings this update.
        if (session && (session.unblockReconcile || this.isAwaitingVerification(message.roomId, message.relativePath))) return;
        if (!session) {
          if (this.deps.isLocalDeletePending?.(message.roomId, message.relativePath)) return;
          // No session yet, so this live update would be dropped and this device would not see the
          // change until the server's debounced materialization. Live receipt must not depend on the
          // editor-binding pass having run: open the session now, then apply this exact update.
          // The handshake remains the catch-up mechanism for anything else missed, but cannot be the
          // only carrier for this update: another socket's update and this device's step1 can cross
          // so the server answers the step1 from its pre-update state even though this fanout is
          // already queued locally. Applying the same Yjs update again if the handshake also carried
          // it is idempotent. Not awaited - the open may itself wait on later socket replies.
          const update = fromBase64(message.update);
          void this.ensureSession(message.roomId, message.relativePath)
            .then(async (opened) => {
              // An update of another note must not enter the document before the two were compared.
              if (this.isAwaitingVerification(message.roomId, message.relativePath)) await opened.initialSync;
              if (
                !this.disposed &&
                this.deps.isRoomCrdtEnabled(message.roomId) &&
                this.sessions.get(key) === opened &&
                opened.epoch === message.epoch
              ) {
                Y.applyUpdate(opened.doc, update, REMOTE_ORIGIN);
              }
            })
            .catch(() => undefined);
          return;
        }
        if (session.epoch !== message.epoch) return;
        Y.applyUpdate(session.doc, fromBase64(message.update), REMOTE_ORIGIN);
        return;
      }
      default:
        return;
    }
  }

  private async ensureEpoch(
    roomId: string,
    relativePath: string,
    brandNewNote: boolean,
    operationId?: string
  ): Promise<ResolvedCrdtCreate> {
    const key = sessionKey(roomId, relativePath);
    const known = this.knownEpoch.get(key);
    if (known !== undefined && !operationId) {
      // An epoch we already knew (room snapshot, announce, earlier open) always describes a document
      // that exists server-side, so its content comes from the handshake - never from seeding.
      return { epoch: known, relativePath: this.knownPaths.get(key) ?? relativePath, documentCreatedNow: false };
    }
    // Only ever called from openSession, which ensureSession's pendingSessionOpen already
    // serializes per key - so there is no concurrent-caller case to coalesce here.
    // The server may answer with a *different* relativePath than the one requested: the first creator
    // of a path keeps it, and a second device creating its own new note at the same path (every new
    // Obsidian note starts with the same default name) is assigned a disambiguated one instead. The
    // `crdt_created` handler resolves this promise with whatever path was actually assigned.
    assertPortablePath(relativePath);
    const requestId = this.createRequestId();
    return new Promise<ResolvedCrdtCreate>((resolve, reject) => {
      this.pendingCreate.set(requestId, { key, resolve, reject });
      // `adoptIfExists` unless this is a note the user *just created*. Reopening something we already
      // have (remount, editor bind, remote update, recovery) must attach to the existing document; only
      // a genuinely new note may be treated as a second, different note and disambiguated.
      if (this.deps.send({ type: "crdt_create", requestId, operationId, roomId, relativePath, adoptIfExists: !brandNewNote }) === false) {
        this.pendingCreate.delete(requestId);
        reject(new Error("Not connected to the server, so the document could not be created."));
      }
    });
  }

  /**
   * Forgets all local CRDT state for (roomId, relativePath) after a *local* delete (contract 1.5:
   * delete bumps the server's epoch for this path). Without this, a delete immediately followed by
   * a local recreate at the same path would hit `ensureSession`'s fast path with the stale
   * pre-delete epoch/session still resident - binding the "new" note's editor to the old document's
   * content until a subsequent stale-epoch rejection from the server eventually cleans it up. This
   * closes that window proactively instead of relying on a round trip to the server to notice.
   */
  async forgetLocalDelete(roomId: string, relativePath: string): Promise<void> {
    const key = sessionKey(roomId, relativePath);
    this.invalidateOpen(key);
    this.replacedKeys.delete(key);
    const existing = this.sessions.get(key);
    const oldEpoch = existing?.epoch ?? this.knownEpoch.get(key);
    if (existing) {
      this.setUnsent(existing, false);
      this.teardownSession(existing);
      this.sessions.delete(key);
    }
    this.knownEpoch.delete(key);
    this.knownPaths.delete(key);
    if (oldEpoch !== undefined) {
      await this.withCacheAccess(roomId, () => this.deps.docStore.deleteEpoch(roomId, relativePath, oldEpoch));
    }
  }

  /** The relay's note at this path is not this document's, though path and epoch match. The document goes, any text
   *  only it holds becomes a copy, and the relay's note opens in its place. */
  private async leaveForeignNote(session: CrdtSession, relayUpdate: Uint8Array): Promise<void> {
    const { roomId, relativePath, epoch } = session;
    const key = sessionKey(roomId, relativePath);
    const relay = new Y.Doc();
    let replacement: string;
    try {
      Y.applyUpdate(relay, relayUpdate, REMOTE_ORIGIN);
      replacement = relay.getText(CRDT_TEXT_KEY).toJSON();
    } finally {
      relay.destroy();
    }
    const isCurrent = () => !this.disposed && this.sessions.get(key) === session && !this.isPathBlocked(roomId, relativePath);
    const preserved = new Set<string>();
    const diskBaselineHash = this.deps.diskBaselineHash?.(roomId, relativePath);
    const preserve = async (text: string): Promise<boolean> => {
      if (text === replacement || preserved.has(text)) return true;
      if (!this.deps.preserveRecoveredText) return false;
      await this.deps.preserveRecoveredText(roomId, relativePath, text, null);
      preserved.add(text);
      return true;
    };
    for (let attempt = 0; attempt < MAX_RECONCILE_ATTEMPTS; attempt++) {
      const revision = session.revision;
      if (session.unsent && !await preserve(session.ytext.toJSON())) return;
      const diskText = await this.deps.readDiskText(roomId, relativePath);
      if (diskText !== null && (!diskBaselineHash || await textSha256(diskText) !== diskBaselineHash) && !await preserve(diskText)) return;
      if (!isCurrent()) return;
      if (revision !== session.revision) continue;
      if (diskText !== replacement) {
        if (diskText !== null && this.deps.writeDiskTextIfUnchanged) {
          if (!await this.deps.writeDiskTextIfUnchanged(roomId, relativePath, diskText, replacement)) continue;
        } else {
          if (await this.deps.readDiskText(roomId, relativePath) !== diskText) continue;
          if (!isCurrent()) return;
          await this.deps.writeDiskText(roomId, relativePath, replacement);
        }
      }
      if (!isCurrent()) return;
      // An editor that changed during the write still owns unsent text: preserve it on the next pass.
      if (revision !== session.revision) continue;
      await this.forgetLocalDelete(roomId, relativePath);
      if (this.disposed) return;
      this.registerKnownEpoch(roomId, relativePath, epoch);
      try {
        await this.deps.onForeignNoteAdopted?.(roomId, relativePath);
      } finally {
        // Not awaited: opening waits for later messages from this same connection.
        void this.ensureSession(roomId, relativePath).catch((error) => {
          console.warn(`Vault Rooms: could not open the note that replaced "${relativePath}"`, error);
        });
      }
      return;
    }
  }

  private async resyncAtEpoch(roomId: string, relativePath: string, newEpoch: number): Promise<void> {
    const key = sessionKey(roomId, relativePath);
    this.invalidateOpen(key);
    const existing = this.sessions.get(key);
    const oldEpoch = existing?.epoch;
    // Snapshot before teardown: onSessionRetiring unbinds the old editor extension, which clears
    // existing.boundToEditor while the retiring session is still in this.sessions.
    const wasBoundToEditor = existing?.boundToEditor ?? false;
    if (existing) {
      this.setUnsent(existing, false);
      this.teardownSession(existing);
      this.sessions.delete(key);
    }
    if (oldEpoch !== undefined && oldEpoch !== newEpoch) {
      await this.withCacheAccess(roomId, () => this.deps.docStore.deleteEpoch(roomId, relativePath, oldEpoch));
    }
    this.knownEpoch.set(key, newEpoch);
    if (wasBoundToEditor) {
      // Re-open eagerly so a currently-bound editor doesn't keep showing content from a document
      // identity the server has already moved past.
      await this.ensureSession(roomId, relativePath);
    }
  }

  private isPathBlocked(roomId: string, relativePath: string): boolean {
    return this.collisionKeys.has(sessionKey(roomId, relativePath)) || this.deps.isPathBlocked?.(roomId, relativePath) === true;
  }

  private withCacheAccess<T>(roomId: string, operation: () => Promise<T>, options?: CrdtRoomAccessOptions): Promise<T> {
    // Register with the shared adapter queue immediately, including a non-awaited unload save.
    const running = this.deps.docStore.withRoomAccess(roomId, operation, options);
    // A failed operation is returned to its caller. Keep the queue usable for explicit retries or
    // preservation of the still-live document, rather than making later work silently skip it.
    const tail = running.then(() => undefined, () => undefined);
    this.cacheOperations.set(roomId, tail);
    void tail.then(() => { if (this.cacheOperations.get(roomId) === tail) this.cacheOperations.delete(roomId); });
    return running;
  }

  private invalidateOpen(key: string): void {
    this.identityGenerations.set(key, (this.identityGenerations.get(key) ?? 0) + 1);
    this.pendingSessionOpen.delete(key);
    for (const [requestId, pending] of this.pendingCreate) {
      if (pending.key !== key) continue;
      this.pendingCreate.delete(requestId);
      pending.reject(new CrdtRejectedError("SESSION_INVALIDATED", "The CRDT document identity changed while opening it."));
    }
  }

  private invalidateRoomOpens(roomId: string): void {
    const keys = new Set([...this.sessions.keys(), ...this.knownEpoch.keys(), ...this.pendingSessionOpen.keys(), ...[...this.pendingCreate.values()].map(({ key }) => key)]);
    for (const key of keys) if (key.startsWith(`${roomId}\0`)) this.invalidateOpen(key);
  }

  private quarantinePath(roomId: string, relativePath: string): void {
    const key = sessionKey(roomId, relativePath);
    this.invalidateOpen(key);
    this.collisionKeys.add(key);
    const paths = this.collisionPaths.get(key) ?? new Set<string>();
    paths.add(relativePath);
    this.collisionPaths.set(key, paths);
  }

  private assertOpenCurrent(roomId: string, relativePath: string, key: string, generation: number): void {
    if (this.disposed || this.roomDisposals.has(roomId) || (this.identityGenerations.get(key) ?? 0) !== generation || !this.deps.isRoomCrdtEnabled(roomId)) {
      throw new CrdtRejectedError("SESSION_INVALIDATED", "The CRDT document identity changed while opening it.");
    }
    if (this.isPathBlocked(roomId, relativePath)) throw new CrdtRejectedError("PATH_COLLISION", "This path has a collision and cannot sync yet.");
  }

  private startHandshake(session: CrdtSession): void {
    if (this.isHeldForSnapshot(session.roomId, session.relativePath)) return;
    if (this.disposed || session.unblockReconcile || this.roomDisposals.has(session.roomId) || this.isPathBlocked(session.roomId, session.relativePath)) return;
    const requestId = this.createRequestId();
    this.pendingHandshake.set(requestId, sessionKey(session.roomId, session.relativePath));
    this.deps.send({
      type: "crdt_sync_step1",
      requestId,
      roomId: session.roomId,
      relativePath: session.relativePath,
      epoch: session.epoch,
      // Identity and the initial disk baseline can both require the relay's complete document.
      stateVector: toBase64(session.unproven || session.deferredDiskHash ? EMPTY_STATE_VECTOR : Y.encodeStateVector(session.doc))
    });
  }

  private schedulePersist(session: CrdtSession): void {
    const key = sessionKey(session.roomId, session.relativePath);
    if (this.disposed || this.roomDisposals.has(session.roomId) || this.recoveringCollisionKeys.has(key)) return;
    const existingTimer = this.persistTimers.get(key);
    if (existingTimer !== undefined) {
      this.cancel(existingTimer);
    }
    const timer = this.schedule(() => {
      this.persistTimers.delete(key);
      if (this.disposed || this.roomDisposals.has(session.roomId) || this.recoveringCollisionKeys.has(key) || this.sessions.get(key) !== session) return;
      const state = Y.encodeStateAsUpdate(session.doc);
      const relativePath = session.relativePath;
      const retainPriorEpochs = this.isPathBlocked(session.roomId, relativePath);
      const writing = this.withCacheAccess(session.roomId, () => this.deps.docStore.save(session.roomId, relativePath, session.epoch, state, retainPriorEpochs || this.isPathBlocked(session.roomId, relativePath)));
      void writing.then(() => {
        if (this.sessions.get(key) === session) this.reportDocumentSaved(session);
      }).catch((error: unknown) => { console.error(`Vault Rooms: failed to persist CRDT document "${relativePath}"`, error); });
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimers.set(key, timer);
  }

  /** Writes text that waits for the materialize timer. A document saved without it is newer than its file, and the
   *  next start would read the missing text as deleted by this device. Call before cancelling the timers. */
  private materializeBeforeRetiring(session: CrdtSession): Promise<void> | undefined {
    const { roomId, relativePath } = session;
    if (session.boundToEditor || session.unblockReconcile || this.isPathBlocked(roomId, relativePath) ||
        !this.materializeTimers.has(sessionKey(roomId, relativePath))) return undefined;
    return this.writeDocumentText(session, () => true).catch((error: unknown) => {
      console.error(`Vault Rooms: failed to write the last changes of "${relativePath}"`, error);
    });
  }

  /** Writes the document's text to its file, after a write that is still running. */
  private writeDocumentText(session: CrdtSession, isCurrent: () => boolean): Promise<void> {
    const previous = session.diskWrite;
    const known = session.diskText;
    const text = session.ytext.toJSON();
    session.diskText = text;
    const write = (async () => {
      if (previous) await previous.catch(() => undefined);
      const written = await this.replaceDiskText(session, text, known, isCurrent);
      // The file still lacks this text; read as an edit, it would delete it from the document.
      if (!written && session.diskText === text && !session.boundToEditor) {
        session.diskText = known;
        this.scheduleMaterialize(session);
      }
    })().finally(() => {
      if (session.diskWrite === write) session.diskWrite = undefined;
    });
    session.diskWrite = write;
    return write;
  }

  /** Puts `text` in the note's file. Text there that is neither `known` nor from the closed editor was saved by
   *  someone else, so it is kept as a copy first. Returns false when `isCurrent` ended the attempt. */
  private async replaceDiskText(session: CrdtSession, text: string, known: string | undefined, isCurrent: () => boolean): Promise<boolean> {
    const { roomId, relativePath } = session;
    const { writeDiskTextIfUnchanged, preserveRecoveredText } = this.deps;
    let expected = known;
    let refused = false;
    while (expected !== undefined && writeDiskTextIfUnchanged && preserveRecoveredText) {
      if (await writeDiskTextIfUnchanged(roomId, relativePath, expected, text)) return true;
      if (!isCurrent()) return false;
      const diskText = await this.deps.readDiskText(roomId, relativePath);
      if (!isCurrent()) return false;
      if (diskText === text) return true;
      // Missing, or refused although nothing changed it: only the plain write below can tell.
      if (diskText === null || (diskText === expected && refused)) break;
      refused = diskText === expected;
      if (!refused && diskText !== session.closedEditorText) {
        await preserveRecoveredText(roomId, relativePath, diskText, null);
        if (!isCurrent()) return false;
      }
      expected = diskText;
    }
    await this.deps.writeDiskText(roomId, relativePath, text);
    return true;
  }

  private reportDocumentSaved(session: CrdtSession): void {
    if (!session.synced || session.unproven || session.settledDiskText !== undefined || session.deferredDiskHash ||
        this.isPathBlocked(session.roomId, session.relativePath)) return;
    this.deps.onDocumentSaved?.(session.roomId, session.relativePath);
  }

  private scheduleMaterialize(session: CrdtSession): void {
    if (this.disposed || session.unblockReconcile || session.unproven || session.settledDiskText !== undefined || session.deferredDiskHash ||
        this.roomDisposals.has(session.roomId)) return;
    const key = sessionKey(session.roomId, session.relativePath);
    const existingTimer = this.materializeTimers.get(key);
    if (existingTimer !== undefined) {
      this.cancel(existingTimer);
    }
    const timer = this.schedule(() => {
      this.materializeTimers.delete(key);
      if (this.disposed || session.unblockReconcile || this.roomDisposals.has(session.roomId) || this.isPathBlocked(session.roomId, session.relativePath) ||
          this.sessions.get(key) !== session || session.boundToEditor || session.unproven || session.settledDiskText !== undefined || session.deferredDiskHash) return;
      const { relativePath } = session;
      this.writeDocumentText(session, () => this.ownsDisk(session, relativePath)).catch((error: unknown) => {
        console.error(`Vault Rooms: failed to write "${relativePath}"`, error);
      });
    }, MATERIALIZE_DEBOUNCE_MS);
    this.materializeTimers.set(key, timer);
  }

  /**
   * Forces any pending debounced materialize write to happen now, synchronously with respect to
   * the caller, instead of waiting out MATERIALIZE_DEBOUNCE_MS. `reconcileAgainstDisk` calls this
   * before its own disk read: without it, disk can be legitimately behind the doc simply because a
   * remote merge (a live `remote_crdt_update`, or a handshake's `crdt_sync_step2` reply) landed and
   * scheduled a materialize that hasn't fired yet - `reconcileYTextWithDiskText` has no way to tell
   * "this text is in the doc but not on disk because it's an unmaterialized remote insert" apart
   * from "because it was deleted locally", and would emit a real delete for the former, erasing a
   * teammate's edit (the second real-hardware bug found 2026-07-23, distinct from the narrower
   * mid-read interleaving `reconcileAgainstDisk`'s revision check handles). Flushing first means
   * disk already equals the doc's current text by the time the diff runs, so there's nothing left
   * to (mis)reconcile unless a genuine local edit also landed - a no-op when nothing was pending
   * (mirrors scheduleMaterialize's own guards: skipped if disposed, superseded, or bound to editor).
   */
  private async flushMaterialize(session: CrdtSession): Promise<void> {
    const key = sessionKey(session.roomId, session.relativePath);
    const timer = this.materializeTimers.get(key);
    if (timer === undefined) {
      await session.diskWrite;
      return;
    }
    this.cancel(timer);
    this.materializeTimers.delete(key);
    if (this.disposed || session.unblockReconcile || this.isPathBlocked(session.roomId, session.relativePath) || this.sessions.get(key) !== session ||
        session.boundToEditor || session.unproven || session.settledDiskText !== undefined || session.deferredDiskHash) {
      return;
    }
    const { relativePath } = session;
    await this.writeDocumentText(session, () => this.ownsDisk(session, relativePath));
  }

  private ownsDisk(session: CrdtSession, relativePath: string): boolean {
    return !this.disposed && !session.boundToEditor && session.relativePath === relativePath && !this.isPathBlocked(session.roomId, relativePath) &&
      this.sessions.get(sessionKey(session.roomId, relativePath)) === session;
  }

  private teardownSession(session: CrdtSession): void {
    const key = sessionKey(session.roomId, session.relativePath);
    this.deps.onSessionRetiring?.(session.roomId, session.relativePath);
    this.cancelSessionTimers(session);
    for (const [requestId, pendingKey] of [...this.pendingHandshake.entries()]) {
      if (pendingKey === key) {
        this.pendingHandshake.delete(requestId);
      }
    }
    // Presence emits its final retraction while the immutable document's clientID is available.
    session.presence.destroy();
    session.doc.off("update", session.updateHandler);
    session.resolveInitialSync(false);
    session.doc.destroy();
  }

  private cancelSessionTimers(session: CrdtSession): void {
    const key = sessionKey(session.roomId, session.relativePath);
    const persistTimer = this.persistTimers.get(key);
    if (persistTimer !== undefined) {
      this.cancel(persistTimer);
      this.persistTimers.delete(key);
    }
    const materializeTimer = this.materializeTimers.get(key);
    if (materializeTimer !== undefined) {
      this.cancel(materializeTimer);
      this.materializeTimers.delete(key);
    }
  }

  private createRequestId(): string {
    if (this.deps.createRequestId) {
      return this.deps.createRequestId();
    }
    this.requestCounter += 1;
    return `crdt_${Date.now()}_${this.requestCounter}`;
  }
}
