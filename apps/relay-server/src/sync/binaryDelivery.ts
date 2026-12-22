import {
  contentTypeForPath,
  encodeRawFileFrame,
  type RawFileFrameMetadata,
  type SyncServerMessage
} from "@vault-rooms/protocol";
import type { DevicePrincipal } from "../db/repositories/relayRepository.js";
import type { ConnectionRegistry, SyncConnection } from "./connectionRegistry.js";

type RemoteFileChange = Extract<SyncServerMessage, { type: "remote_file_change" }>;

export type BinaryRevisionDelivery = {
  roomId: string;
  relativePath: string;
  version: number;
  /** Legacy sync hash as recorded: SHA-256 of the base64 text the version was written from. */
  sha256: string;
  /** SHA-256 of the original bytes. */
  rawSha256: string;
  bytes: Uint8Array;
  /**
   * The base64 text the writer submitted, if it did. Clients without raw binary support get it unchanged:
   * `sha256` is the hash of exactly this text, which need not be the canonical encoding of `bytes`.
   */
  submittedBase64?: string;
  updatedBy: { userId: string; displayName: string };
  updatedAt: string;
  /** Carried by the legacy JSON message only; raw frames and notices do not have these fields. */
  extra?: Pick<RemoteFileChange, "crdtEpoch" | "fileIdentity">;
  excludeDeviceId?: string;
  /** Skips one connection (the WebSocket writer), as `broadcastToRoom` does. */
  exclude?: SyncConnection;
  canReceive: (principal: DevicePrincipal) => boolean;
  connectionFilter: (connection: SyncConnection) => boolean;
};

/**
 * Delivers one committed binary revision to each room subscriber in the encoding it negotiated:
 * a raw frame when the file itself is within its limit (the client keeps its own room for the frame
 * metadata), a `remote_file_available` notice when it is not, and base64 JSON for clients without
 * raw binary support. Each encoding is built at most once and only when a recipient needs it.
 * Recipient checks (`canReceive`, `connectionFilter`) are the caller's, exactly as for `broadcastToRoom`.
 */
export function deliverBinaryRevision(registry: ConnectionRegistry, input: BinaryRevisionDelivery): void {
  if (contentTypeForPath(input.relativePath) !== "binary") {
    throw new Error("deliverBinaryRevision only delivers binary files.");
  }
  const { bytes } = input;
  const metadata: RawFileFrameMetadata = {
    type: "remote_file_change",
    roomId: input.roomId,
    relativePath: input.relativePath,
    version: input.version,
    sha256: input.sha256,
    rawSha256: input.rawSha256,
    byteLength: bytes.byteLength,
    updatedBy: input.updatedBy,
    updatedAt: input.updatedAt
  };
  let frame: Uint8Array | undefined;
  let notice: string | undefined;
  let legacy: string | undefined;

  registry.broadcastToRoom(
    input.roomId,
    (connection) => {
      if (connection.capabilities.rawBinarySyncV1) {
        if (bytes.byteLength <= connection.rawBinaryMaxPayloadBytes) {
          return (frame ??= encodeRawFileFrame(metadata, bytes));
        }
        const { type: _type, ...rest } = metadata;
        return (notice ??= JSON.stringify({ type: "remote_file_available", ...rest } satisfies SyncServerMessage));
      }
      return (legacy ??= JSON.stringify({
        type: "remote_file_change",
        roomId: input.roomId,
        relativePath: input.relativePath,
        version: input.version,
        sha256: input.sha256,
        content: input.submittedBase64 ?? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
        contentEncoding: "base64",
        updatedBy: input.updatedBy,
        updatedAt: input.updatedAt,
        ...input.extra
      } satisfies SyncServerMessage));
    },
    {
      ...(input.excludeDeviceId === undefined ? {} : { excludeDeviceId: input.excludeDeviceId }),
      ...(input.exclude === undefined ? {} : { exclude: input.exclude }),
      canReceive: input.canReceive,
      connectionFilter: input.connectionFilter
    }
  );
}
