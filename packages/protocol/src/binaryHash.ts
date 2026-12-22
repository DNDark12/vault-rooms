import { createHash } from "node:crypto";

const DEFAULT_CHUNK_BYTES = 3 * 65_536;

/**
 * SHA-256 (lowercase hex) of the standard padded base64 text of `bytes`, computed
 * without materializing the whole string. Chunks are multiples of 3 bytes so only the
 * final span can produce padding.
 */
export function canonicalBase64Sha256(bytes: Uint8Array, chunkBytes: number = DEFAULT_CHUNK_BYTES): string {
  const span = Math.max(3, Math.floor(chunkBytes / 3) * 3);
  const hash = createHash("sha256");
  for (let offset = 0; offset < bytes.byteLength; offset += span) {
    const part = bytes.subarray(offset, Math.min(offset + span, bytes.byteLength));
    hash.update(Buffer.from(part.buffer, part.byteOffset, part.byteLength).toString("base64"));
  }
  return hash.digest("hex");
}

/** Length of the standard padded base64 text for `byteLength` bytes. */
export function canonicalBase64Length(byteLength: number): number {
  return 4 * Math.ceil(byteLength / 3);
}

/** SHA-256 (lowercase hex) of the bytes themselves, the blob key. */
export function rawSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
