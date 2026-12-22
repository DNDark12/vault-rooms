import { rawSha256 } from "./binaryHash.js";
import type { RawFileFrameMetadata } from "./protocol.js";

export const RAW_FRAME_HEADER_BYTES = 4;
export const RAW_FRAME_MAX_METADATA_BYTES = 16_384;

export type RawFileFrameDecodeFailure = "short" | "metadata_too_large" | "metadata_invalid" | "length_mismatch" | "body_too_large" | "digest_mismatch";

export type RawFileFrameDecodeResult =
  | { ok: true; metadata: RawFileFrameMetadata; bytes: Uint8Array }
  | { ok: false; reason: RawFileFrameDecodeFailure };

const textEncoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true });

/** Frame layout: 4-byte big-endian metadata length, UTF-8 JSON metadata, original bytes. */
export function encodeRawFileFrame(metadata: RawFileFrameMetadata, bytes: Uint8Array): Uint8Array {
  const meta = textEncoder.encode(JSON.stringify(metadata));
  if (meta.byteLength > RAW_FRAME_MAX_METADATA_BYTES) {
    throw new Error(`Raw frame metadata is ${meta.byteLength} bytes, above the ${RAW_FRAME_MAX_METADATA_BYTES} byte limit.`);
  }
  const frame = new Uint8Array(RAW_FRAME_HEADER_BYTES + meta.byteLength + bytes.byteLength);
  new DataView(frame.buffer).setUint32(0, meta.byteLength, false);
  frame.set(meta, RAW_FRAME_HEADER_BYTES);
  frame.set(bytes, RAW_FRAME_HEADER_BYTES + meta.byteLength);
  return frame;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function safeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseMetadata(value: unknown): RawFileFrameMetadata | null {
  if (!isRecord(value) || value.type !== "remote_file_change") return null;
  const { roomId, relativePath, version, sha256, rawSha256: raw, byteLength, updatedBy, updatedAt } = value;
  if (!nonEmptyString(roomId) || !nonEmptyString(relativePath) || !nonEmptyString(sha256) || !nonEmptyString(raw) || !nonEmptyString(updatedAt)) return null;
  if (!safeCount(version) || !safeCount(byteLength)) return null;
  if (!isRecord(updatedBy) || !nonEmptyString(updatedBy.userId) || typeof updatedBy.displayName !== "string") return null;
  return {
    type: "remote_file_change",
    roomId,
    relativePath,
    version,
    sha256,
    rawSha256: raw,
    byteLength,
    updatedBy: { userId: updatedBy.userId, displayName: updatedBy.displayName },
    updatedAt
  };
}

/** Validates a frame and returns the body as a view over `frame` (no copy). */
export function decodeRawFileFrame(frame: Uint8Array, limits: { maxBodyBytes: number }): RawFileFrameDecodeResult {
  if (frame.byteLength < RAW_FRAME_HEADER_BYTES) return { ok: false, reason: "short" };
  const metadataLength = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, false);
  if (metadataLength > RAW_FRAME_MAX_METADATA_BYTES) return { ok: false, reason: "metadata_too_large" };
  const bodyStart = RAW_FRAME_HEADER_BYTES + metadataLength;
  if (bodyStart > frame.byteLength) return { ok: false, reason: "short" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(strictDecoder.decode(frame.subarray(RAW_FRAME_HEADER_BYTES, bodyStart)));
  } catch {
    return { ok: false, reason: "metadata_invalid" };
  }
  const metadata = parseMetadata(parsed);
  if (!metadata) return { ok: false, reason: "metadata_invalid" };

  const bytes = frame.subarray(bodyStart);
  if (metadata.byteLength !== bytes.byteLength) return { ok: false, reason: "length_mismatch" };
  if (bytes.byteLength > limits.maxBodyBytes) return { ok: false, reason: "body_too_large" };
  if (rawSha256(bytes) !== metadata.rawSha256) return { ok: false, reason: "digest_mismatch" };
  return { ok: true, metadata, bytes };
}
