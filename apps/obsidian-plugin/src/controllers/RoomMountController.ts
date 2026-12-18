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
  isMountedPathBlocked,
  isRoomBlockedFileType,
  updatePathCollisionKeys,
  localPortablePathError,
  canonicalPathForConflictCopy,
  isConflictCopyPath,
  resolveRoomMountPath,
  type VaultAdapter,
  VaultSyncEngine
} from "../syncClient.js";
import { listFiles } from "../vaultTraversal.js";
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

/** Owns local mount/unmount state, conflict discovery, and mount-time reconciliation. */
export class RoomMountController {
  private readonly invalidNamesNotified = new Set<string>();
  private readonly blockedFilesNotified = new Set<string>();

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
    const mountPath = this.roomMountPathFor(room);
    const state = (settings.mountedRooms[room.id] = settings.mountedRooms[room.id] ?? {
      roomId: room.id,
      serverId: server.id,
      mountPath,
      files: {}
    });
    state.mountPath = mountPath;
    state.serverId = server.id;
    state.unmounted = false;
    // Persist current write access before reconciling local files.
    const canPushLocalEdits = room.permissions.includes("sync:push");
    state.canPushLocalEdits = canPushLocalEdits;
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
    const files = await api.listFiles(room.id);
    await syncEngine.listLocalPathCollisions?.(state);
    const previousPaths = collisionRecoveryPaths(state);
    const previousCollisions = new Set(previousPaths.map(portablePathKey));
    updatePathCollisionKeys(state, files.files);
    await this.deps.handleCrdtRoomSnapshot?.(room.id, files.files, previousPaths);
    await syncEngine.reconcileLocalEdits(state);
    const knownRelativePaths = new Set(files.files.map((file) => portablePathKey(file.relativePath)));
    // Leave unsynced Markdown on disk for the next CRDT handshake, as the socket snapshot does.
    const pendingText = new Set(state.pendingCrdtTextPaths?.map(portablePathKey));
    const liveKeys = new Set(files.files.filter((file) => !file.deleted).map((file) => portablePathKey(file.relativePath)));
    for (const file of files.files) {
      if (file.deleted && liveKeys.has(portablePathKey(file.relativePath))) continue;
      const recovering = previousCollisions.has(portablePathKey(file.relativePath));
      if (isMountedPathBlocked(state, file.relativePath, recovering)) continue;
      if (isJournalPathProtected(state, file.relativePath)) continue;
      if (!recovering && pendingText.has(portablePathKey(file.relativePath))) continue;
      if (recovering) await syncEngine.preserveRecoveredLocalFile(state, file, server.deviceName);
      const tracked = getMountedFileEntry(state, file.relativePath)?.[1];
      if (file.deleted) {
        if (tracked) {
          await syncEngine.applyRemoteDelete(state, { relativePath: file.relativePath, version: file.version }, server.deviceName, recovering, recovering);
        }
        if (recovering) completePathRecovery(state, file.relativePath);
        continue;
      }
      if (!previousCollisions.has(portablePathKey(file.relativePath)) && tracked && !tracked.dirty && tracked.serverVersion === file.version) {
        rememberSyncedFileIdentity(tracked, file);
        continue;
      }
      const content = await api.readFile(room.id, file.relativePath);
      await syncEngine.applyRemoteChange(state, content, server.deviceName, recovering, recovering);
      if (recovering) completePathRecovery(state, file.relativePath);
    }

    await syncEngine.recoverAbsentSnapshotPaths?.(state, files.files, server.deviceName);

    // The server's listing only covers what's already been synced. On the room owner's own
    // device, mountPath is the real sourcePath folder, which typically already has real content
    // before the room ever existed - without this, that pre-existing content would just sit there
    // forever, since the local file watcher only reacts to *future* edits. Push anything under
    // mountPath the server has never heard of (skips anything it already knows about, including
    // tombstoned/deleted paths - those are intentional server-side deletions, not "missing" files).
    //
    // Never push existing local files into a read-only room.
    if (canPushLocalEdits) {
      const localPaths = await this.deps.vaultAdapter.list(mountPath);
      const configDir = this.deps.app.vault.configDir.replace(/\/+$/, "");
      const pushablePaths: string[] = [];
      for (const localPath of localPaths) {
        const relativePath = relativePathWithinMount(localPath, mountPath);
        if (relativePath === null || !isSyncableRelativePath(relativePath, configDir) || knownRelativePaths.has(portablePathKey(relativePath)) ||
          pendingText.has(portablePathKey(relativePath)) || isJournalPathProtected(state, relativePath) || isMountedPathBlocked(state, relativePath)) {
          continue;
        }
        if (isRoomBlockedFileType(state, relativePath)) {
          blockedFileTypeCount += 1;
          continue;
        }
        const error = localPortablePathError(relativePath);
        if (error) {
          const key = `${room.id}\0${relativePath}\0${error.message}`;
          if (!this.invalidNamesNotified.has(key)) {
            this.invalidNamesNotified.add(key);
            if (this.deps.onInvalidLocalPath) this.deps.onInvalidLocalPath(room.id, relativePath, error);
            else new Notice(`Vault Rooms: couldn't sync "${relativePath}" - ${error.message}`);
          }
          continue;
        }
        pushablePaths.push(relativePath);
      }
      for (const [index, relativePath] of pushablePaths.entries()) {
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

    this.deps.watchMountedRoom(room.id);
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
    if (roomState) {
      roomState.unmounted = true;
    }
    this.deps.stopWatchingRoom(roomId);
    this.deps.unsubscribeRoom(roomId);
    this.deps.unbindCrdtRoom(roomId);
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
    this.dropRoomTracking(roomId);
    await this.deps.saveSettings();
    this.deps.renderOpenRoomsViews();
    new Notice(`Forgot ${room?.name ?? "room"} on this device`);
  }

  dropRoomTracking(roomId: string): void {
    this.deps.stopWatchingRoom(roomId);
    this.deps.unsubscribeRoom(roomId);
    this.deps.unbindCrdtRoom(roomId);
    delete this.deps.settings.mountedRooms[roomId];
    delete this.deps.settings.roomMountPaths[roomId];
    void this.deps.disposeCrdtRoom?.(roomId);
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
    for (const file of mountedRoot ? listFiles(mountedRoot) : []) {
      const path = file.path;
      if (path !== prefix && !path.startsWith(`${prefix}/`)) {
        continue;
      }
      if (!isConflictCopyPath(path)) {
        continue;
      }
      const canonical = canonicalPathForConflictCopy(path);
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
    return resolveRoomMountPath({
      owner: isOwner,
      configuredOverride: this.deps.settings.roomMountPaths[room.id],
      mountRoot: this.deps.settings.mountRoot,
      mountName: room.mountName,
      sourcePath: room.sourcePath
    });
  }
}
