import type { OwnerRecoveryOperation } from "vault-rooms-relay/embedded-core";
import { isOwnEmbeddedServerConnection, type ServerConnection, type VaultRoomsSettings } from "./settings.js";

/** Only the embedded relay may attest to a lost ACK. Never send the journal over the network. */
export function ownerRecoveryOperations(settings: VaultRoomsSettings, serverId?: string): OwnerRecoveryOperation[] {
  const devices = new Map(settings.servers
    .filter((server) => isOwnEmbeddedServerConnection(server) && (!serverId || !server.serverId || server.serverId === serverId))
    .map((server) => [server.id, server.deviceId]));
  const pending: OwnerRecoveryOperation[] = [];
  for (const room of Object.values(settings.mountedRooms)) {
    const deviceId = room.serverId && devices.get(room.serverId);
    if (!deviceId) continue;
    for (const operation of room.pendingCrdtOperations ?? []) {
      // A receipt names the path that was asked for.
      if (operation.attemptedAt) pending.push({ ...operation, relativePath: operation.acknowledgedFor ?? operation.relativePath, roomId: room.roomId, deviceId });
    }
  }
  return pending;
}

/**
 * Recover access gives this computer a new device on its own relay (the old login was lost, e.g. from secret
 * storage). The rooms mounted here still point at the old connection, so they would stay paused behind
 * "another server is active". This moves them to the recovered connection and drops the connections it
 * replaces, keeping every room's file tracking as it is.
 *
 * A connection is replaced only when it is this computer's own relay for the same owner account: a loopback
 * owner connection with the recovered user id (ids are random per relay database) and, when both carry one, the
 * same server identity.
 *
 * Only replace an attempted ID when the embedded relay copied its verified receipt. Preserve
 * attemptedAt and the exact original payload, including any pending delete after acknowledgement.
 * Older recovery builds persisted adoptIfExists on creates. Only settings reload restores that
 * flag now. New recoveries use the copied receipt to identify the assigned document.
 *
 * Returns the ids of the replaced connections.
 */
export function moveRoomsToRecoveredOwner(
  settings: VaultRoomsSettings,
  recovered: ServerConnection,
  receiptIds: ReadonlyMap<string, string> = new Map()
): string[] {
  const replaced = new Set(
    settings.servers
      .filter((server) =>
        server.id !== recovered.id &&
        isOwnEmbeddedServerConnection(server) &&
        server.userId === recovered.userId &&
        (!server.serverId || !recovered.serverId || server.serverId === recovered.serverId))
      .map((server) => server.id)
  );
  if (replaced.size === 0) return [];
  for (const room of Object.values(settings.mountedRooms)) {
    if (!room.serverId || !replaced.has(room.serverId)) continue;
    room.serverId = recovered.id;
    for (const operation of room.pendingCrdtOperations ?? []) {
      if (!operation.attemptedAt) continue;
      operation.operationId = receiptIds.get(operation.operationId) ?? operation.operationId;
    }
  }
  settings.servers = settings.servers.filter((server) => !replaced.has(server.id));
  if (settings.activeServerId && replaced.has(settings.activeServerId)) settings.activeServerId = recovered.id;
  return [...replaced];
}
