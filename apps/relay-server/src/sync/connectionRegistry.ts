import type { SyncServerMessage } from "@vault-rooms/protocol";
import type { DevicePrincipal } from "../db/repositories/relayRepository.js";

export type SyncSocket = {
  readonly OPEN: number;
  readonly readyState: number;
  send(payload: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  ping(): void;
};

export type SyncConnection = {
  id: string;
  socket: SyncSocket;
  principal: DevicePrincipal | null;
  subscriptions: Set<string>;
  /** Advertised capabilities; presence requires CRDT and binary sync is opt-in. */
  capabilities: { crdt: boolean; presence: boolean; extendedBinarySync: boolean; portablePaths?: boolean; rawBinarySyncV1: boolean };
  /** Largest raw file payload this client accepts, clamped to [0, relay max file size]; 0 unless raw binary was negotiated. */
  rawBinaryMaxPayloadBytes: number;
};

export class ConnectionRegistry {
  private readonly connections = new Set<SyncConnection>();

  add(connection: SyncConnection): void {
    this.connections.add(connection);
  }

  remove(connection: SyncConnection): void {
    this.connections.delete(connection);
  }

  size(): number {
    return this.connections.size;
  }

  broadcastToRoom(
    roomId: string,
    // A function may return an already-serialized string or a binary frame, sent as-is.
    message: SyncServerMessage | ((connection: SyncConnection) => SyncServerMessage | string | Uint8Array),
    options?: {
      exclude?: SyncConnection;
      excludeDeviceId?: string;
      // Per-recipient authorization gate (e.g. a path-scoped file:read check). A recipient for
      // whom this returns false is silently skipped - not closed, not sent a rejection - since
      // that message type is meant for the acting device, not passive observers. When omitted,
      // every room subscriber receives the message (existing behavior for room-level events).
      canReceive?: (principal: DevicePrincipal) => boolean;
      // Filters recipients by connection capability after ACL checks.
      connectionFilter?: (connection: SyncConnection) => boolean;
    }
  ): void {
    // An object message is identical for every recipient: serialize it once, not per socket.
    const serialized = typeof message === "function" ? undefined : JSON.stringify(message);
    for (const connection of this.connections) {
      if (
        connection === options?.exclude ||
        (options?.excludeDeviceId !== undefined && connection.principal?.deviceId === options.excludeDeviceId) ||
        !connection.subscriptions.has(roomId) ||
        connection.socket.readyState !== connection.socket.OPEN ||
        (options?.canReceive !== undefined && (!connection.principal || !options.canReceive(connection.principal))) ||
        (options?.connectionFilter !== undefined && !options.connectionFilter(connection))
      ) {
        continue;
      }
      // One recipient's failing socket must not silently truncate delivery to everyone after it in
      // this loop. Presence made this materially more likely (fanout runs at caret-movement
      // frequency), but the hazard predates it and applies to every broadcast. Deliberately does not
      // close the socket - its own error/close lifecycle stays canonical and owns cleanup.
      try {
        if (typeof message !== "function") {
          connection.socket.send(serialized!);
        } else {
          const payload = message(connection);
          if (typeof payload === "string" || payload instanceof Uint8Array) connection.socket.send(payload);
          else sendJson(connection.socket, payload);
        }
      } catch (error) {
        console.warn("Vault Rooms relay: could not deliver a room broadcast", error);
      }
    }
  }

  revalidateAccess(isStillAllowed: (roomId: string, principal: DevicePrincipal) => boolean): void {
    for (const connection of this.connections) {
      if (!connection.principal) continue;
      for (const roomId of connection.subscriptions) {
        if (isStillAllowed(roomId, connection.principal)) continue;
        connection.subscriptions.delete(roomId);
        if (connection.socket.readyState === connection.socket.OPEN) {
          sendJson(connection.socket, { type: "room_access_revoked", roomId });
        }
      }
    }
  }

  closeRevokedUser(userId: string): void {
    for (const connection of this.connections) {
      if (connection.principal?.userId === userId) {
        sendJson(connection.socket, { type: "revoked", message: "Your access to this server has been revoked." });
        connection.socket.close();
      }
    }
  }

  closeRevokedDevice(deviceId: string): void {
    for (const connection of this.connections) {
      if (connection.principal?.deviceId === deviceId) {
        sendJson(connection.socket, { type: "revoked", message: "Your access to this server has been revoked." });
        connection.socket.close();
      }
    }
  }

  closeDeviceConnections(deviceId: string, reason: "credentials_rotated"): void {
    for (const connection of this.connections) {
      if (connection.principal?.deviceId === deviceId) {
        connection.socket.close(4001, reason);
      }
    }
  }

  closeLegacyPlainTokenConnections(): void {
    for (const connection of this.connections) {
      if (connection.principal?.tokenSecurity === "plain") {
        connection.socket.close(4002, "tls_enforced");
      }
    }
  }

  broadcastAuthenticated(message: SyncServerMessage): void {
    for (const connection of this.connections) {
      if (connection.principal && connection.socket.readyState === connection.socket.OPEN) {
        sendJson(connection.socket, message);
      }
    }
  }
}

export function sendJson(socket: SyncSocket, payload: SyncServerMessage): void {
  socket.send(JSON.stringify(payload));
}
