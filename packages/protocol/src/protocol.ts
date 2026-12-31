import type { ErrorCode } from "./errors.js";

/** Identifies a pre-existing Markdown document within a room across materialized versions. */
export type FileIdentity = { fileId: string; epoch: number };

/** Optional capabilities default to false for older clients. */
export type SyncClientCapabilities = { crdt?: boolean; presence?: boolean; extendedBinarySync?: boolean; portablePaths?: boolean;
  /** Accepts raw binary frames and remote_file_available notices (Phase C). */
  rawBinarySyncV1?: boolean;
};

/** JSON-serialized Yjs relative positions. */
export type PresenceCursor = {
  yanchor: unknown;
  yhead: unknown;
};

/** Relay-stamped ephemeral presence; clientId is only a renderer key. */
export type RemotePresenceState = {
  clientId: number;
  user: {
    userId: string;
    displayName: string;
    /** Optional relay-assigned room-session hue in degrees. */
    hue?: number;
  };
  cursor: PresenceCursor | null;
};

/** Fire-and-forget cursor announcement or retraction. */
export type PresenceSet = {
  type: "presence_set";
  roomId: string;
  relativePath: string;
  epoch: number;
  clientId: number;
  /** null retracts presence and bypasses the update rate limit. */
  cursor: PresenceCursor | null;
};

/** Initial peer states sent on first presence publication. */
export type PresenceSnapshot = {
  type: "presence_snapshot";
  roomId: string;
  relativePath: string;
  epoch: number;
  states: RemotePresenceState[];
};

export type RemotePresence = {
  type: "remote_presence";
  roomId: string;
  relativePath: string;
  epoch: number;
  state: RemotePresenceState;
};

/** Diagnostic rejection that does not close the CRDT session. */
export type PresenceRejected = {
  type: "presence_rejected";
  roomId: string;
  relativePath: string;
  code: ErrorCode;
  message: string;
  currentEpoch?: number;
};

export type SyncClientMessage =
  | { type: "hello"; requestId: string; token: string; client: { kind: "obsidian-plugin"; version: string; deviceName: string }; capabilities?: SyncClientCapabilities;
      /** Largest raw file body the client accepts in one frame. */
      rawBinaryMaxPayloadBytes?: number }
  | { type: "subscribe_room"; requestId: string; roomId: string }
  | { type: "unsubscribe_room"; requestId: string; roomId: string }
  | {
      type: "file_change";
      requestId: string;
      roomId: string;
      relativePath: string;
      baseVersion: number;
      content: string;
      /** Optional sender hint; the relay derives the authoritative encoding. */
      contentEncoding?: "utf8" | "base64";
    }
  | { type: "file_delete"; requestId: string; roomId: string; relativePath: string; baseVersion: number }
  // CRDT messages are scoped by room, path, and epoch.
  | {
      type: "crdt_create";
      requestId: string;
      /** Stable across reconnect/restart retries. Optional for pre-journal clients. */
      operationId?: string;
      roomId: string;
      relativePath: string;
      /** Adopt an existing document instead of disambiguating a new note. */
      adoptIfExists?: boolean;
    }
  | { type: "crdt_sync_step1"; requestId: string; roomId: string; relativePath: string; epoch: number; stateVector: string }
  | { type: "crdt_sync_step2"; requestId: string; roomId: string; relativePath: string; epoch: number; update: string }
  | { type: "crdt_update"; requestId: string; roomId: string; relativePath: string; epoch: number; update: string }
  // Atomic CRDT rename preserves file identity and epoch.
  | {
      type: "crdt_rename";
      requestId: string;
      operationId?: string;
      roomId: string;
      oldRelativePath: string;
      relativePath: string;
      /** The note the sender renamed. The relay answers NOT_FOUND when another one has the old name by now.
       *  Older clients leave it out, and relays without guardedRenames go by the name alone. */
      fileIdentity?: FileIdentity;
    }
  | PresenceSet;

/** Metadata that prefixes a raw binary frame; the original file bytes follow it. */
export type RawFileFrameMetadata = {
  type: "remote_file_change";
  roomId: string;
  relativePath: string;
  version: number;
  /** SHA-256 of the standard padded base64 text (the legacy sync hash). */
  sha256: string;
  /** SHA-256 of the original bytes (the blob key). Never comparable with sha256. */
  rawSha256: string;
  byteLength: number;
  updatedBy: { userId: string; displayName: string };
  updatedAt: string;
};

export type RoomFileListEntry = { relativePath: string; version: number; sha256: string | null; deleted: boolean; deletedSha256?: string; pathCollision?: boolean; fileId?: string; crdtEpoch?: number; fileIdentity?: FileIdentity };

export type ListFilesResponse = { files: RoomFileListEntry[]; capabilities?: { rawBinarySyncV1?: boolean } };

export type SyncServerMessage =
  | {
      type: "hello_ok";
      requestId: string;
      userId: string;
      deviceId: string;
      /** Relay-owned capabilities. Optional so older hello_ok frames stay valid. */
      capabilities?: {
        crdtOperationReceipts?: boolean;
        portablePaths?: boolean;
        /** POST files/delete accepts a receipt-checked journal delete. */
        guardedJournalDeletes?: boolean;
        /** POST files/delete checks the file ID and epoch on ordinary Markdown deletes. */
        guardedMarkdownDeletes?: boolean;
        /** The relay compares seen text with the live document before deleting. */
        guardedCrdtContentDeletes?: boolean;
        guardedCrdtHistoryDeletes?: boolean;
        /** crdt_rename checks the file ID and epoch it is given. */
        guardedRenames?: boolean;
        /** The relay sends raw binary frames and remote_file_available notices to clients that negotiate them. */
        rawBinarySyncV1?: boolean;
        /** The relay's per-file limit in original bytes. */
        maxFileBytes?: number;
      };
    }
  | {
      type: "hello_error";
      requestId?: string;
      code: "UNAUTHORIZED";
      /** Optional user-facing prose for backward compatibility. */
      message?: string;
    }
  | {
      type: "room_snapshot";
      requestId: string;
      roomId: string;
      crdtEnabled?: boolean;
      files: RoomFileListEntry[];
      /** Readable tombstones omitted from the path list because another entry has the name. */
      deletedFileIdentities?: FileIdentity[];
    }
  | { type: "file_change_ack"; requestId: string; roomId: string; relativePath: string; version: number; sha256: string }
  | { type: "file_delete_ack"; requestId: string; roomId: string; relativePath: string; version: number; deletedSha256?: string }
  | {
      type: "remote_file_change";
      roomId: string;
      relativePath: string;
      version: number;
      sha256: string;
      content: string;
      /** Content lane; absent on older relays. */
      contentEncoding?: "utf8" | "base64";
      updatedBy: { userId: string; displayName: string };
      updatedAt: string;
      /** Known epoch for adopting a live CRDT document. */
      crdtEpoch?: number;
      fileIdentity?: FileIdentity;
    }
  | (Omit<RawFileFrameMetadata, "type"> & { type: "remote_file_available" })
  | { type: "remote_file_delete"; roomId: string; relativePath: string; version: number; deletedSha256?: string; deletedBy: { userId: string; displayName: string }; deletedAt: string }
  | { type: "file_change_rejected"; requestId: string; code: string; message: string; serverVersion?: number; serverSha256?: string | null; serverContent?: string }
  | { type: "revoked"; message: string }
  | { type: "room_deleted"; roomId: string }
  | { type: "room_access_revoked"; roomId: string }
  | { type: "room_permissions_changed"; roomId: string }
  | { type: "security_upgrade_available"; httpsUrl: string; wssUrl: string }
  // CRDT sync.
  | {
      type: "crdt_created";
      requestId: string;
      roomId: string;
      relativePath: string;
      documentId: string;
      epoch: number;
      /** Prevents seeding a document that already existed. */
      adopted?: boolean;
      /** Present when the acknowledged document is still at the assigned path. */
      baseline?: { version: number; sha256: string };
    }
  | { type: "crdt_sync_step1"; roomId: string; relativePath: string; epoch: number; stateVector: string }
  | { type: "crdt_sync_step2"; requestId: string; roomId: string; relativePath: string; epoch: number; update: string }
  | { type: "remote_crdt_update"; roomId: string; relativePath: string; epoch: number; update: string; updatedBy: { userId: string; displayName: string } }
  | { type: "room_mode_changed"; roomId: string; crdtEnabled: boolean }
  /** Sent after the room's blocked file types are saved: the switch, and the list it applies. Older plugins ignore it. */
  | { type: "room_file_policy_changed"; roomId: string; blockExecutables: boolean; blockedFileExtensions: string[] }
  | { type: "crdt_rejected"; requestId?: string; roomId: string; relativePath: string; code: string; message: string; currentEpoch?: number }
  // Atomic CRDT rename.
  | { type: "crdt_renamed"; requestId: string; roomId: string; oldRelativePath: string; relativePath: string; epoch: number }
  | {
      type: "remote_crdt_rename";
      roomId: string;
      oldRelativePath: string;
      relativePath: string;
      epoch: number;
      fileIdentity?: FileIdentity;
      renamedBy: { userId: string; displayName: string };
    }
  // Presence requires advertised support and file read access.
  | PresenceSnapshot
  | RemotePresence
  | PresenceRejected;
/** Bound a complete live document and its largest accepted update before base64 encoding. */
export const MAX_CRDT_DOCUMENT_BYTES = 4 * 1024 * 1024;
export const MAX_CRDT_FRAME_BYTES = Math.ceil(MAX_CRDT_DOCUMENT_BYTES / 3) * 4 + 4096;
