import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalBase64Length, canonicalBase64Sha256, rawSha256 } from "./binaryHash.js";

function sample(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = i % 251;
  return bytes;
}

function wholeStringHash(bytes: Uint8Array): string {
  return createHash("sha256").update(Buffer.from(bytes).toString("base64")).digest("hex");
}

describe("canonicalBase64Sha256", () => {
  it.each([0, 1, 2, 3, 4, 5, 6, 3 * 65_536 - 1, 3 * 65_536, 3 * 65_536 + 1])("matches the whole-string hash for %i bytes", (length) => {
    const bytes = sample(length);
    expect(canonicalBase64Sha256(bytes)).toBe(wholeStringHash(bytes));
  });

  it("gives the same result for every chunk size", () => {
    const bytes = sample(100_003);
    const expected = wholeStringHash(bytes);
    for (const chunk of [3, 6, 3 * 1024, 1000, 1, 2, 0]) {
      expect(canonicalBase64Sha256(bytes, chunk)).toBe(expected);
    }
  });

  it("matches the plugin's current hash", async () => {
    const bytes = sample(10_000);
    const base64 = Buffer.from(bytes).toString("base64");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(base64)));
    const pluginHash = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    expect(canonicalBase64Sha256(bytes)).toBe(pluginHash);
  });

  it("hashes a subarray view by its own bytes", () => {
    const backing = sample(50);
    const view = backing.subarray(7, 31);
    expect(canonicalBase64Sha256(view)).toBe(wholeStringHash(Uint8Array.from(view)));
  });
});

describe("canonicalBase64Length", () => {
  it("reports the stored base64 length", () => {
    expect(canonicalBase64Length(5_242_880)).toBe(6_990_508);
    expect(canonicalBase64Length(0)).toBe(0);
    expect(canonicalBase64Length(1)).toBe(4);
    expect(canonicalBase64Length(3)).toBe(4);
    expect(canonicalBase64Length(4)).toBe(8);
  });
});

describe("rawSha256", () => {
  it("hashes the bytes themselves", () => {
    const bytes = sample(1234);
    expect(rawSha256(bytes)).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(rawSha256(bytes)).not.toBe(canonicalBase64Sha256(bytes));
  });
});
