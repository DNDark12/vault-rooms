import { isCrdtEligiblePath, portablePathKey } from "@vault-rooms/protocol";
import type { RenameHint } from "./fileWatcher.js";
import { userFacingError } from "./errorMessages.js";
import { getMountedFileEntry, knownDeleteHashes, isMountedPathBlocked, isRoomBlockedFileType, localPortablePathError, isConflictCopyPath, resolveCanPushLocalEdits, type MountedRoomState, VaultSyncEngine } from "./syncClient.js";
import { PANEL_COPY } from "./views/panelCopy.js";
import { pausedPathModel } from "./views/pausedPathModel.js";

/** Errors that cannot succeed by retrying the same write. */
const TERMINAL_ERROR_CODES = new Set(["FILE_TOO_LARGE", "INVALID_PATH", "VALIDATION_ERROR", "STORAGE_QUOTA_EXCEEDED", "CRDT_DELETE_TARGET_CHANGED"]);

export function isTerminalSyncError(error: unknown): boolean {
  const response = error as { code?: unknown; httpStatus?: number } | null;
  if ((response?.httpStatus ?? 0) >= 500) return false;
  const code = response?.code;
  return typeof code === "string" && TERMINAL_ERROR_CODES.has(code);
}

/** A transient local, transport, or relay failure. */
function mayPassSoon(error: unknown): boolean {
  const response = error as { code?: unknown; httpStatus?: number } | null;
  const code = response?.code;
  return (response?.httpStatus ?? 0) >= 500 || (typeof code === "string" && /^E[A-Z0-9]+$/.test(code)) || error instanceof TypeError;
}

const FIRST_RETRY_MS = 5_000;
/** The last one is about five minutes after the first failure. Later ones wait for the next connection. */
const MAX_RETRIES = 6;

export type RoomPushCoordinatorDeps = {
  room: MountedRoomState;
  syncEngine: VaultSyncEngine;
  deviceName: string;
  /** Persists settings so pending state (dirty/localDeleted) survives a mid-debounce restart. */
  onPersist: () => void;
  onError: (relativePath: string, error: unknown) => void;
  /** A local delete is settled: the relay has that note no more, or the user created it again. */
  onDeleted?: (relativePath: string) => void;
  /** A new note that waited to be sent as a whole file, in a room that has live editing by now. */
  onNewLiveNote?: (relativePath: string) => void;
  debounceMs: number;
  /** Checked before scheduling/running any push - lets the caller bail out if the room was
   *  unmounted or replaced while a debounce timer or retry was pending. */
  isStillMounted: () => boolean;
  /** Without a connection, the next one sends everything anyway. */
  isConnected?: () => boolean;
  /** Runs with each new attempt after a failure that may pass by itself. */
  onRetry?: () => void;
  schedule?: (fn: () => void, ms: number) => number;
  cancel?: (id: number) => void;
};

/**
 * Coordinates local -> server pushes for one mounted room: debounces rapid edits per path,
 * serializes pushes per path (so overlapping in-flight pushes for the same path can't
 * self-conflict), marks files dirty/pending-delete synchronously so a mid-debounce restart doesn't
 * lose track of unsynced work, and re-drives any still-pending work on retryPending() (e.g. when
 * the live-sync socket reconnects). This is the coordination logic that used to live untested
 * inline in main.ts's watchMountedRoom().
 */
export class RoomPushCoordinator {
  private disposed = false;
  private readonly pendingTimers = new Map<string, number>();
  private readonly invalidNamesNotified = new Set<string>();
  private readonly blockedPathsNotified = new Set<string>();
  private readonly blockedFileTypesNotified = new Set<string>();
  private readonly retries = new Map<string | undefined, { count: number; timer?: number }>();
  private readonly pushChains = new Map<string, Promise<void>>();
  private readonly schedule: (fn: () => void, ms: number) => number;
  private readonly cancel: (id: number) => void;

  constructor(private readonly deps: RoomPushCoordinatorDeps) {
    this.schedule = deps.schedule ?? ((fn, ms) => window.setTimeout(fn, ms));
    this.cancel = deps.cancel ?? ((id) => window.clearTimeout(id));
  }

  /** Handles one already-classified local vault event for this room. */
  handleLocalChange(type: "create" | "modify" | "delete", relativePath: string, renameHint?: RenameHint, deleteHashes?: string[]): void {
    if (this.disposed) return;
    if (relativePath.split("/").some((part) => part.startsWith(".")) || isConflictCopyPath(relativePath) || this.notifyBlockedPath(relativePath)) {
      return;
    }
    if (this.notifyBlockedFileType(relativePath, type)) {
      this.holdBlockedFileChange(relativePath, type);
      return;
    }
    const renamedTo = renameHint && "renamedToRelativePath" in renameHint ? renameHint.renamedToRelativePath : undefined;
    if (renamedTo && this.notifyBlockedFileType(renamedTo, "create")) {
      // Renamed into a type the room refuses: the shared file leaves the room, the renamed copy stays here.
      this.handleLocalChange("delete", relativePath);
      return;
    }
    const tracked = getMountedFileEntry(this.deps.room, relativePath)?.[1];
    if (renamedTo && this.notifyBlockedPath(renamedTo)) return;
    if (renamedTo && !this.isValidNewName(renamedTo)) return;
    if (type !== "delete" && (renameHint || !tracked?.serverSha256) && !this.isValidNewName(relativePath)) return;
    if (renamedTo && portablePathKey(renamedTo) === portablePathKey(relativePath)) {
      const entry = getMountedFileEntry(this.deps.room, relativePath);
      const trackedPath = entry?.[0] ?? relativePath;
      if (entry?.[1].serverSha256) {
        this.deps.room.files[trackedPath] = { ...entry[1], localDeleted: true, renamedToRelativePath: renamedTo, syncError: undefined };
        this.deps.onPersist();
        this.debounce(relativePath, () => this.enqueue(relativePath, () => this.pushPendingRename(trackedPath, renamedTo)));
      }
      return;
    }
    if (type === "delete") {
      this.handleLocalDelete(relativePath, deleteHashes);
      return;
    }
    this.handleLocalEdit(relativePath);
  }

  /** A room that blocks programs and scripts keeps such a file on this computer only; says so once per path. */
  private notifyBlockedFileType(relativePath: string, type: "create" | "modify" | "delete"): boolean {
    if (!isRoomBlockedFileType(this.deps.room, relativePath)) return false;
    if (type !== "delete" && !this.blockedFileTypesNotified.has(relativePath)) {
      this.blockedFileTypesNotified.add(relativePath);
      // Surfaces as `couldn't sync "<path>" - <message>`, with the same wording a relay rejection gets.
      const message = userFacingError({ code: "BLOCKED_FILE_TYPE", message: "BLOCKED_FILE_TYPE" }, "this room doesn't share this file type.");
      this.deps.onError(relativePath, Object.assign(new Error(message), { code: "BLOCKED_FILE_TYPE" }));
    }
    return true;
  }

  /**
   * A file this room shared before it started blocking its type is still tracked here. A local edit or delete keeps
   * that intent without pushing it. Existing Markdown in a live room needs a CRDT handshake after unblock,
   * while deletes and other edits keep their usual REST retry state.
   * A file that was never shared stays untracked.
   */
  private holdBlockedFileChange(relativePath: string, type: "create" | "modify" | "delete"): void {
    const { room } = this.deps;
    const entry = getMountedFileEntry(room, relativePath);
    if (!entry?.[1].serverSha256) return;
    const [trackedPath, tracked] = entry;
    const key = portablePathKey(trackedPath);
    const pending = room.pendingCrdtTextPaths?.some((path) => portablePathKey(path) === key);
    if (type !== "delete" && room.crdtEnabled && isCrdtEligiblePath(trackedPath)) {
      if (pending && !tracked.dirty && !tracked.localDeleted) return;
      if (!pending) (room.pendingCrdtTextPaths ??= []).push(trackedPath);
      room.files[trackedPath] = { ...tracked, dirty: false, localDeleted: false, syncError: undefined };
      this.deps.onPersist();
      return;
    }
    if (pending) room.pendingCrdtTextPaths = room.pendingCrdtTextPaths?.filter((path) => portablePathKey(path) !== key);
    const held = type === "delete"
      ? { ...tracked, localDeleted: true, syncError: undefined }
      : { ...tracked, dirty: true, localDeleted: false, syncError: undefined };
    if (!pending && held.dirty === tracked.dirty && held.localDeleted === tracked.localDeleted) return;
    if (type === "delete" && isCrdtEligiblePath(trackedPath) && !tracked.localDeleted) held.deleteExpectedHashes = knownDeleteHashes(tracked);
    room.files[trackedPath] = held;
    this.deps.onPersist();
  }

  /** Shared with the watcher so its CRDT early return also explains the paused edit. */
  notifyBlockedPath(relativePath: string): boolean {
    const room = this.deps.room;
    if (!isMountedPathBlocked(room, relativePath)) return false;
    const key = portablePathKey(relativePath);
    const reason = pausedPathModel(room).find((group) => group.key === key || key.startsWith(`${group.key}/`))?.reason ?? "local-collision";
    const notificationKey = `${relativePath}\0${reason}`;
    if (!this.blockedPathsNotified.has(notificationKey)) {
      this.blockedPathsNotified.add(notificationKey);
      const description = reason === "server-collision" ? PANEL_COPY.pausedPaths.serverCollision
        : reason === "local-collision" ? PANEL_COPY.pausedPaths.localCollision : PANEL_COPY.pausedPaths.recoveryPending;
      this.deps.onError(relativePath, Object.assign(new Error(PANEL_COPY.pausedPaths.editNotice(relativePath, description)), {
        code: "PATH_COLLISION", reason
      }));
    }
    return true;
  }

  /** Re-enqueues every file currently marked dirty or pending-delete (and not terminally failed)
   *  through the exact same debounced/serialized push machinery - call this when connectivity is
   *  restored (e.g. the sync socket reaches "connected") instead of maintaining a second queue.
   *  `beforeSnapshot`: leaves deletes for later. A snapshot tells whether a teammate changed the file since. */
  retryPending({ beforeSnapshot = false, onlyPath }: { beforeSnapshot?: boolean; onlyPath?: string } = {}): void {
    if (this.disposed || !this.deps.isStillMounted()) {
      return;
    }
    if (beforeSnapshot) this.clearRetries();
    for (const [relativePath, state] of Object.entries(this.deps.room.files)) {
      if (!state.dirty && !state.localDeleted && !state.renamedToRelativePath) continue;
      const key = portablePathKey(relativePath);
      if (onlyPath !== undefined && key !== onlyPath) continue;
      const retry = this.retries.get(key);
      if (retry?.timer !== undefined || (onlyPath === undefined && (retry?.count ?? 0) >= MAX_RETRIES)) continue;
      if (state.syncError || state.awaitingRemoteDelete || isMountedPathBlocked(this.deps.room, relativePath)) {
        continue;
      }
      if (beforeSnapshot && (state.localDeleted || state.renamedToRelativePath)) continue;
      // Saved as dirty before the room enabled live editing. The relay takes no whole file for such a note any more.
      if (state.dirty && !state.localDeleted && !state.renamedToRelativePath && this.deps.room.crdtEnabled && isCrdtEligiblePath(relativePath)) {
        if (state.serverSha256) {
          // The local scan records the edited file's hash. Live editing needs the relay's text as its base.
          state.localSha256 = state.serverSha256;
          this.holdBlockedFileChange(relativePath, "modify");
          continue;
        }
        if (this.deps.onNewLiveNote && !isRoomBlockedFileType(this.deps.room, relativePath)) {
          delete this.deps.room.files[relativePath];
          this.deps.onNewLiveNote(relativePath);
          continue;
        }
      }
      if (isRoomBlockedFileType(this.deps.room, relativePath)) continue;
      if (state.renamedToRelativePath) {
        this.enqueue(relativePath, () => this.pushPendingRename(relativePath, state.renamedToRelativePath!));
      } else if (state.localDeleted) {
        this.enqueue(relativePath, () => this.pushDelete(relativePath));
      } else if (state.dirty) {
        this.enqueue(relativePath, () => this.deps.syncEngine.pushLocalChange(this.deps.room, relativePath, this.deps.deviceName));
      }
    }
  }

  /** Tries again soon, for example when another program holds a file for a moment. */
  retryLater(key?: string): void {
    const retry = this.retries.get(key) ?? { count: 0 };
    if (this.disposed || retry.timer !== undefined || retry.count >= MAX_RETRIES) return;
    this.retries.set(key, retry);
    retry.timer = this.schedule(() => {
      retry.timer = undefined;
      if (this.disposed || !this.deps.isStillMounted() || this.deps.isConnected?.() === false) return;
      retry.count += 1;
      this.retryPending({ onlyPath: key });
      this.deps.onRetry?.();
    }, FIRST_RETRY_MS * 2 ** retry.count);
  }

  /** The room journal drained. A later failure starts its own backoff. */
  journalRetrySettled(): void {
    const retry = this.retries.get(undefined);
    if (retry?.timer !== undefined) this.cancel(retry.timer);
    this.retries.delete(undefined);
  }

  /** Cancels all pending debounce timers - call on unmount/dispose so nothing fires after teardown. */
  dispose(): void {
    this.disposed = true;
    for (const timer of this.pendingTimers.values()) {
      this.cancel(timer);
    }
    this.pendingTimers.clear();
    this.clearRetries();
  }

  private clearRetries(): void {
    for (const { timer } of this.retries.values()) if (timer !== undefined) this.cancel(timer);
    this.retries.clear();
  }

  private handleLocalEdit(relativePath: string): void {
    const { room } = this.deps;
    const entry = getMountedFileEntry(room, relativePath);
    const trackedPath = entry?.[0] ?? relativePath;
    const existing = entry?.[1];
    if (existing?.renamedToRelativePath) {
      room.files[trackedPath] = { ...existing, dirty: true };
      this.deps.onPersist();
      this.debounce(relativePath, () => this.enqueue(relativePath, () => this.pushPendingRename(trackedPath, existing.renamedToRelativePath!)));
      return;
    }
    room.files[trackedPath] = existing
      ? { ...existing, dirty: true, localDeleted: false, syncError: undefined }
      : { serverVersion: 0, serverSha256: null, localSha256: null, dirty: true };
    this.deps.onPersist();
    this.debounce(relativePath, () => this.enqueue(relativePath, () => this.deps.syncEngine.pushLocalChange(room, relativePath, this.deps.deviceName)));
  }

  private handleLocalDelete(relativePath: string, deleteHashes?: string[]): void {
    const { room } = this.deps;
    const entry = getMountedFileEntry(room, relativePath);
    const trackedPath = entry?.[0] ?? relativePath;
    const current = entry?.[1];
    if (!current || (current.serverSha256 === null && !this.pushChains.has(portablePathKey(relativePath)))) {
      // Without a pending upload or a live server version, there is nothing to delete remotely.
      // Also cancel any debounce timer already armed for this path (e.g. from the create/edit that
      // preceded this delete), so it can't fire later against a path that no longer has anything
      // to push.
      const existingTimer = this.pendingTimers.get(portablePathKey(relativePath));
      if (existingTimer !== undefined) {
        this.cancel(existingTimer);
        this.pendingTimers.delete(portablePathKey(relativePath));
      }
      if (current?.deletedSha256) {
        room.files[trackedPath] = {
          serverVersion: current.serverVersion, serverSha256: null, localSha256: null,
          deletedSha256: current.deletedSha256, dirty: false
        };
      } else {
        delete room.files[trackedPath];
      }
      this.deps.onPersist();
      return;
    }
    room.files[trackedPath] = { ...current, localDeleted: true, syncError: undefined };
    // An earlier delete that was given up says nothing about this one.
    if (!current.localDeleted) {
      delete room.files[trackedPath].deleteSent;
      if (isCrdtEligiblePath(trackedPath)) room.files[trackedPath].deleteExpectedHashes = deleteHashes ?? knownDeleteHashes(current);
    }
    this.deps.onPersist();
    this.debounce(relativePath, () => this.enqueue(relativePath, () => this.pushDelete(relativePath)));
  }

  private isValidNewName(relativePath: string): boolean {
    const error = localPortablePathError(relativePath);
    if (!error) return true;
    const notificationKey = `${relativePath}\0${error.message}`;
    if (!this.invalidNamesNotified.has(notificationKey)) {
      this.invalidNamesNotified.add(notificationKey);
      this.deps.onError(relativePath, error);
    }
    return false;
  }

  private async pushDelete(relativePath: string): Promise<void> {
    // The file came back meanwhile.
    const { room, syncEngine, deviceName } = this.deps;
    if (getMountedFileEntry(room, relativePath)?.[1].localDeleted === false) return;
    await syncEngine.pushLocalDelete(room, relativePath);
    const current = getMountedFileEntry(room, relativePath)?.[1];
    if (current?.localDeleted === false) {
      if (current.dirty && room.crdtEnabled && isCrdtEligiblePath(relativePath)) {
        this.holdBlockedFileChange(relativePath, "modify");
        this.deps.onRetry?.();
      } else if (current.dirty) {
        await syncEngine.pushLocalChange(room, relativePath, deviceName);
      }
      return;
    }
    this.deps.onDeleted?.(relativePath);
  }

  private async pushPendingRename(oldRelativePath: string, relativePath: string): Promise<void> {
    const { room, syncEngine } = this.deps;
    if (isMountedPathBlocked(room, oldRelativePath) || isMountedPathBlocked(room, relativePath)) return;
    if (!await syncEngine.pushCaseRenameDelete(room, oldRelativePath, relativePath, this.deps.deviceName)) return;
    // Persist a pending create before awaiting the network so a reconnect can resume after deletion.
    room.files[relativePath] = { serverVersion: 0, serverSha256: null, localSha256: null, dirty: true };
    this.deps.onPersist();
    await syncEngine.pushLocalChange(room, relativePath, this.deps.deviceName);
  }

  private debounce(relativePath: string, run: () => void): void {
    const existingTimer = this.pendingTimers.get(portablePathKey(relativePath));
    if (existingTimer !== undefined) {
      this.cancel(existingTimer);
    }
    const timer = this.schedule(() => {
      this.pendingTimers.delete(portablePathKey(relativePath));
      if (this.disposed || !this.deps.isStillMounted()) {
        return;
      }
      run();
    }, this.deps.debounceMs);
    this.pendingTimers.set(portablePathKey(relativePath), timer);
  }

  /** Chains onto any push already in flight for this path, so overlapping pushes for the same
   *  path never race each other (see the class doc comment). */
  private enqueue(relativePath: string, push: () => Promise<void>): void {
    if (this.disposed || !this.deps.isStillMounted() || isMountedPathBlocked(this.deps.room, relativePath)) {
      return;
    }
    const key = portablePathKey(relativePath);
    const previous = this.pushChains.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => {
        if (this.disposed || !this.deps.isStillMounted() || isMountedPathBlocked(this.deps.room, relativePath) ||
          isRoomBlockedFileType(this.deps.room, relativePath) || this.deps.room.writePaths && !resolveCanPushLocalEdits(undefined, this.deps.room, relativePath)) {
          return;
        }
        return push();
      })
      .then(() => {
        const retry = this.retries.get(key);
        if (retry?.timer !== undefined) this.cancel(retry.timer);
        this.retries.delete(key);
        if (!this.disposed && this.deps.isStillMounted()) {
          this.deps.onPersist();
        }
      })
      .catch((error) => {
        if (this.disposed || !this.deps.isStillMounted()) {
          return;
        }
        if ((error as { code?: unknown } | null)?.code === "BLOCKED_FILE_TYPE") {
          // The relay saw a newer room policy. Hold this and subsequent writes until a room refresh
          // authoritatively permits them again, even if we missed the entire blocked interval.
          this.deps.room.blockExecutables = true;
          this.deps.onPersist();
        } else if (isTerminalSyncError(error)) {
          const entry = getMountedFileEntry(this.deps.room, relativePath);
          const state = entry?.[1];
          if (state) {
            // `syncError` is rendered in the rooms panel, so it is a display sink. `onError` below
            // still receives the raw error for logging and diagnostics.
            this.deps.room.files[entry[0]] = {
              ...state,
              syncError: userFacingError(error, "The file could not be synced.")
            };
          }
          this.deps.onPersist();
        }
        const again = mayPassSoon(error);
        const reported = again && this.retries.has(key);
        if (again) {
          this.retryLater(key);
        } else {
          const retry = this.retries.get(key);
          if (retry?.timer !== undefined) this.cancel(retry.timer);
          this.retries.delete(key);
        }
        if (!reported) this.deps.onError(relativePath, error);
      })
      .finally(() => {
        if (this.pushChains.get(key) === next) this.pushChains.delete(key);
      });
    this.pushChains.set(key, next);
  }
}
