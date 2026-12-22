import { afterEach, describe, expect, it, vi } from "vitest";
import { requestUrl } from "obsidian";
import { RelayApiClient } from "../apiClient.js";
import type { ServerConnection } from "../settings.js";
import { ServerConnectionManager } from "./ServerConnectionManager.js";

// The embedded relay pulls in the sql.js wasm, which a unit test of the capability map does not need.
vi.mock("../serverManager.js", () => ({ EmbeddedRelayServer: class EmbeddedRelayServer {} }));
vi.mock("vault-rooms-relay/embedded-core", () => ({ verifyRotationRecord: vi.fn(), certDerBase64UrlToPem: vi.fn() }));

function server(id: string): ServerConnection {
  return {
    id,
    baseUrl: "http://relay.local:8787",
    userId: "user_1",
    userDisplayName: "User",
    deviceId: id,
    deviceName: "Laptop",
    deviceToken: "token-1",
    isServerOwner: false,
    status: "active",
    securityMode: "plain"
  };
}

function createManager(servers: ServerConnection[]): ServerConnectionManager {
  const ctx = {
    settings: { servers, mountedRooms: {} },
    saveSettings: vi.fn().mockResolvedValue(undefined),
    renderOpenRoomsViews: vi.fn()
  };
  return new ServerConnectionManager(ctx as unknown as ConstructorParameters<typeof ServerConnectionManager>[0]);
}

function enable(manager: ServerConnectionManager, s: ServerConnection): number {
  const capability = manager.rawBinaryCapabilityFor(s);
  const generation = capability.invalidate();
  capability.setFromHello(generation, { rawBinarySyncV1: true, maxFileBytes: 5_242_880 });
  expect(capability.httpEnabled(generation)).toBe(true);
  expect(capability.wsEnabled(generation)).toBe(true);
  return generation;
}

afterEach(() => {
  vi.mocked(requestUrl).mockReset();
});

describe("ServerConnectionManager raw binary capability", () => {
  it("returns one instance per server id and a separate one for another server (server switch)", () => {
    const a = server("a");
    const b = server("b");
    const manager = createManager([a, b]);
    expect(manager.rawBinaryCapabilityFor(a)).toBe(manager.rawBinaryCapabilityFor({ ...a }));
    const generation = enable(manager, a);
    const other = manager.rawBinaryCapabilityFor(b);
    expect(other).not.toBe(manager.rawBinaryCapabilityFor(a));
    expect(other.httpEnabled(other.generation())).toBe(false);
    expect(other.wsEnabled(other.generation())).toBe(false);
    expect(manager.rawBinaryCapabilityFor(a).wsEnabled(generation)).toBe(true);
  });

  it("passes the same instance into every client apiFor builds", () => {
    const a = server("a");
    const manager = createManager([a]);
    expect(manager.apiFor(a).rawBinaryCapability).toBe(manager.rawBinaryCapabilityFor(a));
    expect(manager.apiFor(a)).not.toBe(manager.apiFor(a));
    expect(manager.apiFor(a).rawBinaryCapability).toBe(manager.apiFor(a).rawBinaryCapability);
  });

  it("resets both flags in place when credentials are replaced via upsertServer", () => {
    const a = server("a");
    const manager = createManager([a]);
    const capability = manager.rawBinaryCapabilityFor(a);
    const generation = enable(manager, a);
    manager.upsertServer("http://relay.local:8787", {
      user: { id: "user_1", displayName: "User" },
      device: { id: "a", displayName: "Laptop" },
      deviceToken: "token-2",
      isServerOwner: false
    });
    expect(manager.rawBinaryCapabilityFor(a)).toBe(capability);
    expect(capability.httpEnabled(generation)).toBe(false);
    expect(capability.wsEnabled(generation)).toBe(false);
    expect(capability.httpEnabled(capability.generation())).toBe(false);
    expect(capability.wsEnabled(capability.generation())).toBe(false);
  });

  it("resets both flags in place when the saved connection is replaced (address change)", async () => {
    const a = server("a");
    const manager = createManager([a]);
    const capability = manager.rawBinaryCapabilityFor(a);
    const generation = enable(manager, a);
    vi.mocked(requestUrl).mockResolvedValue({
      status: 200,
      json: { user: { id: "user_1", displayName: "User" }, device: { id: "a", displayName: "Laptop" }, isServerOwner: false }
    } as unknown as Awaited<ReturnType<typeof requestUrl>>);
    await manager.updateServerAddress("a", "http://relay2.local:8787");
    expect(manager.rawBinaryCapabilityFor(a)).toBe(capability);
    expect(capability.httpEnabled(generation)).toBe(false);
    expect(capability.wsEnabled(generation)).toBe(false);
    expect(capability.httpEnabled(capability.generation())).toBe(false);
    expect(capability.wsEnabled(capability.generation())).toBe(false);
  });

  it("invalidates the old holder and drops the entry when a server is forgotten", () => {
    const a = server("a");
    const manager = createManager([a]);
    const old = manager.rawBinaryCapabilityFor(a);
    const generation = enable(manager, a);
    manager.forgetRawBinaryCapability("a");
    expect(old.httpEnabled(generation)).toBe(false);
    expect(old.wsEnabled(generation)).toBe(false);
    expect(old.httpEnabled(old.generation())).toBe(false);
    expect(old.wsEnabled(old.generation())).toBe(false);
    expect(manager.rawBinaryCapabilityFor(a)).not.toBe(old);
  });
});

describe("RelayApiClient.listFiles capability recording", () => {
  const listed = { files: [], capabilities: { rawBinarySyncV1: true } };

  it("records the list answer under the generation read before the request", async () => {
    const a = server("a");
    const manager = createManager([a]);
    const capability = manager.rawBinaryCapabilityFor(a);
    capability.invalidate();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200, json: listed } as unknown as Awaited<ReturnType<typeof requestUrl>>);
    await manager.apiFor(a).listFiles("room_1");
    expect(capability.httpEnabled(capability.generation())).toBe(true);
    expect(capability.wsEnabled(capability.generation())).toBe(false);
  });

  it("ignores the answer when the socket reopened (invalidate) while the request was in flight", async () => {
    const a = server("a");
    const manager = createManager([a]);
    const capability = manager.rawBinaryCapabilityFor(a);
    capability.invalidate();
    vi.mocked(requestUrl).mockImplementation((() => {
      capability.invalidate();
      return Promise.resolve({ status: 200, json: listed });
    }) as unknown as typeof requestUrl);
    await manager.apiFor(a).listFiles("room_1");
    expect(capability.httpEnabled(capability.generation())).toBe(false);
  });

  it("works without a capability (existing call sites)", async () => {
    vi.mocked(requestUrl).mockResolvedValue({ status: 200, json: listed } as unknown as Awaited<ReturnType<typeof requestUrl>>);
    await expect(new RelayApiClient("http://relay.local:8787", "t").listFiles("room_1")).resolves.toEqual(listed);
  });
});
