import * as Y from "yjs";
import { assertPortablePath, isCrdtEligiblePath, MAX_CRDT_DOCUMENT_BYTES, portablePathKey, type FileIdentity, type SyncClientMessage, type SyncServerMessage } from "@vault-rooms/protocol";
import { CRDT_TEXT_KEY } from "vault-rooms-relay/embedded-core";
import type { CrdtDocStore, CrdtRoomAccessOptions } from "./crdtDocStore.js";
import { addsNothingTo, applyTextEdits, mergeTexts, reconcileYTextWithDiskText, textEdits, typedBy, type OwnTyping, type TextEdit } from "./crdtReconcile.js";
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

/** Answers to an update that the relay did not take, and will not take when it is sent again. */
const REFUSED_TEXT_CODES = new Set(["PERMISSION_DENIED", "FILE_TOO_LARGE", "STORAGE_QUOTA_EXCEEDED"]);
const PERSIST_DEBOUNCE_MS = 800;
/** Somebody who types on and on still has the document saved this often. */
const PERSIST_MAX_WAIT_MS = 3_000;
const MATERIALIZE_DEBOUNCE_MS = 800;
/** Wait before a document that the relay did not take is sent as a whole, after another edit. */
const RESEND_DELAY_MS = 1_000;
/** Longest wait before a file that could not be written is tried again. */
const MAX_WRITE_RETRY_MS = 60_000;
/** Waits before a file that could not be renamed after a teammate's rename is tried again. */
const RENAME_RETRY_DELAYS_MS = [100, 300, 1_000];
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

/** A full relay state must include shared Yjs history before a document that may be another note's can join it. An
 *  update that was meant for this document can have reached the other note under its name. It waits there without
 *  becoming text, so it does not count. */
function sharesHistory(doc: Y.Doc, relayState: Uint8Array): boolean {
  const local = Y.decodeStateVector(Y.encodeStateVector(doc));
  const relay = new Y.Doc();
  try {
    Y.applyUpdate(relay, relayState);
    return [...Y.decodeStateVector(Y.encodeStateVector(relay)).keys()].some((client) => local.has(client));
  } finally {
    relay.destroy();
  }
}

/** Whether the relay's note is the one of this document. A relay note without any text is a new one that a teammate has
 *  yet to fill, unless `mayBeEmpty`: this document's own text may not be there yet. A document without any history has
 *  nothing to compare, so it proves neither. */
function compareNotes(doc: Y.Doc, relayState: Uint8Array, mayBeEmpty: boolean): "same" | "another" | "unknown" {
  if (Y.encodeStateVector(doc).length === EMPTY_STATE_VECTOR.length) return "unknown";
  return (Y.parseUpdateMeta(relayState).to.size === 0 ? mayBeEmpty : sharesHistory(doc, relayState)) ? "same" : "another";
}

function textOf(state: Uint8Array): string {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return doc.getText(CRDT_TEXT_KEY).toJSON();
  } finally {
    doc.destroy();
  }
}

/** The answer of a relay that checks renames, for one that does not. */
function anotherNoteError(): CrdtRejectedError {
  return new CrdtRejectedError("NOT_FOUND", "Another note has this name now.");
}

/** True when a document with the clocks `all` has every insertion of one with the clocks `some`. */
function includes(all: Map<number, number>, some: Map<number, number>): boolean {
  return [...some].every(([client, clock]) => (all.get(client) ?? 0) >= clock);
}

/** True when turning the document into `diskText` would delete text, or with `relayClocks` text the relay has never had.
 *  The file may simply be older than that text, which cannot be told from a deletion. */
function deletesText(doc: Y.Doc, diskText: string, relayClocks = new Map<number, number>()): boolean {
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

function identityKey(identity: FileIdentity): string {
  return `${identity.fileId}\0${identity.epoch}`;
}

function sessionKey(roomId: string, relativePath: string): string {
  return `${roomId}\0${portablePathKey(relativePath)}`;
}

/** A text of an editor, which only becomes a string when it is needed. */
type EditorText = { length: number; toString(): string };

/** Obsidian's last save of a closed tab has ended by then. */
const EDITOR_SAVE_MS = 5_000;

const noteMovedOnError = () => new CrdtRejectedError("NOTE_MOVED_ON", "A teammate has renamed this note since it was created.");

/** Nothing else can be sent either, and only the relay knows whether it carried out the request. */
export class ConnectionLostError extends Error {
  constructor() {
    super("The connection to the server was lost before this request was answered.");
    this.name = "ConnectionLostError";
  }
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
  fileId?: string;
  /** The cached update predates identity metadata and needs shared Yjs history to prove its origin. */
  unidentifiedCache?: boolean;
  /** A replacement took this path before the old file could be reconciled. */
  foreignDiskBase?: boolean;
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
  /** The last file text whose content the document is known to include, whether an editor owns the file or not. A
   *  file that still holds it has no edit, so it never takes text out of the document. */
  baseText?: string;
  /** The last few values that `baseText` had, or the document when its editor closed. It includes those as well. */
  earlierBaseTexts?: string[];
  /** The last few texts that were taken in from editors; see `takeTypedText`. */
  takenTexts?: string[];
  /** A value of `baseText` that is kept as a conflict copy instead: the document does not have all of it. */
  copiedText?: string;
  /** `revision` when `baseText` was taken in, and the newest one that is saved. */
  baseRevision?: number;
  savedRevision?: number;
  /** Writes of the file that failed in a row. */
  writeFailures?: number;
  /** Disk text that holds no local edit but differs from the saved document. The first handshake decides the
   *  text; comparing the two before it would send a teammate's words again, or undo them. */
  settledDiskText?: string;
  /** The file and the document were not at the same text when this session opened. Which of them has news, and
   *  against what an edit in the file has to be compared, shows only once the relay has sent its text. Nothing is
   *  sent, and the file is not touched, until then. */
  unsettled?: boolean;
  /** Updates received while `unsettled`. The relay may have answered the first handshake without them. */
  heldUpdates?: Uint8Array[];
  /** A handshake has joined the document and its file, so the next saved document is the file's base. */
  synced?: boolean;
  /** `onTyped` has kept this document's client id. */
  typingKept?: boolean;
  /** Local changes were sent on this connection and the relay has not shown a text that includes them. */
  sentSinceConnect?: boolean;
  /** The document holds local changes the relay may not have. */
  unsent?: boolean;
  /** An earlier edit was refused. The relay cannot use the ones after it by themselves. */
  hasGap?: boolean;
  resendScheduled?: boolean;
  /** The revision that was last reported as shared. */
  sharedRevision?: number;
  /** When the first change was made that is not in the saved document yet. */
  unsavedSince?: number;
  /** No file identity says that the relay's note at this path is this document's. Nothing is sent or merged until
   *  a handshake shows that they share history. */
  unproven?: boolean;
  editorCloseRead?: Promise<void>;
  /** The document's text when its editor closed. Obsidian may still write it to the file. */
  closedEditorText?: string;
  /** What the closed editor had shown before. Obsidian writes such a text when more arrived during its last save. */
  closedEditorShown?: { texts: readonly EditorText[]; until: number; attached: boolean };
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
  /** This device created the note, in this run of the app, and the relay has not confirmed any text of it. */
  createdHere?: boolean;
  /** A handshake was started on this connection. */
  handshakeStarted?: boolean;
  /** Called when the file could not be read for the first handshake, which is then tried again. */
  handshakeFailed?: Set<(error: Error) => void>;
  handshakeFailures?: number;
  /** The first try to give way to another note has made a conflict copy of the unsent text. */
  copiedForOtherNote?: boolean;
  /** Texts of this document that another note's text has replaced in the file, and that have no conflict copy yet. */
  replacedTexts?: Set<string>;
  /** What the file held when it changed too often to be replaced by another note's text. */
  changingDiskText?: string | null;
  /** Live cursors. Bound to this session's immutable Y.Doc: when an epoch bump or recovery replaces
   *  the doc, the whole presence session is destroyed and rebuilt alongside it rather than being
   *  re-pointed, because yCollab freezes (ytext, awareness) together into one CodeMirror facet. */
  presence: CrdtPresenceSession;
};

function setBaseText(session: CrdtSession, text: string): void {
  if (text !== session.baseText) rememberIncluded(session, session.baseText);
  session.baseText = text;
}

function rememberIncluded(session: CrdtSession, text: string | undefined): void {
  if (text !== undefined && text !== session.copiedText) session.earlierBaseTexts = [...(session.earlierBaseTexts ?? []).slice(-4), text];
}

/** True when the note had no file under its name when it opened. A file that is there by now, which a rename may have
 *  brought, was never compared with the document; the first handshake does that before anything is written to it. */
function isFileUnread(session: CrdtSession): boolean {
  return !session.synced && session.baseText === undefined && !session.boundToEditor;
}

type ResolvedCrdtCreate = {
  epoch: number;
  relativePath: string;
  documentCreatedNow: boolean;
  /** The relay's id of the note, when it answered a request to create or open one. */
  fileId?: string;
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
  /** Hash of the last known disk text, which came from the relay or matched the document. */
  diskBaselineHash?: (roomId: string, relativePath: string) => string | undefined;
  /** True when the saved document, not `diskBaselineHash`, is the base of a disk edit. */
  documentFollowsFile?: (roomId: string, relativePath: string) => boolean;
  /** Hash of the last file text that the saved document includes. */
  documentFileHash?: (roomId: string, relativePath: string) => string | undefined;
  /** A synced document was saved; the caller records that it follows the file, and which file text it includes. */
  onDocumentSaved?: (roomId: string, relativePath: string, fileSha256?: string) => void;
  /** The connection was lost or the note deleted. The relay had been sent the text with this hash, perhaps except for
   *  the last changes when that is not certain. */
  onTextShared?: (roomId: string, relativePath: string, sha256: string, isCertain: boolean, isDeleted: boolean) => void;
  /** Whether this device may only read the room. */
  isReadOnly?: (roomId: string, relativePath: string) => boolean;
  /** The Yjs client id that this device last typed in the note as; see `onTyped`. */
  typedAs?: (roomId: string, relativePath: string) => number | undefined;
  /** This device has typed in the note as this Yjs client. Returns whether that is kept, so that it need not be told again. */
  onTyped?: (roomId: string, relativePath: string, clientId: number) => boolean;
  /** The relay's identity of the note tracked at this path. */
  noteIdentity?: (roomId: string, relativePath: string) => FileIdentity | undefined;
  /** This device has renamed or deleted the note and the relay has not answered, so its file is no longer at this path. */
  isNoteFileAway?: (roomId: string, relativePath: string) => boolean;
  /** The document moved to a new name; its tracking has to follow. */
  onNoteRenamed?: (roomId: string, oldRelativePath: string, relativePath: string) => void;
  /** Asks the relay for a fresh snapshot of the room. */
  requestSnapshot?: (roomId: string) => void;
  /** The tracking predates identities or came from a relay that does not supply them. */
  unidentifiedNote?: (roomId: string, relativePath: string) => boolean;
  /** Whether the relay compares the identity sent with a rename to the note it is about to move. Without this, every
   *  rename counts as compared. */
  renamesAreChecked?: () => boolean;
  /** A relay that does not check renames gave the new name to another note, which took the old one just before the
   *  rename arrived. */
  onAnotherNoteRenamed?: (roomId: string, oldRelativePath: string, relativePath: string) => void;
  /** The old edits were preserved and the replacement is on disk. */
  onForeignNoteAdopted?: (roomId: string, relativePath: string) => Promise<void> | void;
  /** Reports whether a note's document holds local changes the relay may not have, so the caller can save that. */
  onUnsentChanged?: (roomId: string, relativePath: string, unsent: boolean) => void;
  isPathBlocked?: (roomId: string, relativePath: string) => boolean;
  /** Pending structural journal paths must not adopt a reconnect snapshot before their receipt is
   *  resolved, or an unrelated server document can overwrite the offline local note. */
  isPathProtectedByJournal?: (roomId: string, relativePath: string) => boolean;
  /** Whether an operation of the user is queued for this name. Unlike `isPathProtectedByJournal`, not for a name that the
   *  relay may give to a note that is being created. */
  isPathQueued?: (roomId: string, relativePath: string) => boolean;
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
  /** Moves the vault file of a note. A file that has the new name already stops it, or, with `replaces`, is kept as a
   *  copy. `isCurrent` is asked right before the move. Returns false when the file was not moved. */
  renameDiskFile: (
    roomId: string, oldRelativePath: string, newRelativePath: string, options?: { replaces?: boolean; isCurrent?: () => boolean }
  ) => Promise<boolean>;
  /** The relay refused text of this note, so it is on this device only. */
  onTextRefused?: (roomId: string, relativePath: string, code: string, message: string) => void;
  onSessionChanged?: (roomId: string, relativePath: string) => void;
  /** Synchronously removes editor bindings before a session's Y.Doc is destroyed. */
  onSessionRetiring?: (roomId: string, relativePath: string) => void;
  /** Lets the editor controller attach open views after a replacement/new session becomes live. */
  onSessionOpened?: (roomId: string, relativePath: string) => void;
  beforeMaterializingEditor?: (session: CrdtSession) => Promise<boolean>;
  /** Matches a disk edit to the undo history of the pane that typed it before attaching. */
  undoForDetachedSave?: (session: CrdtSession, base: string, saved: string) => Y.UndoManager | undefined;
  /** A local create confirmed by the relay, before its first materialized update. */
  onDocumentCreated?: (roomId: string, relativePath: string, baseline: NonNullable<ResolvedCrdtCreate["baseline"]> & { epoch: number }) => void;
  /** Called when the server assigned this device's brand-new note a different path than the one it
   *  asked for, because another device had already created a note at that path first (every new
   *  Obsidian note starts with the same default name, so this is routine, not an error). The local
   *  file has already been moved to `relativePath` by the time this fires - main.ts uses it to tell
   *  the user why the note they just made is now called something else. */
  onPathReassigned?: (roomId: string, requestedRelativePath: string, relativePath: string) => void;
  onBeforePathReassigned?: (roomId: string, operationId: string, requestedPath: string, relativePath: string, identity: FileIdentity) => Promise<void>;
  createRequestId?: () => string;
  schedule?: (fn: () => void, ms: number) => number;
  cancel?: (id: number) => void;
};

/** `noteLeft`: the note had left its old name before the relay answered the rename. It can have come back since. */
type AckedRename = { epoch: number; relativePath: string; noteLeft: boolean };

/** `isSourceKnown`: false once nothing shows that this device's note still has the name that the rename starts from. */
type RenameOptions = { operationId?: string; resent?: boolean; isSourceKnown?: () => boolean };

/** `isFileAway`: true once the user has renamed or deleted the file of a new note at `relativePath`, by default the name
 *  that was asked for. Another file can have that name then.
 *  `moveToFreeName`: called when another file has the name that the relay gave to a new note. Moves the note's own file to
 *  a free one like it, and queues that as a rename. Returns the name, or undefined when the file has not moved. */
type OpenOptions = {
  brandNewNote?: boolean; operationId?: string; resent?: boolean;
  isFileAway?: (relativePath?: string) => boolean; moveToFreeName?: (assignedPath: string) => Promise<string | undefined>;
};

/** The subset of RoomSyncSocket's wiring the CRDT lane needs - kept as a small structural interface
 *  (rather than importing RoomSyncSocket's own types back) so syncWsClient.ts can depend on this
 *  without a circular import. */
export interface CrdtWsBridge {
  handleServerMessage(message: SyncServerMessage): Promise<void>;
  handleRoomSnapshot(roomId: string, files: Array<{ relativePath: string; crdtEpoch?: number; pathCollision?: boolean; sha256?: string | null; deleted?: boolean; fileIdentity?: FileIdentity }>, previousCollisionPaths?: string[], deletedFileIdentities?: FileIdentity[]): void | Promise<void>;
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
  registerKnownEpoch(roomId: string, relativePath: string, epoch: number, fileId?: string): void;
  rememberSharedRename?(roomId: string, relativePath: string, identity: FileIdentity): void;
  /** Call with every snapshot, after `handleRoomSnapshot`: documents that waited for it reconnect now, except
   *  those of `replacedPaths`, whose name the relay has given to another note. Those send nothing until
   *  `forgetLocalDelete` retires them. */
  onRoomVerified?(roomId: string, replacedPaths: string[]): void;
  /** True while the relay may hold another note under this open document's name. */
  isAwaitingVerification?(roomId: string, relativePath: string): boolean;
  /** Names of open documents that the relay said it has no note under. They send nothing until a rename or a snapshot
   *  tells what became of the note. */
  missingDocuments?(roomId: string): string[];
  holdMissingDocument?(roomId: string, relativePath: string): void;
  /** Call once a snapshot is applied: what is still missing is shared again. */
  recoverMissingDocuments?(roomId: string): void;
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
  /** Ends the waits of `syncNote` when the connection is lost. */
  private readonly syncWaiters = new Set<(reason: Error) => void>();
  private readonly knownEpoch = new Map<string, number>();
  private readonly knownPaths = new Map<string, string>();
  private readonly knownFileIds = new Map<string, { epoch: number; fileId: string }>();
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
    { roomId: string; resolve: (acked: AckedRename) => void; reject: (error: Error) => void; isSourceKnown?: () => boolean }
  >();
  /** Requests for the relay's whole document at a path that this device does not have open; see `requestDocument`. */
  private readonly pendingDocuments = new Map<
    string,
    { key: string; resolve: (update: Uint8Array | undefined) => void; reject: (error: Error) => void }
  >();
  /** Names that a rename gave, or an earlier attempt of it, without anything to show that it was this device's note
   *  that got them. Whatever opens there first has to prove that it is the same note. */
  private readonly doubtedKeys = new Set<string>();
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
  /** Open documents whose name the relay does not know. See `missingDocuments`. */
  private readonly missingKeys = new Set<string>();
  /** Per room, the keys of the notes in the last snapshot, by file identity where the relay sends it. */
  private readonly snapshotNames = new Map<string, { keys: Set<string>; byIdentity: Map<string, string>; paths: Map<string, string>; identified: boolean; deletedEpochs: Map<string, number> }>();
  /** Notes this device has just created, while they open. The relay has them empty, and that must not reach the file
   *  before its text is in the document. */
  private readonly creatingKeys = new Set<string>();
  /** Names whose file a teammate's rename has not reached yet. */
  private readonly movingFiles = new Set<string>();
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
    const cached = await this.withCacheAccess(roomId, () => this.deps.docStore.loadDocument(roomId, relativePath, epoch));
    const fileId = this.deps.noteIdentity?.(roomId, relativePath)?.fileId;
    return cached !== null && (!cached.fileId || !fileId || cached.fileId === fileId);
  }

  private async reportSharedText(session: CrdtSession, isDeleted = false): Promise<void> {
    if (!this.deps.onTextShared || (session.sharedRevision === session.revision && !isDeleted)) return;
    session.sharedRevision = session.revision;
    const { roomId, relativePath } = session;
    const isCertain = !session.unsent && !session.unproven;
    this.deps.onTextShared(roomId, relativePath, await textSha256(session.ytext.toJSON()), isCertain, isDeleted);
  }

  private setUnsent(session: CrdtSession, unsent: boolean): void {
    if (Boolean(session.unsent) === unsent) return;
    session.unsent = unsent;
    this.deps.onUnsentChanged?.(session.roomId, session.relativePath, unsent);
  }

  /** Compare the exact tracked epoch without opening a session or sending traffic. */
  async matchesDiskBaseline(roomId: string, relativePath: string, epoch: number, text: string): Promise<boolean> {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    if (session?.epoch === epoch) return session.synced === true && !session.unproven &&
      (session.diskText === text || session.baseText === text || session.ytext.toJSON() === text);
    return await this.readSaved(roomId, relativePath, epoch, (saved) => saved.toJSON()) === text;
  }

  private async readSaved<T>(roomId: string, relativePath: string, epoch: number, read: (saved: Y.Text) => T): Promise<T | undefined> {
    const cached = await this.withCacheAccess(roomId, () => this.deps.docStore.loadDocument(roomId, relativePath, epoch));
    const fileId = this.deps.noteIdentity?.(roomId, relativePath)?.fileId;
    if (!cached || (cached.fileId && fileId && cached.fileId !== fileId)) return undefined;
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, cached.state, HYDRATE_ORIGIN);
      return read(doc.getText(CRDT_TEXT_KEY));
    } finally {
      doc.destroy();
    }
  }

  /** Feeds per-file known epochs from a `room_snapshot` (contract 1.11) - the only source of epoch
   *  info for a document this device hasn't created itself in this session. */
  async handleRoomSnapshot(roomId: string, files: Array<{ relativePath: string; crdtEpoch?: number; pathCollision?: boolean; sha256?: string | null; deleted?: boolean; fileIdentity?: FileIdentity }>, previousCollisionPaths: string[] = [], deletedFileIdentities: FileIdentity[] = []): Promise<void> {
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
    const live = files.filter((file) => !file.deleted);
    const liveKeys = new Set(live.map((file) => sessionKey(roomId, file.relativePath)));
    const deletedEpochs = new Map(deletedFileIdentities.map(({ fileId, epoch }) => [fileId, epoch]));
    for (const { deleted, fileIdentity } of files) {
      if (deleted && fileIdentity) deletedEpochs.set(fileIdentity.fileId, Math.max(deletedEpochs.get(fileIdentity.fileId) ?? 0, fileIdentity.epoch));
    }
    this.snapshotNames.set(roomId, {
      identified: live.every((file) => file.crdtEpoch === undefined || file.fileIdentity !== undefined),
      keys: liveKeys,
      deletedEpochs,
      paths: new Map(live.map((file) => [sessionKey(roomId, file.relativePath), file.relativePath])),
      byIdentity: new Map(live.flatMap((file) => file.fileIdentity ? [[identityKey(file.fileIdentity), sessionKey(roomId, file.relativePath)]] : []))
    });
    for (const file of files) {
      const key = sessionKey(roomId, file.relativePath);
      if (file.pathCollision || (file.deleted && liveKeys.has(key))) continue;
      if (!previousCollisions.has(key) && this.isPathBlocked(roomId, file.relativePath)) continue;
      if (previousCollisions.has(key)) {
        this.quarantinePath(roomId, file.relativePath);
        await this.withCacheAccess(roomId, () => this.preserveQuarantinedIdentity(roomId, key, file.sha256 ?? null));
      }
      // Opened at the epoch it had, a name without a note would only be refused.
      if (file.deleted && !this.sessions.has(key) && !this.pendingSessionOpen.has(key)) {
        this.knownEpoch.delete(key);
        this.knownPaths.delete(key);
        this.knownFileIds.delete(key);
      }
      if (!file.deleted && file.crdtEpoch !== undefined && !this.deps.isPathProtectedByJournal?.(roomId, file.relativePath)) {
        if (file.fileIdentity) this.knownFileIds.set(key, file.fileIdentity);
        else this.knownFileIds.delete(key);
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
      this.knownFileIds.delete(key);
      this.collisionPaths.delete(key);
      this.collisionKeys.delete(key);
    } finally {
      this.recoveringCollisionKeys.delete(key);
    }
  }

  onRoomVerified(roomId: string, replacedPaths: string[]): void {
    this.reconnectVerified(roomId, replacedPaths);
    // Text that could not be written while its name waited for a delete.
    for (const session of this.sessions.values()) {
      if (session.roomId === roomId && !this.isFileAway(session) && !this.isHeldForSnapshot(roomId, session.relativePath)) this.materializeIfBehind(session);
    }
  }

  private reconnectVerified(roomId: string, replacedPaths: string[]): void {
    for (const key of [...this.replacedKeys]) if (key.startsWith(`${roomId}\0`)) this.replacedKeys.delete(key);
    for (const path of replacedPaths) this.replacedKeys.add(sessionKey(roomId, path));
    for (const key of [...this.missingKeys]) if (key.startsWith(`${roomId}\0`) && !this.sessions.has(key)) this.missingKeys.delete(key);
    const found = [...this.missingKeys].filter((key) => this.snapshotNames.get(roomId)?.keys.has(key) && !this.replacedKeys.has(key));
    for (const key of found) this.missingKeys.delete(key);
    const names = this.snapshotNames.get(roomId)?.keys;
    if (!this.unverifiedRooms.delete(roomId)) {
      for (const [key, session] of this.sessions) {
        if (session.roomId !== roomId) continue;
        const wasMissing = found.includes(key);
        // Left out when the room was verified, because a queued operation held the name then.
        const wasHeld = !session.handshakeStarted && names?.has(key) === true;
        if (!wasMissing && !wasHeld) continue;
        if (!session.synced) this.waitForSyncAgain(session);
        this.reconnectSession(session);
      }
      return;
    }
    for (const [key, session] of this.sessions) {
      if (session.roomId !== roomId) continue;
      if (names && !names.has(key) && !this.isPathBlocked(roomId, session.relativePath) && !this.deps.isPathProtectedByJournal?.(roomId, session.relativePath)) {
        // The note left this name. By the time a handshake arrives, another note can have it.
        this.missingKeys.add(key);
        session.resolveInitialSync(false);
        continue;
      }
      // Whether the relay tells which note has the name shows only in this snapshot.
      if (this.needsProof(roomId, session.relativePath)) session.unproven = true;
      this.reconnectSession(session);
    }
  }

  missingDocuments(roomId: string): string[] {
    return [...this.missingKeys].flatMap((key) => {
      const session = this.sessions.get(key);
      return session?.roomId === roomId ? [session.relativePath] : [];
    });
  }

  recoverMissingDocuments(roomId: string): void {
    for (const relativePath of this.missingDocuments(roomId)) {
      // A name that another note took is settled by that note's download.
      if (this.snapshotNames.get(roomId)?.keys.has(sessionKey(roomId, relativePath)) || this.deps.isPathProtectedByJournal?.(roomId, relativePath)) continue;
      // The note has another name now, which this device cannot follow it to yet.
      const identity = this.deps.noteIdentity?.(roomId, relativePath);
      if (identity && this.snapshotNames.get(roomId)?.byIdentity.has(identityKey(identity))) continue;
      void this.recoverMissingDocument(roomId, relativePath);
    }
  }

  isAwaitingVerification(roomId: string, relativePath: string): boolean {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    return this.isHeldForSnapshot(roomId, relativePath) || session?.unproven === true || session?.unsettled === true;
  }

  private isHeldForSnapshot(roomId: string, relativePath: string): boolean {
    const key = sessionKey(roomId, relativePath);
    return this.unverifiedRooms.has(roomId) || this.replacedKeys.has(key) || this.missingKeys.has(key);
  }

  /** True when neither the tracking nor the relay can tell whether a saved or open document belongs to the note that has
   *  its name on the relay now. The relay's answer to the handshake has to show it. `fileId`: the note that the relay
   *  has just named. */
  private needsProof(roomId: string, relativePath: string, fileId?: string): boolean {
    if (this.doubtedKeys.has(sessionKey(roomId, relativePath))) return true;
    const tracked = this.deps.noteIdentity?.(roomId, relativePath);
    if (!tracked) return this.deps.unidentifiedNote?.(roomId, relativePath) === true;
    return this.snapshotNames.get(roomId)?.identified === false || (fileId !== undefined && fileId !== tracked.fileId);
  }

  /** The note's file is not at the document's path: a rename is under way, by this device or a teammate, or a delete. */
  private isFileAway(session: CrdtSession): boolean {
    return this.movingFiles.has(sessionKey(session.roomId, session.relativePath)) ||
      this.deps.isNoteFileAway?.(session.roomId, session.relativePath) === true;
  }

  /** What this device typed in a document's text. */
  private ownTyping(roomId: string, relativePath: string, ytext: Y.Text): OwnTyping {
    const typedAs = this.deps.typedAs?.(roomId, relativePath);
    return typedBy(ytext, new Set([ytext.doc!.clientID, ...(typedAs === undefined ? [] : [typedAs])]));
  }

  /** True when the tracking shows that a file with this text holds no edit of its own. */
  private async isTrackedText(roomId: string, relativePath: string, text: string): Promise<boolean> {
    const hash = await textSha256(text);
    return hash === this.deps.documentFileHash?.(roomId, relativePath) ||
      (hash === this.deps.diskBaselineHash?.(roomId, relativePath) && !this.deps.documentFollowsFile?.(roomId, relativePath));
  }

  /** The document includes this text of the file. */
  private noteBaseText(session: CrdtSession, text: string): void {
    setBaseText(session, text);
    session.baseRevision = session.revision;
    if (session.savedRevision !== undefined && session.savedRevision >= session.baseRevision) void this.reportDocumentSaved(session);
  }

  /** Obsidian saved an open note. When its editor has not moved on, the document includes what was saved. */
  private async noteEditorSave(session: CrdtSession): Promise<void> {
    const { roomId, relativePath } = session;
    const text = await this.deps.readDiskText(roomId, relativePath);
    if (text !== null && !this.disposed && session.boundToEditor && session.relativePath === relativePath &&
        this.sessions.get(sessionKey(roomId, relativePath)) === session && session.ytext.toJSON() === text) {
      this.noteBaseText(session, text);
      if (session.savedRevision !== session.revision) this.schedulePersist(session, true);
    }
  }

  /** An editor takes over a note whose file has an edit that cannot be compared yet. The editor would show the
   *  document and save over that edit, so it is kept as a copy first. */
  private async keepUnprovenDiskEdit(session: CrdtSession): Promise<void> {
    const { roomId, relativePath } = session;
    if (!session.unproven || session.boundToEditor || !this.deps.preserveRecoveredText || this.isFileAway(session)) return;
    const text = await this.deps.readDiskText(roomId, relativePath);
    if (text === null || text === session.diskText || text === session.baseText || text === session.ytext.toJSON() ||
        await this.isTrackedText(roomId, relativePath, text)) return;
    await this.deps.preserveRecoveredText(roomId, relativePath, text, null);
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
    if (session.ytext.length > 0) session.createdHere = false;
    this.setUnsent(session, false);
  }

  /** Counts changes the relay has not confirmed as unsent. Call before the room's documents go away: a dead link
   *  can accept them for minutes. */
  markUnconfirmed(roomId: string): void {
    for (const session of this.sessions.values()) {
      if (session.roomId === roomId && session.sentSinceConnect) this.setUnsent(session, true);
    }
  }

  /** Replaces a wait that may have ended without a sync. Whoever waits already gets the new outcome. */
  private waitForSyncAgain(session: CrdtSession): void {
    const resolveEarlier = session.resolveInitialSync;
    session.initialSync = new Promise((resolve) => {
      session.resolveInitialSync = (synced) => {
        resolveEarlier(synced);
        resolve(synced);
      };
    });
  }

  private reconnectSession(session: CrdtSession): void {
    if (this.isPathBlocked(session.roomId, session.relativePath) || this.deps.isPathProtectedByJournal?.(session.roomId, session.relativePath)) return;
    this.startHandshake(session);
  }

  /** Before this document is retired because its note is gone: writes text the relay may not have to the file, where
   *  it can be kept as a copy. Text that was sent counts too, since the relay may have refused it. The editor lets go
   *  first, or what is typed meanwhile would be lost. Returns whether there was any. With `onCopied` the caller cannot
   *  try again later: text whose file cannot even be read becomes a conflict copy, and every copy of it is reported. */
  async flushUnsent(roomId: string, relativePath: string, onCopied?: () => void): Promise<boolean> {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    if (!session) return false;
    const known = session.diskText;
    if (session.boundToEditor) this.deps.onSessionRetiring?.(roomId, relativePath);
    for (const text of session.replacedTexts ?? []) {
      await this.deps.preserveRecoveredText?.(roomId, relativePath, text, null);
      session.replacedTexts?.delete(text);
    }
    if (!session.unsent && !session.sentSinceConnect) return false;
    let diskText: string | null;
    try {
      diskText = await this.deps.readDiskText(roomId, relativePath);
    } catch (error) {
      if (!onCopied || !this.deps.preserveRecoveredText) throw error;
      await this.deps.preserveRecoveredText(roomId, relativePath, session.ytext.toJSON(), null);
      onCopied();
      return true;
    }
    const text = session.ytext.toJSON();
    if (diskText === text) return true;
    // The file can hold an edit of its own that never reached the document.
    if (diskText !== null && diskText !== known && diskText !== session.baseText && !addsNothingTo(text, diskText, { typed: { newer: this.ownTyping(session.roomId, session.relativePath, session.ytext) } }) &&
        !await this.isTrackedText(roomId, relativePath, diskText)) {
      await this.deps.preserveRecoveredText?.(roomId, relativePath, diskText, null);
    }
    try {
      await this.replaceDiskText(session, text, diskText ?? undefined, () => true);
    } catch (error) {
      // Another program holds the file. Whoever asked retires the document next, and must not have to wait for that.
      if (!this.deps.preserveRecoveredText) throw error;
      await this.deps.preserveRecoveredText(roomId, relativePath, text, null);
      onCopied?.();
    }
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
   * one for every open session on reconnect, except those of queued operations (see `syncNote`).
   */
  onDisconnected(): void {
    // Presence is not re-announced from onConnected: it waits for each session's own handshake to
    // complete (see the crdt_sync_step2 handler). Local selections are retained across the gap so the
    // re-announce lands where the user actually is.
    // Every known room, not only those with an open document: one opened during the gap must wait too.
    for (const key of [...this.knownEpoch.keys(), ...this.sessions.keys()]) this.unverifiedRooms.add(key.slice(0, key.indexOf("\0")));
    for (const session of this.sessions.values()) {
      session.presence.setTransportReady(false);
      void this.reportSharedText(session);
      if (this.needsProof(session.roomId, session.relativePath)) session.unproven = true;
      if (session.sentSinceConnect) this.setUnsent(session, true);
      session.sentSinceConnect = false;
      session.handshakeStarted = false;
    }
    const reason = new ConnectionLostError();
    for (const reject of this.syncWaiters) reject(reason);
    for (const [requestId, pending] of [...this.pendingRename.entries()]) {
      this.pendingRename.delete(requestId);
      pending.reject(reason);
    }
    for (const [requestId, pending] of [...this.pendingDocuments.entries()]) {
      this.pendingDocuments.delete(requestId);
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
      // The handshake below settles a file that never was.
      if (!session.boundToEditor && !session.unsettled) {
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
    const key = sessionKey(roomId, relativePath);
    return this.sessions.has(key) || this.creatingKeys.has(key);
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
  registerKnownEpoch(roomId: string, relativePath: string, epoch: number, fileId?: string): void {
    if (this.isPathBlocked(roomId, relativePath) || !isCrdtEligiblePath(relativePath) || !this.deps.isRoomCrdtEnabled(roomId)) {
      return;
    }
    const key = sessionKey(roomId, relativePath);
    if (fileId && (this.knownEpoch.get(key) ?? epoch) <= epoch) this.knownFileIds.set(key, { epoch, fileId });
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
    if (this.sessions.get(key) !== session || session.unsettled || isFileUnread(session)) return undefined;
    await this.keepUnprovenDiskEdit(session);
    return this.sessions.get(key) === session ? session : undefined;
  }

  /** An editor counts every line break as one character, so a document that is about to be attached to one gets the line
   *  breaks that editors use, and so does its file. Attached with others, an edit would land in another place. */
  async useEditorLineBreaks(session: CrdtSession): Promise<void> {
    if (!this.replaceLineBreaks(session) || session.boundToEditor) return;
    this.scheduleMaterialize(session);
    try {
      await this.flushMaterialize(session);
    } catch (error) {
      console.error(`Vault Rooms: failed to write "${session.relativePath}"`, error);
    }
  }

  private replaceLineBreaks(session: CrdtSession): boolean {
    if (this.deps.isReadOnly?.(session.roomId, session.relativePath)) return false;
    const edits: TextEdit[] = [...session.ytext.toJSON().matchAll(/\r(\n?)/g)].map(({ index, 1: lineFeed }) => ({ from: index, to: index + 1, insert: lineFeed ? "" : "\n" }));
    if (edits.length > 0) applyTextEdits(session.ytext, edits, LOCAL_ORIGIN);
    return edits.length > 0;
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

  /**
   * Takes in what was typed in an editor before it is attached to the document. `earlierTexts`: what the editor showed
   * before each change, oldest first. The newest of them that the document is known to include is what the typing
   * started from; anything the document has on top of it is a teammate's and stays. Returns false when there is no such
   * text and the editor has something that the document lacks. The caller then has to keep that text.
   * Obsidian copies text between the panes of a note, and from its file into them, so some of it can be here already.
   */
  takeTypedText(session: CrdtSession, editorText: string, earlierTexts: readonly EditorText[], origin: unknown = LOCAL_ORIGIN): boolean {
    const { ytext, baseText, copiedText, earlierBaseTexts = [], takenTexts = [] } = session;
    const text = ytext.toJSON();
    if (editorText === text || editorText === baseText || takenTexts.includes(editorText)) return true;
    const newestOf = (texts: typeof earlierTexts, included: (string | undefined)[]) => {
      for (let index = texts.length - 1; index >= 0; index -= 1) {
        const earlier = texts[index]!;
        const found = included.find((candidate) => candidate?.length === earlier.length && candidate === earlier.toString());
        if (found !== undefined) return found;
      }
      return undefined;
    };
    let base = newestOf(earlierTexts, [text, baseText === copiedText ? undefined : baseText, ...takenTexts]) ?? newestOf([...earlierTexts, editorText], earlierBaseTexts);
    if (base === undefined) return addsNothingTo(text, editorText);
    if (base !== text) {
      // Another pane can have handed over a longer or shorter part of the same typing.
      if (takenTexts.some((taken) => addsNothingTo(taken, editorText, { base, typed: "both" }))) return true;
      const start = base;
      base = [...takenTexts].reverse().find((taken) => !addsNothingTo(start, taken, { typed: "both" }) &&
        addsNothingTo(editorText, taken, { base: start, typed: "both" })) ?? start;
    }
    const hasAll = addsNothingTo(text, base) && addsNothingTo(editorText, text);
    reconcileYTextWithDiskText(ytext, hasAll ? editorText : mergeTexts(base, text, editorText), origin);
    session.takenTexts = [...takenTexts.slice(-4), editorText];
    return true;
  }

  /** `shown`: what the editor had shown before its last changes. */
  unbindFromEditor(roomId: string, relativePath: string, shown: readonly EditorText[] = []): void {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    if (!session) return;
    const attached = session.boundToEditor;
    session.boundToEditor = false;
    // Obsidian's save of the editor text may still be on its way, so read what the file holds. If the save
    // lands later it matches the document, which resumeRoom accepts as is.
    session.diskText = undefined;
    session.closedEditorText = session.ytext.toJSON();
    session.closedEditorShown = { texts: shown, until: Date.now() + EDITOR_SAVE_MS, attached };
    rememberIncluded(session, session.closedEditorText);
    const key = sessionKey(roomId, relativePath);
    const read = this.deps.readDiskText(roomId, relativePath).then((text) => {
      if (session.editorCloseRead === read && text !== null && this.sessions.get(key) === session &&
          !session.boundToEditor && session.diskText === undefined) {
        session.diskText = text;
        if (this.isEditorSave(session, text)) this.noteBaseText(session, text);
      }
    }, () => undefined).finally(() => {
      if (session.editorCloseRead === read) session.editorCloseRead = undefined;
    });
    session.editorCloseRead = read;
  }

  /** The file has what the closed editor had shown, so it holds no edit that the document is without. */
  private isEditorSave(session: CrdtSession, text: string): boolean {
    const { closedEditorText, closedEditorShown: shown } = session;
    return shown !== undefined && Date.now() < shown.until &&
      (text === closedEditorText || shown.texts.some((earlier) => earlier.length === text.length && earlier.toString() === text));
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
    options: OpenOptions = {}
  ): Promise<CrdtSession> {
    if (!this.deps.isRoomCrdtEnabled(roomId) || !isCrdtEligiblePath(relativePath)) {
      throw new Error(`ensureSession called for a non-CRDT target: ${roomId}/${relativePath}`);
    }
    if (this.isPathBlocked(roomId, relativePath)) throw new CrdtRejectedError("PATH_COLLISION", "This path has a collision and cannot sync yet.");
    const key = sessionKey(roomId, relativePath);
    if (this.replacedKeys.has(key)) {
      throw options.resent ? noteMovedOnError() : new CrdtRejectedError("SESSION_INVALIDATED", "Another note took this name and has not been downloaded yet.");
    }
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
    const opening = this.openSession(roomId, relativePath, key, generation, options).finally(() => {
      if (this.pendingSessionOpen.get(key) === opening) this.pendingSessionOpen.delete(key);
    });
    this.pendingSessionOpen.set(key, opening);
    return opening;
  }

  /** Opens a note for the queued operation that has just put it in place, and waits until the relay has answered for it.
   *  Throws when the connection is lost first: a reconnect leaves the notes of queued operations to those operations,
   *  so waiting on would hold up the queue for good. */
  async syncNote(roomId: string, relativePath: string): Promise<void> {
    const session = await this.ensureSession(roomId, relativePath);
    if (this.unverifiedRooms.has(roomId)) throw new ConnectionLostError();
    if (!session.handshakeStarted) this.startHandshake(session);
    let lost!: (reason: Error) => void;
    const disconnected = new Promise<never>((_resolve, reject) => { lost = reject; });
    this.syncWaiters.add(lost);
    (session.handshakeFailed ??= new Set()).add(lost);
    try {
      await Promise.race([session.initialSync, disconnected]);
    } finally {
      this.syncWaiters.delete(lost);
      session.handshakeFailed.delete(lost);
    }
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
    options: RenameOptions = {}
  ): Promise<{ relativePath: string; movedOn?: boolean }> {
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
        return this.performRename(roomId, oldRelativePath, newRelativePath, assertCurrent, options);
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
    { operationId, resent = false, isSourceKnown }: RenameOptions
  ): Promise<{ relativePath: string; movedOn?: boolean }> {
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
    const isChecked = !this.deps.renamesAreChecked || this.isRenameChecked(roomId, oldRelativePath);
    // Sent by name, the rename would move whatever note has it by now.
    if (!isChecked && !resent && isSourceKnown?.() === false) throw anotherNoteError();
    const acked = await this.requestRename(roomId, oldRelativePath, newRelativePath, operationId, isSourceKnown);
    assertCurrent();
    if (!isChecked) await this.verifyRenamedNote(roomId, oldRelativePath, acked, resent, assertCurrent);
    const identity = this.deps.noteIdentity?.(roomId, oldRelativePath) ?? this.deps.noteIdentity?.(roomId, acked.relativePath);
    const movedOn = resent && identity !== undefined && this.hasMovedOn(roomId, identity, acked.relativePath);
    const ackedKey = sessionKey(roomId, acked.relativePath);
    if (identity && !movedOn) this.rememberOwnRename(roomId, oldRelativePath, acked.relativePath, identity);
    // The document waits under its new name for the snapshot that says where the note went.
    if (movedOn) this.missingKeys.add(ackedKey);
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
    if (movedOn) this.sessions.get(ackedKey)?.resolveInitialSync(false);
    return { relativePath: acked.relativePath, ...(movedOn && { movedOn }) };
  }

  /**
   * A relay that does not check renames moves whatever note has the old name when the request arrives, and a teammate
   * can have given that name to another note a moment before. The note that was moved is therefore compared with this
   * device's document, before the two can join. Without anything to compare, it is another note if the relay told, before
   * it answered, that this device's note had left the name.
   *
   * Another note keeps the name it got: asked to undo that by name, the relay could move a third note. The rename fails
   * as it does on a relay that checks, because this device's note is no longer there.
   */
  private async verifyRenamedNote(
    roomId: string, oldRelativePath: string, acked: AckedRename, resent: boolean, assertCurrent: () => void
  ): Promise<void> {
    const doubt = () => { this.doubtedKeys.add(sessionKey(roomId, acked.relativePath)); };
    // The answer can be about an earlier attempt, and the note under that name another one by now. It is compared when
    // the document opens there.
    if (resent) return doubt();
    const relayState = await this.requestDocument(roomId, acked.relativePath, acked.epoch);
    assertCurrent();
    if (!relayState) return doubt();
    const result = await this.compareWithRelay(roomId, oldRelativePath, acked, relayState);
    assertCurrent();
    if (result === "same") return;
    if (result === "unknown" && !acked.noteLeft) {
      // The relay still has the text that this device got from it, so there is nothing that could mix.
      const isUnchanged = await this.isTrackedText(roomId, oldRelativePath, textOf(relayState));
      assertCurrent();
      return isUnchanged ? undefined : doubt();
    }
    this.deps.onAnotherNoteRenamed?.(roomId, oldRelativePath, acked.relativePath);
    throw anotherNoteError();
  }

  /** Compares the relay's document with the open or saved one that this device has under `relativePath`. */
  private async compareWithRelay(
    roomId: string, relativePath: string, { epoch, noteLeft }: AckedRename, relayState: Uint8Array
  ): Promise<ReturnType<typeof compareNotes>> {
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    if (session) return compareNotes(session.doc, relayState, session.createdHere === true && !session.sentSinceConnect && !noteLeft);
    const saved = await this.withCacheAccess(roomId, () => this.deps.docStore.load(roomId, relativePath, epoch));
    if (!saved) return "unknown";
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, saved, HYDRATE_ORIGIN);
      return compareNotes(doc, relayState, false);
    } finally {
      doc.destroy();
    }
  }

  /** The relay's whole document at this path, without opening it here. Undefined when the relay has none there. */
  private requestDocument(roomId: string, relativePath: string, epoch: number): Promise<Uint8Array | undefined> {
    const requestId = this.createRequestId();
    return new Promise((resolve, reject) => {
      this.pendingDocuments.set(requestId, { key: sessionKey(roomId, relativePath), resolve, reject });
      if (this.deps.send({ type: "crdt_sync_step1", requestId, roomId, relativePath, epoch, stateVector: toBase64(EMPTY_STATE_VECTOR) }) === false) {
        this.pendingDocuments.delete(requestId);
        reject(new ConnectionLostError());
      }
    });
  }

  /** See `CrdtOperationJournalDeps.hasNoteMovedOn`. */
  hasNoteMovedOn(roomId: string, relativePath: string): boolean {
    const identity = this.deps.noteIdentity?.(roomId, relativePath);
    if (!identity || !this.hasMovedOn(roomId, identity, relativePath)) return false;
    const key = sessionKey(roomId, relativePath);
    const session = this.sessions.get(key);
    if (session) {
      this.missingKeys.add(key);
      session.resolveInitialSync(false);
    }
    return true;
  }

  /** An operation that is sent again gets the answer to its first attempt. True when the last snapshot shows that the
   *  note may have left `relativePath`, the name in that answer, since. A rename that only now got through looks the same:
   *  the snapshot has the note at its old name, where a teammate can also have put it back. */
  private hasMovedOn(roomId: string, identity: FileIdentity, relativePath: string): boolean {
    const names = this.snapshotNames.get(roomId);
    if (!names?.identified) return false;
    const key = sessionKey(roomId, relativePath);
    const now = names.byIdentity.get(identityKey(identity));
    if (names.keys.has(key)) return now !== key;
    return now !== undefined;
  }

  /** Tracking that names an older note than the open document says nothing about the note being renamed. */
  private renameIdentity(roomId: string, relativePath: string): FileIdentity | undefined {
    const identity = this.deps.noteIdentity?.(roomId, relativePath);
    const session = this.sessions.get(sessionKey(roomId, relativePath));
    return session && session.epoch !== identity?.epoch ? undefined : identity;
  }

  /** True when the relay itself checks that a rename from this name moves this device's note, and not another one. */
  isRenameChecked(roomId: string, relativePath: string): boolean {
    return this.deps.renamesAreChecked?.() === true && this.renameIdentity(roomId, relativePath) !== undefined;
  }

  /** Whether the last snapshot has a note under this name. */
  isNameShared(roomId: string, relativePath: string): boolean {
    return this.snapshotNames.get(roomId)?.keys.has(sessionKey(roomId, relativePath)) ?? true;
  }

  private requestRename(
    roomId: string,
    oldRelativePath: string,
    relativePath: string,
    operationId?: string,
    isSourceKnown?: () => boolean
  ): Promise<AckedRename> {
    const requestId = this.createRequestId();
    const fileIdentity = this.renameIdentity(roomId, oldRelativePath);
    return new Promise((resolve, reject) => {
      this.pendingRename.set(requestId, { roomId, resolve, reject, isSourceKnown });
      // A dropped send never produces a reply, so waiting on one would hang this promise - and with it the
      // room's rename chain and every later ensureSession for the destination path.
      if (this.deps.send({ type: "crdt_rename", requestId, operationId, roomId, oldRelativePath, relativePath, ...(fileIdentity && { fileIdentity }) }) === false) {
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
    const newKey = sessionKey(roomId, newRelativePath);
    // Without a file under the new name the document writes one. There is none left to compare it with first.
    const writeAnew = () => {
      const session = this.sessions.get(newKey);
      if (!session) return;
      session.diskText = session.baseText = undefined;
      session.unsettled = false;
    };
    this.movingFiles.add(newKey);
    try {
      await this.rekeyLocalState(roomId, oldRelativePath, newRelativePath, epoch);
      for (let attempt = 0; ; attempt++) {
        try {
          // The user can have created a file under the new name a moment ago. Nothing was queued for the old one when
          // this began, so with something queued the user has moved the note's file, and another one can be there.
          const isQueued = (path: string) => (this.deps.isPathQueued ?? this.deps.isPathProtectedByJournal)?.(roomId, path) === true;
          const moved = await this.deps.renameDiskFile(roomId, oldRelativePath, newRelativePath, {
            replaces: true, isCurrent: () => !isQueued(oldRelativePath) && !isQueued(newRelativePath)
          });
          if (!moved && isQueued(newRelativePath) && !isQueued(oldRelativePath)) {
            // The user has just given the new name to another note, whose file has it now. This note keeps its old name
            // until a snapshot comes after that has been settled.
            await this.rekeyLocalState(roomId, newRelativePath, oldRelativePath, epoch);
            this.holdMissingDocument(roomId, oldRelativePath);
            break;
          }
          // The user can have renamed or deleted the file in the meantime.
          if (this.sessions.has(newKey) && await this.deps.readDiskText(roomId, newRelativePath) === null) writeAnew();
          break;
        } catch (error) {
          const delay = RENAME_RETRY_DELAYS_MS[attempt];
          if (delay === undefined || this.disposed) {
            // The old file stays where it is.
            writeAnew();
            throw error;
          }
          await new Promise<void>((resolve) => this.schedule(resolve, delay));
        }
      }
    } finally {
      this.movingFiles.delete(newKey);
      const session = this.sessions.get(newKey);
      if (session) this.materializeIfBehind(session);
    }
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

    this.deps.onNoteRenamed?.(roomId, oldRelativePath, newRelativePath);
    // Both say something about the name, which this document has left.
    this.missingKeys.delete(oldKey);
    this.replacedKeys.delete(oldKey);
    if (this.doubtedKeys.delete(oldKey)) this.doubtedKeys.add(newKey);
    // The last snapshot was compared with the note that had the new name before, and it is this one that has it there.
    const identity = this.deps.noteIdentity?.(roomId, newRelativePath);
    if (identity && this.snapshotNames.get(roomId)?.byIdentity.get(identityKey(identity)) === newKey) this.replacedKeys.delete(newKey);
    const session = this.sessions.get(oldKey);
    if (session) {
      this.sessions.delete(oldKey);
      const unsent = session.unsent === true;
      this.setUnsent(session, false);
      session.relativePath = newRelativePath;
      if (this.doubtedKeys.has(newKey)) session.unproven = true;
      this.setUnsent(session, unsent);
      this.sessions.set(newKey, session);
      // Follows the document onto its new path without touching the Y.Doc (a rename deliberately
      // keeps doc, listener, and epoch). The relay clears the old path's entry as part of the rename,
      // so this side just stops advertising until the re-offered handshake below completes.
      session.presence.rekey(newRelativePath, epoch);

      // An answer that came while the file was away, or a refusal under the old name, ended the first wait. The
      // handshake below starts another.
      if (session.unsettled || !session.synced) this.waitForSyncAgain(session);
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
    const knownIdentity = this.knownFileIds.get(oldKey);
    this.knownFileIds.delete(oldKey);
    if (knownIdentity) this.knownFileIds.set(newKey, knownIdentity);
    this.knownEpoch.set(newKey, epoch);
    this.knownPaths.set(newKey, newRelativePath);
    await this.withCacheAccess(roomId, async () => {
      assertCurrent?.();
      try {
        await this.deps.docStore.rename(roomId, oldRelativePath, newRelativePath, epoch);
      } catch (error) {
        // The live document is saved again under its new name; without one, the relay and the file still have the text.
        console.error(`Vault Rooms: could not move the saved document of "${oldRelativePath}"`, error);
        if (session && this.sessions.get(newKey) === session) this.schedulePersist(session);
      }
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
      if (assertCurrent) {
        await this.takeSavedTyping(session).catch((error: unknown) => {
          console.error(`Vault Rooms: could not read "${newRelativePath}"`, error);
        });
        if (this.sessions.get(newKey) !== session) return;
      }
      this.materializeIfBehind(session);
      this.startHandshake(session);
    }
  }

  /** While a rename waited for the relay, its tab was not attached to the document, and what was typed there is only in
   *  the file and the tab. Written over the file, the document would take it out of both. */
  private async takeSavedTyping(session: CrdtSession): Promise<void> {
    const { roomId, relativePath } = session;
    if (session.boundToEditor || session.closedEditorText === undefined || session.unsettled || session.unproven || session.settledDiskText !== undefined) return;
    if (session.editorCloseRead) await session.editorCloseRead;
    const diskText = await this.deps.readDiskText(roomId, relativePath);
    if (diskText === null || session.boundToEditor || this.isFileAway(session) || this.sessions.get(sessionKey(roomId, relativePath)) !== session) return;
    const isKnown = diskText === session.diskText || diskText === session.baseText || this.isEditorSave(session, diskText);
    if (!isKnown && !this.takeTypedText(session, diskText, [session.closedEditorText])) return;
    session.diskText = diskText;
    if (!isKnown) this.noteBaseText(session, diskText);
  }

  private async openSession(
    roomId: string,
    requestedPath: string,
    requestedKey: string,
    requestedGeneration: number,
    options: OpenOptions
  ): Promise<CrdtSession> {
    const created = await this.ensureEpoch(roomId, requestedPath, options.brandNewNote === true, options.operationId);
    if (options.resent && created.fileId && this.hasMovedOn(roomId, { fileId: created.fileId, epoch: created.epoch }, created.relativePath)) {
      if (!this.sessions.has(sessionKey(roomId, created.relativePath))) this.forgetKnownDocument(roomId, created.relativePath);
      throw noteMovedOnError();
    }
    const key = sessionKey(roomId, created.relativePath);
    if (created.documentCreatedNow) this.creatingKeys.add(key);
    const opening = Promise.resolve().then(() => this.openAtEpoch(created, roomId, requestedPath, requestedKey, requestedGeneration, options));
    // Moving the file to the name that the relay gave makes its tab open the note there. Two documents of one note would
    // both add its text.
    const isShared = key !== requestedKey && !this.pendingSessionOpen.has(key);
    if (isShared) this.pendingSessionOpen.set(key, opening);
    try {
      return await opening;
    } finally {
      if (isShared && this.pendingSessionOpen.get(key) === opening) this.pendingSessionOpen.delete(key);
      this.creatingKeys.delete(key);
    }
  }

  private async openAtEpoch(
    created: ResolvedCrdtCreate,
    roomId: string,
    requestedPath: string,
    requestedKey: string,
    requestedGeneration: number,
    { resent = false, isFileAway = () => false, moveToFreeName, operationId }: OpenOptions
  ): Promise<CrdtSession> {
    this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
    const epoch = created.epoch;
    const relativePath = created.relativePath;
    const key = sessionKey(roomId, relativePath);
    const trackedId = this.deps.noteIdentity?.(roomId, relativePath)?.fileId;
    const fileId = created.fileId ?? trackedId;
    let foreignDiskBase = Boolean(created.fileId && trackedId && created.fileId !== trackedId);
    const assignedGeneration = this.identityGenerations.get(key) ?? 0;
    this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
    // Case/normalization aliases still name this document. The vault rename journal owns any
    // pending spelling change; an editor opening the alias must not move the file back.
    let isAway = false;
    if (key !== requestedKey) {
      // Name collision: someone else already owns this path, so the server gave *this* note its own
      // disambiguated one. Move the local vault file to match before opening the session, so the
      // file the user is looking at and the document being synced are the same thing. Everything
      // below then proceeds entirely under the assigned path.
      // Already sent once, the note can have been downloaded under its new name. A file with something queued is another
      // one, but a relay that does not check renames would leave this note waiting for its free name.
      const isAnotherFile = this.deps.renamesAreChecked?.() !== false && this.deps.isPathProtectedByJournal?.(roomId, relativePath) === true;
      if (resent && !isAnotherFile &&
          (isFileAway() || await this.deps.readDiskText(roomId, requestedPath) !== null) && await this.deps.readDiskText(roomId, relativePath) !== null) {
        throw noteMovedOnError();
      }
      const isCurrent = () => !isFileAway();
      let newPath: string | undefined;
      if (isCurrent() && operationId && created.fileId) {
        await this.deps.onBeforePathReassigned?.(roomId, operationId, requestedPath, relativePath, { fileId: created.fileId, epoch });
      }
      if (isCurrent() && await this.deps.renameDiskFile(roomId, requestedPath, relativePath, { isCurrent })) newPath = relativePath;
      // Whatever has the assigned name now is another file. The queued rename of the note's own one goes on from there.
      else isAway = true;
      if (isAway && isCurrent() && await this.deps.readDiskText(roomId, requestedPath) !== null) {
        newPath = await moveToFreeName?.(relativePath);
        if (!newPath && isCurrent()) throw new Error(`"${requestedPath}" could not get the name "${relativePath}", because another file has it.`);
      }
      this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
      this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
      if (newPath) this.deps.onPathReassigned?.(roomId, requestedPath, newPath);
    }
    const existing = this.sessions.get(key);
    if (existing && existing.epoch === epoch && (!fileId || !existing.fileId || existing.fileId === fileId)) {
      if (!existing.boundToEditor) {
        // An already-open session that isn't bound to a live editor got here via a repeat
        // create/modify watcher event - the only way that happens is something wrote to disk
        // outside this Y.Doc (an external tool, a conflict-copy resolution, etc.). Without
        // reconciling here, that edit is silently dropped: it's applied to neither the doc nor
        // forwarded to the server, and a later remote update's materialize write-back would
        // overwrite disk with the doc's (stale) text, clobbering the external edit for good.
        // The snapshot can open a pending note while the unblock still owns its disk reconciliation.
        await (existing.unblockReconcile ?? this.reconcileAgainstDisk(existing, roomId, relativePath));
        this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
        this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
        if (this.sessions.get(key) !== existing) throw new CrdtRejectedError("SESSION_INVALIDATED", "The CRDT document identity changed while opening it.");
      } else {
        await this.noteEditorSave(existing);
      }
      return existing;
    }
    if (existing) {
      this.teardownSession(existing);
      this.sessions.delete(key);
    }

    const cached = await this.withCacheAccess(roomId, async () => {
      const candidate = await this.deps.docStore.loadDocument(roomId, relativePath, epoch);
      if (!candidate || (candidate.fileId && candidate.fileId === fileId) ||
          (!created.documentCreatedNow && (!candidate.fileId || !fileId))) return candidate;
      foreignDiskBase = true;
      if (this.deps.preserveRecoveredText) {
        const text = textOf(candidate.state);
        if (text) await this.deps.preserveRecoveredText(roomId, relativePath, text, null);
      }
      return null;
    });
    const persisted = cached?.state;
    const unidentifiedCache = Boolean(cached && (!cached.fileId || cached.fileId !== created.fileId) && this.deps.noteIdentity);
    this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
    this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
    const diskText = isAway || isFileAway(relativePath) ? null : await this.deps.readDiskText(roomId, relativePath);
    this.assertOpenCurrent(roomId, requestedPath, requestedKey, requestedGeneration);
    this.assertOpenCurrent(roomId, relativePath, key, assignedGeneration);
    const openedMeanwhile = this.sessions.get(key);
    if (openedMeanwhile?.epoch === epoch) return openedMeanwhile;
    const doc = new Y.Doc();
    const ytext = doc.getText(CRDT_TEXT_KEY);
    // Text that enters the document before its update listener exists reaches the relay only by the handshake.
    let seeded = false;
    let unsettled = false;
    if (persisted) {
      Y.applyUpdate(doc, persisted, HYDRATE_ORIGIN);
      // What the file lacks can have been deleted there, or have reached only the document before the plugin stopped.
      unsettled = diskText !== null && ytext.toJSON() !== diskText;
    } else if (diskText && created.documentCreatedNow) {
      // Seed from disk ONLY when the server confirmed this request actually *created* the document, so
      // the local copy is its only content. Note the signal is the server's `adopted: false`, not the
      // caller's "is this a brand-new note" hint: recovery after a NOT_FOUND, for instance, is not a new
      // note but does genuinely (re)create the document, and its disk text must still be seeded.
      //
      // Seeding an adopted document duplicates content after unmount/remount.
      //
      // For every other case the server's document is authoritative, and local divergence is not lost:
      // the first handshake compares the file with it (see `settleFile`).
      doc.transact(() => {
        ytext.insert(0, diskText);
      }, LOCAL_ORIGIN);
      seeded = true;
    } else if (diskText !== null && !created.documentCreatedNow) {
      unsettled = true;
    }

    let resolveInitialSync!: (synced: boolean) => void;
    const initialSync = new Promise<boolean>((resolve) => {
      resolveInitialSync = resolve;
    });
    const session: CrdtSession = {
      roomId,
      relativePath,
      epoch,
      fileId,
      ...(foreignDiskBase && !created.documentCreatedNow && { foreignDiskBase: true }),
      doc,
      ytext,
      boundToEditor: existing?.boundToEditor ?? false,
      revision: 0,
      // After hydrating or seeding, the document holds exactly the file's text.
      ...(diskText !== null && !unsettled ? { baseText: diskText, baseRevision: 0, ...(!existing?.boundToEditor && { diskText }) } : {}),
      ...(unsettled && { unsettled }),
      ...(persisted && !seeded ? { savedRevision: 0 } : {}),
      // The answer to a create that was sent again can be older than what the relay has under this name now.
      ...(unidentifiedCache && { unidentifiedCache: true }),
      ...(resent || unidentifiedCache || (persisted && this.needsProof(roomId, relativePath, created.fileId)) ? { unproven: true } : {}),
      ...(created.documentCreatedNow && { createdHere: true }),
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
    if (unidentifiedCache || seeded) this.setUnsent(session, true);
    if (seeded) {
      // Until this is saved, a teammate's later text cannot be told from text deleted in the file.
      this.schedulePersist(session);
    }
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
      session.typingKept ||= this.deps.onTyped?.(session.roomId, session.relativePath, doc.clientID);
      if (this.isPathBlocked(session.roomId, session.relativePath) || this.isAwaitingVerification(session.roomId, session.relativePath)) {
        return this.setUnsent(session, true);
      }
      if (session.hasGap) return this.scheduleResend(session);
      if (this.rejectLargeUpdate(session, update)) return;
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
    ytext.observe((event) => {
      if (!session.boundToEditor || !event.delta.some(({ insert }) => typeof insert === "string" && insert.includes("\r"))) return;
      // From a file or an older version. Editors must not be changed while they pass on a change.
      this.schedule(() => { if (session.boundToEditor && this.sessions.get(sessionKey(session.roomId, session.relativePath)) === session) this.replaceLineBreaks(session); }, 0);
    });

    this.startHandshake(session);
    // An editor that shows another file with this name must not attach.
    if (!isAway && !isFileAway(relativePath)) this.deps.onSessionOpened?.(session.roomId, session.relativePath);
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
  private async reconcileAgainstDisk(session: CrdtSession, roomId: string, relativePath: string): Promise<void> {
    // The first handshake settles this file; until then its document cannot be compared with it.
    if (session.unsettled || session.settledDiskText !== undefined || session.unproven || isFileUnread(session) || this.isFileAway(session)) return;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.flushMaterialize(session);
      } catch (error) {
        // The file still lacks text of the document, which a comparison would take for deleted. The write is tried
        // again, and keeps whatever another program saved meanwhile.
        console.error(`Vault Rooms: failed to write "${relativePath}"`, error);
        return;
      }
      if (session.editorCloseRead) await session.editorCloseRead;
      const revisionBeforeRead = session.revision;
      const diskText = await this.deps.readDiskText(roomId, relativePath);
      if (this.disposed || session.unblockReconcile || this.isPathBlocked(roomId, relativePath) || this.sessions.get(sessionKey(roomId, relativePath)) !== session ||
          this.isFileAway(session)) return;
      if (diskText === null) return;
      if (session.revision !== revisionBeforeRead && attempt < MAX_RECONCILE_ATTEMPTS) continue;
      if (session.boundToEditor) return;
      if (diskText === session.baseText || this.isEditorSave(session, diskText)) {
        // No edit in the file, so what it lacks is news of the document.
        session.diskText = diskText;
        this.materializeIfBehind(session);
        return;
      }
      this.reconcileSavedText(session, diskText);
      session.diskText = diskText;
      this.noteBaseText(session, diskText);
      return;
    }
  }

  private reconcileSavedText(session: CrdtSession, text: string): void {
    const base = session.ytext.toJSON();
    if (base === text) return;
    const undo = this.deps.undoForDetachedSave?.(session, base, text);
    reconcileYTextWithDiskText(session.ytext, text, undo ?? LOCAL_ORIGIN);
  }

  /** After the first handshake the document holds everything a settled file had, so it replaces the file. An
   *  edit saved while the handshake was under way is kept as a copy: there is no common text to merge it on. */
  private async adoptSettledDisk(session: CrdtSession): Promise<void> {
    const { roomId, relativePath } = session;
    const isCurrent = () => !this.disposed && !this.isPathBlocked(roomId, relativePath) && this.sessions.get(sessionKey(roomId, relativePath)) === session &&
      !this.isFileAway(session);
    while (session.settledDiskText !== undefined) {
      const diskText = await this.deps.readDiskText(roomId, relativePath);
      if (!isCurrent()) return;
      if (diskText !== null && diskText !== session.settledDiskText && diskText !== session.ytext.toJSON()) {
        if (!this.deps.preserveRecoveredText) return;
        await this.deps.preserveRecoveredText(roomId, relativePath, diskText, null);
        if (!isCurrent()) return;
        session.settledDiskText = session.copiedText = diskText;
        continue;
      }
      session.settledDiskText = undefined;
      if (diskText !== null) {
        session.diskText = diskText;
        this.noteBaseText(session, diskText);
      }
      this.materializeIfBehind(session);
    }
  }

  /**
   * Joins an unsettled session's document with its file, now that the relay's text is known. An edit in the file is
   * applied to the text it started from: compared with a newer text instead, it would delete a teammate's words, and
   * compared with an older one, it would add words again that the relay already has. When that text is unknown, the
   * file is kept as a copy. Returns false when the file cannot be settled yet.
   */
  private async settleFile(session: CrdtSession, relayUpdate: Uint8Array): Promise<boolean> {
    const { roomId, relativePath } = session;
    const isCurrent = () => !this.disposed && this.sessions.get(sessionKey(roomId, relativePath)) === session && !this.isPathBlocked(roomId, relativePath);
    const relay = new Y.Doc();
    try {
      Y.applyUpdate(relay, relayUpdate, REMOTE_ORIGIN);
      const relayText = relay.getText(CRDT_TEXT_KEY).toJSON();
      let diskText: string | null;
      let origin: "none" | "document" | "relay" | "unknown";
      let revision: number;
      do {
        revision = session.revision;
        diskText = session.boundToEditor ? null : await this.deps.readDiskText(roomId, relativePath);
        origin = diskText === null ? "none" : await this.findEditOrigin(session, relay, relayText, diskText);
        if (!isCurrent()) return false;
        if (this.isFileAway(session) || (session.unsettled && diskText === null && !session.boundToEditor)) {
          // The handshake under the new name settles the file there. Other notes need not wait for it.
          session.resolveInitialSync(false);
          return false;
        }
      } while (session.revision !== revision);
      // A tab can have shown this before what was typed there, and before another program changed the file under it.
      if (session.ytext.length > 0) rememberIncluded(session, session.ytext.toJSON());
      if (origin === "unknown") {
        if (this.deps.preserveRecoveredText) {
          await this.deps.preserveRecoveredText(roomId, relativePath, diskText!, null);
          if (!isCurrent()) return false;
          session.copiedText = diskText!;
        } else origin = "relay";
      }
      if (origin === "document") this.reconcileSavedText(session, diskText!);
      Y.applyUpdate(session.doc, relayUpdate, REMOTE_ORIGIN);
      if (origin === "relay") this.reconcileSavedText(session, diskText!);
      session.unsettled = false;
      session.synced = true;
      for (const update of session.heldUpdates?.splice(0) ?? []) Y.applyUpdate(session.doc, update, REMOTE_ORIGIN);
      // The document replaces the file now. Compared with it again, the file would delete the relay's newer text.
      if (diskText !== null && !session.boundToEditor) session.settledDiskText = diskText;
      else this.materializeIfBehind(session);
      return true;
    } finally {
      relay.destroy();
    }
  }

  /** Which text an edit in the file started from. "none": the file holds no edit that the document or the relay lacks. */
  private async findEditOrigin(session: CrdtSession, relay: Y.Doc, relayText: string, diskText: string): Promise<"none" | "document" | "relay" | "unknown"> {
    const { roomId, relativePath, doc } = session;
    const text = session.ytext.toJSON();
    const [textHash, relayHash] = await Promise.all([textSha256(text), textSha256(relayText)]);
    const tracked = await this.isTrackedText(roomId, relativePath, diskText);
    const fileHash = this.deps.documentFileHash?.(roomId, relativePath);
    const baselineHash = this.deps.diskBaselineHash?.(roomId, relativePath);
    if (tracked || diskText === relayText) return "none";
    if (session.foreignDiskBase) return "unknown";
    const relayClocks = Y.decodeStateVector(Y.encodeStateVector(relay));
    const clocks = Y.decodeStateVector(Y.encodeStateVector(doc));
    if (relayClocks.size === 0 && clocks.size === 0) {
      // The shared note never had any text, so there is nothing the file could take out of it. When this device's note
      // did have some, and the relay does not tell notes apart, it is a new note that a teammate has yet to fill.
      const isAnother = fileHash !== undefined && fileHash !== EMPTY_TEXT_SHA256 && this.deps.unidentifiedNote?.(roomId, relativePath) === true;
      return isAnother ? "unknown" : "relay";
    }
    if (clocks.size > 0) {
      if (diskText === text) return "none";
      const startedFromDocument = textHash === (fileHash ?? baselineHash);
      // A file that was never recorded, or only while it was empty, got its text from the document as well.
      const followsDocument = fileHash === undefined &&
        (baselineHash === undefined || baselineHash === EMPTY_TEXT_SHA256 || this.deps.documentFollowsFile?.(roomId, relativePath) === true);
      // The relay already has the edit: it was sent, and the plugin was stopped before the document was saved.
      const typedAs = this.deps.typedAs?.(roomId, relativePath);
      const sentLast = typedAs !== undefined && (relayClocks.get(typedAs) ?? 0) > (clocks.get(typedAs) ?? 0);
      const typed = sentLast ? { newer: typedBy(relay.getText(CRDT_TEXT_KEY), new Set([typedAs])) } : undefined;
      if ((startedFromDocument || followsDocument) && addsNothingTo(relayText, diskText, { base: text, typed })) return "none";
      // The line that was being typed then was finished in the file, and nobody has changed the note since.
      if (typed && addsNothingTo(diskText, relayText, { base: text, typed: { text: typed.newer } })) return "relay";
      // With some of what was sent in the file, whole or changed since, the edit did not start from the document. Taken
      // from there, it would add that text a second time.
      const relayInserts = textEdits(text, relayText).filter((edit) => edit.insert.trim());
      const sharesNewText = relayInserts.length > 0 && textEdits(text, diskText).some((edit) => {
        const inserted = edit.insert.trim();
        return inserted.length > 0 && relayInserts.some((remote) => {
          const received = remote.insert.trim();
          if (remote.from !== edit.from || inserted.length < 8 || !received.startsWith(inserted.slice(0, 8))) return false;
          // For a known base, two complete, purely inserted checklist entries can coexist.
          // Keep the conservative fallback for partial entries and edits of existing text.
          const checklist = /^[-*+] \[[ xX]\] [^\n]+$/;
          const isWholeLine = ({ from, to, insert }: TextEdit) => from === to &&
            (from === 0 || text[from - 1] === "\n" || insert.startsWith("\n")) &&
            (from === text.length || text[from] === "\n" || insert.endsWith("\n"));
          const distinctEntries = startedFromDocument && isWholeLine(edit) && isWholeLine(remote) &&
            checklist.test(inserted) && checklist.test(received) &&
            !inserted.startsWith(received) && !received.startsWith(inserted);
          return !distinctEntries;
        });
      });
      const fromDocument = typed || sharesNewText ? "unknown" : "document";
      if (startedFromDocument) return fromDocument;
      // Saved from an editor whose later text the document has. Whether another program deleted that text instead
      // cannot be told, so it stays.
      if ((fileHash !== undefined || followsDocument) && addsNothingTo(text, diskText, { typed: { newer: this.ownTyping(session.roomId, session.relativePath, session.ytext) } })) return "none";
      // The document can have text of a teammate that never reached the file. Taken for the text that the edit started
      // from, it would be deleted for everyone. Unless the file was never recorded, only an edit that deletes nothing is safe.
      if (followsDocument ? !deletesText(doc, diskText, relayClocks) : includes(clocks, relayClocks) && !deletesText(doc, diskText)) return fromDocument;
    }
    if ((relayHash === baselineHash || relayHash === fileHash) && includes(relayClocks, clocks)) return "relay";
    return diskText === "" ? "none" : "unknown";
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
      // The document may be ahead of the file, and only the file outlives it.
      const session = this.sessions.get(key)!;
      if (!session.unsettled && !session.unproven) {
        const text = session.ytext.toJSON();
        const diskText = await this.deps.readDiskText(roomId, relativePath);
        if (diskText !== text && (diskText === null || diskText === session.baseText || diskText === session.diskText || session.unsent || session.sentSinceConnect)) {
          await this.replaceDiskText(session, text, session.boundToEditor ? diskText ?? undefined : session.diskText, () => this.sessions.get(key) === session);
        }
        if (this.sessions.get(key) !== session) return;
      }
      await this.forgetLocalDelete(roomId, relativePath);
      await this.ensureSession(roomId, relativePath);
    } catch (error) {
      console.warn(`Vault Rooms: could not re-establish the CRDT document for "${relativePath}"`, error);
    } finally {
      this.recoveringPaths.delete(key);
    }
  }

  /** The relay has no note under this name, or by now another one. The document stays, sends and takes nothing, and
   *  waits until a rename, a delete or a snapshot tells what became of its note. */
  holdMissingDocument(roomId: string, relativePath: string): void {
    const key = sessionKey(roomId, relativePath);
    const session = this.sessions.get(key);
    // An update sent just before a rename is refused under the old name. The document has moved on to its new one,
    // and the handshake there offers that update again.
    if (!session || this.isPathBlocked(roomId, relativePath)) return;
    if (!this.deps.requestSnapshot) {
      // Not awaited: recovery waits for a reply that can only arrive as a later message.
      void this.recoverMissingDocument(roomId, relativePath);
      return;
    }
    // Which of the sent updates were refused is not known.
    if (session.sentSinceConnect) this.setUnsent(session, true);
    if (this.missingKeys.has(key)) return;
    this.missingKeys.add(key);
    // No answer to the handshake is coming. A queued operation that waits for one would keep the name protected, and
    // so keep the snapshot from settling this document.
    session.resolveInitialSync(false);
    this.deps.requestSnapshot(roomId);
  }

  /** True when the last snapshot showed another note under this name, so a rename from it would move that note.
   *  When an earlier attempt already got through, this device's note is at `renamedTo`. */
  isNoteReplaced(roomId: string, relativePath: string, renamedTo: string): boolean {
    if (!this.replacedKeys.has(sessionKey(roomId, relativePath))) return false;
    const identity = this.deps.noteIdentity?.(roomId, relativePath);
    return !identity || this.snapshotNames.get(roomId)?.byIdentity.get(identityKey(identity)) !== sessionKey(roomId, renamedTo);
  }

  /** The current name of the same tracked document, if the relay identifies it elsewhere. */
  sharedRenameDestination(roomId: string, relativePath: string): string | undefined {
    const identity = this.deps.noteIdentity?.(roomId, relativePath);
    if (!identity) return;
    const names = this.snapshotNames.get(roomId);
    const key = names?.byIdentity.get(identityKey(identity));
    if (key && key !== sessionKey(roomId, relativePath)) return names?.paths.get(key);
  }

  /** Only an identified tombstone proves deletion. Live rows can be hidden by read permissions. */
  isNoteGone(roomId: string, relativePath: string, identity = this.deps.noteIdentity?.(roomId, relativePath)): boolean {
    const names = this.snapshotNames.get(roomId);
    return identity !== undefined && (names?.deletedEpochs.get(identity.fileId) ?? -1) > identity.epoch;
  }

  /** The relay does not announce a rename to the device that made it. Left at the old name, the note would look moved there
   *  by a teammate as soon as it is renamed again. A teammate's rename that came right after the answer stays. */
  private rememberOwnRename(roomId: string, oldRelativePath: string, relativePath: string, identity: FileIdentity): void {
    if (this.snapshotNames.get(roomId)?.byIdentity.get(identityKey(identity)) !== sessionKey(roomId, oldRelativePath)) return;
    this.rememberSharedRename(roomId, relativePath, identity);
  }

  rememberSharedRename(roomId: string, relativePath: string, identity: FileIdentity): void {
    const names = this.snapshotNames.get(roomId);
    if (!names) return;
    const key = sessionKey(roomId, relativePath);
    names.byIdentity.set(identityKey(identity), key);
    names.paths.set(key, relativePath);
  }

  /** The relay's identity of the note whose open document has the file at this path. Undefined when that is not certain,
   *  as for a file of the user's own that a teammate's note shares its name with. */
  noteInFile(roomId: string, relativePath: string): FileIdentity | undefined {
    const key = sessionKey(roomId, relativePath);
    const session = this.sessions.get(key);
    if (!session?.fileId || !session.synced || session.unproven || session.unsettled || session.baseText === undefined ||
        this.missingKeys.has(key) || this.replacedKeys.has(key) || this.doubtedKeys.has(key)) return undefined;
    return { fileId: session.fileId, epoch: session.epoch };
  }

  /** Texts that a tab showed or that were read for this note before the delete was queued. */
  textsSeenAtDelete(roomId: string, relativePath: string, identity?: FileIdentity): string[] {
    const key = sessionKey(roomId, relativePath);
    const session = this.sessions.get(key);
    if (!session?.synced || session.unproven || session.unsettled ||
        (identity && (session.fileId !== identity.fileId || session.epoch !== identity.epoch)) ||
        this.missingKeys.has(key) || this.replacedKeys.has(key) || this.doubtedKeys.has(key)) return [];
    if (session.boundToEditor) return [session.ytext.toJSON()];
    // A tab that just closed can have shown more than what its file got.
    return [session.baseText, session.closedEditorShown?.attached ? session.closedEditorText : undefined].filter((text) => text !== undefined);
  }

  hasSharedIdentity(roomId: string, relativePath: string, identity: FileIdentity): boolean {
    return this.snapshotNames.get(roomId)?.byIdentity.get(identityKey(identity)) === sessionKey(roomId, relativePath);
  }

  /** The note this device renamed is gone from the relay, so its file becomes a new note under the new name. Moves
   *  text that only the document has into the file, then drops the document. */
  async releaseRenamedNote(roomId: string, oldRelativePath: string, relativePath: string): Promise<void> {
    const session = this.sessions.get(sessionKey(roomId, oldRelativePath));
    const epoch = session?.epoch ?? this.deps.noteIdentity?.(roomId, oldRelativePath)?.epoch;
    const read = (ytext: Y.Text) => ({ text: ytext.toJSON(), own: this.ownTyping(roomId, oldRelativePath, ytext) });
    const live = session && Y.encodeStateVector(session.doc).length > EMPTY_STATE_VECTOR.length ? read(session.ytext) : undefined;
    const { text, own } = live ?? (epoch === undefined ? undefined : await this.readSaved(roomId, oldRelativePath, epoch, read)) ?? {};
    const diskText = await this.deps.readDiskText(roomId, relativePath);
    if (text !== undefined && own && diskText !== null && diskText !== text) {
      const unedited = diskText === session?.baseText || await this.isTrackedText(roomId, oldRelativePath, diskText);
      const written = unedited && await this.deps.writeDiskTextIfUnchanged?.(roomId, relativePath, diskText, text);
      // An edit made on top of the document's own text already includes it.
      if (!written && await textSha256(text) !== this.deps.documentFileHash?.(roomId, oldRelativePath) && !addsNothingTo(diskText, text, { typed: { text: own } })) {
        if (!this.deps.preserveRecoveredText) throw new Error("Cannot keep the text of the renamed note.");
        await this.deps.preserveRecoveredText(roomId, relativePath, text, null);
      }
    }
    await this.forgetLocalDelete(roomId, oldRelativePath);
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
    this.snapshotNames.delete(roomId);
    for (const keys of [this.replacedKeys, this.missingKeys, this.doubtedKeys]) {
      for (const key of [...keys]) if (key.startsWith(`${roomId}\0`)) keys.delete(key);
    }
    const kept = new Set(keepPaths.map((path) => sessionKey(roomId, path)));
    const materializing: Array<Promise<void>> = [];
    for (const session of this.sessions.values()) {
      if (session.roomId === roomId) {
        const writingFile = kept.has(sessionKey(roomId, session.relativePath)) ? this.materializeBeforeRetiring(session) : undefined;
        if (writingFile) materializing.push(writingFile);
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
          await this.deps.docStore.save(roomId, session.relativePath, session.epoch, Y.encodeStateAsUpdate(session.doc), true, session.unproven ? undefined : session.fileId);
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
          this.knownFileIds.delete(key);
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
    const materializing: Array<Promise<void>> = [];
    const snapshots = [...this.sessions.values()].map((session) => {
      const writingFile = this.materializeBeforeRetiring(session);
      if (writingFile) materializing.push(writingFile);
      this.deps.onSessionRetiring?.(session.roomId, session.relativePath);
      this.cancelSessionTimers(session);
      return { session, writingFile, revision: session.revision, state: Y.encodeStateAsUpdate(session.doc), retainPriorEpochs: this.isPathBlocked(session.roomId, session.relativePath) };
    });
    const writing = Promise.all([...rooms].map((roomId) => this.withCacheAccess(roomId, async () => {
      for (const snapshot of snapshots.filter(({ session }) => session.roomId === roomId)) {
        const { session } = snapshot;
        if (this.sessions.get(sessionKey(roomId, session.relativePath)) !== session) continue;
        let savedLatestRevision: boolean;
        do {
          await this.deps.docStore.save(roomId, session.relativePath, session.epoch, snapshot.state, snapshot.retainPriorEpochs, session.unproven ? undefined : session.fileId);
          savedLatestRevision = session.revision === snapshot.revision;
          if (!savedLatestRevision) {
            snapshot.revision = session.revision;
            snapshot.state = Y.encodeStateAsUpdate(session.doc);
          }
        } while (!savedLatestRevision);
        session.savedRevision = snapshot.revision;
        await snapshot.writingFile;
        await this.reportDocumentSaved(session);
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
        this.knownFileIds.set(key, { epoch: message.epoch, fileId: message.documentId });
        this.pendingCreate.delete(message.requestId);
        // `adopted` decides whether the local disk copy is this document's only content (created now)
        // or a duplicate of what the server already holds - see openSession's seeding branch.
        pending.resolve({
          epoch: message.epoch, relativePath: message.relativePath, documentCreatedNow: message.adopted !== true, fileId: message.documentId,
          ...(message.baseline && { baseline: { ...message.baseline, fileId: message.documentId } })
        });
        return;
      }
      case "crdt_rejected": {
        const pendingDocument = message.requestId ? this.pendingDocuments.get(message.requestId) : undefined;
        if (pendingDocument) {
          this.pendingDocuments.delete(message.requestId!);
          pendingDocument.resolve(undefined);
          return;
        }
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
        // silently stranded forever. A teammate may just have renamed or deleted the note, with the
        // message about it still on its way, so the document waits for that or for a fresh snapshot.
        if (!pendingCreateEntry && !pendingRenameEntry && (message.code === "NOT_FOUND" || message.code === "FILE_DELETED")) {
          this.holdMissingDocument(message.roomId, message.relativePath);
          return;
        }
        const target = this.sessions.get(sessionKey(message.roomId, message.relativePath));
        if (REFUSED_TEXT_CODES.has(message.code) && !pendingCreateEntry && !pendingRenameEntry && target?.sentSinceConnect) {
          // Which of the sent updates were refused is not known.
          this.setUnsent(target, true);
          target.hasGap = true;
          this.deps.onTextRefused?.(message.roomId, message.relativePath, message.code, message.message);
        }
        const refusedKey = message.requestId ? this.pendingHandshake.get(message.requestId) : undefined;
        if (refusedKey === undefined) return;
        this.pendingHandshake.delete(message.requestId!);
        const refused = this.sessions.get(refusedKey);
        if (!refused) return;
        // A new note in a folder that this user may write to but not read. Its first text only goes out with an answer.
        if (message.code === "PERMISSION_DENIED" && refused.createdHere && refused.unsent && !refused.unproven) this.sendWholeDocument(refused);
        refused.resolveInitialSync(false);
        return;
      }
      case "crdt_renamed": {
        const pending = this.pendingRename.get(message.requestId);
        if (pending) {
          this.pendingRename.delete(message.requestId);
          // `message.relativePath` is the path the rename actually landed on, which differs from the
          // requested one when that name was already held by another live document.
          // Asked here, because a message that follows can be about the next note under the old name.
          pending.resolve({ epoch: message.epoch, relativePath: message.relativePath, noteLeft: pending.isSourceKnown?.() === false });
        }
        return;
      }
      case "remote_crdt_rename": {
        // Not known here for a note whose delete under the old name is still on its way. It moves along with the rename.
        if (message.fileIdentity) this.knownFileIds.set(sessionKey(message.roomId, message.oldRelativePath), message.fileIdentity);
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
        const pendingDocument = this.pendingDocuments.get(message.requestId);
        if (pendingDocument) {
          this.pendingDocuments.delete(message.requestId);
          pendingDocument.resolve(fromBase64(message.update));
          return;
        }
        const key = this.pendingHandshake.get(message.requestId);
        if (!key) return; // Not an answer to a request we're tracking (late/duplicate) - ignore.
        this.pendingHandshake.delete(message.requestId);
        const session = this.sessions.get(key);
        // Asked before the note left this name: the answer can be about the next note there.
        if (!session || session.unblockReconcile || session.epoch !== message.epoch || this.isHeldForSnapshot(session.roomId, session.relativePath)) return;
        const relayUpdate = fromBase64(message.update);
        if (session.unproven) {
          // A note that this device created can still be empty on the relay, with its first text only here.
          const isEmpty = Y.parseUpdateMeta(relayUpdate).to.size === 0;
          if (isEmpty && !session.createdHere && !this.snapshotNames.has(session.roomId)) {
            // Only the snapshot tells whether it is this note. The handshake starts again after it.
            session.handshakeStarted = false;
            return;
          }
          const identity = this.deps.noteIdentity?.(session.roomId, session.relativePath);
          const isStillEmpty = isEmpty && !session.unidentifiedCache && (session.createdHere === true || (!this.doubtedKeys.has(key) && identity !== undefined &&
            this.snapshotNames.get(session.roomId)?.byIdentity.get(identityKey(identity)) === key));
          if (!isStillEmpty && !(isEmpty && session.ytext.length === 0) && !sharesHistory(session.doc, relayUpdate)) {
            try {
              await this.leaveForeignNote(session, relayUpdate);
            } catch (error) {
              this.retryHandshake(session, error instanceof Error ? error : new Error(String(error)));
            }
            return;
          }
          session.unproven = false;
          if (session.unidentifiedCache) {
            session.unidentifiedCache = false;
            this.schedulePersist(session);
          }
          // The document may have moved on from its file while it was not allowed to write. An edit in the file is
          // then of the older text, and compared with the document it would delete the rest.
          this.materializeIfBehind(session);
        }
        try {
          if (session.unsettled || isFileUnread(session)) {
            if (!await this.settleFile(session, relayUpdate)) return;
          } else {
            Y.applyUpdate(session.doc, relayUpdate, REMOTE_ORIGIN);
          }
          // Post-handshake reconcile: an edit saved to the file meanwhile enters the document. A bound editor is the live source of truth, however:
          // Obsidian's autosave is allowed to lag behind its CM6/Y.Doc content, so reconciling that
          // stale disk snapshot here would emit a real local delete and clear the editor/server.
          if (!session.boundToEditor) {
            rememberIncluded(session, session.settledDiskText);
            if (await this.deps.beforeMaterializingEditor?.(session)) {
              // The waiting editor takes the merged document directly after initialSync. Giving
              // Obsidian a disk change first would merge its outstanding typing into the tab again.
              session.diskText = session.settledDiskText ?? session.diskText;
              session.settledDiskText = undefined;
              this.materializeIfBehind(session);
            } else {
              await this.adoptSettledDisk(session);
              await this.reconcileAgainstDisk(session, session.roomId, session.relativePath);
            }
          }
        } catch (error) {
          this.retryHandshake(session, error instanceof Error ? error : new Error(String(error)));
          return;
        }
        session.synced = true;
        this.doubtedKeys.delete(key);
        session.resolveInitialSync(true);
        // The document may have been saved before it synced, and may not be saved again before the plugin stops.
        if (session.savedRevision !== undefined && session.baseRevision !== undefined && session.savedRevision >= session.baseRevision) void this.reportDocumentSaved(session);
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
        if (!session || session.unproven || session.unsettled || session.epoch !== message.epoch || this.isHeldForSnapshot(session.roomId, session.relativePath)) return;
        const remoteSv = fromBase64(message.stateVector);
        const diff = this.encodeForRelay(session, remoteSv);
        if (this.rejectLargeUpdate(session, diff)) return;
        const sent = this.deps.send({
          type: "crdt_sync_step2",
          requestId: this.createRequestId(),
          roomId: session.roomId,
          relativePath: session.relativePath,
          epoch: session.epoch,
          update: toBase64(diff)
        });
        // Text from before this document was opened, such as an edit saved by the last run, is not marked as unsent.
        if (sent !== false && (session.unsent || !includes(Y.decodeStateVector(remoteSv), Y.decodeStateVector(Y.encodeStateVector(session.doc))))) {
          this.setUnsent(session, false);
          session.sentSinceConnect = true;
        }
        if (sent !== false) session.hasGap = false;
        return;
      }
      case "remote_crdt_update": {
        const key = sessionKey(message.roomId, message.relativePath);
        const session = this.sessions.get(key);
        // Without a handshake on this connection the document can be of another note, one that a queued operation has
        // yet to move away. A handshake started later brings this update.
        if (session && (session.epoch !== message.epoch || !session.handshakeStarted)) return;
        if (session?.unsettled && !session.unproven && !this.isHeldForSnapshot(message.roomId, message.relativePath)) {
          (session.heldUpdates ??= []).push(fromBase64(message.update));
          return;
        }
        // Either way the handshake that follows brings this update.
        if (session && (session.unblockReconcile || this.isAwaitingVerification(message.roomId, message.relativePath))) return;
        if (!session) {
          // A read-only editor keeps its local draft separate. The relay's materialized file still arrives.
          if (this.deps.isReadOnly?.(message.roomId, message.relativePath)) return;
          // Under a name that a queued operation holds, the saved document can be of another note than this update.
          if (this.deps.isLocalDeletePending?.(message.roomId, message.relativePath) ||
              this.deps.isPathProtectedByJournal?.(message.roomId, message.relativePath)) return;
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
                !this.isHeldForSnapshot(message.roomId, message.relativePath) &&
                opened.epoch === message.epoch
              ) {
                Y.applyUpdate(opened.doc, update, REMOTE_ORIGIN);
              }
            })
            .catch(() => undefined);
          return;
        }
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
      const identity = this.knownFileIds.get(key);
      return { epoch: known, relativePath: this.knownPaths.get(key) ?? relativePath, documentCreatedNow: false,
        ...(identity?.epoch === known && { fileId: identity.fileId }) };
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

  /** This device's delete got through. A snapshot from before it can have named the note again, and a new note under
   *  this name must not be taken for that one. */
  forgetKnownDocument(roomId: string, relativePath: string): void {
    const key = sessionKey(roomId, relativePath);
    if (this.sessions.has(key)) return;
    this.knownEpoch.delete(key);
    this.knownPaths.delete(key);
    this.knownFileIds.delete(key);
  }

  /**
   * Forgets all local CRDT state for (roomId, relativePath) after a *local* delete (contract 1.5:
   * delete bumps the server's epoch for this path). Without this, a delete immediately followed by
   * a local recreate at the same path would hit `ensureSession`'s fast path with the stale
   * pre-delete epoch/session still resident - binding the "new" note's editor to the old document's
   * content until a subsequent stale-epoch rejection from the server eventually cleans it up. This
   * closes that window proactively instead of relying on a round trip to the server to notice.
   *
   * A document that was not opened since the app started has no known epoch, but it must go too: another note can
   * take the name with the same epoch and would open with the deleted note's text. Its epoch is then `savedEpoch`,
   * or the tracked one.
   */
  async forgetLocalDelete(roomId: string, relativePath: string, savedEpoch?: number): Promise<void> {
    const key = sessionKey(roomId, relativePath);
    this.invalidateOpen(key);
    this.replacedKeys.delete(key);
    this.missingKeys.delete(key);
    this.doubtedKeys.delete(key);
    const existing = this.sessions.get(key);
    const oldEpoch = existing?.epoch ?? this.knownEpoch.get(key) ?? savedEpoch ?? this.deps.noteIdentity?.(roomId, relativePath)?.epoch;
    const reported = existing && this.reportSharedText(existing, true);
    if (existing) {
      this.setUnsent(existing, false);
      this.teardownSession(existing);
      this.sessions.delete(key);
    }
    this.knownEpoch.delete(key);
    this.knownPaths.delete(key);
    this.knownFileIds.delete(key);
    await reported;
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
    const preserve = async (text: string): Promise<boolean> => {
      if (text === replacement || preserved.has(text)) return true;
      if (!this.deps.preserveRecoveredText) return false;
      await this.deps.preserveRecoveredText(roomId, relativePath, text, null);
      preserved.add(text);
      return true;
    };
    if (session.changingDiskText !== undefined) {
      // Some program writes the file again and again. Copies are made once it has stopped, not of every version.
      const diskText = await this.deps.readDiskText(roomId, relativePath);
      const isStill = diskText === session.changingDiskText;
      session.changingDiskText = isStill ? undefined : diskText;
      if (!isStill) throw new Error("The file still changes while another note takes its place.");
    }
    let lastDiskText: string | null = null;
    for (let attempt = 0; attempt < MAX_RECONCILE_ATTEMPTS; attempt++) {
      const revision = session.revision;
      const unsentText = session.unsent ? session.ytext.toJSON() : replacement;
      if (unsentText !== replacement && !this.deps.preserveRecoveredText) return;
      if (unsentText !== replacement && !session.copiedForOtherNote) {
        // The room can go away while the file is held, so the first try makes a copy at once.
        await preserve(unsentText);
        session.copiedForOtherNote = true;
      }
      const diskText = lastDiskText = await this.deps.readDiskText(roomId, relativePath);
      if (diskText !== null && !await this.isTrackedText(roomId, relativePath, diskText) && !await preserve(diskText)) return;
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
      // What was typed since the first try is copied only now, or every try would leave a copy while another program
      // holds the file. The tab may already show the other note, so the text is remembered until it has its copy.
      const replaced = session.replacedTexts ??= new Set();
      if (unsentText !== replacement) replaced.add(unsentText);
      for (const text of replaced) {
        await preserve(text);
        replaced.delete(text);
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
    session.changingDiskText = lastDiskText;
    throw new Error("The file kept changing while another note took its place.");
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
    } else if (existing) {
      // The snapshot that this document was opened against left the new note's download to it.
      this.deps.requestSnapshot?.(roomId);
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
    for (const [requestId, pending] of this.pendingDocuments) {
      if (pending.key !== key) continue;
      this.pendingDocuments.delete(requestId);
      // Not a refusal: the relay has carried out the rename that this request is about.
      pending.reject(new Error("The note changed while its rename was checked."));
    }
  }

  private invalidateRoomOpens(roomId: string): void {
    for (const [requestId, pending] of this.pendingRename) {
      if (pending.roomId !== roomId) continue;
      this.pendingRename.delete(requestId);
      pending.reject(new CrdtRejectedError("SESSION_INVALIDATED", "The room was unmounted before the rename was answered."));
    }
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

  /** Another program can hold the file for a moment. Whoever waits for this note goes on without it. */
  private retryHandshake(session: CrdtSession, error: Error): void {
    console.error(`Vault Rooms: couldn't compare "${session.relativePath}" with the room. It will be tried again.`, error);
    for (const fail of session.handshakeFailed ?? []) fail(error);
    session.handshakeFailures = (session.handshakeFailures ?? 0) + 1;
    this.schedule(() => {
      // A document that synced on an earlier connection can still have to prove whose it is.
      if ((!session.synced || session.unproven) && this.sessions.get(sessionKey(session.roomId, session.relativePath)) === session) this.startHandshake(session);
    }, Math.min(MATERIALIZE_DEBOUNCE_MS * 2 ** session.handshakeFailures, MAX_WRITE_RETRY_MS));
  }

  private startHandshake(session: CrdtSession): void {
    if (this.isHeldForSnapshot(session.roomId, session.relativePath)) return;
    if (this.disposed || session.unblockReconcile || this.roomDisposals.has(session.roomId) || this.isPathBlocked(session.roomId, session.relativePath)) return;
    session.handshakeStarted = true;
    const requestId = this.createRequestId();
    this.pendingHandshake.set(requestId, sessionKey(session.roomId, session.relativePath));
    this.deps.send({
      type: "crdt_sync_step1",
      requestId,
      roomId: session.roomId,
      relativePath: session.relativePath,
      epoch: session.epoch,
      // Proving the identity and settling the file both require the relay's complete document.
      stateVector: toBase64(session.unproven || session.unsettled || isFileUnread(session) ? EMPTY_STATE_VECTOR : Y.encodeStateVector(session.doc))
    });
  }

  private sendWholeDocument(session: CrdtSession): void {
    const { roomId, relativePath, epoch } = session;
    const update = this.encodeForRelay(session);
    if (this.rejectLargeUpdate(session, update)) return;
    const sent = this.deps.send({
      type: "crdt_update", requestId: this.createRequestId(), roomId, relativePath, epoch, update: toBase64(update)
    });
    if (sent === false) return;
    this.setUnsent(session, false);
    session.sentSinceConnect = true;
    session.hasGap = false;
  }

  /** The document keeps deleted text for undo, which can make it too large to send. A copy drops that text and is still
   *  the same note with the same history. */
  private encodeForRelay(session: CrdtSession, remoteState?: Uint8Array): Uint8Array {
    const update = Y.encodeStateAsUpdate(session.doc, remoteState);
    if (update.byteLength <= MAX_CRDT_DOCUMENT_BYTES) return update;
    const copy = new Y.Doc();
    try {
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(session.doc));
      return Y.encodeStateAsUpdate(copy, remoteState);
    } finally {
      copy.destroy();
    }
  }

  private scheduleResend(session: CrdtSession): void {
    this.setUnsent(session, true);
    if (session.resendScheduled) return;
    session.resendScheduled = true;
    this.schedule(() => {
      session.resendScheduled = false;
      const { roomId, relativePath } = session;
      if (!session.hasGap || !session.synced || session.unproven || session.unsettled || this.disposed || this.roomDisposals.has(roomId) ||
          this.sessions.get(sessionKey(roomId, relativePath)) !== session || this.isPathBlocked(roomId, relativePath) ||
          this.isAwaitingVerification(roomId, relativePath) || this.isHeldForSnapshot(roomId, relativePath)) return;
      this.sendWholeDocument(session);
    }, RESEND_DELAY_MS);
  }

  private rejectLargeUpdate(session: CrdtSession, update: Uint8Array): boolean {
    if (update.byteLength <= MAX_CRDT_DOCUMENT_BYTES) return false;
    session.hasGap = true;
    this.setUnsent(session, true);
    this.deps.onTextRefused?.(session.roomId, session.relativePath, "FILE_TOO_LARGE", "This live note exceeds the document size limit.");
    return true;
  }

  private schedulePersist(session: CrdtSession, justSaved = false): void {
    const key = sessionKey(session.roomId, session.relativePath);
    if (this.disposed || this.roomDisposals.has(session.roomId) || this.recoveringCollisionKeys.has(key)) return;
    const existingTimer = this.persistTimers.get(key);
    const now = Date.now();
    if (existingTimer === undefined) session.unsavedSince = now;
    else this.cancel(existingTimer);
    const delay = justSaved ? 0 : Math.min(PERSIST_DEBOUNCE_MS, Math.max(0, (session.unsavedSince ?? now) + PERSIST_MAX_WAIT_MS - now));
    const timer = this.schedule(() => {
      this.persistTimers.delete(key);
      if (this.disposed || this.roomDisposals.has(session.roomId) || this.recoveringCollisionKeys.has(key) || this.sessions.get(key) !== session) return;
      const state = Y.encodeStateAsUpdate(session.doc);
      const { relativePath, revision } = session;
      const retainPriorEpochs = this.isPathBlocked(session.roomId, relativePath);
      const fileId = session.unproven ? undefined : session.fileId;
      const writing = this.withCacheAccess(session.roomId, () => this.deps.docStore.save(session.roomId, relativePath, session.epoch, state, retainPriorEpochs || this.isPathBlocked(session.roomId, relativePath), fileId));
      void writing.then(() => {
        session.savedRevision = Math.max(session.savedRevision ?? 0, revision);
        if (this.sessions.get(key) === session) return this.reportDocumentSaved(session);
      }).catch((error: unknown) => { console.error(`Vault Rooms: failed to persist CRDT document "${relativePath}"`, error); });
    }, delay);
    this.persistTimers.set(key, timer);
  }

  /** Writes text that waits for the materialize timer. A document saved without it is newer than its file, and the
   *  next start would read the missing text as deleted by this device. Call before cancelling the timers. */
  private materializeBeforeRetiring(session: CrdtSession): Promise<void> | undefined {
    const { roomId, relativePath } = session;
    if (session.boundToEditor || session.unblockReconcile || this.isPathBlocked(roomId, relativePath) || this.isFileAway(session) ||
        !this.materializeTimers.has(sessionKey(roomId, relativePath))) return undefined;
    return this.writeDocumentText(session, () => true).catch((error: unknown) => {
      console.error(`Vault Rooms: failed to write the last changes of "${relativePath}"`, error);
    });
  }

  /** Writes the document's text to its file, after a write that is still running. A write that fails is tried again. */
  private writeDocumentText(session: CrdtSession, isCurrent: () => boolean): Promise<void> {
    const previous = session.diskWrite;
    const write = (async () => {
      if (previous) await previous.catch(() => undefined);
      // `rekeyLocalState` writes the text once the file is where the document is.
      if (this.isFileAway(session)) return;
      const known = session.diskText;
      const text = session.ytext.toJSON();
      const { revision } = session;
      session.diskText = text;
      let written = false;
      try {
        written = await this.replaceDiskText(session, text, known, isCurrent);
        session.writeFailures = 0;
      } catch (error) {
        session.writeFailures = (session.writeFailures ?? 0) + 1;
        throw error;
      } finally {
        // The file still lacks this text; read as an edit, it would delete it from the document.
        if (!written && session.diskText === text) {
          session.diskText = known;
          if (!session.boundToEditor && this.sessions.get(sessionKey(session.roomId, session.relativePath)) === session) this.scheduleMaterialize(session, Math.min(MATERIALIZE_DEBOUNCE_MS * 2 ** (session.writeFailures ?? 0), MAX_WRITE_RETRY_MS));
        }
      }
      if (!written) return;
      setBaseText(session, text);
      session.baseRevision = revision;
      if ((session.savedRevision ?? -1) >= revision) await this.reportDocumentSaved(session);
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
    while (writeDiskTextIfUnchanged && preserveRecoveredText) {
      if (expected !== undefined && await writeDiskTextIfUnchanged(roomId, relativePath, expected, text)) return true;
      if (!isCurrent()) return false;
      const diskText = await this.deps.readDiskText(roomId, relativePath);
      if (!isCurrent()) return false;
      if (diskText === text) return true;
      // Missing, or refused although nothing changed it: only the plain write below can tell.
      if (diskText === null || (diskText === expected && refused)) break;
      refused = diskText === expected;
      if (!refused && diskText !== session.closedEditorText && diskText !== session.baseText &&
          !(expected === undefined && await this.isTrackedText(roomId, relativePath, diskText))) {
        await preserveRecoveredText(roomId, relativePath, diskText, null);
      }
      if (!isCurrent()) return false;
      expected = diskText;
    }
    await this.deps.writeDiskText(roomId, relativePath, text);
    return true;
  }

  private async reportDocumentSaved(session: CrdtSession): Promise<void> {
    const isSettled = () => session.synced && !session.unproven && !session.unsettled && session.settledDiskText === undefined &&
      !this.isPathBlocked(session.roomId, session.relativePath);
    if (!isSettled()) return;
    const { baseText } = session;
    const includesBase = baseText !== undefined && (session.savedRevision ?? -1) >= (session.baseRevision ?? 0);
    const fileSha256 = includesBase ? await textSha256(baseText) : undefined;
    if (includesBase && (session.baseText !== baseText || !isSettled())) return;
    this.deps.onDocumentSaved?.(session.roomId, session.relativePath, fileSha256);
  }

  /** Writes the document's text soon, if the file is known to be without it. */
  private materializeIfBehind(session: CrdtSession): void {
    if (!session.boundToEditor && session.diskText !== session.ytext.toJSON()) this.scheduleMaterialize(session);
  }

  private scheduleMaterialize(session: CrdtSession, delayMs = MATERIALIZE_DEBOUNCE_MS): void {
    if (this.disposed || session.unblockReconcile || session.unproven || session.unsettled || session.settledDiskText !== undefined || isFileUnread(session) ||
        this.roomDisposals.has(session.roomId)) return;
    const key = sessionKey(session.roomId, session.relativePath);
    const existingTimer = this.materializeTimers.get(key);
    if (existingTimer !== undefined) {
      this.cancel(existingTimer);
    }
    const timer = this.schedule(() => {
      this.materializeTimers.delete(key);
      if (this.disposed || session.unblockReconcile || this.roomDisposals.has(session.roomId) || this.isPathBlocked(session.roomId, session.relativePath) ||
          this.sessions.get(key) !== session || session.boundToEditor || session.unproven || session.unsettled || session.settledDiskText !== undefined) return;
      const { relativePath } = session;
      this.writeDocumentText(session, () => this.ownsDisk(session, relativePath)).catch((error: unknown) => {
        console.error(`Vault Rooms: failed to write "${relativePath}"`, error);
      });
    }, delayMs);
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
        session.boundToEditor || session.unproven || session.unsettled || session.settledDiskText !== undefined) {
      return;
    }
    const { relativePath } = session;
    await this.writeDocumentText(session, () => this.ownsDisk(session, relativePath));
  }

  private ownsDisk(session: CrdtSession, relativePath: string): boolean {
    return !this.disposed && !session.boundToEditor && session.relativePath === relativePath && !this.isFileAway(session) && !this.isPathBlocked(session.roomId, relativePath) &&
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
