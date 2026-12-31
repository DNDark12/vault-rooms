import {
  decodeRawFileFrame,
  PRODUCT_VERSION,
  portablePathKey,
  type FileIdentity,
  type RoomFileListEntry,
  type RawFileFrameMetadata,
  type SyncClientMessage,
  type SyncServerMessage
} from "@vault-rooms/protocol";
import { WebSocket as NodeWebSocket } from "ws";
import { requestUrlWithTimeout, type RelayApiClient } from "./apiClient.js";
import type { CrdtWsBridge } from "./crdtSession.js";
import { RAW_WS_MAX_PAYLOAD_BYTES, RawBinaryCapability } from "./rawBinaryCapability.js";
import {
  assertPinMaterial,
  InvalidPinMaterialError,
  pinnedRequest,
  type PinnedServerInfo
} from "./pinnedTransport.js";
import { certDerBase64UrlToPem } from "vault-rooms-relay/embedded-core";
import type { ServerConnection } from "./settings.js";
import type { MountedRoomState, RemoteFileContent } from "./syncClient.js";
import { collisionRecoveryPaths, completePathRecovery, getMountedFileEntry, indexTrackingPaths, isReplacedNote, rememberSyncedFileIdentity, isMountedPathBlocked, isPendingCrdtText, isRoomBlockedFileType, pullRemoteFile, sharedNoteIdentity, shouldDeferPendingCrdtText, updatePathCollisionKeys, VaultSyncEngine } from "./syncClient.js";

export type SyncConnectionState = "connected" | "connecting" | "offline";

function identityKey({ fileId, epoch }: FileIdentity): string {
  return `${fileId}\0${epoch}`;
}

/**
 * Why the relay closed this connection, as far as it told us.
 *
 * Both fields are optional because the three frames that trigger revocation carry different amounts:
 * a current relay's `hello_error` has a code and prose, an older one has only the code, and `revoked`
 * has neither. The UI passes this straight to its display-sink helper (see errorMessages.ts), which
 * resolves prose -> code catalog -> its own fallback, so any of those shapes yields a usable sentence.
 * This module itself never formats user-facing text - it only carries what the relay said.
 */
export type ConnectionRevocationReason = {
  code?: string;
  message?: string;
};

export type RoomSyncSocketDeps = {
  getMountedRoom: (roomId: string) => MountedRoomState | undefined;
  getApi: () => RelayApiClient;
  syncEngine: VaultSyncEngine;
  /** Called after any remote change/delete is applied locally, so settings can be saved and views refreshed. */
  onApplied: () => void;
  /** True where this user owns the room and the owner's version of a file always wins. */
  isOwnVersionKept?: (roomId: string) => boolean;
  onRevoked: (reason: ConnectionRevocationReason) => void;
  /** Called when the owner/admin deletes a room that this device has mounted or subscribed to. */
  onRoomDeleted: (roomId: string) => void;
  /** Called when this device's grant to a still-existing room is revoked (e.g. removed from the team that granted it). */
  onAccessRevoked: (roomId: string) => void;
  onRoomPermissionsChanged?: (roomId: string) => void;
  /** Called whenever the live-sync connection state changes, so the panel can show it. */
  onStateChange?: (state: SyncConnectionState) => void;
  onSecurityUpgradeAvailable?: () => void;
  onPinnedTransportFailure?: (error: Error) => Promise<"retry" | "normal" | "stop">;
  onHelloOk?: () => void;
  /** Pending offline CRDT structural paths are not owned by snapshot CAS reconciliation. */
  isCrdtPathProtected?: (roomId: string, relativePath: string) => boolean;
  /** A remote delete, or a rename to another name, skipped because the path is protected. Must not block. */
  onProtectedRemoteDelete?: (roomId: string, relativePath: string, inSnapshot: boolean) => void;
  /** A file that the user deleted while offline stays, because a teammate changed it meanwhile. */
  onDeleteWithdrawn?: (roomId: string, relativePath: string) => void;
  /** Fired after epoch registration and CAS reconciliation. Must stay synchronous/non-blocking:
   *  replay waits for later ACK frames, which this socket can only process after this handler returns. */
  onRoomSnapshotApplied?: (roomId: string, crdtOperationReceiptsSupported: boolean, files: RoomFileListEntry[], arrivedAt: number) => void;
  /** A live revision was queued to arrive through the note's saved document. Must not block: that needs later frames. */
  onSavedDocumentQueued?: (roomId: string, file: RoomFileListEntry) => void;
  /** Applies a pushed room-mode change immediately. */
  onRoomModeChanged?: (roomId: string, crdtEnabled: boolean) => void | Promise<void>;
  /** Applies a pushed "Block programs and scripts" change, in order with remote file changes. */
  onRoomFilePolicyChanged?: (roomId: string, blockExecutables: boolean, blockedFileExtensions: string[] | undefined) => void;
  /** Bridges CRDT messages and reconnect handshakes. */
  crdt?: CrdtWsBridge;
  /** Per-server raw binary state shared with the API clients; a private one is used when absent. */
  rawBinaryCapability?: RawBinaryCapability;
};

const MIN_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const HEALTH_PROBE_TIMEOUT_MS = 2500;
const HELLO_ACK_TIMEOUT_MS = 10_000;
/** How long a snapshot waits for one download before it goes on with the other files. */
const SLOW_DOWNLOAD_MS = 10_000;
/** How long a slow download goes on before a snapshot starts another one next to it, in case it hangs. */
const HANGING_DOWNLOAD_MS = 60_000;
/** A file that could not be written, because another program has it open for example, is tried again after 1, 2, 4... s,
 *  and in the end every 17 minutes. */
const MAX_APPLY_RETRY_DOUBLINGS = 10;

/** Answers to a pull that say this device may not have the file, or that it is gone. Neither is a delete event. */
const UNREADABLE_FILE_CODES: ReadonlySet<unknown> = new Set(["PERMISSION_DENIED", "NOT_FOUND", "FILE_DELETED"]);

type AvailableRevision = Omit<RawFileFrameMetadata, "type">;

/** A download that has not been applied yet, for `remote_file_available` or a slow one of a snapshot. `live`: the file was
 *  synced here when it started. `startedAt`: when a snapshot last started it. */
type StagedPull = { version: number; live: boolean; startedAt?: number; pending?: number; needsRecovery?: true };

type PulledFile = ReturnType<typeof pullRemoteFile>;
/** The slow download of a paused name. `content`: its result, once there is one. */
type PausedDownload = { room: MountedRoomState; version: number; sha256: string | null; startedAt: number; content?: Awaited<PulledFile> };

/**
 * Keeps a live WebSocket connection to the relay's /sync endpoint so remote edits made by
 * teammates show up locally without the user manually re-mounting the room. Local edits still
 * push over REST (see VaultSyncEngine.pushLocalChange); the relay broadcasts those pushes (from
 * REST or WS) to every other subscribed connection, and this class applies what it receives.
 */
export class RoomSyncSocket {
  private socket: WebSocket | null = null;
  private helloAcked = false;
  private closedByUser = true;
  private reconnectTimer: number | null = null;
  private helloAckTimer: number | null = null;
  private reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
  private readonly desiredSubscriptions = new Set<string>();
  private socketGeneration = 0;
  private remoteApplyChain: Promise<void> = Promise.resolve();
  private state: SyncConnectionState = "offline";
  private handlingPinnedFailure = false;
  private upgradeProbeRequested = false;
  private crdtOperationReceiptsSupported = false;
  private guardedJournalDeletes = false;
  private guardedMarkdownDeletes = false;
  private guardedCrdtContentDeletes = false;
  private guardedCrdtHistoryDeletes = false;
  private guardedRenames = false;

  private readonly rawBinaryCapability: RawBinaryCapability;
  private rawBinaryGeneration: number;
  /** This connection's `hello_ok` agreed to raw frames. Unlike the capability, only the connection's end takes it back. */
  private rawBinaryNegotiated = false;
  /** Newest unfinished pull per room and portable path. A pull that is no longer in here must not be applied. */
  private readonly stagedPulls = new Map<string, Map<string, StagedPull>>();
  /** Rooms whose snapshot was asked for because a revision was lost on the way, and has not arrived yet. */
  private readonly recoveringRooms = new Set<string>();
  /** Names that a delete, rename or revision was passed over for, because a queued operation of this device holds them. */
  private readonly passedOverNames = new Map<string, Set<string>>();
  /** Per room, the names (as portable keys) that the last snapshot gave to another note than the one tracked here,
   *  each with the identity of the note tracked then. Once the tracking has moved on, the entry says nothing. */
  private readonly replacements = new Map<string, Map<string, FileIdentity>>();
  /** Rooms with a revision that could not be put in place, and how often a snapshot was asked for because of that. */
  private readonly applyRetries = new Map<string, { count: number; timer?: number }>();
  /** Per room, the names (as portable keys) of revisions passed over because the file had an edit that was not sent yet. */
  private readonly passedOverForEdits = new Map<string, Set<string>>();
  private readonly releasedFilesAwaitingReplay = new Set<string>();
  /** Per room, the slow downloads of paused names (as portable keys). Only a snapshot settles such a name, so the one
   *  after the download uses it. */
  private readonly pausedDownloads = new Map<string, Map<string, PausedDownload>>();
  /** Ends the wait for a slow download, because the connection or the mount that asked for it is gone. */
  private readonly downloadWaits = new Set<() => void>();
  /** Per room, the paused names (as portable keys) that a snapshot has already been asked for because their file changed. */
  private readonly retriedPausedNames = new Map<string, Set<string>>();

  constructor(
    private readonly server: ServerConnection,
    private readonly deps: RoomSyncSocketDeps
  ) {
    this.rawBinaryCapability = deps.rawBinaryCapability ?? new RawBinaryCapability(server.id);
    this.rawBinaryGeneration = this.rawBinaryCapability.generation();
    deps.syncEngine.onEditUndone = (roomId, relativePath) => {
      // Nothing is sent for the file now, so the revision that was passed over has to come after all.
      if (this.passedOverForEdits.get(roomId)?.delete(portablePathKey(relativePath))) this.recoverLostFrame(roomId);
    };
  }

  /** False until hello_ok says the relay accepts `guard` on POST files/delete. */
  supportsGuardedJournalDeletes(): boolean {
    return this.guardedJournalDeletes;
  }

  supportsCrdtOperationReceipts(): boolean {
    return this.crdtOperationReceiptsSupported;
  }

  supportsGuardedMarkdownDeletes(): boolean {
    return this.guardedMarkdownDeletes;
  }

  supportsGuardedCrdtContentDeletes(): boolean {
    return this.guardedCrdtContentDeletes;
  }

  supportsGuardedCrdtHistoryDeletes(): boolean {
    return this.guardedCrdtHistoryDeletes;
  }

  supportsGuardedRenames(): boolean {
    return this.guardedRenames;
  }

  getState(): SyncConnectionState {
    return this.state;
  }

  private setState(state: SyncConnectionState): void {
    if (this.state === state) {
      return;
    }
    this.state = state;
    // Every path that loses the connection funnels through here, which makes this the one place that
    // can reliably tell the CRDT lane its in-flight requests will never be answered. Without it a
    // `crdt_rename` (or `crdt_create`) interrupted by a dropped socket left its promise pending
    // forever, so main.ts's fallback never ran and the session stayed orphaned under the old path
    // while the file on disk had already moved.
    if (state !== "connected") {
      this.deps.crdt?.onDisconnected();
    }
    this.deps.onStateChange?.(state);
  }

  connect(): void {
    this.closedByUser = false;
    this.setState("connecting");
    void this.open();
  }

  disconnect(): void {
    this.closedByUser = true;
    this.socketGeneration += 1;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearHelloAckTimer();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.helloAcked = false;
    this.upgradeProbeRequested = false;
    this.crdtOperationReceiptsSupported = false;
    this.guardedJournalDeletes = false;
    this.guardedMarkdownDeletes = false;
    this.guardedCrdtContentDeletes = false;
    this.guardedCrdtHistoryDeletes = false;
    this.guardedRenames = false;
    this.resetRawBinary();
    this.setState("offline");
  }

  /** Forgets the negotiation and everything still pending from it; the next `hello_ok` starts over. */
  private resetRawBinary(): number {
    this.rawBinaryNegotiated = false;
    this.stagedPulls.clear();
    this.recoveringRooms.clear();
    this.passedOverNames.clear();
    this.passedOverForEdits.clear();
    this.releasedFilesAwaitingReplay.clear();
    this.pausedDownloads.clear();
    this.retriedPausedNames.clear();
    for (const roomId of [...this.applyRetries.keys()]) this.stopRetrying(roomId);
    for (const giveUp of [...this.downloadWaits]) giveUp();
    this.rawBinaryGeneration = this.rawBinaryCapability.invalidate();
    return this.rawBinaryGeneration;
  }

  subscribe(roomId: string): void {
    if (this.desiredSubscriptions.has(roomId)) {
      return;
    }
    this.desiredSubscriptions.add(roomId);
    if (this.helloAcked) {
      this.send({ type: "subscribe_room", requestId: createRequestId(), roomId });
    }
  }

  /** Reconcile a mounted room after owner recovery without dropping its subscription. */
  refreshRoom(roomId: string): void {
    if (this.helloAcked && this.desiredSubscriptions.has(roomId)) {
      this.send({ type: "subscribe_room", requestId: createRequestId(), roomId });
    }
  }

  unsubscribe(roomId: string): void {
    // Deletes are missed from here on, so a download still under way may name a file that is gone by the
    // time the room is mounted again.
    this.stagedPulls.delete(roomId);
    this.passedOverForEdits.delete(roomId);
    this.releasedFilesAwaitingReplay.delete(roomId);
    this.pausedDownloads.delete(roomId);
    this.retriedPausedNames.delete(roomId);
    this.stopRetrying(roomId);
    for (const giveUp of [...this.downloadWaits]) giveUp();
    if (!this.desiredSubscriptions.delete(roomId)) {
      return;
    }
    if (this.helloAcked) {
      this.send({ type: "unsubscribe_room", requestId: createRequestId(), roomId });
    }
  }

  private async open(): Promise<void> {
    const generation = ++this.socketGeneration;
    this.clearHelloAckTimer();
    const previousSocket = this.socket;
    this.socket = null;
    previousSocket?.close();
    try {
      const healthUrl = `${this.server.baseUrl.replace(/\/+$/, "")}/health`;
      const pinned = pinnedInfoForServer(this.server);
      const response = pinned
        ? await pinnedRequest(pinned, { url: healthUrl, timeoutMs: HEALTH_PROBE_TIMEOUT_MS })
        : await requestUrlWithTimeout({ url: healthUrl, throw: false }, HEALTH_PROBE_TIMEOUT_MS);
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`Health probe failed with status ${response.status}.`);
      }
    } catch (error) {
      if (!this.isCurrentGeneration(generation)) {
        return;
      }
      if (this.server.securityMode === "pinned-tls" && this.deps.onPinnedTransportFailure) {
        const decision = await this.deps.onPinnedTransportFailure(toError(error));
        if (!this.isCurrentGeneration(generation)) return;
        if (decision === "stop") {
          this.closedByUser = true;
          this.setState("offline");
          return;
        }
        if (decision === "retry") {
          void this.open();
          return;
        }
      }
      this.scheduleReconnect();
      return;
    }
    if (!this.isCurrentGeneration(generation)) {
      return;
    }

    let socket: WebSocket;
    try {
      socket = openSyncSocket(this.server);
    } catch {
      this.scheduleReconnect();
      return;
    }
    if (!this.isCurrentGeneration(generation)) {
      socket.close();
      return;
    }
    this.socket = socket;
    // A new socket is a new negotiation: drop what the previous one (or an older list response) said.
    const rawBinaryGeneration = this.resetRawBinary();
    let messageChain: Promise<void> = Promise.resolve();
    socket.addEventListener("open", () => {
      if (!this.isCurrentSocket(socket, generation)) return;
      this.send({
        type: "hello",
        requestId: createRequestId(),
        token: this.server.deviceToken,
        client: { kind: "obsidian-plugin", version: PRODUCT_VERSION, deviceName: this.server.deviceName },
        // Contract 1.2: this build always speaks the CRDT lane. A room that hasn't opted into
        // crdtEnabled simply never receives any crdt_*/remote_crdt_update message regardless of
        // what a connection advertises here - advertising true is safe and unconditional.
        // Presence rides the same unconditional advertisement as the CRDT lane: this build always
        // speaks both, and the relay clamps presence to false if crdt is ever absent.
        // extendedBinarySync (2026-08-03 sync-widening): this build understands the default-to-
        // binary rule (@vault-rooms/protocol's isEligibleBinaryPath), so it's safe to receive fanout
        // and room_snapshot entries for any path, not just the pre-widening whitelist.
        // rawBinarySyncV1: this build can receive raw binary frames and remote_file_available notices.
        capabilities: { crdt: true, presence: true, extendedBinarySync: true, portablePaths: true, rawBinarySyncV1: true },
        // Largest file body this build accepts in one raw frame; the relay announces a larger file instead of sending it.
        rawBinaryMaxPayloadBytes: RAW_WS_MAX_PAYLOAD_BYTES
      });
      this.clearHelloAckTimer();
      this.helloAckTimer = window.setTimeout(() => {
        if (this.isCurrentSocket(socket, generation) && !this.helloAcked) {
          socket.close();
        }
      }, HELLO_ACK_TIMEOUT_MS);
    });
    socket.addEventListener("message", (event) => {
      if (!this.isCurrentSocket(socket, generation)) return;
      messageChain = messageChain
        .then(async () => {
          if (this.isCurrentSocket(socket, generation)) {
            const data: unknown = event.data;
            if (data instanceof ArrayBuffer) {
              await this.handleBinaryMessage(new Uint8Array(data), rawBinaryGeneration);
            } else if (ArrayBuffer.isView(data)) {
              // The pinned Node socket delivers a Buffer, which may be a view into a larger one.
              await this.handleBinaryMessage(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), rawBinaryGeneration);
            } else {
              await this.handleMessage(String(data));
            }
          }
        })
        .catch((error: unknown) => {
          console.error("Vault Rooms: failed to process a live sync message", toError(error));
        });
    });
    socket.addEventListener("close", (event) => {
      if (!this.isCurrentSocket(socket, generation)) return;
      this.clearHelloAckTimer();
      this.socket = null;
      this.helloAcked = false;
      this.upgradeProbeRequested = false;
      this.crdtOperationReceiptsSupported = false;
      this.guardedJournalDeletes = false;
      this.guardedMarkdownDeletes = false;
      this.guardedCrdtContentDeletes = false;
      this.guardedCrdtHistoryDeletes = false;
      this.guardedRenames = false;
      // The negotiation died with the socket; raw transfer must stay off until the next hello_ok.
      this.resetRawBinary();
      // Announced here, not only from `setState`, because several paths below leave the state alone: the
      // pinned-transport branch returns early to let its classifier decide, and its `retry`/`normal`
      // decisions reopen the socket without ever leaving `"connected"`. The socket is gone either way, so
      // anything waiting on a reply from it must be failed now - otherwise a `crdt_rename`/`crdt_create`
      // in flight across a pinned failure hangs forever, which is exactly what this was meant to prevent.
      this.deps.crdt?.onDisconnected();
      const code = (event as CloseEvent | undefined)?.code;
      if (code === 4001 || code === 4002) {
        // The server deliberately invalidated this credential. The workflow that caused the
        // rotation/enforcement owns the next connection; retrying this socket would authenticate
        // with the now-invalid token and falsely classify the device as revoked.
        this.closedByUser = true;
        this.setState("offline");
        return;
      }
      if (this.handlingPinnedFailure) {
        return;
      }
      if (!this.closedByUser) {
        this.setState("connecting");
        this.scheduleReconnect();
      } else {
        this.setState("offline");
      }
    });
    // Connection failures always also fire "close" (per the WebSocket spec), which is what
    // schedules the reconnect above - no need to (and must not) force-close here too, since
    // re-closing an already-failing socket can re-enter this handler synchronously.
    socket.addEventListener("error", (event) => {
      if (
        !this.isCurrentSocket(socket, generation) ||
        this.server.securityMode !== "pinned-tls" ||
        !this.deps.onPinnedTransportFailure ||
        this.handlingPinnedFailure
      ) {
        return;
      }
      this.handlingPinnedFailure = true;
      const eventError: unknown = "error" in event ? (event as { error?: unknown }).error : undefined;
      const error = event instanceof Error ? event : eventError instanceof Error ? eventError : new Error("Pinned WebSocket connection failed.");
      void this.deps.onPinnedTransportFailure(error).then(
        (decision) => {
          this.handlingPinnedFailure = false;
          // A failed WebSocket normally emits close before this async classification resolves.
          // The close handler clears this.socket while deliberately deferring reconnect here, so
          // generation ownership—not socket field identity—is the correct stale-result guard.
          if (!this.isCurrentGeneration(generation)) return;
          if (decision === "stop") {
            this.closedByUser = true;
            this.socket = null;
            this.clearHelloAckTimer();
            this.setState("offline");
          } else if (decision === "retry") {
            void this.open();
          } else {
            this.scheduleReconnect();
          }
        },
        () => {
          this.handlingPinnedFailure = false;
          if (this.isCurrentGeneration(generation)) this.scheduleReconnect();
        }
      );
    });
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.reconnectTimer !== null) {
      return;
    }
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.open();
    }, this.reconnectDelayMs);
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
  }

  private send(message: SyncClientMessage): boolean {
    if (this.socket && this.socket.readyState === NodeWebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
      return true;
    }
    return false;
  }

  private isCurrentGeneration(generation: number): boolean {
    return !this.closedByUser && generation === this.socketGeneration;
  }

  private isCurrentSocket(socket: WebSocket, generation: number): boolean {
    return this.isCurrentGeneration(generation) && this.socket === socket;
  }

  private clearHelloAckTimer(): void {
    if (this.helloAckTimer !== null) {
      window.clearTimeout(this.helloAckTimer);
      this.helloAckTimer = null;
    }
  }

  private async handleMessage(raw: string): Promise<void> {
    let message: SyncServerMessage;
    try {
      message = JSON.parse(raw) as SyncServerMessage;
    } catch {
      return;
    }

    switch (message.type) {
      case "hello_ok": {
        this.clearHelloAckTimer();
        this.helloAcked = true;
        this.reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
        this.crdtOperationReceiptsSupported = message.capabilities?.crdtOperationReceipts === true;
        this.guardedJournalDeletes = message.capabilities?.guardedJournalDeletes === true;
        this.guardedMarkdownDeletes = message.capabilities?.guardedMarkdownDeletes === true;
        this.guardedCrdtContentDeletes = message.capabilities?.guardedCrdtContentDeletes === true;
        this.guardedCrdtHistoryDeletes = this.guardedCrdtContentDeletes && message.capabilities?.guardedCrdtHistoryDeletes === true;
        this.guardedRenames = message.capabilities?.guardedRenames === true;
        this.rawBinaryNegotiated = message.capabilities?.rawBinarySyncV1 === true;
        this.rawBinaryCapability.setFromHello(this.rawBinaryGeneration, {
          rawBinarySyncV1: this.rawBinaryNegotiated,
          ...(message.capabilities?.maxFileBytes !== undefined ? { maxFileBytes: message.capabilities.maxFileBytes } : {})
        });
        this.setState("connected");
        this.deps.onHelloOk?.();
        if (this.server.securityMode === "plain" && !this.upgradeProbeRequested) {
          this.upgradeProbeRequested = true;
          this.deps.onSecurityUpgradeAvailable?.();
        }
        for (const roomId of this.desiredSubscriptions) {
          this.send({ type: "subscribe_room", requestId: createRequestId(), roomId });
        }
        // Contract 1.3/blocker 1: re-run the bidirectional handshake for every live CRDT session on
        // (re)connect - this is what recovers a local edit made while this socket was offline (the
        // server's reply to this re-sent step1 is what will ask the client for its missing update).
        this.deps.crdt?.onConnected();
        return;
      }
      case "security_upgrade_available": {
        this.upgradeProbeRequested = true;
        this.deps.onSecurityUpgradeAvailable?.();
        return;
      }
      case "hello_error":
      case "revoked": {
        this.setState("offline");
        // Spread rather than always passing both keys: `revoked` has neither, and an older relay's
        // `hello_error` has no message. Absent stays absent so the UI's fallback chain can tell
        // "no prose was sent" from "prose was sent and was empty".
        this.deps.onRevoked({
          ...("code" in message ? { code: message.code } : {}),
          ...("message" in message ? { message: message.message } : {})
        });
        this.disconnect();
        return;
      }
      case "room_snapshot": {
        // Contract 1.11: feed per-file crdtEpoch entries to the CRDT bridge before the CAS-lane
        // reconciliation below - independent concerns over the same message, same as how a CRDT-
        // eligible file's entry still also participates in ordinary CAS-lane bookkeeping until a
        // session actually opens for it.
        this.recoveringRooms.delete(message.roomId);
        const isSameConnection = this.connectionCheck();
        const arrivedAt = performance.now();
        let finished = true;
        await this.retryingLater(message.roomId, () => this.enqueueRemoteApply(async () => {
          const room = this.deps.getMountedRoom(message.roomId);
          if (!room) return;
          // Tracking may change hands while this waits: after an unmount or on a new connection, edits go
          // unwatched until that mount or its own snapshot has looked at them.
          const isCurrent = () => isSameConnection() && this.deps.getMountedRoom(message.roomId) === room;
          if (!isCurrent()) {
            finished = false;
            return;
          }
          const releaseIndex = indexTrackingPaths(room);
          try {
            if (message.crdtEnabled !== undefined && room.crdtEnabled !== message.crdtEnabled) {
              await this.deps.onRoomModeChanged?.(message.roomId, message.crdtEnabled);
            }
            await this.deps.syncEngine.adoptNewDocuments?.(room, message.files);
            const previousPaths = collisionRecoveryPaths(room);
            const previousCollisions = new Set(previousPaths.map(portablePathKey));
            const byIdentity = new Map(message.files.flatMap((file) => !file.deleted && file.fileIdentity ? [[identityKey(file.fileIdentity), file] as const] : []));
            updatePathCollisionKeys(room, message.files);
            try {
              await this.deps.crdt?.handleRoomSnapshot(message.roomId, message.files, previousPaths, message.deletedFileIdentities);
            } finally {
              const replaced = message.files.filter((file) => !file.deleted && isReplacedNote(getMountedFileEntry(room, file.relativePath)?.[1], file));
              this.replacements.set(message.roomId, new Map(replaced.map((file) =>
                [portablePathKey(file.relativePath), getMountedFileEntry(room, file.relativePath)![1].fileIdentity!])));
              this.deps.crdt?.onRoomVerified?.(message.roomId, replaced.map((file) => file.relativePath));
            }
            await this.followMissedRenames(room, byIdentity);
            finished = isCurrent() && await this.reconcileSnapshot(room, message.files, byIdentity, previousCollisions, isCurrent);
            if (finished) this.deps.crdt?.recoverMissingDocuments?.(message.roomId);
          } finally {
            releaseIndex();
          }
        }));
        if (finished) this.deps.onRoomSnapshotApplied?.(message.roomId, this.crdtOperationReceiptsSupported, message.files, arrivedAt);
        return;
      }
      case "remote_file_change": {
        const { roomId, relativePath, version, sha256, content, contentEncoding, fileIdentity, updatedBy, crdtEpoch } = message;
        await this.retryingLater(roomId, () => this.enqueueRemoteApply(() =>
          this.applyRevision(
            roomId,
            { relativePath, version, sha256, content, contentEncoding, ...(fileIdentity && { fileIdentity }) },
            updatedBy.displayName,
            crdtEpoch
          )
        ));
        return;
      }
      case "remote_file_available": {
        // Before hello_ok, or without the capability, a relay has no business sending these.
        if (this.rawBinaryNegotiated) await this.stageAvailableRevision(message);
        return;
      }
      case "file_change_rejected": {
        // This client uploads over HTTP, so only a subscribe request is answered this way. No snapshot follows.
        this.recoveringRooms.clear();
        this.retriedPausedNames.clear();
        return;
      }
      case "remote_file_delete": {
        await this.retryingLater(message.roomId, () => this.enqueueRemoteApply(async () => {
          this.supersedeStagedPull(message.roomId, message.relativePath, message.version);
          const room = this.deps.getMountedRoom(message.roomId);
          if (!room || isMountedPathBlocked(room, message.relativePath)) return;
          if (this.deps.isCrdtPathProtected?.(message.roomId, message.relativePath)) {
            this.leaveProtectedName(message.roomId, message.relativePath);
            return;
          }
          await this.deps.syncEngine.applyRemoteDelete(
            room,
            { relativePath: message.relativePath, version: message.version, ...(message.deletedSha256 && { deletedSha256: message.deletedSha256 }) },
            message.deletedBy.displayName
          );
          this.deps.onApplied();
        }));
        return;
      }
      case "room_deleted": {
        await this.enqueueRemoteApply(async () => {
          this.desiredSubscriptions.delete(message.roomId);
          this.deps.onRoomDeleted(message.roomId);
        });
        return;
      }
      case "room_access_revoked": {
        await this.enqueueRemoteApply(async () => {
          this.desiredSubscriptions.delete(message.roomId);
          this.deps.onAccessRevoked(message.roomId);
        });
        return;
      }
      case "room_permissions_changed": {
        this.deps.onRoomPermissionsChanged?.(message.roomId);
        return;
      }
      case "room_mode_changed": {
        // Mirror the new flag onto persisted/visible state immediately (see onRoomModeChanged's
        // doc comment) - independent of, and ahead of, the snapshot re-fetch below.
        await this.retryingLater(message.roomId, async () => this.deps.onRoomModeChanged?.(message.roomId, message.crdtEnabled));
        // Contract 1.11's live-toggle path: reuse the existing snapshot-fetch mechanism (a fresh
        // subscribe_room) rather than inventing a partial-update merge - simplest correct behavior,
        // and it's exactly what a client would send on first subscribe anyway.
        if (this.desiredSubscriptions.has(message.roomId)) {
          this.send({ type: "subscribe_room", requestId: createRequestId(), roomId: message.roomId });
        }
        return;
      }
      case "room_file_policy_changed": {
        await this.enqueueRemoteApply(async () => {
          this.deps.onRoomFilePolicyChanged?.(message.roomId, message.blockExecutables,
            Array.isArray(message.blockedFileExtensions) ? message.blockedFileExtensions : undefined);
        });
        return;
      }
      case "crdt_created":
      case "crdt_rejected":
      case "crdt_sync_step1":
      case "crdt_sync_step2":
      case "remote_crdt_update":
      case "crdt_renamed":
      case "remote_crdt_rename":
      case "presence_snapshot":
      case "remote_presence":
      case "presence_rejected": {
        // The three presence types share this clause deliberately: they need the CRDT lane's
        // mounted-room gate and ordering queue too, since a cursor for a room whose local ownership
        // has already ended must not reach the session manager either.
        //
        // An unmount marks MountedRoomState.unmounted before it unsubscribes/disposes. A CRDT
        // message already queued on the socket can therefore arrive after local ownership ended;
        // never let it recreate a session or mutate a retired document for that room.
        const mountedRoom = this.deps.getMountedRoom(message.roomId);
        if (!mountedRoom) return;
        if ("relativePath" in message && message.type !== "crdt_created" && message.type !== "crdt_renamed" && message.type !== "crdt_rejected" &&
          (isMountedPathBlocked(mountedRoom, message.relativePath) || ("oldRelativePath" in message && isMountedPathBlocked(mountedRoom, message.oldRelativePath)))) return;
        if (message.type === "remote_crdt_rename") {
          await this.retryingLater(message.roomId, () => this.enqueueRemoteApply(() => this.applyRemoteRename(message)));
          return;
        }
        await this.enqueueRemoteApply(() => this.deps.crdt?.handleServerMessage(message) ?? Promise.resolve());
        return;
      }
      default:
        return;
    }
  }

  /** Handles one raw file frame. `generation` is the raw binary generation of the socket that received it. */
  private async handleBinaryMessage(frame: Uint8Array, generation: number): Promise<void> {
    if (!this.rawBinaryNegotiated || generation !== this.rawBinaryGeneration) return;
    const relayLimit = Math.min(RAW_WS_MAX_PAYLOAD_BYTES, this.rawBinaryCapability.relayMaxFileBytes() ?? RAW_WS_MAX_PAYLOAD_BYTES);
    let decoded = decodeRawFileFrame(frame, { maxBodyBytes: relayLimit });
    // Above only the limit the relay announced: the metadata still names a revision to pull.
    const overRelayLimit = !decoded.ok && decoded.reason === "body_too_large";
    if (overRelayLimit) decoded = decodeRawFileFrame(frame, { maxBodyBytes: RAW_WS_MAX_PAYLOAD_BYTES });
    if (!decoded.ok) {
      // A failed frame names no room that can be trusted, and any subscribed room may have lost a revision.
      console.warn(`Vault Rooms: received a damaged file message (${decoded.reason}); checking the shared rooms again.`);
      for (const roomId of this.desiredSubscriptions) this.recoverLostFrame(roomId);
      return;
    }
    const { metadata, bytes } = decoded;
    if (!this.rawBinaryCapability.wsEnabled(generation)) {
      // An HTTP pull found that raw support is gone, while the relay keeps sending frames on this socket.
      this.recoverLostFrame(metadata.roomId);
      return;
    }
    if (overRelayLimit) {
      await this.stageAvailableRevision(metadata);
      return;
    }
    const isSameConnection = this.connectionCheck();
    const { roomId, relativePath, version, sha256, updatedBy } = metadata;
    await this.retryingLater(roomId, () => this.enqueueRemoteApply(async () => {
      if (isSameConnection()) await this.applyRevision(roomId, { relativePath, version, sha256, bytes }, updatedBy.displayName);
    }));
  }

  /** Runs `apply`. When it fails, a snapshot later brings what it was about to put in place. */
  private async retryingLater(roomId: string, apply: () => Promise<void>): Promise<void> {
    try {
      await apply();
    } catch (error) {
      this.retryLater(roomId);
      throw error;
    }
  }

  private retryLater(roomId: string): void {
    const retry = this.applyRetries.get(roomId) ?? { count: 0 };
    if (!this.helloAcked || !this.desiredSubscriptions.has(roomId) || retry.timer !== undefined) return;
    this.applyRetries.set(roomId, retry);
    retry.timer = window.setTimeout(() => {
      retry.timer = undefined;
      this.recoverLostFrame(roomId);
    }, 1000 * 2 ** Math.min(retry.count++, MAX_APPLY_RETRY_DOUBLINGS));
  }

  private stopRetrying(roomId: string): void {
    window.clearTimeout(this.applyRetries.get(roomId)?.timer);
    this.applyRetries.delete(roomId);
  }

  /**
   * Asks for the room's full snapshot, which pulls what a frame or an announced download failed to deliver. The
   * relay builds a snapshot after every revision it sent before it, so one open request per room covers all of
   * them. A file that fails while a snapshot is applied is tried again ever more slowly, see `retryLater`.
   */
  private recoverLostFrame(roomId: string): void {
    // A room that is still mounting is not subscribed; its own subscription brings a snapshot.
    if (!this.desiredSubscriptions.has(roomId) || this.recoveringRooms.has(roomId)) return;
    this.recoveringRooms.add(roomId);
    this.refreshRoom(roomId);
  }

  /** Asks for a fresh snapshot of the room, unless one is already on its way. */
  requestSnapshot(roomId: string): void {
    this.recoverLostFrame(roomId);
  }

  /** The relay has no note under an open document's name. Its rename may still be on the way, and a snapshot can
   *  overtake it: follow the note to the name that the snapshot has it under. */
  private async followMissedRenames(room: MountedRoomState, byIdentity: ReadonlyMap<string, RoomFileListEntry>): Promise<void> {
    for (const oldRelativePath of this.deps.crdt?.missingDocuments?.(room.roomId) ?? []) {
      const identity = sharedNoteIdentity(room, oldRelativePath);
      const file = identity && byIdentity.get(identityKey(identity));
      if (!file || portablePathKey(file.relativePath) === portablePathKey(oldRelativePath)) continue;
      try {
        await this.applyRemoteRename({
          type: "remote_crdt_rename", roomId: room.roomId, oldRelativePath, relativePath: file.relativePath, epoch: file.fileIdentity!.epoch,
          renamedBy: { userId: "", displayName: "sync" }
        }, true);
      } catch (error) {
        console.error(`Vault Rooms: could not follow the rename of "${oldRelativePath}"`, toError(error));
      }
    }
  }

  /**
   * Asks for one more snapshot when the file of a paused name changed while the last snapshot downloaded it: the
   * live change that followed was ignored because of the pause. Each name counts once until a snapshot needs no
   * further one, so a file that changes on every attempt cannot keep the requests going. This does not join a
   * request made by `recoverLostFrame`, whose snapshot may be older than the change.
   */
  private retryPausedNames(roomId: string, changedKeys: string[]): void {
    const retried = this.retriedPausedNames.get(roomId) ?? new Set<string>();
    const pending = changedKeys.filter((key) => !retried.has(key));
    if (pending.length === 0) {
      this.retriedPausedNames.delete(roomId);
      return;
    }
    this.retriedPausedNames.set(roomId, new Set([...retried, ...pending]));
    this.refreshRoom(roomId);
  }

  /** Remembers the connection in use now; the result tells whether it still is. */
  private connectionCheck(): () => boolean {
    const generation = this.socketGeneration;
    const socket = this.socket;
    return () => generation === this.socketGeneration && socket === this.socket;
  }

  /** A note left a name that a queued operation of this device holds. The operation settles what happens here, but an
   *  open document must not mix with the next note under that name. An operation that the relay had already carried out
   *  settles nothing, so the name is looked at again afterwards. */
  private leaveProtectedName(roomId: string, relativePath: string, inSnapshot = false): void {
    this.isNameHeld(roomId, relativePath);
    this.deps.crdt?.holdMissingDocument?.(roomId, relativePath);
    this.deps.onProtectedRemoteDelete?.(roomId, relativePath, inSnapshot);
  }

  /** `identified`: the message was made from an identity in the snapshot that is being applied, so it is this device's
   *  note that moved. That snapshot settles the rest, and asking for another one here would never end. */
  private async applyRemoteRename(message: Extract<SyncServerMessage, { type: "remote_crdt_rename" }>, identified = false): Promise<void> {
    const { roomId, oldRelativePath, relativePath } = message;
    const room = this.deps.getMountedRoom(roomId);
    if (!room || isMountedPathBlocked(room, oldRelativePath) || isMountedPathBlocked(room, relativePath)) return;
    if (message.fileIdentity) this.deps.crdt?.rememberSharedRename?.(roomId, relativePath, message.fileIdentity);
    if (this.deps.isCrdtPathProtected?.(roomId, oldRelativePath)) {
      this.leaveProtectedName(roomId, oldRelativePath, identified);
      return;
    }
    if (this.isNameHeld(roomId, relativePath)) {
      // The note has left its old name, though, and must not mix with the next note there.
      this.deps.crdt?.holdMissingDocument?.(roomId, oldRelativePath);
      return;
    }
    if (isRoomBlockedFileType(room, oldRelativePath) || isRoomBlockedFileType(room, relativePath)) {
      // Files of a blocked type stay as they are. A snapshot handles the name whose type is still shared.
      if (!identified) this.recoverLostFrame(roomId);
      return;
    }
    // Left at the old name, a queued note would be sent to whatever the relay has there next, or create it again.
    const queued = isPendingCrdtText(room, oldRelativePath) || isPendingCrdtText(room, relativePath);
    const rename = await this.deps.syncEngine.prepareRemoteRename?.(room, oldRelativePath, relativePath, message.renamedBy.displayName,
      message.epoch, identified ? undefined : this.replacements.get(roomId)?.get(portablePathKey(oldRelativePath)));
    if (rename?.applies === false) {
      // The renamed note was never downloaded here. A snapshot brings it and says what became of the old name.
      if (!identified) this.recoverLostFrame(roomId);
    } else {
      try {
        await this.deps.crdt?.handleServerMessage(message);
      } catch (error) {
        // Another program holds the file.
        await this.deps.syncEngine.leaveRenamedFile?.(room, oldRelativePath, relativePath);
        await this.deps.syncEngine.forgetMissingFile?.(room, relativePath);
        this.deps.onApplied();
        throw error;
      }
      // The user can have renamed or deleted the file in that moment. An open document writes it again by itself.
      if (!rename?.moved && !this.deps.crdt?.isSessionOpen(roomId, relativePath) &&
          await this.deps.syncEngine.forgetMissingFile?.(room, relativePath) && !identified) this.recoverLostFrame(roomId);
    }
    if (queued) this.deps.onApplied();
    if (rename?.moved) this.deps.onSavedDocumentQueued?.(roomId, rename.moved);
  }

  /** True when a queued operation of this device holds the name, so what the relay has there must wait. */
  private isNameHeld(roomId: string, relativePath: string): boolean {
    if (!this.deps.isCrdtPathProtected?.(roomId, relativePath)) return false;
    const names = this.passedOverNames.get(roomId) ?? new Set<string>();
    this.passedOverNames.set(roomId, names.add(relativePath));
    return true;
  }

  /** Remembers a name that is held while the relay has a note there that this device does not have. */
  private passOver(room: MountedRoomState, file: { relativePath: string; fileIdentity?: FileIdentity }): void {
    const tracked = getMountedFileEntry(room, file.relativePath)?.[1];
    if (!tracked || tracked.serverSha256 === null || isReplacedNote(tracked, file)) this.isNameHeld(room.roomId, file.relativePath);
  }

  /** Call when queued operations changed: asks again for what was passed over for a name that is free now. */
  onQueuedOperationsChanged(): void {
    for (const roomId of this.releasedFilesAwaitingReplay) {
      if (this.deps.getMountedRoom(roomId)?.pendingCrdtOperations?.length) continue;
      this.releasedFilesAwaitingReplay.delete(roomId);
      this.recoverLostFrame(roomId);
    }
    for (const [roomId, names] of [...this.passedOverNames]) {
      if ([...names].every((name) => this.deps.isCrdtPathProtected?.(roomId, name))) continue;
      this.passedOverNames.delete(roomId);
      this.recoverLostFrame(roomId);
    }
  }

  /** True when the note this device has under the name is now, on the relay, under a name that a queued operation holds. */
  private isWaitingToFollow(room: MountedRoomState, relativePath: string, byIdentity: ReadonlyMap<string, RoomFileListEntry>): boolean {
    const identity = sharedNoteIdentity(room, relativePath);
    const file = identity && byIdentity.get(identityKey(identity));
    return file !== undefined && portablePathKey(file.relativePath) !== portablePathKey(relativePath) && this.isNameHeld(room.roomId, file.relativePath);
  }

  /** True when snapshots and live changes must leave this path alone. */
  private isPathOffLimits(room: MountedRoomState, relativePath: string, revision?: { fileIdentity?: FileIdentity }): boolean {
    // A queued note waits for its own document, which will never bring the text of a note that replaced it.
    const waits = isPendingCrdtText(room, relativePath) && !(revision && isReplacedNote(getMountedFileEntry(room, relativePath)?.[1], revision));
    return isMountedPathBlocked(room, relativePath) || waits ||
      Boolean(this.deps.isCrdtPathProtected?.(room.roomId, relativePath));
  }

  /** Applies one received revision by the rules of a live change, whichever encoding carried it. Runs on the remote apply chain. */
  private async applyRevision(roomId: string, remote: RemoteFileContent, author: string, crdtEpoch?: number): Promise<void> {
    this.supersedeStagedPull(roomId, remote.relativePath, remote.version);
    const room = this.deps.getMountedRoom(roomId);
    if (!room) return;
    if (this.isPathOffLimits(room, remote.relativePath, remote)) return this.passOver(room, remote);
    // An open CRDT session owns the path; otherwise apply the materialized fallback.
    // Record the document's epoch BEFORE writing anything to disk. That write makes this
    // device's own vault watcher fire a local "create"/"modify", which calls ensureSession -
    // and without a known epoch that would crdt_create a path the server already has a document
    // at. Once collisions auto-renamed instead of failing, each such collision produced a fresh
    // suffixed name that gets announced back, escalating without bound.
    if (crdtEpoch !== undefined) {
      this.deps.crdt?.registerKnownEpoch(roomId, remote.relativePath, crdtEpoch, remote.fileIdentity?.fileId);
    }
    const tracked = getMountedFileEntry(room, remote.relativePath)?.[1];
    const awaiting = this.deps.crdt?.isAwaitingVerification?.(roomId, remote.relativePath) ?? false;
    // An open document that waits because another note took its name goes with this revision, for example after
    // that note's first download failed.
    if (this.deps.crdt?.isSessionOpen(roomId, remote.relativePath) && !(awaiting && isReplacedNote(tracked, remote))) {
      if (awaiting) return;
      if (!tracked || (tracked.serverSha256 === null && !tracked.localDeleted && !tracked.dirty)) {
        // The document came with a live update, so no download recorded its note. Without a record, deleting it here
        // would never reach the relay.
        room.files[getMountedFileEntry(room, remote.relativePath)?.[0] ?? remote.relativePath] = {
          serverVersion: remote.version, serverSha256: remote.sha256, localSha256: null, dirty: false,
          ...(remote.fileIdentity && { fileIdentity: remote.fileIdentity })
        };
        this.deps.onApplied();
      } else if (remote.fileIdentity && (isReplacedNote(tracked, remote) || (!tracked.fileIdentity && tracked.serverSha256 !== null && !tracked.localDeleted))) {
        // The rename or delete that freed the name came first on this connection, so the document is this note's.
        tracked.fileIdentity = remote.fileIdentity;
        this.deps.onApplied();
      }
      const seen = getMountedFileEntry(room, remote.relativePath)?.[1];
      if (seen && !awaiting && seen.seenSha256 !== remote.sha256) {
        seen.seenSha256 = remote.sha256;
        this.deps.onApplied();
      }
      await this.deps.crdt.confirmText?.(roomId, remote.relativePath, remote.sha256);
      return;
    }
    if (tracked?.dirty && tracked.serverSha256 !== null && !tracked.localDeleted && !tracked.syncError && this.deps.isOwnVersionKept?.(roomId)) {
      // The owner's edit is about to be sent, and the relay will put it in place of this revision.
      this.passOverForEdit(roomId, remote.relativePath);
      return;
    }
    const file = { relativePath: remote.relativePath, version: remote.version, sha256: remote.sha256, deleted: false, crdtEpoch, fileIdentity: remote.fileIdentity };
    if (await this.deps.syncEngine.queueSavedDocument?.(room, file)) {
      this.deps.onApplied();
      this.deps.onSavedDocumentQueued?.(roomId, file);
      return;
    }
    await this.deps.syncEngine.applyRemoteChange(room, remote, author);
    this.deps.onApplied();
  }

  /** Leaves a file with an edit that is not sent yet to the push. If the edit is undone, the revision still has to come. */
  private passOverForEdit(roomId: string, relativePath: string): void {
    const keys = this.passedOverForEdits.get(roomId) ?? new Set<string>();
    this.passedOverForEdits.set(roomId, keys.add(portablePathKey(relativePath)));
  }

  /** Starts the download of one announced revision. The apply chain only decides on it and never waits for it. */
  private async stageAvailableRevision(revision: AvailableRevision): Promise<void> {
    const { roomId, relativePath, version } = revision;
    const isSameConnection = this.connectionCheck();
    await this.enqueueRemoteApply(async () => {
      // While a room mounts it is unsubscribed and has no watcher yet. A download started now could end in that
      // time and overwrite an unnoticed edit; the snapshot after the mount brings this revision instead.
      if (!this.desiredSubscriptions.has(roomId)) return;
      const room = this.deps.getMountedRoom(roomId);
      if (!room || !isSameConnection() || this.isPathOffLimits(room, relativePath) || isRoomBlockedFileType(room, relativePath)) return;
      if (this.deps.crdt?.isSessionOpen(roomId, relativePath)) return;
      const local = getMountedFileEntry(room, relativePath)?.[1];
      if (local && local.serverVersion >= version) return;
      let pulls = this.stagedPulls.get(roomId);
      if (!pulls) this.stagedPulls.set(roomId, (pulls = new Map<string, StagedPull>()));
      const key = portablePathKey(relativePath);
      const underWay = pulls.get(key);
      if (underWay && underWay.version >= version) return;
      const pull: StagedPull = { version, live: local !== undefined && local.serverSha256 !== null };
      pulls.set(key, pull);
      void this.pullAvailableRevision(room, revision, pull, () => isSameConnection() && this.deps.getMountedRoom(roomId) === room);
    });
  }

  /** `started`: the download, when it is already under way. */
  private async pullAvailableRevision(
    room: MountedRoomState, revision: Pick<AvailableRevision, "roomId" | "relativePath" | "version" | "updatedBy"> & { sha256: string | null }, pull: StagedPull,
    isCurrent: () => boolean, started?: PulledFile
  ): Promise<void> {
    const { roomId, relativePath, updatedBy } = revision;
    const key = portablePathKey(relativePath);
    const isNewest = () => this.stagedPulls.get(roomId)?.get(key) === pull;
    pull.pending = (pull.pending ?? 0) + 1;
    try {
      const api = this.deps.getApi();
      const content = await (started ?? pullRemoteFile(api, room, revision, api.rawBinary?.capability.generation() ?? 0));
      // A revision that moved on is followed by its own message.
      if (content === "retry_later") return;
      if (content === "check_failed") {
        pull.needsRecovery = true;
        return;
      }
      await this.retryingLater(roomId, () => this.enqueueRemoteApply(async () => {
        if (!isCurrent() || !isNewest()) return;
        // Tracking of a synced file that disappeared means this device deleted or renamed the file while it downloaded.
        if (pull.live && !getMountedFileEntry(room, relativePath)) return;
        await this.applyRevision(roomId, content, updatedBy.displayName);
      }));
    } catch (error) {
      if (!isCurrent() || UNREADABLE_FILE_CODES.has((error as { code?: unknown } | null)?.code)) return;
      console.error(`Vault Rooms: failed to sync "${relativePath}"`, toError(error));
      pull.needsRecovery = true;
    } finally {
      pull.pending -= 1;
      if (isNewest() && pull.pending === 0) {
        this.stagedPulls.get(roomId)?.delete(key);
        if (isCurrent() && pull.needsRecovery) this.recoverLostFrame(roomId);
      }
    }
  }

  /** Drops a download that the given revision or tombstone has made obsolete, even if tracking forgets the latter. */
  private supersedeStagedPull(roomId: string, relativePath: string, version: number): void {
    const pulls = this.stagedPulls.get(roomId);
    const key = portablePathKey(relativePath);
    const pull = pulls?.get(key);
    if (pull && pull.version <= version) pulls?.delete(key);
  }

  /** Passthrough for the CRDT session bridge to send client->server CRDT-lane messages through
   *  this socket's normal send() (which already guards on OPEN readyState) - kept as its own method
   *  rather than exposing send() itself, since send() is otherwise private implementation detail. */
  /** Returns false when the socket wasn't open, so the CRDT lane can fail the request instead of waiting for
   *  a reply that was never asked for. A silently dropped `crdt_rename` used to park its promise forever:
   *  `renameChains` then held a never-settling link and every later `ensureSession` for that path hung too,
   *  which only unblocked on the *next* disconnect. */
  sendCrdtMessage(message: SyncClientMessage): boolean {
    return this.send(message);
  }

  private enqueueRemoteApply(operation: () => Promise<void>): Promise<void> {
    const execution = this.remoteApplyChain.then(operation);
    this.remoteApplyChain = execution.catch(() => undefined);
    return execution;
  }

  /** The download's result, or "slow" when that takes too long. */
  private async resultOrSlow<T>(download: Promise<T>): Promise<T | "slow"> {
    let giveUp!: () => void;
    const slow = new Promise<"slow">((resolve) => { giveUp = () => resolve("slow"); });
    this.downloadWaits.add(giveUp);
    const timer = window.setTimeout(giveUp, SLOW_DOWNLOAD_MS);
    try {
      return await Promise.race([download, slow]);
    } finally {
      window.clearTimeout(timer);
      this.downloadWaits.delete(giveUp);
    }
  }

  /** Lets the slow download of a paused name go on. A snapshot is asked for once it is done. */
  private keepPausedDownload(
    room: MountedRoomState, file: { relativePath: string; version: number; sha256: string | null }, download: PulledFile, isCurrent: () => boolean
  ): void {
    const { roomId } = room;
    const key = portablePathKey(file.relativePath);
    const downloads = this.pausedDownloads.get(roomId) ?? new Map<string, PausedDownload>();
    this.pausedDownloads.set(roomId, downloads);
    // One that was started again counts together with the first: whichever is done first is used.
    const known = downloads.get(key);
    const entry: PausedDownload = known && known.room === room && known.version === file.version && known.sha256 === file.sha256
      ? known : { room, version: file.version, sha256: file.sha256, startedAt: 0 };
    entry.startedAt = Date.now();
    downloads.set(key, entry);
    download.then((content) => {
      if (entry.content !== undefined || !isCurrent() || downloads.get(key) !== entry) return;
      entry.content = content;
      this.recoverLostFrame(roomId);
    }, () => { entry.startedAt = 0; });
  }

  /** What an earlier snapshot has downloaded for a paused name, or "slow" while that is still under way. Undefined when
   *  it has to be downloaded (again). */
  private takePausedDownload(room: MountedRoomState, file: { relativePath: string; version: number; sha256: string | null }): Awaited<PulledFile> | "slow" | undefined {
    const downloads = this.pausedDownloads.get(room.roomId);
    const key = portablePathKey(file.relativePath);
    const entry = downloads?.get(key);
    if (!entry || entry.room !== room || entry.version !== file.version || entry.sha256 !== file.sha256) {
      downloads?.delete(key);
      return undefined;
    }
    if (entry.content !== undefined) return entry.content;
    return Date.now() - entry.startedAt < HANGING_DOWNLOAD_MS ? "slow" : undefined;
  }

  /** Returns false when it stopped early because `isCurrent` no longer holds: the mount or the connection is gone. */
  private async reconcileSnapshot(
    room: MountedRoomState,
    files: Extract<SyncServerMessage, { type: "room_snapshot" }>["files"],
    byIdentity: ReadonlyMap<string, RoomFileListEntry>,
    previousCollisions: Set<string>,
    isCurrent: () => boolean
  ): Promise<boolean> {
    const { roomId } = room;
    const api = this.deps.getApi();
    const generation = api.rawBinary?.capability.generation() ?? 0;
    let changed = previousCollisions.size !== (room.pathCollisionKeys?.length ?? 0) ||
      (room.pathCollisionKeys ?? []).some((key) => !previousCollisions.has(key));
    const liveKeys = new Set(files.filter((file) => !file.deleted).map((file) => portablePathKey(file.relativePath)));
    const changedPausedKeys: string[] = [];
    let failed = false;
    const missing = new Set((this.deps.crdt?.missingDocuments?.(roomId) ?? []).map(portablePathKey));
    for (const file of files) {
      if (!isCurrent()) break;
      if (file.deleted && liveKeys.has(portablePathKey(file.relativePath))) continue;
      try {
        const recovering = previousCollisions.has(portablePathKey(file.relativePath));
        if (isMountedPathBlocked(room, file.relativePath, recovering)) continue;
        if (recovering) {
          await this.deps.syncEngine.preserveRecoveredLocalFile(room, file, this.server.deviceName);
          if (!isCurrent()) break;
        }
        const isBack = !recovering && this.deps.syncEngine.withdrawOutdatedDelete?.(room, file) === true;
        if (isBack) {
          changed = true;
          this.deps.onDeleteWithdrawn?.(roomId, file.relativePath);
        }
        if (this.deps.isCrdtPathProtected?.(roomId, file.relativePath)) {
          if (!file.deleted) {
            // A waiting rename needs the identity. The versions under a name only go up, also from one note to the next.
            if (rememberSyncedFileIdentity(getMountedFileEntry(room, file.relativePath)?.[1], file)) changed = true;
            this.passOver(room, file);
          }
          continue;
        }
        if (file.deleted && this.isWaitingToFollow(room, file.relativePath, byIdentity)) continue;
        // An open document reconnects by itself unless its note was already queued.
        if (!recovering && (isPendingCrdtText(room, file.relativePath) || !this.deps.crdt?.isSessionOpen(roomId, file.relativePath)) &&
            await this.deps.syncEngine.queueSavedDocument?.(room, file)) changed = true;
        if (!isCurrent()) break;
        const local = getMountedFileEntry(room, file.relativePath)?.[1];
        if (!recovering && !file.deleted && room.crdtEnabled === false && local && isPendingCrdtText(room, file.relativePath) &&
            [local.serverSha256, local.sharedSha256, local.seenSha256].includes(file.sha256)) {
          local.serverVersion = file.version;
          local.serverSha256 = file.sha256;
          changed = true;
          continue;
        }
        if (!recovering && room.crdtEnabled !== false && shouldDeferPendingCrdtText(room, file)) continue;
        // The relay takes no edit of a file that was deleted, so applying the delete is what keeps the edit, as a copy.
        const isEditOfDeleted = file.deleted && local?.dirty && !local.localDeleted && local.serverSha256 !== null && file.version > local.serverVersion;
        if (!recovering && !isEditOfDeleted && (local?.dirty && !local.syncError && !local.awaitingRemoteDelete || local?.localDeleted) &&
            !(file.deleted && local?.localDeleted && !local.renamedToRelativePath)) {
          // A local edit or delete is pending push; let the normal push/conflict path reconcile
          // this file instead of auto-applying the remote state over it (which would otherwise
          // silently resurrect a file the user just deleted, or clobber an unpushed edit).
          if (local.serverVersion !== file.version || local.serverSha256 !== file.sha256) this.passOverForEdit(roomId, file.relativePath);
          continue;
        }
        if (file.deleted) {
          this.supersedeStagedPull(roomId, file.relativePath, file.version);
          // A document received without its file has no tracking, but its note is gone all the same.
          if (await this.deps.syncEngine.settleReleasedCrdtFile?.(room, file.relativePath, file.version, "sync")) changed = true;
          if (local ? local.serverSha256 !== null : missing.has(portablePathKey(file.relativePath))) {
            const { relativePath, version, deletedSha256 } = file;
            await this.deps.syncEngine.applyRemoteDelete(room, { relativePath, version, ...(deletedSha256 && { deletedSha256 }) }, "sync", true, recovering);
            changed = true;
          } else if (local && file.deletedSha256 && file.version >= local.serverVersion &&
              (local.serverVersion !== file.version || local.deletedSha256 !== file.deletedSha256)) {
            local.deletedSha256 = file.deletedSha256;
            local.serverVersion = file.version;
            changed = true;
          }
          if (recovering) completePathRecovery(room, file.relativePath);
          continue;
        }
        if (rememberSyncedFileIdentity(local, file)) changed = true;
        // A live CRDT session owns this path. Its reconnect handshake merges the authoritative
        // Y.Doc state in both directions; applying the coarser materialized snapshot to disk first
        // can make Obsidian reload the bound editor and erase edits made while disconnected.
        if (!isPendingCrdtText(room, file.relativePath) && !isReplacedNote(local, file) && file.crdtEpoch !== undefined &&
            this.deps.crdt?.isSessionOpen(roomId, file.relativePath)) {
          continue;
        }
        if (isPendingCrdtText(room, file.relativePath) || previousCollisions.has(portablePathKey(file.relativePath)) || !local ||
            local.serverVersion !== file.version || local.serverSha256 !== file.sha256) {
          const staged = recovering ? undefined : this.stagedPulls.get(roomId)?.get(portablePathKey(file.relativePath));
          // An earlier snapshot has started it, and it is applied when it is done. Started over each time, it never would be.
          if (staged?.startedAt !== undefined && staged.version === file.version && Date.now() - staged.startedAt < HANGING_DOWNLOAD_MS) continue;
          const earlier = recovering ? this.takePausedDownload(room, file) : undefined;
          const download = earlier ? undefined : pullRemoteFile(api, room, file, generation);
          const content = download ? await this.resultOrSlow(download) : earlier!;
          if (!isCurrent()) {
            void download?.catch(() => undefined);
            break;
          }
          if (content === "slow") {
            // The other files must not wait for it. A paused name is only settled by a snapshot, though.
            if (recovering) {
              if (download) this.keepPausedDownload(room, file, download, isCurrent);
              (room.pathRecoveryErrors ??= {})[portablePathKey(file.relativePath)] = "The download is taking too long. It will be tried again.";
              failed = changed = true;
              continue;
            }
            // One that was started again shares the entry with the first, so whichever is done first is applied.
            const pull: StagedPull = staged?.version === file.version ? staged : { version: file.version, live: local !== undefined && local.serverSha256 !== null };
            pull.startedAt = Date.now();
            let pulls = this.stagedPulls.get(roomId);
            if (!pulls) this.stagedPulls.set(roomId, (pulls = new Map<string, StagedPull>()));
            pulls.set(portablePathKey(file.relativePath), pull);
            void this.pullAvailableRevision(room, { ...file, roomId, updatedBy: { userId: "", displayName: "sync" } }, pull, isCurrent, download);
            continue;
          }
          if (recovering) this.pausedDownloads.get(roomId)?.delete(portablePathKey(file.relativePath));
          if (content === "retry_later" || content === "check_failed") {
            // A revision that moved on follows as its own live change. A paused name ignores that change, so it
            // needs another snapshot. A download that failed its check waits for the next one.
            if (recovering) {
              if (content === "retry_later") changedPausedKeys.push(portablePathKey(file.relativePath));
              (room.pathRecoveryErrors ??= {})[portablePathKey(file.relativePath)] = content === "retry_later"
                ? "The shared file changed while it was downloading. It will be tried again."
                : "The download did not match the server's file. It will be tried again.";
              changed = true;
            }
            continue;
          }
          // The checks above were made before the download. What the user did since goes through the normal
          // push and conflict path; a recovering name keeps the current file as a copy while applying.
          const current = getMountedFileEntry(room, file.relativePath)?.[1];
          if (!recovering && (current?.dirty && !current.syncError && !current.awaitingRemoteDelete || current?.localDeleted)) {
            this.passOverForEdit(roomId, file.relativePath);
            continue;
          }
          if (isMountedPathBlocked(room, file.relativePath, recovering) || this.deps.isCrdtPathProtected?.(roomId, file.relativePath) ||
              (!recovering && shouldDeferPendingCrdtText(room, file))) continue;
          if (!isPendingCrdtText(room, file.relativePath) && !isReplacedNote(current, file) && file.crdtEpoch !== undefined &&
              this.deps.crdt?.isSessionOpen(roomId, file.relativePath)) continue;
          this.supersedeStagedPull(roomId, file.relativePath, content.version);
          // Asked for after this device had the newer version, the relay has gone back to an older one.
          const isOlder = !recovering && current !== undefined && current === local && current.serverSha256 !== null && content.version < current.serverVersion;
          if (isOlder) await this.deps.syncEngine.returnToOlderVersion?.(room, content, this.server.deviceName);
          else await this.deps.syncEngine.applyRemoteChange(room, content, "sync", true, recovering);
          changed = true;
        }
        if (recovering) completePathRecovery(room, file.relativePath);
      } catch (error) {
        if (!isCurrent()) break;
        if (previousCollisions.has(portablePathKey(file.relativePath))) {
          (room.pathRecoveryErrors ??= {})[portablePathKey(file.relativePath)] = toError(error).message;
          changed = true;
        }
        if (!UNREADABLE_FILE_CODES.has((error as { code?: unknown } | null)?.code)) failed = true;
        console.error(`Vault Rooms: failed to reconcile snapshot file "${file.relativePath}"`, toError(error));
      }
    }
    try {
      if (isCurrent() && await this.deps.syncEngine.removeFilesLeftBehind?.(room, files, this.server.deviceName)) changed = true;
    } catch (error) {
      failed = true;
      console.error("Vault Rooms: could not remove the old file of a renamed note yet", toError(error));
    }
    const finished = isCurrent();
    if (finished && room.pendingCrdtOperations?.length && Object.keys(room.releasedCrdtFiles ?? {}).length > 0) {
      this.releasedFilesAwaitingReplay.add(roomId);
    }
    if (finished) this.retryPausedNames(roomId, changedPausedKeys);
    if (finished && failed) this.retryLater(roomId);
    else if (finished) this.stopRetrying(roomId);
    if (finished && await this.deps.syncEngine.recoverAbsentSnapshotPaths(room, files, this.server.deviceName)) changed = true;
    if (changed) {
      this.deps.onApplied();
    }
    return finished;
  }
}

export function openSyncSocket(server: ServerConnection): WebSocket {
  const pinned = pinnedInfoForServer(server);
  if (!pinned) {
    const socket = new WebSocket(toWsUrl(server.baseUrl));
    socket.binaryType = "arraybuffer";
    return socket;
  }
  assertPinMaterial(pinned);
  const options: NodeWebSocket.ClientOptions & { servername: string } = {
    ca: certDerBase64UrlToPem(pinned.identityCertificateDer),
    servername: pinned.tlsName,
    rejectUnauthorized: true
  };
  return new NodeWebSocket(toWsUrl(server.baseUrl), options) as unknown as WebSocket;
}

function pinnedInfoForServer(server: ServerConnection): PinnedServerInfo | undefined {
  if (server.securityMode !== "pinned-tls") {
    return undefined;
  }
  if (!server.tlsName || !server.identityCertificateDer || !server.pinnedIdentitySpkiSha256) {
    throw new InvalidPinMaterialError();
  }
  return {
    tlsName: server.tlsName,
    identityCertificateDer: server.identityCertificateDer,
    pinnedIdentitySpkiSha256: server.pinnedIdentitySpkiSha256
  };
}

export function toWsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/^http/, "ws").replace(/\/+$/, "")}/sync`;
}

function createRequestId(): string {
  return typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `req_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
