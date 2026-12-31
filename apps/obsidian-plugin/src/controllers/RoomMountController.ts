import { Notice } from "obsidian";
import { isCrdtEligiblePath, portablePathKey } from "@vault-rooms/protocol";
import type { RoomSummary } from "../apiClient.js";
import type { CrdtWsBridge } from "../crdtSession.js";
import { isSyncableRelativePath, relativePathWithinMount } from "../fileWatcher.js";
import {
  getMountedFileEntry,
  rememberSyncedFileIdentity,
  collisionRecoveryPaths,
  completePathRecovery,
  isJournalPathProtected,
  indexTrackingPaths,
  isMountedPathBlocked,
  mountedPath,
  isRoomBlockedFileType,
  shouldDeferPendingCrdtText,
  updatePathCollisionKeys,
  localPortablePathError,
  pullRemoteFile,
  originalOfConflictCopy,
  isConflictCopyPath,
  normalizeFolderPath,
  resolveCanPushLocalEdits,
  resolveRoomMountPath,
  type MountedRoomState,
  type VaultAdapter,
  VaultSyncEngine
} from "../syncClient.js";
import { listFiles } from "../vaultTraversal.js";
import { isTransportFailure } from "../errorMessages.js";
import { InvalidPinMaterialError, PinMismatchError } from "../pinnedTransport.js";
import { PANEL_COPY } from "../views/panelCopy.js";
import type { PluginContext } from "./PluginContext.js";

export type RoomMountControllerDeps = Pick<
  PluginContext,
  "app" | "settings" | "visibleRooms" | "apiFor" | "requireActiveServer" | "saveSettings" | "renderOpenRoomsViews"
> & {
  vaultAdapter: VaultAdapter;
  onInvalidLocalPath?(roomId: string, relativePath: string, error: Error): void;
  getSyncEngine(): VaultSyncEngine;
  /** Opens/seeds a pre-existing local Markdown note through the CRDT lane during initial mount. */
  ensureCrdtSession(roomId: string, relativePath: string, brandNewNote: boolean): Promise<void>;
  /** Keeps edits that were not shared as copies, when the user may only view the room, or the files in `isLost`, from now on. */
  keepUnsharedEdits?(roomId: string, state: MountedRoomState, options?: { isLost?: (relativePath: string) => boolean }): Promise<void>;
  flushOldMount?(state: MountedRoomState, room: RoomSummary): Promise<void>;
  handleCrdtRoomSnapshot?: CrdtWsBridge["handleRoomSnapshot"];
  stopWatchingRoom(roomId: string): void;
  watchMountedRoom(roomId: string): void;
  subscribeRoom(roomId: string): void;
  unsubscribeRoom(roomId: string): void;
  unbindCrdtRoom(roomId: string): void;
  /** Drops in-memory CRDT session state and deletes persisted CRDT documents for a room (contract
   *  1.12: cleanup on leaving/unmounting a room). Optional so tests that don't touch the CRDT lane
   *  don't need to stub it. */
  disposeCrdtRoom?(roomId: string): Promise<void>;
};

function someNames(paths: string[]): string {
  return paths.slice(0, 5).map((path) => `"${path}"`).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
}

/** `watched` is false when the room had no watcher at some point of this mount; a failure then unmounts the room. */
type MountAttempt = { watched: boolean };

/** Owns local mount/unmount state, conflict discovery, and mount-time reconciliation. */
export class RoomMountController {
  private readonly invalidNamesNotified = new Set<string>();
  private readonly blockedFilesNotified = new Set<string>();
  /** The latest unfinished mount per room. An older attempt, or one the user unmounted, is no longer in here. */
  private readonly mountAttempts = new Map<string, MountAttempt>();
  /** Where the rooms were that one rename in the vault has moved so far. Empty again once it is dealt with. */
  private readonly movedFrom = new Map<string, string>();

  constructor(private readonly deps: RoomMountControllerDeps) {}

  async mountFirstVisibleRoom(): Promise<void> {
    const rooms = this.deps.visibleRooms;
    const room = rooms[0];
    if (!room) {
      new Notice("No visible rooms to mount.");
      return;
    }
    await this.mountRoom(room);
  }

  /**
   * (Re)mounts a room locally. The relay server's file listing is always treated as the
   * authoritative source of truth (the owner/host is where files actually live) - this matters
   * most when a member is removed from a room and later re-added: any files that were deleted on
   * the server in the meantime carry a tombstone (`deleted: true`) in the listing and must be
   * removed locally rather than left behind as stale copies. Files whose server version already
   * matches what we last synced are left untouched so we don't clobber unpushed local edits;
   * everything else is routed through VaultSyncEngine so dirty local edits get a conflict copy
   * instead of being silently overwritten.
   */
  async mountRoom(room: RoomSummary): Promise<void> {
    // Single-file rooms are no longer supported (see CreateRoomModal.ts) - their sync prefix logic
    // never actually worked (mountPath was always treated as a directory), so mounting one would
    // silently sync nothing at all with no indication why. Rooms created before this change can
    // still exist server-side (the server keeps accepting the stored `type` for back-compat); flag
    // it clearly instead of proceeding into a no-op mount.
    if (room.type === "file") {
      new Notice(`"${room.name}" is a single-file room, which is no longer supported - recreate it as a folder room.`);
      return;
    }
    const server = this.deps.requireActiveServer();
    const settings = this.deps.settings;
    const configured = this.roomMountPathFor(room);
    const mounted = settings.mountedRooms[room.id];
    const previousFolder = !mounted && !settings.roomMountPaths[room.id] && room.ownerUserId !== server.userId
      ? settings.forgottenRoomFolders?.find((entry) => entry.roomId === room.id)?.mountPath
      : undefined;
    const requested = previousFolder ?? configured;
    if (!normalizeFolderPath(requested)) {
      new Notice("Vault Rooms: choose a folder inside the vault. The entire vault cannot be mounted as a room.");
      return;
    }
    const mountPath = await this.avoidFilesOfGoneRoom(room, requested);
    if (mountPath === undefined || !this.isActiveServer(server.id)) return;
    const staysInPlace = mounted && !mounted.unmounted && isSameFolder(mounted.mountPath, mountPath);
    const other = this.syncedRoomsAround(room.id, mountPath).find((candidate) => {
      if (this.isOwnFolderChoice(room, mountPath, candidate)) return false;
      return !staysInPlace || mounted.pausedForNestedMount || candidate.pausedForNestedMount;
    });
    if (other) {
      new Notice(`Vault Rooms: "${room.name}" was not mounted. Its folder "${mountPath}" and that of ${this.nameOf(other)} are inside one another, ` +
        "so files would be shared in both rooms. Choose another folder, or move this one in Obsidian.");
      return;
    }
    // A room the user lost access to while offline still counts as mounted. It would share this folder once access returns.
    for (const gone of Object.values(settings.mountedRooms)) {
      if (gone.roomId === room.id || gone.unmounted || !this.isGone(gone, room.id) || !areNested(mountPath, gone.mountPath)) continue;
      gone.unmounted = true;
      this.deps.stopWatchingRoom(gone.roomId);
      this.deps.unsubscribeRoom(gone.roomId);
      this.deps.unbindCrdtRoom(gone.roomId);
    }
    if (mountPath !== configured) settings.roomMountPaths[room.id] = mountPath || "/";
    if (mounted && !isSameFolder(mounted.mountPath, mountPath)) {
      try {
        await this.deps.flushOldMount?.(mounted, room);
      } catch (error) {
        console.warn(`Vault Rooms: could not share every pending edit in "${mounted.mountPath}".`, error);
        new Notice(`Vault Rooms: the room still uses "${mounted.mountPath}" so its unsynced work can be shared. Try mounting again when the relay is available.`, 15000);
        return;
      }
      if (!this.isActiveServer(server.id) || settings.mountedRooms[room.id] !== mounted) return;
      this.deps.stopWatchingRoom(room.id);
      this.deps.unsubscribeRoom(room.id);
      this.deps.unbindCrdtRoom(room.id);
      await this.deps.disposeCrdtRoom?.(room.id);
      if (!this.isActiveServer(server.id) || settings.mountedRooms[room.id] !== mounted) return;
      await this.reportFilesLeftBehind(room, mounted);
      if (!this.isActiveServer(server.id) || settings.mountedRooms[room.id] !== mounted) return;
      this.rememberFolder(mounted);
      delete settings.mountedRooms[room.id];
    }
    const state = (settings.mountedRooms[room.id] = settings.mountedRooms[room.id] ?? {
      roomId: room.id,
      serverId: server.id,
      mountPath,
      files: {},
      unmounted: true
    });
    if (!isSameFolder(mountPath, state.mountPath)) delete state.movedFromMountPath;
    state.mountPath = mountPath;
    state.serverId = server.id;
    delete state.pausedForNestedMount;
    // An unfinished attempt may already have marked the room mounted, but it stops here without a watcher.
    const attempt: MountAttempt = { watched: !state.unmounted && (this.mountAttempts.get(room.id)?.watched ?? true) };
    this.mountAttempts.set(room.id, attempt);
    try {
      await this.syncMountingRoom(room, server, state, attempt);
    } catch (error) {
      // Files edited from here on would go unnoticed, so the room waits for another mount.
      if ((!attempt.watched || !this.isActiveServer(server.id)) && this.mountAttempts.get(room.id) === attempt) {
        await this.returnToUnmounted(state);
      }
      throw error;
    } finally {
      if (this.mountAttempts.get(room.id) === attempt) this.mountAttempts.delete(room.id);
    }
  }

  private async syncMountingRoom(
    room: RoomSummary,
    server: ReturnType<RoomMountControllerDeps["requireActiveServer"]>,
    state: MountedRoomState,
    attempt: MountAttempt
  ): Promise<void> {
    // Persist current write access before reconciling local files.
    const canPushLocalEdits = resolveCanPushLocalEdits(room, state);
    if (!canPushLocalEdits && state.canPushLocalEdits) {
      // Edits from before the room became read-only are found and kept while it still counts as writable.
      await this.deps.getSyncEngine().reconcileLocalEdits(state);
      await this.deps.keepUnsharedEdits?.(room.id, state);
    }
    const losesPaths = canPushLocalEdits && state.canPushLocalEdits && JSON.stringify(state.writePaths) !== JSON.stringify(room.writePaths);
    if (losesPaths) await this.deps.getSyncEngine().reconcileLocalEdits(state);
    state.canPushLocalEdits = canPushLocalEdits;
    state.writePaths = room.writePaths;
    if (losesPaths) await this.deps.keepUnsharedEdits?.(room.id, state, { isLost: (path) => !resolveCanPushLocalEdits(room, state, path) });
    state.crdtEnabled = room.crdtEnabled;
    state.blockExecutables = Boolean(room.blockExecutables);
    if (room.blockedFileExtensions) state.blockedFileExtensions = room.blockedFileExtensions;

    // Capture the engine once for this whole mount, so a mid-mount server switch cannot route the
    // remainder of the operation through the newly-active server's engine.
    const syncEngine = this.deps.getSyncEngine();
    let failedInitialFileCount = 0;
    let blockedFileTypeCount = 0;
    // The watcher (which normally marks an edited file dirty - see pushCoordinator.ts) is off
    // while a room is unmounted, so an edit made during that window would otherwise be invisible
    // here: the listing loop below only compares against the server's version and would skip a
    // file whose server version hasn't changed, silently downloading over the local edit. Re-hash
    // every already-tracked file first so such edits are treated as dirty-equivalent and get a
    // conflict copy instead of being clobbered.
    const api = this.deps.apiFor(server);
    // Raw support is only trusted together with the list that announced it, so read the generation first.
    const generation = api.rawBinary?.capability.generation() ?? 0;
    const files = await api.listFiles(room.id);
    if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
    if (Object.keys(state.files).length === 0 &&
        this.deps.settings.forgottenRoomFolders?.some((entry) => entry.roomId === room.id && isSameFolder(entry.mountPath, state.mountPath))) {
      const left = await syncEngine.rememberDeletedLeftovers?.(state, files.files) ?? [];
      if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
      if (left.length > 0) {
        new Notice(`Vault Rooms: ${someNames(left)} stayed on this computer only, because "${room.name}" deleted ${left.length > 1 ? "these files" : "this file"} meanwhile. Edit a file to share it again, or delete it.`, 15000);
      }
    }
    await syncEngine.adoptNewDocuments?.(state, files.files);
    await syncEngine.listLocalPathCollisions?.(state);
    const previousPaths = collisionRecoveryPaths(state);
    const previousCollisions = new Set(previousPaths.map(portablePathKey));
    updatePathCollisionKeys(state, files.files);
    await this.deps.handleCrdtRoomSnapshot?.(room.id, files.files, previousPaths);
    const localTrackingChanged = await syncEngine.reconcileLocalEdits(state);
    if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
    if (localTrackingChanged && state.pendingCrdtTextPaths?.length) {
      await this.deps.saveSettings();
      if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
    }
    if (state.unmounted) {
      // Only now may live changes and snapshots write here: earlier, an edit made while the room was
      // unmounted still looked like a synced file. Whatever the socket skipped until this point comes back
      // with the snapshot that answers a fresh subscription below.
      this.deps.unsubscribeRoom(room.id);
      state.unmounted = false;
      // Also when it was mounted at the start and lost its watcher since, for example with its access.
      attempt.watched = false;
    }
    const knownRelativePaths = new Set(files.files.filter((file) => !file.deleted).map((file) => portablePathKey(file.relativePath)));
    // Leave unsynced Markdown on disk for the next CRDT handshake, as the socket snapshot does.
    const pendingText = new Set(state.pendingCrdtTextPaths?.map(portablePathKey));
    const liveKeys = new Set(files.files.filter((file) => !file.deleted).map((file) => portablePathKey(file.relativePath)));
    for (const file of files.files) {
      if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
      let requesting = false;
      try {
        if (file.deleted && liveKeys.has(portablePathKey(file.relativePath))) continue;
        const recovering = previousCollisions.has(portablePathKey(file.relativePath));
        if (isMountedPathBlocked(state, file.relativePath, recovering)) continue;
        if (isJournalPathProtected(state, file.relativePath)) continue;
        if (!recovering) await syncEngine.queueSavedDocument?.(state, file);
        if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
        if (!recovering && shouldDeferPendingCrdtText(state, file)) continue;
        if (recovering) await syncEngine.preserveRecoveredLocalFile(state, file, server.deviceName);
        const tracked = getMountedFileEntry(state, file.relativePath)?.[1];
        if (file.deleted) {
          if (tracked) {
            const { relativePath, version, deletedSha256 } = file;
            await syncEngine.applyRemoteDelete(state, { relativePath, version, ...(deletedSha256 && { deletedSha256 }) }, server.deviceName, recovering, recovering);
          }
          if (recovering) completePathRecovery(state, file.relativePath);
          continue;
        }
        // Its folder can have been deleted while the room was not mounted.
        const isMissing = tracked !== undefined && !tracked.localDeleted && !tracked.renamedToRelativePath &&
          !await this.deps.vaultAdapter.exists(mountedPath(state, getMountedFileEntry(state, file.relativePath)![0]));
        if (!previousCollisions.has(portablePathKey(file.relativePath)) && !pendingText.has(portablePathKey(file.relativePath)) &&
            tracked && !tracked.dirty && !isMissing && tracked.serverVersion === file.version) {
          rememberSyncedFileIdentity(tracked, file);
          continue;
        }
        requesting = true;
        const content = await pullRemoteFile(api, state, file, generation);
        requesting = false;
        if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
        // Disk, tracking and any recovery pause stay as they are; the room snapshot tries this file again.
        if (content === "retry_later") continue;
        if (content === "check_failed") {
          failedInitialFileCount += 1;
          console.warn(`Vault Rooms: "${file.relativePath}" was not downloaded while mounting ${room.name}; it will be tried again.`);
          continue;
        }
        await syncEngine.applyRemoteChange(state, content, server.deviceName, recovering || isMissing || pendingText.has(portablePathKey(file.relativePath)), recovering);
        if (recovering) completePathRecovery(state, file.relativePath);
      } catch (error) {
        if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
        if (requesting && stopsMount(error, server)) throw error;
        // The relay answers the same way for a missing file and a missing room; only the latter fails here.
        if (requesting && (error as { code?: unknown } | null)?.code === "NOT_FOUND") await api.listFiles(room.id);
        // This file alone failed. Its tracking still says what was last synced, so the room snapshot tries it again.
        failedInitialFileCount += 1;
        console.error(`Vault Rooms: failed to sync "${file.relativePath}" while mounting ${room.name}`, error);
      }
    }

    if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
    await syncEngine.recoverAbsentSnapshotPaths?.(state, files.files, server.deviceName);

    // The server's listing only covers what's already been synced. On the room owner's own
    // device, mountPath is the real sourcePath folder, which typically already has real content
    // before the room ever existed - without this, that pre-existing content would just sit there
    // forever, since the local file watcher only reacts to *future* edits. Push anything under
    // mountPath with no live entry. A new file can reuse a tombstoned name.
    //
    // Never push existing local files into a read-only room.
    if (canPushLocalEdits) {
      // A file whose delete could not be applied yet, because another program holds it, is not a new one.
      for (const { relativePath } of files.files) {
        if (getMountedFileEntry(state, relativePath)?.[1].serverSha256) knownRelativePaths.add(portablePathKey(relativePath));
      }
      const { paths: pushablePaths, blocked } = await this.findUnsharedFiles(state, knownRelativePaths);
      blockedFileTypeCount = blocked;
      for (const [index, relativePath] of pushablePaths.entries()) {
        if (!this.canContinueMount(room.id, server.id, attempt)) break;
        try {
          if (room.crdtEnabled && isCrdtEligiblePath(relativePath)) {
            await this.deps.ensureCrdtSession(room.id, relativePath, true);
          } else {
            await syncEngine.pushLocalChange(state, relativePath, server.deviceName);
          }
        } catch (error) {
          failedInitialFileCount += 1;
          console.error(`Vault Rooms: failed to push existing file "${relativePath}" to room ${room.name}`, error);
          // Once the connection itself is unusable - an unverifiable server identity or a revoked
          // credential - every remaining file fails the same way, one console error (and, before
          // this, one pin-mismatch prompt) per file. That storm is what a real pinned-TLS identity
          // change looked like; stop and report the whole remainder instead.
          if (server.securityState === "pin_mismatch" || server.status === "revoked") {
            failedInitialFileCount += pushablePaths.length - index - 1;
            break;
          }
        }
      }
    }

    if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
    this.deps.watchMountedRoom(room.id);
    // A file downloaded early can be edited while the rest of the room is still mounting.
    await syncEngine.reconcileLocalEdits(state);
    if (!this.canContinueMount(room.id, server.id, attempt)) return this.abandonMount(room, state, attempt);
    this.mountAttempts.delete(room.id);
    this.deps.subscribeRoom(room.id);
    await this.deps.saveSettings();
    this.deps.renderOpenRoomsViews();
    new Notice(
      failedInitialFileCount === 0
        ? `Mounted ${room.name}`
        : `Mounted ${room.name}, but ${failedInitialFileCount} file${failedInitialFileCount === 1 ? "" : "s"} couldn't sync. Check the console for details.`
    );
    if (blockedFileTypeCount > 0 && !this.blockedFilesNotified.has(room.id)) {
      this.blockedFilesNotified.add(room.id);
      new Notice(
        `${room.name}: ${blockedFileTypeCount} file${blockedFileTypeCount === 1 ? "" : "s"} stay${blockedFileTypeCount === 1 ? "s" : ""} on this computer only - this room doesn't share ${blockedFileTypeCount === 1 ? "its file type" : "their file types"}.`,
        10000
      );
    }
  }

  /** The room moves to another folder, and its old one can hold files that never reached the relay: they were added while
   *  the room was removed, or the relay refuses them. */
  private async reportFilesLeftBehind(room: RoomSummary, old: MountedRoomState): Promise<void> {
    const refused = Object.entries(old.files).filter(([, file]) => file.dirty && file.syncError && !file.localDeleted).map(([path]) => path);
    const { paths } = await this.findUnsharedFiles(old, new Set(Object.keys({ ...old.files, ...old.releasedCrdtFiles }).map(portablePathKey)));
    const left = [...refused, ...paths];
    if (left.length === 0) return;
    new Notice(`Vault Rooms: ${someNames(left)} ${left.length > 1 ? "were" : "was"} not shared and stayed in "${old.mountPath}". ` +
      `Move ${left.length > 1 ? "these files" : "this file"} to the new folder of "${room.name}" to share ${left.length > 1 ? "them" : "it"}.`, 15000);
  }

  /** Files in the room's folder that the relay has never had. `known`: portable keys of the files it has or had. */
  async findUnsharedFiles(state: MountedRoomState, known: ReadonlySet<string>, onReadError?: (path: string, error: unknown) => void): Promise<{ paths: string[]; blocked: number }> {
    // Every file is looked up in the tracking, which takes far too long in a large room without this.
    const releaseIndex = indexTrackingPaths(state);
    try {
      return await this.searchUnsharedFiles(state, known, onReadError);
    } finally {
      releaseIndex();
    }
  }

  private async searchUnsharedFiles(state: MountedRoomState, known: ReadonlySet<string>, onReadError?: (path: string, error: unknown) => void): Promise<{ paths: string[]; blocked: number }> {
    const localPaths = await this.deps.vaultAdapter.list(state.mountPath);
    const configDir = this.deps.app.vault.configDir.replace(/\/+$/, "");
    const pendingText = new Set(state.pendingCrdtTextPaths?.map(portablePathKey));
    const paths: string[] = [];
    let blocked = 0;
    for (const localPath of localPaths) {
      const relativePath = relativePathWithinMount(localPath, state.mountPath);
      if (relativePath === null || !resolveCanPushLocalEdits(undefined, state, relativePath) || !isSyncableRelativePath(relativePath, configDir) || known.has(portablePathKey(relativePath)) ||
        pendingText.has(portablePathKey(relativePath)) || isJournalPathProtected(state, relativePath) || isMountedPathBlocked(state, relativePath)) {
        continue;
      }
      if (isRoomBlockedFileType(state, relativePath)) {
        blocked += 1;
        continue;
      }
      const error = localPortablePathError(relativePath);
      if (error) {
        const key = `${state.roomId}\0${relativePath}\0${error.message}`;
        if (!this.invalidNamesNotified.has(key)) {
          this.invalidNamesNotified.add(key);
          if (this.deps.onInvalidLocalPath) this.deps.onInvalidLocalPath(state.roomId, relativePath, error);
          else new Notice(`Vault Rooms: couldn't sync "${relativePath}" - ${error.message}`);
        }
        continue;
      }
      try {
        if (await this.deps.getSyncEngine().isUnwatchedReplacement?.(state, relativePath) === false) continue;
      } catch (error) {
        if (!onReadError) throw error;
        onReadError(relativePath, error);
        continue;
      }
      paths.push(relativePath);
    }
    return { paths, blocked };
  }

  private isActiveServer(serverId: string): boolean {
    try {
      return this.deps.requireActiveServer().id === serverId;
    } catch {
      return false;
    }
  }

  private canContinueMount(roomId: string, serverId: string, attempt: MountAttempt): boolean {
    return this.isActiveServer(serverId) && this.mountAttempts.get(roomId) === attempt;
  }

  /**
   * Ends a mount that may not go on. Without a watcher or subscription, later edits would go unnoticed and
   * the next snapshot would overwrite them, so the room goes back to unmounted: mounting it again looks for
   * local edits first. A room that was unmounted, forgotten or mounted again meanwhile is left as that made it.
   */
  private async abandonMount(room: RoomSummary, state: MountedRoomState, attempt: MountAttempt): Promise<void> {
    if (this.mountAttempts.get(room.id) !== attempt) return;
    await this.returnToUnmounted(state);
    new Notice(`Stopped mounting ${room.name} because the active server changed. Switch back and choose "${PANEL_COPY.room.add}" to finish.`);
  }

  /** Also stops a watcher that a reconnect may have started since the mount marked the room mounted. */
  private async returnToUnmounted(state: MountedRoomState): Promise<void> {
    state.unmounted = true;
    this.deps.stopWatchingRoom(state.roomId);
    await this.deps.saveSettings();
    this.deps.renderOpenRoomsViews();
  }

  /**
   * Non-destructively unmounts a room: stops the local watcher and live-sync subscription for it,
   * but leaves local files and tracking (settings.mountedRooms[roomId]) in place - see
   * MountedRoomState.unmounted. This matters most for re-mounting later: without kept tracking,
   * mountRoom() would see no tracked state for any file and download the server's copy over
   * whatever is on disk, with no conflict copy, silently discarding any local edits made in the
   * meantime. Use forgetRoom() for the old fully-destructive "drop everything" behavior.
   */
  async unmountRoom(roomId: string): Promise<void> {
    const room = this.deps.visibleRooms.find((candidate) => candidate.id === roomId);
    const roomState = this.deps.settings.mountedRooms[roomId];
    this.mountAttempts.delete(roomId);
    if (roomState) {
      roomState.unmounted = true;
    }
    this.deps.stopWatchingRoom(roomId);
    this.deps.unsubscribeRoom(roomId);
    this.deps.unbindCrdtRoom(roomId);
    if (roomState?.crdtEnabled && roomState.canPushLocalEdits) {
      // Record the last verified disk hash while the CRDT cache can still identify its text.
      const changed = await this.deps.getSyncEngine().reconcileLocalEdits(roomState).catch(error => {
        console.error(`Vault Rooms: could not record the pre-unmount baseline for "${roomState.mountPath}"`, error);
        return false;
      });
      // Text typed without a connection exists only in the note's document, which is kept for the next mount.
      const copied: string[] = [];
      const queued = await this.deps.getSyncEngine().queueUnsentText(roomState, (path) => copied.push(path));
      if (copied.length > 0) {
        new Notice(`Vault Rooms: another program is using ${copied.map((path) => `"${path}"`).join(", ")}. Your changes that were not shared yet were kept as conflict copies.`, 15000);
      }
      if (changed || queued) await this.deps.saveSettings();
    }
    // Contract 1.12: leaving/unmounting a room deletes its persisted CRDT documents - a later
    // remount starts CRDT state fresh via crdt_create/the handshake rather than risk reloading a
    // persisted doc that's gone stale relative to whatever happened on the server in the meantime.
    await this.deps.disposeCrdtRoom?.(roomId);
    await this.deps.saveSettings();
    this.deps.renderOpenRoomsViews();
    new Notice(`Unmounted ${room?.name ?? "room"}`);
  }

  /** Destructively forgets a room's local tracking (the old unmountRoom() behavior) - local files
   *  on disk are left alone (same as unmountRoom), but this device's sync tracking for the room is
   *  dropped entirely, so a later mount starts over as if the room were never mounted here. */
  async forgetRoom(roomId: string): Promise<void> {
    const room = this.deps.visibleRooms.find((candidate) => candidate.id === roomId);
    this.deps.stopWatchingRoom(roomId);
    this.deps.unsubscribeRoom(roomId);
    this.deps.unbindCrdtRoom(roomId);
    this.dropRoomTracking(roomId);
    void this.deps.disposeCrdtRoom?.(roomId);
    await this.deps.saveSettings();
    this.deps.renderOpenRoomsViews();
    new Notice(`Forgot ${room?.name ?? "room"} on this device`);
  }

  /** Keep the folder association when dropping local sync tracking. */
  dropRoomTracking(roomId: string): void {
    this.mountAttempts.delete(roomId);
    // A transfer still in flight holds this object and checks the flag before it writes.
    const settings = this.deps.settings;
    const state = settings.mountedRooms[roomId];
    if (state) {
      state.unmounted = true;
      this.rememberFolder(state);
    }
    delete settings.mountedRooms[roomId];
    delete settings.roomMountPaths[roomId];
  }

  /** The files stay in the folder that the room leaves. Another room that is mounted there must not share them. */
  private rememberFolder({ roomId, mountPath: path }: MountedRoomState): void {
    const { settings } = this.deps;
    const mountPath = normalizeFolderPath(path);
    settings.forgottenRoomFolders = [
      { roomId, mountPath },
      ...(settings.forgottenRoomFolders ?? []).filter((entry) => entry.roomId !== roomId || !isSameFolder(entry.mountPath, mountPath))
    ];
  }

  isRoomMounted(roomId: string): boolean {
    const state = this.deps.settings.mountedRooms[roomId];
    return Boolean(state) && !state?.unmounted;
  }

  mountedPathFor(roomId: string): string | undefined {
    return this.deps.settings.mountedRooms[roomId]?.mountPath;
  }

  /** Which server (settings.servers[].id) a mounted room belongs to - see the serverId note on
   *  MountedRoomState. Used by the panel to tell whether a mounted room is under the currently
   *  active server (syncing) or a different, currently-inactive one (paused). */
  mountedRoomServerId(roomId: string): string | undefined {
    return this.deps.settings.mountedRooms[roomId]?.serverId;
  }

  /**
   * Conflict copies are local-only files (see isConflictCopyPath - they're never pushed or
   * synced), so finding them is a plain local file-listing scan, not a server call. Used to
   * render a "Resolve" list per mounted room instead of leaving people to sort them out by hand
   * in the file explorer.
   */
  listRoomConflicts(roomId: string): Array<{ relativePath: string; conflictRelativePath: string }> {
    const mountPath = this.mountedPathFor(roomId);
    if (!mountPath) {
      return [];
    }
    const prefix = mountPath.replace(/\/+$/, "");
    const conflicts: Array<{ relativePath: string; conflictRelativePath: string }> = [];
    const mountedRoot = this.deps.app.vault.getAbstractFileByPath(prefix);
    const paths = mountedRoot ? listFiles(mountedRoot).map((file) => file.path) : [];
    for (const path of paths) {
      if (path !== prefix && !path.startsWith(`${prefix}/`)) {
        continue;
      }
      if (!isConflictCopyPath(path)) {
        continue;
      }
      const canonical = originalOfConflictCopy(path, paths);
      if (!canonical) {
        continue;
      }
      conflicts.push({
        relativePath: canonical.slice(prefix.length + 1),
        conflictRelativePath: path.slice(prefix.length + 1)
      });
    }
    return conflicts;
  }

  async resolveRoomConflict(roomId: string, relativePath: string, conflictRelativePath: string, keep: "mine" | "theirs"): Promise<void> {
    const server = this.deps.requireActiveServer();
    const roomState = this.deps.settings.mountedRooms[roomId];
    if (!roomState) {
      throw new Error("Room is not mounted.");
    }
    await this.deps.getSyncEngine().resolveConflict(roomState, relativePath, conflictRelativePath, keep, server.deviceName);
    await this.deps.saveSettings();
    this.deps.renderOpenRoomsViews();
    new Notice(keep === "mine" ? "Kept your version and re-synced it." : "Kept the synced version and removed your local copy.");
  }

  /**
   * The room owner's device mounts in place at the room's real `sourcePath` (their existing vault
   * folder) - there's nothing to "download," their files already live there, so a separate copy
   * would just be an empty shadow folder that never gets used. Everyone else mounts into a fresh
   * folder under the configured mount root, since they have no pre-existing copy of the room.
   */
  roomMountPathFor(room: RoomSummary): string {
    const server = this.deps.requireActiveServer();
    const isOwner = room.ownerUserId === server.userId;
    const configured = resolveRoomMountPath({
      owner: isOwner,
      configuredOverride: this.deps.settings.roomMountPaths[room.id],
      mountRoot: this.deps.settings.mountRoot,
      mountName: room.mountName,
      sourcePath: room.sourcePath
    });
    const state = this.deps.settings.mountedRooms[room.id];
    // Mounted where the folder was, the room would be downloaded again next to the one the user has moved.
    return state?.movedFromMountPath !== undefined && normalizeFolderPath(state.movedFromMountPath) === normalizeFolderPath(configured)
      ? state.mountPath : configured;
  }

  /** The user has moved the room's folder, with its files, inside the vault. */
  followMovedFolder(roomId: string, mountPath: string): void {
    const { mountedRooms } = this.deps.settings;
    const state = mountedRooms[roomId];
    if (!state) return;
    const configured = state.movedFromMountPath ?? state.mountPath;
    const oldPath = state.mountPath;
    // A folder that holds several rooms moves them one after the other, all before this is cleared.
    if (this.movedFrom.size === 0) void Promise.resolve().then(() => this.movedFrom.clear());
    this.movedFrom.set(roomId, oldPath);
    state.mountPath = mountPath;
    if (configured === mountPath) delete state.movedFromMountPath;
    else state.movedFromMountPath = configured;
    const name = this.nameOf(state);
    const overlaps = this.syncedRoomsAround(roomId, mountPath).filter((candidate) =>
      !areNested(oldPath, this.movedFrom.get(candidate.roomId) ?? candidate.mountPath));
    if (overlaps.length > 0 && (!state.unmounted || overlaps.some((candidate) => !candidate.unmounted))) {
      const affected = [state, ...overlaps];
      for (const candidate of affected) candidate.pausedForNestedMount = true;
      new Notice(`Vault Rooms: ${name} and ${overlaps.map((candidate) => this.nameOf(candidate)).join(", ")} are paused because their folders overlap. ` +
        "Move the folders apart in Obsidian, then mount the rooms again.", 0);
      for (const candidate of affected) {
        if (candidate.unmounted && !this.mountAttempts.has(candidate.roomId)) continue;
        void this.unmountRoom(candidate.roomId).catch((error) => console.error(`Vault Rooms: could not unmount "${candidate.mountPath}"`, error));
      }
      void this.deps.saveSettings();
      return;
    }
    new Notice(`Vault Rooms: ${name} now uses "${mountPath}". Nothing changed for the other members.`);
    void this.deps.saveSettings();
    this.deps.renderOpenRoomsViews();
  }

  /** Files are gone that were deleted while the plugin did not run. */
  notifyDeletedUnwatched(state: MountedRoomState, paths: string[]): void {
    const names = paths.slice(0, 3).map((path) => `"${path}"`).join(", ") + (paths.length > 3 ? ` and ${paths.length - 3} more` : "");
    new Notice(`Vault Rooms: ${names} in ${this.nameOf(state)} ${paths.length === 1 ? "was" : "were"} deleted while Obsidian was closed and will be downloaded again. ` +
      "To delete a file for everyone, delete it in Obsidian.", 15000);
  }

  private nameOf({ roomId, mountPath }: MountedRoomState): string {
    const name = this.deps.visibleRooms.find((room) => room.id === roomId)?.name;
    return name ? `room "${name}"` : `the room in "${mountPath}"`;
  }

  /** The other rooms that sync here with a folder that is inside this one, or that has this one in it. */
  private syncedRoomsAround(roomId: string, mountPath: string): MountedRoomState[] {
    return Object.values(this.deps.settings.mountedRooms).filter((other) =>
      other.roomId !== roomId && areNested(mountPath, other.mountPath) && !this.isGone(other, roomId) &&
      (!other.unmounted || other.pausedForNestedMount || this.mountAttempts.has(other.roomId) ||
        relativePathWithinMount(other.mountPath, mountPath) !== null));
  }

  /** Mounting shares what is in the folder. Files left by a room that is gone or forgotten were meant for its members,
   *  so this one gets a folder of its own next to them. The owner has picked the folder to share, with what is in it. */
  private async avoidFilesOfGoneRoom(room: RoomSummary, mountPath: string): Promise<string | undefined> {
    const { mountedRooms, forgottenRoomFolders } = this.deps.settings;
    if (room.ownerUserId === this.deps.requireActiveServer().userId) return mountPath;
    const mounted = mountedRooms[room.id];
    if (mounted && isSameFolder(mounted.mountPath, mountPath)) return mountPath;
    const previousFolders = [
      ...(forgottenRoomFolders ?? []),
      ...Object.values(mountedRooms).filter((other) => this.isGone(other, room.id))
    ].filter((other) => other.roomId !== room.id && areNested(mountPath, other.mountPath));
    if (previousFolders.length === 0 || (await this.deps.vaultAdapter.list(mountPath)).length === 0) return mountPath;
    // If the requested folder is inside a previous room, move outside that entire room.
    let base = mountPath;
    for (const previous of previousFolders) {
      const path = normalizeFolderPath(previous.mountPath);
      if (relativePathWithinMount(base, path) !== null) base = path;
    }
    if (!base || this.syncedRoomsAround(room.id, base).some((other) =>
      !isSameFolder(base, other.mountPath) && relativePathWithinMount(base, normalizeFolderPath(other.mountPath)) !== null)) {
      new Notice(`Vault Rooms: "${room.name}" was not mounted. Choose a folder outside the previous room's files and other shared folders.`, 15000);
      return;
    }
    let number = 2;
    while (await this.deps.vaultAdapter.exists(`${base} ${number}`) ||
      this.syncedRoomsAround(room.id, `${base} ${number}`).length > 0) number += 1;
    new Notice(`Vault Rooms: "${room.name}" uses the folder "${base} ${number}", because "${mountPath || "/"}" still has files from a previous room. Those files are not shared.`, 15000);
    return `${base} ${number}`;
  }

  /** True for a room of this server that was deleted or that the user lost access to. It cannot sync here any more.
   *  Known only while the list of rooms is loaded, so while it has the room in question. */
  private isGone(state: MountedRoomState, roomId: string): boolean {
    const isVisible = (id: string) => this.deps.visibleRooms.some((room) => room.id === id);
    return !this.mountAttempts.has(state.roomId) && state.serverId !== undefined &&
      this.isActiveServer(state.serverId) && isVisible(roomId) && !isVisible(state.roomId);
  }

  /** True when the user shares both folders themselves, from where they are, such as a folder and one part of it. */
  private isOwnFolderChoice(room: RoomSummary, mountPath: string, state: MountedRoomState): boolean {
    const { userId } = this.deps.requireActiveServer();
    const other = this.deps.visibleRooms.find((candidate) => candidate.id === state.roomId);
    return room.ownerUserId === userId && other?.ownerUserId === userId &&
      room.sourcePath === this.chosenPath(room.id, mountPath) && other.sourcePath === this.chosenPath(state.roomId, state.mountPath) &&
      !state.pausedForNestedMount;
  }

  /** The folder that the room was given, before Obsidian moved it to `mountPath`. */
  private chosenPath(roomId: string, mountPath: string): string {
    const state = this.deps.settings.mountedRooms[roomId];
    return state?.mountPath === mountPath ? state.movedFromMountPath ?? mountPath : mountPath;
  }
}

function isSameFolder(one: string, other: string): boolean {
  return portablePathKey(normalizeFolderPath(one)) === portablePathKey(normalizeFolderPath(other));
}

function areNested(one: string, other: string): boolean {
  const [a, b] = [normalizeFolderPath(one), normalizeFolderPath(other)];
  return relativePathWithinMount(a, b) !== null || relativePathWithinMount(b, a) !== null;
}

/** Node's TLS codes, such as `CERT_SIGNATURE_FAILURE` for a changed server key. isTransportFailure knows the self-signed ones. */
const TLS_FAILURE_CODE = /^(CERT_|UNABLE_TO_|ERR_TLS_|ERR_SSL_)/;

/** True when a failed download means that every other one would fail too: connection, server identity or access. */
function stopsMount(error: unknown, server: ReturnType<RoomMountControllerDeps["requireActiveServer"]>): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    server.securityState === "pin_mismatch" || server.status === "revoked" ||
    error instanceof PinMismatchError || error instanceof InvalidPinMaterialError ||
    code === "UNAUTHORIZED" || code === "PERMISSION_DENIED" || code === "TLS_REQUIRED" ||
    (typeof code === "string" && TLS_FAILURE_CODE.test(code)) || isTransportFailure(error)
  );
}
