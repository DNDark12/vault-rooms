import type { FastifyInstance } from "fastify";
import {
  AppError,
  contentTypeForPath,
  isCrdtEligiblePath,
  isLegacyEligiblePath,
  isValidBase64,
  normalizeRelativePath,
  rawSha256,
  type SyncClientMessage
} from "@vault-rooms/protocol";
import { createId } from "@vault-rooms/protocol";
import type { DevicePrincipal, RelayRepository } from "../db/repositories/relayRepository.js";
import type { RoomRow } from "../db/schema.js";
import { requestTransport, type RequestTransport } from "../routes/security.routes.js";
import { authenticateActiveDeviceToken } from "../services/authService.js";
import { assertRoomPermission, hasRoomPermission } from "../services/policyService.js";
import { roomSnapshot, visibleRoomFiles } from "../services/roomSnapshot.js";
import { formatFileLimit } from "../services/userFacingMessages.js";
import { fileContentByteLength } from "../services/fileContentSize.js";
import { deliverBinaryRevision } from "./binaryDelivery.js";
import { ConnectionRegistry, sendJson, type SyncConnection, type SyncSocket } from "./connectionRegistry.js";
import type { CrdtDocManager } from "./crdtDocManager.js";
import type { PresenceService } from "./presenceService.js";
import { decodeTransportContent, type ContentWriteService } from "../storage/contentWriteService.js";

const MAX_HELLO_CHARS = 64 * 1024;

export type SyncTimerHost = {
  setInterval(callback: () => void, delayMs: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
};

export function registerSyncRoutes(
  app: FastifyInstance,
  repo: RelayRepository,
  registry: ConnectionRegistry,
  options: {
    maxFileBytes: number;
    maxConnections: number;
    timerHost: SyncTimerHost;
    crdtDocManager: CrdtDocManager;
    presenceService: PresenceService;
    contentWriteService: ContentWriteService;
    withDbAccess?: <T>(operation: () => T | Promise<T>) => Promise<T>;
  }
): void {
  app.get("/sync", { websocket: true }, (socket, request) => {
    handleSyncSocket(socket, repo, registry, { ...options, transport: requestTransport(request) });
  });
}

export function handleSyncSocket(
  socket: SyncSocket & {
    on(event: "message", listener: (raw: { toString(): string }) => void): void;
    on(event: "close", listener: () => void): void;
  },
  repo: RelayRepository,
  registry: ConnectionRegistry,
  options: {
    maxFileBytes: number;
    maxConnections: number;
    transport: RequestTransport;
    timerHost: SyncTimerHost;
    crdtDocManager: CrdtDocManager;
    presenceService: PresenceService;
    contentWriteService: ContentWriteService;
    withDbAccess?: <T>(operation: () => T | Promise<T>) => Promise<T>;
  }
): void {
  if (registry.size() >= options.maxConnections) {
    socket.close(1013, "Too many connections");
    return;
  }

  const connection: SyncConnection = {
    id: createId("req"),
    socket,
    principal: null,
    subscriptions: new Set(),
    capabilities: { crdt: false, presence: false, extendedBinarySync: false, rawBinarySyncV1: false },
    rawBinaryMaxPayloadBytes: 0
  };
  registry.add(connection);

  let helloTimeout: unknown = options.timerHost.setTimeout(() => {
    helloTimeout = undefined;
    if (!connection.principal) {
      socket.close(1008, "Authentication timeout");
    }
  }, 10_000);
  const clearHelloTimeout = (): void => {
    if (helloTimeout !== undefined) {
      options.timerHost.clearTimeout(helloTimeout);
      helloTimeout = undefined;
    }
  };

  const ping = options.timerHost.setInterval(() => {
    if (socket.readyState === socket.OPEN) {
      socket.ping();
    }
  }, 30_000);

  socket.on("message", (raw) => {
    // handleMessage is async and this listener can't await it, so any rejection it produces
    // (a thrown error inside a message-type branch that isn't already caught locally) would
    // otherwise become an unhandled promise rejection - which, running inside the Obsidian
    // plugin's own process, risks taking down more than just this one connection. Every
    // message-type branch below also has its own try/catch for a clean client-facing
    // rejection; this is the last-resort backstop for anything that slips past those.
    const handle = () => handleMessage(repo, registry, connection, { ...options, onAuthenticated: clearHelloTimeout }, raw.toString());
    const pending = options.withDbAccess ? startInQueueTurn(options.withDbAccess, handle) : handle();
    pending.catch((error) => {
      console.error("Vault Rooms relay: unhandled error while processing a sync message", error);
      try {
        connection.socket.close();
      } catch {
        // Socket may already be closed/closing; nothing more to do.
      }
    });
  });
  socket.on("close", () => {
    clearHelloTimeout();
    options.timerHost.clearInterval(ping);
    // Forced-close paths rely on this canonical cleanup hook.
    try {
      options.presenceService.removeConnection(connection);
    } catch {
      // Shutdown may close the database before the socket event arrives.
    }
    if (connection.principal) {
      try {
        repo.audit({
          teamId: null,
          actorType: "device",
          actorId: connection.principal.deviceId,
          action: "sync.disconnected",
          resourceType: "device",
          resourceId: connection.principal.deviceId,
          metadata: {}
        });
      } catch {
        // Server may already be shutting down (db closed); disconnect audit is best-effort.
      }
    }
    registry.remove(connection);
  });
}

/**
 * Runs `start` up to its first await inside a turn of the database queue, where no durable image can
 * begin before those writes; awaiting the rest there would hold the queue against the message's own
 * queued writes, so the remainder continues outside it.
 */
export function startInQueueTurn<T>(
  withDbAccess: <R>(operation: () => R | Promise<R>) => Promise<R>,
  start: () => Promise<T>
): Promise<T> {
  let started!: Promise<T>;
  return withDbAccess(() => {
    started = start();
  }).then(() => started);
}

/** The relay always advertises its own raw binary support; each connection negotiates it separately. */
function helloOkCapabilities(maxFileBytes: number) {
  return {
    crdtOperationReceipts: true,
    portablePaths: true,
    guardedJournalDeletes: true,
    guardedMarkdownDeletes: true,
    guardedCrdtContentDeletes: true,
    guardedCrdtHistoryDeletes: true,
    guardedRenames: true,
    rawBinarySyncV1: true,
    maxFileBytes
  };
}

/** A client-supplied limit is untrusted: anything that is not a non-negative integer counts as 0, and the relay maximum caps the rest. */
function clampRawBinaryLimit(value: unknown, maxFileBytes: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return 0;
  return Math.min(value, maxFileBytes);
}

async function handleMessage(
  repo: RelayRepository,
  registry: ConnectionRegistry,
  connection: SyncConnection,
  options: {
    maxFileBytes: number;
    transport: RequestTransport;
    onAuthenticated: () => void;
    crdtDocManager: CrdtDocManager;
    presenceService: PresenceService;
    contentWriteService: ContentWriteService;
  },
  raw: string
): Promise<void> {
  // Only a sign-in is taken from a device that is not signed in yet, and it is small.
  if (!connection.principal && raw.length > MAX_HELLO_CHARS) {
    connection.socket.close();
    return;
  }
  let message: SyncClientMessage;
  try {
    message = JSON.parse(raw) as SyncClientMessage;
  } catch {
    connection.socket.close();
    return;
  }

  if (message.type === "hello") {
    try {
      const principal = authenticateActiveDeviceToken(repo, message.token);
      // A socket may re-`hello` as the *same* device (it is a harmless liveness re-ack, and
      // device-revoke-flow.test.ts uses exactly that to prove an unrelated device's session survived a
      // revocation), but it may never become a different identity. Everything this connection owns -
      // subscriptions, presence states, and its room-session hue membership - is filed under the
      // current principal, and PresenceRegistry keys hue leases by (roomId, userId) on the assumption
      // that a connection's user never changes. Swapping the principal in place left all of it attached
      // to the previous identity, so one socket alternating between two users re-leased a colour on
      // every publish (observed hue sequence 0 -> 137.508 -> 0). Rejecting the identity *change* is what
      // makes that assumption true; rekeying every piece of per-connection state instead would be a far
      // larger surface for a sequence no real client produces.
      const current = connection.principal;
      if (current && (current.userId !== principal.userId || current.deviceId !== principal.deviceId)) {
        sendJson(connection.socket, {
          type: "hello_error",
          requestId: message.requestId,
          code: "UNAUTHORIZED",
          message: "This connection is already signed in as someone else - open a new connection instead."
        });
        connection.socket.close();
        return;
      }
      // Same device: acknowledge and change nothing. Re-running the setup below would let a re-hello
      // *degrade* a live connection, because `capabilities` is assigned from the incoming frame - a
      // re-hello that merely omitted `capabilities` set crdt/presence back to false while this
      // connection's subscriptions and already-published cursors stayed in place, stranding a ghost
      // cursor on every peer and cutting this connection off from both lanes over a still-open socket.
      // Nothing legitimately re-negotiates capabilities, re-marks a transport that cannot change on an
      // established socket, or wants a second `sync.connected` audit row for one connection.
      if (current) {
        sendJson(connection.socket, {
          type: "hello_ok",
          requestId: message.requestId,
          userId: current.userId,
          deviceId: current.deviceId,
          capabilities: helloOkCapabilities(options.maxFileBytes)
        });
        return;
      }
      repo.markDeviceTransport(principal.deviceId, options.transport);
      connection.principal = principal;
      // Replaces the whole object, so every capability has to be named here - a field left out
      // silently reverts to the pre-hello default rather than keeping what the client advertised.
      // `presence` is gated on `crdt` because presence only exists for live CRDT documents.
      connection.capabilities = {
        crdt: Boolean(message.capabilities?.crdt),
        presence: Boolean(message.capabilities?.crdt && message.capabilities?.presence),
        extendedBinarySync: Boolean(message.capabilities?.extendedBinarySync),
        portablePaths: Boolean(message.capabilities?.portablePaths),
        rawBinarySyncV1: message.capabilities?.rawBinarySyncV1 === true
      };
      connection.rawBinaryMaxPayloadBytes = connection.capabilities.rawBinarySyncV1
        ? clampRawBinaryLimit(message.rawBinaryMaxPayloadBytes, options.maxFileBytes)
        : 0;
      options.onAuthenticated();
      repo.audit({
        teamId: null,
        actorType: "device",
        actorId: principal.deviceId,
        action: "sync.connected",
        resourceType: "device",
        resourceId: principal.deviceId,
        metadata: { client: message.client }
      });
      sendJson(connection.socket, {
        type: "hello_ok",
        requestId: message.requestId,
        userId: principal.userId,
        deviceId: principal.deviceId,
        capabilities: helloOkCapabilities(options.maxFileBytes)
      });
    } catch {
      // A malformed/missing token, or any other unexpected failure - treat it the same as an
      // invalid one rather than letting it become an unhandled rejection.
      sendJson(connection.socket, {
        type: "hello_error",
        requestId: message.requestId,
        code: "UNAUTHORIZED",
        message: "This device is no longer signed in to this server."
      });
      connection.socket.close();
    }
    return;
  }

  if (!connection.principal) {
    sendJson(connection.socket, {
      type: "hello_error",
      code: "UNAUTHORIZED",
      message: "This device is no longer signed in to this server."
    });
    connection.socket.close();
    return;
  }

  if (message.type === "unsubscribe_room") {
    // Idempotent local lifecycle operation: removing a room the connection never subscribed to is
    // harmless, and needs no room lookup/permission check because it can only reduce delivery.
    // Presence is cleared explicitly and *before* the subscription is dropped: this branch mutates
    // connection.subscriptions directly and never notifies ConnectionRegistry, so nothing else would
    // hear about it - and the removal fanout below needs the subscription still in place to reach the
    // room's other members.
    options.presenceService.removeConnectionRoom(connection, message.roomId);
    connection.subscriptions.delete(message.roomId);
    return;
  }

  if (message.type === "presence_set") {
    // Ephemeral and fire-and-forget: no ack, and a rejection never tears down the CRDT session.
    // rawBytes is measured from the original frame rather than re-serialized, so the cap reflects
    // what actually crossed the wire.
    options.presenceService.handleSet(connection, message, Buffer.byteLength(raw, "utf8"));
    return;
  }

  if (message.type === "subscribe_room") {
    try {
      // A previously-mounted room can legitimately no longer exist by the time a client
      // (re)subscribes - e.g. the owner/admin deleted it while this device was offline. Treat
      // that as a normal "room_deleted" notice, not a crash.
      const room = repo.getRoom(message.roomId);
      if (!room) {
        sendJson(connection.socket, { type: "room_deleted", roomId: message.roomId });
        return;
      }
      try {
        assertRoomPermission({ repo, principal: connection.principal, room, permission: "sync:subscribe" });
      } catch {
        repo.audit({
          teamId: null,
          actorType: "device",
          actorId: connection.principal.deviceId,
          action: "sync.denied",
          resourceType: "room",
          resourceId: room.id,
          metadata: { permission: "sync:subscribe" }
        });
        sendJson(connection.socket, {
          type: "file_change_rejected",
          requestId: message.requestId,
          code: "PERMISSION_DENIED",
          message: "You do not have permission to subscribe to this room."
        });
        return;
      }
      visibleRoomFiles(repo, connection.principal, room, connection.capabilities);
      connection.subscriptions.add(room.id);
      // Lease this user's room-session cursor colour now, so hues follow join order. Only for a
      // CRDT-enabled room: nothing else has cursors. Idempotent, so a re-subscribe on reconnect keeps
      // whatever colour this user already has, and PresenceService itself ignores a connection that
      // never advertised presence support.
      if (room.crdt_enabled) {
        options.presenceService.joinRoom(connection, room.id);
      }
      // Bring every CRDT document's whole-file content up to date *before* answering with the snapshot.
      // A CRDT document's authoritative text lives in `crdt_updates` and only reaches
      // `files`/`file_versions` when a materialize fires, so a subscribing device reconciles against
      // whatever was last materialized. After a relay restart (or a cache eviction, or simply nobody
      // typing since the last flush) that content is stale or empty, so the device downloads nothing
      // and the two vaults end up with different file counts until somebody *opens* the note and the
      // resulting handshake triggers a materialize - the reported "only syncs when I open the file"
      // behaviour (twelfth hardware-testing round, 2026-07-24). `materializeNow` no-ops for a document
      // already current, so this is a cheap comparison per file in the common case.
      if (room.crdt_enabled) {
        for (const file of repo.listFiles(room.id)) {
          if (file.deleted_at || file.path_collision || !isCrdtEligiblePath(file.relative_path)) continue;
          try {
            const materializedContent = await options.contentWriteService.readFileContent({
              roomId: room.id,
              relativePath: file.relative_path
            });
            await options.crdtDocManager.materializeNow({
              fileId: file.id,
              epoch: file.crdt_epoch,
              materializedContent: materializedContent.content,
              fallbackActor: { userId: file.updated_by_user_id ?? room.owner_user_id, displayName: "" }
            });
          } catch (error) {
            console.error(`Vault Rooms relay: could not refresh "${file.relative_path}" before a room snapshot`, error);
          }
        }
      }
      sendJson(connection.socket, roomSnapshot(repo, connection.principal, requireRoom(repo, room.id), connection.capabilities, message.requestId));
    } catch (error) {
      sendRejection(connection.socket, message.requestId, error);
    }
    return;
  }

  if (message.type === "file_change") {
    try {
      const room = requireRoom(repo, message.roomId);
      const relativePath = normalizeRelativePath(message.relativePath);
      // Every path that normalizes cleanly syncs now (2026-08-03: file-type sync widened to match
      // Obsidian's own vault surface - see isEligiblePath in @vault-rooms/protocol).
      // Legacy write policy (contract 1.4, decided as "reject"): a room that has opted into CRDT
      // sync for this path no longer accepts whole-file writes through the CAS lane - the client
      // must use the crdt_* message types (or upgrade to a build that speaks them) instead. Reads
      // (file_change is never sent for a read) keep working unaffected via the materialized
      // files/file_versions rows CrdtDocManager's debounced materialize keeps fresh.
      if (room.crdt_enabled && isCrdtEligiblePath(relativePath)) {
        throw new AppError(
          "CRDT_WRITE_UNSUPPORTED",
          "This note uses live editing - update the plugin to edit it.",
          409
        );
      }
      const contentEncoding = contentTypeForPath(relativePath) === "binary" ? "base64" : "utf8";
      if (contentEncoding === "base64" && !isValidBase64(message.content)) {
        throw new AppError("VALIDATION_ERROR", "This file's contents were not valid for its type.", 422);
      }
      if (fileContentByteLength(message.content, contentEncoding) > options.maxFileBytes) {
        throw new AppError(
          "FILE_TOO_LARGE",
          `This file is larger than this server accepts (limit ${formatFileLimit(options.maxFileBytes)}).`,
          413
        );
      }
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "sync:push", relativePath });
      assertRoomPermission({
        repo,
        principal: connection.principal,
        room,
        permission: message.baseVersion === 0 ? "file:create" : "file:write",
        relativePath
      });
      const result = await options.contentWriteService.writeFile({
        roomId: room.id,
        relativePath,
        baseVersion: message.baseVersion,
        content: message.content,
        actorUserId: connection.principal.userId,
        revealServerContent: hasRoomPermission({ repo, principal: connection.principal, room, permission: "file:read", relativePath }),
        wholeFileLane: true
      });
      sendJson(connection.socket, {
        type: "file_change_ack",
        requestId: message.requestId,
        roomId: room.id,
        relativePath: result.relativePath,
        version: result.version,
        sha256: result.sha256
      });
      const fileChangeAclRules = repo.listAclRulesForRoom(room.id);
      const updatedBy = { userId: connection.principal.userId, displayName: connection.principal.userDisplayName };
      const canReceive = (principal: DevicePrincipal) =>
        hasRoomPermission({ repo, principal, room, permission: "file:read", relativePath, aclRules: fileChangeAclRules });
      // Mixed-version compatibility (2026-08-03 sync-widening) - see isLegacyEligiblePath's doc
      // comment: a connection that hasn't advertised extendedBinarySync never receives fanout
      // for a path it wouldn't have understood before the widening.
      const connectionFilter = (recipient: SyncConnection) => recipient.capabilities.extendedBinarySync || isLegacyEligiblePath(relativePath);
      if (contentEncoding === "base64") {
        const bytes = decodeTransportContent(message.content, "binary");
        deliverBinaryRevision(registry, {
          roomId: room.id,
          relativePath: result.relativePath,
          version: result.version,
          sha256: result.sha256,
          rawSha256: rawSha256(bytes),
          bytes,
          submittedBase64: message.content,
          updatedBy,
          updatedAt: new Date().toISOString(),
          exclude: connection,
          canReceive,
          connectionFilter
        });
      }
      else {
        registry.broadcastToRoom(
          room.id,
          {
            type: "remote_file_change",
            roomId: room.id,
            relativePath: result.relativePath,
            version: result.version,
            sha256: result.sha256,
            content: message.content,
            contentEncoding,
            updatedBy,
            updatedAt: new Date().toISOString()
          },
          { exclude: connection, canReceive, connectionFilter }
        );
      }
    } catch (error) {
      sendRejection(connection.socket, message.requestId, error);
    }
    return;
  }

  if (message.type === "file_delete") {
    try {
      const room = requireRoom(repo, message.roomId);
      const relativePath = normalizeRelativePath(message.relativePath);
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "sync:push", relativePath });
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "file:delete", relativePath });
      // Contract 1.5: deleteFile() already bumps files.crdt_epoch and purges the old epoch's
      // durable CRDT rows in the same transaction - but that leaves CrdtDocManager's in-memory
      // cache entry (if any) for the now-defunct epoch dangling until idle/LRU eviction notices.
      // Evict it immediately: harmless no-op for a file that never had a CRDT document, and closes
      // the loop on "destructive cleanup" covering in-memory state, not just durable rows.
      const beforeDelete = repo.getFile(room.id, relativePath);
      const canRead = hasRoomPermission({ repo, principal: connection.principal, room, permission: "file:read", relativePath });
      const result = await options.contentWriteService.deleteFile({
        roomId: room.id,
        relativePath,
        baseVersion: message.baseVersion,
        legacyDelete: true,
        liveSha256: options.crdtDocManager.documentSha256.bind(options.crdtDocManager),
        actorUserId: connection.principal.userId,
        revealServerContent: canRead
      });
      if (beforeDelete) {
        options.crdtDocManager.evictDocument(beforeDelete.id, beforeDelete.crdt_epoch);
        // Same reasoning as the eviction above, for presence: the delete bumped the epoch, so any
        // live cursor is pinned to an epoch that no longer exists. Uses the *pre-delete* epoch.
        options.presenceService.removeDocument(room.id, relativePath, beforeDelete.crdt_epoch);
      }
      sendJson(connection.socket, {
        type: "file_delete_ack",
        requestId: message.requestId,
        roomId: room.id,
        relativePath,
        version: result.version,
        ...(canRead && result.deletedSha256 && { deletedSha256: result.deletedSha256 })
      });
      const fileDeleteAclRules = repo.listAclRulesForRoom(room.id);
      registry.broadcastToRoom(
        room.id,
        {
          type: "remote_file_delete",
          roomId: room.id,
          relativePath,
          version: result.version,
          ...(result.deletedSha256 && { deletedSha256: result.deletedSha256 }),
          deletedBy: { userId: connection.principal.userId, displayName: connection.principal.userDisplayName },
          deletedAt: new Date().toISOString()
        },
        {
          exclude: connection,
          canReceive: (principal) =>
            hasRoomPermission({ repo, principal, room, permission: "file:read", relativePath, aclRules: fileDeleteAclRules }),
          connectionFilter: (recipient) => recipient.capabilities.extendedBinarySync || isLegacyEligiblePath(relativePath)
        }
      );
    } catch (error) {
      sendRejection(connection.socket, message.requestId, error);
    }
    return;
  }

  // CRDT messages require the advertised capability.

  if (message.type === "crdt_create") {
    const roomId = message.roomId;
    const relativePath = message.relativePath;
    try {
      const room = requireRoom(repo, roomId);
      const normalizedPath = requireCrdtEligiblePath(relativePath);
      requireCrdtCapability(connection);
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "sync:push", relativePath: normalizedPath });
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "file:create", relativePath: normalizedPath });
      if (!room.crdt_enabled) {
        const recorded = message.operationId
          ? repo.replayCrdtCreateReceipt({
              roomId: room.id,
              relativePath: normalizedPath,
              adoptIfExists: message.adoptIfExists === true,
              operationId: message.operationId,
              deviceId: connection.principal.deviceId
            })
          : null;
        if (!recorded) {
          throw new AppError("CRDT_DISABLED", "Live editing is turned off for this room.", 409);
        }
        sendJson(connection.socket, {
          type: "crdt_created",
          requestId: message.requestId,
          roomId: room.id,
          relativePath: recorded.result.relativePath,
          documentId: recorded.result.fileId,
          epoch: recorded.result.epoch,
          adopted: recorded.adopted
        });
        return;
      }
      const createdBy = { userId: connection.principal.userId, displayName: connection.principal.userDisplayName };
      let created: { fileId: string; epoch: number; relativePath: string };
      let adopted: boolean;
      let replayed = false;
      if (message.operationId) {
        const applied = await repo.durable(() =>
          repo.createCrdtFileIdempotent({
            roomId: room.id,
            relativePath: normalizedPath,
            actorUserId: connection.principal!.userId,
            actorDisplayName: connection.principal!.userDisplayName,
            adoptIfExists: message.adoptIfExists === true,
            operationId: message.operationId!,
            deviceId: connection.principal!.deviceId
          })
        );
        created = applied.result;
        adopted = applied.adopted;
        replayed = applied.replayed;
      } else {
        const existingBeforeCreate = repo.getFile(room.id, normalizedPath);
        created = repo.createCrdtFile({
          roomId: room.id,
          relativePath: normalizedPath,
          actorUserId: connection.principal.userId,
          actorDisplayName: connection.principal.userDisplayName,
          adoptIfExists: message.adoptIfExists === true
        });
        adopted = Boolean(existingBeforeCreate && !existingBeforeCreate.deleted_at && created.fileId === existingBeforeCreate.id);
      }
      // Never seed an adopted document; it already owns content.
      if (!replayed && !adopted) {
        options.crdtDocManager.createDocument(created.fileId, created.epoch, createdBy);
      }
      const createdFile = repo.getFile(room.id, created.relativePath);
      const baseline = createdFile && !createdFile.deleted_at && createdFile.id === created.fileId &&
        createdFile.crdt_epoch === created.epoch && createdFile.sha256
        ? { version: createdFile.version, sha256: createdFile.sha256 }
        : undefined;
      // Acknowledge the server-assigned path after collision disambiguation.
      sendJson(connection.socket, {
        type: "crdt_created",
        requestId: message.requestId,
        roomId: room.id,
        relativePath: created.relativePath,
        documentId: created.fileId,
        epoch: created.epoch,
        adopted,
        ...(baseline && { baseline })
      });
      // Announce empty documents before their first materialized update.
      if (!replayed && createdFile && !createdFile.deleted_at) {
        const createAclRules = repo.listAclRulesForRoom(room.id);
        registry.broadcastToRoom(
          room.id,
          {
            type: "remote_file_change",
            roomId: room.id,
            relativePath: created.relativePath,
            version: createdFile.version,
            sha256: createdFile.sha256 ?? "",
            content: "",
            updatedBy: createdBy,
            // Lets receivers adopt the existing CRDT document.
            crdtEpoch: created.epoch,
            fileIdentity: { fileId: created.fileId, epoch: created.epoch },
            updatedAt: new Date().toISOString()
          },
          {
            exclude: connection,
            canReceive: (principal) =>
              hasRoomPermission({ repo, principal, room, permission: "file:read", relativePath: created.relativePath, aclRules: createAclRules })
          }
        );
      }
    } catch (error) {
      sendCrdtRejection(connection.socket, message.requestId, roomId, relativePath, error);
    }
    return;
  }

  // Atomic rename preserves file identity and CRDT epoch.
  if (message.type === "crdt_rename") {
    const roomId = message.roomId;
    const relativePath = message.relativePath;
    try {
      const room = requireRoom(repo, roomId);
      const normalizedOldPath = requireCrdtEligiblePath(message.oldRelativePath);
      const normalizedNewPath = requireCrdtEligiblePath(relativePath);
      requireCrdtCapability(connection);
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "sync:push", relativePath: normalizedOldPath });
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "file:delete", relativePath: normalizedOldPath });
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "file:create", relativePath: normalizedNewPath });
      if (!room.crdt_enabled) {
        const recorded = message.operationId
          ? repo.replayCrdtRenameReceipt({
              roomId: room.id,
              oldRelativePath: normalizedOldPath,
              relativePath: normalizedNewPath,
              operationId: message.operationId,
              deviceId: connection.principal.deviceId
            })
          : null;
        if (!recorded) {
          throw new AppError("CRDT_DISABLED", "Live editing is turned off for this room.", 409);
        }
        sendJson(connection.socket, {
          type: "crdt_renamed",
          requestId: message.requestId,
          roomId: room.id,
          oldRelativePath: recorded.oldRelativePath,
          relativePath: recorded.relativePath,
          epoch: recorded.epoch
        });
        return;
      }
      const renamedBy = { userId: connection.principal.userId, displayName: connection.principal.userDisplayName };
      const renameInput = {
        roomId: room.id,
        oldRelativePath: normalizedOldPath,
        relativePath: normalizedNewPath,
        actorUserId: connection.principal.userId,
        actorDisplayName: connection.principal.userDisplayName,
        fileIdentity: message.fileIdentity
      };
      const targetBeforeRename = repo.getFile(room.id, normalizedNewPath);
      const targetBlobKeys = targetBeforeRename?.deleted_at ? repo.listBlobKeysForFile(targetBeforeRename.id) : [];
      let replayed = false;
      const result = message.operationId
        ? await repo.durable(() => {
            const applied = repo.renameCrdtFileIdempotent({
              ...renameInput,
              operationId: message.operationId!,
              deviceId: connection.principal!.deviceId
            });
            replayed = applied.replayed;
            return applied.result;
          })
        : repo.renameFile(renameInput);
      // Nothing may be awaited from here until the rename is broadcast: a teammate's update handled in between
      // would be refused under the old name before that teammate could know the new one.
      // A rename is path-only and deliberately leaves crdt_epoch untouched, so presence keyed by
      // (roomId, relativePath, epoch) does *not* follow the document - it would orphan at the old
      // path and render a second caret for the same person. Clear the old path before either side
      // learns about the rename; each client re-announces at the new path after its own handshake.
      if (!replayed) {
        options.presenceService.removeDocument(room.id, result.oldRelativePath, result.epoch);
      }
      sendJson(connection.socket, {
        type: "crdt_renamed",
        requestId: message.requestId,
        roomId: room.id,
        oldRelativePath: result.oldRelativePath,
        relativePath: result.relativePath,
        epoch: result.epoch
      });
      if (!replayed) {
        // remote_crdt_rename names both paths, so it only reaches subscribers who can read both. Anyone
        // else gets what their ACL lets them see: the note leaving the old path, or appearing at the
        // new one - never a path they cannot read. One ACL snapshot classifies all three.
        const renameAclRules = repo.listAclRulesForRoom(room.id);
        const canRead = (principal: DevicePrincipal, path: string): boolean =>
          hasRoomPermission({ repo, principal, room, permission: "file:read", relativePath: path, aclRules: renameAclRules });
        registry.broadcastToRoom(
          room.id,
          {
            type: "remote_crdt_rename",
            roomId: room.id,
            oldRelativePath: result.oldRelativePath,
            relativePath: result.relativePath,
            epoch: result.epoch,
            ...(result.fileId && { fileIdentity: { fileId: result.fileId, epoch: result.epoch } }),
            renamedBy
          },
          {
            exclude: connection,
            canReceive: (principal) => canRead(principal, result.oldRelativePath) && canRead(principal, result.relativePath)
          }
        );
        // The tombstone the rename left at the old path, so this reports what a snapshot would.
        const leftBehind = repo.getFile(room.id, result.oldRelativePath);
        if (leftBehind?.deleted_at) {
          registry.broadcastToRoom(
            room.id,
            {
              type: "remote_file_delete",
              roomId: room.id,
              relativePath: result.oldRelativePath,
              version: leftBehind.version,
              deletedBy: renamedBy,
              deletedAt: leftBehind.deleted_at
            },
            {
              exclude: connection,
              canReceive: (principal) => canRead(principal, result.oldRelativePath) && !canRead(principal, result.relativePath)
            }
          );
        }
        try {
          const { file, content } = await options.contentWriteService.readFileContent({ roomId: room.id, relativePath: result.relativePath });
          registry.broadcastToRoom(
            room.id,
            {
              type: "remote_file_change",
              roomId: room.id,
              relativePath: result.relativePath,
              version: file.version,
              sha256: file.sha256 ?? "",
              content,
              updatedBy: renamedBy,
              // Lets receivers adopt the existing CRDT document.
              crdtEpoch: result.epoch,
              fileIdentity: { fileId: file.id, epoch: file.crdt_epoch },
              updatedAt: new Date().toISOString()
            },
            {
              exclude: connection,
              canReceive: (principal) => !canRead(principal, result.oldRelativePath) && canRead(principal, result.relativePath)
            }
          );
        } catch (error) {
          // The rename is already acknowledged, so this must not become a crdt_rejected. Those
          // subscribers pick the note up from their next room_snapshot instead.
          console.error(`Vault Rooms relay: could not read "${result.relativePath}" to announce its rename`, error);
        }
      }
      try {
        await options.contentWriteService.collectOrphanedBlobKeys(targetBlobKeys);
      } catch (error) {
        // Already acknowledged as well; the storage maintenance sweep collects what is left.
        console.error("Vault Rooms relay: could not collect the content a rename replaced", error);
      }
    } catch (error) {
      sendCrdtRejection(connection.socket, message.requestId, roomId, relativePath, error);
    }
    return;
  }

  if (message.type === "crdt_sync_step1") {
    const roomId = message.roomId;
    const relativePath = message.relativePath;
    try {
      const room = requireRoom(repo, roomId);
      const normalizedPath = requireCrdtTarget(room, relativePath);
      requireCrdtCapability(connection);
      if (!connection.subscriptions.has(room.id)) {
        throw new AppError("PERMISSION_DENIED", "Open this shared room before starting live editing.", 403);
      }
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "sync:subscribe" });
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "file:read", relativePath: normalizedPath });
      const file = repo.getFile(room.id, normalizedPath);
      if (!file || file.deleted_at) {
        throw new AppError("NOT_FOUND", "This note isn't set up for live editing on the server yet.", 404);
      }
      if (message.epoch !== file.crdt_epoch) {
        throw new AppError("CRDT_STALE_EPOCH", "This note was reset on the server - reopen it.", 409, { currentEpoch: file.crdt_epoch });
      }
      // Answer the client's step1 with the diff it's missing, and independently ask the client
      // for whatever the server itself is missing (contract 1.3) - this second message is the
      // half of the handshake that recovers a local edit the client made but never got to send
      // before a prior disconnect.
      const diffUpdate = options.crdtDocManager.getDiffUpdateBase64(file.id, file.crdt_epoch, message.stateVector);
      sendJson(connection.socket, {
        type: "crdt_sync_step2",
        requestId: message.requestId,
        roomId: room.id,
        relativePath: normalizedPath,
        epoch: file.crdt_epoch,
        update: diffUpdate
      });
      const serverStateVector = options.crdtDocManager.getStateVectorBase64(file.id, file.crdt_epoch);
      sendJson(connection.socket, {
        type: "crdt_sync_step1",
        roomId: room.id,
        relativePath: normalizedPath,
        epoch: file.crdt_epoch,
        stateVector: serverStateVector
      });
    } catch (error) {
      sendCrdtRejection(connection.socket, message.requestId, roomId, relativePath, error);
    }
    return;
  }

  if (message.type === "crdt_sync_step2" || message.type === "crdt_update") {
    const roomId = message.roomId;
    const relativePath = message.relativePath;
    try {
      const room = requireRoom(repo, roomId);
      const normalizedPath = requireCrdtTarget(room, relativePath);
      requireCrdtCapability(connection);
      // Both message types carry a document update and get identical write-path checks (contract
      // 1.8: crdt_sync_step2 is a write message, not a read, even though it's the client's *reply*
      // to a server-initiated read-shaped step1 - y-protocols' read-only enforcement principle,
      // applied to our own envelope).
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "sync:push", relativePath: normalizedPath });
      assertRoomPermission({ repo, principal: connection.principal, room, permission: "file:write", relativePath: normalizedPath });
      const file = repo.getFile(room.id, normalizedPath);
      if (!file || file.deleted_at) {
        throw new AppError("NOT_FOUND", "This note isn't set up for live editing on the server yet.", 404);
      }
      if (message.epoch !== file.crdt_epoch) {
        throw new AppError("CRDT_STALE_EPOCH", "This note was reset on the server - reopen it.", 409, { currentEpoch: file.crdt_epoch });
      }
      const updatedBy = { userId: connection.principal.userId, displayName: connection.principal.userDisplayName };
      options.crdtDocManager.applyUpdate(file.id, file.crdt_epoch, message.update, updatedBy);
      // No ack for either message type (contract 1.3: no server-assigned update sequence/ack in
      // v1) - fan out to CRDT-capable peers now that the update has durably landed. The materialized
      // remote_file_change substitute for legacy/non-CRDT-capable peers is driven separately, from
      // CrdtDocManager's debounced materialize callback, not from every individual update.
      const aclRules = repo.listAclRulesForRoom(room.id);
      registry.broadcastToRoom(
        room.id,
        {
          type: "remote_crdt_update",
          roomId: room.id,
          relativePath: file.relative_path,
          epoch: file.crdt_epoch,
          update: message.update,
          updatedBy
        },
        {
          exclude: connection,
          canReceive: (principal) =>
            hasRoomPermission({ repo, principal, room, permission: "file:read", relativePath: normalizedPath, aclRules }),
          connectionFilter: (candidate) => candidate.capabilities.crdt
        }
      );
    } catch (error) {
      sendCrdtRejection(connection.socket, message.requestId, roomId, relativePath, error);
    }
    return;
  }
}

/** Contract 1.1/1.11: the room must have opted into CRDT and the path must be CRDT-eligible
 *  (`.md` only) - every CRDT message type is rejected outright otherwise. Returns the normalized
 *  path on success so callers don't have to normalize twice. */
function requireCrdtTarget(room: RoomRow, relativePath: string): string {
  const normalized = requireCrdtEligiblePath(relativePath);
  if (!room.crdt_enabled) {
    // Same wording as the presence path's CRDT_DISABLED - one code must not read two different ways
    // depending on which lane produced it.
    throw new AppError("CRDT_DISABLED", "Live editing is turned off for this room.", 409);
  }
  return normalized;
}

function requireCrdtEligiblePath(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath);
  if (!isCrdtEligiblePath(normalized)) {
    throw new AppError("INVALID_PATH", "Live editing is available only in Markdown notes.", 422);
  }
  return normalized;
}

/** Contract 1.2: a connection must have advertised `capabilities.crdt` on `hello` before it can
 *  use any CRDT-lane message type - absent/false means "no CRDT support", never assumed true. */
function requireCrdtCapability(connection: SyncConnection): void {
  if (!connection.capabilities.crdt) {
    throw new AppError("CRDT_CAPABILITY_REQUIRED", "This connection doesn't support live editing - reconnect, or update the plugin.", 409);
  }
}

function sendCrdtRejection(socket: SyncSocket, requestId: string | undefined, roomId: string, relativePath: string, error: unknown): void {
  if (error instanceof AppError) {
    const details = error.details as Record<string, unknown> | undefined;
    sendJson(socket, {
      type: "crdt_rejected",
      requestId,
      roomId,
      relativePath,
      code: error.code,
      message: error.message,
      ...(details?.currentEpoch !== undefined ? { currentEpoch: details.currentEpoch as number } : {})
    });
    return;
  }
  // A non-AppError here is an *unexpected* server-side exception (e.g. a SQLite constraint failure),
  // and collapsing it to a bare "could not be applied" made one genuinely undiagnosable from the
  // client's log on real hardware. Keep the generic code, but surface the underlying reason and log it
  // server-side so the next one is traceable.
  console.error(`Vault Rooms relay: unexpected error handling a CRDT message for "${relativePath}"`, error);
  sendJson(socket, {
    type: "crdt_rejected",
    requestId,
    roomId,
    relativePath,
    code: "VALIDATION_ERROR",
    message: `CRDT message could not be applied: ${error instanceof Error ? error.message : String(error)}`
  });
}

function sendRejection(socket: SyncSocket, requestId: string, error: unknown): void {
  if (error instanceof AppError) {
    const details = error.details as Record<string, unknown> | undefined;
    sendJson(socket, {
      type: "file_change_rejected",
      requestId,
      code: error.code,
      message: error.message,
      ...(details?.serverVersion ? { serverVersion: details.serverVersion as number } : {}),
      ...(details?.serverSha256 !== undefined ? { serverSha256: details.serverSha256 as string | null } : {}),
      ...(details?.serverContent ? { serverContent: details.serverContent as string } : {})
    });
    return;
  }
  sendJson(socket, {
    type: "file_change_rejected",
    requestId,
    code: "VALIDATION_ERROR",
    message: "Sync message could not be applied."
  });
}

function requireRoom(repo: RelayRepository, roomId: string) {
  const room = repo.getRoom(roomId);
  if (!room) {
    throw new AppError("NOT_FOUND", "Room not found.", 404);
  }
  return room;
}
