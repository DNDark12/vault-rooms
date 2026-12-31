import { portablePathKey, type FileIdentity } from "@vault-rooms/protocol";
import { getMountedFileEntry, knownDeleteHashes, isJournalPathProtected, isBehindDelete, isMountedPathBlocked, isRoomBlockedFileType, pendingDeleteKeys, sameFileIdentity, type AssignedCreatePath, type HeldJournalDelete, type MountedRoomState, type PendingCrdtOperation } from "./syncClient.js";
import { ConnectionLostError, CrdtRejectedError } from "./crdtSession.js";

export type CrdtOperationJournalDeps = {
  getRoom: (roomId: string) => MountedRoomState | undefined;
  persist: () => Promise<void>;
  canReplay: (room: MountedRoomState) => boolean;
  pathExists: (roomId: string, relativePath: string) => Promise<boolean>;
  isAssignedFileStillHere?: (roomId: string, assigned: AssignedCreatePath) => Promise<boolean>;
  /** `resent`: an earlier attempt may have got through, and the relay then repeats its answer to that one. A create is
   *  refused with NOTE_MOVED_ON when its note has another name by now; a rename reports `movedOn`.
   *  `isSourceKnown`: false once nothing shows that the renamed note still has its old name.
   *  `isFileAway`: true once the user has renamed or deleted the new note's file at `relativePath`, by default the name
   *  that was asked for. Another file can have that name then.
   *  `moveToFreeName`: see `moveToFreeName` below. */
  create: (roomId: string, relativePath: string, operationId: string, options?: {
    adoptIfExists?: boolean; resent?: boolean; isFileAway?: (relativePath?: string) => boolean; moveToFreeName?: (assignedPath: string) => Promise<string | undefined>;
  }) => Promise<{ relativePath: string }>;
  rename: (roomId: string, oldRelativePath: string, relativePath: string, operationId: string, options?: { resent?: boolean; isSourceKnown?: () => boolean }) => Promise<{ relativePath: string; movedOn?: boolean }>;
  /** Moves the file of a note to a free name. `isCurrent` is asked right before. Returns false when it was not moved. */
  moveFile?: (roomId: string, relativePath: string, newRelativePath: string, isCurrent: () => boolean) => Promise<boolean>;
  /** A new note whose name was taken got yet another one. */
  onNoteRenamed?: (roomId: string, relativePath: string, newRelativePath: string) => void;
  resolveCreate: (roomId: string, relativePath: string, operationId: string, adoptIfExists?: boolean) => Promise<{ relativePath: string }>;
  resolveRename: (roomId: string, oldRelativePath: string, relativePath: string, operationId: string) => Promise<{ relativePath: string }>;
  reconcilePath: (roomId: string, relativePath: string) => Promise<void>;
  /** Deletes the document an acknowledged operation produced. Throws JournalDeleteHeldError to wait. */
  queueDelete: (roomId: string, relativePath: string, operationId: string) => Promise<void>;
  /** An unsent rename moved a shared note to a type the room refuses. Stop treating its source as a
   *  local delete, so it stays shared. Must be safe to repeat. */
  keepSharedPath: (roomId: string, relativePath: string) => Promise<void>;
  /** Runs once the journal entry is gone: tell the user and fetch the source again. */
  onSharedPathKept: (roomId: string, relativePath: string, movedTo: string) => void;
  onDeleteHeld: (roomId: string, operation: PendingCrdtOperation, held: HeldJournalDelete) => void;
  /** `isCurrent`: false once the user has renamed or deleted the note's file. Asked right before that file is moved, and
   *  nothing is converted then: returns false. */
  convertToCas: (
    roomId: string,
    operation: PendingCrdtOperation,
    outcome: { committed: boolean; relativePath: string },
    isCurrent?: () => boolean
  ) => Promise<boolean | void>;
  /** After a reconnect: whether a teammate has renamed or replaced the note that an acknowledged operation left at this
   *  name. Its open document then waits for the next snapshot. */
  hasNoteMovedOn?: (roomId: string, relativePath: string) => boolean;
  /** The name a queued rename starts from belongs to another note by now, and this device's note is not at `renamedTo`. */
  isNoteReplaced?: (roomId: string, relativePath: string, renamedTo: string) => boolean;
  /** Whether the relay itself refuses a rename from this name when another note has it by then. Without this, every
   *  rename counts as checked. */
  isRenameChecked?: (roomId: string, relativePath: string) => boolean;
  /** Whether the relay can check renames. One that starts from a note without a known identity then waits for it. */
  renamesAreChecked?: () => boolean;
  /** Whether the last snapshot has a note under this name. */
  isNameShared?: (roomId: string, relativePath: string) => boolean;
  /** Whether the last snapshot shows that the relay has the note that was shared under this name nowhere any more. */
  isNoteGone?: (roomId: string, relativePath: string, identity?: FileIdentity) => boolean;
  /** Whether this device has a shared note under this name. Without this, a rename made while connected counts as one
   *  of such a note. */
  isNoteKnown?: (roomId: string, relativePath: string) => boolean;
  /** The files that queued operations were about are gone. Forgets their tracking. */
  onFileMissing?: (roomId: string, relativePaths: string[]) => Promise<void>;
  /** An operation could not go on because of something on this computer, such as a file that another program holds. */
  retryLater?: (roomId: string) => void;
  onJournalSettled?: (roomId: string) => void;
  /** An offline rename waits, because nothing tells whether the note under its old name is still the renamed one. */
  onRenameHeld?: (roomId: string, operation: PendingCrdtOperation & { kind: "rename" }) => void;
  /** The renamed note is gone from the relay. Keeps its text in the file at `relativePath`, which is shared as a new
   *  note next, and forgets the old one. Must be safe to repeat. `mayFollow`: a teammate can have given the note another
   *  name. Returns true when the file followed it there, so that nothing is left to share. */
  releaseRenamedNote?: (roomId: string, oldRelativePath: string, relativePath: string, options: { mayFollow: boolean }) => Promise<boolean | void>;
  /** The user may not take the note away from its old name. The note stays there, and the renamed file becomes a new one. */
  onRenameRefused?: (roomId: string, oldRelativePath: string, relativePath: string) => void;
  sharedRenameDestination?: (roomId: string, oldRelativePath: string) => string | undefined;
  /** An operation gave up a name that another note has. Snapshots skipped that note until now, so fetch it. */
  onNameReleased?: (roomId: string) => void;
  onUnsupported: (roomId: string) => void;
  onReplayError: (roomId: string, operation: PendingCrdtOperation, error: Error) => void;
  createOperationId?: () => string;
  now?: () => string;
};

export type JournalDeleteDisposition =
  | { handled: true }
  /** `nameReleased`: another note has the name the deleted file had here, and was not downloaded until now. */
  | { handled: false; relativePath: string; nameReleased?: true };

type ReadyRoom = { receiptsSupported: boolean };

/** The delete cannot prove which document it targets yet, so the journal keeps it and moves on. */
export class JournalDeleteHeldError extends Error {
  readonly code = "JOURNAL_DELETE_HELD";
  constructor(readonly reason: HeldJournalDelete["reason"]) {
    super(reason === "relay-upgrade"
      ? "The server must be upgraded before this delete can be checked."
      : "The server cannot confirm which note this delete targets.");
  }
}

/**
 * Durable, per-room ordering for CRDT structural mutations. The journal deliberately owns only
 * create/rename intent. File content stays in Yjs. A follow-up delete uses the same operation ID
 * so that the relay can verify the acknowledged document before deleting it.
 */
export class CrdtOperationJournal {
  private readonly readyRooms = new Map<string, ReadyRoom>();
  private readonly replayChains = new Map<string, Promise<void>>();
  private readonly unsupportedNotified = new Set<string>();
  /** Renames that the relay refused because another note has the name they ask for. They wait while they still ask for
   *  the name kept here; undefined once they may be tried again. */
  private readonly refusedNames = new WeakMap<PendingCrdtOperation, string | undefined>();
  /** Renames made while this device followed the note on the connection kept here, so it knows which note they move. */
  private readonly followedRenames = new WeakMap<PendingCrdtOperation, object>();
  private readonly announcedHeldRenames = new WeakSet<PendingCrdtOperation>();
  private readonly announcedUnprovenDeletes = new WeakSet<PendingCrdtOperation>();
  /** Renames that wait for a snapshot to tell the identity of their note. */
  private readonly awaitingIdentity = new WeakSet<PendingCrdtOperation>();
  /** Names given by a rename whose answer does not tell whether the note still has them. Only a new snapshot does, so a
   *  rename from there waits for it. The time is that of the answer: a snapshot that arrived before it can be older. */
  private readonly uncertainNames = new Map<string, number>();
  /** When an operation was last tried on this connection, and when the last snapshot of a room arrived. */
  private readonly triedAt = new WeakMap<PendingCrdtOperation, number>();
  private readonly snapshotAt = new Map<string, number>();
  /** The connection on which the relay acknowledged an operation that is still queued. */
  private readonly acknowledgedOn = new WeakMap<PendingCrdtOperation, object>();
  /** See `deleteSettled`. */
  private readonly unsettledDeletes = new Set<string>();
  /** The last error the user was told about, and the connection it happened on. */
  private readonly reportedErrors = new WeakMap<PendingCrdtOperation, { connection: object; message: string }>();
  /** Replaced whenever the connection is lost. */
  private connection: object = {};
  private persistChain: Promise<void> = Promise.resolve();
  private readonly pendingSaves = new Set<string>();
  private readonly createOperationId: () => string;
  private readonly now: () => string;

  constructor(private readonly deps: CrdtOperationJournalDeps) {
    this.createOperationId = deps.createOperationId ?? (() => crypto.randomUUID());
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async recordCreate(roomId: string, relativePath: string): Promise<void> {
    const room = this.deps.getRoom(roomId);
    if (!room) return;
    const operations = operationsFor(room);
    const last = findLastIndex(operations, (operation) => samePath(operation.relativePath, relativePath) && !operation.deleteAfterAck);
    const movedOn = operations.slice(last + 1).some((operation) => operation.kind === "rename" && samePath(operation.oldRelativePath, relativePath));
    if (last < 0 || movedOn) {
      operations.push({
        operationId: this.createOperationId(),
        kind: "create",
        relativePath,
        queuedAt: this.now()
      });
    }
    await this.persistOrRetry(roomId);
    this.scheduleReplay(roomId);
  }

  async recordAssignedFile(roomId: string, operationId: string, assigned: AssignedCreatePath): Promise<void> {
    const operation = this.deps.getRoom(roomId)?.pendingCrdtOperations?.find((item) => item.operationId === operationId);
    if (operation?.kind !== "create" || !operation.attemptedAt) return;
    operation.assignedFile = assigned;
    await this.persist();
  }

  /** Takes back the create of a file that turned out to be a shared note again, unless the relay may know about it. */
  withdrawCreate(roomId: string, relativePath: string): boolean {
    const operations = this.deps.getRoom(roomId)?.pendingCrdtOperations ?? [];
    const index = findLastIndex(operations, (operation) => samePath(operation.relativePath, relativePath));
    const operation = operations[index];
    if (operation?.kind !== "create" || operation.attemptedAt || operation.deleteAfterAck) return false;
    operations.splice(index, 1);
    return true;
  }

  async recordRename(roomId: string, oldRelativePath: string, relativePath: string): Promise<void> {
    const room = this.deps.getRoom(roomId);
    if (!room) return;
    const operations = operationsFor(room);
    const existingIndex = findLastIndex(operations, (operation) => samePath(operation.relativePath, oldRelativePath) && !operation.deleteAfterAck);
    const existing = existingIndex >= 0 ? operations[existingIndex] : undefined;
    const isKnown = this.deps.isNoteKnown?.(roomId, oldRelativePath) !== false;
    if (!isKnown && this.isSharedAlready(room, oldRelativePath, relativePath)) return;
    // What was queued since can free or take one of the names, so its place between the two renames matters.
    const since = operations.slice(existingIndex + 1);
    const crosses = (path: string) => since.some((operation) => pathsOf(operation).some((other) => samePath(other, path)));
    let from = existing?.kind === "rename" ? existing.oldRelativePath : undefined;
    if (existing && !existing.attemptedAt && existing.kind === "create") {
      // The relay does not have this note yet, so nothing queued since can depend on it.
      existing.relativePath = relativePath;
      operations.push(...operations.splice(existingIndex, 1));
    } else if (existing && !existing.attemptedAt && !crosses(relativePath)) {
      existing.relativePath = relativePath;
    } else {
      const sourceIdentity = existing?.kind === "create" ? existing.assignedFile?.identity : existing?.kind === "rename"
        ? existing.sourceIdentity : getMountedFileEntry(room, oldRelativePath)?.[1].fileIdentity;
      const operation: PendingCrdtOperation = {
        operationId: this.createOperationId(),
        kind: "rename",
        oldRelativePath,
        relativePath,
        queuedAt: this.now(),
        ...(sourceIdentity && { sourceIdentity })
      };
      operations.push(operation);
      from = oldRelativePath;
      // A teammate's rename can take the note away just before its file is renamed here.
      if (this.readyRooms.has(roomId) && isKnown) this.followedRenames.set(operation, this.connection);
      else if (this.readyRooms.has(roomId)) this.deps.onNameReleased?.(roomId);
    }
    // An earlier rename of this note that was refused can go on with the name that the file has now.
    for (const operation of operations) {
      if (from !== undefined && samePath(operation.relativePath, from) && this.refusedNames.has(operation)) this.refusedNames.set(operation, undefined);
    }
    await this.persistOrRetry(roomId);
    this.scheduleReplay(roomId);
  }

  /** True when a teammate gave the note this same name a moment before its file was renamed here. The note already has
   *  it, and sharing the file as another note would leave the note without its file. */
  private isSharedAlready(room: MountedRoomState, oldRelativePath: string, relativePath: string): boolean {
    const note = getMountedFileEntry(room, relativePath)?.[1];
    return note !== undefined && note.serverSha256 !== null && !note.localDeleted &&
      !isJournalPathProtected(room, oldRelativePath) && !isJournalPathProtected(room, relativePath);
  }

  /** The names a file has had, its current one first. While a rename is queued, the note can still be known under an old
   *  one only. */
  namesOf(roomId: string, relativePath: string): string[] {
    return this.deleteLineage(roomId, relativePath).names;
  }

  private deleteLineage(roomId: string, relativePath: string): { names: string[]; first?: PendingCrdtOperation } {
    const operations = this.deps.getRoom(roomId)?.pendingCrdtOperations ?? [];
    const names = [relativePath];
    let first: PendingCrdtOperation | undefined;
    for (let earlier = operations.length; ;) {
      earlier = findLastIndex(operations.slice(0, earlier), (operation) => samePath(operation.relativePath, names[names.length - 1]!) && !operation.deleteAfterAck);
      const operation = operations[earlier];
      first = operation ?? first;
      if (operation?.kind !== "rename") return { names, first };
      names.push(operation.oldRelativePath);
    }
  }

  /** The old path still holds the note while a move is queued. Other names only provide
   * evidence if their tracking or live session proves they identify the same note. */
  deleteEvidence(roomId: string, relativePath: string, seenAt: (path: string, identity?: FileIdentity) => readonly string[] = () => []):
    { identity?: FileIdentity; hashes: string[] } {
    const room = this.deps.getRoom(roomId);
    if (!room) return { hashes: [] };
    const { names, first } = this.deleteLineage(roomId, relativePath);
    const source = names[names.length - 1]!;
    const tracked = getMountedFileEntry(room, source)?.[1];
    const identity = first?.kind === "create" ? first.assignedFile?.identity : first?.kind === "rename" && first.attemptedAt
      ? first.sourceIdentity : first?.sourceIdentity ?? tracked?.fileIdentity;
    if (!identity) {
      const ambiguous = first?.kind === "create" || first?.attemptedAt !== undefined;
      return { hashes: ambiguous ? [] : [...new Set([...knownDeleteHashes(tracked), ...seenAt(source)])] };
    }
    const hashes = new Set<string>();
    for (const name of names) {
      const candidate = getMountedFileEntry(room, name)?.[1];
      if (candidate?.fileIdentity && sameFileIdentity(candidate.fileIdentity, identity)) {
        for (const hash of knownDeleteHashes(candidate)) hashes.add(hash);
      }
      for (const hash of seenAt(name, identity)) hashes.add(hash);
    }
    return { identity, hashes: [...hashes].slice(0, 15) };
  }

  async recordDelete(roomId: string, relativePath: string, hashes = this.deleteEvidence(roomId, relativePath).hashes): Promise<JournalDeleteDisposition> {
    const room = this.deps.getRoom(roomId);
    if (!room) return { handled: false, relativePath };
    const operations = operationsFor(room);
    let targetPath = relativePath;
    let nameReleased = false;
    let earlier = operations.length;

    for (;;) {
      const index = findLastIndex(operations.slice(0, earlier), (operation) => samePath(operation.relativePath, targetPath) && !operation.deleteAfterAck);
      if (index < 0) {
        this.unsettledDeletes.add(settlingKey(roomId, targetPath));
        try {
          await this.persistOrRetry(roomId);
        } catch (error) {
          this.deleteSettled(roomId, targetPath);
          throw error;
        }
        return { handled: false, relativePath: targetPath, ...(nameReleased && { nameReleased }) };
      }
      const operation = operations[index]!;
      if (operation.attemptedAt) {
        operation.deleteAfterAck = true;
        operation.deleteExpectedHashes = hashes;
        await this.persistOrRetry(roomId);
        this.scheduleReplay(roomId);
        return { handled: true };
      }

      operations.splice(index, 1);
      // Whatever took the old name after this rename is another note.
      earlier = index;
      if (operation.kind === "create") {
        await this.persistOrRetry(roomId);
        return { handled: true };
      }
      targetPath = operation.oldRelativePath;
      nameReleased ||= this.refusedNames.has(operation);
      // Continue reducing into the preceding operation in this lineage. If there is none, the
      // caller must issue the ordinary CAS delete at the original server path.
    }
  }

  /** Call when a delete that `recordDelete` left to the caller is marked in the note's tracking, or will not be. Until
   *  then the name is protected: a snapshot would take the file for a missing one and download it again. */
  deleteSettled(roomId: string, relativePath: string): void {
    this.unsettledDeletes.delete(settlingKey(roomId, relativePath));
  }

  /** Call in the same step in which a note's tracking gets its new name. Saved without this, the answer to a rename
   *  would be lost when the app closes, and the old name could not tell any more which note was renamed. */
  noteRenamed(roomId: string, oldRelativePath: string, relativePath: string): void {
    const operation = this.deps.getRoom(roomId)?.pendingCrdtOperations?.find((candidate) => candidate.kind === "rename" &&
      candidate.attemptedAt !== undefined && candidate.acknowledgedFor === undefined && samePath(candidate.oldRelativePath, oldRelativePath));
    // With another name than it asked for, the file has to be moved first.
    if (!operation || operation.relativePath !== relativePath) return;
    this.acknowledgedOn.set(operation, this.connection);
    operation.acknowledgedFor = relativePath;
  }

  isPathProtected(roomId: string, relativePath: string): boolean {
    const room = this.deps.getRoom(roomId);
    return room !== undefined && (isJournalPathProtected(room, relativePath) || this.unsettledDeletes.has(settlingKey(roomId, relativePath)) ||
      this.isPerhapsCreated(room, relativePath));
  }

  /** True when the relay's note at this path can be the one that this device asked it to create, without hearing that
   *  the name was taken. Downloaded, it would be in the way of its own file, which gets this name with the answer. */
  private isPerhapsCreated(room: MountedRoomState, relativePath: string): boolean {
    const operation = room.pendingCrdtOperations?.[0];
    if (operation?.kind !== "create" || !operation.attemptedAt || operation.acknowledgedFor !== undefined || !this.deps.canReplay(room)) return false;
    const requested = portablePathKey(operation.relativePath);
    const dot = requested.lastIndexOf(".");
    const path = portablePathKey(relativePath);
    return path.startsWith(`${requested.slice(0, dot)} (`) && path.endsWith(requested.slice(dot)) &&
      this.deps.isNoteKnown?.(room.roomId, relativePath) === false;
  }

  /** The note at this path left it: a teammate deleted or renamed it, or this device's own delete got through. That
   *  can settle a held delete, or free the name a waiting rename asks for, now instead of at the next reconnect.
   *  `inSnapshot`: a snapshot told so, and it is the new one that a rename from this name needs. */
  noteRemoteDelete(roomId: string, relativePath: string, inSnapshot = false): void {
    const operations = this.deps.getRoom(roomId)?.pendingCrdtOperations ?? [];
    const waiting = operations.filter((operation) => samePath(operation.relativePath, relativePath) ||
      (operation.heldDelete && samePath(operation.heldDelete.relativePath, relativePath)));
    for (const operation of waiting) if (this.refusedNames.has(operation)) this.refusedNames.set(operation, undefined);
    if (waiting.length > 0) this.scheduleReplay(roomId);
    // The name can belong to another note by now, so a rename from it has to be judged by a new snapshot.
    const left = operations.filter((operation) => operation.kind === "rename" && samePath(operation.oldRelativePath, relativePath));
    for (const operation of left) this.followedRenames.delete(operation);
    if (!inSnapshot && left.length > 0 && this.deps.isRenameChecked?.(roomId, relativePath) === false) this.deps.onNameReleased?.(roomId);
  }

  /** `arrivedAt`: when the snapshot came in, by `performance.now()`. It can wait for other work before it is applied. */
  markSnapshotReady(roomId: string, receiptsSupported: boolean, arrivedAt = performance.now()): void {
    this.readyRooms.set(roomId, { receiptsSupported });
    this.snapshotAt.set(roomId, arrivedAt);
    for (const [key, answeredAt] of [...this.uncertainNames]) {
      if (answeredAt <= arrivedAt && key.startsWith(settlingKey(roomId, ""))) this.uncertainNames.delete(key);
    }
    for (const operation of this.deps.getRoom(roomId)?.pendingCrdtOperations ?? []) {
      if (this.refusedNames.has(operation)) this.refusedNames.set(operation, undefined);
      if (this.awaitingIdentity.delete(operation)) this.followedRenames.delete(operation);
    }
    this.scheduleReplay(roomId);
  }

  /** Replays again after the room's file policy changed, e.g. once a type the relay refused is known to be blocked. */
  resume(roomId: string): void {
    this.scheduleReplay(roomId);
  }

  markDisconnected(): void {
    this.readyRooms.clear();
    this.connection = {};
  }

  async drain(roomId: string): Promise<void> {
    await (this.replayChains.get(roomId) ?? Promise.resolve());
  }

  /**
   * The relay checks the current policy before looking up receipts. A blocked attempt may
   * therefore already have committed. Keep its payload and every dependent rename intact,
   * and only promote work that touches none of the deferred paths. A rename whose name another
   * note has waits the same way, until the user picks another name or that name is free. So does
   * one that gives a note deleted here a successor under its name, until that delete has reached the
   * relay, and an offline rename whose note cannot be told from one that took its name since.
   * `stuck`: operations that failed in this replay.
   */
  private selectReplayHead(room: MountedRoomState, operations: PendingCrdtOperation[], stuck: ReadonlySet<PendingCrdtOperation>): boolean {
    const held = new Set<string>();
    const deleted = pendingDeleteKeys(room);
    for (const [index, op] of operations.entries()) {
      const paths = pathsOf(op);
      const blockedAttempt = Boolean(op.attemptedAt) && paths.some((path) => isRoomBlockedFileType(room, path));
      const refused = room.crdtEnabled === true && this.refusedNames.get(op) === op.relativePath;
      const awaitsSnapshot = op.kind === "rename" && this.uncertainNames.has(settlingKey(room.roomId, op.oldRelativePath));
      const waits = stuck.has(op) || op.heldDelete || awaitsSnapshot || blockedAttempt || refused || isBehindDelete(op, deleted) || paths.some((path) => held.has(portablePathKey(path)));
      const legacyFollowUp = room.crdtEnabled === true && op.kind === "rename" && op.acknowledgedFor === undefined &&
        op.attemptedAt && op.deleteAfterAck && this.deps.renamesAreChecked?.() === false;
      const isGone = this.isDeletedNoteGone(room.roomId, op);
      if (!waits && legacyFollowUp && !isGone && !this.canDeleteAtLegacyDestination(room.roomId, op)) {
        // Without identity evidence, do not replay a rename that could move a replacement.
        // Keep the original operation ID so a newer relay or snapshot can resolve it.
        if (!this.announcedUnprovenDeletes.has(op)) {
          this.announcedUnprovenDeletes.add(op);
          this.deps.onDeleteHeld(room.roomId, op, { reason: "relay-upgrade", relativePath: op.relativePath });
          // A newer one may show that the note is gone.
          this.deps.onNameReleased?.(room.roomId);
        }
        for (const path of paths) held.add(portablePathKey(path));
        continue;
      }
      // The last snapshot can be older than a note that this device has followed since.
      const awaitsIdentity = op.kind === "rename" && this.isFollowed(op);
      // A new note that the plugin renamed is shared again instead, see `isGivenUp`.
      const uncertain = !waits && op.kind === "rename" && !isGone && !this.canDeleteAtLegacyDestination(room.roomId, op) &&
        this.isSourceUncertain(room, op) && (awaitsIdentity ||
        (!this.isGivenUp(room, op) && this.deps.isNameShared?.(room.roomId, op.oldRelativePath) !== false && !this.deps.isNoteReplaced?.(room.roomId, op.oldRelativePath, op.relativePath)));
      if (uncertain && awaitsIdentity) {
        if (!this.awaitingIdentity.has(op)) {
          this.awaitingIdentity.add(op);
          this.deps.onNameReleased?.(room.roomId);
        }
      } else if (uncertain && !this.announcedHeldRenames.has(op)) {
        this.announcedHeldRenames.add(op);
        this.deps.onRenameHeld?.(room.roomId, op);
      }
      if (waits || uncertain) {
        for (const path of paths) held.add(portablePathKey(path));
        continue;
      }
      if (index > 0) {
        operations.splice(index, 1);
        operations.unshift(op);
      }
      return true;
    }
    return false;
  }

  /** True when neither the relay nor this device can tell whether the note under the old name is still the renamed one.
   *  Giving a note the name it already has moves nothing. A relay that checks renames is never asked to move a note by
   *  its name alone. */
  private isSourceUncertain(room: MountedRoomState, operation: PendingCrdtOperation & { kind: "rename" }): boolean {
    return room.crdtEnabled === true && operation.acknowledgedFor === undefined && operation.oldRelativePath !== operation.relativePath &&
      (!this.isFollowed(operation) || this.deps.renamesAreChecked?.() === true) && this.deps.isRenameChecked?.(room.roomId, operation.oldRelativePath) === false;
  }

  /** Old relays can prove a delete with a receipt but cannot guard a rename replay. */
  private canDeleteAtLegacyDestination(roomId: string, operation: PendingCrdtOperation & { kind: "rename" }): boolean {
    return Boolean(operation.attemptedAt && operation.deleteAfterAck && this.deps.renamesAreChecked?.() === false &&
      this.deps.sharedRenameDestination?.(roomId, operation.oldRelativePath) === operation.relativePath);
  }

  /** The user deleted a note after renaming it, and the relay has it nowhere any more, so nothing is left to send. A
   *  relay that checks renames says so itself. A snapshot from before the rename can be older than the note. */
  private isDeletedNoteGone(roomId: string, operation: PendingCrdtOperation): boolean {
    return operation.kind === "rename" && operation.attemptedAt !== undefined && operation.acknowledgedFor === undefined &&
      operation.deleteAfterAck === true && this.deps.releaseRenamedNote !== undefined && this.deps.renamesAreChecked?.() === false &&
      (this.triedAt.get(operation) ?? 0) <= (this.snapshotAt.get(roomId) ?? 0) &&
      this.deps.isNoteGone?.(roomId, operation.oldRelativePath, operation.sourceIdentity) === true;
  }

  /** The plugin renamed a new note, and nothing tells any more whether that got through or which note has the old name.
   *  The user never saw the relay's note, which has no text, so the file is shared as a new note and that one stays. */
  private isGivenUp(room: MountedRoomState, operation: PendingCrdtOperation & { kind: "rename" }): boolean {
    return operation.generatedName !== undefined && this.deps.releaseRenamedNote !== undefined && this.isSourceUncertain(room, operation);
  }

  private isFollowed(operation: PendingCrdtOperation): boolean {
    return this.followedRenames.get(operation) === this.connection;
  }

  /** Only unsent operations may be reduced to their shareable half. */
  private async prepareReplayHead(
    roomId: string, room: MountedRoomState, operations: PendingCrdtOperation[], stuck: Set<PendingCrdtOperation>
  ): Promise<"stop" | "continue" | PendingCrdtOperation> {
    if (!this.selectReplayHead(room, operations, stuck)) return "stop";
    const operation = operations[0]!;
    const blocked = (path: string) => isRoomBlockedFileType(room, path);
    if (operation.kind === "rename" && blocked(operation.oldRelativePath) && !blocked(operation.relativePath)) {
      operations[0] = {
        operationId: this.createOperationId(),
        kind: "create",
        relativePath: operation.relativePath,
        queuedAt: operation.queuedAt,
        ...(operation.deleteAfterAck ? { deleteAfterAck: true } : {})
      };
      await this.persist();
      return "continue";
    }
    if (!blocked(operation.relativePath)) return operation;
    // The unsent move never reached the relay, and nothing proves the shared source is still the moved
    // note. It stays shared; the move is complete on this computer only.
    const keepsSource = operation.kind === "rename" && !blocked(operation.oldRelativePath);
    if (keepsSource) {
      try {
        await this.deps.keepSharedPath(roomId, operation.oldRelativePath);
      } catch (error) {
        this.reportHeld(roomId, operation, toError(error));
        stuck.add(operation);
        return "continue";
      }
    }
    if (operations[0] === operation) operations.shift();
    await this.persist();
    if (keepsSource) this.deps.onSharedPathKept(roomId, operation.oldRelativePath, operation.relativePath);
    return "continue";
  }

  /**
   * "held": the room's known policy refuses this operation, so it waits while independent work replays.
   * "stop": the relay refused a type this device does not know is blocked yet. The ID and payload stay exactly as
   * sent, because the relay checks policy before receipts and the attempt may have committed; replay resumes once
   * the room's policy is refreshed.
   */
  private async holdPolicyRejection(room: MountedRoomState, operation: PendingCrdtOperation, error: Error): Promise<"held" | "stop" | false> {
    if (!(error instanceof CrdtRejectedError)) return false;
    if (error.code === "BLOCKED_FILE_TYPE") room.blockExecutables = true;
    const knownBlocked = isRoomBlockedFileType(room, operation.relativePath) ||
      (operation.kind === "rename" && isRoomBlockedFileType(room, operation.oldRelativePath));
    if (!knownBlocked && error.code !== "BLOCKED_FILE_TYPE") return false;
    await this.persist();
    this.deps.onReplayError(room.roomId, operation, error);
    return knownBlocked ? "held" : "stop";
  }

  private async holdDelete(roomId: string, operation: PendingCrdtOperation, relativePath: string, error: JournalDeleteHeldError): Promise<void> {
    // The held state is persisted, so an entry already held for this reason was announced before a restart.
    const announced = operation.heldDelete?.reason === error.reason;
    operation.heldDelete = { reason: error.reason, relativePath };
    await this.persist();
    if (!announced) this.deps.onDeleteHeld(roomId, operation, operation.heldDelete);
  }

  /** Each replay retries held deletes first: an upgraded relay, a removed remote file or a recreated local file releases them. */
  private async retryHeldDeletes(roomId: string, operations: PendingCrdtOperation[]): Promise<void> {
    for (const operation of operations.filter((candidate) => candidate.heldDelete)) {
      const held = operation.heldDelete!;
      try {
        await this.deps.queueDelete(roomId, held.relativePath, operation.operationId);
      } catch (error) {
        if (error instanceof JournalDeleteHeldError) {
          await this.holdDelete(roomId, operation, held.relativePath, error);
        } else {
          this.deps.onReplayError(roomId, operation, toError(error));
        }
        continue;
      }
      const index = operations.indexOf(operation);
      if (index >= 0) operations.splice(index, 1);
      await this.persist();
    }
  }

  /**
   * A teammate deleted, moved or replaced the note that this rename starts from. Sent anyway, it would be refused
   * forever and hold up the queue, or move the note that has the name now. The renamed file becomes a new note
   * instead, at the last name it was given. So does the file of a note that a teammate renamed before this device
   * knew that it was created. Returns false when that has to wait.
   */
  private async releaseRename(roomId: string, operations: PendingCrdtOperation[], operation: PendingCrdtOperation): Promise<boolean> {
    if (operations[0] !== operation) return true;
    let followed: boolean | void;
    try {
      followed = await this.deps.releaseRenamedNote!(roomId, operation.kind === "rename" ? operation.oldRelativePath : operation.relativePath,
        // The text of a new note may never have arrived, so its file is shared again.
        finalIntentForHead(operations).relativePath, { mayFollow: operation.kind === "rename" });
    } catch (error) {
      this.deps.onReplayError(roomId, operation, toError(error));
      return false;
    }
    // The file can have been renamed or deleted meanwhile.
    if (operations[0] !== operation) return true;
    const { relativePath, deleted } = finalIntentForHead(operations);
    let last: PendingCrdtOperation = operation;
    for (const follower of operations.slice(1)) {
      if (follower.kind !== "rename" || !samePath(follower.oldRelativePath, last.relativePath)) continue;
      operations.splice(operations.indexOf(last), 1);
      last = follower;
      if (follower.deleteAfterAck) break;
    }
    // What was queued before the last rename can free the name it asks for.
    const created: PendingCrdtOperation[] = deleted || followed ? []
      : [{ operationId: this.createOperationId(), kind: "create", relativePath, queuedAt: operation.queuedAt }];
    operations.splice(operations.indexOf(last), 1, ...created);
    await this.persist();
    this.deps.onNameReleased?.(roomId);
    return true;
  }

  /**
   * The relay gave a new note a name that another file has here, which the relay does not know about yet. The user chose
   * that file's name, so it is the new note that gets one more: its file moves as if the user had renamed it, and the
   * relay is told before anything that was queued for the other file.
   */
  private async moveToFreeName(
    room: MountedRoomState, operations: PendingCrdtOperation[], operation: PendingCrdtOperation, assignedPath: string, isCurrent: () => boolean
  ): Promise<string | undefined> {
    const relativePath = await this.moveFileToFreeName(room, operation.relativePath, assignedPath, isCurrent);
    if (relativePath === undefined) return undefined;
    operations.splice(operations.indexOf(operation) + 1, 0, {
      operationId: this.createOperationId(), kind: "rename", oldRelativePath: operation.relativePath, relativePath, queuedAt: this.now(), generatedName: relativePath
    });
    await this.persist();
    return relativePath;
  }

  /** Moves a file to the first free name after `takenPath`, and returns that name. */
  private async moveFileToFreeName(room: MountedRoomState, from: string, takenPath: string, isCurrent: () => boolean): Promise<string | undefined> {
    const dot = takenPath.lastIndexOf(".");
    for (let counter = 2; counter <= 50 && isCurrent(); counter += 1) {
      const relativePath = `${takenPath.slice(0, dot)} ${counter}${takenPath.slice(dot)}`;
      if (isJournalPathProtected(room, relativePath) || getMountedFileEntry(room, relativePath) ||
          this.deps.isNameShared?.(room.roomId, relativePath)) continue;
      // Not moved when a file has that name here.
      if (await this.deps.moveFile?.(room.roomId, from, relativePath, isCurrent)) return relativePath;
    }
    return undefined;
  }

  /**
   * Another note has the name that a rename asks for. The user chose that name, so no other one is made up: the
   * rename waits for the user or for the name to be free, and only what touches its names waits with it. When the
   * file was renamed again or deleted since, that is what the user wants now. Returns false when that has to wait.
   */
  private async waitForAnotherName(
    roomId: string, operations: PendingCrdtOperation[], operation: PendingCrdtOperation & { kind: "rename" }, attemptedAt: string, error: Error
  ): Promise<boolean> {
    if (operation.deleteAfterAck) {
      try {
        await this.deps.convertToCas(roomId, operation, { committed: false, relativePath: operation.relativePath });
      } catch (conversionError) {
        this.deps.onReplayError(roomId, operation, toError(conversionError));
        return false;
      }
      operations.splice(operations.indexOf(operation), 1);
      await this.persist();
      this.deps.onNameReleased?.(roomId);
      return true;
    }
    const requested = operation.relativePath;
    if (operation.generatedName === requested) {
      // Nobody asked for that name, so the note gets the next one.
      const relativePath = await this.moveFileToFreeName(this.deps.getRoom(roomId)!, requested, operation.oldRelativePath,
        () => operations.includes(operation) && operation.relativePath === requested && !operation.deleteAfterAck &&
          !hasLineageFollower(operations, operation.operationId, requested));
      if (relativePath !== undefined) {
        operation.relativePath = operation.generatedName = relativePath;
        await this.persist();
        this.deps.onNoteRenamed?.(roomId, requested, relativePath);
        this.deps.onNameReleased?.(roomId);
        return true;
      }
    }
    // A rename queued before this one was sent can be of another note, which had the name on this computer. This one's
    // file still has it then.
    const isFileThere = await this.deps.pathExists(roomId, requested);
    if (!operations.includes(operation) || operation.relativePath !== requested || operation.deleteAfterAck) return true;
    const later = operations.find((candidate) => candidate !== operation && candidate.kind === "rename" && !candidate.attemptedAt &&
      (!isFileThere || candidate.queuedAt >= attemptedAt) && samePath(candidate.oldRelativePath, requested));
    const between = later ? operations.slice(operations.indexOf(operation) + 1, operations.indexOf(later)) : [];
    const crosses = (name: string) => between.some((candidate) => pathsOf(candidate).some((path) => samePath(path, name)));
    // Notes that take each other's names need the wanted one for a moment, so they wait like any other.
    if (later && !(crosses(later.relativePath) && crosses(operation.oldRelativePath))) {
      operation.relativePath = later.relativePath;
      operations.splice(operations.indexOf(later), 1);
      // What was queued in between can free that name.
      if (crosses(later.relativePath)) {
        operations.splice(operations.indexOf(operation), 1);
        operations.splice(operations.indexOf(between.at(-1)!) + 1, 0, operation);
      }
      await this.persist();
      return true;
    }
    this.deps.onReplayError(roomId, operation, error);
    return true;
  }

  private scheduleReplay(roomId: string): void {
    const previous = this.replayChains.get(roomId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        if (this.pendingSaves.has(roomId) && !await this.persistOrRetry(roomId)) return;
        await this.replay(roomId);
        if (!this.pendingSaves.has(roomId) && this.deps.getRoom(roomId)?.pendingCrdtOperations?.length === 0) {
          this.deps.onJournalSettled?.(roomId);
        }
      });
    this.replayChains.set(roomId, next);
  }

  private async replay(roomId: string): Promise<void> {
    const ready = this.readyRooms.get(roomId);
    const room = this.deps.getRoom(roomId);
    if (!ready || !room || !this.deps.canReplay(room)) return;
    const operations = operationsFor(room);
    // Operations that cannot go on now. Only what touches their names waits with them, until the next replay.
    const held = new Set<PendingCrdtOperation>();
    const hold = (operation: PendingCrdtOperation, error?: Error) => {
      held.add(operation);
      if (error) this.reportHeld(roomId, operation, error);
    };
    if (ready.receiptsSupported) await this.retryHeldDeletes(roomId, operations);
    if (room.crdtEnabled !== true) {
      while (operations.length > 0 && this.readyRooms.get(roomId) === ready && this.deps.canReplay(room)) {
        const operation = await this.prepareReplayHead(roomId, room, operations, held);
        if (operation === "stop") return;
        if (operation === "continue" || operations[0] !== operation) continue;
        const requestedPath = operation.relativePath;
        const finalIntent = finalIntentForHead(operations);
        if (isMountedPathBlocked(room, finalIntent.relativePath) || isMountedPathBlocked(room, operation.relativePath) ||
          (operation.kind === "rename" && isMountedPathBlocked(room, operation.oldRelativePath))) {
          hold(operation);
          continue;
        }
        const present = finalIntent.deleted || await this.deps.pathExists(roomId, finalIntent.relativePath);
        if (!isIntentCurrent(operations, operation, requestedPath, finalIntent)) continue;
        if (!present) {
          await this.dropMissing(roomId, operations, operation, finalIntent.relativePath);
          continue;
        }

        let committed = false;
        let resolvedPath = operation.relativePath;
        if (operation.acknowledgedFor !== undefined) {
          committed = true;
        } else if (operation.attemptedAt) {
          if (!ready.receiptsSupported) {
            if (!this.unsupportedNotified.has(roomId)) {
              this.unsupportedNotified.add(roomId);
              this.deps.onUnsupported(roomId);
            }
            return;
          }
          try {
            const resolved = operation.kind === "create"
              ? await this.deps.resolveCreate(roomId, operation.relativePath, operation.operationId, operation.adoptIfExists)
              : await this.deps.resolveRename(roomId, operation.oldRelativePath, operation.relativePath, operation.operationId);
            committed = true;
            resolvedPath = resolved.relativePath;
          } catch (error) {
            const replayError = toError(error);
            const policy = await this.holdPolicyRejection(room, operation, replayError);
            if (policy === "stop") return;
            if (policy) continue;
            // A receipt-capable relay checks an existing receipt before the current room mode. This
            // rejection therefore proves the old attempt never committed and may move to CAS safely.
            if (!(replayError instanceof CrdtRejectedError) || replayError.code !== "CRDT_DISABLED") {
              if (stopsReplay(replayError)) return this.deps.onReplayError(roomId, operation, replayError);
              hold(operation, replayError);
              continue;
            }
          }
        }

        const follower = operations.slice(1).find(
          (candidate) => candidate.kind === "rename" && samePath(candidate.oldRelativePath, operation.relativePath)
        );
        if (follower?.kind === "rename") {
          if (follower.attemptedAt) {
            hold(operation, new Error("An attempted follower cannot be rebased while converting CRDT operations to CAS."));
            continue;
          }
          if (committed) {
            this.rebaseFollower(operations, operation, operation.relativePath, resolvedPath);
          } else if (operation.kind === "rename") {
            follower.oldRelativePath = operation.oldRelativePath;
          } else {
            const index = operations.indexOf(follower);
            operations[index] = {
              operationId: follower.operationId,
              kind: "create",
              relativePath: follower.relativePath,
              queuedAt: follower.queuedAt,
              ...(follower.deleteAfterAck ? { deleteAfterAck: true } : {})
            };
          }
        } else {
          try {
            const isCurrent = () => !operation.deleteAfterAck && !hasLineageFollower(operations, operation.operationId, operation.relativePath);
            if (await this.deps.convertToCas(roomId, operation, { committed, relativePath: resolvedPath }, isCurrent) === false) continue;
          } catch (error) {
            if (committed && operation.deleteAfterAck && error instanceof JournalDeleteHeldError) {
              await this.holdDelete(roomId, operation, resolvedPath, error);
              continue;
            }
            const conversionError = toError(error);
            if (stopsReplay(conversionError)) return this.deps.onReplayError(roomId, operation, conversionError);
            hold(operation, conversionError);
            if (!(conversionError instanceof CrdtRejectedError)) this.deps.retryLater?.(roomId);
            continue;
          }
        }
        const index = operations.indexOf(operation);
        if (index >= 0) operations.splice(index, 1);
        await this.persist();
      }
      return;
    }
    if (!ready.receiptsSupported) {
      if (operations.length > 0 && !this.unsupportedNotified.has(roomId)) {
        this.unsupportedNotified.add(roomId);
        this.deps.onUnsupported(roomId);
      }
      return;
    }

    while (operations.length > 0 && this.readyRooms.get(roomId) === ready && this.deps.canReplay(room)) {
      const operation = await this.prepareReplayHead(roomId, room, operations, held);
      if (operation === "stop") return;
      if (operation === "continue" || operations[0] !== operation) continue;
      const requestedPath = operation.relativePath;
      const finalIntent = finalIntentForHead(operations);
      if (isMountedPathBlocked(room, finalIntent.relativePath) || isMountedPathBlocked(room, operation.relativePath) ||
        (operation.kind === "rename" && isMountedPathBlocked(room, operation.oldRelativePath))) {
        hold(operation);
        continue;
      }
      const present = finalIntent.deleted || await this.deps.pathExists(roomId, finalIntent.relativePath);
      if (!isIntentCurrent(operations, operation, requestedPath, finalIntent)) continue;
      if (!present) {
        const assigned = operation.kind === "create" ? operation.assignedFile : undefined;
        if (assigned && samePath(requestedPath, finalIntent.relativePath) && !isMountedPathBlocked(room, assigned.relativePath) &&
            await this.deps.isAssignedFileStillHere?.(roomId, assigned)) {
          if (!isIntentCurrent(operations, operation, requestedPath, finalIntent) || this.readyRooms.get(roomId) !== ready) continue;
          operation.acknowledgedFor = requestedPath;
          operation.relativePath = assigned.relativePath;
          await this.persist();
          continue;
        }
        await this.dropMissing(roomId, operations, operation, finalIntent.relativePath);
        continue;
      }

      // What follows compares the operation with the last snapshot and the relay's abilities. Both end with the connection.
      if (this.readyRooms.get(roomId) !== ready) return;
      const releasable = operation.kind === "rename" && operation.acknowledgedFor === undefined && this.deps.releaseRenamedNote !== undefined;
      // An earlier attempt has to be sent again, because only the relay knows whether it got through.
      const gone = releasable && !operation.attemptedAt && !this.isFollowed(operation) && this.isSourceUncertain(room, operation) &&
        this.deps.isNameShared?.(roomId, operation.oldRelativePath) === false;
      const destination = releasable && !finalIntent.deleted ? this.deps.sharedRenameDestination?.(roomId, operation.oldRelativePath) : undefined;
      // Under the name that an earlier attempt asked for, it is that attempt which got through.
      const movedByTeammate = destination !== undefined && !(operation.attemptedAt && samePath(destination, operation.relativePath));
      const legacyDeleteAtDestination = operation.kind === "rename" && this.canDeleteAtLegacyDestination(roomId, operation);
      if (!legacyDeleteAtDestination && (movedByTeammate || gone || this.isDeletedNoteGone(roomId, operation) || (releasable && this.isGivenUp(room, operation)) ||
          (releasable && this.deps.isNoteReplaced?.(roomId, operation.oldRelativePath, operation.relativePath)))) {
        if (!await this.releaseRename(roomId, operations, operation)) hold(operation);
        continue;
      }

      const firstAttempt = !operation.attemptedAt;
      // On old relays, a rename replay can move a replacement at the old path if the receipt is
      // missing. When the snapshot puts the original at the exact destination, ask only for the
      // receipt-guarded delete there. The relay still has to prove the receipt and current epoch.
      let resolved: { relativePath: string; movedOn?: boolean };
      if (operation.acknowledgedFor !== undefined) {
        const movedOn = !operation.deleteAfterAck && this.acknowledgedOn.get(operation) !== this.connection &&
          this.deps.hasNoteMovedOn?.(roomId, operation.relativePath) === true;
        if (movedOn && operation.kind === "create" && this.deps.releaseRenamedNote) {
          if (!await this.releaseRename(roomId, operations, operation)) hold(operation);
          continue;
        }
        resolved = { relativePath: operation.relativePath, movedOn };
      } else if (legacyDeleteAtDestination) {
        resolved = { relativePath: operation.relativePath };
      } else try {
        if (!operation.attemptedAt) {
          operation.attemptedAt = this.now();
          await this.persist();
        }
        // The note can have left its name while this was saved. Nothing was sent, so the rename waits like any other.
        if (firstAttempt && releasable && operation.kind === "rename" && this.isSourceUncertain(room, operation)) {
          delete operation.attemptedAt;
          await this.persist();
          continue;
        }
        this.triedAt.set(operation, performance.now());
        // A delete that follows finds the note by the operation, wherever it is.
        const resent = !firstAttempt && !operation.deleteAfterAck && this.deps.releaseRenamedNote !== undefined;
        const isFileAway = (path = operation.relativePath) => operation.deleteAfterAck === true || hasLineageFollower(operations, operation.operationId, path);
        const moveToFreeName = (assignedPath: string) => this.moveToFreeName(room, operations, operation, assignedPath, () => !isFileAway());
        // Opening the note would move whatever file has its name by now to the one that the relay gave it.
        resolved = operation.kind === "create" && operation.deleteAfterAck
          ? await this.deps.resolveCreate(roomId, operation.relativePath, operation.operationId, operation.adoptIfExists)
          : operation.kind === "create"
          ? await this.deps.create(roomId, operation.relativePath, operation.operationId, { isFileAway, moveToFreeName, ...(operation.adoptIfExists && { adoptIfExists: true }), ...(resent && { resent }) })
          : await this.deps.rename(roomId, operation.oldRelativePath, operation.relativePath, operation.operationId, { isSourceKnown: () => !this.isSourceUncertain(room, operation), ...(resent && { resent }) });
      } catch (error) {
        const replayError = toError(error);
        const policy = await this.holdPolicyRejection(room, operation, replayError);
        if (policy === "stop") return;
        if (policy) continue;
        if (
          replayError instanceof CrdtRejectedError &&
          replayError.code !== "CRDT_OPERATION_DEVICE_MISMATCH" &&
          // Not an answer of the relay: the room was unmounted or the plugin stopped while it worked on the request.
          replayError.code !== "SESSION_INVALIDATED"
        ) {
          // A protocol rejection proves the relay did not commit this operation. It is therefore
          // safe to make the payload editable again. Give that editable payload a fresh operation
          // ID so one ID is never reused for a different mutation; transport failures remain
          // ambiguous and keep attemptedAt plus the exact original ID/payload.
          const { attemptedAt, relativePath: requested } = operation;
          delete operation.attemptedAt;
          operation.operationId = this.createOperationId();
          const isTaken = operation.kind === "rename" && replayError.code === "FILE_EXISTS";
          // Before anything is awaited: the name can be free again by the time this is saved.
          if (isTaken) this.refusedNames.set(operation, requested);
          await this.persist();
          if (operation.kind === "rename" && isTaken) {
            // The user can have renamed or deleted the file while this was saved.
            if (operations.includes(operation) && operation.relativePath === requested && this.refusedNames.get(operation) === requested &&
                !await this.waitForAnotherName(roomId, operations, operation, attemptedAt!, replayError)) hold(operation);
            continue;
          }
          const isRefused = releasable && operation.kind === "rename" && replayError.code === "PERMISSION_DENIED";
          if (isRefused || replayError.code === "NOTE_MOVED_ON" || (releasable && (replayError.code === "NOT_FOUND" || replayError.code === "FILE_DELETED"))) {
            if (!await this.releaseRename(roomId, operations, operation)) hold(operation);
            else if (isRefused) this.deps.onRenameRefused?.(roomId, operation.oldRelativePath, finalIntent.relativePath);
            continue;
          }
        }
        if (stopsReplay(replayError)) return this.deps.onReplayError(roomId, operation, replayError);
        hold(operation, replayError);
        if (!(replayError instanceof CrdtRejectedError)) this.deps.retryLater?.(roomId);
        continue;
      }

      const reassigned = !samePath(resolved.relativePath, operation.relativePath);
      try {
        if (operation.acknowledgedFor === undefined) {
          this.acknowledgedOn.set(operation, this.connection);
          operation.acknowledgedFor = operation.relativePath;
          if (reassigned) this.rebaseFollower(operations, operation, operation.relativePath, resolved.relativePath);
          operation.relativePath = resolved.relativePath;
          // The file has the new name by now. Looked for under the old one after a restart, it would be missing. And a
          // new note that got its generated name must not be shared again once its text is.
          if (reassigned || (operation.kind === "rename" && operation.generatedName !== undefined)) await this.persist();
        }
        if (!operation.deleteAfterAck && !resolved.movedOn && !hasLineageFollower(operations, operation.operationId, operation.relativePath)) {
          // A restart can leave no live session at the final local path. This is especially important
          // when an attempted create at A is followed by an offline rename to B: the receipt must be
          // resolved at A first, but the only disk text now lives at B. Re-open/reconcile B before the
          // journal stops protecting it so that content, not only the structural rename, converges.
          await this.deps.reconcilePath(roomId, resolved.relativePath);
        }
        // The user can have deleted the note during any of the steps above.
        if (operation.deleteAfterAck) {
          try {
            await this.deps.queueDelete(roomId, resolved.relativePath, operation.operationId);
          } catch (error) {
            if (!(error instanceof JournalDeleteHeldError)) throw error;
            await this.holdDelete(roomId, operation, resolved.relativePath, error);
            continue;
          }
        }
        // The next rename of this note starts from a name that the relay has just given to it. The answer to an earlier
        // attempt can be old news, unless the last snapshot had no note under that name.
        const next = operations.find((candidate) => candidate !== operation && candidate.kind === "rename" && samePath(candidate.oldRelativePath, resolved.relativePath));
        if (next && (firstAttempt || this.deps.isNameShared?.(roomId, resolved.relativePath) === false)) this.followedRenames.set(next, this.connection);
        // The last snapshot can be older than this rename, and has the note under its first name then. That would pass for
        // a teammate's rename, and the user's next one would be dropped for it.
        if (resolved.movedOn && this.acknowledgedOn.get(operation) === this.connection) this.uncertainNames.set(settlingKey(roomId, resolved.relativePath), performance.now());
        const completedIndex = operations.findIndex((candidate) => candidate.operationId === operation.operationId);
        if (completedIndex >= 0) operations.splice(completedIndex, 1);
        await this.persist();
        if (resolved.movedOn || reassigned || this.refusedNames.has(operation)) this.deps.onNameReleased?.(roomId);
      } catch (error) {
        // The relay ACK already proved the structural mutation committed. Keep the attempted
        // operation, so the next replay goes on with this local follow-up; assigning a new ID here
        // could create a duplicate document.
        const followUpError = toError(error);
        await this.persist();
        if (stopsReplay(followUpError)) return this.deps.onReplayError(roomId, operation, followUpError);
        hold(operation, followUpError);
        if (!(followUpError instanceof CrdtRejectedError)) this.deps.retryLater?.(roomId);
      }
    }
  }

  /**
   * The note of `operation` has the name `resolvedPath` on the relay instead of the one it asked for, so its next rename
   * starts from there. What is queued before that rename and touches this name is about another file, which has it on this
   * computer. That goes after the rename, with everything that depends on it: the rename would count as one of that file.
   * When the rename also needs a name that these free, the note steps aside to a temporary one for that time.
   */
  private rebaseFollower(operations: PendingCrdtOperation[], operation: PendingCrdtOperation, requestedPath: string, resolvedPath: string): void {
    const start = operations.indexOf(operation) + 1;
    const index = operations.findIndex((candidate, at) => at >= start && !candidate.attemptedAt && candidate.kind === "rename" && samePath(candidate.oldRelativePath, requestedPath));
    const follower = operations[index];
    if (follower?.kind !== "rename") return;
    follower.oldRelativePath = resolvedPath;
    const others = new Set([portablePathKey(resolvedPath)]);
    const later = operations.slice(start, index).filter((candidate) => {
      const keys = pathsOf(candidate).map(portablePathKey);
      if (!keys.some((key) => others.has(key))) return false;
      for (const key of keys) others.add(key);
      return true;
    });
    const sooner = operations.slice(start, index).filter((candidate) => !later.includes(candidate));
    const moved: PendingCrdtOperation[] = [follower, ...later];
    if (later.some((candidate) => pathsOf(candidate).some((path) => samePath(path, follower.relativePath)))) {
      const operationId = this.createOperationId();
      const relativePath = `${resolvedPath.slice(0, resolvedPath.lastIndexOf("/") + 1)}Renaming ${operationId.slice(0, 8)}.md`;
      moved.unshift({ operationId, kind: "rename", oldRelativePath: resolvedPath, relativePath, queuedAt: follower.queuedAt,
        ...(follower.sourceIdentity && { sourceIdentity: follower.sourceIdentity }) });
      follower.oldRelativePath = relativePath;
      // An edit under one of these names has waited for them, and only a snapshot picks it up.
      this.refusedNames.set(follower, undefined);
      moved.push(...moved.splice(1, 1));
    }
    operations.splice(start, index + 1 - start, ...sooner, ...moved);
  }

  /** The file of a queued operation was deleted while nothing watched it, so nothing is left to share or to move, and
   *  its names are free again. A note that the relay has comes back from there. */
  private async dropMissing(roomId: string, operations: PendingCrdtOperation[], operation: PendingCrdtOperation, relativePath: string): Promise<void> {
    const paths = pathsOf(operation);
    const isNews = operation.kind === "create" && !operation.attemptedAt;
    let last = operation;
    for (const follower of operations.slice(operations.indexOf(operation) + 1)) {
      if (follower.kind !== "rename" || !samePath(follower.oldRelativePath, last.relativePath)) continue;
      operations.splice(operations.indexOf(last), 1);
      last = follower;
      paths.push(follower.relativePath);
    }
    operations.splice(operations.indexOf(last), 1);
    await this.persist();
    await this.deps.onFileMissing?.(roomId, paths);
    // The user deleted a note that nobody else has seen, which is nothing to report.
    if (!isNews) {
      this.deps.onReplayError(roomId, operation, Object.assign(
        new Error(`The file "${relativePath}" is not on this computer any more. If the room has it, it comes back.`), { code: "LOCAL_PATH_MISSING" }));
    }
    this.deps.onNameReleased?.(roomId);
  }

  /** The user is told once per connection, however often the queue is replayed. */
  private reportHeld(roomId: string, operation: PendingCrdtOperation, error: Error): void {
    const reported = this.reportedErrors.get(operation);
    if (reported?.connection === this.connection && reported.message === error.message) return;
    this.reportedErrors.set(operation, { connection: this.connection, message: error.message });
    this.deps.onReplayError(roomId, operation, error);
  }

  /** What the user did is queued in memory. When it cannot be saved now, that is tried again
   *  before the queue is sent. */
  private async persistOrRetry(roomId: string): Promise<boolean> {
    try {
      await this.persist();
      this.pendingSaves.delete(roomId);
      return true;
    } catch (error) {
      if (!this.deps.retryLater) throw error;
      this.pendingSaves.add(roomId);
      console.error("Vault Rooms: could not save a queued change yet", toError(error));
      this.deps.retryLater(roomId);
      return false;
    }
  }

  private persist(): Promise<void> {
    const next = this.persistChain.catch(() => undefined).then(() => this.deps.persist());
    this.persistChain = next;
    return next;
  }
}

function operationsFor(room: MountedRoomState): PendingCrdtOperation[] {
  return (room.pendingCrdtOperations ??= []);
}

/** Every name an operation touches. */
function pathsOf(operation: PendingCrdtOperation): string[] {
  return [
    ...(operation.kind === "rename" ? [operation.oldRelativePath] : []), operation.relativePath,
    ...(operation.kind === "create" && operation.assignedFile ? [operation.assignedFile.relativePath] : []),
    ...(operation.heldDelete ? [operation.heldDelete.relativePath] : [])
  ];
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index]!)) return index;
  }
  return -1;
}

function finalIntentForHead(operations: PendingCrdtOperation[]): { relativePath: string; deleted: boolean } {
  let relativePath = operations[0]!.relativePath;
  let deleted = operations[0]!.deleteAfterAck === true;
  for (let index = 1; index < operations.length && !deleted; index += 1) {
    const operation = operations[index]!;
    if (operation.kind === "rename" && samePath(operation.oldRelativePath, relativePath)) {
      relativePath = operation.relativePath;
      deleted = operation.deleteAfterAck === true;
    }
  }
  return { relativePath, deleted };
}

/** False once the user has renamed or deleted the file of the operation being replayed. */
function settlingKey(roomId: string, relativePath: string): string {
  return `${roomId}\0${portablePathKey(relativePath)}`;
}

function isIntentCurrent(
  operations: PendingCrdtOperation[],
  operation: PendingCrdtOperation,
  requestedPath: string,
  intent: { relativePath: string; deleted: boolean }
): boolean {
  if (operations[0] !== operation || operation.relativePath !== requestedPath) return false;
  const current = finalIntentForHead(operations);
  return current.relativePath === intent.relativePath && current.deleted === intent.deleted;
}

function hasLineageFollower(
  operations: PendingCrdtOperation[],
  completedOperationId: string,
  relativePath: string
): boolean {
  const completedIndex = operations.findIndex((operation) => operation.operationId === completedOperationId);
  return operations.slice(completedIndex + 1).some(
    (operation) => operation.kind === "rename" && samePath(operation.oldRelativePath, relativePath)
  );
}

/** True for an error that every other operation would run into as well. */
function stopsReplay(error: Error): boolean {
  return error instanceof ConnectionLostError ||
    (error instanceof CrdtRejectedError && (error.code === "CRDT_DISABLED" || error.code === "SESSION_INVALIDATED"));
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function samePath(left: string, right: string): boolean {
  return portablePathKey(left) === portablePathKey(right);
}
