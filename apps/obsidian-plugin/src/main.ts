import { createHash } from "node:crypto";
import { MarkdownView, Notice, Plugin, type Editor, type ObsidianProtocolData, type TFile } from "obsidian";
import type { EditorView } from "@codemirror/view";
import { EXECUTABLE_FILE_EXTENSIONS, isCrdtEligiblePath, portablePathKey, type RoomFileListEntry } from "@vault-rooms/protocol";
import {
  RelayApiClient,
  type AclRuleSummary,
  type CreateRoomInput,
  type FriendSummary,
  type InviteLinkResponse,
  type RoomSummary,
  type PathCollisionGroup,
  type RenameRoomFileInput,
  type RenameRoomFileResponse,
  type TeamDirectoryEntry,
  type TeamMemberSummary,
  type TeamSummary
} from "./apiClient.js";
import { CrdtEditorController } from "./crdtEditorBinding.js";
import { retryWhileHeld } from "./dataAdapterFileReplace.js";
import { CrdtDocStore } from "./crdtDocStore.js";
import { CrdtSessionManager } from "./crdtSession.js";
import { CrdtOperationJournal, JournalDeleteHeldError } from "./crdtOperationJournal.js";
import { isTransportFailure, userFacingError } from "./errorMessages.js";
import { isCrdtManagedLocalChange, movedMountPath, registerMountedRoomWatcher, relativePathWithinMount } from "./fileWatcher.js";
import { confirmModal } from "./modals/ConfirmModal.js";
import { persistSettingsWithDeviceTokens, restoreDeviceTokens, secretStoreFrom } from "./deviceTokenStorage.js";
import { moveRoomsToRecoveredOwner, ownerRecoveryOperations } from "./ownerRecovery.js";
import {
  DEFAULT_SETTINGS,
  isOwnEmbeddedServerConnection,
  migrateVaultRoomsSettings,
  type PersistedVaultRoomsSettings,
  type ServerConnection,
  type VaultRoomsSettings
} from "./settings.js";
import type { EmbeddedServerStatus } from "./serverManager.js";
import { VaultRoomsSettingTab } from "./VaultRoomsSettingTab.js";
import { CreateRoomModal } from "./modals/CreateRoomModal.js";
import { CreateInviteModal } from "./modals/CreateInviteModal.js";
import { GuidedOnboardingModal } from "./modals/GuidedOnboardingModal.js";
import { InviteMemberModal } from "./modals/InviteMemberModal.js";
import { JoinTeamModal } from "./modals/JoinTeamModal.js";
import { RoomSettingsModal } from "./modals/RoomSettingsModal.js";
import { SetupTeamModal } from "./modals/SetupTeamModal.js";
import { canBeRestoredNote, collisionRecoveryPaths, documentFollowsFile, getMountedFileEntry, isJournalPathProtected, isMountedPathBlocked, isNewLocalNote, isNoteFileAway, isRoomBlockedFileType, isRoomListedFileType, localPortablePathError, isConflictCopyPath, markDocumentSaved, markTextShared, markTyped, moveNoteTracking, mountedPath, resolveCanPushLocalEdits, resolveRoomCrdtEnabled, sameFileIdentity, sharedNoteIdentity, trackNoteInFile, VaultSyncEngine, type MountedRoomState, type PendingCrdtOperation, type RelayDeleteSupport } from "./syncClient.js";
import { RoomPushCoordinator } from "./pushCoordinator.js";
import { pausedPathModel, type PausedPathGroup } from "./views/pausedPathModel.js";
import { RoomSyncSocket, type SyncConnectionState } from "./syncWsClient.js";
import { ObsidianVaultAdapter } from "./vaultAdapter.js";
import { VAULT_ROOMS_VIEW_TYPE, VaultRoomsView } from "./views/VaultRoomsView.js";
import { withInstalledCapabilities } from "./pluginCapabilities.js";
import { inviteAcceptanceNotice, inviteJoinNotice } from "./inviteNotices.js";
import type { LanShareReachability } from "./lanShareReachability.js";
import type { PluginContext } from "./controllers/PluginContext.js";
import { ServerConnectionManager, type ServerActionOptions } from "./controllers/ServerConnectionManager.js";
import { RoomMountController, type RoomMountControllerDeps } from "./controllers/RoomMountController.js";
import { classifyLanAddress, type LanAddressVerdict } from "./lanAddress.js";
import {
  assertPinMaterial,
  InvalidPinMaterialError,
  type PinnedInviteInfo,
  type PinnedServerInfo
} from "./pinnedTransport.js";
import { notifyIfUpdateAvailable } from "./updateNotice.js";

function crdtRenameMarkerKey(roomId: string, oldRelativePath: string, newRelativePath: string): string {
  return `${roomId} ${portablePathKey(oldRelativePath)} ${portablePathKey(newRelativePath)}`;
}

/**
 * Records the room's blocked file types. "loosened" means some file type that was blocked is shared now: files
 * hidden by the old policy then need to download, and held writes to retry.
 */
function setRoomFilePolicy(
  room: MountedRoomState,
  blockExecutables: boolean,
  blockedFileExtensions: string[] | undefined
): "unchanged" | "tightened" | "loosened" {
  const wasBlocking = Boolean(room.blockExecutables);
  const before = room.blockedFileExtensions;
  // A relay that predates per-room lists sends none; keep whatever this device last knew.
  const list = blockedFileExtensions ?? before;
  if (wasBlocking === blockExecutables && (before ?? []).join(",") === (list ?? []).join(",") && (before === undefined) === (list === undefined)) {
    return "unchanged";
  }
  room.blockExecutables = blockExecutables;
  room.blockedFileExtensions = list;
  if (!wasBlocking) return "tightened";
  if (!blockExecutables) return "loosened";
  const stillListed = (extension: string) => isRoomListedFileType({ blockedFileExtensions: list }, `file.${extension}`);
  return (before ?? EXECUTABLE_FILE_EXTENSIONS).every(stillListed) ? "tightened" : "loosened";
}

function localCollisionState(room: MountedRoomState): string {
  return JSON.stringify([room.pathLocalCollisionKeys ?? [], room.pathCollisionPaths ?? []]);
}

type RoomChangeHandler = Parameters<typeof registerMountedRoomWatcher>[2];

/** Another program can delete a file and write it again in one go. Until the delete is recorded, the new file would count
 *  as an edit of the note that is about to go. `recording`: by portable path key. */
function afterRecordedDelete(recording: ReadonlyMap<string, Promise<void>>, handle: RoomChangeHandler): RoomChangeHandler {
  return (event, relativePath, renameHint) => {
    const recorded = event.type === "delete" ? undefined : recording.get(portablePathKey(relativePath));
    if (recorded) void recorded.then(() => handle(event, relativePath, renameHint));
    else handle(event, relativePath, renameHint);
  };
}

export default class VaultRoomsPlugin extends Plugin {
  settings: VaultRoomsSettings = DEFAULT_SETTINGS;
  private settingsSaveChain?: Promise<void>;
  /** Counts pushed file-policy changes; each room remembers the count of its latest one. */
  private filePolicyPushCount?: number;
  private roomListRequests?: number;
  private newestRoomList?: number;
  private pushedFilePolicies?: Map<string, { count: number; blockExecutables: boolean; blockedFileExtensions?: string[] }>;
  private persistedTokenGenerations = new Map<string, string>();
  private serverSetupInFlight?: Promise<void>;
  visibleRooms: RoomSummary[] = [];
  /** Owner-only signal from the relay: the address a teammate actually connected on. Null until someone has,
   *  and for non-owners. Refreshed by refreshTeams(); see advertisedAddressDrift for how it's used. */
  private observedClientHost: string | null = null;
  private serverOwnerIdentity: { id: string; displayName: string } | undefined;
  /** Active server storage usage, refreshed with team data. */
  private storageStatus: { usageBytes: number; maxBytes: number } | undefined;
  /** This device's own teams (with ownerUserId) - scoped to the caller's memberships by the server
   *  (server owner sees all). Used for team-management UI (Invite link/Delete team/members), which
   *  needs ownerUserId/role - never use this for the room ACL "Team" picker. */
  teams: TeamSummary[] = [];
  /** Every team on the server, id/name/slug only - used solely for the room ACL "grant access to a
   *  Team" picker, so a room owner can grant access to a team they aren't a member of without
   *  exposing ownerUserId or membership for teams outside their own. */
  teamDirectory: TeamDirectoryEntry[] = [];
  /** This device's own team memberships/roles, keyed by team id - used to decide what this user can manage. */
  myTeamRoles: Record<string, "admin" | "member"> = {};
  friends: FriendSummary[] = [];
  /** Populated only for teams this device can actually list members of (its own teams, or all teams if server owner). */
  teamMembersByTeam: Record<string, TeamMemberSummary[]> = {};
  private vaultAdapter!: ObsidianVaultAdapter;
  private syncEngine!: VaultSyncEngine;
  /** Unsubscribe function per mounted room's vault-change watcher, so unmounting actually removes
   *  its listeners instead of leaving them registered (and silently no-op'ing) for the rest of
   *  the session - see watchMountedRoom()/unmountRoom(). */
  private roomWatchers = new Map<string, () => void>();
  /** One RoomPushCoordinator per currently-watched mounted room - used by connectSyncSocket()'s
   *  onStateChange to retry any dirty/pending-delete files once the live-sync socket reconnects. */
  private roomCoordinators = new Map<string, RoomPushCoordinator>();
  private syncSocket: RoomSyncSocket | null = null;
  /** Deletes already reported as waiting for a relay upgrade, so each snapshot's retry stays quiet. */
  private deletesAwaitingRelayUpgrade?: Set<string>;
  private refusedTextNotified?: Set<string>;
  /** Mounted rooms that were missing from the last list of rooms. */
  private roomsWithoutAccess?: Set<string>;
  private readonly roomsSearchedForNewFiles = new WeakSet<MountedRoomState>();
  private readonly roomsWithHeldNewFiles = new WeakSet<MountedRoomState>();
  private syncState: SyncConnectionState = "offline";
  private syncConnectGeneration = 0;
  private crdtRetirementFailed = false;
  private readonly connectedServerIdsThisSession = new Set<string>();
  private readonly securityMigrationsInFlight = new Set<string>();
  private roomMountController!: RoomMountController;
  private crdtDocStore!: CrdtDocStore;
  /** Recreated whenever the active server changes (connectSyncSocket()), mirroring syncEngine's
   *  own lifecycle - CRDT session state (in-memory Y.Docs, pending handshakes) is meaningless once
   *  detached from a specific server's rooms/epochs. */
  private crdtSessionManager: CrdtSessionManager | null = null;
  private crdtOperationJournal!: CrdtOperationJournal;
  /** Renames this plugin performed itself (applying another device's rename, or adopting a
   *  server-assigned name for a colliding new note), keyed `"<roomId> <oldPath> <newPath>"`. Obsidian
   *  fires an indistinguishable vault "rename" event for these, and treating one as a user rename
   *  pushes a crdt_rename the server must reject - which is what turned a name collision into an
   *  unbounded rename/announce loop between two devices. Consumed (removed) by the first matching
   *  watcher event; see renameCrdtDiskFile and watchMountedRoom's callback. */
  private invalidNamesNotified = new Set<string>();
  private readonly selfInflictedRenames = new Set<string>();
  private readonly crdtEditorController: CrdtEditorController = new CrdtEditorController({
    getSessionManager: () => this.crdtSessionManager ?? undefined,
    resolveCrdtTarget: (vaultPath, includePendingText) => this.resolveCrdtTarget(vaultPath, includePendingText),
    getViewPath: (editor) => this.fileOfEditor(editor)?.path,
    getViewFile: (editor) => this.fileOfEditor(editor),
    onDraftPreserved: (relativePath) => {
      new Notice(`Vault Rooms: Edits typed while "${relativePath}" was reconnecting were kept in a local conflict copy.`, 10000);
    }
  });
  /** Getter-backed facade passed to controllers so state reads stay live without exposing the plugin's full surface. */
  private readonly ctx: PluginContext & RoomMountControllerDeps = ((self: VaultRoomsPlugin): PluginContext & RoomMountControllerDeps => ({
    app: self.app,
    manifest: self.manifest,
    get settings(): VaultRoomsSettings {
      return self.settings;
    },
    get visibleRooms(): RoomSummary[] {
      return self.visibleRooms;
    },
    apiFor: (server) => self.apiFor(server),
    requireActiveServer: () => self.requireActiveServer(),
    saveSettings: () => self.saveSettings(),
    renderOpenRoomsViews: () => self.renderOpenRoomsViews(),
    openJoinServer: () => self.openJoinTeamModal(),
    removeSavedConnection: (server) => self.forgetServer(server.id),
    get vaultAdapter(): ObsidianVaultAdapter {
      return self.vaultAdapter;
    },
    getSyncEngine: () => self.syncEngine,
    onInvalidLocalPath: (roomId, relativePath, error) => self.notifyInvalidLocalPath(roomId, relativePath, error),
    handleCrdtRoomSnapshot: async (roomId, files, previousPaths) => {
      const manager = self.crdtSessionManager;
      if (manager) await manager.handleRoomSnapshot(roomId, files, previousPaths);
      else if (previousPaths?.length && files.some((file) => file.crdtEpoch !== undefined)) {
        throw new Error("The CRDT session manager must be available before recovering a quarantined document.");
      }
    },
    ensureCrdtSession: async (roomId, relativePath, brandNewNote) => {
      const state = self.settings.mountedRooms[roomId];
      if (!state || isMountedPathBlocked(state, relativePath) || isRoomBlockedFileType(state, relativePath)) return;
      if (brandNewNote) {
        await self.crdtOperationJournal.recordCreate(roomId, relativePath);
        return;
      }
      const manager = self.crdtSessionManager;
      if (!manager) {
        throw new Error("The CRDT session manager is not available.");
      }
      await manager.ensureSession(roomId, relativePath, { brandNewNote });
    },
    keepUnsharedEdits: (roomId, state, options) => self.keepUnsharedEdits(roomId, state, options),
    flushOldMount: (state, room) => self.flushOldMount(state, room),
    stopWatchingRoom: (roomId) => self.stopWatchingRoom(roomId),
    watchMountedRoom: (roomId) => self.watchMountedRoom(roomId),
    subscribeRoom: (roomId) => {
      self.syncSocket?.subscribe(roomId);
    },
    unsubscribeRoom: (roomId) => self.syncSocket?.unsubscribe(roomId),
    unbindCrdtRoom: (roomId) => self.crdtEditorController.unbindRoom(roomId),
    disposeCrdtRoom: async (roomId) => {
      const room = self.settings.mountedRooms[roomId];
      await self.crdtSessionManager?.disposeRoom(roomId, room ? collisionRecoveryPaths(room) : [], room?.crdtEnabled ? [...(room.pendingCrdtTextPaths ?? []), ...(room.unsentCrdtTextPaths ?? [])] : []);
    }
  }))(this);
  private readonly serverConnectionManager: ServerConnectionManager = new ServerConnectionManager(this.ctx);

  async onload(): Promise<void> {
    await this.loadSettings();
    this.vaultAdapter = new ObsidianVaultAdapter(this);
    this.syncEngine = new VaultSyncEngine(this.vaultAdapter, new RelayApiClient("http://127.0.0.1:8787"), undefined, this.relayDeleteSupport());
    this.roomMountController = new RoomMountController(this.ctx);
    // CRDT state persists independently of the active server connection.
    const pluginDir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    this.crdtDocStore = new CrdtDocStore(this.app.vault.adapter, `${pluginDir}/server-data/crdt`);
    this.crdtOperationJournal = new CrdtOperationJournal({
      getRoom: (roomId) => this.settings.mountedRooms[roomId],
      persist: () => {
        this.syncSocket?.onQueuedOperationsChanged();
        // The tab of a note that was just created or renamed has had to wait for this.
        return this.saveSettings().finally(() => this.handleActiveEditorChanged());
      },
      canReplay: (room) => {
        const server = this.getActiveServer();
        return Boolean(
          server &&
          room.serverId === server.id &&
          !room.unmounted &&
          room.canPushLocalEdits === true
        );
      },
      pathExists: async (roomId, relativePath) => {
        const room = this.settings.mountedRooms[roomId];
        return Boolean(room && await this.vaultAdapter.exists(mountedPath(room, relativePath)));
      },
      isAssignedFileStillHere: async (roomId, assigned) => {
        const room = this.settings.mountedRooms[roomId];
        if (!room || !this.crdtSessionManager?.hasSharedIdentity(roomId, assigned.relativePath, assigned.identity)) return false;
        const path = mountedPath(room, assigned.relativePath);
        return await this.vaultAdapter.exists(path) && await VaultSyncEngine.sha256(await this.vaultAdapter.read(path)) === assigned.sha256;
      },
      create: async (roomId, relativePath, operationId, options) => {
        const manager = this.crdtSessionManager;
        if (!manager) throw new Error("The CRDT session manager is not available.");
        const session = await manager.ensureSession(roomId, relativePath, { ...options, brandNewNote: options?.adoptIfExists !== true, operationId });
        return { relativePath: session.relativePath };
      },
      moveFile: (roomId, relativePath, newRelativePath, isCurrent) =>
        this.renameCrdtDiskFile(roomId, relativePath, newRelativePath, undefined, isCurrent),
      onNoteRenamed: (_roomId, relativePath, newRelativePath) => {
        new Notice(`Vault Rooms: "${relativePath}" already exists in this room - your note was saved as "${newRelativePath}".`);
      },
      rename: async (roomId, oldRelativePath, relativePath, operationId, options) => {
        const manager = this.crdtSessionManager;
        if (!manager) throw new Error("The CRDT session manager is not available.");
        return manager.renameSession(roomId, oldRelativePath, relativePath, { operationId, ...options });
      },
      resolveCreate: async (roomId, relativePath, operationId, adoptIfExists) => {
        const manager = this.crdtSessionManager;
        if (!manager) throw new Error("The CRDT session manager is not available.");
        return manager.resolveCreateOperation(roomId, relativePath, operationId, adoptIfExists);
      },
      resolveRename: async (roomId, oldRelativePath, relativePath, operationId) => {
        const manager = this.crdtSessionManager;
        if (!manager) throw new Error("The CRDT session manager is not available.");
        return manager.resolveRenameOperation(roomId, oldRelativePath, relativePath, operationId);
      },
      reconcilePath: async (roomId, relativePath) => {
        const manager = this.crdtSessionManager;
        if (!manager) throw new Error("The CRDT session manager is not available.");
        await manager.syncNote(roomId, relativePath);
      },
      queueDelete: (roomId, relativePath, operationId) => this.queueJournalResolvedDelete(roomId, relativePath, operationId),
      keepSharedPath: (roomId, relativePath) => this.keepJournalSourceShared(roomId, relativePath),
      onSharedPathKept: (roomId, relativePath, movedTo) => this.notifySharedPathKept(roomId, relativePath, movedTo),
      onDeleteHeld: (_roomId, _operation, held) => {
        const reason = held.reason === "relay-upgrade"
          ? "this server is too old to confirm the delete targets your note, so it waits until the server is upgraded"
          : "the server can't confirm it is still your note (an earlier version recorded the change), so it was not deleted. Delete it from another computer if the room should no longer have it";
        new Notice(`Vault Rooms: "${held.relativePath}" is still shared in this room. You deleted it here, but ${reason}. Other changes keep syncing.`, 15000);
      },
      hasNoteMovedOn: (roomId, relativePath) => this.crdtSessionManager?.hasNoteMovedOn(roomId, relativePath) ?? false,
      sharedRenameDestination: (roomId, relativePath) => this.crdtSessionManager?.sharedRenameDestination(roomId, relativePath),
      isNoteReplaced: (roomId, relativePath, renamedTo) => this.crdtSessionManager?.isNoteReplaced(roomId, relativePath, renamedTo) ?? false,
      isNoteGone: (roomId, relativePath, identity) => this.crdtSessionManager?.isNoteGone(roomId, relativePath, identity) ?? false,
      isRenameChecked: (roomId, relativePath) => this.crdtSessionManager?.isRenameChecked(roomId, relativePath) ?? false,
      renamesAreChecked: () => this.syncSocket?.supportsGuardedRenames() ?? false,
      isNameShared: (roomId, relativePath) => this.crdtSessionManager?.isNameShared(roomId, relativePath) ?? true,
      isNoteKnown: (roomId, relativePath) => {
        const room = this.settings.mountedRooms[roomId];
        return Boolean(room && getMountedFileEntry(room, relativePath)) || (this.crdtSessionManager?.hasKnownDocument(roomId, relativePath) ?? false);
      },
      onRenameHeld: (_roomId, { oldRelativePath, relativePath }) => {
        new Notice(`Vault Rooms: teammates still see "${relativePath}" as "${oldRelativePath}". This server can't confirm that "${oldRelativePath}" is still the note you renamed, so the rename and later edits wait. To share them, rename the note back and then again while connected, or upgrade the server.`, 15000);
      },
      releaseRenamedNote: async (roomId, oldRelativePath, relativePath, { mayFollow }) => {
        const manager = this.crdtSessionManager;
        const room = this.settings.mountedRooms[roomId];
        if (!manager || !room) throw new Error("The CRDT session manager is not available.");
        const destination = mayFollow ? manager.sharedRenameDestination(roomId, oldRelativePath) : undefined;
        await manager.releaseRenamedNote(roomId, oldRelativePath, relativePath);
        const followed = destination !== undefined && await this.syncEngine.followSharedRename(room, oldRelativePath, relativePath, destination,
          this.getActiveServer()?.deviceName ?? "this device", () => this.renameCrdtDiskFile(roomId, relativePath, destination));
        this.syncEngine.releaseCrdtFileTracking(room, oldRelativePath, relativePath);
        return followed;
      },
      onRenameRefused: (_roomId, oldRelativePath, relativePath) => {
        new Notice(`Vault Rooms: you don't have permission to rename "${oldRelativePath}" in this room, so it is still shared and will download here again. "${relativePath}" counts as a new file.`, 15000);
      },
      onNameReleased: (roomId) => this.syncSocket?.requestSnapshot(roomId),
      onFileMissing: async (roomId, relativePaths) => {
        const room = this.settings.mountedRooms[roomId];
        if (!room) return;
        for (const relativePath of relativePaths) await this.syncEngine.forgetMissingFile(room, relativePath);
        await this.saveSettings();
      },
      retryLater: (roomId) => this.roomCoordinators.get(roomId)?.retryLater(),
      onJournalSettled: (roomId) => this.roomCoordinators.get(roomId)?.journalRetrySettled(),
      convertToCas: (roomId, operation, outcome, isCurrent) => this.convertJournalOperationToCas(roomId, operation, outcome, isCurrent),
      onUnsupported: () => {
        new Notice("Vault Rooms: this server must be upgraded before offline Markdown creates or renames can replay safely.", 10000);
      },
      onReplayError: (_roomId, operation, error) => {
        console.error(`Vault Rooms: failed to replay CRDT ${operation.kind} operation ${operation.operationId}`, error);
        // The relay blocks a type under a policy this device has not seen yet; the journal waits for it.
        if ((error as Error & { code?: unknown }).code === "BLOCKED_FILE_TYPE") void this.refreshRooms({ notify: false }).catch(() => undefined);
        if (typeof (error as Error & { code?: unknown }).code === "string") {
          new Notice(`Vault Rooms: couldn't sync "${operation.relativePath}" - ${userFacingError(error, "the server rejected the change.")}`, 10000);
        }
      }
    });
    this.addSettingTab(new VaultRoomsSettingTab(this));
    this.registerView(VAULT_ROOMS_VIEW_TYPE, (leaf) => new VaultRoomsView(leaf, this));
    this.addRibbonIcon("box", "Vault Rooms", () => this.openRoomsPanel());

    // Registered once, globally - starts empty in every CM6 instance Obsidian creates; reconciled
    // against every currently-open markdown pane by handleActiveEditorChanged() (see
    // crdtEditorBinding.ts's syncOpenViews - second-hardware-testing-round item 3: this binds every
    // open CRDT pane live, not just the focused one). "layout-change" fires on pane splits/closes/
    // file switches in *any* pane, not just the active one, so the full open-pane set gets re-scanned
    // then too, alongside the existing active-leaf-change/file-open triggers.
    this.registerEditorExtension(this.crdtEditorController.extension());
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.handleActiveEditorChanged()));
    this.registerEvent(this.app.workspace.on("file-open", () => this.handleActiveEditorChanged()));
    this.registerEvent(this.app.workspace.on("layout-change", () => this.handleActiveEditorChanged()));
    // Renaming the file behind an *already-open* CRDT-bound pane fires none of the three workspace
    // events above (Obsidian mutates the TFile's path in place rather than closing/reopening the
    // leaf) - without this, syncOpenViews never re-resolves that view's target, so its editor stays
    // compartment-bound to the old (roomId, oldRelativePath) session. The watcher meanwhile
    // translates the rename into a synthetic delete-old + create-new pair (see
    // registerMountedRoomWatcher's doc comment), and the delete half calls forgetLocalDelete on the
    // old session - which tears down its persist/materialize timers but deliberately leaves the
    // Y.Doc and its `doc.on("update", ...)` forwarder alive (teardownSession has no editor/doc
    // knowledge at all). So the still-bound pane keeps accepting keystrokes locally and keeps
    // forwarding them as crdt_update against the now-deleted old path/epoch - silently rejected
    // server-side and never seen by anyone else, while the new path's freshly created session (from
    // the synthetic create half) sits correctly bound for whichever other device opens it fresh.
    // Re-running the same reconcile used for the other three triggers immediately on rename closes
    // that gap by rebinding the pane onto its new target as soon as Obsidian reports the rename.
    this.registerEvent(this.app.vault.on("rename", () => this.handleActiveEditorChanged()));
    // Rooms that sync have a watcher, which does the same for them.
    this.vaultAdapter.onChange((event) => {
      for (const [roomId, room] of Object.entries(this.settings.mountedRooms)) {
        const mountPath = this.roomWatchers.has(roomId) ? undefined : movedMountPath(event, room.mountPath);
        if (mountPath !== undefined) this.roomMountController.followMovedFolder(roomId, mountPath);
      }
    });

    this.addCommand({
      id: "start-server",
      name: "Start server",
      callback: () => this.startEmbeddedServer()
    });
    this.addCommand({
      id: "stop-server",
      name: "Stop server",
      callback: () => this.stopEmbeddedServer()
    });

    if (this.settings.server.autoStart) {
      this.startEmbeddedServer().catch((error) => {
        new Notice(`Vault Rooms server failed to start: ${userFacingError(error, "the server did not report a reason.")}`);
      });
    }

    this.addCommand({
      id: "open-rooms-panel",
      name: "Open rooms panel",
      callback: () => this.openRoomsPanel()
    });
    this.addCommand({
      id: "diagnose-live-editing",
      name: "Diagnose live editing (CRDT) for the active note",
      callback: () => this.diagnoseLiveEditing()
    });
    this.addCommand({
      id: "reclaim-relay-storage",
      name: "Reclaim relay database space",
      callback: () => this.reclaimRelayStorage()
    });
    this.addCommand({
      id: "setup-server",
      name: "Set up server",
      callback: () => this.openSetupServerModal()
    });
    this.addCommand({
      id: "create-room",
      name: "Create room",
      callback: () => this.openCreateRoomModal()
    });
    this.addCommand({
      id: "join-team",
      name: "Join team",
      callback: () => this.openJoinTeamModal()
    });
    this.addCommand({
      id: "rejoin-team",
      name: "Rejoin team",
      callback: () => new JoinTeamModal(this, "rejoin", this.getActiveServer()?.baseUrl ?? "").open()
    });
    this.addCommand({
      id: "refresh-rooms",
      name: "Refresh rooms",
      callback: () => this.refreshRooms()
    });
    this.addCommand({
      id: "mount-room",
      name: "Mount room",
      callback: () => this.mountFirstVisibleRoom()
    });
    this.addCommand({
      id: "unmount-room",
      name: "Unmount room",
      callback: async () => {
        const room = this.visibleRooms[0];
        if (room) {
          await this.unmountRoom(room.id);
        }
      }
    });
    this.addCommand({
      id: "forget-room",
      name: "Forget room (remove local sync tracking)",
      callback: async () => {
        const room = this.visibleRooms[0];
        if (room) {
          await this.forgetRoom(room.id);
        }
      }
    });
    this.addCommand({
      id: "disconnect",
      name: "Disconnect",
      callback: async () => {
        this.disconnectSyncSocket();
        this.settings.activeServerId = undefined;
        await this.saveSettings();
        this.renderOpenRoomsViews();
        new Notice("Disconnected from active Vault Rooms server.");
      }
    });

    const handleJoinLink = (params: ObsidianProtocolData) => {
      const mode = params.mode ?? params.op ?? "join";
      const inviteServer = params.server;
      const inviteToken = params.token;
      const inviteServerId = typeof params.serverId === "string" ? params.serverId : undefined;
      if (mode !== "join" || !inviteServer || !inviteToken) {
        new Notice("Vault Rooms invite link is missing server/token parameters.");
        return;
      }
      let pin: PinnedInviteInfo | undefined;
      try {
        pin = pinnedInviteInfoFromParams(params);
      } catch (error) {
        new Notice(userFacingError(error, "Invite contains invalid server identity material."));
        return;
      }
      // If this device already has an active identity on the exact server, accept the Team/Room/
      // Friend invite against that existing user instead of trying to create a second identity.
      void this.serverConnectionManager
        .resolveInviteServer(inviteServer, pin?.serverId ?? inviteServerId)
        .then(async (existing) => {
          if (existing) {
            await this.withInviteLanRecovery(pin, inviteServer, (baseUrl) =>
              this.acceptInviteForServer(existing, inviteToken, baseUrl, pin)
            );
            return;
          }
          new JoinTeamModal(this, "join", inviteServer, inviteToken, pin).open();
        })
        .catch((error) => {
          new Notice(userFacingError(error, "Failed to accept invite"));
        });
    };
    // Accept both obsidian://vault-rooms?mode=join&... and obsidian://vault-rooms/join?... link shapes.
    this.registerObsidianProtocolHandler("vault-rooms", handleJoinLink);
    this.registerObsidianProtocolHandler("vault-rooms/join", (params) => handleJoinLink({ ...params, mode: "join" }));

    // Registers watchers (for the active server's mounted rooms only) and connects the WS - see
    // connectSyncSocket()'s doc comment. Deferred until the workspace layout is ready: Obsidian
    // fires a "create" vault event for every file during initial vault indexing at startup, and
    // connectSyncSocket() is what wires up the per-room vault watchers (via watchMountedRoom()) -
    // registering them any earlier would treat that entire indexing storm as real local edits to
    // push. onLayoutReady() fires once, immediately if layout is already ready (e.g. plugin enabled
    // after startup) - it never blocks or double-registers, so this doesn't affect any of
    // connectSyncSocket()'s other call sites (setupServer/joinServer/activateServer/etc.), which
    // already only ever run well after startup in response to user actions.
    this.app.workspace.onLayoutReady(() => {
      void this.initializeSyncAfterLayoutReady().catch((error) => {
        console.error("Vault Rooms: failed to initialize local sync", error);
        new Notice(userFacingError(error, "Local sync could not start. Try reconnecting."), 10000);
      });
    });
  }

  /** Initializes local watchers/CRDT state even if this device's embedded relay is currently
   *  stopped. connectSyncSocket() itself suppresses only the network connection in that case; the
   *  local lifecycle must already exist to capture edits made before the user starts the server. */
  private async initializeSyncAfterLayoutReady(): Promise<void> {
    await this.connectSyncSocket();
    void this.refreshRooms({ notify: false }).catch(() => undefined);
    void notifyIfUpdateAvailable(this.manifest.version);
  }

  onunload(): void {
    // Obsidian's public Plugin.onunload()/Component.unload() lifecycle does not await this
    // promise (and register() callbacks are fire-and-forget too), so a fast plugin reload may
    // start a new autoStart server before this embedded server has fully released its port. The
    // mitigation for that race is the port-pinning fallback + health-probe detection in
    // serverManager.ts/config.ts, not this best-effort teardown method itself.
    // registerEvent()-based vault listeners are torn down automatically by Obsidian, but the
    // per-room debounce timers in roomWatchers are plain window.setTimeout() calls - left running,
    // they'd fire after unload and try to push through an already-disconnected socket/stopped
    // server. Tear every mounted room's watcher down explicitly, same as unmountRoom() does.
    for (const roomId of Array.from(this.roomWatchers.keys())) {
      this.stopWatchingRoom(roomId);
    }
    this.syncSocket?.disconnect();
    const retirement = this.crdtSessionManager?.dispose();
    this.crdtEditorController.unbindAll();
    if (retirement) void retirement.catch((error) => {
      console.error("Vault Rooms: final local document save failed during unload", error);
      new Notice(`Vault Rooms: local edits could not finish saving during unload. ${userFacingError(error, "Keep this vault open and retry before closing Obsidian.")}`, 10000);
    });
    void this.serverConnectionManager.stopSilently();
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as PersistedVaultRoomsSettings | null;
    const migrated = migrateVaultRoomsSettings(loaded);
    this.settings = migrated.settings;
    this.persistedTokenGenerations = new Map();
    const plaintextTokensToMove = restoreDeviceTokens(this.settings, secretStoreFrom(this.app), this.persistedTokenGenerations);
    if (migrated.migratedLegacy) {
      await this.saveSettings();
      new Notice("Vault Rooms v0.1 data was upgraded in place. Your server, credentials, and mounts were preserved.");
    } else if (plaintextTokensToMove) {
      await this.saveSettings();
    }
  }

  getServerStatus(): EmbeddedServerStatus {
    return this.serverConnectionManager.getServerStatus();
  }

  /** The address a teammate last reached this server on (owner only, null until someone connects). Compared
   *  against the advertised LAN URL to warn about a stale Public URL override - see advertisedAddressDrift. */
  getObservedClientHost(): string | null {
    return this.observedClientHost;
  }

  /** Returns active server storage usage when available. */
  getStorageStatus(): { usageBytes: number; maxBytes: number } | undefined {
    return this.storageStatus;
  }

  getLanShareReachability(): LanShareReachability {
    return this.serverConnectionManager.getLanShareReachability();
  }

  /** Live-sync WebSocket state - separate from getServerStatus(), which is about *hosting* the embedded server. */
  getSyncState(): SyncConnectionState {
    return this.syncState;
  }

  hasConnectedActiveServerThisSession(): boolean {
    const server = this.getActiveServer();
    return Boolean(server && this.connectedServerIdsThisSession.has(server.id));
  }

  async startEmbeddedServer(options: ServerActionOptions = {}): Promise<EmbeddedServerStatus> {
    const status = await this.serverConnectionManager.startEmbeddedServer(options);
    const server = this.getActiveServer();
    if (status.running && server && this.isOwnEmbeddedServerConnection(server)) {
      // Pause/Start is a transport interruption, not a server switch. Keep the existing Y.Docs and
      // editor bindings alive so edits made while hosting was paused ride the normal reconnect
      // handshake instead of being reconstructed from a potentially stale Obsidian disk save.
      await this.connectSyncSocket({ preserveCrdtSessions: true });
      await Promise.all([this.refreshTeams({ notify: false }), this.refreshRooms({ notify: false })]).catch(() => undefined);
      this.renderOpenRoomsViews();
    }
    return status;
  }

  /** Disconnects live sync when this device's own server is intentionally stopped, so the socket
   *  cannot fall into reconnect backoff against a relay we just shut down on purpose. */
  async stopEmbeddedServer(options: ServerActionOptions = {}): Promise<void> {
    const server = this.getActiveServer();
    const wasOwnEmbeddedServerConnection = Boolean(server && this.isOwnEmbeddedServerConnection(server));
    await this.serverConnectionManager.stopEmbeddedServer(options);
    if (wasOwnEmbeddedServerConnection) {
      this.disconnectSyncSocket();
    }
  }

  async configureOnboardingConnection(publicUrlOverride: string): Promise<LanAddressVerdict> {
    const trimmed = publicUrlOverride.trim();
    const verdict = classifyLanAddress(trimmed);
    if (!verdict.usableForTeammates) {
      throw new Error(verdict.problem ?? "Enter this computer's address on your network.");
    }

    const previousPublicUrlOverride = this.settings.server.publicUrlOverride;
    this.settings.server.publicUrlOverride = trimmed;
    try {
      await this.saveSettings();
    } catch (error) {
      this.settings.server.publicUrlOverride = previousPublicUrlOverride;
      throw error;
    }

    if (this.getServerStatus().running) {
      await this.stopEmbeddedServer({ notify: false });
    }
    await this.startEmbeddedServer({ notify: false });
    await this.serverConnectionManager.assertLanShareReachable();

    if (verdict.class !== "link-local") {
      await this.persistOnboardingAutoStart();
    }
    return verdict;
  }

  async confirmOnboardingConnection(): Promise<void> {
    const verdict = classifyLanAddress(this.settings.server.publicUrlOverride ?? "");
    if (verdict.class !== "link-local" || !verdict.usableForTeammates) {
      throw new Error("The saved address no longer needs link-local confirmation. Check the connection again.");
    }
    await this.persistOnboardingAutoStart();
  }

  private async persistOnboardingAutoStart(): Promise<void> {
    const previousAutoStart = this.settings.server.autoStart;
    this.settings.server.autoStart = true;
    try {
      await this.saveSettings();
    } catch (error) {
      this.settings.server.autoStart = previousAutoStart;
      throw error;
    }
  }

  async enableTlsMigration(mode: "non_strict" | "strict"): Promise<void> {
    await this.serverConnectionManager.enableTlsMigration(mode);
  }

  async enforceTls(): Promise<void> {
    await this.serverConnectionManager.enforceTls();
  }

  async rotateIdentity(): Promise<void> {
    await this.serverConnectionManager.rotateIdentity();
  }

  /**
   * With `change`, applies it, saves and rolls it back on failure in one turn of the save queue, so no other
   * save can write the change before it commits or after it is undone.
   */
  saveSettings(change?: { apply: () => void; rollback: () => void }): Promise<void> {
    // Serialize the secret writes, saveData and rollback together. Read live settings on the queue
    // so a save waiting behind a failed update can see the caller's restored state.
    const next = (this.settingsSaveChain ?? Promise.resolve()).catch(() => undefined).then(async () => {
      try {
        change?.apply();
        this.persistedTokenGenerations = await persistSettingsWithDeviceTokens(
          this.settings, secretStoreFrom(this.app), (settings) => retryWhileHeld(() => this.saveData(settings)), this.persistedTokenGenerations
        );
      } catch (error) {
        change?.rollback();
        throw error;
      }
    });
    this.settingsSaveChain = next;
    return next;
  }

  getActiveServer(): ServerConnection | undefined {
    return this.serverConnectionManager.getActiveServer();
  }

  /** Uses the persisted local-server marker; loopback is only a legacy fallback. */
  private isOwnEmbeddedServerConnection(server: ServerConnection): boolean {
    const markedId = this.settings.embeddedServerConnectionId;
    return markedId ? server.id === markedId : isOwnEmbeddedServerConnection(server);
  }

  activeServerIsOwnEmbeddedServer(): boolean {
    const server = this.getActiveServer();
    return Boolean(server && this.isOwnEmbeddedServerConnection(server));
  }

  /** Used to skip live-sync WebSocket creation and REST refreshes when there is genuinely nothing
   *  listening yet. This is never true for a remote server, even one this account owns. */
  activeServerIsOwnStoppedServer(): boolean {
    const server = this.getActiveServer();
    return Boolean(server && this.isOwnEmbeddedServerConnection(server) && !this.getServerStatus().running);
  }

  /**
   * Whether this device has already bootstrapped its own hosted server. Bootstrap is a one-time
   * action per device install (the embedded server is a singleton - one process, one database, one
   * owner identity - so there is no such thing as "another" server to set up on top of it), and the
   * created owner identity is permanent: the underlying database keeps its owner forever, even
   * across Stop/Start, so re-running setup against it always fails ("Bootstrap has already been
   * completed"). The panel uses this to stop offering "Set up server" once it would only ever fail.
   */
  hasOwnServer(): boolean {
    return this.serverConnectionManager.hasOwnServer();
  }

  ownEmbeddedServerId(): string | undefined {
    return this.serverConnectionManager.ownEmbeddedServerId();
  }

  async testConnection(baseUrl: string, pin?: PinnedServerInfo): Promise<void> {
    return this.serverConnectionManager.testConnection(baseUrl, pin);
  }

  /** Structured multi-step connection check - see connectionDiagnostics.ts. Pass the server's
   *  deviceToken to also verify the saved login; omit it to test reachability/identity only. */
  async diagnoseConnection(baseUrl: string, pin?: PinnedServerInfo, deviceToken?: string) {
    return this.serverConnectionManager.diagnoseConnection(baseUrl, pin, deviceToken);
  }

  /** Newest-first audit page from the active server. The server enforces scope (owner: everything;
   *  team owner/admin: only with their teamId) - this is just the authenticated transport. */
  async listAuditEvents(options: { teamId?: string; limit?: number; offset?: number } = {}) {
    const server = this.requireActiveServer();
    return this.apiFor(server).listAuditEvents(options);
  }

  setupServer(displayName: string, deviceName: string, teamName?: string): Promise<void> {
    // Two recoveries of the same journal would bind its copied receipts to different devices.
    return this.serverSetupInFlight ??= this.performServerSetup(displayName, deviceName, teamName)
      .finally(() => { this.serverSetupInFlight = undefined; });
  }

  private async performServerSetup(displayName: string, deviceName: string, teamName?: string): Promise<void> {
    // Setting up always means "make this device the server," so there is no useful case for
    // asking the user to separately click Start first - do it for them if it isn't running yet.
    // The target address is always this freshly-(re)started embedded server's own detected local
    // URL, never something the user types in: bootstrap only ever succeeds against localhost with
    // no existing owner (see team.routes.ts), so a hand-entered/stale URL could only fail loudly
    // (pointing elsewhere) or, worse, silently mismatch a port auto-picked because the default was
    // taken - there is no legitimate case where it should be anything other than this value.
    if (!this.getServerStatus().running) {
      await this.startEmbeddedServer();
    }
    const status = this.getServerStatus();
    if (!status.running) {
      throw new Error(status.error ?? "Could not start the relay server.");
    }
    const baseUrl = status.localUrl;
    const pinnedInfo = status.pinnedInfo;
    const response = status.bootstrapped
      ? await this.serverConnectionManager.recoverEmbeddedOwnerDevice(deviceName, ownerRecoveryOperations(this.settings, status.serverId))
      : await (async () => {
          // Same-process read, no network round-trip. Only a genuinely fresh relay reaches this
          // branch; an existing owner uses the recovery lifecycle above and bootstrap remains
          // first-owner-wins.
          const bootstrapPin = this.serverConnectionManager.getBootstrapPin();
          if (!bootstrapPin) {
            throw new Error("Could not read the relay server's bootstrap PIN.");
          }
          return new RelayApiClient(baseUrl, undefined, undefined, pinnedInfo).bootstrapServer({
            displayName,
            deviceName,
            teamName,
            pin: bootstrapPin
          });
        })();
    const previousServers = this.settings.servers;
    const previousActiveServerId = this.settings.activeServerId;
    const previousEmbeddedServerConnectionId = this.settings.embeddedServerConnectionId;
    const previousLinks = "receiptIds" in response
      ? Object.values(this.settings.mountedRooms).map((room) => ({
          room,
          serverId: room.serverId,
          operations: (room.pendingCrdtOperations ?? []).map((operation) => ({ operation, id: operation.operationId }))
        }))
      : [];
    const rollback = () => {
      this.settings.servers = previousServers;
      this.settings.activeServerId = previousActiveServerId;
      this.settings.embeddedServerConnectionId = previousEmbeddedServerConnectionId;
      for (const { room, serverId, operations } of previousLinks) {
        if (room.serverId !== response.device.id) continue;
        room.serverId = serverId;
        for (const { operation, id } of operations) operation.operationId = id;
      }
    };
    try {
      await this.retireCrdtSessions();
      // Applied, saved and rolled back in one turn of the save queue: another save never writes the new device
      // before it commits, and never after a failed save undoes it.
      await this.saveSettings({
        apply: () => {
          this.upsertServer(baseUrl, response, pinnedInfo);
          this.settings.embeddedServerConnectionId = response.device.id;
          if ("receiptIds" in response) {
            const recovered = this.settings.servers.find((server) => server.id === response.device.id);
            if (recovered) {
              recovered.serverId ??= status.serverId;
              moveRoomsToRecoveredOwner(this.settings, recovered, response.receiptIds);
            }
          }
        },
        rollback
      });
    } catch (error) {
      rollback();
      if ("receiptIds" in response) {
        try {
          await this.serverConnectionManager.revokeRecoveredEmbeddedOwnerDevice(response.device.id);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "Owner access recovery failed and its temporary device could not be revoked.");
        }
      }
      throw error;
    }
    await this.connectSyncSocket();
    await Promise.all([this.refreshTeams({ notify: false }), this.refreshRooms({ notify: false })]).catch(() => undefined);
    await this.openRoomsPanel();
    this.renderOpenRoomsViews();
    new Notice(
      "receiptIds" in response
        ? "Recovered access to this device's existing Vault Rooms server."
        : "team" in response && response.team
          ? `Set up server and team ${response.team.name}`
          : "Set up server"
    );
  }

  async restoreLegacyV01Data(): Promise<void> {
    const currentStatus = this.getServerStatus();
    if (!currentStatus.running || !currentStatus.legacyV01BackupAvailable) {
      throw new Error("No restorable v0.1 database backup is available for the running embedded server.");
    }
    if (
      !(await confirmModal(
        this.app,
        "Restore v0.1 server data",
        "Replace the current embedded relay database with the preserved v0.1 database? The current database will first be copied to a separate .pre-v01-restore backup. The v0.1 backup itself is kept.",
        "Restore v0.1 data"
      ))
    ) {
      return;
    }

    const previousServers = this.settings.servers;
    const previousActiveServerId = this.settings.activeServerId;
    const previousEmbeddedServerConnectionId = this.settings.embeddedServerConnectionId;
    const deviceName = this.getActiveServer()?.deviceName || "Obsidian desktop";
    const restoredStatus = await this.serverConnectionManager.restoreEmbeddedLegacyV01Backup();
    if (!restoredStatus.running) {
      throw new Error(restoredStatus.error ?? "The restored v0.1 relay could not be started.");
    }
    const recovered = await this.serverConnectionManager.recoverEmbeddedOwnerDevice(deviceName);
    await this.retireCrdtSessions();
    this.upsertServer(restoredStatus.localUrl, recovered, restoredStatus.pinnedInfo);
    this.settings.embeddedServerConnectionId = recovered.device.id;
    try {
      await this.saveSettings();
    } catch (error) {
      this.settings.servers = previousServers;
      this.settings.activeServerId = previousActiveServerId;
      this.settings.embeddedServerConnectionId = previousEmbeddedServerConnectionId;
      try {
        await this.serverConnectionManager.revokeRecoveredEmbeddedOwnerDevice(recovered.device.id);
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "v0.1 data was restored, but saving its owner credential and revoking the temporary device both failed.");
      }
      throw error;
    }
    await this.connectSyncSocket();
    await Promise.all([this.refreshTeams({ notify: false }), this.refreshRooms({ notify: false })]).catch(() => undefined);
    this.renderOpenRoomsViews();
    new Notice("Restored v0.1 server data and recovered owner access. The previous database was retained as a pre-restore backup.");
  }

  /** Compacts the embedded relay database after user confirmation. */
  async reclaimRelayStorage(): Promise<void> {
    const status = this.getServerStatus();
    if (!status.running) {
      new Notice("Start the Vault Rooms server before reclaiming database space.");
      return;
    }
    if (
      !(await confirmModal(
        this.app,
        "Reclaim relay database space",
        "Compacts the relay's SQLite file to reclaim space freed by deleted or superseded content. This briefly pauses other writes to the database and, for a large database, needs roughly its full size again in memory while it runs. It does not delete any current file content.",
        "Reclaim space"
      ))
    ) {
      return;
    }
    try {
      await this.serverConnectionManager.reclaimEmbeddedStorage();
      new Notice("Reclaimed relay database space.");
    } catch (error) {
      new Notice(`Could not reclaim relay database space: ${userFacingError(error, "the server did not report a reason.")}`);
    }
  }

  async joinServer(
    baseUrl: string,
    inviteToken: string,
    displayName: string,
    deviceName: string,
    pin?: PinnedInviteInfo
  ): Promise<void> {
    if (pin) assertPinMaterial(pin);
    const { baseUrl: joinedBaseUrl, response } = await this.withInviteLanRecovery(pin, baseUrl, async (url) => ({
      baseUrl: url,
      response: await new RelayApiClient(url, undefined, undefined, pin).join(inviteToken, displayName, deviceName)
    }));
    await this.retireCrdtSessions();
    this.upsertServer(joinedBaseUrl, response, pin);
    await this.saveSettings();
    await this.connectSyncSocket();
    await Promise.all([this.refreshTeams({ notify: false }), this.refreshRooms({ notify: false })]).catch(() => undefined);
    this.renderOpenRoomsViews();
    new Notice(inviteJoinNotice(response, joinedBaseUrl));
  }

  /** Accepts a Team/Room/Friend invite for an identity already active on this exact server. */
  private async acceptInviteForServer(
    server: ServerConnection,
    inviteToken: string,
    baseUrl = server.baseUrl,
    pin?: PinnedInviteInfo
  ): Promise<void> {
    const addressChanged = baseUrl !== server.baseUrl;
    const result = await this.serverConnectionManager.acceptInviteForServer(server, inviteToken, baseUrl, pin);
    if ((addressChanged || pin || result.deviceToken) && this.getActiveServer()?.id === server.id) {
      await this.connectSyncSocket();
    }
    if (result.inviteType !== "friend" && this.getActiveServer()?.id === server.id) {
      await Promise.all([this.refreshTeams({ notify: false }), this.refreshRooms({ notify: false })]).catch(() => undefined);
      this.renderOpenRoomsViews();
    }
    new Notice(inviteAcceptanceNotice(result));
  }

  async createInvite(teamId: string, role: "member" | "admin" = "member"): Promise<void> {
    const server = this.requireActiveServer();
    await this.assertInviteServerReachable(server);
    const invite = await this.apiFor(server).createInvite(teamId, role);
    new InviteMemberModal(this, invite.joinUrl).open();
  }

  async createRoomInvite(roomId: string, preset: "reader" | "editor"): Promise<void> {
    const invite = await this.issueRoomInvite(roomId, preset);
    new InviteMemberModal(this, invite.joinUrl).open();
  }

  async issueRoomInvite(roomId: string, preset: "reader" | "editor"): Promise<InviteLinkResponse> {
    const server = this.requireActiveServer();
    await this.assertInviteServerReachable(server);
    return this.apiFor(server).createRoomInvite(roomId, preset);
  }

  async createFriendInvite(): Promise<void> {
    const server = this.requireActiveServer();
    await this.assertInviteServerReachable(server);
    const invite = await this.apiFor(server).createFriendInvite();
    new InviteMemberModal(this, invite.joinUrl).open();
  }

  private async assertInviteServerReachable(server: ServerConnection): Promise<void> {
    if (this.isOwnEmbeddedServerConnection(server)) {
      await this.serverConnectionManager.assertLanShareReachable();
    }
  }

  /**
   * Refreshes this device's own teams (for team-management UI), the full team directory (for the
   * room ACL "Team" picker), friends, this device's own team memberships/roles, and - for teams
   * this device is actually allowed to list members of (its own teams, or every team if it is the
   * server owner) - each team's members.
   */
  async refreshTeams(options: { notify?: boolean } = {}): Promise<void> {
    const server = this.requireActiveServer();
    const api = this.apiFor(server);
    const [me, teamsResult, directoryResult, friendsResult] = await Promise.all([
      api.me(),
      api.listTeams(),
      api.listTeamDirectory(),
      api.listFriends()
    ]);
    const authoritativeServerId = me.serverId ?? server.serverId;
    // Cache the owner's name alongside the identity fields from this same response, so the connection
    // list can name a saved server after a person even while it is not the active one.
    const ownerDisplayName = me.isServerOwner
      ? me.user.displayName
      : (me.serverOwner?.displayName ?? server.serverOwnerDisplayName);
    if (
      server.isServerOwner !== me.isServerOwner ||
      server.serverId !== authoritativeServerId ||
      server.serverOwnerDisplayName !== ownerDisplayName
    ) {
      const previous = {
        isServerOwner: server.isServerOwner,
        serverId: server.serverId,
        serverOwnerDisplayName: server.serverOwnerDisplayName
      };
      server.isServerOwner = me.isServerOwner;
      server.serverId = authoritativeServerId;
      server.serverOwnerDisplayName = ownerDisplayName;
      try {
        await this.saveSettings();
      } catch (error) {
        server.isServerOwner = previous.isServerOwner;
        server.serverId = previous.serverId;
        server.serverOwnerDisplayName = previous.serverOwnerDisplayName;
        throw error;
      }
    }
    // Owner-only, and absent until a teammate has actually connected - see advertisedAddressDrift for what
    // it's compared against and why that comparison is the only way to notice a stale Public URL override.
    this.observedClientHost = me.observedClientHost?.host ?? null;
    this.serverOwnerIdentity = me.serverOwner;
    this.storageStatus = { usageBytes: me.storageUsageBytes, maxBytes: me.maxStoredContentBytes };
    this.myTeamRoles = Object.fromEntries(me.teams.map((team) => [team.id, team.role]));
    this.teams = teamsResult.teams;
    this.teamDirectory = directoryResult.teams;
    this.friends = friendsResult.friends;

    const memberVisibleTeamIds = server.isServerOwner ? this.teams.map((team) => team.id) : me.teams.map((team) => team.id);
    const memberEntries = await Promise.all(
      memberVisibleTeamIds.map(async (teamId): Promise<[string, TeamMemberSummary[]]> => [teamId, (await api.listMembers(teamId)).members])
    );
    this.teamMembersByTeam = Object.fromEntries(memberEntries);

    if (options.notify ?? true) {
      new Notice(`Loaded ${this.teams.length} team(s).`);
    }
    this.renderOpenRoomsViews();
  }

  /** True if this device can manage (add/remove members, create invites for) the given team. */
  canManageTeam(team: TeamSummary): boolean {
    const server = this.getActiveServer();
    if (!server) {
      return false;
    }
    return server.isServerOwner || team.ownerUserId === server.userId || this.myTeamRoles[team.id] === "admin";
  }

  canManageRoom(room: RoomSummary): boolean {
    const server = this.getActiveServer();
    return Boolean(server && (server.isServerOwner || room.ownerUserId === server.userId));
  }

  getServerOwnerIdentity(): { id: string; displayName: string } | undefined {
    return this.serverOwnerIdentity;
  }

  canCreateAnyInvite(): boolean {
    const server = this.getActiveServer();
    return Boolean(
      server &&
        (server.isServerOwner || this.visibleRooms.some((room) => this.canManageRoom(room)) || this.teams.some((team) => this.canManageTeam(team)))
    );
  }

  /** Only the server owner or the team's creator can delete it (stricter than canManageTeam). */
  canDeleteTeam(team: TeamSummary): boolean {
    const server = this.getActiveServer();
    if (!server) {
      return false;
    }
    return server.isServerOwner || team.ownerUserId === server.userId;
  }

  /** Server owner only. Creates a new permission-group team on the active server. */
  async createTeam(name: string): Promise<void> {
    const server = this.requireActiveServer();
    const result = await this.apiFor(server).createTeam(name);
    await this.refreshTeams({ notify: false });
    new Notice(`Created team ${result.team.name}`);
  }

  /** Owner/team-admin only. Adds an existing friend to a team directly - no invite link needed. */
  async addFriendToTeam(teamId: string, userId: string, role: "member" | "admin" = "member"): Promise<void> {
    const server = this.requireActiveServer();
    await this.apiFor(server).addTeamMember(teamId, userId, role);
    await this.refreshTeams({ notify: false });
    new Notice("Added to team.");
  }

  /** Owner/team-admin only. Removes a member from a team (their user account and other teams are untouched). */
  async removeTeamMember(teamId: string, userId: string): Promise<void> {
    const server = this.requireActiveServer();
    await this.apiFor(server).revokeMember(teamId, userId);
    await this.refreshTeams({ notify: false });
    new Notice("Removed from team.");
    await this.offerToDeleteEmptyTeams([teamId]);
  }

  /** Server owner only. Revokes a friend's user account and all of their devices on this server. */
  async revokeFriend(userId: string): Promise<void> {
    const server = this.requireActiveServer();
    const affectedTeamIds = Object.entries(this.teamMembersByTeam)
      .filter(([, members]) => members.some((member) => member.userId === userId && !member.revokedAt))
      .map(([teamId]) => teamId);
    await this.apiFor(server).revokeFriend(userId);
    await this.refreshTeams({ notify: false });
    new Notice("Friend revoked.");
    await this.offerToDeleteEmptyTeams(affectedTeamIds);
  }

  /** After removing someone from a team (or revoking them entirely), offer to clean up any team that's now left with no active members. */
  private async offerToDeleteEmptyTeams(teamIds: string[]): Promise<void> {
    for (const teamId of teamIds) {
      const team = this.teams.find((candidate) => candidate.id === teamId);
      const activeMembers = this.teamMembersByTeam[teamId]?.filter((member) => !member.revokedAt) ?? [];
      if (team && activeMembers.length === 0 && this.canDeleteTeam(team)) {
        if (await confirmModal(this.app, "Delete team", `Team "${team.name}" now has no members left. Delete it too?`, "Delete team")) {
          await this.deleteTeam(teamId);
        }
      }
    }
  }

  async createRoom(input: CreateRoomInput): Promise<RoomSummary> {
    const server = this.requireActiveServer();
    let room: RoomSummary;
    try {
      ({ room } = await this.apiFor(server).createRoom(input));
    } catch (createError) {
      try {
        await this.refreshRooms({ notify: false });
      } catch {
        throw createError;
      }
      const recoveredRoom = this.visibleRooms.find(
        (candidate) =>
          candidate.ownerUserId === server.userId &&
          candidate.name === input.name &&
          candidate.type === input.type &&
          candidate.sourcePath === input.sourcePath &&
          candidate.mountName === input.mountName &&
          candidate.conflictPolicy === (input.conflictPolicy ?? "keep_both") &&
          candidate.capabilities.length === input.capabilities.length &&
          input.capabilities.every((requested) =>
            candidate.capabilities.some(
              (actual) =>
                actual.pluginId === requested.pluginId &&
                actual.displayName === requested.displayName &&
                actual.mode === requested.mode &&
                actual.minVersion === requested.minVersion
            )
          )
      );
      if (!recoveredRoom) {
        throw createError;
      }
      new Notice(`Created room ${input.name}`);
      return recoveredRoom;
    }
    try {
      await this.refreshRooms();
    } catch (error) {
      this.visibleRooms = [
        ...this.visibleRooms.filter((candidate) => candidate.id !== room.id),
        room
      ];
      this.renderOpenRoomsViews();
      new Notice(
        `Created room ${input.name}, but the room list could not refresh: ${userFacingError(
          error,
          "Refresh the room list to load its latest state."
        )}`
      );
      return room;
    }
    new Notice(`Created room ${input.name}`);
    return room;
  }

  async updateRoomSettings(
    roomId: string,
    input: {
      name: string;
      type: "file" | "folder";
      sourcePath: string;
      mountName: string;
      conflictPolicy?: "keep_both" | "owner_wins";
      capabilities: Array<{ pluginId: string; displayName: string; mode: string; minVersion?: string }>;
      crdtEnabled?: boolean;
      blockExecutables?: boolean;
    },
    localMountPath: string
  ): Promise<void> {
    const server = this.requireActiveServer();
    await this.apiFor(server).updateRoom(roomId, input);
    // "Local mount path" is not a supported concept for the room owner (their device always mounts
    // in place at sourcePath, see roomMountPathFor) - never persist an override for it here, so
    // re-opening the modal doesn't show stale data from before this field was hidden for owners.
    const room = this.visibleRooms.find((candidate) => candidate.id === roomId);
    const isOwner = room?.ownerUserId === server.userId;
    if (!isOwner && localMountPath.trim()) {
      this.settings.roomMountPaths[roomId] = localMountPath.trim();
    } else {
      delete this.settings.roomMountPaths[roomId];
    }
    // The modal showed the folder that the room has now, so what comes back is what the user wants.
    if (!isOwner) delete this.settings.mountedRooms[roomId]?.movedFromMountPath;
    await this.saveSettings();
    await this.refreshRooms({ notify: false });
    new Notice(`Updated room ${input.name}`);
  }

  async grantRoomAccess(
    roomId: string,
    input: {
      subjectType: "user" | "team";
      subjectId: string;
      effect: "allow" | "deny";
      preset?: "reader" | "editor" | "blocked";
      permissions?: string[];
      pathPattern: string;
    }
  ): Promise<void> {
    const server = this.requireActiveServer();
    await this.apiFor(server).grantAcl(roomId, input);
    await this.refreshRooms({ notify: false });
    new Notice("Room access updated.");
  }

  async listRoomAcl(roomId: string): Promise<AclRuleSummary[]> {
    const server = this.requireActiveServer();
    return (await this.apiFor(server).listRoomAcl(roomId)).aclRules;
  }

  /** Owners/admins only (enforced server-side). Removes a single access grant from a room. */
  async removeRoomAccess(roomId: string, aclId: string): Promise<void> {
    const server = this.requireActiveServer();
    await this.apiFor(server).removeAcl(roomId, aclId);
    new Notice("Access removed.");
  }

  /** Owners/admins only (enforced server-side). Deletes the room and all of its files/history on the server. */
  async deleteRoom(room: RoomSummary): Promise<void> {
    const server = this.requireActiveServer();
    await this.apiFor(server).deleteRoom(room.id);
    this.visibleRooms = this.visibleRooms.filter((candidate) => candidate.id !== room.id);
    this.roomMountController.dropRoomTracking(room.id);
    await this.saveSettings();
    this.renderOpenRoomsViews();
    new Notice(`Deleted room ${room.name}`);
  }

  /** Server owner or team creator only (enforced server-side). Deletes the team's memberships, invites, and ACL grants - NOT rooms, which are independently owned and outlive the team. */
  async deleteTeam(teamId: string): Promise<void> {
    const server = this.requireActiveServer();
    const team = this.teams.find((candidate) => candidate.id === teamId);
    await this.apiFor(server).deleteTeam(teamId);
    await Promise.all([this.refreshTeams({ notify: false }), this.refreshRooms({ notify: false })]);
    new Notice(`Deleted team ${team?.name ?? teamId}`);
  }

  /**
   * Purely local cleanup - removes a saved server entry without calling the server at all. This
   * is the recovery path for a server whose saved device token no longer works there (see
   * `markServerRevoked`): the server can't be reached to undo anything, so just drop the stale
   * local entry, then set up or join that server again to get a fresh, working identity.
   */
  async forgetServer(serverId: string): Promise<void> {
    const server = this.settings.servers.find((candidate) => candidate.id === serverId);
    if (!server) {
      return;
    }
    const isActive = this.getActiveServer()?.id === server.id;
    if (isActive) await this.retireCrdtSessions();
    this.settings.servers = this.settings.servers.filter((candidate) => candidate.id !== server.id);
    this.serverConnectionManager.forgetRawBinaryCapability(server.id);
    if (this.settings.embeddedServerConnectionId === server.id) {
      this.settings.embeddedServerConnectionId = undefined;
    }
    if (this.settings.activeServerId === server.id) {
      this.settings.activeServerId = undefined;
    }
    // Otherwise these mountedRooms/roomMountPaths entries would sit around forever, tagged to a
    // serverId that no longer matches anything in settings.servers - permanently un-syncable and
    // never surfaced anywhere. Keep the folder history with the local files.
    for (const [roomId, roomState] of Object.entries(this.settings.mountedRooms)) {
      if (roomState.serverId === server.id) {
        this.stopWatchingRoom(roomId);
        this.roomMountController.dropRoomTracking(roomId);
      }
    }
    if (isActive) {
      this.disconnectSyncSocket();
      this.resetSessionState();
    }
    await this.saveSettings();
    if (isActive) {
      await this.connectSyncSocket();
    }
    this.renderOpenRoomsViews();
    new Notice(`Removed ${server.baseUrl} from this device.`);
  }

  async activateServer(serverId: string): Promise<void> {
    const server = this.settings.servers.find((candidate) => candidate.id === serverId);
    if (!server) {
      throw new Error("Server not found.");
    }
    await this.retireCrdtSessions();
    this.settings.activeServerId = serverId;
    this.resetSessionState();
    await this.saveSettings();
    await this.connectSyncSocket();
    await Promise.all([this.refreshRooms({ notify: false }), this.refreshTeams({ notify: false })]).catch((error) => {
      new Notice(userFacingError(error, "Failed to load server"));
    });
    this.renderOpenRoomsViews();
    new Notice(`Using ${server.baseUrl}`);
  }

  async updateServerAddress(serverId: string, address: string): Promise<void> {
    const wasActive = this.getActiveServer()?.id === serverId;
    const updated = await this.serverConnectionManager.updateServerAddress(serverId, address);
    if (wasActive) {
      await this.connectSyncSocket();
      await Promise.all([this.refreshRooms({ notify: false }), this.refreshTeams({ notify: false })]).catch((error) => {
        new Notice(userFacingError(error, "Address updated, but server data could not be refreshed yet"));
      });
    }
    this.renderOpenRoomsViews();
    new Notice(`Server address updated to ${updated.baseUrl}. Existing rooms and access were preserved.`);
  }

  async findServerOnLan(serverId: string): Promise<void> {
    const wasActive = this.getActiveServer()?.id === serverId;
    const updated = await this.serverConnectionManager.findServerOnLan(serverId);
    if (wasActive) {
      await this.connectSyncSocket();
      await Promise.all([this.refreshRooms({ notify: false }), this.refreshTeams({ notify: false })]).catch((error) => {
        new Notice(userFacingError(error, "Server found, but its data could not be refreshed yet"));
      });
    }
    this.renderOpenRoomsViews();
    new Notice(`Found the same server at ${updated.baseUrl}. Existing rooms and access were preserved.`);
  }

  /**
   * Invite acceptance only. A pinned invite carries a verifiable server identity, and the discovery
   * query carries nothing the invitee does not already hold from the link, so when the advertised
   * address does not answer we can find the same server on the LAN and continue without asking. The
   * token is still never exposed to an unverified endpoint: `findInviteServerOnLan` completes a pinned
   * TLS handshake against each candidate and rejects the rest before returning one.
   *
   * Ordinary reconnect deliberately keeps its manual **Find server on LAN** button and never scans -
   * see the LAN discovery design doc.
   */
  private async withInviteLanRecovery<T>(
    pin: PinnedInviteInfo | undefined,
    advertisedBaseUrl: string,
    attempt: (baseUrl: string) => Promise<T>
  ): Promise<T> {
    try {
      return await attempt(advertisedBaseUrl);
    } catch (error) {
      if (!pin || !isTransportFailure(error)) throw error;
      let recovered: string;
      try {
        recovered = await this.serverConnectionManager.findInviteServerOnLan(pin, advertisedBaseUrl);
      } catch {
        // Report the address the user was actually given. A discovery miss says nothing more
        // actionable than the original transport failure already does.
        throw error;
      }
      new Notice(`${advertisedBaseUrl} did not answer. Found the same server at ${recovered} and verified its identity.`);
      return attempt(recovered);
    }
  }

  async refreshRooms(options: { notify?: boolean } = {}): Promise<void> {
    const server = this.requireActiveServer();
    const pushesBefore = this.filePolicyPushCount ?? 0;
    const request = this.roomListRequests = (this.roomListRequests ?? 0) + 1;
    const result = await this.apiFor(server).listRooms();
    // A list from a server this device has since left describes none of its rooms.
    if (!this.isActiveServer(server.id)) return;
    // Answers can arrive out of order. An older one would bring back access rules that no longer hold.
    if (request < (this.newestRoomList ?? 0)) return;
    this.newestRoomList = request;
    this.visibleRooms = result.rooms.map((room) => {
      // A policy pushed while this request was in flight is newer than the list it returns.
      const pushed = this.pushedFilePolicies?.get(room.id);
      const fresh = pushed && pushed.count > pushesBefore
        ? { ...room, blockExecutables: pushed.blockExecutables, blockedFileExtensions: pushed.blockedFileExtensions ?? room.blockedFileExtensions }
        : room;
      return withInstalledCapabilities(this.app, fresh);
    });
    await this.persistRoomFlagsForMountedRooms();
    this.subscribeToReturnedRooms(server.id);
    await this.scanMountedRoomLocalCollisions(server.id);
    if (options.notify ?? true) {
      new Notice(`Loaded ${this.visibleRooms.length} room(s).`);
    }
    this.renderOpenRoomsViews();
    // Now that visibleRooms carries each room's freshest crdtEnabled, re-run the open-pane bind pass:
    // resolveCrdtTarget can only bind a note once its room resolves CRDT-enabled, and at cold restart
    // connectSyncSocket()'s single handleActiveEditorChanged() call runs while visibleRooms is still
    // empty (refreshRooms is fired but not awaited). Without this re-run, an already-open note stays
    // an unbound plain editor - no live Yjs merge - until the user happens to switch panes. This also
    // unbinds a note whose room just flipped CRDT off. No-ops cleanly when nothing is open or no
    // session manager exists yet (syncOpenViews handles both).
    this.handleActiveEditorChanged();
    for (const room of Object.values(this.settings.mountedRooms)) {
      if (!this.roomIsLiveUnder(server.id, room) || !room.pendingCrdtTextPaths?.length) continue;
      if (room.crdtEnabled) this.syncSocket?.refreshRoom(room.roomId);
      else void this.reconcilePendingCrdtText(room.roomId);
    }
  }

  /** The relay refused the subscription of a mounted room while the user had no access to it. */
  private subscribeToReturnedRooms(serverId: string): void {
    for (const room of Object.values(this.settings.mountedRooms)) {
      if (!this.roomIsLiveUnder(serverId, room)) continue;
      if (!this.visibleRooms.some(({ id }) => id === room.roomId)) (this.roomsWithoutAccess ??= new Set()).add(room.roomId);
      else if (this.roomsWithoutAccess?.delete(room.roomId)) this.syncSocket?.refreshRoom(room.roomId);
    }
  }

  /** Persists the latest CRDT mode and push permission for startup routing. */
  private async persistRoomFlagsForMountedRooms(): Promise<void> {
    let changed = false;
    const unblockedRoomIds: string[] = [];
    const tightenedRoomIds: string[] = [];
    for (const room of this.visibleRooms) {
      const roomState = this.settings.mountedRooms[room.id];
      if (!roomState) continue;
      if (roomState.crdtEnabled !== room.crdtEnabled) {
        if (!room.crdtEnabled) await this.leaveLiveEditing(room.id, roomState);
        roomState.crdtEnabled = room.crdtEnabled;
        if (room.crdtEnabled) this.roomCoordinators.get(room.id)?.retryPending({ beforeSnapshot: true });
        changed = true;
      }
      const policy = setRoomFilePolicy(roomState, Boolean(room.blockExecutables), room.blockedFileExtensions);
      if (policy !== "unchanged") changed = true;
      if (policy === "loosened") unblockedRoomIds.push(room.id);
      if (policy === "tightened") tightenedRoomIds.push(room.id);
      const canPushLocalEdits = resolveCanPushLocalEdits(room, roomState);
      const gainedWriteAccess = canPushLocalEdits && !roomState.canPushLocalEdits;
      const writePathsChanged = JSON.stringify(roomState.writePaths) !== JSON.stringify(room.writePaths);
      if (roomState.canPushLocalEdits !== canPushLocalEdits) {
        if (roomState.canPushLocalEdits && !canPushLocalEdits) {
          roomState.canPushLocalEdits = false;
          try {
            this.crdtEditorController.unbindRoom(room.id);
            await this.crdtOperationJournal.drain(room.id);
            await this.keepUnsharedEdits(room.id, roomState, { releaseRenames: true });
          } catch (error) {
            // Another program can hold a file. Still counted as writable, the room gets its copies with the next refresh.
            roomState.canPushLocalEdits = true;
            console.error(`Vault Rooms: could not keep every unshared edit in "${roomState.mountPath}"`, error);
            continue;
          }
        }
        roomState.canPushLocalEdits = canPushLocalEdits;
        changed = true;
      }
      if (writePathsChanged) {
        const previous = roomState.writePaths;
        roomState.writePaths = room.writePaths;
        changed = true;
        if (canPushLocalEdits && !gainedWriteAccess) {
          try {
            await this.keepUnsharedEdits(room.id, roomState, { isLost: (path) => !resolveCanPushLocalEdits(room, roomState, path) });
          } catch (error) {
            roomState.writePaths = previous;
            console.error(`Vault Rooms: could not keep every unshared edit in "${roomState.mountPath}"`, error);
            continue;
          }
        }
      }
      if (canPushLocalEdits && (writePathsChanged || gainedWriteAccess) && !roomState.unmounted) {
        await this.syncEngine.reconcileLocalEdits(roomState);
        this.roomsSearchedForNewFiles.delete(roomState);
        this.roomCoordinators.get(room.id)?.retryPending({ beforeSnapshot: true });
        this.syncSocket?.refreshRoom(room.id);
      }
    }
    if (changed) {
      await this.saveSettings();
    }
    // refreshRooms also reconciles pending Markdown after the local collision scan, even when the policy did not change.
    for (const roomId of unblockedRoomIds) this.resumeUnblockedRoom(roomId);
    // A journal stopped on a type the relay refused can now hold that operation and replay the rest.
    for (const roomId of tightenedRoomIds) this.crdtOperationJournal?.resume(roomId);
  }

  /** Live editing was switched off while this device was offline. Text that only its documents have goes into the files,
   *  and is sent with them. */
  private async leaveLiveEditing(roomId: string, roomState: MountedRoomState): Promise<void> {
    await this.syncEngine.queueUnsentText(roomState);
    this.crdtEditorController.unbindRoom(roomId);
    await this.crdtSessionManager?.disposeRoom(roomId, collisionRecoveryPaths(roomState)).catch((error) => {
      console.error(`Vault Rooms: couldn't retire CRDT state for room ${roomId}`, error);
    });
  }

  /** The user may only view the room, or the files in `isLost`, from now on. Edits that were not shared are kept as copies. */
  private async keepUnsharedEdits(
    roomId: string, roomState: MountedRoomState, { releaseRenames = false, isLost }: { releaseRenames?: boolean; isLost?: (relativePath: string) => boolean } = {}
  ): Promise<void> {
    const device = this.getActiveServer()?.deviceName ?? "this device";
    const kept = await this.syncEngine.keepUnsharedEdits(roomState, device, isLost);
    if (releaseRenames) kept.push(...await this.syncEngine.preserveUnsharedRenames(roomState, device));
    this.syncSocket?.refreshRoom(roomId);
    void this.saveSettings();
    if (kept.length === 0) return;
    new Notice(`Vault Rooms: you can only view ${isLost ? "some files in this room" : "this room"} now. ${keptEditsText(kept)}`, 15000);
  }

  private async flushOldMount(state: MountedRoomState, room: RoomSummary): Promise<void> {
    const server = this.requireActiveServer();
    if (state.pausedForNestedMount || state.serverId !== server.id || !resolveCanPushLocalEdits(room, state)) return;
    await this.syncEngine.reconcileLocalEdits(state);
    await this.syncEngine.queueUnsentText(state);
    // The relay has refused a file with a syncError for good. Its edit stays in the old folder.
    const files = Object.entries(state.files).filter(([path, file]) => !file.syncError && resolveCanPushLocalEdits(room, state, path));
    const dirty = files.filter(([, file]) => file.dirty && !file.localDeleted).map(([path]) => path);
    const deleted = files.filter(([, file]) => file.localDeleted);
    const waitingText = () => state.pendingCrdtTextPaths?.filter((path) => resolveCanPushLocalEdits(room, state, path)) ?? [];
    if (!dirty.length && !deleted.length && !waitingText().length && !state.pendingCrdtOperations?.length) return;
    if (this.syncState !== "connected") throw new Error("The relay is offline.");
    const wasUnmounted = state.unmounted;
    state.unmounted = false;
    try {
      const { files: listed } = await this.apiFor(server).listFiles(state.roomId);
      this.syncSocket?.subscribe(state.roomId);
      const isLive = (path: string) => room.crdtEnabled === true && isCrdtEligiblePath(path);
      // Sent with an older version, the same text would be refused as a conflict.
      for (const file of listed) {
        const tracked = getMountedFileEntry(state, file.relativePath)?.[1];
        if (!file.deleted && file.sha256 !== null && tracked && tracked.serverSha256 !== null && file.version > tracked.serverVersion &&
            [tracked.serverSha256, tracked.sharedSha256, tracked.seenSha256].includes(file.sha256)) {
          tracked.serverVersion = file.version;
          tracked.serverSha256 = file.sha256;
        }
      }
      for (const relativePath of dirty) {
        if (isLive(relativePath)) this.queuePendingCrdtText(state.roomId, relativePath);
        else await this.syncEngine.pushLocalChange(state, relativePath, server.deviceName);
      }
      // Live editing was switched off meanwhile, and an unmounted room has no coordinator that would send this.
      for (const relativePath of waitingText()) {
        if (isLive(relativePath)) continue;
        await this.syncEngine.pushLocalChange(state, relativePath, server.deviceName);
        await this.clearPendingCrdtText(state.roomId, relativePath);
      }
      await this.crdtSessionManager?.handleRoomSnapshot(state.roomId, listed);
      this.crdtSessionManager?.onRoomVerified(state.roomId, []);
      await this.reconcilePendingCrdtText(state.roomId, listed, true);
      this.crdtOperationJournal.markSnapshotReady(state.roomId, this.syncSocket?.supportsCrdtOperationReceipts() ?? false);
      await this.crdtOperationJournal.drain(state.roomId);
      if (waitingText().length || state.pendingCrdtOperations?.length) throw new Error("Some edits did not reconcile.");
      for (const [relativePath, { renamedToRelativePath }] of deleted) {
        if (renamedToRelativePath) {
          if (await this.syncEngine.pushCaseRenameDelete(state, relativePath, renamedToRelativePath, server.deviceName)) {
            await this.syncEngine.pushLocalChange(state, renamedToRelativePath, server.deviceName);
          }
          continue;
        }
        await this.syncEngine.pushLocalDelete(state, relativePath).catch((error) => {
          // A teammate changed it meanwhile, so it stays shared.
          if ((error as { code?: unknown } | null)?.code !== "CRDT_DELETE_TARGET_CHANGED") throw error;
        });
      }
    } finally {
      state.unmounted = wasUnmounted;
    }
  }

  /** Pulls files hidden by the old policy and retries held writes. */
  private resumeUnblockedRoom(roomId: string): void {
    void this.crdtSessionManager?.resumeRoom(roomId).catch((error) => {
      console.error(`Vault Rooms: couldn't resume live notes in room ${roomId}`, error);
    });
    this.roomCoordinators.get(roomId)?.retryPending({ beforeSnapshot: true });
    this.syncSocket?.refreshRoom(roomId);
  }

  /** The relay pushed a saved change to the blocked file types; same effect as the next room refresh. */
  private applyRoomFilePolicy(roomId: string, blockExecutables: boolean, blockedFileExtensions: string[] | undefined): void {
    this.filePolicyPushCount = (this.filePolicyPushCount ?? 0) + 1;
    (this.pushedFilePolicies ??= new Map()).set(roomId, { count: this.filePolicyPushCount, blockExecutables, blockedFileExtensions });
    const visible = this.visibleRooms.find((candidate) => candidate.id === roomId);
    if (visible) {
      visible.blockExecutables = blockExecutables;
      if (blockedFileExtensions) visible.blockedFileExtensions = blockedFileExtensions;
    }
    const roomState = this.settings.mountedRooms[roomId];
    if (!roomState) return;
    const policy = setRoomFilePolicy(roomState, blockExecutables, blockedFileExtensions);
    if (policy === "unchanged") return;
    void this.saveSettings();
    this.renderOpenRoomsViews();
    if (policy === "loosened") this.resumeUnblockedRoom(roomId);
    else this.crdtOperationJournal?.resume(roomId);
  }

  async mountFirstVisibleRoom(): Promise<void> {
    if (this.visibleRooms.length === 0) {
      await this.refreshRooms();
    }
    await this.roomMountController.mountFirstVisibleRoom();
  }

  async mountRoom(room: RoomSummary): Promise<void> {
    await this.roomMountController.mountRoom(room);
  }

  async unmountRoom(roomId: string): Promise<void> {
    await this.roomMountController.unmountRoom(roomId);
  }

  async forgetRoom(roomId: string): Promise<void> {
    await this.roomMountController.forgetRoom(roomId);
  }

  isRoomMounted(roomId: string): boolean {
    return this.roomMountController.isRoomMounted(roomId);
  }

  mountedPathFor(roomId: string): string | undefined {
    return this.roomMountController.mountedPathFor(roomId);
  }

  mountedRoomServerId(roomId: string): string | undefined {
    return this.roomMountController.mountedRoomServerId(roomId);
  }

  listRoomConflicts(roomId: string): Array<{ relativePath: string; conflictRelativePath: string }> {
    return this.roomMountController.listRoomConflicts(roomId);
  }

  async resolveRoomConflict(roomId: string, relativePath: string, conflictRelativePath: string, keep: "mine" | "theirs"): Promise<void> {
    await this.roomMountController.resolveRoomConflict(roomId, relativePath, conflictRelativePath, keep);
  }

  roomMountPathFor(room: RoomSummary): string {
    return this.roomMountController.roomMountPathFor(room);
  }

  openOwnerRecoveryModal(): void {
    new SetupTeamModal(this).open();
  }

  openSetupServerModal(): void {
    const status = this.getServerStatus();
    const recovering = !this.hasOwnServer() && status.running && status.bootstrapped;
    if (recovering) {
      this.openOwnerRecoveryModal();
      return;
    }
    new GuidedOnboardingModal(this).open();
  }

  openCreateRoomModal(): void {
    new CreateRoomModal(this).open();
  }

  openCreateInviteModal(): void {
    new CreateInviteModal(this).open();
  }

  openJoinTeamModal(): void {
    new JoinTeamModal(this).open();
  }

  async listRoomPathCollisions(roomId: string): Promise<PathCollisionGroup[]> {
    return (await this.apiFor(this.requireActiveServer()).listPathCollisions(roomId)).groups;
  }

  listRoomPausedPaths(roomId: string): PausedPathGroup[] {
    const room = this.settings.mountedRooms[roomId];
    return room ? pausedPathModel(room) : [];
  }

  async openPausedPathsModal(roomId: string): Promise<void> {
    const { PausedPathsModal } = await import("./modals/PausedPathsModal.js");
    new PausedPathsModal(this, roomId).open();
  }

  private activeMountedRoomForRecovery(roomId: string): MountedRoomState {
    const room = this.settings.mountedRooms[roomId];
    const server = this.requireActiveServer();
    if (!room || room.unmounted || room.serverId !== server.id) throw new Error("Switch to this room's server and add it to this computer before recovering files.");
    return room;
  }

  async refreshRoomPausedPaths(roomId: string): Promise<void> {
    const room = this.activeMountedRoomForRecovery(roomId);
    await this.syncEngine.listLocalPathCollisions(room);
    await this.saveSettings();
    this.renderOpenRoomsViews();
  }

  private async scanMountedRoomLocalCollisions(serverId: string): Promise<void> {
    if (!this.syncEngine) return;
    let changed = false;
    for (const room of Object.values(this.settings.mountedRooms)) {
      if (room.unmounted || room.serverId !== serverId) continue;
      const before = localCollisionState(room);
      await this.syncEngine.listLocalPathCollisions(room);
      changed ||= before !== localCollisionState(room);
    }
    if (changed) await this.saveSettings();
  }

  async repairLocalRoomPath(roomId: string, exactRelativePath: string, relativePath: string): Promise<void> {
    const room = this.activeMountedRoomForRecovery(roomId);
    const manager = this.crdtSessionManager;
    if (!manager) throw new Error("Local recovery is not ready. Try again after reconnecting.");
    const marker = crdtRenameMarkerKey(roomId, exactRelativePath, relativePath);
    const markers = new Set([marker, crdtRenameMarkerKey(roomId, relativePath, exactRelativePath)]);
    for (const key of markers) this.selfInflictedRenames.add(key);
    try {
      await this.syncEngine.repairLocalPathCollision(room, exactRelativePath, relativePath, {
        preserveCrdt: async (paths) => {
          for (const path of paths) {
            if (path !== exactRelativePath && !path.startsWith(`${exactRelativePath}/`)) continue;
            const destination = relativePath + path.slice(exactRelativePath.length);
            for (const key of [crdtRenameMarkerKey(roomId, path, destination), crdtRenameMarkerKey(roomId, destination, path)]) {
              markers.add(key);
              this.selfInflictedRenames.add(key);
            }
          }
          await manager.preserveLocalPathAliases(roomId, paths);
        },
        persist: () => this.saveSettings()
      });
      await this.refreshRoomPausedPaths(roomId);
      this.syncSocket?.refreshRoom(roomId);
    } catch (error) {
      (room.pathRecoveryErrors ??= {})[portablePathKey(exactRelativePath)] = userFacingError(error, "Local recovery failed. Try again.");
      await this.saveSettings();
      this.renderOpenRoomsViews();
      throw error;
    } finally {
      for (const key of markers) this.selfInflictedRenames.delete(key);
    }
  }

  async abandonRoomPathIntents(roomId: string, key: string): Promise<void> {
    const room = this.activeMountedRoomForRecovery(roomId);
    const manager = this.crdtSessionManager;
    if (!manager) throw new Error("Local recovery is not ready. Try again after reconnecting.");
    try {
      await this.syncEngine.abandonAmbiguousLocalPathIntents(room, key, {
        preserveCrdt: (paths) => manager.preserveLocalPathAliases(roomId, paths),
        persist: () => this.saveSettings()
      });
    } catch (error) {
      (room.pathRecoveryErrors ??= {})[portablePathKey(key)] = userFacingError(error, "Local recovery failed. Try again.");
      await this.saveSettings();
      this.renderOpenRoomsViews();
      throw error;
    }
    await this.refreshRoomPausedPaths(roomId);
    this.syncSocket?.refreshRoom(roomId);
  }

  async retryRoomPathRecovery(roomId: string): Promise<void> {
    await this.refreshRoomPausedPaths(roomId);
    if (!this.syncSocket || this.syncState !== "connected") throw new Error("Reconnect to this server, then retry recovery.");
    this.syncSocket.refreshRoom(roomId);
  }

  async renameRoomFile(roomId: string, input: RenameRoomFileInput): Promise<RenameRoomFileResponse> {
    const server = this.requireActiveServer();
    const result = await this.apiFor(server).renameRoomFile(roomId, input);
    const room = this.settings.mountedRooms[roomId];
    if (room && !room.unmounted && room.serverId === server.id) this.syncSocket?.refreshRoom(roomId);
    return result;
  }

  private notifyInvalidLocalPath(roomId: string, relativePath: string, error: Error): void {
    const key = `${roomId}\0${relativePath}\0${error.message}`;
    const notified = (this.invalidNamesNotified ??= new Set<string>());
    if (notified.has(key)) return;
    notified.add(key);
    new Notice((error as { code?: string }).code === "PATH_COLLISION"
      ? error.message
      : `Vault Rooms: couldn't sync "${relativePath}" - ${userFacingError(error, "Choose a portable file name.")}`);
  }

  openRoomSettingsModal(room: RoomSummary): void {
    new RoomSettingsModal(this, room).open();
  }

  private renderOpenRoomsViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VAULT_ROOMS_VIEW_TYPE)) {
      if (leaf.view instanceof VaultRoomsView) {
        leaf.view.render();
      }
    }
  }

  private stopWatchingRoom(roomId: string): void {
    this.roomWatchers.get(roomId)?.();
    this.roomWatchers.delete(roomId);
    const room = this.settings.mountedRooms[roomId];
    if (room) {
      this.roomsSearchedForNewFiles.delete(room);
      this.roomsWithHeldNewFiles.delete(room);
    }
  }

  private disconnectSyncSocket(): void {
    this.syncSocket?.disconnect();
    this.syncSocket = null;
    this.crdtOperationJournal?.markDisconnected();
  }

  /** Resolves an eligible vault path to a mounted CRDT room. */
  private resolveCrdtTarget(vaultPath: string, includePendingText = false): { roomId: string; relativePath: string } | undefined {
    for (const [roomId, roomState] of Object.entries(this.settings.mountedRooms)) {
      if (roomState.unmounted || (roomState.serverId && roomState.serverId !== this.getActiveServer()?.id)) continue;
      // Resolve CRDT-enablement via the persisted fallback, exactly like the watcher path
      // (watchMountedRoom) does - NOT a raw `visibleRooms.find(...)?.crdtEnabled`. visibleRooms is
      // empty until the session's first refreshRooms() resolves (e.g. right after Obsidian restarts,
      // restoring open panes before the room list has loaded); reading it alone here left every
      // already-open note as an unbound plain CM6 editor for the rest of the session, so live
      // keystrokes went to disk (lossy whole-text reconcile) instead of the shared Y.Doc - no
      // character-level merge. handleActiveEditorChanged() is now also re-run once refreshRooms()
      // resolves (see refreshRooms) so a room whose freshest state flips enablement rebinds too.
      const room = this.visibleRooms.find((candidate) => candidate.id === roomId);
      if (!resolveRoomCrdtEnabled(room, roomState)) continue;
      const relativePath = relativePathWithinMount(vaultPath, roomState.mountPath);
      // A conflict copy is a local-only artifact (see isConflictCopyPath) never known to the server
      // under this relativePath - the watcher path already filters these out before they ever reach
      // isCrdtManagedLocalChange (see relativePathIfWatchable in fileWatcher.ts), but opening one
      // directly in an editor bypasses that filter, so it's repeated here explicitly.
      if (!relativePath || !resolveCanPushLocalEdits(room, roomState, relativePath) || isMountedPathBlocked(roomState, relativePath) || isRoomBlockedFileType(roomState, relativePath) ||
        isConflictCopyPath(relativePath) || !isCrdtEligiblePath(relativePath) || (!includePendingText && this.isCrdtTextPending(roomId, relativePath))) continue;
      return { roomId, relativePath };
    }
    return undefined;
  }

  private openTabsOf(path: string): MarkdownView[] {
    const key = portablePathKey(path);
    return this.app.workspace.getLeavesOfType("markdown").map(({ view }) => view)
      .filter((view): view is MarkdownView => view instanceof MarkdownView && view.file !== null && portablePathKey(view.file.path) === key);
  }

  private fileOfEditor(editor: EditorView): TFile | undefined {
    for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
      if (view instanceof MarkdownView && getCmEditorView(view.editor) === editor) return view.file ?? undefined;
    }
  }

  private async withLockedOpenTabs(path: string, operation: () => Promise<void>): Promise<void> {
    const releases: Array<() => void> = [];
    try {
      for (const view of this.openTabsOf(path)) {
        const editor = getCmEditorView(view.editor);
        if (editor) releases.push(this.crdtEditorController.lockForRecovery(editor));
      }
      await operation();
    } finally {
      for (const release of releases) release();
    }
  }

  private async saveOpenTabs(path: string): Promise<boolean> {
    const read = async () => await this.vaultAdapter.exists(path) ? await this.vaultAdapter.read(path) : undefined;
    let hasSaved = false;
    for (const view of this.openTabsOf(path)) {
      const editor = getCmEditorView(view.editor);
      // What is typed in an attached tab is in the document.
      if (editor && this.crdtEditorController.isAttached(editor)) continue;
      const before = await read();
      await view.save();
      hasSaved ||= await read() !== before;
    }
    return hasSaved;
  }

  /** Files that were added to a room's folder while nothing watched it are shared now, and once per start only: whatever
   *  comes later is reported by the vault. */
  private async shareFilesAddedUnwatched(roomId: string, files: RoomFileListEntry[]): Promise<void> {
    const room = this.settings.mountedRooms[roomId];
    if (!room || room.unmounted || !room.canPushLocalEdits || this.roomsSearchedForNewFiles.has(room)) return;
    this.roomsSearchedForNewFiles.add(room);
    const known = new Set([...files.filter((file) => !file.deleted).map((file) => file.relativePath), ...Object.keys(room.releasedCrdtFiles ?? {})].map(portablePathKey));
    let finished = false;
    const held: string[] = [];
    const coordinator = this.roomCoordinators.get(roomId);
    try {
      const { paths } = await this.roomMountController.findUnsharedFiles(room, known, (path, error) => {
        console.warn(`Vault Rooms: couldn't check new file "${path}" yet`, error);
        held.push(path);
      });
      for (const relativePath of paths) {
        if (this.settings.mountedRooms[roomId] !== room || room.unmounted || !room.canPushLocalEdits) return;
        const isLive = room.crdtEnabled === true && isCrdtEligiblePath(relativePath);
        if (!isNewLocalNote(room, relativePath, isLive && (this.crdtSessionManager?.hasKnownDocument(roomId, relativePath) ?? false))) continue;
        if (isLive) await this.crdtOperationJournal.recordCreate(roomId, relativePath);
        else coordinator?.handleLocalChange("create", relativePath);
      }
      finished = held.length === 0;
    } finally {
      if (!finished) this.roomsSearchedForNewFiles.delete(room);
      else if (this.syncEngine.finishUnwatchedScan(room, files)) await this.saveSettings();
      if (this.roomCoordinators.get(roomId) === coordinator && coordinator && held.length > 0) {
        this.roomsWithHeldNewFiles.add(room);
        for (const path of held) coordinator.retryLater(path);
      } else this.roomsWithHeldNewFiles.delete(room);
    }
  }

  /** Reconciles CRDT bindings for every open Markdown pane. */
  private handleActiveEditorChanged(): void {
    const openViews: Array<{ vaultPath: string; view: EditorView }> = [];
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file) {
        continue;
      }
      const cmView = getCmEditorView(view.editor);
      if (!cmView) {
        continue;
      }
      openViews.push({ vaultPath: view.file.path, view: cmView });
    }
    // A bind that fails is a normal, recoverable outcome (the controller now drops the failed entry so
    // the next reconcile retries), but `void` on its own attaches no rejection handler - the failure
    // would surface as an unhandled promise rejection in Obsidian's console on every reconcile pass
    // instead of one attributable line.
    void this.crdtEditorController.syncOpenViews(openViews).catch((error: unknown) => {
      console.error("Vault Rooms: failed to bind a CRDT editor view", error);
    });
  }

  /**
   * Reports, for the note currently open, exactly which link in the live-editing chain is or isn't in
   * place. Live per-keystroke sync needs *all* of: the room resolving CRDT-enabled, this device being
   * allowed to push, the path being CRDT-eligible, a CM6 `EditorView` reachable from Obsidian's public
   * `Editor` (the undocumented `.cm` accessor - the one link that cannot be unit-tested, see
   * handleActiveEditorChanged), an open CRDT session, and that session being bound to the view. When
   * any single link is missing, edits still sync, but only after Obsidian's own autosave writes the
   * file (~2s of inactivity, or immediately when the editor loses focus) and then through the
   * whole-file/materialize path - which is precisely the "~3s delay, or instant when I click away"
   * symptom reported repeatedly from real hardware. This exists so that symptom can be attributed to a
   * specific broken link in one step instead of another round of guessing.
   */
  private diagnoseLiveEditing(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view?.file;
    if (!view || !file) {
      new Notice("Vault Rooms: open a note first, then run this command again.");
      return;
    }
    const target = this.resolveCrdtTarget(file.path);
    const cmView = getCmEditorView(view.editor);
    const sessionOpen = target ? (this.crdtSessionManager?.isSessionOpen(target.roomId, target.relativePath) ?? false) : false;
    const bound = cmView ? this.crdtEditorController.isBound(cmView) : false;
    // Live cursors share this command for the same reason live editing does: every link looks fine on
    // its own and the feature is simply absent, so "I can't see their caret" needs one reading rather
    // than another round of inference.
    const presence = target ? this.crdtSessionManager?.describePresence(target.roomId, target.relativePath) : undefined;
    // Which mounted room *contains* this path is resolved independently of whether that room has CRDT
    // enabled. Reporting them together (as a first version of this command did) can't distinguish "this
    // note isn't in any mounted room" from "it is, but that room has live editing switched off" - both
    // collapse to a null target, which is exactly the ambiguity that wasted a diagnostic round.
    const containingRoom = Object.entries(this.settings.mountedRooms)
      .filter(([, roomState]) => !roomState.unmounted)
      .map(([roomId, roomState]) => ({ roomId, roomState, prefix: `${roomState.mountPath.replace(/\/+$/, "")}/` }))
      .find(({ prefix }) => file.path.startsWith(prefix));
    const roomState = containingRoom?.roomState;
    const visibleRoom = containingRoom ? this.visibleRooms.find((candidate) => candidate.id === containingRoom.roomId) : undefined;
    const report = {
      file: file.path,
      crdtEligiblePath: isCrdtEligiblePath(file.path),
      // The room this path actually falls under, regardless of its CRDT setting.
      containingRoomId: containingRoom?.roomId ?? null,
      containingRoomName: visibleRoom?.name ?? null,
      containingRoomMountPath: roomState?.mountPath ?? null,
      roomCrdtEnabled: resolveRoomCrdtEnabled(visibleRoom, roomState),
      roomCrdtEnabledPersisted: roomState?.crdtEnabled ?? null,
      roomCrdtEnabledFromServer: visibleRoom?.crdtEnabled ?? null,
      canPushLocalEdits: resolveCanPushLocalEdits(visibleRoom, roomState),
      // Null here while containingRoomId is set means the room was found but excluded - almost always
      // because roomCrdtEnabled is false.
      resolvedRoomId: target?.roomId ?? null,
      relativePath: target?.relativePath ?? null,
      editorViewFound: Boolean(cmView),
      crdtSessionManagerReady: Boolean(this.crdtSessionManager),
      crdtSessionOpen: sessionOpen,
      editorBoundToSession: bound,
      liveEditingActive: Boolean(target) && sessionOpen && bound,
      // presenceTransportReady is false until this session's own CRDT handshake completes (or after a
      // rejection); presencePublished means this device has actually advertised a caret.
      presenceTransportReady: presence?.transportReady ?? null,
      presencePublished: presence?.published ?? null,
      presenceRemotePeers: presence?.remotePeers ?? null,
      presenceRemoteNames: presence?.remoteNames ?? null,
      presenceBoundPanes: presence?.boundPanes ?? null,
      presencePanesWithSelection: presence?.panesWithSelection ?? null,
      mountedRooms: Object.entries(this.settings.mountedRooms).map(([roomId, state]) => ({
        roomId,
        name: this.visibleRooms.find((candidate) => candidate.id === roomId)?.name ?? null,
        mountPath: state.mountPath,
        unmounted: Boolean(state.unmounted),
        crdtEnabled: resolveRoomCrdtEnabled(
          this.visibleRooms.find((candidate) => candidate.id === roomId),
          state
        )
      }))
    };
    console.warn("Vault Rooms: live-editing diagnostics", report);
    // Reported alongside the verdict rather than folded into it: live editing and live cursors fail
    // independently, so collapsing them would reproduce exactly the ambiguity the room/CRDT split above
    // was introduced to remove.
    const cursorNote = !report.liveEditingActive
      ? ""
      : presence === undefined
        ? ""
        : !presence.transportReady
          ? " Cursors are not active yet: this note's CRDT handshake has not completed (or a presence update was rejected)."
          : presence.remotePeers > 0
            ? ` Cursors: ${presence.remotePeers} other editor(s) visible (${presence.remoteNames.join(", ")}).`
            : " Cursors are active, but nobody else has this note open right now.";
    const verdict = report.liveEditingActive
      ? "Live editing IS active for this note."
      : !report.containingRoomId
        ? "This note is not inside any mounted room, so it never syncs at all."
        : !report.roomCrdtEnabled
          ? `Live editing is switched OFF for the room "${report.containingRoomName ?? report.containingRoomId}" - turn on "Live editing (CRDT sync)" in that room's settings.`
          : !target
            ? "This note is in a CRDT-enabled room but was still excluded as a target - check the console details."
            : !report.canPushLocalEdits
          ? "This device can't push to that room yet, so nothing is being sent."
          : !report.editorViewFound
            ? "Obsidian's editor object exposed no CodeMirror view, so the note cannot be bound - this is the one link that depends on Obsidian's internals."
            : !report.crdtSessionOpen
              ? "No CRDT session is open for this note yet."
              : "A session is open but this editor isn't bound to it.";
    new Notice(`Vault Rooms: ${verdict}${cursorNote} Full details are in the developer console.`, 10000);
  }

  /** Reads current on-disk text for CRDT reconciliation - null if the file doesn't exist locally
   *  yet (nothing to reconcile against). */
  private async readCrdtDiskText(roomId: string, relativePath: string): Promise<string | null> {
    const roomState = this.settings.mountedRooms[roomId];
    if (!roomState || isMountedPathBlocked(roomState, relativePath)) return null;
    const path = `${roomState.mountPath.replace(/\/+$/, "")}/${relativePath}`;
    if (!(await this.vaultAdapter.exists(path))) return null;
    return this.vaultAdapter.read(path);
  }

  private isCrdtTextPending(roomId: string, relativePath: string): boolean {
    return this.settings.mountedRooms[roomId]?.pendingCrdtTextPaths?.some((path) => portablePathKey(path) === portablePathKey(relativePath)) ?? false;
  }

  private queuePendingCrdtText(roomId: string, relativePath: string): void {
    const room = this.settings.mountedRooms[roomId];
    if (!room) return;
    const paths = (room.pendingCrdtTextPaths ??= []);
    if (paths.some((path) => portablePathKey(path) === portablePathKey(relativePath))) return;
    paths.push(relativePath);
    void this.saveSettings();
  }

  private setCrdtTextUnsent(roomId: string, relativePath: string, unsent: boolean): void {
    const room = this.settings.mountedRooms[roomId];
    if (!room) return;
    const others = (room.unsentCrdtTextPaths ?? []).filter((path) => portablePathKey(path) !== portablePathKey(relativePath));
    room.unsentCrdtTextPaths = unsent ? [...others, relativePath] : others;
    void this.saveSettings();
  }

  private async clearPendingCrdtText(roomId: string, relativePath: string): Promise<void> {
    const room = this.settings.mountedRooms[roomId];
    if (!room?.pendingCrdtTextPaths?.some((path) => portablePathKey(path) === portablePathKey(relativePath))) return;
    room.pendingCrdtTextPaths = room.pendingCrdtTextPaths.filter((path) => portablePathKey(path) !== portablePathKey(relativePath));
    await this.saveSettings();
  }

  /** Replays cold-start edits only after a snapshot/materialized event has supplied the path's
   *  current epoch. The socket callback that invokes this stays fire-and-forget because the CRDT
   *  handshake needs later frames from that same socket. */
  private async reconcilePendingCrdtText(roomId: string, files: RoomFileListEntry[] = [], complete = false): Promise<void> {
    const room = this.settings.mountedRooms[roomId];
    if (!room || room.unmounted || room.canPushLocalEdits !== true) return;
    for (const relativePath of [...(room.pendingCrdtTextPaths ?? [])]) {
      if (this.settings.mountedRooms[roomId] !== room || room.unmounted ||
          (room.serverId && room.serverId !== this.getActiveServer()?.id)) return;
      if (!resolveCanPushLocalEdits(undefined, room, relativePath) || isMountedPathBlocked(room, relativePath) || isRoomBlockedFileType(room, relativePath)) continue;
      const visible = this.visibleRooms.find((candidate) => candidate.id === roomId);
      if (!resolveRoomCrdtEnabled(visible, room)) {
        if (!complete) {
          this.syncSocket?.requestSnapshot(roomId);
          return;
        }
        const coordinator = this.roomCoordinators.get(roomId);
        if (!coordinator) return;
        coordinator.handleLocalChange("modify", relativePath);
        await this.clearPendingCrdtText(roomId, relativePath);
        continue;
      }
      if (!await this.syncEngine.canOpenPendingText(room, relativePath, files, complete)) continue;
      const manager = this.crdtSessionManager;
      if (!manager) return;
      try {
        const session = await manager.ensureSession(roomId, relativePath, { brandNewNote: false });
        // Retired before it synced: the relay may not have this text, so the note stays queued.
        if (await session.initialSync === false) continue;
        if (this.crdtSessionManager !== manager || this.settings.mountedRooms[roomId] !== room || room.unmounted) return;
        // A teammate may have renamed the note while it synced.
        await this.clearPendingCrdtText(roomId, session.relativePath);
        this.handleActiveEditorChanged();
      } catch (error) {
        console.error(`Vault Rooms: failed to reconcile offline CRDT edit for "${relativePath}"`, error);
      }
    }
  }

  /** Materializes a CRDT doc's text to disk for a room's file that isn't currently bound to an open
   *  editor (coexistence: an unopened CRDT file's on-disk copy still needs to stay current). */
  private async writeCrdtDiskText(roomId: string, relativePath: string, text: string): Promise<void> {
    const roomState = this.settings.mountedRooms[roomId];
    if (!roomState || isMountedPathBlocked(roomState, relativePath)) return;
    const path = `${roomState.mountPath.replace(/\/+$/, "")}/${relativePath}`;
    await this.vaultAdapter.write(path, text);
  }

  /** Moves a room's vault file to match a `remote_crdt_rename` from another device (fourth
   *  hardware-testing round, 2026-07-23) - see CrdtSessionManagerDeps.renameDiskFile's doc comment.
   *  A no-op if the room is no longer mounted; `vaultAdapter.rename` itself no-ops if the source
   *  path doesn't exist locally (this device may never have downloaded the file). A file that has the new
   *  name already is kept as a copy that names `copyName`; without that, nothing moves. Returns whether the file moved. */
  private async renameCrdtDiskFile(
    roomId: string, oldRelativePath: string, newRelativePath: string, copyName?: string, isCurrent?: () => boolean
  ): Promise<boolean> {
    const roomState = this.settings.mountedRooms[roomId];
    if (!roomState) return false;
    const mountPath = roomState.mountPath.replace(/\/+$/, "");
    if (!await this.vaultAdapter.exists(`${mountPath}/${oldRelativePath}`) || isCurrent?.() === false) return false;
    if (portablePathKey(oldRelativePath) !== portablePathKey(newRelativePath) && await this.vaultAdapter.exists(`${mountPath}/${newRelativePath}`)) {
      if (copyName === undefined || isCurrent?.() === false) return false;
      await this.syncEngine.keepFileInTheWay(roomState, newRelativePath, copyName);
    }
    // Mark this as the plugin's own move before performing it: Obsidian fires an ordinary vault
    // "rename" event for it, which the watcher would otherwise treat as a user-initiated rename and
    // push back as a crdt_rename - an echo the server can only reject (it already holds the document
    // at the new path), and one that fed the unbounded rename/announce loop. See the suppression
    // check in watchMountedRoom's callback.
    const marker = crdtRenameMarkerKey(roomId, oldRelativePath, newRelativePath);
    this.selfInflictedRenames.add(marker);
    let moved = false;
    try {
      moved = await this.vaultAdapter.rename(`${mountPath}/${oldRelativePath}`, `${mountPath}/${newRelativePath}`, isCurrent);
    } finally {
      // A mark left behind would hide the user's own rename between these names later.
      if (!moved) this.selfInflictedRenames.delete(marker);
    }
    return moved;
  }

  /** Deletes the document an acknowledged operation produced, checked against its receipt. When the
   * relay cannot prove that document is still at the path, it throws JournalDeleteHeldError so the
   * journal keeps the entry: an unchecked delete could remove a teammate's replacement note. */
  private async queueJournalResolvedDelete(roomId: string, relativePath: string, operationId: string): Promise<void> {
    const room = this.settings.mountedRooms[roomId];
    const server = this.getActiveServer();
    if (!room || !server || room.serverId !== server.id || !this.roomCoordinators.has(roomId)) {
      throw new Error("The room is not active, so its resolved delete could not be queued.");
    }
    const entry = getMountedFileEntry(room, relativePath);
    const settle = async (deleted?: Awaited<ReturnType<RelayApiClient["deleteJournalFile"]>>) => {
      await this.crdtSessionManager?.forgetLocalDelete(roomId, relativePath);
      if (getMountedFileEntry(room, relativePath)?.[1] !== entry?.[1]) return;
      const trackedPath = entry?.[0] ?? relativePath;
      if (deleted?.deletedSha256) {
        room.files[trackedPath] = { serverVersion: deleted.version, serverSha256: null, localSha256: null, deletedSha256: deleted.deletedSha256, dirty: false };
      } else if (entry) {
        delete room.files[trackedPath];
      }
    };
    // The note came back on this computer, so it is no longer a delete. A file that waits in the journal for this name
    // is another note.
    const key = portablePathKey(relativePath);
    const taken = room.pendingCrdtOperations?.some((operation) =>
      operation.operationId !== operationId && !operation.deleteAfterAck && portablePathKey(operation.relativePath) === key);
    if (!taken && await this.vaultAdapter.exists(mountedPath(room, relativePath))) return;

    const keepEditedNote = async () => {
      await settle();
      this.syncSocket?.requestSnapshot(roomId);
      new Notice(`Vault Rooms: "${relativePath}" is still shared because a teammate changed it before the delete was confirmed.`, 15000);
    };
    const api = this.apiFor(server);
    let deleted: Awaited<ReturnType<RelayApiClient["deleteJournalFile"]>> | undefined;
    for (let attempt = 1; ; attempt++) {
      try {
        // The relay compares the receipt's document before the version. Live edits move the version
        // without updating room.files, so read it each time. The read also settles a held delete
        // whose note a teammate already removed, even on a relay that cannot guard the delete.
        const { version, sha256 } = await api.readFile(roomId, relativePath);
        if (!this.syncSocket?.supportsGuardedJournalDeletes()) throw new JournalDeleteHeldError("relay-upgrade");
        const operation = room.pendingCrdtOperations?.find((candidate) => candidate.operationId === operationId);
        const expectedHashes = operation?.deleteExpectedHashes;
        const allowed = expectedHashes && [...new Set(operation.kind === "create"
          ? [...expectedHashes, await VaultSyncEngine.sha256("")]
          : expectedHashes)];
        const checksContent = this.syncSocket.supportsGuardedCrdtContentDeletes();
        if (allowed && (!allowed.length || (!checksContent && !allowed.includes(sha256)))) return keepEditedNote();
        deleted = checksContent && allowed
          ? await api.deleteJournalFile(roomId, relativePath, version, operationId, allowed)
          : await api.deleteJournalFile(roomId, relativePath, version, operationId);
        break;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "VERSION_CONFLICT" && attempt < 3) continue;
        if (code === "CRDT_RECEIPT_UNVERIFIABLE" || code === "CRDT_OPERATION_DEVICE_MISMATCH") throw new JournalDeleteHeldError("unverifiable");
        if (code === "CRDT_DELETE_TARGET_CHANGED") return keepEditedNote();
        // Gone, or the receipt's document left this path: whatever is there now is not ours to delete.
        if (code !== "NOT_FOUND" && code !== "FILE_DELETED" && code !== "CRDT_STALE_EPOCH") throw error;
        break;
      }
    }
    await settle(deleted);
  }

  private notifySharedPathKept(roomId: string, relativePath: string, movedTo: string): void {
    new Notice(
      `Vault Rooms: "${relativePath}" is still shared in this room. You moved it to "${movedTo}", a file type this room doesn't share, so that copy stays on this computer only. "${relativePath}" will download here again - delete it if the room should no longer have it.`,
      15000
    );
    this.syncSocket?.refreshRoom(roomId);
  }

  /** `movedAway`: the user may change the old name, but not the new one. Otherwise it is the other way round. */
  private async keepMovedFileShared(roomId: string, relativePath: string, movedTo: string, movedAway: boolean): Promise<void> {
    const room = this.settings.mountedRooms[roomId];
    if (!room) return;
    let source = relativePath;
    try {
      if (resolveRoomCrdtEnabled(this.visibleRooms.find((candidate) => candidate.id === roomId), room) && isCrdtEligiblePath(relativePath)) {
        const disposition = await this.crdtOperationJournal.recordDelete(roomId, relativePath);
        await this.clearPendingCrdtText(roomId, relativePath);
        if (disposition.handled) return;
        source = disposition.relativePath;
      }
      if (!getMountedFileEntry(room, source)?.[1].serverSha256) return;
      await this.keepJournalSourceShared(roomId, source);
    } catch (error) {
      console.error(`Vault Rooms: failed to keep "${source}" shared after it was moved`, error);
      return;
    } finally {
      this.crdtOperationJournal.deleteSettled(roomId, source);
    }
    new Notice(movedAway
      ? `Vault Rooms: you can only view files at "${movedTo}" in this room, so the copy you moved there stays on this computer only. "${source}" is still shared and will download here again.`
      : `Vault Rooms: you can only view "${source}" in this room, so it is still shared and will download here again. The copy you moved to "${movedTo}" is shared as a new file.`, 15000);
    this.syncSocket?.refreshRoom(roomId);
  }

  /** An unsent rename into a type the room refuses never reached the relay, so nothing proves the
   * shared source is still the moved note. Untracking it makes the next snapshot download it again
   * instead of reading the missing file as a delete. */
  private async keepJournalSourceShared(roomId: string, relativePath: string): Promise<void> {
    const room = this.settings.mountedRooms[roomId];
    if (!room) return;
    await this.crdtSessionManager?.forgetLocalDelete(roomId, relativePath);
    const entry = getMountedFileEntry(room, relativePath);
    if (entry) delete room.files[entry[0]];
    await this.saveSettings();
  }

  private async convertJournalOperationToCas(
    roomId: string,
    operation: PendingCrdtOperation,
    outcome: { committed: boolean; relativePath: string },
    isCurrent?: () => boolean
  ): Promise<boolean> {
    const room = this.settings.mountedRooms[roomId];
    const server = this.getActiveServer();
    const coordinator = this.roomCoordinators.get(roomId);
    if (!room || !server || room.serverId !== server.id || !coordinator) {
      throw new Error("The room is not active, so its offline operation could not move to normal file sync.");
    }

    const trackServerFile = async (relativePath: string): Promise<boolean> => {
      try {
        const current = await this.apiFor(server).readFile(roomId, relativePath);
        if (isCurrent?.() === false) return false;
        const sourcePath = operation.kind === "rename" ? operation.oldRelativePath : operation.relativePath;
        const source = getMountedFileEntry(room, sourcePath)?.[1];
        const destination = getMountedFileEntry(room, relativePath)?.[1];
        const path = mountedPath(room, relativePath);
        if (await this.vaultAdapter.exists(path)) {
          const local = await this.vaultAdapter.read(path);
          const hash = await VaultSyncEngine.sha256(local);
          const known = [source, destination].some((state) => state &&
            [state.serverSha256, state.seenSha256, state.sharedSha256].includes(current.sha256));
          if (hash !== current.sha256 && !known && current.sha256 !== await VaultSyncEngine.sha256("")) {
            await this.syncEngine.applyRemoteChange(room, current, server.deviceName, true);
            return false;
          }
        }
        room.files[getMountedFileEntry(room, relativePath)?.[0] ?? relativePath] = {
          serverVersion: current.version,
          ...(current.fileIdentity && { fileIdentity: current.fileIdentity }),
          serverSha256: current.sha256,
          localSha256: null,
          dirty: false
        };
        return true;
      } catch (error) {
        if ((error as { code?: unknown }).code === "NOT_FOUND") return false;
        throw error;
      }
    };

    if (outcome.committed) {
      // The file of a deleted note is gone. One that has its name by now is another file, and stays.
      if (!operation.deleteAfterAck && outcome.relativePath !== operation.relativePath) {
        if (await this.renameCrdtDiskFile(roomId, operation.relativePath, outcome.relativePath, undefined, isCurrent)) {
          new Notice(
            `Vault Rooms: "${operation.relativePath}" already exists in this room - your note was saved as "${outcome.relativePath}".`
          );
        } else if (isCurrent?.() === false) {
          return false;
        } else if (await this.vaultAdapter.exists(mountedPath(room, operation.relativePath))) {
          // Another file has that name here, and is sent under it below. The note's own one goes on as a new file.
          coordinator.handleLocalChange("create", operation.relativePath);
        }
      }
      if (operation.deleteAfterAck) {
        await this.queueJournalResolvedDelete(roomId, outcome.relativePath, operation.operationId);
      } else if (await trackServerFile(outcome.relativePath)) {
        coordinator.handleLocalChange("modify", outcome.relativePath);
      }
      if (operation.kind === "rename" && portablePathKey(operation.oldRelativePath) !== portablePathKey(outcome.relativePath)) {
        const oldEntry = getMountedFileEntry(room, operation.oldRelativePath);
        if (oldEntry) delete room.files[oldEntry[0]];
      }
    } else if (operation.deleteAfterAck) {
      // Only the local baseline can authorize this delete. Reading the old name now may find another note.
      if (operation.kind === "rename" && getMountedFileEntry(room, operation.oldRelativePath)?.[1].serverSha256) {
        await this.crdtSessionManager?.forgetLocalDelete(roomId, operation.oldRelativePath);
        coordinator.handleLocalChange("delete", operation.oldRelativePath);
      }
    } else {
      if (operation.kind === "rename" && getMountedFileEntry(room, operation.oldRelativePath)?.[1].serverSha256) {
        coordinator.handleLocalChange("delete", operation.oldRelativePath, { renamedToRelativePath: outcome.relativePath });
      }
      coordinator.handleLocalChange("create", outcome.relativePath, operation.kind === "rename" ? { renamedFromRelativePath: operation.oldRelativePath } : undefined);
    }
    await this.saveSettings();
    return true;
  }

  private resetSessionState(): void {
    // Scoped to the active server: leaving it stale would compare another server's observation against this
    // device's own hosted LAN URL and warn about drift that doesn't exist.
    this.observedClientHost = null;
    this.serverOwnerIdentity = undefined;
    this.storageStatus = undefined;
    this.visibleRooms = [];
    this.teams = [];
    this.teamDirectory = [];
    this.friends = [];
    this.myTeamRoles = {};
    this.teamMembersByTeam = {};
  }

  private roomIsLiveUnder(serverId: string, roomState: MountedRoomState): boolean {
    return roomState.serverId === serverId;
  }

  private watchMountedRoom(roomId: string): void {
    const roomState = this.settings.mountedRooms[roomId];
    const server = this.getActiveServer();
    if (!roomState || roomState.unmounted || !server) {
      return;
    }
    // A room mounted while a *different* server was active must not be watched now: pushLocalChange
    // below always goes through the currently-active server's API client, so watching it here would
    // silently try to push this room's edits to the wrong server (guaranteed to fail - that server
    // has never heard of this roomId). It stays un-watched (edits queue up unsynced on disk, same as
    // if Obsidian were closed) until its own server is reactivated and it's re-mounted/reconnected.
    if (!this.roomIsLiveUnder(server.id, roomState)) {
      return;
    }
    if (this.roomWatchers.has(roomId)) {
      return;
    }
    // Debounces rapid edits per path and serializes pushes per path (chains onto any push still in
    // flight), so a fast-autosaving file doesn't fire overlapping pushes that spuriously
    // version-conflict with themselves - see RoomPushCoordinator's doc comment. It also marks
    // files dirty/pending-delete synchronously (before the debounce timer starts) so a mid-debounce
    // restart doesn't lose track of unsynced local work, and exposes retryPending() for
    // connectSyncSocket()'s onStateChange to re-drive anything still unsynced once reconnected.
    const coordinator = new RoomPushCoordinator({
      room: roomState,
      syncEngine: this.syncEngine,
      deviceName: server.deviceName,
      onPersist: () => {
        void this.saveSettings();
      },
      onError: (relativePath, error) => {
        // Without this, a rejected push (unsupported file type, size limit, stale permissions,
        // etc.) vanished silently - the file just never showed up for teammates with no
        // indication anything went wrong.
        if ((error as { code?: unknown })?.code === "INVALID_PATH") {
          this.notifyInvalidLocalPath(roomId, relativePath, error instanceof Error ? error : new Error(String(error)));
          return;
        }
        if ((error as { code?: unknown })?.code === "PATH_COLLISION") {
          this.notifyInvalidLocalPath(roomId, relativePath, error instanceof Error ? error : new Error(String(error)));
          return;
        }
        if ((error as { code?: unknown } | null)?.code === "CRDT_DELETE_TARGET_CHANGED") {
          this.syncSocket?.refreshRoom(roomId);
        }
        if ((error as { code?: unknown } | null)?.code === "FILE_DELETED") {
          // The snapshot applies the teammate's delete and keeps this edit as a conflict copy.
          this.syncSocket?.refreshRoom(roomId);
          return;
        }
        if ((error as { code?: unknown } | null)?.code === "CRDT_WRITE_UNSUPPORTED") {
          // Live editing was switched on meanwhile. The refreshed room sends the note that way.
          void this.refreshRooms({ notify: false }).catch(() => undefined);
          return;
        }
        if ((error as { code?: unknown } | null)?.code === "DELETE_NEEDS_RELAY_UPGRADE") {
          // Without a connection, nothing is known about the relay. The delete is sent after the next snapshot.
          if (this.syncState !== "connected") return;
          // Retried after every room snapshot; it goes through once the relay reports guarded deletes.
          const key = `${roomId}\0${portablePathKey(relativePath)}`;
          const reported = (this.deletesAwaitingRelayUpgrade ??= new Set());
          if (reported.has(key)) return;
          reported.add(key);
          new Notice(`Vault Rooms: "${relativePath}" is still shared in this room. You deleted it here, but this server is too old to confirm the delete targets your note, so it waits until the server is upgraded.`, 15000);
          return;
        }
        console.error(`Vault Rooms: failed to sync "${relativePath}"`, error);
        new Notice(`Vault Rooms: couldn't sync "${relativePath}" - ${userFacingError(error, "the server rejected the change.")}`);
      },
      onDeleted: (relativePath) => {
        this.crdtSessionManager?.forgetKnownDocument(roomId, relativePath);
        this.crdtOperationJournal.noteRemoteDelete(roomId, relativePath);
      },
      onNewLiveNote: (relativePath) => {
        // The queued create shares the note with its text.
        void this.crdtOperationJournal.recordCreate(roomId, relativePath).then(() => this.clearPendingCrdtText(roomId, relativePath)).catch((error) => {
          console.error(`Vault Rooms: couldn't journal CRDT create for "${relativePath}"`, error);
        });
      },
      debounceMs: this.settings.debounceMs,
      isStillMounted: () => this.settings.mountedRooms[roomId] === roomState && !roomState.unmounted,
      isConnected: () => this.syncState === "connected",
      onRetry: () => {
        this.crdtOperationJournal.resume(roomId);
        if (roomState.pendingCrdtTextPaths?.length || this.roomsWithHeldNewFiles.has(roomState)) this.syncSocket?.requestSnapshot(roomId);
      }
    });
    // Deletes of live notes that are being recorded.
    const recordingDeletes = new Map<string, Promise<void>>();
    const unsubscribe = registerMountedRoomWatcher(
      this.vaultAdapter,
      roomState,
      afterRecordedDelete(recordingDeletes, (event, relativePath, renameHint) => {
        if (this.settings.mountedRooms[roomId] !== roomState || roomState.unmounted) {
          return;
        }
        // registerMountedRoomWatcher already translates "rename" into a synthetic delete-old +
        // create-new pair (see classifyRenameEvent), so event.type here is always "create" |
        // "modify" | "delete". A rename fully inside the room additionally carries renameHint on
        // each of the two calls (see fileWatcher.ts's RenameHint doc comment).
        const changeType = event.type as "create" | "modify" | "delete";
        // Consume both halves of our own file/folder renames before notices or journaling.
        if (renameHint && "renamedToRelativePath" in renameHint &&
          this.selfInflictedRenames.has(crdtRenameMarkerKey(roomId, relativePath, renameHint.renamedToRelativePath))) return;
        if (renameHint && "renamedFromRelativePath" in renameHint &&
          this.selfInflictedRenames.delete(crdtRenameMarkerKey(roomId, renameHint.renamedFromRelativePath, relativePath))) return;
        if (changeType === "create" || renameHint) {
          const before = localCollisionState(roomState);
          try {
            this.syncEngine.scanLocalPathCollisions(roomState);
          } catch (error) {
            const key = portablePathKey(relativePath);
            roomState.pathRecoveryKeys = [...new Set([...(roomState.pathRecoveryKeys ?? []), key])];
            (roomState.pathRecoveryErrors ??= {})[key] = userFacingError(error, "Local file names could not be checked. Retry recovery.");
            void this.saveSettings();
            this.renderOpenRoomsViews();
            this.notifyInvalidLocalPath(roomId, relativePath, error instanceof Error ? error : new Error(String(error)));
            return;
          }
          if (before !== localCollisionState(roomState)) {
            void this.saveSettings();
            this.renderOpenRoomsViews();
          }
        }
        if (coordinator.notifyBlockedPath(relativePath)) return;
        if (renameHint) {
          const otherPath = "renamedToRelativePath" in renameHint ? renameHint.renamedToRelativePath : renameHint.renamedFromRelativePath;
          if (coordinator.notifyBlockedPath(otherPath)) return;
        }
        // Use persisted CRDT mode until the first room refresh completes.
        const crdtEnabled = resolveRoomCrdtEnabled(this.visibleRooms.find((candidate) => candidate.id === roomId), roomState);
        // Third-hardware-testing-round item 1's invariant, resolved early here too (not just at its
        // original call site below) so the rename short-circuit can honor "a room this device can't
        // push to must be a complete no-op" the same way the legacy CAS lane already does.
        const visibleRoom = this.visibleRooms.find((candidate) => candidate.id === roomId);
        const canPushLocalEdits = resolveCanPushLocalEdits(visibleRoom, roomState, relativePath);
        const otherPath = renameHint && ("renamedToRelativePath" in renameHint ? renameHint.renamedToRelativePath : renameHint.renamedFromRelativePath);
        if (otherPath && resolveCanPushLocalEdits(visibleRoom, roomState, otherPath) !== canPushLocalEdits) {
          // Moved between a folder that the user may change and one that they may only view. The relay would refuse it as
          // one rename. The old name stays shared, and the new one counts as a new file where the user may add files.
          if (changeType === "delete") return void this.keepMovedFileShared(roomId, relativePath, otherPath, canPushLocalEdits);
          renameHint = undefined;
        } else if (otherPath && !canPushLocalEdits) return;

        // A file type this room refuses never enters the CRDT lane (its journal would replay a refused create
        // ahead of every other note). A rename across that line is two independent halves: the shared side is a
        // plain create or delete below, the refused side stays on this computer through the coordinator.
        let movedIntoBlockedType: string | undefined;
        if (renameHint && isRoomBlockedFileType(roomState,
          "renamedToRelativePath" in renameHint ? renameHint.renamedToRelativePath : renameHint.renamedFromRelativePath)) {
          if ("renamedToRelativePath" in renameHint) movedIntoBlockedType = renameHint.renamedToRelativePath;
          renameHint = undefined;
        }
        if (isRoomBlockedFileType(roomState, relativePath)) {
          if (!canPushLocalEdits) return;
          coordinator.handleLocalChange(changeType, relativePath);
          // A held delete retires the note's live document like any other delete, so a teammate's edit
          // cannot write the note back before the delete reaches the relay once the type is unblocked.
          if (changeType === "delete" && crdtEnabled && isCrdtEligiblePath(relativePath) &&
            getMountedFileEntry(roomState, relativePath)?.[1].localDeleted) {
            void this.crdtSessionManager?.forgetLocalDelete(roomId, relativePath).catch((error) => {
              console.error(`Vault Rooms: couldn't retire the live document of "${relativePath}"`, error);
            });
          }
          return;
        }

        // Fourth hardware-testing round, 2026-07-23: a rename fully inside a CRDT-enabled room,
        // with both the old and new paths CRDT-eligible, is sent as one atomic crdt_rename instead
        // of falling through to the delete-old+create-new handling below - preserves the file's
        // id/epoch/history, and (unlike that translation) never tears down or re-seeds a live-bound
        // editor's session. Handled entirely on the "delete" half of the pair; the paired "create"
        // half is then a pure no-op (see the second branch just below), since renameSession already
        // establishes the session under the new path.
        // BOTH halves of a CRDT rename are recognized regardless of canPushLocalEdits (unlike the
        // create/modify path below): if this device can't push *yet* - notably the brief startup
        // window before refreshRooms() resolves, where canPushLocalEdits falls back to false while
        // crdtEnabled falls back to a persisted true - the rename becomes a complete no-op instead of
        // falling through to the create branch below. Without this, that window forked a brand-new
        // crdt_create at the NEW path while the old file still existed server-side, so a teammate saw
        // an unrelated new file appear (and the old one never went away) - the "rename produced a
        // duplicate" hardware bug (fifth round, 2026-07-24). The edit is safe on disk and reconciles
        // once canPushLocalEdits resolves true.
        if (canPushLocalEdits && crdtEnabled) {
          const newPath = renameHint && "renamedToRelativePath" in renameHint ? renameHint.renamedToRelativePath :
            changeType !== "delete" && !getMountedFileEntry(roomState, relativePath)?.[1].serverSha256 ? relativePath : undefined;
          const error = newPath ? localPortablePathError(newPath) : undefined;
          if (error) { this.notifyInvalidLocalPath(roomId, newPath!, error); return; }
        }

        if (
          changeType === "delete" &&
          crdtEnabled &&
          renameHint &&
          "renamedToRelativePath" in renameHint &&
          isCrdtEligiblePath(relativePath) &&
          isCrdtEligiblePath(renameHint.renamedToRelativePath)
        ) {
          if (canPushLocalEdits) {
            const newRelativePath = renameHint.renamedToRelativePath;
            void this.crdtOperationJournal
              .recordRename(roomId, relativePath, newRelativePath)
              .then(() => this.clearPendingCrdtText(roomId, relativePath))
              .catch((error) => {
                console.error(`Vault Rooms: couldn't journal rename "${relativePath}" to "${newRelativePath}"`, error);
              });
          }
          return;
        }
        if (
          changeType === "create" &&
          crdtEnabled &&
          renameHint &&
          "renamedFromRelativePath" in renameHint &&
          isCrdtEligiblePath(relativePath) &&
          isCrdtEligiblePath(renameHint.renamedFromRelativePath)
        ) {
          // Tail half of the same rename - the "delete" half above owns it (or intentionally no-op'd
          // it when this device can't push). It is NEVER an independent crdt_create, which is exactly
          // what used to fork the duplicate file when the delete half was skipped for canPushLocalEdits.
          return;
        }

        // A CRDT-managed create/modify opens/ensures the session - but ONLY when this device can
        // actually push. ensureSession allocates a fresh epoch via crdt_create the first time this
        // device sees a path, which is itself a server-side write; running it for a room this device
        // can't (yet) push to is what let the rename fork slip through here. Deferring is safe: the
        // edit is on disk, and the editor-binding pass (or the next event once canPushLocalEdits
        // resolves true) opens the session then. Same "unknown/stale state must never risk a push"
        // invariant the CAS lane already enforces below (third-hardware-testing-round item 1).
        if (canPushLocalEdits && isCrdtManagedLocalChange({ crdtEnabled }, changeType, relativePath)) {
          // A teammate's note arrives with its epoch registered before the disk write, and Obsidian reports that
          // write as a create before the file is tracked. Journaling it would crdt_create a second, suffixed note.
          if (changeType === "create" &&
            isNewLocalNote(roomState, relativePath, this.crdtSessionManager?.hasKnownDocument(roomId, relativePath) ?? false)) {
            const canBeRestored = canBeRestoredNote(roomState, relativePath);
            void this.crdtOperationJournal.recordCreate(roomId, relativePath).then(async () => {
              if (!canBeRestored || !await this.syncEngine.keepRestoredNote(roomState, relativePath,
                () => this.crdtOperationJournal.withdrawCreate(roomId, relativePath))) return;
              // What was saved meanwhile was left to the queued create.
              this.queuePendingCrdtText(roomId, relativePath);
              await this.saveSettings();
              this.syncSocket?.requestSnapshot(roomId);
            }).catch((error) => {
              console.error(`Vault Rooms: couldn't journal CRDT create for "${relativePath}"`, error);
            });
            return;
          }
          if (this.crdtOperationJournal.isPathProtected(roomId, relativePath)) {
            return;
          }
          const manager = this.crdtSessionManager;
          if (!manager?.isSessionOpen(roomId, relativePath)) {
            this.queuePendingCrdtText(roomId, relativePath);
          }
          // Only the next snapshot tells whether a teammate has deleted or renamed the note. Opened now, it would be
          // made again, without its text.
          if (sharedNoteIdentity(roomState, relativePath) && !manager?.hasKnownDocument(roomId, relativePath)) return;
          // Create returned above through the durable journal. This remaining modify path is by
          // definition an existing note and adopts whatever document already holds the path.
          void manager
            ?.ensureSession(roomId, relativePath, { brandNewNote: false })
            .then(async (session) => {
              if (await session.initialSync === false) return;
              await this.clearPendingCrdtText(roomId, relativePath);
              // The bind pass deliberately never creates a document (see ensureSessionIfKnown), so a
              // brand-new note's editor cannot bind until this call has established it - and no Obsidian
              // workspace event fires in between. Re-run the pass here, otherwise a note created in an
              // open editor would stay unbound and keep syncing through the slow whole-file path.
              this.handleActiveEditorChanged();
            })
            .catch((error) => {
              console.error(`Vault Rooms: failed to open CRDT session for "${relativePath}"`, error);
            });
          return;
        }
        // A local delete of a CRDT-eligible path always stays on the CAS lane (see
        // isCrdtManagedLocalChange's doc comment), but the server-side delete still bumps this
        // path's epoch (contract 1.5) - forget the stale local session/known-epoch/persisted-state
        // now, rather than leaving a window where an immediate local recreate at the same path
        // would bind its editor to the old (pre-delete) document until a round trip to the server
        // eventually notices the epoch moved on.
        if (crdtEnabled && changeType === "delete" && isCrdtEligiblePath(relativePath)) {
          const key = portablePathKey(relativePath);
          // A live revision can arrive while the delete is being recorded. It cannot authorize it.
          const evidence = this.crdtOperationJournal.deleteEvidence(roomId, relativePath, (name, identity) =>
            (this.crdtSessionManager?.textsSeenAtDelete(roomId, name, identity) ?? [])
              .map((text) => createHash("sha256").update(text, "utf8").digest("hex")));
          let target = relativePath;
          const recorded = this.crdtOperationJournal.recordDelete(roomId, relativePath, evidence.hashes).then(async (disposition) => {
            if (!disposition.handled) target = disposition.relativePath;
            await this.clearPendingCrdtText(roomId, relativePath);
            if (disposition.handled) return;
            // The relay deletes a live note by name without a version check, and a move leaves no receipt that
            // names the moved note. Whatever holds the old name by the time this reaches the relay stays shared.
            if (movedIntoBlockedType) {
              if (!getMountedFileEntry(roomState, disposition.relativePath)?.[1].serverSha256) return;
              await this.keepJournalSourceShared(roomId, disposition.relativePath);
              this.notifySharedPathKept(roomId, disposition.relativePath, movedIntoBlockedType);
              return;
            }
            if (!canPushLocalEdits) return;
            trackNoteInFile(roomState, disposition.relativePath, this.crdtSessionManager?.noteInFile(roomId, disposition.relativePath));
            const currentIdentity = sharedNoteIdentity(roomState, disposition.relativePath);
            if (evidence.identity && (!currentIdentity || !sameFileIdentity(evidence.identity, currentIdentity))) {
              this.syncSocket?.requestSnapshot(roomId);
              return;
            }
            coordinator.handleLocalChange("delete", disposition.relativePath, undefined, evidence.hashes);
            // The durable delete must survive even if another program holds the old cache file.
            await this.crdtSessionManager?.forgetLocalDelete(roomId, disposition.relativePath);
            if (disposition.nameReleased) this.syncSocket?.requestSnapshot(roomId);
          }).catch((error) => {
            console.error(`Vault Rooms: failed to journal CRDT delete for "${relativePath}"`, error);
          }).finally(() => {
            this.crdtOperationJournal.deleteSettled(roomId, target);
            this.syncSocket?.onQueuedOperationsChanged();
            if (recordingDeletes.get(key) === recorded) recordingDeletes.delete(key);
          });
          recordingDeletes.set(key, recorded);
          return;
        }
        // Third-hardware-testing-round item 1: a room this device can't push to has no legitimate
        // basis to ever treat a local vault change as a real edit worth protecting - the watcher must
        // be a complete no-op for it (never dirty-mark, never attempt a push), same resolver/fallback
        // shape as resolveRoomCrdtEnabled above (canPushLocalEdits itself is now resolved once, near
        // the top of this callback, so the rename short-circuit above can honor the same invariant).
        if (!canPushLocalEdits) {
          return;
        }
        coordinator.handleLocalChange(changeType, relativePath, renameHint);
      }),
      this.app.vault.configDir,
      (mountPath) => this.roomMountController.followMovedFolder(roomId, mountPath),
      () => new Notice(`Vault Rooms: the folder "${roomState.mountPath}" was removed. Deletions inside a shared folder can also remove its files for teammates.`, 15000)
    );
    this.roomCoordinators.set(roomId, coordinator);
    this.roomWatchers.set(roomId, () => {
      unsubscribe();
      coordinator.dispose();
      this.roomCoordinators.delete(roomId);
    });
  }

  /**
   * Rebinds the sync engine's API client to the active server and (re)connects the live
   * WebSocket sync subscription, so remote edits from teammates apply locally without waiting
   * for a manual re-mount. Call this any time the active server changes (setup, join, switch
   * team) - `syncEngine` is otherwise only bound once at onload and would keep pushing to a
   * stale/unauthenticated client. Safe to call repeatedly; it tears down any previous connection.
   *
   * Only one server is ever "active" (connected/syncing) at a time - `syncEngine` and the live
   * WebSocket both point at it exclusively. Rooms mounted under a *different* saved server are
   * left un-watched and unsubscribed (see watchMountedRoom()'s serverId guard) rather than routed
   * through the now-wrong client, so switching servers can never push one server's edits to
   * another. This also means: mounted rooms only actually sync while their own server is active -
   * switch back to a server to resume syncing whatever's mounted under it.
   */
  private async retireCrdtSessions(): Promise<void> {
    const manager = this.crdtSessionManager;
    if (!manager) return;
    try {
      await manager.dispose();
    } catch (error) {
      this.crdtRetirementFailed = true;
      this.disconnectSyncSocket();
      this.syncState = "offline";
      for (const roomId of Array.from(this.roomWatchers.keys())) this.stopWatchingRoom(roomId);
      this.renderOpenRoomsViews();
      console.error("Vault Rooms: document retirement failed; local sync is paused", error);
      throw error;
    }
    this.crdtRetirementFailed = false;
    if (this.crdtSessionManager === manager) this.crdtSessionManager = null;
  }

  private async connectSyncSocket(options: { preserveCrdtSessions?: boolean } = {}): Promise<void> {
    const generation = this.syncConnectGeneration = (this.syncConnectGeneration ?? 0) + 1;
    const server = this.getActiveServer();
    const preserveCrdtSessions = options.preserveCrdtSessions === true && !this.crdtRetirementFailed && server !== undefined && Boolean(this.crdtSessionManager);
    if (!preserveCrdtSessions) {
      await this.retireCrdtSessions();
      if (generation !== this.syncConnectGeneration || server?.id !== this.getActiveServer()?.id) return;
    }
    this.disconnectSyncSocket();
    this.syncState = "offline";
    if (!preserveCrdtSessions) {
      // Every watcher was registered against whichever server was active when it was set up; that
      // binding is about to go stale (syncEngine below is being replaced), so every watcher must be
      // torn down and, for the new active server's own rooms, re-registered below - otherwise a
      // leftover watcher from the old server would push through the new server's client.
      for (const roomId of this.roomWatchers.keys()) this.stopWatchingRoom(roomId);
      // CRDT session state is meaningless once detached from a specific server's rooms/epochs -
      // tear it down alongside syncEngine below, and unbind every editor view live against it (not
      // just the focused one - second-hardware-testing-round item 3).
      this.crdtEditorController.unbindAll();
      this.syncEngine = new VaultSyncEngine(
        this.vaultAdapter,
        server ? this.apiFor(server) : new RelayApiClient("http://127.0.0.1:8787"),
        undefined,
        this.relayDeleteSupport(),
        {
          hasDocument: (roomId, path, epoch) => this.crdtSessionManager?.hasDocument(roomId, path, epoch) ?? Promise.resolve(false),
          flushUnsent: (roomId, path, onCopied) => this.crdtSessionManager?.flushUnsent(roomId, path, onCopied) ?? Promise.resolve(false),
          saveOpenTabs: (path) => this.saveOpenTabs(path),
          withLockedOpenTabs: (path, operation) => this.withLockedOpenTabs(path, operation),
          hasOpenTab: (path) => this.openTabsOf(path).length > 0,
          markUnconfirmed: (roomId) => this.crdtSessionManager?.markUnconfirmed(roomId),
          matchesBaseline: (roomId, path, epoch, text) => this.crdtSessionManager?.matchesDiskBaseline(roomId, path, epoch, text) ?? Promise.resolve(false),
          retireReplacedDocument: async (roomId, path, replacementEpoch, savedEpoch) => {
            const manager = this.crdtSessionManager;
            if (!manager) return;
            await manager.forgetLocalDelete(roomId, path, savedEpoch);
            if (replacementEpoch !== undefined) manager.registerKnownEpoch(roomId, path, replacementEpoch);
          }
        }
      );
    }
    if (!server) {
      this.renderOpenRoomsViews();
      return;
    }
    await this.scanMountedRoomLocalCollisions(server.id);
    if (generation !== this.syncConnectGeneration || server.id !== this.getActiveServer()?.id) return;
    if (!preserveCrdtSessions) {
      this.crdtSessionManager = new CrdtSessionManager({
        send: (message) => this.syncSocket?.sendCrdtMessage(message) ?? false,
        docStore: this.crdtDocStore,
        isRoomCrdtEnabled: (roomId) => {
          const roomState = this.settings.mountedRooms[roomId];
          return Boolean(roomState && !roomState.unmounted) && resolveRoomCrdtEnabled(this.visibleRooms.find((room) => room.id === roomId), roomState);
        },
        isPathBlocked: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          return !room || isMountedPathBlocked(room, relativePath) || isRoomBlockedFileType(room, relativePath);
        },
        preserveRecoveredText: async (roomId, relativePath, text, expectedSha256) => {
          const room = this.settings.mountedRooms[roomId];
          if (room) await this.syncEngine.preserveRecoveredText(room, relativePath, text, expectedSha256, server.deviceName);
        },
        diskBaselineHash: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          return room ? getMountedFileEntry(room, relativePath)?.[1]?.localSha256 ?? undefined : undefined;
        },
        documentFollowsFile: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          return Boolean(room && documentFollowsFile(getMountedFileEntry(room, relativePath)?.[1]));
        },
        documentFileHash: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          return room ? getMountedFileEntry(room, relativePath)?.[1]?.documentFileSha256 : undefined;
        },
        onDocumentSaved: (roomId, relativePath, fileSha256) => {
          const room = this.settings.mountedRooms[roomId];
          if (room && markDocumentSaved(room, relativePath, fileSha256)) void this.saveSettings();
        },
        onTextShared: (roomId, relativePath, sha256, isCertain, isDeleted) => {
          const room = this.settings.mountedRooms[roomId];
          if (room && markTextShared(room, relativePath, sha256, isCertain, isDeleted)) void this.saveSettings();
        },
        isReadOnly: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          return room !== undefined && !resolveCanPushLocalEdits(this.visibleRooms.find((candidate) => candidate.id === roomId), room, relativePath);
        },
        typedAs: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          return room ? getMountedFileEntry(room, relativePath)?.[1].typedAs : undefined;
        },
        onTyped: (roomId, relativePath, clientId) => {
          const room = this.settings.mountedRooms[roomId];
          if (!room || !markTyped(getMountedFileEntry(room, relativePath)?.[1], clientId)) return false;
          void this.saveSettings();
          return true;
        },
        noteIdentity: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          return room ? sharedNoteIdentity(room, relativePath) : undefined;
        },
        renamesAreChecked: () => this.syncSocket?.supportsGuardedRenames() ?? false,
        onAnotherNoteRenamed: (_roomId, oldRelativePath, relativePath) => {
          new Notice(`Vault Rooms: someone gave the name "${oldRelativePath}" to another note just before you renamed yours, so that note is now called "${relativePath}" for everyone. This server is too old to undo that safely. Rename that note back to "${oldRelativePath}" if it should keep its name. Your own text was kept.`, 15000);
        },
        isNoteFileAway: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          return Boolean(room && isNoteFileAway(room, relativePath));
        },
        onNoteRenamed: (roomId, oldRelativePath, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          this.crdtOperationJournal.noteRenamed(roomId, oldRelativePath, relativePath);
          if (room && moveNoteTracking(room, oldRelativePath, relativePath)) void this.saveSettings();
        },
        requestSnapshot: (roomId) => this.syncSocket?.requestSnapshot(roomId),
        unidentifiedNote: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          return Boolean(room && this.syncEngine.unidentifiedNote(room, relativePath));
        },
        onForeignNoteAdopted: (roomId, relativePath) => this.clearPendingCrdtText(roomId, relativePath),
        onUnsentChanged: (roomId, relativePath, unsent) => this.setCrdtTextUnsent(roomId, relativePath, unsent),
        onTextRefused: (roomId, relativePath, code, message) => {
          const room = this.settings.mountedRooms[roomId];
          if (room?.canPushLocalEdits === false) return void this.keepUnsharedEdits(roomId, room);
          const key = `${roomId}\0${portablePathKey(relativePath)}\0${code}`;
          const reported = (this.refusedTextNotified ??= new Set());
          if (reported.has(key)) return;
          reported.add(key);
          const reason = code === "FILE_TOO_LARGE"
            ? "the note is too large for live editing. Split it into smaller notes, or turn off live editing for this room."
            : userFacingError({ code, message }, "the server rejected the change.");
          new Notice(`Vault Rooms: your latest changes to "${relativePath}" are only on this computer - ${reason}`, 15000);
        },
        isPathProtectedByJournal: (roomId, relativePath) => this.crdtOperationJournal.isPathProtected(roomId, relativePath),
        isPathQueued: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          return room !== undefined && isJournalPathProtected(room, relativePath);
        },
        isLocalDeletePending: (roomId, relativePath) => {
          const room = this.settings.mountedRooms[roomId];
          const tracked = room ? getMountedFileEntry(room, relativePath)?.[1] : undefined;
          return Boolean(tracked?.localDeleted && !tracked.renamedToRelativePath);
        },
        readDiskText: (roomId, relativePath) => this.readCrdtDiskText(roomId, relativePath),
        writeDiskText: (roomId, relativePath, text) => this.writeCrdtDiskText(roomId, relativePath, text),
        writeDiskTextIfUnchanged: (roomId, path, expected, text) => {
          const room = this.settings.mountedRooms[roomId];
          if (!room || room.unmounted || isMountedPathBlocked(room, path) || isRoomBlockedFileType(room, path)) return Promise.resolve(false);
          return this.vaultAdapter.writeTextIfUnchanged(mountedPath(room, path), expected, text);
        },
        renameDiskFile: (roomId, oldRelativePath, newRelativePath, { replaces, isCurrent } = {}) =>
          this.renameCrdtDiskFile(roomId, oldRelativePath, newRelativePath, replaces ? server.deviceName : undefined, isCurrent),
        onSessionRetiring: (roomId, relativePath) => this.crdtEditorController.unbindTarget(roomId, relativePath),
        onSessionChanged: (roomId, relativePath) => this.roomCoordinators.get(roomId)?.notifyBlockedPath(relativePath),
        onSessionOpened: () => this.handleActiveEditorChanged(),
        beforeMaterializingEditor: (session) => this.crdtEditorController.capturePendingTyping(session),
        undoForDetachedSave: (session, base, saved) => this.crdtEditorController.undoForDetachedSave(session, base, saved),
        onBeforePathReassigned: async (roomId, operationId, requestedPath, relativePath, identity) => {
          const room = this.settings.mountedRooms[roomId];
          if (!room) return;
          const path = mountedPath(room, requestedPath);
          if (!await this.vaultAdapter.exists(path) || await this.vaultAdapter.exists(mountedPath(room, relativePath))) return;
          const sha256 = await VaultSyncEngine.sha256(await this.vaultAdapter.read(path));
          await this.crdtOperationJournal.recordAssignedFile(roomId, operationId, { relativePath, sha256, identity });
        },
        onDocumentCreated: (roomId, relativePath, baseline) => {
          const room = this.settings.mountedRooms[roomId];
          if (!room) return;
          const entry = getMountedFileEntry(room, relativePath);
          if (entry?.[1].serverSha256 || entry?.[1].localDeleted) return;
          room.files[entry?.[0] ?? relativePath] = {
            serverVersion: baseline.version, serverSha256: baseline.sha256, localSha256: null, dirty: false,
            localFileCreatedAt: this.vaultAdapter.fileCreationTime(mountedPath(room, relativePath)),
            fileIdentity: { fileId: baseline.fileId, epoch: baseline.epoch }
          };
          void this.saveSettings();
        },
        // First creator of a name keeps it; this device's own new note was given a distinct name instead
        // of being merged into someone else's note or silently failing to sync. Worth telling the user,
        // since the note they just created visibly changed name in their own vault.
        onPathReassigned: (_roomId, requestedRelativePath, relativePath) => {
          new Notice(`Vault Rooms: "${requestedRelativePath}" already exists in this room - your note was saved as "${relativePath}".`);
        }
      });
      for (const roomId of Object.keys(this.settings.mountedRooms)) {
        const room = this.settings.mountedRooms[roomId];
        if (room && !room.unmounted && this.roomIsLiveUnder(server.id, room) && !mountedPath(room, "")) {
          room.unmounted = true;
          void this.saveSettings();
          new Notice("Vault Rooms: sharing the entire vault was paused. Choose a folder inside the vault and mount the room again.", 15000);
          continue;
        }
        this.watchMountedRoom(roomId);
      }
      // The inactive server's rooms had no watcher. Scan after installing the watchers so an edit
      // during this scan will still be queued, and before the first snapshot can overwrite it.
      let localTrackingChanged = false;
      for (const room of Object.values(this.settings.mountedRooms)) {
        if (!this.roomIsLiveUnder(server.id, room)) continue;
        const changed = await this.syncEngine.reconcileLocalEdits(room, true).catch(error => {
          console.error(`Vault Rooms: could not scan local changes in "${room.mountPath}"`, error);
          return false;
        });
        localTrackingChanged = await this.syncEngine.queueUnsentText(room) || changed || localTrackingChanged;
        const deleted = await this.syncEngine.forgetFilesDeletedUnwatched(room);
        if (deleted.length > 0) {
          localTrackingChanged = true;
          this.roomMountController.notifyDeletedUnwatched(room, deleted);
        }
        if (generation !== this.syncConnectGeneration || server.id !== this.getActiveServer()?.id) return;
      }
      if (localTrackingChanged) await this.saveSettings();
      if (generation !== this.syncConnectGeneration || server.id !== this.getActiveServer()?.id) return;
      // Bind restored panes only once their on-disk edits have been classified.
      this.handleActiveEditorChanged();
    }
    // Opening a WebSocket here would only retry the handshake forever against a closed local port
    // (console spam, panel stuck on "reconnecting"). Keeping this guard inside connectSyncSocket()
    // protects setup/join/activate/forget call sites too, and it never affects remote servers
    // because activeServerIsOwnStoppedServer() only matches this device's own embedded server.
    if (this.activeServerIsOwnStoppedServer()) {
      this.renderOpenRoomsViews();
      return;
    }
    const crdtSessionManager = this.crdtSessionManager;
    if (!crdtSessionManager) {
      this.renderOpenRoomsViews();
      return;
    }
    const socket = new RoomSyncSocket(server, {
      crdt: crdtSessionManager,
      // Unmounted rooms (see unmountRoom()/MountedRoomState.unmounted) keep their tracking so a
      // later remount can detect local edits made in the meantime, but must not receive live
      // remote changes/deletes while unmounted - returning undefined here reuses this class's
      // existing "room not found" no-op handling for every message type instead of needing a
      // separate unmounted check per message.
      getMountedRoom: (roomId) => {
        const state = this.settings.mountedRooms[roomId];
        return state && !state.unmounted ? state : undefined;
      },
      getApi: () => this.apiFor(server),
      rawBinaryCapability: this.serverConnectionManager.rawBinaryCapabilityFor(server),
      syncEngine: this.syncEngine,
      isOwnVersionKept: (roomId) => {
        const room = this.visibleRooms.find((candidate) => candidate.id === roomId);
        return room?.conflictPolicy === "owner_wins" && room.ownerUserId === server.userId;
      },
      isCrdtPathProtected: (roomId, relativePath) => this.crdtOperationJournal.isPathProtected(roomId, relativePath),
      onProtectedRemoteDelete: (roomId, relativePath, inSnapshot) => this.crdtOperationJournal.noteRemoteDelete(roomId, relativePath, inSnapshot),
      onDeleteWithdrawn: (_roomId, relativePath) => {
        new Notice(`Vault Rooms: "${relativePath}" is back. A teammate changed it after you deleted it, so it was not deleted for everyone.`, 15000);
      },
      onRoomSnapshotApplied: (roomId, receiptsSupported, files, arrivedAt) => {
        this.crdtOperationJournal.markSnapshotReady(roomId, receiptsSupported, arrivedAt);
        this.roomCoordinators.get(roomId)?.retryPending();
        void this.reconcilePendingCrdtText(roomId, files, true);
        this.handleActiveEditorChanged();
        void this.shareFilesAddedUnwatched(roomId, files).catch((error) => {
          console.error(`Vault Rooms: couldn't look for new files in room ${roomId}`, error);
        });
      },
      onSavedDocumentQueued: (roomId, file) => void this.reconcilePendingCrdtText(roomId, [file]),
      onStateChange: (state) => {
        this.syncState = state;
        if (state !== "connected") {
          this.crdtOperationJournal.markDisconnected();
        }
        // A reconnect is exactly when previously-failed/offline pushes are worth retrying - see
        // RoomPushCoordinator.retryPending(). This reuses each room's existing debounce/serialize
        // machinery rather than a second queue, and each coordinator's own isStillMounted guard
        // covers a room being unmounted while offline.
        if (state === "connected") {
          this.connectedServerIdsThisSession.add(server.id);
          for (const coordinator of this.roomCoordinators.values()) {
            coordinator.retryPending({ beforeSnapshot: true });
          }
          // Fourth-hardware-testing-round finding: visibleRooms/mountedRooms only ever refresh on
          // this device's own onLayoutReady() startup or a user-triggered action (Refresh button,
          // setup/join/etc.) - a live reconnect on its own never re-fetches the room list. If this
          // device's access to a room changed while it was disconnected (revoked then re-granted,
          // or a brand-new grant made while offline), reconnecting alone left it stuck showing
          // whatever visibleRooms happened to hold before the disconnect - "Refresh" was the only
          // way out, and wasn't obvious after a real network drop or the other party's full app
          // restart. Best-effort, matches the same fire-and-forget pattern already used at startup.
          void this.refreshRooms({ notify: false }).catch(() => undefined);
        }
        this.renderOpenRoomsViews();
      },
      onSecurityUpgradeAvailable: () => {
        void this.migrateConnection(server);
      },
      onPinnedTransportFailure: (error) => this.handlePinnedTransportFailure(server, error),
      onHelloOk: () => {
        this.serverConnectionManager.markSuccessfulPinnedConnection(server);
      },
      onApplied: () => {
        void this.saveSettings();
        this.renderOpenRoomsViews();
      },
      onRevoked: (reason) => {
        // The relay now says *why* on `hello_error`, so prefer its wording; the per-server fallback
        // stays for `revoked` and for older relays that send a bare code.
        new Notice(userFacingError(reason, `Your access to ${server.baseUrl} was revoked.`));
        if (this.settings.activeServerId === server.id) {
          this.settings.activeServerId = undefined;
          const fallback = this.settings.servers.find((candidate) => candidate.id !== server.id && candidate.status === "active");
          if (fallback) void this.activateServer(fallback.id).catch((error) => console.error("Vault Rooms: could not reconnect to the remaining server.", error));
        }
        void this.saveSettings();
        this.renderOpenRoomsViews();
      },
      onRoomPermissionsChanged: () => {
        void this.refreshRooms({ notify: false }).catch((error) => console.warn("Vault Rooms: could not refresh room permissions.", error));
      },
      onRoomDeleted: (roomId) => {
        const room = this.visibleRooms.find((candidate) => candidate.id === roomId);
        this.visibleRooms = this.visibleRooms.filter((candidate) => candidate.id !== roomId);
        const state = this.settings.mountedRooms[roomId];
        if (state) state.unmounted = true;
        this.stopWatchingRoom(roomId);
        this.crdtEditorController.unbindRoom(roomId);
        void this.crdtSessionManager?.disposeRoom(roomId, state ? collisionRecoveryPaths(state) : []).catch((error) => {
          console.error(`Vault Rooms: couldn't retire CRDT state for room ${roomId}`, error);
        });
        void this.saveSettings();
        this.renderOpenRoomsViews();
        new Notice(`${room?.name ?? "A room"} was deleted by the owner/admin.`);
      },
      onAccessRevoked: (roomId) => {
        const room = this.visibleRooms.find((candidate) => candidate.id === roomId);
        this.visibleRooms = this.visibleRooms.filter((candidate) => candidate.id !== roomId);
        const state = this.settings.mountedRooms[roomId];
        if (state) state.unmounted = true;
        this.stopWatchingRoom(roomId);
        this.crdtEditorController.unbindRoom(roomId);
        const manager = this.crdtSessionManager;
        const engine = this.syncEngine;
        void (async () => {
          if (!state) return;
          manager?.markUnconfirmed(roomId);
          const kept = await engine.keepUnsharedEdits(state, server.deviceName);
          kept.push(...await engine.preserveUnsharedRenames(state, server.deviceName));
          if (kept.length > 0) new Notice(`Vault Rooms: you no longer have access to ${room?.name ?? "a room"}. ${keptEditsText(kept)}`, 15000);
          await manager?.disposeRoom(roomId, collisionRecoveryPaths(state), [...(state.unsentCrdtTextPaths ?? []), ...(state.pendingCrdtTextPaths ?? [])]);
          await this.saveSettings();
        })().catch((error) => {
          console.error(`Vault Rooms: couldn't retire CRDT state for room ${roomId}`, error);
        });
        void this.saveSettings();
        this.renderOpenRoomsViews();
        new Notice(`Your access to ${room?.name ?? "a room"} was revoked.`);
      },
      onRoomFilePolicyChanged: (roomId, blockExecutables, blockedFileExtensions) =>
        this.applyRoomFilePolicy(roomId, blockExecutables, blockedFileExtensions),
      onRoomModeChanged: async (roomId, crdtEnabled) => {
        // Mirrors resolveRoomCrdtEnabled's two sources of truth immediately, ahead of the fresh
        // subscribe_room/room_snapshot this same message triggers (see syncWsClient.ts) - keeps
        // both the persisted fallback and the live in-memory list correct without waiting on that
        // round trip.
        const roomState = this.settings.mountedRooms[roomId];
        if (roomState && roomState.crdtEnabled !== crdtEnabled) {
          if (!crdtEnabled) await this.leaveLiveEditing(roomId, roomState);
          roomState.crdtEnabled = crdtEnabled;
          void this.saveSettings();
        }
        const visible = this.visibleRooms.find((candidate) => candidate.id === roomId);
        if (visible) {
          visible.crdtEnabled = crdtEnabled;
        }
        // Harmless when enabling, and necessary so open panes rebind once the fresh snapshot this same
        // message triggers has established their epochs.
        this.handleActiveEditorChanged();
      }
    });
    socket.connect();
    // Only subscribe rooms that actually belong to this server - see the serverId note on
    // MountedRoomState. Subscribing a foreign room here would ask this server about a roomId it
    // has never issued, which the relay would just reject.
    for (const [roomId, roomState] of Object.entries(this.settings.mountedRooms)) {
      if (this.roomIsLiveUnder(server.id, roomState)) {
        socket.subscribe(roomId);
      }
    }
    this.syncSocket = socket;
  }

  private async migrateConnection(server: ServerConnection): Promise<void> {
    if (server.securityMode !== "plain" || this.securityMigrationsInFlight.has(server.id)) {
      return;
    }
    this.securityMigrationsInFlight.add(server.id);
    try {
      const migrated = await this.serverConnectionManager.migrateConnection(server);
      if (this.getActiveServer()?.id === migrated.id) {
        await this.connectSyncSocket();
      }
      new Notice("Vault Rooms connection upgraded to pinned TLS.");
    } catch (error) {
      const reason = error as { code?: string; httpStatus?: number } | undefined;
      if (reason?.code === "NOT_FOUND" || reason?.httpStatus === 404) {
        return;
      }
      if (reason?.code === "PERMISSION_DENIED") {
        new Notice("This server requires a fresh pinned invite link from its owner to complete strict TLS migration.");
        return;
      }
      new Notice(userFacingError(error, "TLS migration failed"));
    } finally {
      this.securityMigrationsInFlight.delete(server.id);
    }
  }

  private async handlePinnedTransportFailure(
    server: ServerConnection,
    originalError: Error
  ): Promise<"retry" | "normal" | "stop"> {
    if (originalError instanceof InvalidPinMaterialError) {
      return "stop";
    }
    try {
      const updated = await this.serverConnectionManager.handlePinnedConnectionFailure(server, originalError);
      if (!updated) {
        this.renderOpenRoomsViews();
        return "stop";
      }
      this.renderOpenRoomsViews();
      return "retry";
    } catch (error) {
      if (error === originalError) {
        return "normal";
      }
      new Notice(userFacingError(error, "Could not verify the server identity rotation."));
      return "stop";
    }
  }

  private async openRoomsPanel(): Promise<void> {
    await this.app.workspace.getLeaf(true).setViewState({ type: VAULT_ROOMS_VIEW_TYPE, active: true });
  }

  private apiFor(server: ServerConnection): RelayApiClient {
    return this.serverConnectionManager.apiFor(server);
  }

  /** Until the socket's hello says otherwise, assume a relay that cannot check Markdown deletes. */
  private relayDeleteSupport(): RelayDeleteSupport {
    return {
      guardedDeletes: () => this.syncSocket?.supportsGuardedMarkdownDeletes() ?? false,
      guardedCrdtContentDeletes: () => this.syncSocket?.supportsGuardedCrdtContentDeletes() ?? false,
      guardedCrdtHistoryDeletes: () => this.syncSocket?.supportsGuardedCrdtHistoryDeletes() ?? false
    };
  }

  private requireActiveServer(): ServerConnection {
    return this.serverConnectionManager.requireActiveServer();
  }

  private isActiveServer(serverId: string): boolean {
    try {
      return this.requireActiveServer().id === serverId;
    } catch {
      return false;
    }
  }

  private upsertServer(
    baseUrl: string,
    response: {
      user: { id: string; displayName: string };
      device: { id: string; displayName: string };
      deviceToken: string;
      isServerOwner: boolean;
    },
    pin?: PinnedInviteInfo
  ): void {
    this.serverConnectionManager.upsertServer(baseUrl, response, pin);
  }
}

function keptEditsText(paths: readonly string[]): string {
  return `Your changes to ${paths.map((path) => `"${path}"`).join(", ")} were not shared yet and were kept as conflict copies.`;
}

function pinnedInviteInfoFromParams(params: ObsidianProtocolData): PinnedInviteInfo | undefined {
  if (params.security !== "pinned-tls") {
    return undefined;
  }
  if (!params.serverId || !params.tlsName || !params.fp || !params.idc) {
    throw new Error("Vault Rooms invite link is missing pinned server identity parameters.");
  }
  const pin = {
    serverId: params.serverId,
    tlsName: params.tlsName,
    pinnedIdentitySpkiSha256: params.fp,
    identityCertificateDer: params.idc
  };
  assertPinMaterial(pin);
  return pin;
}

/**
 * Obsidian's public `Editor` API has no documented way to reach the underlying CM6 `EditorView` -
 * `editor.cm` is a long-standing, widely-relied-upon (if undocumented) accessor community plugins
 * have used since Obsidian's CM6 migration. Duck-typed (checked for a `dispatch` function) rather
 * than an `instanceof EditorView` check, since the object reaching this accessor may have been
 * constructed by Obsidian's own bundled copy of `@codemirror/view`, which `instanceof` cannot be
 * relied on to match across separate module instances.
 */
function getCmEditorView(editor: Editor): EditorView | undefined {
  const candidate = (editor as unknown as { cm?: unknown }).cm;
  if (candidate && typeof (candidate as { dispatch?: unknown }).dispatch === "function") {
    return candidate as EditorView;
  }
  return undefined;
}
