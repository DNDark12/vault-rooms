import {
  assertPortablePath, canonicalBase64Sha256, EXECUTABLE_FILE_EXTENSIONS, isBlockedFileType, isCrdtEligiblePath, isEligibleBinaryPath,
  normalizeBlockedFileExtensions, pathMatches, portablePathKey, type FileIdentity, type ListFilesResponse
} from "@vault-rooms/protocol";
import type { RawRevisionRead, RoomSummary } from "./apiClient.js";
import { isTransportFailure } from "./errorMessages.js";
import type { RawBinaryCapability } from "./rawBinaryCapability.js";

export type VaultChangeEvent = { type: "create" | "modify" | "delete"; path: string } |
  /** `contents`: for a folder, the old paths of everything inside it. Each of those is reported too, after the folder. */
  { type: "rename"; path: string; oldPath: string; contents?: string[] };

/** A file's content in the form the vault stores it: a string for text, the original bytes for binary. */
export type FileContent = { text: string } | { bytes: Uint8Array };

export interface VaultAdapter {
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  writeTextIfUnchanged?(path: string, expected: string, replacement: string): Promise<boolean>;
  /** Byte-accurate read for images/PDFs - `read()` decodes as UTF-8 text and corrupts these. */
  readBinary(path: string): Promise<ArrayBuffer>;
  /** Text read that rejects a file which is not UTF-8 instead of decoding it with replacement
   *  characters. Used for text about to be pushed; adapters without it fall back to `read()`. */
  readStrictUtf8?(path: string): Promise<string>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  delete(path: string): Promise<void>;
  /** Moves a file in place. */
  /** Never replaces a file. `isCurrent` is asked right before the move. Returns false when nothing was moved. */
  rename(oldPath: string, newPath: string, isCurrent?: () => boolean): Promise<boolean>;
  /** Move the current file to a local conflict copy, then create the survivor exclusively.
   * Recovery must never overwrite content read before an asynchronous preservation/download. */
  recoverFile?(path: string, conflictCopyPath: string, replacement?: FileContent): Promise<void>;
  trashRecoveredFile?(path: string): Promise<void>;
  /** Explicit local repair bypasses portable alias lookup only for the selected exact file. */
  renameExact?(oldPath: string, newPath: string): Promise<void | (() => Promise<void>)>;
  /** Overwrites a file in place, unless it no longer holds `expected`. */
  writeBinaryIfUnchanged?(path: string, expected: Uint8Array, replacement: Uint8Array): Promise<boolean>;
  /** Scoped synchronous tree discovery, including empty aliased folders. */
  pathCollisions?(prefix: string): Array<{ key: string; paths: string[] }>;
  isFolderExact?(path: string): boolean;
  fileCreationTime?(path: string): number | undefined;
  exists(path: string): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
  /** Returns an unsubscribe function - callers are responsible for calling it once they no longer
   *  need this particular registration (e.g. a room was unmounted), otherwise the listener stays
   *  registered for the plugin's whole lifetime. */
  onChange(cb: (event: VaultChangeEvent) => void): () => void;
}

export type RemoteFileContent = {
  relativePath: string;
  version: number;
  /** The relay's recorded hash. For binary it covers the base64 text, never the raw bytes. */
  sha256: string;
  fileIdentity?: FileIdentity;
} & ({ content: string; contentEncoding?: "utf8" | "base64" } | { bytes: Uint8Array });

/** Raw transfer of binary files over HTTP. Use it only while `capability.httpEnabled()` says the relay supports it. */
export type RawBinaryFileApi = {
  capability: RawBinaryCapability;
  readFileRawRevision(roomId: string, relativePath: string, ifVersion: number): Promise<RawRevisionRead>;
  writeFileRawBytes(roomId: string, relativePath: string, baseVersion: number, bytes: Uint8Array): Promise<{ ok: true; relativePath: string; version: number; sha256: string }>;
  /** Also records in `capability` what the relay says it supports. */
  listFiles(roomId: string): Promise<ListFilesResponse>;
};

/** What the relay has to check before it deletes. `byHistory`: this device does not know the note's identity, so the relay
 *  compares the version with the note's own history. */
export type FileDeleteGuard = { expectedHashes?: readonly string[] } & ({ identity?: FileIdentity; byHistory?: never } | { byHistory: true });

export type RelayFileApi = {
  readFile(
    roomId: string,
    relativePath: string
  ): Promise<RemoteFileContent>;
  writeFile(roomId: string, relativePath: string, baseVersion: number, content: string): Promise<{ ok: true; relativePath: string; version: number; sha256: string }>;
  deleteFile(roomId: string, relativePath: string, baseVersion: number, guard?: FileDeleteGuard): Promise<{ ok: true; relativePath: string; version: number; deletedSha256?: string }>;
  rawBinary?: RawBinaryFileApi;
};

export type MountedFileState = {
  serverVersion: number;
  /** Identity of the applied server note. Keep it unchanged while a local delete is pending. */
  fileIdentity?: FileIdentity;
  serverSha256: string | null;
  /** Content hash of the deleted revision, or the last known revision on older relays. */
  deletedSha256?: string;
  localSha256: string | null;
  /** Creation time of the disk file that held the shared note. */
  localFileCreatedAt?: number;
  /** The `localSha256` in place when the live document took over this file. While the two match, the saved
   *  document is newer than the hash, which only a scan updates. A whole-file write changes the hash. */
  documentSinceSha256?: string;
  /** Hash of the last file text that the saved document is known to include. A file that still matches it holds no
   *  edit, even when the document has moved on since. A whole-file write starts the tracking anew without it. */
  documentFileSha256?: string;
  /** Hash of the last version announced by the relay while this device had the note's document open and up to date. */
  seenSha256?: string;
  /** Hash of the last text of the note's document that the relay had been sent, before what was typed here since. */
  sharedSha256?: string;
  /** The Yjs client id that this device last typed in the note as. Text of it on the relay was typed here. */
  typedAs?: number;
  dirty: boolean;
  /** True while a local delete of this path is pushed/retried but hasn't yet been confirmed by
   *  the server - the discriminator that lets the retry driver (see pushCoordinator.ts) tell "this
   *  path needs a pending EDIT re-pushed" (dirty) apart from "this path needs a pending DELETE
   *  re-pushed" (localDeleted). Optional/additive so settings saved before this field existed load
   *  unaffected (treated as "no pending delete"). */
  localDeleted?: boolean;
  /** The pending delete was sent and no answer came back, so the relay may have carried it out. */
  deleteSent?: true;
  /** Hashes known here when the device decided to delete the note. */
  deleteExpectedHashes?: string[];
  /** Durable CAS case-only rename intent; delete the old name before creating this spelling. */
  renamedToRelativePath?: string;
  /** A teammate renamed the note while another program held its file. The note is already here under its new name, and
   *  this file is removed as soon as that is possible. */
  leftBehind?: true;
  /** The relay refused this edit because it deleted the file. Apply its tombstone before another upload. */
  awaitingRemoteDelete?: true;
  /** Set when the last push attempt for this path failed with a terminal (non-retryable) error,
   *  e.g. FILE_TOO_LARGE or INVALID_PATH - see pushCoordinator.ts's isTerminalSyncError. Retrying a
   *  terminal error can never succeed without the user changing something, so the retry driver
   *  skips paths with this set instead of retrying forever; persisted so the failure survives a
   *  restart as a durable (if not yet surfaced in the UI) indicator. Cleared on the next successful
   *  push attempt for this path. */
  syncError?: string;
};

/**
 * A delete after an acknowledged operation that waits instead of guessing which document it targets.
 * `relay-upgrade`: the relay cannot check the operation receipt yet. `unverifiable`: the receipt
 * predates file IDs, so only removing the remote file (or recreating the local one) settles it.
 */
export type HeldJournalDelete = { reason: "relay-upgrade" | "unverifiable"; relativePath: string };
export type AssignedCreatePath = { relativePath: string; sha256: string; identity: FileIdentity };

/** `acknowledgedFor` is set once the relay has carried the operation out. It is the name that was asked for, which the
 *  relay's receipt names too; `relativePath` is the name that the note got. What is left is to bring the text together,
 *  so the operation is not sent again. */
export type PendingCrdtOperation =
  | {
      operationId: string;
      kind: "create";
      relativePath: string;
      queuedAt: string;
      attemptedAt?: string;
      acknowledgedFor?: string;
      deleteAfterAck?: true;
      deleteExpectedHashes?: string[];
      heldDelete?: HeldJournalDelete;
      /** Legacy journal entries only. Preserve this flag on replay because the receipt hash includes it. */
      adoptIfExists?: true;
      /** Saved before moving the local file to a name assigned by the relay. */
      assignedFile?: AssignedCreatePath;
    }
  | {
      operationId: string;
      kind: "rename";
      oldRelativePath: string;
      relativePath: string;
      queuedAt: string;
      attemptedAt?: string;
      acknowledgedFor?: string;
      deleteAfterAck?: true;
      deleteExpectedHashes?: string[];
      heldDelete?: HeldJournalDelete;
      /** Identity of the source when this move was queued, even if another note later takes its name. */
      sourceIdentity?: FileIdentity;
      /** The free name that the plugin picked for a new note, whose assigned name another file has here. The relay's note
       *  is still without any text then: all of it is in the file. */
      generatedName?: string;
    };

/** Backfill an older client's tracking only when the relay confirms the exact synced version. */
export function rememberSyncedFileIdentity(
  state: MountedFileState | undefined,
  remote: { version: number; sha256: string | null; fileIdentity?: FileIdentity }
): boolean {
  if (!state || state.localDeleted || state.fileIdentity || state.serverSha256 === null ||
      state.serverVersion !== remote.version || state.serverSha256 !== remote.sha256 || !remote.fileIdentity) return false;
  state.fileIdentity = remote.fileIdentity;
  return true;
}

/** Records the Yjs client id that this device types in the note as. Returns false for a note without tracking. */
export function markTyped(state: MountedFileState | undefined, clientId: number): boolean {
  if (!state) return false;
  state.typedAs = clientId;
  return true;
}

/** Call when a live note's synced document was saved, with the hash of the last file text it includes, if known.
 *  Returns true when the tracking changed. */
export function markDocumentSaved(room: MountedRoomState, relativePath: string, fileSha256?: string): boolean {
  const state = getMountedFileEntry(room, relativePath)?.[1];
  if (!state || state.serverSha256 === null) return false;
  const key = portablePathKey(relativePath);
  const isUnsent = room.unsentCrdtTextPaths?.some((path) => portablePathKey(path) === key);
  let changed = markTextShared(room, relativePath, isUnsent ? state.sharedSha256 ?? state.documentFileSha256 : fileSha256);
  if (state.localSha256 && state.documentSinceSha256 !== state.localSha256) {
    state.documentSinceSha256 = state.localSha256;
    changed = true;
  }
  if (fileSha256 && state.documentFileSha256 !== fileSha256) {
    state.documentFileSha256 = fileSha256;
    changed = true;
  }
  return changed;
}

/** The relay was sent the text with this hash. When that is not certain, it only counts while no other text is known.
 *  `isDeleted`: it is the last text of a deleted note. Returns true when the tracking changed. */
export function markTextShared(room: MountedRoomState, relativePath: string, sha256: string | undefined, isCertain = true, isDeleted = false): boolean {
  const state = getMountedFileEntry(room, relativePath)?.[1];
  if (!state || !sha256) return false;
  let changed = false;
  if (isDeleted && state.documentFileSha256 !== sha256) {
    state.documentFileSha256 = sha256;
    changed = true;
  }
  if (state.sharedSha256 !== sha256 && (isCertain || !state.sharedSha256)) {
    state.sharedSha256 = sha256;
    changed = true;
  }
  return changed;
}

/** True when the file was last written through its saved document, so that document is the base of a disk edit. */
export function documentFollowsFile(state: MountedFileState | undefined): boolean {
  return Boolean(state?.localSha256) && state!.documentSinceSha256 === state!.localSha256;
}

/** Both snapshots and remounts must leave structural operations to the durable journal. */
export function isJournalPathProtected(room: Pick<MountedRoomState, "pendingCrdtOperations">, relativePath: string): boolean {
  const key = portablePathKey(relativePath);
  return room.pendingCrdtOperations?.some((operation) =>
    portablePathKey(operation.relativePath) === key ||
    (operation.kind === "create" && operation.assignedFile !== undefined && portablePathKey(operation.assignedFile.relativePath) === key) ||
    (operation.kind === "rename" && portablePathKey(operation.oldRelativePath) === key) ||
    (operation.heldDelete !== undefined && portablePathKey(operation.heldDelete.relativePath) === key)
  ) ?? false;
}

/** True while this device's rename or delete of the note at this path waits in the journal: its file has already moved
 *  or gone, and a file at this path is another note's. */
export function isNoteFileAway(room: Pick<MountedRoomState, "pendingCrdtOperations">, relativePath: string): boolean {
  const key = portablePathKey(relativePath);
  let current = key;
  for (const operation of room.pendingCrdtOperations ?? []) {
    if (operation.deleteAfterAck && portablePathKey(operation.relativePath) === key) return true;
    if (operation.kind === "rename" && portablePathKey(operation.oldRelativePath) === current) current = portablePathKey(operation.relativePath);
  }
  return current !== key;
}

/** True when a file that appears at this path is a note the room does not have yet: nothing is shared under the name,
 *  or this device has renamed or deleted the note that is. */
export function isNewLocalNote(room: MountedRoomState, relativePath: string, hasDocument: boolean): boolean {
  const tracked = getMountedFileEntry(room, relativePath)?.[1];
  return isNoteFileAway(room, relativePath) || Boolean(tracked?.localDeleted) || (!tracked?.serverSha256 && !hasDocument);
}

/** True when a file that appears at this path can be a note that was deleted here and is put back, because the relay was
 *  not told of the delete yet. */
export function canBeRestoredNote(room: MountedRoomState, relativePath: string): boolean {
  const tracked = getMountedFileEntry(room, relativePath)?.[1];
  return !isNoteFileAway(room, relativePath) && Boolean(tracked?.localDeleted && !tracked.deleteSent && !tracked.renamedToRelativePath);
}

/** Portable keys of the live notes deleted on this device whose delete still has to reach the relay. */
export function pendingDeleteKeys(room: MountedRoomState): Set<string> {
  if (room.crdtEnabled !== true) return new Set();
  return new Set(Object.entries(room.files)
    .filter(([path, state]) => state.localDeleted && !state.renamedToRelativePath && !state.syncError && !isRoomBlockedFileType(room, path))
    .map(([path]) => portablePathKey(path)));
}

/** True for a queued operation that gives the name of a note deleted on this device to another note, until that delete
 *  is through. A note created under a tracked name is not queued, so a queued create there comes from a rename too. */
export function isBehindDelete(operation: PendingCrdtOperation, deleted: Set<string>): boolean {
  const key = portablePathKey(operation.relativePath);
  return deleted.has(key) && (operation.kind === "create" || portablePathKey(operation.oldRelativePath) !== key);
}

/** The relay's identity of the note this device tracks at this path. */
export function sharedNoteIdentity(room: MountedRoomState, relativePath: string): FileIdentity | undefined {
  return getMountedFileEntry(room, relativePath)?.[1].fileIdentity;
}

const EMPTY_TEXT_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Tracks a note that so far only its live document brought here, for example under a new name that a teammate gave it
 *  while this device deleted the old one. Its delete could not be sent otherwise, and the note would come back. */
export function trackNoteInFile(room: MountedRoomState, relativePath: string, fileIdentity: FileIdentity | undefined): void {
  const [path, state] = getMountedFileEntry(room, relativePath) ?? [];
  if (!fileIdentity || (state && (state.serverSha256 !== null || state.dirty))) return;
  // The relay's file can still have the text that this device knows from the old name.
  const known = Object.values(room.files).find((other) => other.serverSha256 !== null && other.fileIdentity && sameFileIdentity(other.fileIdentity, fileIdentity));
  room.files[path ?? relativePath] = {
    serverVersion: known?.serverVersion ?? 0, serverSha256: known?.serverSha256 ?? EMPTY_TEXT_SHA256, localSha256: null, dirty: false, fileIdentity,
    ...(known?.seenSha256 && { seenSha256: known.seenSha256 })
  };
}

/** Tracking follows a renamed note, unless another shared note is already tracked under the new name. One that was
 *  deleted here has left the name on the relay as well, or the relay would not have given it to this note. */
export function moveNoteTracking(room: MountedRoomState, oldRelativePath: string, relativePath: string): boolean {
  const [oldPath, state] = getMountedFileEntry(room, oldRelativePath) ?? [];
  // A delete that waits to be sent concerns the old name.
  if (!oldPath || !state || state.serverSha256 === null || state.localDeleted || oldPath === relativePath) return false;
  delete room.files[oldPath];
  const target = getMountedFileEntry(room, relativePath);
  if (target && target[1].serverSha256 !== null && !target[1].localDeleted) return true;
  if (target) delete room.files[target[0]];
  room.files[relativePath] = state;
  return true;
}

/** Stops tracking a note whose name now belongs to another note, or to none. */
export function forgetNote(room: MountedRoomState, relativePath: string): void {
  const key = portablePathKey(relativePath);
  for (const path of Object.keys(room.files)) if (portablePathKey(path) === key) delete room.files[path];
  const others = (paths: string[] | undefined) => paths?.filter((path) => portablePathKey(path) !== key);
  room.pendingCrdtTextPaths = others(room.pendingCrdtTextPaths);
  room.unsentCrdtTextPaths = others(room.unsentCrdtTextPaths);
}

export function isPendingCrdtText(room: MountedRoomState, relativePath: string): boolean {
  const key = portablePathKey(relativePath);
  return room.pendingCrdtTextPaths?.some(path => portablePathKey(path) === key) ?? false;
}

/** A queued edit cannot be applied to a replacement document or a tombstone. */
export function shouldDeferPendingCrdtText(
  room: MountedRoomState,
  file: Pick<ListFilesResponse["files"][number], "relativePath" | "version" | "sha256" | "deleted" | "fileIdentity">
): boolean {
  if (file.deleted || !isPendingCrdtText(room, file.relativePath)) return false;
  if (!room.crdtEnabled) return true;
  // A relay that sends no identities cannot say that the note was replaced; the handshake compares the documents.
  if (!file.fileIdentity) return true;
  const tracked = getMountedFileEntry(room, file.relativePath)?.[1];
  // Tracking saved before identities existed cannot say so either.
  if (!tracked?.fileIdentity) return Boolean(tracked?.serverSha256);
  return sameFileIdentity(tracked.fileIdentity, file.fileIdentity);
}

/** True when the relay has given a tracked note's name to another note. */
export function isReplacedNote(tracked: MountedFileState | undefined, file: { fileIdentity?: FileIdentity }): boolean {
  return Boolean(tracked?.fileIdentity && file.fileIdentity) && !sameFileIdentity(tracked!.fileIdentity!, file.fileIdentity!);
}

/** True when tracking says that the relay deleted the note. */
function isDeletedNote(tracked: MountedFileState | undefined): boolean {
  return tracked !== undefined && tracked.serverSha256 === null && tracked.serverVersion > 0;
}

export function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.fileId === b.fileId && a.epoch === b.epoch;
}

type LiveNoteRevision = Pick<ListFilesResponse["files"][number], "relativePath" | "version" | "sha256" | "deleted" | "fileIdentity" | "crdtEpoch">;

export type LocalPathRepairOptions = {
  preserveCrdt(paths: string[]): Promise<void>;
  persist(): Promise<void>;
};

const DEFAULT_BLOCKED_EXTENSIONS: ReadonlySet<string> = new Set(EXECUTABLE_FILE_EXTENSIONS);
const blockedExtensionSets = new WeakMap<readonly string[], ReadonlySet<string>>();

/** The room's own list of blocked extensions, or the built-in list when the relay has not sent one. */
function roomBlockedExtensions(room: Pick<MountedRoomState, "blockedFileExtensions">): ReadonlySet<string> {
  const list = room.blockedFileExtensions;
  if (!Array.isArray(list)) return DEFAULT_BLOCKED_EXTENSIONS;
  let set = blockedExtensionSets.get(list);
  if (!set) {
    // Saved settings are not trusted blindly; a list that does not parse falls back to the built-in one.
    const normalized = normalizeBlockedFileExtensions(list);
    set = normalized ? new Set(normalized) : DEFAULT_BLOCKED_EXTENSIONS;
    blockedExtensionSets.set(list, set);
  }
  return set;
}

/** True when the type is on the room's blocked list, whether or not blocking is on right now. */
export function isRoomListedFileType(room: Pick<MountedRoomState, "blockedFileExtensions">, relativePath: string): boolean {
  return isBlockedFileType(relativePath, roomBlockedExtensions(room));
}

/** True when the room refuses this file type (its blocked list, while blocking is on): it stays on this computer only. */
export function isRoomBlockedFileType(room: Pick<MountedRoomState, "blockExecutables" | "blockedFileExtensions">, relativePath: string): boolean {
  return Boolean(room.blockExecutables) && isRoomListedFileType(room, relativePath);
}

export type MountedRoomState = {
  roomId: string;
  /** Which saved server (settings.servers[].id) this room's files live on. Only one server is
   *  "active" (connected/syncing) at a time - see main.ts's connectSyncSocket()/activateServer() -
   *  so this lets mount/watch/subscribe logic tell "my room, but a different, currently-inactive
   *  server" apart from "my room, on the active server," instead of routing every mounted room's
   *  push/pull through whichever server happens to be active right now. Optional only so that
   *  mountedRooms entries saved before this field existed don't crash on load; treated the same as
   *  "belongs to a different server" (paused until re-mounted) rather than assumed to be current. */
  serverId?: string;
  mountPath: string;
  /** The folder this room would have by its settings, when the user has moved that folder to `mountPath` in the vault. */
  movedFromMountPath?: string;
  /** An overlapping room must be moved away before this room can sync again. */
  pausedForNestedMount?: true;
  /** File baselines released by a structural operation, awaiting a snapshot after journal replay. */
  releasedCrdtFiles?: Record<string, MountedFileState>;
  files: Record<string, MountedFileState>;
  /** True once the room has been non-destructively unmounted (see main.ts's unmountRoom) - local
   *  files and tracking are left in place, only the watcher/live-sync subscription stop. Optional/
   *  additive so rooms saved before this field existed load as "not unmounted" (i.e. actively
   *  mounted), matching their pre-existing behavior. */
  unmounted?: boolean;
  /** Last known CRDT mode, available before the first room refresh completes. */
  crdtEnabled?: boolean;
  /** Last known "block programs and scripts" setting of the room (RoomSummary.blockExecutables). */
  blockExecutables?: boolean;
  /** Last known list that setting applies (RoomSummary.blockedFileExtensions). Missing: the built-in list. */
  blockedFileExtensions?: string[];
  /** Last known `sync:push` permission. Unknown defaults to false. */
  canPushLocalEdits?: boolean;
  writePaths?: RoomSummary["writePaths"];
  /** Durable structural intent for CRDT create/rename operations that have not yet received an ACK.
   *  Optional so settings written before the offline journal load as an empty queue. */
  pendingCrdtOperations?: PendingCrdtOperation[];
  /** Existing Markdown files changed before their CRDT session could open (for example, Obsidian
   *  started while the relay was stopped). Snapshot/materialized-file handling protects these
   *  paths until the next CRDT handshake has merged the on-disk text. */
  pendingCrdtTextPaths?: string[];
  /** Live notes whose saved document holds text the relay may not have received. They join
   *  `pendingCrdtTextPaths` when the room is unmounted or its documents are opened again. */
  unsentCrdtTextPaths?: string[];
  /** Quarantined server identities. Never infer a local deletion from these entries. */
  pathCollisionKeys?: string[];
  /** Resolved keys remain paused until local preservation and authoritative pull finish. */
  pathRecoveryKeys?: string[];
  /** Retain original spellings to recover exact-hashed CRDT caches across a restart. */
  pathCollisionPaths?: string[];
  pathLocalCollisionKeys?: string[];
  pathRecoveryErrors?: Record<string, string>;
  /** Local repair history retains tracking and structural intent without replaying it. */
  pathRepairBackups?: Array<{ repairedAt: string; files: Record<string, MountedFileState>; operations: PendingCrdtOperation[] }>;
};

/** Looks up tracking by portable identity while retaining the stored spelling. */
export function getMountedFileEntry(room: MountedRoomState, relativePath: string): [string, MountedFileState] | undefined {
  const exact = Object.hasOwn(room.files, relativePath) ? room.files[relativePath] : undefined;
  if (exact && (exact.serverSha256 !== null || exact.dirty)) return [relativePath, exact];
  const key = portablePathKey(relativePath);
  const entries = trackedPaths(room, key).map((path): [string, MountedFileState] => [path, room.files[path]!]);
  const live = entries.filter(([, state]) => state.serverSha256 !== null || state.dirty);
  const candidates = live.length > 0 ? live : entries;
  return candidates.find(([path]) => path === relativePath) ?? candidates[0];
}

/** Conflicting legacy tracking is preserved and paused instead of choosing a local winner. */
export function isMountedPathBlocked(room: MountedRoomState, relativePath: string, allowRecovery = false): boolean {
  const key = portablePathKey(relativePath);
  if (localRepairs.get(room)?.some(path => pathMatchesKey(relativePath, path))) return true;
  if (room.pathCollisionKeys?.some((path) => portablePathKey(path) === key)) return true;
  if (room.pathLocalCollisionKeys?.some((path) => pathMatchesKey(relativePath, portablePathKey(path)))) return true;
  if (!allowRecovery && room.pathRecoveryKeys?.some((path) => portablePathKey(path) === key)) return true;
  const live = trackedPaths(room, key).filter((path) => {
    const state = room.files[path]!;
    return state.serverSha256 !== null || state.dirty;
  });
  return live.length > 1;
}

const localRepairs = new WeakMap<MountedRoomState, string[]>();
const trackingPaths = new WeakMap<MountedRoomState["files"], Map<string, Set<string>>>();

function trackedPaths(room: MountedRoomState, key: string): string[] {
  const index = trackingPaths.get(room.files);
  return index ? [...(index.get(key) ?? [])] : Object.keys(room.files).filter((path) => portablePathKey(path) === key);
}

/** Keep the spelling index current when a local edit or incoming revision changes tracking mid-snapshot. */
export function indexTrackingPaths(room: MountedRoomState): () => void {
  if (trackingPaths.has(room.files)) return () => undefined;
  const files = room.files;
  const index = new Map<string, Set<string>>();
  const add = (path: string) => {
    const key = portablePathKey(path);
    const paths = index.get(key) ?? new Set<string>();
    paths.add(path);
    index.set(key, paths);
  };
  for (const path of Object.keys(room.files)) add(path);
  const indexed = new Proxy(files, {
    defineProperty(target, path, descriptor) {
      if (!Reflect.defineProperty(target, path, descriptor)) return false;
      if (typeof path === "string") add(path);
      return true;
    },
    deleteProperty(target, path) {
      if (!Reflect.deleteProperty(target, path)) return false;
      if (typeof path === "string") {
        const key = portablePathKey(path);
        const paths = index.get(key);
        paths?.delete(path);
        if (paths?.size === 0) index.delete(key);
      }
      return true;
    }
  });
  room.files = indexed;
  trackingPaths.set(indexed, index);
  return () => {
    if (room.files === indexed) room.files = files;
    trackingPaths.delete(indexed);
  };
}

export function updatePathCollisionKeys(room: MountedRoomState, files: Array<{ relativePath: string; pathCollision?: boolean }>): void {
  const priorPaths = collisionRecoveryPaths(room);
  const collisionPaths = files.filter((file) => file.pathCollision).map((file) => file.relativePath);
  const currentKeys = new Set(collisionPaths.map(portablePathKey));
  room.pathCollisionKeys = [...currentKeys];
  room.pathRecoveryKeys = [...new Set(priorPaths.map(portablePathKey))].filter((key) => !currentKeys.has(key));
  room.pathCollisionPaths = [...new Set([...priorPaths, ...collisionPaths])];
}

export function collisionRecoveryPaths(room: MountedRoomState): string[] {
  const keys = new Set([...(room.pathCollisionKeys ?? []), ...(room.pathRecoveryKeys ?? [])].map(portablePathKey));
  return [...new Set([...(room.pathCollisionPaths ?? []), ...keys, ...Object.keys(room.files).filter((path) => keys.has(portablePathKey(path)))])];
}

export function completePathRecovery(room: MountedRoomState, relativePath: string): void {
  const key = portablePathKey(relativePath);
  room.pathRecoveryKeys = room.pathRecoveryKeys?.filter((path) => portablePathKey(path) !== key);
  room.pathCollisionPaths = room.pathCollisionPaths?.filter((path) => portablePathKey(path) !== key);
  if (room.pathRecoveryErrors) delete room.pathRecoveryErrors[key];
}

function pathMatchesKey(path: string, key: string): boolean {
  const candidate = portablePathKey(path);
  return candidate === key || candidate.startsWith(`${key}/`);
}

/** Only names about to be created/changed use portable validation; legacy reads/deletes remain valid. */
export function localPortablePathError(relativePath: string): Error | undefined {
  try {
    assertPortablePath(relativePath);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * Resolves whether a room is CRDT-enabled with a safe startup fallback chain: prefer the freshest,
 * network-confirmed `visibleRooms` entry when the room is present there, else fall back to the
 * client's last-known persisted value (`MountedRoomState.crdtEnabled`), else `false`. Callers
 * (main.ts's `watchMountedRoom` vault-watcher callback and `connectSyncSocket`'s
 * `isRoomCrdtEnabled`) use this instead of reading `visibleRooms` directly, so CRDT-lane routing
 * stays correct even before a fresh `refreshRooms()` call has resolved (e.g. immediately after
 * Obsidian starts).
 */
export function resolveRoomCrdtEnabled(
  visibleRoom: { crdtEnabled: boolean } | undefined,
  mountedRoomState: { crdtEnabled?: boolean } | undefined
): boolean {
  if (visibleRoom) {
    return visibleRoom.crdtEnabled;
  }
  return Boolean(mountedRoomState?.crdtEnabled);
}

/** Resolves `sync:push`, defaulting unknown permission state to false. */
export function resolveCanPushLocalEdits(
  visibleRoom: Pick<RoomSummary, "permissions" | "writePaths"> | undefined,
  mountedRoomState: { canPushLocalEdits?: boolean; writePaths?: RoomSummary["writePaths"] } | undefined,
  relativePath?: string
): boolean {
  const policy = visibleRoom ? visibleRoom.writePaths : mountedRoomState?.writePaths;
  if (policy && relativePath !== undefined) {
    const matching = policy.rules.filter((rule) => pathMatches(rule.pathPattern, relativePath));
    return !matching.some((rule) => rule.effect === "deny") && (policy.owner || matching.some((rule) => rule.effect === "allow"));
  }
  if (visibleRoom) {
    if (policy?.rules.some((rule) => rule.effect === "deny" && ["", "**", "**/*"].includes(rule.pathPattern))) return false;
    return visibleRoom.permissions.includes("sync:push") || policy?.rules.some((rule) => rule.effect === "allow") === true;
  }
  return mountedRoomState?.canPushLocalEdits ?? false;
}

/** True for a live note that this user may write to: the watcher sends it through its document. */
function isSharedByWatcher(room: MountedRoomState, relativePath: string): boolean {
  return room.crdtEnabled === true && room.canPushLocalEdits !== false && isCrdtEligiblePath(relativePath) &&
    (!room.writePaths || resolveCanPushLocalEdits(undefined, room, relativePath));
}

export function mountPathForRoom(input: {
  owner: boolean;
  mountRoot: string;
  mountName: string;
  sourcePath: string;
}): string {
  return input.owner ? stripSlashes(input.sourcePath) : normalizeFolderPath(`${normalizeFolderPath(input.mountRoot)}/${input.mountName}`);
}

/** One spelling per folder, the one that Obsidian finds its files under. `Rooms\\Team` and `Rooms//Team` are `Rooms/Team`. */
export function normalizeFolderPath(path: string): string {
  return stripSlashes(path.replace(/[\\/]+/g, "/").replace(/[\u00a0\u202f]/g, " "));
}

/**
 * Decides the effective local mount path for a room, given a possibly-stale per-room override
 * (settings.roomMountPaths[room.id]). For the room OWNER, "Local mount path" is no longer a
 * supported concept - the owner's device always mounts in place at the room's real sourcePath (see
 * mountPathForRoom's doc comment), so any existing override is ignored rather than honored. This
 * makes the fix self-healing for rooms that already have a stray owner override saved from before
 * "Local mount path" was hidden for owners (e.g. earlier testing): re-derive from sourcePath every
 * time instead of trusting the stored value. Non-owners keep full control of their override, which
 * remains a legitimate, user-facing setting.
 */
export function resolveRoomMountPath(input: {
  owner: boolean;
  configuredOverride: string | undefined;
  mountRoot: string;
  mountName: string;
  sourcePath: string;
}): string {
  if (!input.owner) {
    const configured = input.configuredOverride?.trim();
    if (configured) {
      return normalizeFolderPath(configured);
    }
  }
  return mountPathForRoom({
    owner: input.owner,
    mountRoot: input.mountRoot,
    mountName: input.mountName,
    sourcePath: input.sourcePath
  });
}

/** Names come from teammates and the relay does not check them; one must not add folders to the path or make it
 *  invalid on another system. */
function conflictCopyLabel(name: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are not allowed in file names, so they are replaced here
  const safe = name.replace(/[\u0000-\u001f\u007f\u2028\u2029/\\:*?"<>|]+/g, "-").trim();
  return [...safe].slice(0, 40).join("").trim() || "device";
}

export async function createConflictCopyPath(vault: VaultAdapter, path: string, deviceName: string, now = new Date()): Promise<string> {
  const slash = path.lastIndexOf("/");
  const directory = slash >= 0 ? path.slice(0, slash + 1) : "";
  const filename = slash >= 0 ? path.slice(slash + 1) : path;
  const timestamp = formatConflictTimestamp(now);
  const label = ` (conflict ${conflictCopyLabel(deviceName)} ${timestamp})`;
  // Room for a number behind the label as well.
  const room = MAX_FILE_NAME_BYTES - Buffer.byteLength(`${label} 999`);
  let dot = filename.lastIndexOf(".");
  // An extension that leaves no room for the start of the name is cut like the rest of it.
  if (Buffer.byteLength(filename) > room && Buffer.byteLength(filename.slice(dot)) > room / 2) dot = -1;
  const extension = dot > 0 ? filename.slice(dot) : "";
  const basename = dot > 0 ? filename.slice(0, dot) : filename;
  const isShortened = Buffer.byteLength(filename) > room;
  const base = `${directory}${isShortened ? shortenTo(room - Buffer.byteLength(extension), basename, filename) : basename}${label}`;
  let candidate = `${base}${extension}`;
  let suffix = 2;
  while (await vault.exists(candidate)) {
    candidate = `${base} ${suffix}${extension}`;
    suffix += 1;
  }
  return candidate;
}

/** What file systems allow for one name. A Vietnamese letter takes two or three bytes. */
const MAX_FILE_NAME_BYTES = 255;
/** Where a name was cut, with a mark of the whole name: names that start the same are still told apart. */
const SHORTENED = /\u2026([0-9a-f]{8})(?=\.[^/]+$|$)/;
const LEGACY_SHORTENED = /\u2026(?=\.[^/]+$|$)/;

function shortenTo(bytes: number, name: string, filename: string): string {
  const end = `\u2026${nameMark(filename)}`;
  const letters = [...name];
  while (letters.length > 0 && Buffer.byteLength(letters.join("") + end) > bytes) letters.pop();
  return letters.join("").trimEnd() + end;
}

/** FNV-1a of the name in the form in which names are compared. */
function nameMark(filename: string): string {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(portablePathKey(filename))) hash = Math.imul(hash ^ byte, 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

// The trailing `(?:\.[^/]+)?` is optional (2026-08-03 sync-widening fix): createConflictCopyPath
// above leaves `extension` empty for a path with no dot (e.g. `LICENSE`, now a legitimately synced
// binary file), so its conflict copy is `LICENSE (conflict ... 2026-...)` with nothing after the
// closing paren. Requiring an extension here used to make that copy invisible to this function -
// treated as a brand-new file rather than a conflict copy, so it never appeared in conflict
// resolution and got pushed upstream like any other create.
export function isConflictCopyPath(path: string): boolean {
  return /\(conflict .+ \d{4}-\d{2}-\d{2}T\d{6}\)(?: \d+)?(?:\.[^/]+)?$/.test(path);
}

// Same optional-extension fix as isConflictCopyPath above, via an alternation in the lookahead
// instead of a plain anchor: either "an extension runs to the end" (unchanged behavior) or "this is
// already the end of the string" (the extensionless case).
const CONFLICT_SUFFIX = /\s\(conflict .+ \d{4}-\d{2}-\d{2}T\d{6}\)(?: \d+)?(?=\.[^/]+$|$)/;

/** Reverses createConflictCopyPath()'s naming: strips the inserted "(conflict ...)" suffix to get
 *  back the canonical path this conflict copy forked from. Returns null for a non-conflict path. */
export function canonicalPathForConflictCopy(path: string): string | null {
  if (!isConflictCopyPath(path)) {
    return null;
  }
  return path.replace(CONFLICT_SUFFIX, "");
}

/** The file that a conflict copy was made of, also when its name had to be shortened. `paths`: the files there are. When
 *  the file cannot be told for certain, the result is a suggested name for a new file. */
export function originalOfConflictCopy(path: string, paths: readonly string[]): string | null {
  const original = canonicalPathForConflictCopy(path);
  const cut = original === null ? null : SHORTENED.exec(original);
  if (original === null || !cut) return original;
  const folderEnd = original.lastIndexOf("/") + 1;
  const start = portablePathKey(original.slice(0, cut.index));
  const originals = [...new Set(paths)].filter((candidate) => candidate.lastIndexOf("/") + 1 === folderEnd && !isConflictCopyPath(candidate) &&
    portablePathKey(candidate).startsWith(start) && nameMark(candidate.slice(folderEnd)) === cut[1]);
  return originals.length === 1 ? originals[0]! : original;
}

export function knownDeleteHashes(state: MountedFileState | undefined): string[] {
  if (!state) return [];
  const hashes = [state.serverSha256, state.seenSha256, state.sharedSha256, state.localSha256, state.documentFileSha256];
  return [...new Set(hashes.filter((hash): hash is string => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)))];
}

export type RelayDeleteSupport = {
  /** True once the relay confirms it validates identity on ordinary Markdown deletes. */
  guardedDeletes(): boolean;
  guardedCrdtContentDeletes?(): boolean;
  guardedCrdtHistoryDeletes?(): boolean;
};

type CrdtDiskTracking = {
  /** Whether this device keeps a document for the note at this epoch, open or saved. */
  hasDocument?(roomId: string, relativePath: string, epoch: number): Promise<boolean>;
  matchesBaseline(roomId: string, relativePath: string, epoch: number, text: string): Promise<boolean>;
  /** Writes text the relay may not have from an open document to its file; returns whether there was any. `onCopied`:
   *  the caller cannot try again, so text whose file is held becomes a conflict copy, and is reported. */
  flushUnsent?(roomId: string, relativePath: string, onCopied?: () => void): Promise<boolean>;
  /** Saves what was typed in tabs of this file that are not attached to its document. */
  saveOpenTabs?(path: string): Promise<boolean>;
  withLockedOpenTabs?(path: string, operation: () => Promise<void>): Promise<void>;
  hasOpenTab?(path: string): boolean;
  /** Counts changes the relay has not confirmed as unsent. */
  markUnconfirmed?(roomId: string): void;
  /** `savedEpoch`: the epoch of the retired note, for a document that was not opened since the app started. */
  retireReplacedDocument?(roomId: string, relativePath: string, replacementEpoch?: number, savedEpoch?: number): Promise<void>;
};

export class VaultSyncEngine {
  /** Set by the sync socket. An edit turned out to be undone when it was about to be sent. */
  onEditUndone?: (roomId: string, relativePath: string) => void;

  /** Deletes that were sent and not answered yet. */
  private readonly deletesInFlight = new Set<string>();
  private readonly unwatchedReplacements = new WeakMap<MountedRoomState, Map<string, number>>();

  constructor(
    private readonly vault: VaultAdapter,
    private readonly api: RelayFileApi,
    private readonly now: () => Date = () => new Date(),
    // Without it, Markdown deletes are always guarded: a relay that predates them refuses rather than deletes.
    private readonly relay: RelayDeleteSupport = { guardedDeletes: () => true },
    private readonly crdtDisk?: CrdtDiskTracking
  ) {}

  static async sha256(content: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Reads a synced file as text (Markdown/text/canvas/etc) or as bytes (images/PDFs/etc).
   * `vault.read()` decodes bytes as UTF-8, so it silently corrupts binary files -
   * `isEligibleBinaryPath` (keyed off the room-relative path, which shares the conflict copy's
   * extension) picks the byte-accurate path instead.
   */
  private async readContent(path: string, relativePath: string, options: { forPush?: boolean } = {}): Promise<FileContent> {
    if (isEligibleBinaryPath(relativePath)) {
      return { bytes: new Uint8Array(await this.vault.readBinary(path)) };
    }
    // Pushed text has to be UTF-8: other bytes would arrive on every device as replacement characters.
    if (options.forPush && this.vault.readStrictUtf8) {
      return { text: await this.vault.readStrictUtf8(path) };
    }
    return { text: await this.vault.read(path) };
  }

  /** Reads a synced file with the hash stored in `localSha256`; binary hashes its canonical base64 text. */
  private async localFingerprint(
    path: string,
    relativePath: string
  ): Promise<{ kind: "text"; text: string; sha256: string } | { kind: "binary"; bytes: Uint8Array; sha256: string }> {
    const content = await this.readContent(path, relativePath);
    const sha256 = await contentFingerprint(content);
    return "bytes" in content ? { kind: "binary", bytes: content.bytes, sha256 } : { kind: "text", text: content.text, sha256 };
  }

  private async writeContent(path: string, content: FileContent): Promise<void> {
    if ("bytes" in content) {
      await this.vault.writeBinary(path, bytesToArrayBuffer(content.bytes));
      return;
    }
    await this.vault.write(path, content.text);
  }

  /** Protect data kept while a server key was quarantined before pulling its surviving identity. */
  async preserveRecoveredLocalFile(
    room: MountedRoomState,
    remote: { relativePath: string; sha256: string | null },
    deviceName: string
  ): Promise<void> {
    if (isMountedPathBlocked(room, remote.relativePath, true)) return;
    const entry = getMountedFileEntry(room, remote.relativePath);
    const relativePath = entry?.[0] ?? remote.relativePath;
    const path = mountedPath(room, relativePath);
    if (await this.vault.exists(path)) {
      const local = await this.localFingerprint(path, relativePath);
      if (local.sha256 !== remote.sha256 && !(await this.hasRecoveredCopy(room, relativePath, local.sha256))) {
        await this.writeRecoveredCopy(room, relativePath, local, deviceName);
      }
    }
    // Do not clear pending intent here: the disk may change again before the survivor arrives.
  }

  async preserveRecoveredText(room: MountedRoomState, relativePath: string, content: string, expectedSha256: string | null, deviceName: string): Promise<void> {
    const sha256 = await VaultSyncEngine.sha256(content);
    if (sha256 === expectedSha256 || await this.hasRecoveredCopy(room, relativePath, sha256)) return;
    await this.writeRecoveredCopy(room, relativePath, { text: content }, deviceName);
  }

  /** True when an earlier attempt already kept this content next to the file. */
  private async hasRecoveredCopy(room: MountedRoomState, relativePath: string, sha256: string): Promise<boolean> {
    const key = portablePathKey(mountedPath(room, relativePath));
    const paths = await this.vault.list(room.mountPath);
    for (const path of paths) {
      const original = originalOfConflictCopy(path, [...paths, mountedPath(room, relativePath)]);
      if (original === null || portablePathKey(original) !== key) continue;
      if ((await this.localFingerprint(path, relativePath)).sha256 === sha256) return true;
    }
    return false;
  }

  private async writeRecoveredCopy(room: MountedRoomState, relativePath: string, content: FileContent, deviceName: string): Promise<void> {
    const path = mountedPath(room, relativePath);
    let copyPath: string;
    try {
      copyPath = await createConflictCopyPath(this.vault, path, deviceName, this.now());
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "PATH_COLLISION") throw error;
      // An aliased parent folder cannot be selected even for a new child. Keep every cached
      // text at the unambiguous room root so exact-folder repair can proceed safely.
      copyPath = await createConflictCopyPath(this.vault, mountedPath(room, relativePath.split("/").join(" - ")), deviceName, this.now());
    }
    await this.writeContent(copyPath, content);
  }

  async applyRemoteChange(
    room: MountedRoomState,
    remote: RemoteFileContent,
    deviceName: string,
    allowSameVersion = false,
    recoveringCollision = false
  ): Promise<void> {
    if (isMountedPathBlocked(room, remote.relativePath, recoveringCollision)) return;
    // The relay never sends these for a blocking room; refuse them here too rather than trust that.
    if (isRoomBlockedFileType(room, remote.relativePath)) return;
    const entry = getMountedFileEntry(room, remote.relativePath);
    const trackedPath = entry?.[0] ?? remote.relativePath;
    const existingState = entry?.[1];
    if (existingState?.localDeleted && isCrdtEligiblePath(remote.relativePath)) return;
    // A case-only CAS rename arrives as delete/create. Its tombstone may retain the old
    // spelling in tracking, but the recreated file must use the new server spelling on disk.
    const diskRelativePath = existingState?.serverSha256 === null ? remote.relativePath : trackedPath;
    if (existingState && (remote.version < existingState.serverVersion || (!allowSameVersion && remote.version === existingState.serverVersion))) {
      return;
    }
    // The note of a tombstone is gone, and its name can come back with the same epoch when another note is renamed.
    const replaced = isReplacedNote(existingState, remote) || isDeletedNote(existingState);
    if (!recoveringCollision && room.crdtEnabled && isCrdtEligiblePath(trackedPath) && (replaced || (isPendingCrdtText(room, trackedPath) &&
        !shouldDeferPendingCrdtText(room, { relativePath: trackedPath, version: remote.version, sha256: remote.sha256, fileIdentity: remote.fileIdentity, deleted: false })))) {
      if (existingState && !isPendingCrdtText(room, trackedPath)) await this.classifyBeforeRetiring(room, trackedPath, existingState);
      // A replacement may reuse the old epoch number. Drop the old session and cache before the
      // vault's create event has a chance to open the replacement using that old state.
      await this.crdtDisk?.retireReplacedDocument?.(room.roomId, trackedPath, remote.fileIdentity?.epoch);
    } else if (!recoveringCollision && room.crdtEnabled && !resolveCanPushLocalEdits(undefined, room, trackedPath) && existingState?.fileIdentity && isCrdtEligiblePath(trackedPath) &&
        !isPendingCrdtText(room, trackedPath) && await this.crdtDisk?.hasDocument?.(room.roomId, trackedPath, existingState.fileIdentity.epoch)) {
      // A room or folder that the user may only view writes the file past its saved document. Kept, that document would later see the
      // relay's own text as a local edit and send it again.
      await this.crdtDisk?.retireReplacedDocument?.(room.roomId, trackedPath, existingState.fileIdentity.epoch);
    }
    await this.applyRemoteContent(room, existingState, diskRelativePath, remote.relativePath, deviceName, recoveringCollision, incomingContent(remote));
    room.files[trackedPath] = {
      serverVersion: remote.version,
      ...(remote.fileIdentity && { fileIdentity: remote.fileIdentity }),
      serverSha256: remote.sha256,
      localSha256: await receivedFingerprint(remote),
      localFileCreatedAt: this.vault.fileCreationTime?.(mountedPath(room, diskRelativePath)),
      dirty: false
    };
    this.clearAppliedCrdtText(room, trackedPath);
  }

  /** A stale file left behind by a released rename must not claim its old name during journal replay. */
  releaseCrdtFileTracking(room: MountedRoomState, oldRelativePath: string, relativePath: string): void {
    const entry = getMountedFileEntry(room, oldRelativePath);
    if (entry && entry[1].serverSha256 !== null && portablePathKey(oldRelativePath) !== portablePathKey(relativePath)) {
      (room.releasedCrdtFiles ??= {})[entry[0]] = entry[1];
    }
    forgetNote(room, oldRelativePath);
  }

  /** Reconciles a released disk file only after queued operations can no longer reuse its name. */
  async settleReleasedCrdtFile(room: MountedRoomState, path: string, version: number, deviceName: string): Promise<boolean> {
    const entry = Object.entries(room.releasedCrdtFiles ?? {}).find(([candidate]) => portablePathKey(candidate) === portablePathKey(path));
    if (!entry || room.pendingCrdtOperations?.length || isPendingCrdtText(room, path) || isRoomBlockedFileType(room, path)) return false;
    const [oldPath, baseline] = entry;
    if (baseline.serverVersion > version) return false;
    if (!getMountedFileEntry(room, path)) {
      // A former writer may now have read-only access. Keep the baseline and file until we
      // can preserve local changes with the ordinary conflict-copy logic.
      if (!room.canPushLocalEdits) return false;
      await this.applyRemoteContent(room, baseline, oldPath, oldPath, deviceName, false);
    }
    delete room.releasedCrdtFiles![oldPath];
    return true;
  }

  async applyRemoteDelete(
    room: MountedRoomState,
    remote: { relativePath: string; version: number; deletedSha256?: string },
    deviceName: string,
    allowSameVersion = false,
    recoveringCollision = false
  ): Promise<void> {
    if (isMountedPathBlocked(room, remote.relativePath, recoveringCollision)) return;
    // Same as applyRemoteChange: a type this room refuses keeps its local copy and tracking untouched.
    if (isRoomBlockedFileType(room, remote.relativePath)) return;
    const entry = getMountedFileEntry(room, remote.relativePath);
    const trackedPath = entry?.[0] ?? remote.relativePath;
    const existingState = entry?.[1];
    if (existingState && (remote.version < existingState.serverVersion || (!allowSameVersion && remote.version === existingState.serverVersion))) {
      return;
    }
    if (existingState?.dirty && !existingState.localDeleted && this.deletesInFlight.has(`${room.roomId}\0${portablePathKey(trackedPath)}`)) {
      // This device's own delete comes back, and the user has made the file again since. It is a new one.
      room.files[trackedPath] = { serverVersion: remote.version, serverSha256: null, localSha256: null, dirty: true };
      return;
    }
    // While a tab owns the live text, the tracked whole-file hash can still be its initial revision.
    const deletedSha256 = remote.deletedSha256 ?? existingState?.seenSha256 ?? existingState?.serverSha256;
    const path = mountedPath(room, trackedPath);
    const key = portablePathKey(trackedPath);
    const unwatched = this.unwatchedReplacements.get(room)?.get(key);
    // A different disk file from the startup scan can wait for the hash comparison of new files.
    const keepReplacement = !recoveringCollision && Boolean(remote.deletedSha256) && unwatched !== undefined &&
      existingState?.localFileCreatedAt !== undefined && unwatched !== existingState.localFileCreatedAt &&
      resolveCanPushLocalEdits(undefined, room, trackedPath) && this.vault.fileCreationTime?.(path) === unwatched;
    if (keepReplacement) {
      // Retire the old document before publishing the replacement. A failed retirement leaves the
      // tombstone eligible to retry without sending the replacement through the old document.
      if (room.crdtEnabled) await this.crdtDisk?.retireReplacedDocument?.(room.roomId, trackedPath, undefined, existingState?.fileIdentity?.epoch);
      if (room.files[trackedPath] !== existingState || this.vault.fileCreationTime?.(path) !== unwatched) return;
    } else {
      // Obsidian saves a tab two seconds after an edit, and would close it with the file.
      const hasSavedTyping = await this.crdtDisk?.saveOpenTabs?.(path) === true;
      const wasPending = hasSavedTyping || isPendingCrdtText(room, trackedPath);
      // Writing unsent text fires a vault event that can clear the pending entry.
      const hasUnsentText = room.crdtEnabled === true && await this.crdtDisk?.flushUnsent?.(room.roomId, trackedPath) === true;
      await this.applyRemoteContent(room, existingState, trackedPath, remote.relativePath, deviceName, recoveringCollision, undefined, wasPending || hasUnsentText);
    }
    room.files[trackedPath] = {
      serverVersion: remote.version,
      serverSha256: null,
      localSha256: null,
      ...(deletedSha256 && { deletedSha256 }),
      dirty: false
    };
    this.unwatchedReplacements.get(room)?.delete(key);
    this.clearAppliedCrdtText(room, trackedPath);
    if (!keepReplacement && room.crdtEnabled) await this.crdtDisk?.retireReplacedDocument?.(room.roomId, trackedPath, undefined, existingState?.fileIdentity?.epoch);
  }

  /**
   * Call before a relay revision of a live note is written to disk. Returns true when this device keeps a
   * document of the same note: the revision has to arrive through it, because it may hold text the relay never
   * received, and because a document left behind by its file would later send the relay's own text again. The
   * path is then queued in `pendingCrdtTextPaths`.
   */
  async queueSavedDocument(room: MountedRoomState, file: LiveNoteRevision): Promise<boolean> {
    if (file.deleted || !room.crdtEnabled || !resolveCanPushLocalEdits(undefined, room, file.relativePath) || !isCrdtEligiblePath(file.relativePath) || !this.crdtDisk?.hasDocument ||
        isMountedPathBlocked(room, file.relativePath) || isRoomBlockedFileType(room, file.relativePath) || isJournalPathProtected(room, file.relativePath)) return false;
    const [path, state] = getMountedFileEntry(room, file.relativePath) ?? [];
    const epoch = file.fileIdentity?.epoch ?? file.crdtEpoch;
    if (!path || !state || state.dirty || state.localDeleted || state.serverSha256 === null || epoch === undefined) return false;
    if (isReplacedNote(state, file)) return false;
    const pending = isPendingCrdtText(room, path);
    if (!pending && state.localSha256 === file.sha256) return false;
    if (!await this.crdtDisk.hasDocument(room.roomId, path, epoch)) {
      if (pending) await this.settleSharedText(room, path, state, file);
      return false;
    }
    if (room.files[path] !== state) return false;
    if (!isPendingCrdtText(room, path)) (room.pendingCrdtTextPaths ??= []).push(path);
    return true;
  }

  /** The relay has gone back to an older version of a file, because it was restored from a backup. Its versions count on
   *  from there, so this device has to go back as well, or it would take nothing new. Text that the relay does not have
   *  any more is kept as a copy. */
  async returnToOlderVersion(room: MountedRoomState, remote: RemoteFileContent, deviceName: string): Promise<void> {
    const [path, state] = getMountedFileEntry(room, remote.relativePath) ?? [];
    if (!path || !state || remote.version >= state.serverVersion) return;
    await this.applyRemoteContent(room, state, path, remote.relativePath, deviceName, false, incomingContent(remote), true);
    room.files[path] = {
      serverVersion: remote.version, serverSha256: remote.sha256, localSha256: await receivedFingerprint(remote), dirty: false,
      localFileCreatedAt: this.vault.fileCreationTime?.(mountedPath(room, path)),
      ...(remote.fileIdentity && { fileIdentity: remote.fileIdentity })
    };
  }

  /** Switching live editing off and on gives every note a new document. Tracking of a note without news still names the
   *  old one, and an edit would wait for it forever. Call before a file list is compared with the tracking. */
  async adoptNewDocuments(room: MountedRoomState, files: LiveNoteRevision[]): Promise<void> {
    for (const file of files) {
      const tracked = file.deleted || !file.fileIdentity ? undefined : getMountedFileEntry(room, file.relativePath);
      const known = tracked?.[1].fileIdentity;
      if (!known || known.fileId !== file.fileIdentity!.fileId || known.epoch >= file.fileIdentity!.epoch || !file.sha256 || tracked[1].localDeleted ||
          ![tracked[1].serverSha256, tracked[1].sharedSha256, tracked[1].seenSha256].includes(file.sha256)) continue;
      // A document of the old epoch can hold text of its own, and is compared with the note first.
      if (await this.crdtDisk?.hasDocument?.(room.roomId, tracked[0], known.epoch)) {
        // Renamed here in the meantime, the file is under another name. With the relay's text in it, there is nothing to compare.
        const key = portablePathKey(tracked[0]);
        const rename = room.pendingCrdtOperations?.find((operation) => operation.kind === "rename" && portablePathKey(operation.oldRelativePath) === key);
        const renamedPath = rename && mountedPath(room, rename.relativePath);
        if (!renamedPath || !await this.vault.exists(renamedPath) || (await this.localFingerprint(renamedPath, tracked[0])).sha256 !== file.sha256) continue;
        await this.crdtDisk?.retireReplacedDocument?.(room.roomId, tracked[0], file.fileIdentity!.epoch, known.epoch);
      }
      if (tracked[1].fileIdentity !== known) continue;
      tracked[1].fileIdentity = file.fileIdentity;
    }
  }

  /** Only the document can tell a synced file from an edited one, so record which it is before the document goes. */
  private async classifyBeforeRetiring(room: MountedRoomState, path: string, state: MountedFileState): Promise<void> {
    if (await this.crdtDisk?.flushUnsent?.(room.roomId, path)) {
      (room.pendingCrdtTextPaths ??= []).push(path);
      return;
    }
    const diskPath = mountedPath(room, path);
    if (!(await this.vault.exists(diskPath))) return;
    const text = await this.vault.read(diskPath);
    const hash = await VaultSyncEngine.sha256(text);
    if (await this.matchesCrdtDiskBaseline(room, path, state, text, hash)) state.localSha256 = hash;
  }

  /**
   * Call before a teammate's rename is applied. An unrelated local file at the new name becomes a conflict copy;
   * the note's document would otherwise take that file's text for an edit and send it to everyone. A queued note
   * takes its queue entry and tracking along, and is returned as `moved` so that it can be opened under its new
   * name. `applies` is false when this device holds something else under the old name: its older note, if that is
   * still the one (`replaced`) whose name the relay had given away, or a file the relay never had. Neither may
   * follow the rename.
   */
  async prepareRemoteRename(
    room: MountedRoomState, oldRelativePath: string, relativePath: string, deviceName: string, epoch: number, replaced?: FileIdentity
  ): Promise<{ applies: boolean; moved?: LiveNoteRevision }> {
    const target = mountedPath(room, relativePath);
    const [oldPath, state] = getMountedFileEntry(room, oldRelativePath) ?? [];
    // Without the old file the rename has already happened here, and the new name holds the note itself.
    if (portablePathKey(oldRelativePath) !== portablePathKey(relativePath) &&
        await this.vault.exists(mountedPath(room, oldRelativePath)) && await this.vault.exists(target)) {
      // A shared note at the new name came with a snapshot newer than this message, which already had the rename.
      const known = getMountedFileEntry(room, relativePath)?.[1];
      if (known && known.serverSha256 !== null) return { applies: false };
      await this.keepFileInTheWay(room, relativePath, deviceName);
    }
    if (replaced && state?.fileIdentity && sameFileIdentity(state.fileIdentity, replaced)) return { applies: false };
    // A document of the deleted note that had the new name would open as this one's.
    if (isDeletedNote(getMountedFileEntry(room, relativePath)?.[1]) && await this.vault.exists(mountedPath(room, oldRelativePath))) {
      await this.crdtDisk?.retireReplacedDocument?.(room.roomId, relativePath, undefined, epoch);
    }
    // A note received only through its document has no tracking yet.
    if ((!state || state.serverSha256 === null) && await this.vault.exists(mountedPath(room, oldRelativePath)) &&
        !await this.crdtDisk?.hasDocument?.(room.roomId, oldRelativePath, epoch)) return { applies: false };
    if (!isPendingCrdtText(room, oldRelativePath)) return { applies: true };
    this.clearAppliedCrdtText(room, oldRelativePath);
    if (!oldPath || !state || state.serverSha256 === null) return { applies: true };
    moveNoteTracking(room, oldPath, relativePath);
    (room.pendingCrdtTextPaths ??= []).push(relativePath);
    return {
      applies: true,
      moved: {
        relativePath, version: state.serverVersion, sha256: state.serverSha256, deleted: false,
        ...(state.fileIdentity && { fileIdentity: state.fileIdentity })
      }
    };
  }

  /** Stops tracking a shared note whose file is not here, so that a snapshot downloads it. Returns whether it was. */
  async forgetMissingFile(room: MountedRoomState, relativePath: string): Promise<boolean> {
    const [path, state] = getMountedFileEntry(room, relativePath) ?? [];
    if (!path || !state || state.serverSha256 === null || state.localDeleted || await this.vault.exists(mountedPath(room, path)) || room.files[path] !== state) return false;
    forgetNote(room, path);
    return true;
  }

  /** Files that were deleted while nothing watched the room. The user may not have meant everyone's file, so it is
   *  forgotten here and comes back with the next snapshot. Returns the names. */
  async forgetFilesDeletedUnwatched(room: MountedRoomState): Promise<string[]> {
    // Without its folder the room was moved or removed as a whole.
    if (!await this.vault.exists(room.mountPath)) return [];
    const forgotten: string[] = [];
    for (const [relativePath, tracked] of Object.entries(room.files)) {
      if (tracked.renamedToRelativePath || isMountedPathBlocked(room, relativePath) || isRoomBlockedFileType(room, relativePath) ||
          isJournalPathProtected(room, relativePath)) continue;
      if (tracked.serverSha256 === null && tracked.dirty && !await this.vault.exists(mountedPath(room, relativePath)) &&
          room.files[relativePath] === tracked) {
        forgetNote(room, relativePath);
        continue;
      }
      if (!await this.forgetMissingFile(room, relativePath)) continue;
      forgotten.push(relativePath);
    }
    return forgotten;
  }

  /** Call before a forgotten room is mounted in the folder that still has its files. A file under a name that the room
   *  deleted meanwhile can be the deleted one. It counts as that until its content changes, because sharing it would undo
   *  the delete for everyone. Returns the names of these files. */
  async rememberDeletedLeftovers(room: MountedRoomState, files: ListFilesResponse["files"]): Promise<string[]> {
    const left: string[] = [];
    const live = new Set(files.filter((file) => !file.deleted).map((file) => portablePathKey(file.relativePath)));
    for (const { relativePath, version, deleted } of files) {
      if (!deleted || live.has(portablePathKey(relativePath)) || isMountedPathBlocked(room, relativePath) || getMountedFileEntry(room, relativePath)) continue;
      const path = mountedPath(room, relativePath);
      if (!await this.vault.exists(path)) continue;
      const { sha256 } = await this.localFingerprint(path, relativePath);
      room.files[relativePath] = { serverVersion: version, serverSha256: null, localSha256: null, deletedSha256: sha256, dirty: false };
      left.push(relativePath);
    }
    return left;
  }

  /** Call when the file of a renamed note cannot be moved: its document or a download brings it under the new name. Left
   *  untracked, the old file would later be shared as a new note. */
  async leaveRenamedFile(room: MountedRoomState, oldRelativePath: string, relativePath: string): Promise<void> {
    const path = mountedPath(room, oldRelativePath);
    if (portablePathKey(oldRelativePath) === portablePathKey(relativePath) || getMountedFileEntry(room, oldRelativePath)?.[1].serverSha256 || !await this.vault.exists(path)) return;
    const note = getMountedFileEntry(room, relativePath)?.[1];
    const sha256 = note?.localSha256 ?? (await this.localFingerprint(path, oldRelativePath)).sha256;
    const others = [note?.seenSha256, note?.sharedSha256, note?.documentFileSha256];
    room.files[oldRelativePath] = {
      serverVersion: note?.serverVersion ?? 0, serverSha256: sha256, localSha256: sha256, dirty: false, leftBehind: true,
      ...(others[0] && { seenSha256: others[0] }), ...(others[1] && { sharedSha256: others[1] }), ...(others[2] && { documentFileSha256: others[2] })
    };
  }

  /** Removes the files that `leaveRenamedFile` had to leave. One that was edited since is kept as a copy. */
  async removeFilesLeftBehind(room: MountedRoomState, files: LiveNoteRevision[], deviceName: string): Promise<boolean> {
    let changed = false;
    for (const [path, state] of Object.entries(room.files)) {
      if (!state.leftBehind || files.some((file) => !file.deleted && portablePathKey(file.relativePath) === portablePathKey(path))) continue;
      await this.applyRemoteDelete(room, { relativePath: path, version: state.serverVersion }, deviceName, true);
      delete room.files[path];
      changed = true;
    }
    return changed;
  }

  async isUnwatchedReplacement(room: MountedRoomState, relativePath: string): Promise<boolean> {
    const tracked = getMountedFileEntry(room, relativePath)?.[1];
    if (tracked?.leftBehind) return false;
    if (!tracked || tracked.serverSha256 !== null || !tracked.deletedSha256) return true;
    return (await this.localFingerprint(mountedPath(room, relativePath), relativePath)).sha256 !== tracked.deletedSha256;
  }

  finishUnwatchedScan(room: MountedRoomState, files: ListFilesResponse["files"]): boolean {
    const replacements = this.unwatchedReplacements.get(room);
    this.unwatchedReplacements.delete(room);
    if (!replacements?.size) return false;
    let changed = false;
    for (const file of files) {
      if (file.deleted || file.pathCollision) continue;
      const creationTime = replacements.get(portablePathKey(file.relativePath));
      if (creationTime === undefined) continue;
      const entry = getMountedFileEntry(room, file.relativePath);
      if (!entry || !entry[1].serverSha256 || entry[1].localDeleted || isReplacedNote(entry[1], file)) continue;
      const [path, state] = entry;
      if (state.localFileCreatedAt !== creationTime && this.vault.fileCreationTime?.(mountedPath(room, path)) === creationTime) {
        // The relay still has this note. This disk file is its baseline on the next startup.
        state.localFileCreatedAt = creationTime;
        changed = true;
      }
    }
    return changed;
  }

  /** A queued note whose file already equals the relay's has nothing left to send. */
  private async settleSharedText(room: MountedRoomState, path: string, state: MountedFileState, file: LiveNoteRevision): Promise<void> {
    const diskPath = mountedPath(room, path);
    if (!(await this.vault.exists(diskPath)) || await VaultSyncEngine.sha256(await this.vault.read(diskPath)) !== file.sha256 || room.files[path] !== state) return;
    room.files[path] = {
      serverVersion: file.version, serverSha256: file.sha256, localSha256: file.sha256, dirty: false,
      localFileCreatedAt: this.vault.fileCreationTime?.(diskPath),
      ...(file.fileIdentity && { fileIdentity: file.fileIdentity })
    };
    this.clearAppliedCrdtText(room, path);
  }

  /** Set for a note whose tracking names no file identity; see CrdtSessionManagerDeps.unidentifiedNote. */
  unidentifiedNote(room: MountedRoomState, relativePath: string): boolean {
    return !getMountedFileEntry(room, relativePath)?.[1]?.fileIdentity;
  }

  /** Takes the delete of a note back that the relay was not told of, when its file is there again with the relay's last
   *  text. Any other text can be of another note with the same name, and every new file is empty at first. `withdrawCreate` takes the queued create of the file back, and
   *  returns false when that is too late. Returns true when the note is kept. */
  async keepRestoredNote(room: MountedRoomState, relativePath: string, withdrawCreate: () => boolean): Promise<boolean> {
    const path = mountedPath(room, relativePath);
    if (!canBeRestoredNote(room, relativePath) || !await this.vault.exists(path)) return false;
    const sha256 = await VaultSyncEngine.sha256(await this.vault.read(path));
    const [trackedPath, state] = getMountedFileEntry(room, relativePath) ?? [];
    if (!trackedPath || !state || !canBeRestoredNote(room, relativePath)) return false;
    // A recently saved local document can already contain text that never reached the relay. `serverSha256` stays at the
    // text the note was downloaded or created with for as long as its document is open.
    if ((state.seenSha256 ?? state.serverSha256) !== sha256 || sha256 === EMPTY_TEXT_SHA256 || !withdrawCreate()) return false;
    room.files[trackedPath] = { ...state, localDeleted: false };
    return true;
  }

  /** Drops the delete of a file that waits to be sent, when a teammate has changed the file since: the delete was not
   *  meant for that text. The file is then downloaded like one that this device never had. */
  withdrawOutdatedDelete(room: MountedRoomState, file: LiveNoteRevision): boolean {
    const [path, state] = getMountedFileEntry(room, file.relativePath) ?? [];
    if (!path || !state?.localDeleted || state.renamedToRelativePath || state.serverSha256 === null || file.deleted || !file.sha256 ||
        isReplacedNote(state, file) || [state.serverSha256, state.localSha256, state.documentFileSha256, state.seenSha256, state.sharedSha256].includes(file.sha256)) return false;
    forgetNote(room, path);
    return true;
  }

  /**
   * Call before a room becomes read-only for this user. Its files take the room's text from then on, so edits that were
   * not shared are kept as conflict copies first. `isLost`: only the files for which it is true, when the user keeps
   * write access to the others. Returns the names of the edited files.
   */
  async keepUnsharedEdits(room: MountedRoomState, deviceName: string, isLost: (relativePath: string) => boolean = () => true): Promise<string[]> {
    const kept: string[] = [];
    const unsent = new Set([...(room.pendingCrdtTextPaths ?? []), ...(room.unsentCrdtTextPaths ?? [])].map(portablePathKey));
    for (const [path, state] of Object.entries(room.files)) {
      if (!isLost(path) || state.serverSha256 === null || isMountedPathBlocked(room, path) || isJournalPathProtected(room, path)) continue;
      if (state.localDeleted) {
        // Not deleted for anybody else, and never will be.
        forgetNote(room, path);
        continue;
      }
      if (!state.dirty && !unsent.has(portablePathKey(path))) continue;
      await this.crdtDisk?.flushUnsent?.(room.roomId, path);
      const diskPath = mountedPath(room, path);
      let localSha256 = state.localSha256;
      if (await this.vault.exists(diskPath)) {
        const local = await this.readContent(diskPath, path);
        localSha256 = await contentFingerprint(local);
        if (![state.serverSha256, state.seenSha256].includes(localSha256)) {
          if (!await this.hasRecoveredCopy(room, path, localSha256)) {
            await this.writeContent(await createConflictCopyPath(this.vault, diskPath, deviceName, this.now()), local);
          }
          kept.push(path);
        }
      }
      if (room.files[path] !== state) continue;
      forgetNote(room, path);
      // Version 0: the next snapshot brings the room's text, in place of the one that has its copy now.
      room.files[path] = { ...state, serverVersion: 0, localSha256, dirty: false };
      if (isCrdtEligiblePath(path)) await this.crdtDisk?.retireReplacedDocument?.(room.roomId, path, undefined, state.fileIdentity?.epoch);
    }
    return kept;
  }

  /** Releases offline renames denied by a room becoming read-only. A later grant can still replay creates. */
  async preserveUnsharedRenames(room: MountedRoomState, deviceName: string): Promise<string[]> {
    const renames = (room.pendingCrdtOperations ?? []).filter((operation) => operation.kind === "rename");
    if (renames.length === 0) return [];
    const kept: string[] = [];
    for (const { relativePath, oldRelativePath } of renames) {
      const path = mountedPath(room, relativePath);
      if (!isMountedPathBlocked(room, relativePath) && await this.vault.exists(path)) {
        await this.keepFileInTheWay(room, relativePath, deviceName);
        kept.push(relativePath);
      }
      // A matching server revision still needs to be downloaded if the local source disappeared.
      if (!await this.vault.exists(mountedPath(room, oldRelativePath))) forgetNote(room, oldRelativePath);
    }
    room.pendingCrdtOperations = room.pendingCrdtOperations?.filter((operation) => !renames.some((rename) => rename === operation));
    return kept;
  }

  /** Queues the notes whose saved document may hold unsent text. Call once no editor owns them any more. With
   *  `onCopied`, a held file stops nothing: its unsent text becomes a conflict copy, or stays listed if that fails too. */
  async queueUnsentText(room: MountedRoomState, onCopied?: (relativePath: string) => void): Promise<boolean> {
    this.crdtDisk?.markUnconfirmed?.(room.roomId);
    if (!room.unsentCrdtTextPaths?.length || !room.canPushLocalEdits) return false;
    const done = new Set<string>();
    const written: Array<[path: string, identity: FileIdentity | undefined]> = [];
    for (const relativePath of room.unsentCrdtTextPaths) {
      const [path, state] = getMountedFileEntry(room, relativePath) ?? [];
      if (isJournalPathProtected(room, relativePath)) continue;
      if (path && !state?.localDeleted && !isPendingCrdtText(room, path)) {
        try {
          await this.crdtDisk?.flushUnsent?.(room.roomId, path, onCopied && (() => onCopied(path)));
        } catch (error) {
          if (!onCopied) throw error;
          console.error(`Vault Rooms: could not keep the unsent text of "${path}" outside its document`, error);
          written.push([path, state?.fileIdentity]);
          continue;
        }
        written.push([path, state?.fileIdentity]);
      }
      done.add(portablePathKey(relativePath));
    }
    // Not before all are written: when one fails, the next try has to write what was typed in the others since.
    for (const [path, identity] of written) {
      if (!await this.vault.exists(mountedPath(room, path))) continue;
      // It may have been deleted, or its name given to another note, while the others were written.
      const state = getMountedFileEntry(room, path)?.[1];
      if (!state || state.localDeleted || (identity && state.fileIdentity && !sameFileIdentity(identity, state.fileIdentity))) continue;
      if (!isPendingCrdtText(room, path)) (room.pendingCrdtTextPaths ??= []).push(path);
    }
    room.unsentCrdtTextPaths = room.unsentCrdtTextPaths?.filter((path) => !done.has(portablePathKey(path)));
    return true;
  }

  /** Whether a queued note's document can be opened now. `complete` says that `files` lists the whole room, so a
   *  note missing from it is one the relay has never had. */
  async canOpenPendingText(room: MountedRoomState, relativePath: string, files: LiveNoteRevision[], complete: boolean): Promise<boolean> {
    const key = portablePathKey(relativePath);
    const live = files.find(file => !file.deleted && portablePathKey(file.relativePath) === key);
    if (live) return shouldDeferPendingCrdtText(room, live);
    // A tombstone belongs to a note that had the name before; the check of the tracking below knows this device's own.
    if (!complete || !room.crdtEnabled || isJournalPathProtected(room, relativePath)) return false;
    const tracked = getMountedFileEntry(room, relativePath)?.[1];
    return !tracked?.serverSha256 && !tracked?.localDeleted && this.vault.exists(mountedPath(room, relativePath));
  }

  private clearAppliedCrdtText(room: MountedRoomState, path: string): void {
    if (!isPendingCrdtText(room, path)) return;
    const key = portablePathKey(path);
    room.pendingCrdtTextPaths = room.pendingCrdtTextPaths?.filter(candidate => portablePathKey(candidate) !== key);
  }

  private async matchesCrdtDiskBaseline(room: MountedRoomState, path: string, state: MountedFileState, text: string, hash: string): Promise<boolean> {
    if (hash === state.documentFileSha256) return true;
    if (hash === state.localSha256 && !(state.fileIdentity && this.crdtDisk && documentFollowsFile(state))) return true;
    if (!state.fileIdentity || !this.crdtDisk) return false;
    return this.crdtDisk.matchesBaseline(room.roomId, path, state.fileIdentity.epoch, text);
  }

  /** The room's folder can be moved while one of its files is written. The file is then written where it is now: put
   *  under the old path, it would leave the older version in the room, to be sent as an edit. */
  private async applyRemoteContent(
    room: MountedRoomState,
    state: MountedFileState | undefined,
    diskRelativePath: string,
    relativePath: string,
    deviceName: string,
    recoveringCollision: boolean,
    replacement?: FileContent,
    hasUnsentText = false
  ): Promise<void> {
    for (;;) {
      const { mountPath } = room;
      try {
        await this.applyRemoteContentAt(room, state, mountedPath(room, diskRelativePath), relativePath, deviceName, recoveringCollision, replacement, hasUnsentText);
        if (room.mountPath === mountPath) return;
      } catch (error) {
        if (room.mountPath === mountPath) throw error;
      }
    }
  }

  private async applyRemoteContentAt(
    room: MountedRoomState,
    state: MountedFileState | undefined,
    path: string,
    relativePath: string,
    deviceName: string,
    recoveringCollision: boolean,
    replacement?: FileContent,
    hasUnsentText = false
  ): Promise<void> {
    const { mountPath } = room;
    const assertInPlace = () => {
      if (room.mountPath !== mountPath) throw new Error(`The folder of "${path}" was moved.`);
    };
    if (recoveringCollision) return this.replaceRecoveredFile(path, deviceName, replacement, assertInPlace);

    // A file with no live server baseline here never came from the relay, so the relay's version cannot
    // replace or delete it: a writer's script created while its type was blocked has no dirty flag, and its
    // type may leave the room's list before our next mount discovers it.
    const localOnly = state?.serverSha256 == null;
    const liveMarkdown = room.crdtEnabled && isCrdtEligiblePath(relativePath);
    const local = await this.vault.exists(path) ? await this.readContent(path, relativePath) : undefined;
    if (local && replacement && sameContent(local, replacement)) return;
    const key = portablePathKey(relativePath);
    const isUnsent = !liveMarkdown && room.unsentCrdtTextPaths?.some((candidate) => portablePathKey(candidate) === key);
    let changed = localOnly || hasUnsentText || (state?.dirty && liveMarkdown) || isPendingCrdtText(room, relativePath) || isUnsent;
    if (!changed && local && state) {
      const hash = await contentFingerprint(local);
      changed = liveMarkdown && "text" in local
        ? !await this.matchesCrdtDiskBaseline(room, getMountedFileEntry(room, relativePath)?.[0] ?? relativePath, state, local.text, hash)
        // A note whose live editing was switched off can have been received through its document only.
        : hash !== state.serverSha256 && (state.dirty || ![state.localSha256, state.documentFileSha256].includes(hash));
    }
    if (changed && this.vault.recoverFile) {
      if (!liveMarkdown && local && replacement) return this.keepBothInPlace(path, local, replacement, deviceName, assertInPlace);
      return this.replaceRecoveredFile(path, deviceName, replacement, assertInPlace);
    }
    if (local && changed) {
      const copy = await createConflictCopyPath(this.vault, path, deviceName, this.now());
      assertInPlace();
      await this.writeContent(copy, local);
    } else if (local && replacement && "text" in local && "text" in replacement && this.vault.writeTextIfUnchanged) {
      if (await this.vault.writeTextIfUnchanged(path, local.text, replacement.text)) return;
      return this.replaceRecoveredFile(path, deviceName, replacement, assertInPlace);
    } else if (local && replacement && "bytes" in local && "bytes" in replacement && this.vault.writeBinaryIfUnchanged) {
      // Moved away instead, the old file would take the tab that shows it along.
      if (await this.vault.writeBinaryIfUnchanged(path, local.bytes, replacement.bytes)) return;
      return this.replaceRecoveredFile(path, deviceName, replacement, assertInPlace);
    } else if (local && !replacement && liveMarkdown && this.vault.recoverFile && this.vault.trashRecoveredFile) {
      // Deletions have no conditional vault API. Compare the actual file after
      // moving it so a save immediately before the move still becomes a visible conflict copy.
      const copy = await createConflictCopyPath(this.vault, path, deviceName, this.now());
      assertInPlace();
      await this.vault.recoverFile(path, copy);
      try {
        const removeUnchangedCopy = async () => {
          // The original tab can still receive typing while the file is moving. After the
          // move, it saves into the copy. Lock it through the final save and discard.
          if (await this.crdtDisk?.saveOpenTabs?.(copy)) return;
          if (await this.vault.exists(copy) && sameContent(local, await this.readContent(copy, relativePath))) {
            await this.vault.trashRecoveredFile!(copy);
          }
        };
        if (this.crdtDisk?.withLockedOpenTabs) await this.crdtDisk.withLockedOpenTabs(copy, removeUnchangedCopy);
        else await removeUnchangedCopy();
      } catch (error) {
        // The note is gone from its name already. Keep the preserved file if cleanup fails.
        console.warn(`Vault Rooms: could not remove the temporary copy of "${relativePath}"`, error);
      }
      return;
    }
    if (replacement) {
      assertInPlace();
      await this.writeContent(path, replacement);
    } else if (await this.vault.exists(path)) {
      await this.vault.delete(path);
    }
  }

  /** Keeps a file as a copy whose name a teammate's note is about to get. */
  async keepFileInTheWay(room: MountedRoomState, relativePath: string, deviceName: string): Promise<void> {
    const path = mountedPath(room, relativePath);
    if (this.vault.recoverFile) {
      await this.replaceRecoveredFile(path, deviceName);
    } else {
      await this.writeContent(await createConflictCopyPath(this.vault, path, deviceName, this.now()), await this.readContent(path, relativePath));
      await this.vault.delete(path);
    }
    this.clearAppliedCrdtText(room, relativePath);
  }

  /**
   * Call when the relay has a note that was renamed here under another name, `destination`. Its file follows that name, or
   * goes when the note's file is there already. Text that was never shared stays where the user put it, to be shared as
   * a note of its own. `move` renames the file. Returns whether the file followed.
   */
  async followSharedRename(
    room: MountedRoomState, oldRelativePath: string, relativePath: string, destination: string, deviceName: string, move: () => Promise<boolean>
  ): Promise<boolean> {
    const path = mountedPath(room, relativePath);
    if (!await this.vault.exists(path)) return true;
    const note = getMountedFileEntry(room, oldRelativePath)?.[1];
    // Only versions that the relay has saved. Text that was sent may have been refused.
    const isShared = async (file: string) => [note?.serverSha256, note?.seenSha256].includes(await contentFingerprint(await this.readContent(file, relativePath)));
    if (!await isShared(path)) return false;
    if (portablePathKey(destination) === portablePathKey(relativePath) || await move()) return true;
    const target = mountedPath(room, destination);
    if (!await this.vault.exists(target)) return false;
    if (this.vault.recoverFile && this.vault.trashRecoveredFile) {
      // The tab stays with this file, so the one that was downloaded makes room for it.
      if (this.crdtDisk?.hasOpenTab?.(path) && !this.crdtDisk.hasOpenTab(target) && await this.isUntouched(room, destination)) {
        const downloaded = await createConflictCopyPath(this.vault, target, deviceName, this.now());
        await this.vault.recoverFile(target, downloaded);
        const moved = await move().catch(() => false);
        if (!moved) await this.vault.recoverFile(downloaded, target);
        else if (await this.isUntouched(room, destination, downloaded)) await this.vault.trashRecoveredFile(downloaded);
        if (moved) return true;
      }
      const copy = await createConflictCopyPath(this.vault, path, deviceName, this.now());
      await this.vault.recoverFile(path, copy);
      // Saved again just before it moved, it stays as a copy.
      if (await isShared(copy)) await this.vault.trashRecoveredFile(copy);
    } else {
      await this.vault.delete(path);
    }
    this.clearAppliedCrdtText(room, relativePath);
    return true;
  }

  /** True when the file, or its copy at `path`, is still what the relay sent for the note. */
  private async isUntouched(room: MountedRoomState, relativePath: string, path = mountedPath(room, relativePath)): Promise<boolean> {
    const state = getMountedFileEntry(room, relativePath)?.[1];
    return state !== undefined && !state.dirty && state.serverSha256 !== null &&
      [state.serverSha256, state.localSha256].includes(await contentFingerprint(await this.readContent(path, relativePath)));
  }

  /** Keeps `local` as a conflict copy and puts `replacement` in the file itself. Moved to the copy's name instead, the
   *  file would take the tab that shows it along, and what is typed there next would stay on this computer. */
  private async keepBothInPlace(path: string, local: FileContent, replacement: FileContent, deviceName: string, assertInPlace?: () => void): Promise<void> {
    const { vault } = this;
    const write = "text" in local && "text" in replacement
      ? vault.writeTextIfUnchanged && (() => vault.writeTextIfUnchanged!(path, local.text, replacement.text))
      : "bytes" in local && "bytes" in replacement
        ? vault.writeBinaryIfUnchanged && (() => vault.writeBinaryIfUnchanged!(path, local.bytes, replacement.bytes)) : undefined;
    if (!write) return this.replaceRecoveredFile(path, deviceName, replacement, assertInPlace);
    const copy = await createConflictCopyPath(vault, path, deviceName, this.now());
    assertInPlace?.();
    await this.writeContent(copy, local);
    if (await write()) return;
    assertInPlace?.();
    if (await vault.exists(path) && sameContent(await this.readContent(path, path), replacement)) {
      // The same version arrived twice, as the answer to an upload and as a teammate's change. The other one kept a copy.
      await vault.trashRecoveredFile?.(copy);
      return;
    }
    // Saved again since it was read. That text is only in the file.
    await this.replaceRecoveredFile(path, deviceName, replacement, assertInPlace);
  }

  private async replaceRecoveredFile(path: string, deviceName: string, replacement?: FileContent, assertInPlace?: () => void): Promise<void> {
    if (!this.vault.recoverFile) throw new Error("This vault adapter cannot safely recover a paused file.");
    const copyPath = await createConflictCopyPath(this.vault, path, deviceName, this.now());
    assertInPlace?.();
    await this.vault.recoverFile(path, copyPath, replacement);
  }

  async listLocalPathCollisions(room: MountedRoomState): Promise<Array<{ key: string; paths: string[] }>> {
    const scoped = this.scanLocalPathCollisions(room);
    if (scoped) return scoped;
    const groups = new Map<string, string[]>();
    const mountSegments = room.mountPath.split("/").filter(Boolean);
    for (const path of await this.vault.list(room.mountPath)) {
      const segments = path.split("/");
      if (!mountSegments.every((segment, index) => portablePathKey(segment) === portablePathKey(segments[index] ?? ""))) continue;
      const relativePath = segments.slice(mountSegments.length).join("/");
      if (!relativePath || isConflictCopyPath(relativePath) || relativePath.split("/").some(segment => segment.startsWith("."))) continue;
      const key = portablePathKey(relativePath);
      const paths = groups.get(key) ?? [];
      if (!paths.includes(relativePath)) paths.push(relativePath);
      groups.set(key, paths);
    }
    const collisions = [...groups].filter(([, paths]) => paths.length > 1).map(([key, paths]) => ({ key, paths }));
    room.pathLocalCollisionKeys = [...new Set([...(room.pathLocalCollisionKeys ?? []), ...collisions.map(group => group.key)])];
    room.pathCollisionPaths = [...new Set([...(room.pathCollisionPaths ?? []), ...collisions.flatMap(group => group.paths)])];
    return collisions;
  }

  scanLocalPathCollisions(room: MountedRoomState): Array<{ key: string; paths: string[] }> | undefined {
    if (!this.vault.pathCollisions) return undefined;
    const collisions = this.vault.pathCollisions(room.mountPath);
    // A manual rename can remove the disk alias while an old CRDT identity/intent remains.
    // Only explicit preservation releases that prior quarantine.
    room.pathLocalCollisionKeys = [...new Set([...(room.pathLocalCollisionKeys ?? []), ...collisions.map(group => group.key)])];
    room.pathCollisionPaths = [...new Set([...(room.pathCollisionPaths ?? []), ...collisions.flatMap(group => group.paths)])];
    return collisions;
  }

  /** An authoritative snapshot also resolves abandoned paths that no longer exist remotely. */
  async recoverAbsentSnapshotPaths(room: MountedRoomState, files: Array<{ relativePath: string }>, deviceName: string): Promise<boolean> {
    const present = new Set(files.map(file => portablePathKey(file.relativePath)));
    let changed = false;
    for (const key of [...(room.pathRecoveryKeys ?? [])]) {
      if (present.has(portablePathKey(key)) || isMountedPathBlocked(room, key, true)) continue;
      if (room.pendingCrdtTextPaths?.some(path => portablePathKey(path) === portablePathKey(key)) ||
        isJournalPathProtected(room, key)) continue;
      const path = getMountedFileEntry(room, key)?.[0] ?? room.pathCollisionPaths?.find(path => portablePathKey(path) === portablePathKey(key)) ?? key;
      try {
        await this.applyRemoteDelete(room, { relativePath: path, version: getMountedFileEntry(room, path)?.[1].serverVersion ?? 0 }, deviceName, true, true);
        completePathRecovery(room, path);
      } catch (error) {
        (room.pathRecoveryErrors ??= {})[portablePathKey(key)] = error instanceof Error ? error.message : String(error);
      }
      changed = true;
    }
    return changed;
  }

  async repairLocalPathCollision(room: MountedRoomState, exactRelativePath: string, newRelativePath: string, options: LocalPathRepairOptions): Promise<void> {
    assertPortablePath(newRelativePath);
    const key = portablePathKey(exactRelativePath);
    if (key === portablePathKey(newRelativePath)) throw new Error("Choose a distinct name, not another spelling of the same path.");
    if (isMountedPathBlocked(room, newRelativePath) || getMountedFileEntry(room, newRelativePath) || await this.vault.exists(mountedPath(room, newRelativePath))) {
      throw new Error("The destination already exists or is paused.");
    }
    if (!this.vault.renameExact) throw new Error("This vault adapter cannot repair an exact local path.");
    const collisions = await this.listLocalPathCollisions(room);
    const wasLocallyColliding = room.pathLocalCollisionKeys?.includes(key);
    const paths = [...new Set([exactRelativePath, ...(collisions.find(group => group.key === key)?.paths ?? []),
      ...Object.keys(room.files).filter(path => pathMatchesKey(path, key)),
      ...(await this.vault.list(room.mountPath)).map(path => path.split("/").slice(room.mountPath.split("/").filter(Boolean).length).join("/")).filter(path => pathMatchesKey(path, key)),
      ...(room.pathCollisionPaths ?? []).filter(path => pathMatchesKey(path, key))])];
    if ((room.pendingCrdtOperations ?? []).some(operation => pathMatchesKey(operation.relativePath, key) ||
      (operation.kind === "rename" && pathMatchesKey(operation.oldRelativePath, key)))) {
      throw new Error("Preserve and retire the uncertain structural intent before renaming this local file.");
    }
    this.pauseLocalRecovery(room, paths);
    await options.persist();
    await options.preserveCrdt(paths);
    const backup = Object.fromEntries(Object.entries(room.files).filter(([path]) => pathMatchesKey(path, key)).map(([path, state]) => [path, { ...state }]));
    (room.pathRepairBackups ??= []).push({ repairedAt: this.now().toISOString(), files: backup, operations: [] });
    await options.persist();
    const isFolder = this.vault.isFolderExact?.(mountedPath(room, exactRelativePath)) ?? paths.some(path => path.startsWith(`${exactRelativePath}/`));
    const selected = paths.filter(path => path === exactRelativePath || path.startsWith(`${exactRelativePath}/`));
    const descendants = selected.filter(path => path !== exactRelativePath && !isConflictCopyPath(path) && !path.split("/").some(segment => segment.startsWith(".")));
    const newPaths = isFolder ? descendants.map(path => newRelativePath + path.slice(exactRelativePath.length)) : [newRelativePath];
    if (newPaths.some(path => getMountedFileEntry(room, path) || isMountedPathBlocked(room, path))) {
      throw new Error("The destination already exists or is paused.");
    }
    const source = mountedPath(room, exactRelativePath);
    const destination = mountedPath(room, newRelativePath);
    const repairPaths = [key, portablePathKey(newRelativePath)];
    const busy = localRepairs.get(room) ?? [];
    if (repairPaths.some(path => busy.some(active => pathMatchesKey(path, active) || pathMatchesKey(active, path)))) {
      throw new Error("A local repair of these paths is already running.");
    }
    localRepairs.set(room, busy);
    busy.push(...repairPaths);
    let restore: (() => Promise<void>) | void = undefined;
    let moved = false;
    const removed = new Map<string, MountedFileState>();
    const installed = new Map<string, MountedFileState>();
    const queuedText = new Set<string>();
    try {
      restore = await this.vault.renameExact(source, destination);
      moved = true;
      const remainingCollisions = await this.listLocalPathCollisions(room);
      // The old identity is pulled afresh only after its files/caches have been preserved.
      for (const [path, state] of Object.entries(room.files)) {
        if (!pathMatchesKey(path, key)) continue;
        removed.set(path, state);
        delete room.files[path];
      }
      for (const path of newPaths) {
        const state = { serverVersion: 0, serverSha256: null, localSha256: null, dirty: true };
        installed.set(path, state);
        room.files[path] = state;
        if (room.crdtEnabled && isCrdtEligiblePath(path) && !isPendingCrdtText(room, path)) {
          (room.pendingCrdtTextPaths ??= []).push(path);
          queuedText.add(path);
        }
      }
      if (isFolder) {
        room.pathRecoveryKeys = room.pathRecoveryKeys?.filter(path => portablePathKey(path) !== key);
        room.pathCollisionPaths = room.pathCollisionPaths?.filter(path => portablePathKey(path) !== key);
      }
      room.pathLocalCollisionKeys = [...new Set([...(room.pathLocalCollisionKeys ?? []).filter(path => portablePathKey(path) !== key), ...remainingCollisions.map(group => group.key)])];
      await options.persist();
    } catch (error) {
      this.pauseLocalRecovery(room, paths);
      try {
        if (restore) await restore();
        else if (moved) await this.vault.renameExact(destination, source);
      } catch (rollbackError) {
        this.pauseLocalRecovery(room, [newRelativePath, ...newPaths]);
        throw new Error(`Could not save the repair or restore "${exactRelativePath}". The files at "${newRelativePath}" are paused.`, {
          cause: new AggregateError([error, rollbackError])
        });
      }
      for (const [path, state] of installed) {
        if (room.files[path] !== state) continue;
        delete room.files[path];
        if (queuedText.has(path)) room.pendingCrdtTextPaths = room.pendingCrdtTextPaths?.filter(candidate => candidate !== path);
      }
      for (const [path, state] of removed) room.files[path] ??= state;
      if (wasLocallyColliding && !room.pathLocalCollisionKeys?.includes(key)) (room.pathLocalCollisionKeys ??= []).push(key);
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    } finally {
      for (const path of repairPaths) busy.splice(busy.indexOf(path), 1);
      if (busy.length === 0) localRepairs.delete(room);
    }
  }

  async abandonAmbiguousLocalPathIntents(room: MountedRoomState, relativePath: string, options: LocalPathRepairOptions): Promise<void> {
    const keys = new Set([portablePathKey(relativePath)]);
    const operations = room.pendingCrdtOperations ?? [];
    // Preserve the whole connected rename chain; dropping only its first link can replay a
    // destructive follower against the survivor later.
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const operation of operations) {
        const paths = [operation.relativePath, ...(operation.kind === "rename" ? [operation.oldRelativePath] : [])];
        if (!paths.some(path => [...keys].some(key => pathMatchesKey(path, key)))) continue;
        for (const path of paths) if (!keys.has(portablePathKey(path))) { keys.add(portablePathKey(path)); expanded = true; }
      }
    }
    const affected = operations.filter(operation => [...keys].some(key => pathMatchesKey(operation.relativePath, key) ||
      (operation.kind === "rename" && pathMatchesKey(operation.oldRelativePath, key))));
    const files = Object.fromEntries(Object.entries(room.files).filter(([path]) => [...keys].some(key => pathMatchesKey(path, key))).map(([path, state]) => [path, { ...state }]));
    const paths = [...new Set([...keys, ...Object.keys(files), ...(room.pathCollisionPaths ?? []).filter(path => keys.has(portablePathKey(path))),
      ...affected.flatMap(operation => [operation.relativePath, ...(operation.kind === "rename" ? [operation.oldRelativePath] : [])])])];
    this.pauseLocalRecovery(room, paths);
    await options.persist();
    await options.preserveCrdt(paths);
    (room.pathRepairBackups ??= []).push({ repairedAt: this.now().toISOString(), files, operations: affected.map(operation => ({ ...operation })) });
    await options.persist();
    const remainingCollisions = await this.listLocalPathCollisions(room);
    const beforeRetirement = room.pendingCrdtOperations ?? [];
    const retired = beforeRetirement.filter(operation => affected.includes(operation));
    const priorTextPaths = room.pendingCrdtTextPaths;
    const removed = new Map<string, MountedFileState>();
    room.pendingCrdtOperations = beforeRetirement.filter(operation => !retired.includes(operation));
    room.pendingCrdtTextPaths = priorTextPaths?.filter(path => ![...keys].some(key => pathMatchesKey(path, key)));
    for (const path of Object.keys(files)) {
      const state = room.files[path];
      if (state) removed.set(path, state);
      delete room.files[path];
    }
    room.pathLocalCollisionKeys = [...new Set([...(room.pathLocalCollisionKeys ?? []).filter(path => !keys.has(portablePathKey(path))), ...remainingCollisions.map(group => group.key)])];
    const folders = paths.filter(path => this.vault.isFolderExact?.(mountedPath(room, path)));
    room.pathRecoveryKeys = room.pathRecoveryKeys?.filter(key => !folders.some(path => portablePathKey(path) === portablePathKey(key)));
    room.pathCollisionPaths = room.pathCollisionPaths?.filter(path => !folders.some(folder => portablePathKey(folder) === portablePathKey(path)));
    try {
      await options.persist();
    } catch (error) {
      this.pauseLocalRecovery(room, paths);
      for (const [path, state] of removed) room.files[path] ??= state;
      const current = room.pendingCrdtOperations ?? [];
      const retiredIds = new Set(retired.map(operation => operation.operationId));
      const currentById = new Map(current.map(operation => [operation.operationId, operation]));
      // Other paths keep syncing while settings save awaits. Restore only retired intentions;
      // never replace the current journal/text list and discard newly queued unrelated edits.
      room.pendingCrdtOperations = [
        ...beforeRetirement.flatMap(operation => {
          const existing = currentById.get(operation.operationId);
          currentById.delete(operation.operationId);
          return existing ?? (retiredIds.has(operation.operationId) ? operation : []);
        }),
        ...currentById.values()
      ];
      room.pendingCrdtTextPaths = [...new Set([...(priorTextPaths ?? []).filter(path => [...keys].some(key => pathMatchesKey(path, key))), ...(room.pendingCrdtTextPaths ?? [])])];
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
  }

  private pauseLocalRecovery(room: MountedRoomState, paths: string[]): void {
    room.pathRecoveryKeys = [...new Set([...(room.pathRecoveryKeys ?? []), ...paths.map(portablePathKey)])];
    room.pathCollisionPaths = [...new Set([...(room.pathCollisionPaths ?? []), ...paths])];
  }

  async pushLocalChange(room: MountedRoomState, relativePath: string, deviceName: string): Promise<void> {
    if (isConflictCopyPath(relativePath) || isMountedPathBlocked(room, relativePath) || isRoomBlockedFileType(room, relativePath)) {
      return;
    }
    const path = mountedPath(room, relativePath);
    // A queued push can reach here after the file is already gone again by the time it actually
    // runs (e.g. a debounced rename-away, or an A->B->A bounce within one debounce window) - push
    // against final on-disk state, not the stale event that scheduled this call, so a file that no
    // longer exists locally is simply not pushed instead of throwing "file not found".
    if (!(await this.vault.exists(path))) {
      return;
    }
    const localFileCreatedAt = this.vault.fileCreationTime?.(path);
    const local = await this.readContent(path, relativePath, { forPush: true });
    const entry = getMountedFileEntry(room, relativePath);
    const trackedPath = entry?.[0] ?? relativePath;
    const current = entry?.[1];
    const localSha = await contentFingerprint(local);
    if (room.files[trackedPath]?.localDeleted || current?.awaitingRemoteDelete) return;
    if (current?.serverSha256 === localSha) {
      if (room.files[trackedPath] === current) {
        room.files[trackedPath] = { ...current, localSha256: localSha, localFileCreatedAt, dirty: false, localDeleted: false };
        this.onEditUndone?.(room.roomId, trackedPath);
      }
      return;
    }

    // A tombstoned entry (serverSha256: null, from applyRemoteDelete) or a never-tracked file
    // (current undefined) both mean "no live server content to base a write on," so baseVersion
    // must be 0 - only trust current.serverVersion as a real prior version when serverSha256 is
    // non-null. Otherwise a file recreated after a remote delete would send the tombstone's real
    // (non-zero) version and the server would unconditionally reject it with FILE_DELETED.
    const baseVersion = current?.serverSha256 != null ? current.serverVersion : 0;
    if (baseVersion === 0) assertPortablePath(relativePath);
    // An embedded 0.3.0 relay refuses a raw PUT without a body, and an empty file gains nothing from raw.
    const rawBinary = "bytes" in local && local.bytes.byteLength > 0 ? this.api.rawBinary : undefined;
    const generation = rawBinary?.capability.generation() ?? 0;
    const raw = rawBinary?.capability.httpEnabled(generation) ? rawBinary : undefined;
    const advertisedLimit = this.api.rawBinary?.capability.relayMaxFileBytes();
    if (advertisedLimit !== undefined && ("bytes" in local ? local.bytes.byteLength : new TextEncoder().encode(local.text).length) > advertisedLimit) {
      throw Object.assign(new Error("The file exceeds the server's size limit."), { code: "FILE_TOO_LARGE" });
    }
    try {
      const result = "bytes" in local && raw
        ? await raw.writeFileRawBytes(room.roomId, trackedPath, baseVersion, local.bytes)
        : await this.api.writeFile(room.roomId, trackedPath, baseVersion, "bytes" in local ? bytesToBase64(local.bytes) : local.text);
      const latest = room.files[trackedPath];
      if (room.unmounted || (!latest && current) || (latest && latest.serverVersion >= result.version)) return;
      if (latest && (latest.serverVersion !== current?.serverVersion || latest.serverSha256 !== current.serverSha256)) {
        // A teammate's version arrived meanwhile and took the file, and the relay then put this one in its place: the
        // owner's always wins. Left as it is, the file would be sent as the owner's next edit.
        await this.applyRemoteChange(room, { relativePath: trackedPath, version: result.version, sha256: result.sha256,
          ...(latest.fileIdentity && { fileIdentity: latest.fileIdentity }), ...("bytes" in local ? { bytes: local.bytes } : { content: local.text, contentEncoding: "utf8" as const }) }, deviceName);
        return;
      }
      const pending = latest !== current ? latest : undefined;
      room.files[trackedPath] = {
        ...pending,
        serverVersion: result.version,
        serverSha256: result.sha256,
        localSha256: localSha,
        localFileCreatedAt,
        dirty: pending?.dirty ?? false,
        // Deleted during the upload: the relay's text is now the one this device had just sent.
        ...(pending?.localDeleted && pending.deleteExpectedHashes && {
          deleteExpectedHashes: [...new Set([...pending.deleteExpectedHashes, result.sha256])]
        })
      };
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "FILE_DELETED" && current && room.files[trackedPath] === current) {
        current.awaitingRemoteDelete = true;
        throw error;
      }
      if ((error as { code?: unknown } | null)?.code === "NOT_FOUND" && current && baseVersion > 0 && room.files[trackedPath] === current) {
        // A restored database may lack the file. A base-0 write cannot replace a surviving revision.
        room.files[trackedPath] = { ...current, serverVersion: 0, serverSha256: null };
        await this.pushLocalChange(room, relativePath, deviceName);
        return;
      }
      if (isVersionConflict(error)) {
        if (room.unmounted || room.files[trackedPath] !== current || mountedPath(room, relativePath) !== path) return;
        const { serverVersion: version, serverSha256: sha256, serverContent: content } = error;
        await this.keepBothAfterPushConflict(path, trackedPath, room, local, { relativePath, version, sha256, content }, deviceName, baseVersion);
        return;
      }
      const isNameTaken = baseVersion === 0 && (error as { code?: unknown } | null)?.code === "FILE_EXISTS";
      // A raw conflict names the server copy without carrying it. Without that metadata the writer may not
      // read the file, so the push fails as a base64 conflict without `serverContent` does.
      if (!isNameTaken && (!raw || !isRawVersionConflict(error))) throw error;
      const { canPushLocalEdits } = room;
      const server = isNameTaken
        ? await this.readFileOfTakenName(room, trackedPath, generation, error)
        : await readConflictingRevision(raw!, room.roomId, trackedPath, generation, error as Parameters<typeof readConflictingRevision>[4]);
      if (!server) return;
      // Reading took another request. Unless everything the push started from still holds, leave the file and
      // its dirty flag alone; the coordinator's normal triggers push it again.
      if (!(await this.vault.exists(path)) || (await this.localFingerprint(path, relativePath)).sha256 !== localSha) return;
      if (
        room.unmounted || room.canPushLocalEdits !== canPushLocalEdits || mountedPath(room, relativePath) !== path ||
        isMountedPathBlocked(room, relativePath) || isRoomBlockedFileType(room, relativePath) ||
        getMountedFileEntry(room, relativePath)?.[1] !== current || (raw && raw.capability.generation() !== generation)
      ) return;
      await this.keepBothAfterPushConflict(path, trackedPath, room, local, server, deviceName, baseVersion);
    }
  }

  /** Somebody else created a file of this name first. Undefined when it is gone again or has changed since. */
  private async readFileOfTakenName(room: MountedRoomState, relativePath: string, generation: number, taken: unknown): Promise<RemoteFileContent | undefined> {
    const { serverVersion } = taken as { serverVersion?: unknown };
    try {
      const server = typeof serverVersion === "number"
        ? await pullRemoteFile(this.api, room, { relativePath, version: serverVersion, sha256: null }, generation)
        : await this.api.readFile(room.roomId, relativePath);
      if (server === "check_failed") throw Object.assign(new Error("The download did not match the server's file. It will be tried again."), { cause: taken });
      return server === "retry_later" ? undefined : server;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "PERMISSION_DENIED") throw taken;
      if (code === "NOT_FOUND" || code === "FILE_DELETED") return undefined;
      throw error;
    }
  }

  private async keepBothAfterPushConflict(
    path: string,
    trackedPath: string,
    room: MountedRoomState,
    local: FileContent,
    server: RemoteFileContent,
    deviceName: string,
    baseVersion: number
  ): Promise<void> {
    const noLongerCurrent = new Error("The file is no longer the one that was being sent.");
    const assertCurrent = () => {
      const newest = getMountedFileEntry(room, trackedPath)?.[1]?.serverVersion ?? 0;
      // A relay restored from a backup answers with an older version than the one the push was based on.
      if (room.unmounted || mountedPath(room, server.relativePath) !== path || (newest > server.version && newest !== baseVersion)) throw noLongerCurrent;
    };
    const replacement = incomingContent(server);
    try {
      if (!sameContent(local, replacement)) {
        if (this.vault.recoverFile) {
          await this.keepBothInPlace(path, local, replacement, deviceName, assertCurrent);
        } else {
          await this.writeContent(await createConflictCopyPath(this.vault, path, deviceName, this.now()), local);
          assertCurrent();
          await this.writeContent(path, replacement);
        }
      }
      const localSha256 = await receivedFingerprint(server);
      assertCurrent();
      room.files[trackedPath] = { serverVersion: server.version, serverSha256: server.sha256, localSha256, dirty: false };
    } catch (error) {
      if (error !== noLongerCurrent) throw error;
    }
  }

  /**
   * Pushes a local delete of `relativePath` to the server. If the path was never pushed (no
   * tracked server version) - or is already a server-side tombstone - there is nothing to delete
   * remotely, so this just drops the local tracking entry. Mirrors pushLocalChange's final-state
   * check: if the file has reappeared on disk by the time this actually runs (e.g. an A->B->A
   * rename bounce within one debounce window), the delete is skipped rather than deleting a file
   * that's actually back - whatever recreated it will push its own create/modify separately.
   */
  async pushLocalDelete(room: MountedRoomState, relativePath: string, options: { renamedToRelativePath?: string } = {}): Promise<void> {
    const id = `${room.roomId}\0${portablePathKey(relativePath)}`;
    this.deletesInFlight.add(id);
    try {
      await this.sendLocalDelete(room, relativePath, options);
    } finally {
      this.deletesInFlight.delete(id);
    }
  }

  private async sendLocalDelete(room: MountedRoomState, relativePath: string, options: { renamedToRelativePath?: string }): Promise<void> {
    if (isConflictCopyPath(relativePath) || isMountedPathBlocked(room, relativePath)) {
      return;
    }
    const entry = getMountedFileEntry(room, relativePath);
    const trackedPath = entry?.[0] ?? relativePath;
    const current = entry?.[1];
    if (!current || current.serverSha256 === null) {
      if (!current?.deletedSha256) delete room.files[trackedPath];
      return;
    }
    const path = mountedPath(room, relativePath);
    let deleted: Awaited<ReturnType<RelayFileApi["deleteFile"]>> | undefined;
    // A file that was renamed to this name belongs to another note, which gets the name after this delete.
    const key = portablePathKey(relativePath);
    const pendingDeletes = pendingDeleteKeys(room);
    const takenByRename = room.pendingCrdtOperations?.some((operation) =>
      portablePathKey(operation.relativePath) === key && isBehindDelete(operation, pendingDeletes)) ?? false;
    if (!options.renamedToRelativePath && !takenByRename && await this.vault.exists(path)) {
      const { sha256 } = await this.localFingerprint(path, relativePath);
      if (room.files[trackedPath] === current) {
        room.files[trackedPath] = { ...current, localDeleted: false, dirty: sha256 !== current.serverSha256 };
      }
      return;
    }
    if (isCrdtEligiblePath(trackedPath)) {
      // The relay may have enabled live editing since the room mode was last read. Until it
      // confirms guarded deletes, keep the original delete pending for any Markdown room.
      if (!this.relay.guardedDeletes()) {
        throw Object.assign(new Error("The server must be upgraded before this deleted note can be removed from the room."), {
          code: "DELETE_NEEDS_RELAY_UPGRADE"
        });
      }
      // No fresh read by name here: the tracked version or identity belongs to the removed local note.
      const knownHashes = current.deleteExpectedHashes ?? knownDeleteHashes(current);
      const checksLiveText = this.relay.guardedCrdtContentDeletes?.();
      if (room.crdtEnabled && checksLiveText === false && knownHashes.length === 1 && knownHashes[0] === EMPTY_TEXT_SHA256) {
        throw Object.assign(new Error("Upgrade the relay before deleting an empty live note for everyone."), { code: "DELETE_NEEDS_RELAY_UPGRADE" });
      }
      const expectedHashes = checksLiveText && knownHashes.length ? knownHashes : undefined;
      const guard = { identity: current.fileIdentity, ...(expectedHashes && { expectedHashes }) };
      current.deleteSent = true;
      try {
        if (checksLiveText && !expectedHashes) {
          throw Object.assign(new Error("No known text for this shared note."), { code: "CRDT_DELETE_TARGET_CHANGED" });
        }
        try {
          deleted = await this.api.deleteFile(room.roomId, trackedPath, current.serverVersion, guard);
        } catch (error) {
          // Tracked before identities were saved: live edits may have moved the version on. The unguarded
          // request has the relay match the tracked version against the note's own history, and it refuses
          // whenever that history cannot rule out a replacement. It still compares the text.
          if (current.fileIdentity || room.crdtEnabled === false || (error as { code?: unknown } | null)?.code !== "VERSION_CONFLICT") throw error;
          if (expectedHashes && !this.relay.guardedCrdtHistoryDeletes?.()) {
            throw Object.assign(new Error("Upgrade the relay before deleting this older tracked note for everyone."), { code: "DELETE_NEEDS_RELAY_UPGRADE" });
          }
          deleted = await (expectedHashes ? this.api.deleteFile(room.roomId, trackedPath, current.serverVersion, { byHistory: true, expectedHashes })
            : this.api.deleteFile(room.roomId, trackedPath, current.serverVersion));
        }
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (typeof code === "string" && !isTransportFailure(error)) delete current.deleteSent;
        if (code === "PERMISSION_DENIED" && room.files[trackedPath] === current && !options.renamedToRelativePath) {
          forgetNote(room, trackedPath);
          throw Object.assign(new Error("You do not have permission to delete this note. Its current version stays shared."), { code: "CRDT_DELETE_TARGET_CHANGED", cause: error });
        }
        if ((code === "FILE_DELETED" || code === "NOT_FOUND") && room.files[trackedPath] === current) {
          delete room.files[trackedPath];
          return;
        }
        if ((code === "CRDT_STALE_EPOCH" || code === "VERSION_CONFLICT" || code === "CRDT_DELETE_TARGET_CHANGED") && room.files[trackedPath] === current) {
          const conflict = error as { serverVersion?: number; serverSha256?: string };
          if (code === "VERSION_CONFLICT" && room.crdtEnabled === false && current.fileIdentity && conflict.serverVersion &&
              conflict.serverSha256 && [current.serverSha256, current.seenSha256, current.sharedSha256].includes(conflict.serverSha256)) {
            await this.api.deleteFile(room.roomId, trackedPath, conflict.serverVersion, guard);
            if (room.files[trackedPath] === current) delete room.files[trackedPath];
            return;
          }
          // The relay did not confirm the old target. Let the next snapshot bring back what is shared now.
          if (!options.renamedToRelativePath) delete room.files[trackedPath];
          throw Object.assign(new Error("The shared note changed before it could be deleted. Its current version stays in the room."), {
            code: "CRDT_DELETE_TARGET_CHANGED", cause: error
          });
        }
        throw error;
      }
    } else {
      try {
        deleted = await this.api.deleteFile(room.roomId, trackedPath, current.serverVersion);
      } catch (error) {
        const { code } = error as { code?: unknown };
        if (code !== "FILE_DELETED" && code !== "NOT_FOUND") throw error;
      }
    }
    const made = room.files[trackedPath];
    if (made === current) {
      if (deleted?.deletedSha256) {
        room.files[trackedPath] = { serverVersion: deleted.version, serverSha256: null, localSha256: null, deletedSha256: deleted.deletedSha256, dirty: false };
      } else {
        delete room.files[trackedPath];
      }
    }
    // The user made the file again meanwhile, and it is a new one.
    else if (deleted && made?.dirty && !made.localDeleted && made.serverVersion === current.serverVersion && made.serverSha256 === current.serverSha256) {
      room.files[trackedPath] = { serverVersion: deleted.version, serverSha256: null, localSha256: null, dirty: true };
    }
  }

  /** Settle a spelling-only rename without removing a teammate's newer version. */
  async pushCaseRenameDelete(room: MountedRoomState, oldPath: string, newPath: string, deviceName: string): Promise<boolean> {
    const tracked = getMountedFileEntry(room, oldPath)?.[1];
    try {
      await this.pushLocalDelete(room, oldPath, { renamedToRelativePath: newPath });
      return true;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== "VERSION_CONFLICT" || !tracked) throw error;
      const remote = await this.api.readFile(room.roomId, oldPath);
      const entry = getMountedFileEntry(room, oldPath);
      if (room.unmounted || entry?.[1] !== tracked) return false;
      // Keep the local edit if there is one, and continue syncing against the surviving server name.
      tracked.localDeleted = false;
      delete tracked.renamedToRelativePath;
      await this.applyRemoteChange(room, remote, deviceName);
      return false;
    }
  }

  /**
   * Resolves a local conflict copy against its canonical file. Conflict copies never sync (see
   * isConflictCopyPath checks above) - they're purely a local safety net - so this only ever
   * touches files on this one device:
   * - "mine": overwrite the canonical file with the conflict copy's content and push it as a new
   *   version, then remove the now-redundant conflict copy.
   * - "theirs": keep the canonical file as-is (it already holds the version that won) and just
   *   remove the conflict copy.
   */
  async resolveConflict(room: MountedRoomState, relativePath: string, conflictRelativePath: string, keep: "mine" | "theirs", deviceName: string): Promise<void> {
    const conflictPath = mountedPath(room, conflictRelativePath);
    if (keep === "theirs") {
      if (await this.vault.exists(conflictPath)) {
        await this.vault.delete(conflictPath);
      }
      return;
    }
    if (!(await this.vault.exists(conflictPath))) {
      // Someone (or a previous click) already removed the conflict copy - nothing left to keep.
      return;
    }
    const canonical = canonicalPathForConflictCopy(conflictRelativePath);
    // A file can have a name of its own that ends like a shortened one. Only a copy whose name is about as long as
    // names can be was shortened.
    const isLong = Buffer.byteLength(conflictRelativePath.slice(conflictRelativePath.lastIndexOf("/") + 1)) > MAX_FILE_NAME_BYTES - 55;
    if (canonical && (SHORTENED.test(canonical) || (isLong && LEGACY_SHORTENED.test(canonical)))) {
      const paths = await this.vault.list(room.mountPath);
      const original = originalOfConflictCopy(conflictPath, paths);
      if (original === mountedPath(room, canonical)) {
        const dot = canonical.lastIndexOf(".");
        const extension = dot > canonical.lastIndexOf("/") + 1 ? canonical.slice(dot) : "";
        const stem = canonical.slice(0, canonical.length - extension.length);
        for (let number = 1; number <= 999; number++) {
          const target = number === 1 ? canonical : `${stem} ${number}${extension}`;
          const targetPath = mountedPath(room, target);
          if (getMountedFileEntry(room, target) || isJournalPathProtected(room, target) || await this.vault.exists(targetPath)) continue;
          if (await this.vault.rename(conflictPath, targetPath)) {
            // The watcher shares a live note, as below.
            if (!isSharedByWatcher(room, target)) await this.pushLocalChange(room, target, deviceName);
            return;
          }
        }
        throw new Error("Choose a free name for the conflict copy before keeping it.");
      }
      if (original !== mountedPath(room, relativePath)) {
        throw new Error("The original file changed while resolving this conflict. Reopen the conflict and try again.");
      }
    }
    const path = mountedPath(room, relativePath);
    await this.writeContent(path, await this.readContent(conflictPath, relativePath));
    if (await this.vault.exists(conflictPath)) {
      await this.vault.delete(conflictPath);
    }
    // The watcher has seen the write and sends it through the note's document. The relay takes no whole file for it.
    if (isSharedByWatcher(room, relativePath)) return;
    await this.pushLocalChange(room, relativePath, deviceName);
  }

  /**
   * Re-hashes every already-tracked file's on-disk content against what was last synced, marking
   * it dirty if they no longer match. The watcher that normally marks a file dirty on edit (see
   * pushCoordinator.ts) is off while a room is unmounted, so an edit made during that window would
   * otherwise be invisible on remount - mountRoom()'s listing-driven loop would see the server
   * version unchanged, skip the file, and never notice the local edit exists, let alone protect it
   * with a conflict copy. Call this before that loop on every (re)mount so such edits are treated
   * as dirty-equivalent, matching normal dirty-file handling in applyRemoteChange/applyRemoteDelete.
   * For live Markdown, consult the saved document because ordinary version tracking can be stale.
   * Already-dirty files and files with no local copy to compare are left untouched.
   */
  async reconcileLocalEdits(room: MountedRoomState, afterUnwatched = false): Promise<boolean> {
    // Read-only rooms always defer to server content.
    if (!(room.canPushLocalEdits ?? false)) {
      return false;
    }
    let changed = false;
    const pendingText = new Set(room.pendingCrdtTextPaths?.map(portablePathKey));
    const unsentText = new Set(room.unsentCrdtTextPaths?.map(portablePathKey));
    for (const [relativePath, tracked] of Object.entries(room.files)) {
      if (!resolveCanPushLocalEdits(undefined, room, relativePath) || isMountedPathBlocked(room, relativePath) || isRoomBlockedFileType(room, relativePath) || tracked.dirty ||
          tracked.localDeleted || tracked.renamedToRelativePath || tracked.serverSha256 === null || isJournalPathProtected(room, relativePath)) {
        continue;
      }
      const path = mountedPath(room, relativePath);
      if (!(await this.vault.exists(path))) {
        continue;
      }
      const key = portablePathKey(relativePath);
      const creationTime = this.vault.fileCreationTime?.(path);
      if (afterUnwatched && tracked.localFileCreatedAt !== undefined && creationTime !== undefined &&
          creationTime !== tracked.localFileCreatedAt && !pendingText.has(key) && !unsentText.has(key)) {
        const replacements = this.unwatchedReplacements.get(room) ?? new Map<string, number>();
        this.unwatchedReplacements.set(room, replacements.set(key, creationTime));
      }
      const liveMarkdown = room.crdtEnabled && isCrdtEligiblePath(relativePath);
      if (liveMarkdown) {
        if (pendingText.has(key)) continue;
        const text = await this.vault.read(path);
        const hash = await VaultSyncEngine.sha256(text);
        const matches = await this.matchesCrdtDiskBaseline(room, relativePath, tracked, text, hash).catch((error: unknown) => {
          // Another program holds the saved document. The file is compared with it once it opens, and the other files go on.
          console.error(`Vault Rooms: could not compare "${relativePath}" with its saved document yet`, error);
          return false;
        });
        if (room.files[relativePath] !== tracked) continue;
        if (matches && tracked.localFileCreatedAt === undefined && creationTime !== undefined) {
          tracked.localFileCreatedAt = creationTime;
          changed = true;
        }
        if (matches && tracked.localSha256 !== hash) {
          tracked.localSha256 = hash;
          changed = true;
        } else if (!matches && !isPendingCrdtText(room, relativePath)) {
          (room.pendingCrdtTextPaths ??= []).push(relativePath);
          changed = true;
        }
        continue;
      }
      const { sha256: localSha } = await this.localFingerprint(path, relativePath);
      if (room.files[relativePath] !== tracked) continue;
      if (tracked.localFileCreatedAt === undefined && creationTime !== undefined && localSha === tracked.localSha256) {
        tracked.localFileCreatedAt = creationTime;
        changed = true;
      }
      if (localSha !== tracked.localSha256) {
        room.files[relativePath] = { ...tracked, localSha256: localSha, dirty: true };
        changed = true;
      }
    }
    return changed;
  }
}

/**
 * Turns a received body into vault content, decoding legacy base64 once so nothing later handles the
 * encoded text. `contentEncoding`, when supplied, is the relay's authoritative classification
 * (2026-08-03) and is trusted over this device's own `isEligibleBinaryPath` guess. The guess applies
 * only to a relay that predates the field.
 */
function incomingContent(
  remote: { relativePath: string } & ({ content: string; contentEncoding?: "utf8" | "base64" } | { bytes: Uint8Array })
): FileContent {
  if ("bytes" in remote) return { bytes: remote.bytes };
  const isBinary = remote.contentEncoding ? remote.contentEncoding === "base64" : isEligibleBinaryPath(remote.relativePath);
  return isBinary ? { bytes: Buffer.from(remote.content, "base64") } : { text: remote.content };
}

/** `localSha256` for a body just written. A legacy body keeps the hash of the text it arrived as, even if that base64 is not canonical. */
async function receivedFingerprint(remote: RemoteFileContent): Promise<string> {
  return "bytes" in remote ? canonicalBase64Sha256(remote.bytes) : VaultSyncEngine.sha256(remote.content);
}

/** The persisted local hash: SHA-256 of the text, or of the canonical base64 text for binary. */
async function contentFingerprint(content: FileContent): Promise<string> {
  return "bytes" in content ? canonicalBase64Sha256(content.bytes) : VaultSyncEngine.sha256(content.text);
}

function sameContent(a: FileContent, b: FileContent): boolean {
  if ("bytes" in a && "bytes" in b) return Buffer.compare(a.bytes, b.bytes) === 0;
  if ("text" in a && "text" in b) return a.text === b.text;
  // The relay and this device classify the type differently; an empty file is still the same file.
  return isEmptyContent(a) && isEmptyContent(b);
}

function isEmptyContent(content: FileContent): boolean {
  return "bytes" in content ? content.bytes.byteLength === 0 : content.text === "";
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/** The exact bytes of a view: its buffer may be larger, such as a Node pool or a received frame. */
export function bytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer;
  return new Uint8Array(bytes).buffer;
}

export function mountedPath(room: MountedRoomState, relativePath: string): string {
  const mountPath = stripSlashes(room.mountPath);
  const filePath = stripSlashes(relativePath);
  return mountPath ? `${mountPath}/${filePath}` : filePath;
}

function stripSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, "");
}

function formatConflictTimestamp(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

function isVersionConflict(error: unknown): error is {
  code: "VERSION_CONFLICT";
  serverVersion: number;
  serverSha256: string;
  serverContent: string;
} {
  // The relay leaves the copy out for a caller who may not read the file; there is nothing to
  // resolve against then, so the push fails and the local file stays as it is.
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "VERSION_CONFLICT" &&
    typeof (error as { serverContent?: unknown }).serverContent === "string"
  );
}

function isRawVersionConflict(error: unknown): error is Error & { code: "VERSION_CONFLICT"; serverVersion: number; serverSha256: string } {
  const conflict = error as { code?: unknown; serverVersion?: unknown; serverSha256?: unknown } | null;
  return conflict?.code === "VERSION_CONFLICT" && typeof conflict.serverVersion === "number" && typeof conflict.serverSha256 === "string";
}

type ListedRevision = { relativePath: string; version: number; sha256: string | null };

/**
 * Pulls a file named by a list, snapshot or notice. Binary travels as raw bytes while the capability read
 * together with that listing (`generation`) is current, and as base64 JSON otherwise.
 * `"retry_later"` means the revision moved on, `"check_failed"` that the answer was not the listed revision
 * (already logged). For both, write nothing and leave tracking as it is.
 * Takes the API explicitly so a mount keeps pulling from the server it listed.
 */
export async function pullRemoteFile(
  api: Pick<RelayFileApi, "readFile" | "rawBinary">,
  room: Pick<MountedRoomState, "roomId">,
  entry: ListedRevision,
  generation: number
): Promise<RemoteFileContent | "retry_later" | "check_failed"> {
  if (api.rawBinary?.capability.httpEnabled(generation) && isEligibleBinaryPath(entry.relativePath)) {
    const pulled = await readRawRevision(api.rawBinary, room.roomId, entry, generation);
    if (pulled !== "not_phase_c") return pulled;
  }
  return api.readFile(room.roomId, entry.relativePath);
}

/** Reads exactly the named revision, dropping a body the relay did not vouch for. */
async function readRawRevision(
  raw: RawBinaryFileApi,
  roomId: string,
  { relativePath, version, sha256 }: ListedRevision,
  generation: number
): Promise<RemoteFileContent | "retry_later" | "check_failed" | "not_phase_c"> {
  const read = await raw.readFileRawRevision(roomId, relativePath, version);
  if (read.kind === "ok" && (sha256 === null || read.sha256 === sha256)) {
    return { relativePath, version: read.version, sha256: read.sha256, bytes: read.bytes };
  }
  if (read.kind === "not_phase_c") {
    // The relay was replaced by one that ignores `ifVersion`. Forget raw support and ask again, unless a
    // newer connection has already negotiated its own.
    if (raw.capability.generation() === generation) {
      raw.capability.invalidate();
      await raw.listFiles(roomId);
    }
    return "not_phase_c";
  }
  if (read.kind === "conflict") return "retry_later";
  console.warn(`Vault Rooms: the server's answer for "${relativePath}" did not match the requested version; it will be tried again.`);
  return "check_failed";
}

/**
 * The server copy a raw push lost to. Undefined when something else brings the file up again by itself: a newer
 * revision, rename or delete by its own message, a replaced relay by the reconnect that retries pending pushes.
 * An answer that fails its check has no such follow-up, so it throws. The error has no code, which keeps the
 * file dirty for the coordinator's next normal retry.
 */
async function readConflictingRevision(
  raw: RawBinaryFileApi,
  roomId: string,
  relativePath: string,
  generation: number,
  conflict: Error & { serverVersion: number; serverSha256: string }
): Promise<RemoteFileContent | undefined> {
  try {
    const read = await readRawRevision(raw, roomId, { relativePath, version: conflict.serverVersion, sha256: conflict.serverSha256 }, generation);
    if (read === "check_failed") {
      throw Object.assign(new Error("The download did not match the server's file. It will be tried again."), { cause: conflict });
    }
    return typeof read === "string" ? undefined : read;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    // Read access went away in between: the same outcome as a conflict that never had it.
    if (code === "PERMISSION_DENIED") throw conflict;
    if (code === "NOT_FOUND" || code === "FILE_DELETED") return undefined;
    throw error;
  }
}
