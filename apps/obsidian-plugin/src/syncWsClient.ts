import { PRODUCT_VERSION, portablePathKey, type SyncClientMessage, type SyncServerMessage } from "@vault-rooms/protocol";
import { WebSocket as NodeWebSocket } from "ws";
import { requestUrlWithTimeout, type RelayApiClient } from "./apiClient.js";
import type { CrdtWsBridge } from "./crdtSession.js";
import {
  assertPinMaterial,
  InvalidPinMaterialError,
  pinnedRequest,
  type PinnedServerInfo
} from "./pinnedTransport.js";
import { certDerBase64UrlToPem } from "vault-rooms-relay/embedded-core";
import type { ServerConnection } from "./settings.js";
import type { MountedRoomState } from "./syncClient.js";
import { collisionRecoveryPaths, completePathRecovery, getMountedFileEntry, rememberSyncedFileIdentity, isMountedPathBlocked, updatePathCollisionKeys, VaultSyncEngine } from "./syncClient.js";

export type SyncConnectionState = "connected" | "connecting" | "offline";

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
  onRevoked: (reason: ConnectionRevocationReason) => void;
  /** Called when the owner/admin deletes a room that this device has mounted or subscribed to. */
  onRoomDeleted: (roomId: string) => void;
  /** Called when this device's grant to a still-existing room is revoked (e.g. removed from the team that granted it). */
  onAccessRevoked: (roomId: string) => void;
  /** Called whenever the live-sync connection state changes, so the panel can show it. */
  onStateChange?: (state: SyncConnectionState) => void;
  onSecurityUpgradeAvailable?: () => void;
  onPinnedTransportFailure?: (error: Error) => Promise<"retry" | "normal" | "stop">;
  onHelloOk?: () => void;
  /** Pending offline CRDT structural/content paths are not owned by snapshot CAS reconciliation. */
  isCrdtPathProtected?: (roomId: string, relativePath: string) => boolean;
  /** A remote delete skipped because the path is protected. Must not block. */
  onProtectedRemoteDelete?: (roomId: string, relativePath: string) => void;
  /** Fired after epoch registration and CAS reconciliation. Must stay synchronous/non-blocking:
   *  replay waits for later ACK frames, which this socket can only process after this handler returns. */
  onRoomSnapshotApplied?: (roomId: string, crdtOperationReceiptsSupported: boolean) => void;
  /** Applies a pushed room-mode change immediately. */
  onRoomModeChanged?: (roomId: string, crdtEnabled: boolean) => void;
  /** Applies a pushed "Block programs and scripts" change, in order with remote file changes. */
  onRoomFilePolicyChanged?: (roomId: string, blockExecutables: boolean, blockedFileExtensions: string[] | undefined) => void;
  /** Bridges CRDT messages and reconnect handshakes. */
  crdt?: CrdtWsBridge;
};

const MIN_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const HEALTH_PROBE_TIMEOUT_MS = 2500;
const HELLO_ACK_TIMEOUT_MS = 10_000;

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

  constructor(
    private readonly server: ServerConnection,
    private readonly deps: RoomSyncSocketDeps
  ) {}

  /** False until hello_ok says the relay accepts `guard` on POST files/delete. */
  supportsGuardedJournalDeletes(): boolean {
    return this.guardedJournalDeletes;
  }

  supportsGuardedMarkdownDeletes(): boolean {
    return this.guardedMarkdownDeletes;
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
    this.setState("offline");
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
        capabilities: { crdt: true, presence: true, extendedBinarySync: true, portablePaths: true }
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
            await this.handleMessage(String(event.data));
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
        await this.enqueueRemoteApply(async () => {
          const room = this.deps.getMountedRoom(message.roomId);
          if (!room) return;
          const previousPaths = collisionRecoveryPaths(room);
          const previousCollisions = new Set(previousPaths.map(portablePathKey));
          updatePathCollisionKeys(room, message.files);
          await this.deps.crdt?.handleRoomSnapshot(message.roomId, message.files, previousPaths);
          await this.reconcileSnapshot(message.roomId, message.files, previousCollisions);
        });
        this.deps.onRoomSnapshotApplied?.(message.roomId, this.crdtOperationReceiptsSupported);
        return;
      }
      case "remote_file_change": {
        await this.enqueueRemoteApply(async () => {
          const room = this.deps.getMountedRoom(message.roomId);
          if (!room || isMountedPathBlocked(room, message.relativePath)) return;
          if (this.deps.isCrdtPathProtected?.(message.roomId, message.relativePath)) return;
          // An open CRDT session owns the path; otherwise apply the materialized fallback.
          // Record the document's epoch BEFORE writing anything to disk. That write makes this
          // device's own vault watcher fire a local "create"/"modify", which calls ensureSession -
          // and without a known epoch that would crdt_create a path the server already has a document
          // at. Once collisions auto-renamed instead of failing, each such collision produced a fresh
          // suffixed name that gets announced back, escalating without bound.
          if (message.crdtEpoch !== undefined) {
            this.deps.crdt?.registerKnownEpoch(message.roomId, message.relativePath, message.crdtEpoch);
          }
          if (this.deps.crdt?.isSessionOpen(message.roomId, message.relativePath)) {
            if (rememberSyncedFileIdentity(getMountedFileEntry(room, message.relativePath)?.[1], message)) this.deps.onApplied();
            return;
          }
          await this.deps.syncEngine.applyRemoteChange(
            room,
            {
              relativePath: message.relativePath,
              version: message.version,
              sha256: message.sha256,
              content: message.content,
              contentEncoding: message.contentEncoding,
              ...(message.fileIdentity && { fileIdentity: message.fileIdentity })
            },
            message.updatedBy.displayName
          );
          this.deps.onApplied();
        });
        return;
      }
      case "remote_file_delete": {
        await this.enqueueRemoteApply(async () => {
          const room = this.deps.getMountedRoom(message.roomId);
          if (!room || isMountedPathBlocked(room, message.relativePath)) return;
          if (this.deps.isCrdtPathProtected?.(message.roomId, message.relativePath)) {
            this.deps.onProtectedRemoteDelete?.(message.roomId, message.relativePath);
            return;
          }
          await this.deps.syncEngine.applyRemoteDelete(
            room,
            { relativePath: message.relativePath, version: message.version },
            message.deletedBy.displayName
          );
          this.deps.onApplied();
        });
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
      case "room_mode_changed": {
        // Mirror the new flag onto persisted/visible state immediately (see onRoomModeChanged's
        // doc comment) - independent of, and ahead of, the snapshot re-fetch below.
        this.deps.onRoomModeChanged?.(message.roomId, message.crdtEnabled);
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
        if (
          message.type === "remote_crdt_rename" &&
          (this.deps.isCrdtPathProtected?.(message.roomId, message.oldRelativePath) ||
            this.deps.isCrdtPathProtected?.(message.roomId, message.relativePath))
        ) {
          return;
        }
        await this.enqueueRemoteApply(() => this.deps.crdt?.handleServerMessage(message) ?? Promise.resolve());
        return;
      }
      default:
        return;
    }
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

  private async reconcileSnapshot(
    roomId: string,
    files: Extract<SyncServerMessage, { type: "room_snapshot" }>["files"],
    previousCollisions = new Set<string>()
  ): Promise<void> {
    const room = this.deps.getMountedRoom(roomId);
    if (!room) {
      return;
    }
    const api = this.deps.getApi();
    let changed = previousCollisions.size !== (room.pathCollisionKeys?.length ?? 0) ||
      (room.pathCollisionKeys ?? []).some((key) => !previousCollisions.has(key));
    const liveKeys = new Set(files.filter((file) => !file.deleted).map((file) => portablePathKey(file.relativePath)));
    for (const file of files) {
      if (file.deleted && liveKeys.has(portablePathKey(file.relativePath))) continue;
      try {
        const recovering = previousCollisions.has(portablePathKey(file.relativePath));
        if (isMountedPathBlocked(room, file.relativePath, recovering)) continue;
        if (recovering) {
          await this.deps.syncEngine.preserveRecoveredLocalFile(room, file, this.server.deviceName);
        }
        if (this.deps.isCrdtPathProtected?.(roomId, file.relativePath)) {
          continue;
        }
        const local = getMountedFileEntry(room, file.relativePath)?.[1];
        if (!recovering && (local?.dirty || local?.localDeleted)) {
          // A local edit or delete is pending push; let the normal push/conflict path reconcile
          // this file instead of auto-applying the remote state over it (which would otherwise
          // silently resurrect a file the user just deleted, or clobber an unpushed edit).
          continue;
        }
        if (file.deleted) {
          if (local && local.serverSha256 !== null) {
            await this.deps.syncEngine.applyRemoteDelete(room, { relativePath: file.relativePath, version: file.version }, "sync", true, recovering);
            changed = true;
          }
          if (recovering) completePathRecovery(room, file.relativePath);
          continue;
        }
        if (rememberSyncedFileIdentity(local, file)) changed = true;
        // A live CRDT session owns this path. Its reconnect handshake merges the authoritative
        // Y.Doc state in both directions; applying the coarser materialized snapshot to disk first
        // can make Obsidian reload the bound editor and erase edits made while disconnected.
        if (file.crdtEpoch !== undefined && this.deps.crdt?.isSessionOpen(roomId, file.relativePath)) {
          continue;
        }
        if (previousCollisions.has(portablePathKey(file.relativePath)) || !local || local.serverVersion !== file.version || local.serverSha256 !== file.sha256) {
          const content = await api.readFile(roomId, file.relativePath);
          await this.deps.syncEngine.applyRemoteChange(room, content, "sync", true, recovering);
          changed = true;
        }
        if (recovering) completePathRecovery(room, file.relativePath);
      } catch (error) {
        if (previousCollisions.has(portablePathKey(file.relativePath))) {
          (room.pathRecoveryErrors ??= {})[portablePathKey(file.relativePath)] = toError(error).message;
          changed = true;
        }
        console.error(`Vault Rooms: failed to reconcile snapshot file "${file.relativePath}"`, toError(error));
      }
    }
    if (await this.deps.syncEngine.recoverAbsentSnapshotPaths(room, files, this.server.deviceName)) changed = true;
    if (changed) {
      this.deps.onApplied();
    }
  }
}

export function openSyncSocket(server: ServerConnection): WebSocket {
  const pinned = pinnedInfoForServer(server);
  if (!pinned) {
    return new WebSocket(toWsUrl(server.baseUrl));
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
