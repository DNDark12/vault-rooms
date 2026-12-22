import { describe, expect, it } from "vitest";
import { RAW_WS_MAX_PAYLOAD_BYTES, RawBinaryCapability } from "./rawBinaryCapability.js";

describe("RawBinaryCapability", () => {
  it("fixes the advertised WebSocket payload below the ws client default", () => {
    expect(RAW_WS_MAX_PAYLOAD_BYTES).toBe(104_857_600 - 65_536);
  });

  it("stays disabled when the relay says nothing (0.3.0 relay)", () => {
    const capability = new RawBinaryCapability("s1");
    const generation = capability.invalidate();
    capability.setFromHello(generation, {});
    capability.setFromList(generation, { files: [] });
    expect(capability.httpEnabled(generation)).toBe(false);
    expect(capability.wsEnabled(generation)).toBe(false);
    expect(capability.relayMaxFileBytes()).toBeUndefined();
  });

  it("enables HTTP only from a file list until hello_ok arrives", () => {
    const capability = new RawBinaryCapability("s1");
    const generation = capability.invalidate();
    capability.setFromList(generation, { files: [], capabilities: { rawBinarySyncV1: true } });
    expect(capability.httpEnabled(generation)).toBe(true);
    expect(capability.wsEnabled(generation)).toBe(false);
    capability.setFromHello(generation, { rawBinarySyncV1: true, maxFileBytes: 5_242_880 });
    expect(capability.wsEnabled(generation)).toBe(true);
    expect(capability.relayMaxFileBytes()).toBe(5_242_880);
  });

  it("ignores late answers from an older generation", () => {
    const capability = new RawBinaryCapability("s1");
    const old = capability.invalidate();
    const current = capability.invalidate();
    capability.setFromList(old, { files: [], capabilities: { rawBinarySyncV1: true } });
    capability.setFromHello(old, { rawBinarySyncV1: true, maxFileBytes: 1 });
    expect(capability.httpEnabled(current)).toBe(false);
    expect(capability.wsEnabled(current)).toBe(false);
    expect(capability.relayMaxFileBytes()).toBeUndefined();
  });

  it("invalidate resets both flags and rejects reads under the old generation", () => {
    const capability = new RawBinaryCapability("s1");
    const first = capability.invalidate();
    capability.setFromHello(first, { rawBinarySyncV1: true, maxFileBytes: 10 });
    const second = capability.invalidate();
    expect(second).toBeGreaterThan(first);
    expect(capability.httpEnabled(second)).toBe(false);
    expect(capability.wsEnabled(second)).toBe(false);
    expect(capability.httpEnabled(first)).toBe(false);
    expect(capability.relayMaxFileBytes()).toBeUndefined();
  });
});
