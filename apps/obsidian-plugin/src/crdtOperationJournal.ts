import { portablePathKey } from "@vault-rooms/protocol";
import { isMountedPathBlocked, isRoomBlockedFileType, type HeldJournalDelete, type MountedRoomState, type PendingCrdtOperation } from "./syncClient.js";
import { CrdtRejectedError } from "./crdtSession.js";

export type CrdtOperationJournalDeps = {
  getRoom: (roomId: string) => MountedRoomState | undefined;
  persist: () => Promise<void>;
  canReplay: (room: MountedRoomState) => boolean;
  pathExists: (roomId: string, relativePath: string) => Promise<boolean>;
  create: (roomId: string, relativePath: string, operationId: string, options?: { adoptIfExists?: boolean }) => Promise<{ relativePath: string }>;
  rename: (roomId: string, oldRelativePath: string, relativePath: string, operationId: string) => Promise<{ relativePath: string }>;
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
  convertToCas: (
    roomId: string,
    operation: PendingCrdtOperation,
    outcome: { committed: boolean; relativePath: string }
  ) => Promise<void>;
  onUnsupported: (roomId: string) => void;
  onReplayError: (roomId: string, operation: PendingCrdtOperation, error: Error) => void;
  createOperationId?: () => string;
  now?: () => string;
};

export type JournalDeleteDisposition =
  | { handled: true }
  | { handled: false; relativePath: string };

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
  private persistChain: Promise<void> = Promise.resolve();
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
    if (!operations.some((operation) => samePath(operation.relativePath, relativePath) && !operation.deleteAfterAck)) {
      operations.push({
        operationId: this.createOperationId(),
        kind: "create",
        relativePath,
        queuedAt: this.now()
      });
    }
    await this.persist();
    this.scheduleReplay(roomId);
  }

  async recordRename(roomId: string, oldRelativePath: string, relativePath: string): Promise<void> {
    const room = this.deps.getRoom(roomId);
    if (!room) return;
    const operations = operationsFor(room);
    const existingIndex = findLastIndex(operations, (operation) => samePath(operation.relativePath, oldRelativePath) && !operation.deleteAfterAck);
    const existing = existingIndex >= 0 ? operations[existingIndex] : undefined;
    if (existing && !existing.attemptedAt) {
      existing.relativePath = relativePath;
    } else {
      operations.push({
        operationId: this.createOperationId(),
        kind: "rename",
        oldRelativePath,
        relativePath,
        queuedAt: this.now()
      });
    }
    await this.persist();
    this.scheduleReplay(roomId);
  }

  async recordDelete(roomId: string, relativePath: string): Promise<JournalDeleteDisposition> {
    const room = this.deps.getRoom(roomId);
    if (!room) return { handled: false, relativePath };
    const operations = operationsFor(room);
    let targetPath = relativePath;

    for (;;) {
      const index = findLastIndex(operations, (operation) => samePath(operation.relativePath, targetPath) && !operation.deleteAfterAck);
      if (index < 0) {
        await this.persist();
        return { handled: false, relativePath: targetPath };
      }
      const operation = operations[index]!;
      if (operation.attemptedAt) {
        operation.deleteAfterAck = true;
        await this.persist();
        this.scheduleReplay(roomId);
        return { handled: true };
      }

      operations.splice(index, 1);
      if (operation.kind === "create") {
        await this.persist();
        return { handled: true };
      }
      targetPath = operation.oldRelativePath;
      // Continue reducing into the preceding operation in this lineage. If there is none, the
      // caller must issue the ordinary CAS delete at the original server path.
    }
  }

  isPathProtected(roomId: string, relativePath: string): boolean {
    const operations = this.deps.getRoom(roomId)?.pendingCrdtOperations ?? [];
    return operations.some(
      (operation) =>
        samePath(operation.relativePath, relativePath) ||
        (operation.kind === "rename" && samePath(operation.oldRelativePath, relativePath)) ||
        // The relay may have assigned another name, and a snapshot download there must not read as a recreate.
        (operation.heldDelete !== undefined && samePath(operation.heldDelete.relativePath, relativePath))
    );
  }

  /** A teammate's delete can settle a held delete now instead of at the next reconnect. */
  noteRemoteDelete(roomId: string, relativePath: string): void {
    const operations = this.deps.getRoom(roomId)?.pendingCrdtOperations ?? [];
    if (operations.some((operation) => operation.heldDelete && samePath(operation.heldDelete.relativePath, relativePath))) {
      this.scheduleReplay(roomId);
    }
  }

  markSnapshotReady(roomId: string, receiptsSupported: boolean): void {
    this.readyRooms.set(roomId, { receiptsSupported });
    this.scheduleReplay(roomId);
  }

  /** Replays again after the room's file policy changed, e.g. once a type the relay refused is known to be blocked. */
  resume(roomId: string): void {
    this.scheduleReplay(roomId);
  }

  markDisconnected(): void {
    this.readyRooms.clear();
  }

  async drain(roomId: string): Promise<void> {
    await (this.replayChains.get(roomId) ?? Promise.resolve());
  }

  /**
   * The relay checks the current policy before looking up receipts. A blocked attempt may
   * therefore already have committed. Keep its payload and every dependent rename intact,
   * and only promote work that touches none of the deferred paths.
   */
  private selectReplayHead(room: MountedRoomState, operations: PendingCrdtOperation[]): boolean {
    const held = new Set<string>();
    for (const [index, op] of operations.entries()) {
      const paths = op.kind === "rename" ? [op.oldRelativePath, op.relativePath] : [op.relativePath];
      if (op.heldDelete) paths.push(op.heldDelete.relativePath);
      const blockedAttempt = Boolean(op.attemptedAt) && paths.some((path) => isRoomBlockedFileType(room, path));
      if (op.heldDelete || blockedAttempt || paths.some((path) => held.has(portablePathKey(path)))) {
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

  /** Only unsent operations may be reduced to their shareable half. */
  private async prepareReplayHead(roomId: string, room: MountedRoomState, operations: PendingCrdtOperation[]): Promise<"stop" | "continue" | "ready"> {
    if (!this.selectReplayHead(room, operations)) return "stop";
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
    if (!blocked(operation.relativePath)) return "ready";
    // The unsent move never reached the relay, and nothing proves the shared source is still the moved
    // note. It stays shared; the move is complete on this computer only.
    const keepsSource = operation.kind === "rename" && !blocked(operation.oldRelativePath);
    if (keepsSource) {
      try {
        await this.deps.keepSharedPath(roomId, operation.oldRelativePath);
      } catch (error) {
        this.deps.onReplayError(roomId, operation, toError(error));
        return "stop";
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

  private scheduleReplay(roomId: string): void {
    const previous = this.replayChains.get(roomId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.replay(roomId));
    this.replayChains.set(roomId, next);
  }

  private async replay(roomId: string): Promise<void> {
    const ready = this.readyRooms.get(roomId);
    const room = this.deps.getRoom(roomId);
    if (!ready || !room || !this.deps.canReplay(room)) return;
    const operations = operationsFor(room);
    if (ready.receiptsSupported) await this.retryHeldDeletes(roomId, operations);
    if (room.crdtEnabled !== true) {
      while (operations.length > 0 && this.readyRooms.get(roomId) === ready && this.deps.canReplay(room)) {
        const head = await this.prepareReplayHead(roomId, room, operations);
        if (head === "stop") return;
        if (head === "continue") continue;
        const operation = operations[0]!;
        const finalIntent = finalIntentForHead(operations);
        if (isMountedPathBlocked(room, finalIntent.relativePath) || isMountedPathBlocked(room, operation.relativePath) ||
          (operation.kind === "rename" && isMountedPathBlocked(room, operation.oldRelativePath))) return;
        if (!finalIntent.deleted && !(await this.deps.pathExists(roomId, finalIntent.relativePath))) {
          this.deps.onReplayError(
            roomId,
            operation,
            Object.assign(
              new Error(`The local file "${finalIntent.relativePath}" no longer exists, so its offline operation was not converted.`),
              { code: "LOCAL_PATH_MISSING" }
            )
          );
          return;
        }

        let committed = false;
        let resolvedPath = operation.relativePath;
        if (operation.attemptedAt) {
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
              this.deps.onReplayError(roomId, operation, replayError);
              return;
            }
          }
        }

        const follower = operations.slice(1).find(
          (candidate) => candidate.kind === "rename" && samePath(candidate.oldRelativePath, operation.relativePath)
        );
        if (follower?.kind === "rename") {
          if (follower.attemptedAt) {
            this.deps.onReplayError(
              roomId,
              operation,
              new Error("An attempted follower cannot be rebased while converting CRDT operations to CAS.")
            );
            return;
          }
          if (committed) {
            follower.oldRelativePath = resolvedPath;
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
            await this.deps.convertToCas(roomId, operation, { committed, relativePath: resolvedPath });
          } catch (error) {
            if (committed && operation.deleteAfterAck && error instanceof JournalDeleteHeldError) {
              await this.holdDelete(roomId, operation, resolvedPath, error);
              continue;
            }
            this.deps.onReplayError(roomId, operation, toError(error));
            return;
          }
        }
        operations.shift();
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
      const head = await this.prepareReplayHead(roomId, room, operations);
      if (head === "stop") return;
      if (head === "continue") continue;
      const operation = operations[0]!;
      const finalIntent = finalIntentForHead(operations);
      if (isMountedPathBlocked(room, finalIntent.relativePath) || isMountedPathBlocked(room, operation.relativePath) ||
        (operation.kind === "rename" && isMountedPathBlocked(room, operation.oldRelativePath))) return;
      if (!finalIntent.deleted && !(await this.deps.pathExists(roomId, finalIntent.relativePath))) {
        this.deps.onReplayError(
          roomId,
          operation,
          Object.assign(
            new Error(`The local file "${finalIntent.relativePath}" no longer exists, so its CRDT operation was not replayed.`),
            { code: "LOCAL_PATH_MISSING" }
          )
        );
        return;
      }

      let resolved: { relativePath: string };
      try {
        if (!operation.attemptedAt) {
          operation.attemptedAt = this.now();
          await this.persist();
        }
        resolved = operation.kind === "create"
          ? await this.deps.create(roomId, operation.relativePath, operation.operationId,
            operation.adoptIfExists ? { adoptIfExists: true } : undefined)
          : await this.deps.rename(roomId, operation.oldRelativePath, operation.relativePath, operation.operationId);
      } catch (error) {
        const replayError = toError(error);
        const policy = await this.holdPolicyRejection(room, operation, replayError);
        if (policy === "stop") return;
        if (policy) continue;
        if (
          replayError instanceof CrdtRejectedError &&
          replayError.code !== "CRDT_OPERATION_DEVICE_MISMATCH"
        ) {
          // A protocol rejection proves the relay did not commit this operation. It is therefore
          // safe to make the payload editable again. Give that editable payload a fresh operation
          // ID so one ID is never reused for a different mutation; transport failures remain
          // ambiguous and keep attemptedAt plus the exact original ID/payload.
          delete operation.attemptedAt;
          operation.operationId = this.createOperationId();
          await this.persist();
        }
        this.deps.onReplayError(roomId, operation, replayError);
        return;
      }

      try {
        const hasFollower = hasLineageFollower(operations, operation.operationId, operation.relativePath);
        if (operation.deleteAfterAck) {
          try {
            await this.deps.queueDelete(roomId, resolved.relativePath, operation.operationId);
          } catch (error) {
            if (!(error instanceof JournalDeleteHeldError)) throw error;
            await this.holdDelete(roomId, operation, resolved.relativePath, error);
            continue;
          }
        } else if (!hasFollower) {
          // A restart can leave no live session at the final local path. This is especially important
          // when an attempted create at A is followed by an offline rename to B: the receipt must be
          // resolved at A first, but the only disk text now lives at B. Re-open/reconcile B before the
          // journal stops protecting it so that content, not only the structural rename, converges.
          await this.deps.reconcilePath(roomId, resolved.relativePath);
        }
        if (resolved.relativePath !== operation.relativePath) {
          rebaseUnattemptedFollowers(operations, operation.operationId, operation.relativePath, resolved.relativePath);
        }
        const completedIndex = operations.findIndex((candidate) => candidate.operationId === operation.operationId);
        if (completedIndex >= 0) operations.splice(completedIndex, 1);
        await this.persist();
      } catch (error) {
        // The relay ACK already proved the structural mutation committed. Keep the attempted
        // operation immutable so the next replay resolves the same receipt before retrying this
        // local follow-up; assigning a new ID here could create a duplicate document.
        this.deps.onReplayError(roomId, operation, toError(error));
        return;
      }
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

function rebaseUnattemptedFollowers(
  operations: PendingCrdtOperation[],
  completedOperationId: string,
  requestedPath: string,
  resolvedPath: string
): void {
  const completedIndex = operations.findIndex((operation) => operation.operationId === completedOperationId);
  for (let index = completedIndex + 1; index < operations.length; index += 1) {
    const follower = operations[index]!;
    if (follower.attemptedAt || follower.kind !== "rename" || !samePath(follower.oldRelativePath, requestedPath)) continue;
    follower.oldRelativePath = resolvedPath;
    return;
  }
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

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function samePath(left: string, right: string): boolean {
  return portablePathKey(left) === portablePathKey(right);
}
