import { describe, expect, it } from "vitest";
import { decodeRawFileFrame, encodeRawFileFrame, RAW_FRAME_HEADER_BYTES, RAW_FRAME_MAX_METADATA_BYTES } from "./binaryFrame.js";
import { canonicalBase64Sha256, rawSha256 } from "./binaryHash.js";
import type { RawFileFrameMetadata } from "./protocol.js";

const LIMITS = { maxBodyBytes: 6 * 1024 * 1024 };

function sample(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 7) % 251;
  return bytes;
}

function metadataFor(bytes: Uint8Array, overrides: Record<string, unknown> = {}): RawFileFrameMetadata {
  return {
    type: "remote_file_change",
    roomId: "room_1",
    relativePath: "images/a.png",
    version: 3,
    sha256: canonicalBase64Sha256(bytes),
    rawSha256: rawSha256(bytes),
    byteLength: bytes.byteLength,
    updatedBy: { userId: "usr_1", displayName: "User" },
    updatedAt: "2026-12-21T00:00:00.000Z",
    ...overrides
  } as RawFileFrameMetadata;
}

/** Builds a frame from arbitrary metadata JSON, bypassing the encoder's own checks. */
function craft(metadataJson: string | Uint8Array, body: Uint8Array, declaredLength?: number): Uint8Array {
  const meta = typeof metadataJson === "string" ? new TextEncoder().encode(metadataJson) : metadataJson;
  const frame = new Uint8Array(4 + meta.byteLength + body.byteLength);
  new DataView(frame.buffer).setUint32(0, declaredLength ?? meta.byteLength, false);
  frame.set(meta, 4);
  frame.set(body, 4 + meta.byteLength);
  return frame;
}

function craftFromMetadata(metadata: Record<string, unknown>, body: Uint8Array): Uint8Array {
  return craft(JSON.stringify(metadata), body);
}

describe("raw file frame", () => {
  it("exposes the framing constants", () => {
    expect(RAW_FRAME_HEADER_BYTES).toBe(4);
    expect(RAW_FRAME_MAX_METADATA_BYTES).toBe(16_384);
  });

  it.each([0, 5 * 1024 * 1024])("round trips %i bytes", (length) => {
    const bytes = sample(length);
    const metadata = metadataFor(bytes);
    const frame = encodeRawFileFrame(metadata, bytes);
    expect(frame.byteLength).toBe(4 + Buffer.byteLength(JSON.stringify(metadata)) + length);
    const decoded = decodeRawFileFrame(frame, LIMITS);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.metadata).toEqual(metadata);
    expect(Buffer.from(decoded.bytes).equals(Buffer.from(bytes))).toBe(true);
  });

  it("returns a view of the frame, not a copy", () => {
    const bytes = sample(100);
    const frame = encodeRawFileFrame(metadataFor(bytes), bytes);
    const decoded = decodeRawFileFrame(frame, LIMITS);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.bytes.buffer).toBe(frame.buffer);
  });

  it("rejects a frame shorter than the header", () => {
    expect(decodeRawFileFrame(new Uint8Array(3), LIMITS)).toEqual({ ok: false, reason: "short" });
  });

  it("rejects a declared metadata length that overruns the frame", () => {
    const frame = craft("{}", new Uint8Array(0), 50);
    expect(decodeRawFileFrame(frame, LIMITS)).toEqual({ ok: false, reason: "short" });
  });

  it("rejects metadata above 16 KiB", () => {
    const frame = new Uint8Array(4 + 16_385 + 1);
    new DataView(frame.buffer).setUint32(0, 16_385, false);
    expect(decodeRawFileFrame(frame, LIMITS)).toEqual({ ok: false, reason: "metadata_too_large" });
  });

  it("rejects non-JSON and invalid UTF-8 metadata", () => {
    expect(decodeRawFileFrame(craft("not json", new Uint8Array(0)), LIMITS)).toEqual({ ok: false, reason: "metadata_invalid" });
    expect(decodeRawFileFrame(craft(new Uint8Array([0xff, 0xfe, 0xfd]), new Uint8Array(0)), LIMITS)).toEqual({ ok: false, reason: "metadata_invalid" });
    expect(decodeRawFileFrame(craft("[]", new Uint8Array(0)), LIMITS)).toEqual({ ok: false, reason: "metadata_invalid" });
  });

  it("rejects metadata with a missing or mistyped field", () => {
    const bytes = sample(10);
    const { rawSha256: _omit, ...withoutRaw } = metadataFor(bytes);
    expect(decodeRawFileFrame(craftFromMetadata(withoutRaw, bytes), LIMITS)).toEqual({ ok: false, reason: "metadata_invalid" });
    expect(decodeRawFileFrame(craftFromMetadata(metadataFor(bytes, { type: "remote_file_available" }), bytes), LIMITS)).toEqual({ ok: false, reason: "metadata_invalid" });
    expect(decodeRawFileFrame(craftFromMetadata(metadataFor(bytes, { version: -1 }), bytes), LIMITS)).toEqual({ ok: false, reason: "metadata_invalid" });
    expect(decodeRawFileFrame(craftFromMetadata(metadataFor(bytes, { relativePath: "" }), bytes), LIMITS)).toEqual({ ok: false, reason: "metadata_invalid" });
    expect(decodeRawFileFrame(craftFromMetadata(metadataFor(bytes, { updatedBy: { userId: "u" } }), bytes), LIMITS)).toEqual({ ok: false, reason: "metadata_invalid" });
  });

  it("rejects a byteLength that differs from the remaining bytes", () => {
    const bytes = sample(10);
    expect(decodeRawFileFrame(craftFromMetadata(metadataFor(bytes, { byteLength: 11 }), bytes), LIMITS)).toEqual({ ok: false, reason: "length_mismatch" });
  });

  it("rejects a body above the limit", () => {
    const bytes = sample(100);
    const frame = encodeRawFileFrame(metadataFor(bytes), bytes);
    expect(decodeRawFileFrame(frame, { maxBodyBytes: 99 })).toEqual({ ok: false, reason: "body_too_large" });
    expect(decodeRawFileFrame(frame, { maxBodyBytes: 100 }).ok).toBe(true);
  });

  it("rejects a body whose digest differs from rawSha256", () => {
    const bytes = sample(100);
    const other = sample(100);
    other[50] = (other[50] ?? 0) ^ 1;
    expect(decodeRawFileFrame(craftFromMetadata(metadataFor(bytes), other), LIMITS)).toEqual({ ok: false, reason: "digest_mismatch" });
  });

  it("refuses to encode metadata above 16 KiB", () => {
    const bytes = sample(1);
    expect(() => encodeRawFileFrame(metadataFor(bytes, { relativePath: "x".repeat(17_000) }), bytes)).toThrow();
  });
});
