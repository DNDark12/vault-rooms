import { afterEach, describe, expect, it, vi } from "vitest";
import { requestUrl } from "obsidian";
import { certPemToDerBase64Url, generateServerIdentity, tlsCertificateChainPem } from "vault-rooms-relay/embedded-core";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { FakeBinaryRelay } from "../test/fakeBinaryRelay.js";
import { ControlledSocket, openSyncWorld, settle, type SyncWorld } from "../test/syncSocketWorld.js";
import { RoomSyncSocket, toWsUrl, type RoomSyncSocketDeps } from "./syncWsClient.js";
import { moveNoteTracking, isMountedPathBlocked, VaultSyncEngine, type MountedRoomState, type RelayFileApi, type VaultAdapter } from "./syncClient.js";
import type { ServerConnection } from "./settings.js";
import type { RelayApiClient } from "./apiClient.js";
import type { CrdtWsBridge } from "./crdtSession.js";
import { RAW_WS_MAX_PAYLOAD_BYTES, RawBinaryCapability } from "./rawBinaryCapability.js";

(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

class FakeVaultAdapter implements VaultAdapter {
  files = new Map<string, string>();

  async read(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) {
      throw new Error(`Missing file: ${path}`);
    }
    return content;
  }

  async write(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const content = this.files.get(path) ?? "";
    const buffer = Buffer.from(content, "base64");
    return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.files.set(path, Buffer.from(data).toString("base64"));
  }

  async delete(path: string): Promise<void> {
    this.files.delete(path);
  }

  async recoverFile(path: string, copyPath: string, replacement?: { text: string } | { bytes: Uint8Array }): Promise<void> {
    if (this.files.has(path)) await this.rename(path, copyPath);
    if (replacement) {
      if (this.files.has(path)) throw new Error("Destination exists");
      this.files.set(path, "bytes" in replacement ? Buffer.from(replacement.bytes).toString("base64") : replacement.text);
    }
  }

  async rename(oldPath: string, newPath: string): Promise<boolean> {
    const content = this.files.get(oldPath);
    if (content === undefined) return false;
    this.files.delete(oldPath);
    this.files.set(newPath, content);
    return true;
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.files.keys()].filter((path) => path.startsWith(prefix));
  }

  onChange(): () => void {
    return () => undefined;
  }
}

class FakeApi implements RelayFileApi {
  async readFile(roomId: string, relativePath: string): Promise<{ relativePath: string; version: number; sha256: string; content: string }> {
    return { relativePath, version: 6, sha256: "server-6", content: "# teammate edit\n" };
  }

  async writeFile(): Promise<{ ok: true; relativePath: string; version: number; sha256: string }> {
    throw new Error("not used in these tests");
  }

  async deleteFile(): Promise<{ ok: true; relativePath: string; version: number }> {
    throw new Error("not used in these tests");
  }
}

/** Minimal CrdtWsBridge test double - the remote_file_change gating tests below only need
 *  isSessionOpen() to return a fixed answer, plus a record of registerKnownEpoch calls (ninth
 *  hardware-testing round); the remaining methods are never exercised there. */
class FakeCrdtBridge implements CrdtWsBridge {
  readonly registeredEpochs: Array<{ roomId: string; relativePath: string; epoch: number }> = [];

  constructor(private readonly sessionOpen: boolean) {}

  async handleServerMessage(): Promise<void> {}

  handleRoomSnapshot(): void {}

  onConnected(): void {}

  disconnectCount = 0;

  onDisconnected(): void {
    this.disconnectCount += 1;
  }

  registerKnownEpoch(roomId: string, relativePath: string, epoch: number): void {
    this.registeredEpochs.push({ roomId, relativePath, epoch });
  }

  isSessionOpen(): boolean {
    return this.sessionOpen;
  }
}

type SocketEvent = "open" | "message" | "close" | "error";

class ControllableWebSocket {
  readyState = 1;
  readonly sent: string[] = [];
  readonly close = vi.fn();
  private readonly listeners = new Map<SocketEvent, Array<(event: unknown) => void>>();

  addEventListener(type: SocketEvent, listener: (event: unknown) => void): void {
    const current = this.listeners.get(type) ?? [];
    current.push(listener);
    this.listeners.set(type, current);
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  emit(type: SocketEvent, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function stubControllableWebSockets(): ControllableWebSocket[] {
  const sockets: ControllableWebSocket[] = [];
  const WebSocketSpy = vi.fn(function () {
    const socket = new ControllableWebSocket();
    sockets.push(socket);
    return socket;
  });
  (WebSocketSpy as unknown as { OPEN: number }).OPEN = 1;
  vi.stubGlobal("WebSocket", WebSocketSpy);
  return sockets;
}

async function flushAsyncWork(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function createServer(): ServerConnection {
  return {
    id: "server_1",
    baseUrl: "http://localhost:8787",
    userId: "user_1",
    userDisplayName: "A laptop",
    deviceId: "device_1",
    deviceName: "A laptop",
    deviceToken: "token",
    isServerOwner: false,
    status: "active",
    securityMode: "plain"
  };
}

function createRoom(): MountedRoomState {
  return {
    roomId: "room_1",
    mountPath: "Vault Rooms/demo/Projects Demo",
    files: {}
  };
}

function createDeps(): RoomSyncSocketDeps {
  const vault = new FakeVaultAdapter();
  const api = new FakeApi();
  return {
    getMountedRoom: () => undefined,
    getApi: () => api as unknown as RelayApiClient,
    syncEngine: new VaultSyncEngine(vault, api),
    onApplied: () => undefined,
    onRevoked: () => undefined,
    onRoomDeleted: () => undefined,
    onAccessRevoked: () => undefined
  };
}

function stubWebSocket(): ReturnType<typeof vi.fn> {
  const WebSocketSpy = vi.fn(function (this: { readyState: number; addEventListener: () => void; close: () => void; send: () => void }, _url: string) {
    this.readyState = 0;
    this.addEventListener = vi.fn();
    this.close = vi.fn();
    this.send = vi.fn();
  });
  (WebSocketSpy as unknown as { OPEN: number }).OPEN = 1;
  vi.stubGlobal("WebSocket", WebSocketSpy);
  return WebSocketSpy;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(requestUrl).mockReset();
});

describe("RoomSyncSocket health probe", () => {
  it("maps HTTPS relay URLs to WSS", () => {
    expect(toWsUrl("https://relay.example/base/")).toBe("wss://relay.example/base/sync");
  });

  it("schedules a reconnect without constructing a WebSocket when the health probe fails", async () => {
    const WebSocketSpy = stubWebSocket();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    vi.mocked(requestUrl).mockRejectedValue(new Error("offline"));
    const socket = new RoomSyncSocket(createServer(), createDeps());

    socket.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(requestUrl).toHaveBeenCalledWith({ url: "http://localhost:8787/health", throw: false });
    expect(WebSocketSpy).not.toHaveBeenCalled();
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1000);
    socket.disconnect();
  });

  it("constructs the WebSocket with the sync URL when the health probe succeeds", async () => {
    const WebSocketSpy = stubWebSocket();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const socket = new RoomSyncSocket(createServer(), createDeps());

    socket.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(WebSocketSpy).toHaveBeenCalledWith("ws://localhost:8787/sync");
    socket.disconnect();
  });

  it("hard-stops the reconnect loop when pinned failure classification says stop", async () => {
    const server = { ...createServer(), baseUrl: "https://relay.example", securityMode: "pinned-tls" as const };
    const onPinnedTransportFailure = vi.fn().mockResolvedValue("stop");
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const socket = new RoomSyncSocket(server, { ...createDeps(), onPinnedTransportFailure });

    socket.connect();
    await new Promise((resolve) => setImmediate(resolve));

    expect(onPinnedTransportFailure).toHaveBeenCalledOnce();
    expect(setTimeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(socket.getState()).toBe("offline");
  });
});

describe("RoomSyncSocket security messages", () => {
  it("reports security upgrades and successful pinned hello authentication", async () => {
    const onSecurityUpgradeAvailable = vi.fn();
    const onHelloOk = vi.fn();
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      onSecurityUpgradeAvailable,
      onHelloOk
    });

    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(
      JSON.stringify({ type: "security_upgrade_available", httpsUrl: "https://relay", wssUrl: "wss://relay/sync" })
    );
    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(
      JSON.stringify({ type: "hello_ok", requestId: "hello_1", device: { id: "dev_1" } })
    );

    expect(onSecurityUpgradeAvailable).toHaveBeenCalledOnce();
    expect(onHelloOk).toHaveBeenCalledOnce();
  });

  it("re-probes migration after a plain socket reconnects", async () => {
    let closeHandler: (() => void) | undefined;
    const WebSocketSpy = vi.fn(function (this: {
      readyState: number;
      addEventListener: (type: string, listener: () => void) => void;
      close: () => void;
      send: () => void;
    }) {
      this.readyState = 1;
      this.addEventListener = vi.fn((type: string, listener: () => void) => {
        if (type === "close") closeHandler = listener;
      });
      this.close = vi.fn();
      this.send = vi.fn();
    });
    (WebSocketSpy as unknown as { OPEN: number }).OPEN = 1;
    vi.stubGlobal("WebSocket", WebSocketSpy);
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const onSecurityUpgradeAvailable = vi.fn();
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      onSecurityUpgradeAvailable
    });
    const handleMessage = (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage.bind(socket);

    socket.connect();
    await new Promise((resolve) => setImmediate(resolve));
    await handleMessage(JSON.stringify({ type: "hello_ok", requestId: "hello_1" }));
    expect(onSecurityUpgradeAvailable).toHaveBeenCalledOnce();

    closeHandler?.();
    await handleMessage(JSON.stringify({ type: "hello_ok", requestId: "hello_2" }));
    expect(onSecurityUpgradeAvailable).toHaveBeenCalledTimes(2);
    socket.disconnect();
  });

  // The relay's `hello_error` prose has to reach the notice, which means onRevoked needs a structured
  // reason rather than no arguments at all - otherwise the wording is parsed and then dropped.
  it("hands the relay's revocation reason to onRevoked, and stays callable for a code-only frame", async () => {
    const onRevoked = vi.fn();
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), onRevoked });
    const handleMessage = (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage.bind(socket);

    await handleMessage(
      JSON.stringify({
        type: "hello_error",
        requestId: "hello_1",
        code: "UNAUTHORIZED",
        message: "This device is no longer signed in to this server."
      })
    );
    expect(onRevoked).toHaveBeenCalledWith({
      code: "UNAUTHORIZED",
      message: "This device is no longer signed in to this server."
    });

    // An older relay sends no prose; the callback still fires with just the code so the UI can look up
    // its own wording rather than showing nothing.
    onRevoked.mockClear();
    await handleMessage(JSON.stringify({ type: "hello_error", code: "UNAUTHORIZED" }));
    expect(onRevoked).toHaveBeenCalledWith({ code: "UNAUTHORIZED" });

    // `revoked` carries neither field and must not synthesize empty ones.
    onRevoked.mockClear();
    await handleMessage(JSON.stringify({ type: "revoked" }));
    expect(onRevoked).toHaveBeenCalledWith({});

    socket.disconnect();
  });

  it.each([
    [4001, "credentials_rotated"],
    [4002, "tls_enforced"]
  ])("does not reconnect a stale credential after close code %i", async (code, reason) => {
    const sockets = stubControllableWebSockets();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const socket = new RoomSyncSocket(createServer(), createDeps());

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("close", { code, reason });

    expect(setTimeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(socket.getState()).toBe("offline");
    socket.disconnect();
  });
});

describe("RoomSyncSocket reconnect ordering", () => {
  it("re-subscribes a desired room when the socket closes before its first snapshot", async () => {
    const sockets = stubControllableWebSockets();
    let reconnect: (() => void) | undefined;
    vi.spyOn(window, "setTimeout").mockImplementation(((callback: TimerHandler, delay?: number) => {
      if (delay === 1000) reconnect = callback as () => void;
      return 1;
    }) as typeof window.setTimeout);
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const socket = new RoomSyncSocket(createServer(), createDeps());

    socket.subscribe("room_1");
    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_1" }) });
    await flushAsyncWork();
    expect(sockets[0]?.sent.filter((raw) => JSON.parse(raw).type === "subscribe_room")).toHaveLength(1);

    sockets[0]?.emit("close", { code: 1006 });
    reconnect?.();
    await flushAsyncWork();
    sockets[1]?.emit("open");
    sockets[1]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_2" }) });
    await flushAsyncWork();

    expect(sockets[1]?.sent.filter((raw) => JSON.parse(raw).type === "subscribe_room")).toHaveLength(1);
    socket.disconnect();
  });

  it("ignores a late close from a replaced socket", async () => {
    const sockets = stubControllableWebSockets();
    const reconnects: Array<() => void> = [];
    vi.spyOn(window, "setTimeout").mockImplementation(((callback: TimerHandler, delay?: number) => {
      if (delay === 1000) reconnects.push(callback as () => void);
      return reconnects.length + 1;
    }) as typeof window.setTimeout);
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const socket = new RoomSyncSocket(createServer(), createDeps());

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("close", { code: 1006 });
    reconnects.shift()?.();
    await flushAsyncWork();
    expect(sockets).toHaveLength(2);

    sockets[0]?.emit("close", { code: 1006 });
    expect(reconnects).toHaveLength(0);
    socket.disconnect();
  });

  it("ignores a late message from a replaced socket", async () => {
    const sockets = stubControllableWebSockets();
    const reconnects: Array<() => void> = [];
    vi.spyOn(window, "setTimeout").mockImplementation(((callback: TimerHandler, delay?: number) => {
      if (delay === 1000) reconnects.push(callback as () => void);
      return reconnects.length + 1;
    }) as typeof window.setTimeout);
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const vault = new FakeVaultAdapter();
    const room = createRoom();
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      syncEngine: new VaultSyncEngine(vault, new FakeApi())
    });

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("close", { code: 1006 });
    reconnects.shift()?.();
    await flushAsyncWork();
    sockets[0]?.emit("message", { data: JSON.stringify({
      type: "remote_file_change",
      roomId: "room_1",
      relativePath: "Board.md",
      version: 1,
      sha256: "sha-1",
      content: "stale socket",
      updatedBy: { userId: "user_2", displayName: "Teammate" },
      updatedAt: "2026-01-01"
    }) });
    await flushAsyncWork();

    expect(vault.files.has("Vault Rooms/demo/Projects Demo/Board.md")).toBe(false);
    socket.disconnect();
  });

  it("honors a pinned failure decision after the socket error is followed by close", async () => {
    const sockets = stubControllableWebSockets();
    let resolveDecision!: (decision: "normal") => void;
    const decision = new Promise<"normal">((resolve) => {
      resolveDecision = resolve;
    });
    const onPinnedTransportFailure = vi.fn().mockReturnValue(decision);
    const reconnects: Array<() => void> = [];
    vi.spyOn(window, "setTimeout").mockImplementation(((callback: TimerHandler, delay?: number) => {
      if (delay === 1000) reconnects.push(callback as () => void);
      return reconnects.length + 1;
    }) as typeof window.setTimeout);
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const server = createServer();
    const socket = new RoomSyncSocket(server, { ...createDeps(), onPinnedTransportFailure });

    socket.connect();
    await flushAsyncWork();
    server.securityMode = "pinned-tls";
    sockets[0]?.emit("error", { error: new Error("certificate changed") });
    sockets[0]?.emit("close", { code: 1006 });
    resolveDecision("normal");
    await flushAsyncWork();

    expect(onPinnedTransportFailure).toHaveBeenCalledOnce();
    expect(reconnects).toHaveLength(1);
    socket.disconnect();
  });

  // The pinned-failure branch returns from the close handler before any setState, and its retry/normal
  // decisions reopen the socket without ever leaving "connected". Notifying the CRDT lane only from setState
  // therefore missed this path entirely, leaving a crdt_rename/crdt_create waiting on a reply from a socket
  // that no longer exists - the exact hang the disconnect handling was added to prevent.
  it("fails in-flight CRDT requests when a pinned transport failure closes the socket", async () => {
    const sockets = stubControllableWebSockets();
    let resolveDecision!: (decision: "normal") => void;
    const onPinnedTransportFailure = vi.fn().mockReturnValue(
      new Promise<"normal">((resolve) => {
        resolveDecision = resolve;
      })
    );
    vi.spyOn(window, "setTimeout").mockImplementation(((callback: TimerHandler, delay?: number) => {
      void callback;
      void delay;
      return 1;
    }) as typeof window.setTimeout);
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const server = createServer();
    const crdt = new FakeCrdtBridge(false);
    const socket = new RoomSyncSocket(server, { ...createDeps(), crdt, onPinnedTransportFailure });

    socket.connect();
    await flushAsyncWork();
    // Reach a genuinely connected socket first: the pinned branch below never leaves that state, which is
    // precisely why notifying only from `setState` missed it. Counting from here makes the assertion mean
    // "the close itself failed the pending requests", not "connect() happened to fire it earlier".
    sockets[0]?.emit("open");
    await flushAsyncWork();
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_1" }) });
    await flushAsyncWork();
    expect(socket.getState()).toBe("connected");
    const disconnectsWhileConnected = crdt.disconnectCount;

    server.securityMode = "pinned-tls";
    sockets[0]?.emit("error", { error: new Error("certificate changed") });
    sockets[0]?.emit("close", { code: 1006 });
    resolveDecision("normal");
    await flushAsyncWork();

    expect(crdt.disconnectCount).toBeGreaterThan(disconnectsWhileConnected);
    socket.disconnect();
  });

  it("does not block a new socket hello behind a slow apply from the prior generation", async () => {
    const sockets = stubControllableWebSockets();
    const reconnects: Array<() => void> = [];
    vi.spyOn(window, "setTimeout").mockImplementation(((callback: TimerHandler, delay?: number) => {
      if (delay === 1000) reconnects.push(callback as () => void);
      return reconnects.length + 1;
    }) as typeof window.setTimeout);
    let releaseFirstWrite: (() => void) | undefined;
    let writeCount = 0;
    class SlowFirstWriteVault extends FakeVaultAdapter {
      override async recoverFile(...args: Parameters<FakeVaultAdapter["recoverFile"]>): Promise<void> {
        writeCount += 1;
        if (writeCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          });
        }
        await super.recoverFile(...args);
      }
    }
    const vault = new SlowFirstWriteVault();
    const room = createRoom();
    const onHelloOk = vi.fn();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      syncEngine: new VaultSyncEngine(vault, new FakeApi()),
      onHelloOk
    });
    const change = (version: number, content: string) => JSON.stringify({
      type: "remote_file_change",
      roomId: "room_1",
      relativePath: "Board.md",
      version,
      sha256: `sha-${version}`,
      content,
      updatedBy: { userId: "user_2", displayName: "Teammate" },
      updatedAt: "2026-01-01"
    });

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_a" }) });
    await vi.waitFor(() => expect(onHelloOk).toHaveBeenCalledTimes(1));
    sockets[0]?.emit("message", { data: change(1, "old") });
    await vi.waitFor(() => expect(releaseFirstWrite).toBeTypeOf("function"));

    sockets[0]?.emit("close", { code: 1006 });
    reconnects.shift()?.();
    await flushAsyncWork();
    sockets[1]?.emit("open");
    sockets[1]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_b" }) });
    await flushAsyncWork();

    expect(onHelloOk).toHaveBeenCalledTimes(2);

    sockets[1]?.emit("message", { data: change(2, "new") });
    releaseFirstWrite?.();
    await vi.waitFor(() => expect(room.files["Board.md"]?.serverVersion).toBe(2));
    expect(vault.files.get("Vault Rooms/demo/Projects Demo/Board.md")).toBe("new");
    socket.disconnect();
  });

  it("closes a socket that never acknowledges hello", async () => {
    const sockets = stubControllableWebSockets();
    let helloTimeout: (() => void) | undefined;
    vi.spyOn(window, "setTimeout").mockImplementation(((callback: TimerHandler, delay?: number) => {
      if (delay === 10_000) helloTimeout = callback as () => void;
      return 1;
    }) as typeof window.setTimeout);
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const socket = new RoomSyncSocket(createServer(), createDeps());

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");
    helloTimeout?.();

    expect(helloTimeout).toBeTypeOf("function");
    expect(sockets[0]?.close).toHaveBeenCalledOnce();
    socket.disconnect();
  });

  it("applies incoming changes in receive order even when the first vault write is slow", async () => {
    const sockets = stubControllableWebSockets();
    let releaseFirstWrite: (() => void) | undefined;
    let writeCount = 0;
    class SlowFirstWriteVault extends FakeVaultAdapter {
      override async recoverFile(...args: Parameters<FakeVaultAdapter["recoverFile"]>): Promise<void> {
        writeCount += 1;
        if (writeCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          });
        }
        await super.recoverFile(...args);
      }
    }
    const vault = new SlowFirstWriteVault();
    const api = new FakeApi();
    const room = createRoom();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      syncEngine: new VaultSyncEngine(vault, api)
    });

    socket.connect();
    await flushAsyncWork();
    const change = (version: number, content: string) => JSON.stringify({
      type: "remote_file_change",
      roomId: "room_1",
      relativePath: "Board.md",
      version,
      sha256: `sha-${version}`,
      content,
      updatedBy: { userId: "user_2", displayName: "Teammate" },
      updatedAt: "2026-01-01"
    });
    sockets[0]?.emit("message", { data: change(1, "old") });
    sockets[0]?.emit("message", { data: change(2, "new") });
    await flushAsyncWork();
    releaseFirstWrite?.();
    await vi.waitFor(() => expect(room.files["Board.md"]?.serverVersion).toBe(2));

    expect(vault.files.get("Vault Rooms/demo/Projects Demo/Board.md")).toBe("new");
    socket.disconnect();
  });
});

describe("RoomSyncSocket room subscription lifecycle", () => {
  it("sends unsubscribe_room and does not restore that room after reconnect", async () => {
    const sockets = stubControllableWebSockets();
    let reconnect: (() => void) | undefined;
    vi.spyOn(window, "setTimeout").mockImplementation(((callback: TimerHandler, delay?: number) => {
      if (delay === 1000) reconnect = callback as () => void;
      return 1;
    }) as typeof window.setTimeout);
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const socket = new RoomSyncSocket(createServer(), createDeps());

    socket.subscribe("room_1");
    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_1" }) });
    await flushAsyncWork();

    socket.unsubscribe("room_1");
    expect(sockets[0]?.sent.map((raw) => JSON.parse(raw))).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "unsubscribe_room", roomId: "room_1" })])
    );

    sockets[0]?.emit("close", { code: 1006 });
    reconnect?.();
    await flushAsyncWork();
    sockets[1]?.emit("open");
    sockets[1]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_2" }) });
    await flushAsyncWork();

    expect(sockets[1]?.sent.filter((raw) => JSON.parse(raw).type === "subscribe_room")).toHaveLength(0);
    socket.disconnect();
  });

  it("drops CRDT messages for a room that is no longer mounted", async () => {
    const handleServerMessage = vi.fn(async () => undefined);
    const crdt: CrdtWsBridge = {
      handleServerMessage,
      handleRoomSnapshot: () => undefined,
      onConnected: () => undefined,
      onDisconnected: () => undefined,
      registerKnownEpoch: () => undefined,
      isSessionOpen: () => false
    };
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => undefined,
      crdt
    });
    const handleMessage = (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage.bind(socket);

    await handleMessage(
      JSON.stringify({
        type: "remote_crdt_update",
        roomId: "room_1",
        relativePath: "Board.md",
        epoch: 1,
        update: "",
        updatedBy: { userId: "user_2", displayName: "Teammate" }
      })
    );

    expect(handleServerMessage).not.toHaveBeenCalled();
  });
});

describe("RoomSyncSocket room_mode_changed", () => {
  it("reports the new crdtEnabled flag via onRoomModeChanged and still re-subscribes a desired room", async () => {
    const sockets = stubControllableWebSockets();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const onRoomModeChanged = vi.fn();
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), onRoomModeChanged });

    socket.subscribe("room_1");
    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_1" }) });
    await flushAsyncWork();
    const subscribesBefore = sockets[0]?.sent.filter((raw) => JSON.parse(raw).type === "subscribe_room").length ?? 0;

    sockets[0]?.emit("message", { data: JSON.stringify({ type: "room_mode_changed", roomId: "room_1", crdtEnabled: true }) });
    await flushAsyncWork();

    expect(onRoomModeChanged).toHaveBeenCalledWith("room_1", true);
    const subscribesAfter = sockets[0]?.sent.filter((raw) => JSON.parse(raw).type === "subscribe_room").length ?? 0;
    expect(subscribesAfter).toBe(subscribesBefore + 1);
    socket.disconnect();
  });

  it("asks for the room again when the change of mode fails", async () => {
    const sockets = stubControllableWebSockets();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onRoomModeChanged = vi.fn().mockRejectedValueOnce(new Error("EBUSY"));
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), onRoomModeChanged });
    socket.subscribe("room_1");
    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_1" }) });
    await flushAsyncWork();
    const subscribes = () => sockets[0]?.sent.filter((raw) => JSON.parse(raw).type === "subscribe_room").length ?? 0;
    const before = subscribes();
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "room_mode_changed", roomId: "room_1", crdtEnabled: false }) });
    await vi.waitFor(() => expect(subscribes()).toBe(before + 1), 3_000);
    socket.disconnect();
  });

  it("does not throw when onRoomModeChanged is not provided (optional dep)", async () => {
    const socket = new RoomSyncSocket(createServer(), createDeps());
    const handleMessage = (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage.bind(socket);

    await expect(handleMessage(JSON.stringify({ type: "room_mode_changed", roomId: "room_1", crdtEnabled: false }))).resolves.toBeUndefined();
  });
});

describe("RoomSyncSocket room_file_policy_changed", () => {
  it("hands the pushed policy to the plugin", async () => {
    const onRoomFilePolicyChanged = vi.fn();
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), onRoomFilePolicyChanged });
    const handleMessage = (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage.bind(socket);

    await handleMessage(JSON.stringify({ type: "room_file_policy_changed", roomId: "room_1", blockExecutables: true, blockedFileExtensions: ["sh"] }));
    expect(onRoomFilePolicyChanged).toHaveBeenLastCalledWith("room_1", true, ["sh"]);

    // A malformed list is dropped rather than trusted; the plugin keeps the list it knew.
    await handleMessage(JSON.stringify({ type: "room_file_policy_changed", roomId: "room_1", blockExecutables: false, blockedFileExtensions: "sh" }));
    expect(onRoomFilePolicyChanged).toHaveBeenLastCalledWith("room_1", false, undefined);
  });
});

// Second-hardware-testing-round item 1: a device that never opens a CRDT file's editor never
// received live updates for it, because the relay used to exclude every CRDT-capable connection
// from the materialized remote_file_change fallback broadcast on the assumption the CRDT lane
// already delivered it via remote_crdt_update - which silently no-ops when no local session is
// open. Now that the relay sends this broadcast to every subscriber regardless of capability (see
// relayCore.ts), the client must decide whether to apply it: skip it when a live CRDT session
// already owns this path (avoid clobbering in-flight editor state), apply it otherwise (this is
// what keeps a never-opened CRDT file's on-disk copy fresh, and is unchanged behavior for any
// ordinary non-CRDT path/room).
describe("RoomSyncSocket remote_file_change CRDT session gating", () => {
  function remoteFileChangeMessage(): string {
    return JSON.stringify({
      type: "remote_file_change",
      roomId: "room_1",
      relativePath: "Board.md",
      version: 1,
      sha256: "sha-1",
      content: "materialized snapshot",
      updatedBy: { userId: "user_2", displayName: "Teammate" },
      updatedAt: "2026-01-01"
    });
  }

  it("does not apply a remote_file_change when a CRDT session is already open for the path", async () => {
    const sockets = stubControllableWebSockets();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const vault = new FakeVaultAdapter();
    const room = createRoom();
    const engine = new VaultSyncEngine(vault, new FakeApi());
    const applySpy = vi.spyOn(engine, "applyRemoteChange");
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      syncEngine: engine,
      crdt: new FakeCrdtBridge(true)
    });

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("message", { data: remoteFileChangeMessage() });
    await flushAsyncWork();

    expect(applySpy).not.toHaveBeenCalled();
    expect(vault.files.has("Vault Rooms/demo/Projects Demo/Board.md")).toBe(false);
    socket.disconnect();
  });

  it("applies a remote_file_change as before when no CRDT session is open for the path", async () => {
    const sockets = stubControllableWebSockets();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const vault = new FakeVaultAdapter();
    const room = createRoom();
    const engine = new VaultSyncEngine(vault, new FakeApi());
    const applySpy = vi.spyOn(engine, "applyRemoteChange");
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      syncEngine: engine,
      crdt: new FakeCrdtBridge(false)
    });

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("message", { data: remoteFileChangeMessage() });
    await flushAsyncWork();

    expect(applySpy).toHaveBeenCalledOnce();
    expect(vault.files.get("Vault Rooms/demo/Projects Demo/Board.md")).toBe("materialized snapshot");
    socket.disconnect();
  });

  it("applies a remote_file_change as before when there is no CRDT bridge configured at all (non-CRDT room / legacy setup)", async () => {
    const sockets = stubControllableWebSockets();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const vault = new FakeVaultAdapter();
    const room = createRoom();
    const engine = new VaultSyncEngine(vault, new FakeApi());
    const applySpy = vi.spyOn(engine, "applyRemoteChange");
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      syncEngine: engine
    });

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("message", { data: remoteFileChangeMessage() });
    await flushAsyncWork();

    expect(applySpy).toHaveBeenCalledOnce();
    expect(vault.files.get("Vault Rooms/demo/Projects Demo/Board.md")).toBe("materialized snapshot");
    socket.disconnect();
  });

  it("does not overwrite or delete a path protected by the offline CRDT journal", async () => {
    const vault = new FakeVaultAdapter();
    vault.files.set("Vault Rooms/demo/Projects Demo/Board.md", "local offline note");
    const room = createRoom();
    const engine = new VaultSyncEngine(vault, new FakeApi());
    const applyChange = vi.spyOn(engine, "applyRemoteChange");
    const applyDelete = vi.spyOn(engine, "applyRemoteDelete");
    const onProtectedRemoteDelete = vi.fn();
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      syncEngine: engine,
      isCrdtPathProtected: (_roomId, relativePath) => relativePath === "Board.md",
      onProtectedRemoteDelete
    });
    const handleMessage = (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage.bind(socket);

    await handleMessage(remoteFileChangeMessage());
    await handleMessage(JSON.stringify({
      type: "remote_file_delete",
      roomId: "room_1",
      relativePath: "Board.md",
      version: 2,
      deletedBy: { userId: "user_2", displayName: "Teammate" },
      deletedAt: "2026-01-01"
    }));

    expect(applyChange).not.toHaveBeenCalled();
    expect(applyDelete).not.toHaveBeenCalled();
    // The journal still hears about it, so a delete it holds for that name can settle now.
    expect(onProtectedRemoteDelete).toHaveBeenCalledWith("room_1", "Board.md", false);
    expect(vault.files.get("Vault Rooms/demo/Projects Demo/Board.md")).toBe("local offline note");
  });

  it.each([
    ["remembers the identity of a note whose rename waits", 3, { fileId: "file_1", epoch: 0 }],
    ["does not take the identity of a later note under the same name", 4, undefined]
  ])("%s", async (_title, version, expected) => {
    const vault = new FakeVaultAdapter();
    const room = createRoom();
    room.files["Board.md"] = { serverVersion: 3, serverSha256: "s1", localSha256: "s1", dirty: false };
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      syncEngine: new VaultSyncEngine(vault, new FakeApi()),
      isCrdtPathProtected: () => true
    });
    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot", roomId: "room_1",
      files: [{ relativePath: "Board.md", version, sha256: "s1", deleted: false, crdtEpoch: 0, fileIdentity: { fileId: "file_1", epoch: 0 } }]
    }));
    expect(room.files["Board.md"]!.fileIdentity).toEqual(expected);
    expect(vault.files.size).toBe(0);
  });

  it("leaves a queued note of a blocked file type as it is when a peer renames it", async () => {
    const handleServerMessage = vi.fn(async () => undefined);
    const room: MountedRoomState = { ...createRoom(), crdtEnabled: true, canPushLocalEdits: true, blockExecutables: true, pendingCrdtTextPaths: ["Tool.app/Readme.md"] };
    room.files["Tool.app/Readme.md"] = { serverVersion: 1, serverSha256: "s1", localSha256: "s1", dirty: false };
    const before = structuredClone(room);
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      crdt: {
        handleServerMessage,
        handleRoomSnapshot: () => undefined,
        onConnected: () => undefined,
        onDisconnected: () => undefined,
        registerKnownEpoch: () => undefined,
        isSessionOpen: () => false
      }
    });
    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(JSON.stringify({
      type: "remote_crdt_rename", roomId: "room_1", oldRelativePath: "Tool.app/Readme.md", relativePath: "Moved.md", epoch: 1,
      renamedBy: { userId: "user_2", displayName: "Teammate" }
    }));
    expect(room).toEqual(before);
    expect(handleServerMessage).not.toHaveBeenCalled();
  });

  it("does not apply a peer rename across a journal-protected path", async () => {
    const handleServerMessage = vi.fn(async () => undefined);
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => createRoom(),
      isCrdtPathProtected: (_roomId, relativePath) => relativePath === "Board.md",
      crdt: {
        handleServerMessage,
        handleRoomSnapshot: () => undefined,
        onConnected: () => undefined,
        onDisconnected: () => undefined,
        registerKnownEpoch: () => undefined,
        isSessionOpen: () => false
      }
    });

    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(JSON.stringify({
      type: "remote_crdt_rename",
      roomId: "room_1",
      oldRelativePath: "Board.md",
      relativePath: "Moved.md",
      epoch: 1,
      renamedBy: { userId: "user_2", displayName: "Teammate" }
    }));

    expect(handleServerMessage).not.toHaveBeenCalled();
  });

  /** A note tracked as Board.md, and what the socket does when a peer renames it to Moved.md. */
  async function renamedByPeer(overrides: Partial<ConstructorParameters<typeof RoomSyncSocket>[1]>) {
    const room: MountedRoomState = { ...createRoom(), crdtEnabled: true };
    room.files["Board.md"] = { serverVersion: 1, serverSha256: "s1", localSha256: "s1", dirty: false };
    const handleServerMessage = vi.fn(async () => { moveNoteTracking(room, "Board.md", "Moved.md"); });
    const holdMissingDocument = vi.fn();
    const vault = new FakeVaultAdapter();
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      syncEngine: new VaultSyncEngine(vault, new FakeApi()),
      crdt: {
        handleServerMessage, holdMissingDocument,
        handleRoomSnapshot: () => undefined,
        onConnected: () => undefined,
        onDisconnected: () => undefined,
        registerKnownEpoch: () => undefined,
        isSessionOpen: () => false
      },
      ...overrides
    });
    socket.subscribe("room_1");
    const refreshRoom = vi.spyOn(socket, "refreshRoom").mockImplementation(() => undefined);
    const rename = () => (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(JSON.stringify({
      type: "remote_crdt_rename", roomId: "room_1", oldRelativePath: "Board.md", relativePath: "Moved.md", epoch: 0,
      renamedBy: { userId: "user_2", displayName: "Teammate" }
    }));
    return { room, vault, handleServerMessage, holdMissingDocument, refreshRoom, rename };
  }

  it.each([true, false])("downloads a note again whose file went missing while a peer renamed it (missing: %s)", async (missing) => {
    const { room, vault, handleServerMessage, refreshRoom, rename } = await renamedByPeer({});
    // The user can delete or rename the file just before it gets its new name.
    if (!missing) vault.files.set("Vault Rooms/demo/Projects Demo/Moved.md", "text");
    await rename();
    expect(handleServerMessage).toHaveBeenCalledOnce();
    expect(Object.keys(room.files)).toEqual(missing ? [] : ["Moved.md"]);
    expect(refreshRoom).toHaveBeenCalledTimes(missing ? 1 : 0);
  });

  it("closes the old name of a note that a peer moves to a name that waits for a queued operation", async () => {
    const { handleServerMessage, holdMissingDocument, rename } = await renamedByPeer({
      isCrdtPathProtected: (_roomId, relativePath) => relativePath === "Moved.md"
    });
    await rename();
    expect(handleServerMessage).not.toHaveBeenCalled();
    // Left open, the document would mix with the next note under its old name.
    expect(holdMissingDocument).toHaveBeenCalledExactlyOnceWith("room_1", "Board.md");
  });
});

describe("RoomSyncSocket.reconcileSnapshot", () => {
  it("does not apply a reconnect snapshot over an open CRDT session with offline edits", async () => {
    const vault = new FakeVaultAdapter();
    vault.files.set("Vault Rooms/demo/Projects Demo/Board.md", "local offline edit");
    const room = createRoom();
    room.files["Board.md"] = {
      serverVersion: 5,
      serverSha256: "server-5",
      localSha256: "server-5",
      dirty: false,
      localDeleted: false
    };
    const api = new FakeApi();
    const readFile = vi.spyOn(api, "readFile");
    const engine = new VaultSyncEngine(vault, api);
    const applyChange = vi.spyOn(engine, "applyRemoteChange");
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      getApi: () => api as unknown as RelayApiClient,
      syncEngine: engine,
      crdt: new FakeCrdtBridge(true)
    });

    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot",
      requestId: "snapshot_reconnect",
      roomId: "room_1",
      files: [{ relativePath: "Board.md", version: 6, sha256: "server-6", deleted: false, crdtEpoch: 2 }]
    }));

    expect(readFile).not.toHaveBeenCalled();
    expect(applyChange).not.toHaveBeenCalled();
    expect(vault.files.get("Vault Rooms/demo/Projects Demo/Board.md")).toBe("local offline edit");
  });

  it.each([true, false])("keeps the file of a note whose new name waits for a queued operation (waits: %s)", async (waits) => {
    const vault = new FakeVaultAdapter();
    vault.files.set("Vault Rooms/demo/Projects Demo/Board.md", "text");
    const fileIdentity = { fileId: "file_1", epoch: 0 };
    const room: MountedRoomState = { ...createRoom(), crdtEnabled: true, canPushLocalEdits: true };
    room.files["Board.md"] = { serverVersion: 1, serverSha256: "s1", localSha256: "s1", dirty: false, fileIdentity };
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api);
    const applyDelete = vi.spyOn(engine, "applyRemoteDelete");
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      getApi: () => api as unknown as RelayApiClient,
      syncEngine: engine,
      isCrdtPathProtected: (_roomId, relativePath) => waits && relativePath === "Moved.md"
    });
    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot", roomId: "room_1", files: [
        { relativePath: "Board.md", version: 2, sha256: null, deleted: true },
        // Without the queued operation another note has the new name, so the deleted name is just that.
        { relativePath: "Moved.md", version: 1, sha256: "s1", deleted: false, crdtEpoch: 0, fileIdentity: waits ? fileIdentity : { fileId: "file_2", epoch: 0 } }
      ]
    }));
    expect(applyDelete).toHaveBeenCalledTimes(waits ? 0 : 1);
    expect(vault.files.has("Vault Rooms/demo/Projects Demo/Board.md")).toBe(waits);
  });

  it.each([
    ["a snapshot has a new note there", { type: "room_snapshot", roomId: "room_1", files: [{ relativePath: "New.md", version: 1, sha256: "s1", deleted: false, crdtEpoch: 0 }] }],
    ["a live change brings a new note there", {
      type: "remote_file_change", roomId: "room_1", relativePath: "New.md", version: 1, sha256: "s1", content: "text", encoding: "utf8", crdtEpoch: 0,
      updatedBy: { userId: "user_2", displayName: "Teammate" }, updatedAt: "2026-01-01"
    }],
    ["a peer deletes the note there", {
      type: "remote_file_delete", roomId: "room_1", relativePath: "New.md", version: 2, deletedBy: { userId: "user_2", displayName: "Teammate" }, deletedAt: "2026-01-01"
    }]
  ])("asks again about a name once no queued operation holds it, when %s", async (_when, message) => {
    let queued = true;
    const room: MountedRoomState = { ...createRoom(), crdtEnabled: true, canPushLocalEdits: true };
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      isCrdtPathProtected: (_roomId, relativePath) => queued && relativePath === "New.md"
    });
    const requestSnapshot = vi.spyOn(socket as unknown as { recoverLostFrame: (roomId: string) => void }, "recoverLostFrame").mockImplementation(() => undefined);
    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(JSON.stringify(message));
    expect(room.files).toEqual({});
    socket.onQueuedOperationsChanged();
    expect(requestSnapshot).not.toHaveBeenCalled();
    queued = false;
    socket.onQueuedOperationsChanged();
    socket.onQueuedOperationsChanged();
    expect(requestSnapshot).toHaveBeenCalledExactlyOnceWith("room_1");
  });

  it("still applies a reconnect snapshot without a CRDT epoch after live editing was disabled", async () => {
    const vault = new FakeVaultAdapter();
    vault.files.set("Vault Rooms/demo/Projects Demo/Board.md", "stale local text");
    const room = createRoom();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api);
    const applyChange = vi.spyOn(engine, "applyRemoteChange");
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      getApi: () => api as unknown as RelayApiClient,
      syncEngine: engine,
      crdt: new FakeCrdtBridge(true)
    });

    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot",
      requestId: "snapshot_crdt_disabled",
      roomId: "room_1",
      files: [{ relativePath: "Board.md", version: 6, sha256: "server-6", deleted: false }]
    }));

    expect(applyChange).toHaveBeenCalledOnce();
    expect(vault.files.get("Vault Rooms/demo/Projects Demo/Board.md")).toBe("# teammate edit\n");
  });

  it("protects journal paths and announces receipt-capable snapshot readiness only after reconciliation", async () => {
    const vault = new FakeVaultAdapter();
    vault.files.set("Vault Rooms/demo/Projects Demo/Offline.md", "local offline note");
    const room = createRoom();
    const api = new FakeApi();
    const readFile = vi.spyOn(api, "readFile");
    const order: string[] = [];
    const onRoomSnapshotApplied = vi.fn((_roomId: string, receiptsSupported: boolean) => {
      order.push(`ready:${receiptsSupported}`);
    });
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      getApi: () => api as unknown as RelayApiClient,
      syncEngine: new VaultSyncEngine(vault, api),
      isCrdtPathProtected: (_roomId, relativePath) => relativePath === "Offline.md",
      onRoomSnapshotApplied,
      crdt: {
        handleServerMessage: async () => undefined,
        handleRoomSnapshot: () => { order.push("epochs"); },
        onConnected: () => undefined,
        onDisconnected: () => undefined,
        registerKnownEpoch: () => undefined,
        isSessionOpen: () => false
      }
    });
    const handleMessage = (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage.bind(socket);
    expect(socket.supportsGuardedJournalDeletes()).toBe(false);
    expect(socket.supportsGuardedMarkdownDeletes()).toBe(false);
    await handleMessage(JSON.stringify({
      type: "hello_ok",
      requestId: "hello_1",
      userId: "user_1",
      deviceId: "device_1",
      capabilities: { crdtOperationReceipts: true }
    }));
    // A relay that does not name guarded deletes keeps the CAS delete path.
    expect(socket.supportsGuardedJournalDeletes()).toBe(false);
    await handleMessage(JSON.stringify({
      type: "hello_ok",
      requestId: "hello_2",
      userId: "user_1",
      deviceId: "device_1",
      capabilities: { crdtOperationReceipts: true, guardedJournalDeletes: true }
    }));
    expect(socket.supportsGuardedJournalDeletes()).toBe(true);
    expect(socket.supportsGuardedMarkdownDeletes()).toBe(false);
    await handleMessage(JSON.stringify({
      type: "hello_ok",
      requestId: "hello_3",
      userId: "user_1",
      deviceId: "device_1",
      capabilities: { crdtOperationReceipts: true, guardedJournalDeletes: true, guardedMarkdownDeletes: true }
    }));
    expect(socket.supportsGuardedMarkdownDeletes()).toBe(true);
    await handleMessage(JSON.stringify({
      type: "hello_ok", requestId: "hello_eeafbda", userId: "user_1", deviceId: "device_1",
      capabilities: { crdtOperationReceipts: true, guardedCrdtContentDeletes: true }
    }));
    expect(socket.supportsGuardedCrdtContentDeletes()).toBe(true);
    expect(socket.supportsGuardedCrdtHistoryDeletes()).toBe(false);
    await handleMessage(JSON.stringify({
      type: "hello_ok", requestId: "hello_current", userId: "user_1", deviceId: "device_1",
      capabilities: { crdtOperationReceipts: true, guardedCrdtContentDeletes: true, guardedCrdtHistoryDeletes: true }
    }));
    expect(socket.supportsGuardedCrdtHistoryDeletes()).toBe(true);
    await handleMessage(JSON.stringify({
      type: "room_snapshot",
      requestId: "snapshot_1",
      roomId: "room_1",
      files: [{ relativePath: "Offline.md", version: 9, sha256: "server", deleted: false, crdtEpoch: 2 }]
    }));

    expect(readFile).not.toHaveBeenCalled();
    expect(vault.files.get("Vault Rooms/demo/Projects Demo/Offline.md")).toBe("local offline note");
    expect(order).toEqual(["epochs", "ready:true"]);
    expect(onRoomSnapshotApplied).toHaveBeenCalledWith("room_1", true, [expect.objectContaining({ relativePath: "Offline.md" })], expect.any(Number));
  });

  it("leaves an offline delete to be sent while the shared file is what this device had", async () => {
    const vault = new FakeVaultAdapter();
    const api = new FakeApi();
    const engine = new VaultSyncEngine(vault, api);
    const room = createRoom();
    // File was synced at v5, then the device went offline and the user deleted it locally. The
    // delete push failed with a network error, so localDeleted is still true and the on-disk file
    // is already gone.
    room.files["Board.md"] = { serverVersion: 5, serverSha256: "server-5", localSha256: "server-5", dirty: false, localDeleted: true };

    let applied = false;
    const deps: RoomSyncSocketDeps = {
      getMountedRoom: () => room,
      getApi: () => api as unknown as RelayApiClient,
      syncEngine: engine,
      onApplied: () => {
        applied = true;
      },
      onRevoked: () => undefined,
      onRoomDeleted: () => undefined,
      onAccessRevoked: () => undefined
    };
    const socket = new RoomSyncSocket(createServer(), deps);

    // Reconnecting delivers a room_snapshot with the version that was deleted here.
    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(
      JSON.stringify({
        type: "room_snapshot",
        requestId: "req_1",
        roomId: "room_1",
        files: [{ relativePath: "Board.md", version: 6, sha256: "server-5", deleted: false }]
      })
    );

    expect(await vault.exists("Vault Rooms/demo/Projects Demo/Board.md")).toBe(false);
    expect(room.files["Board.md"]?.localDeleted).toBe(true);
    expect(applied).toBe(false);
  });

  it("continues reconciling later files when one snapshot read fails", async () => {
    const vault = new FakeVaultAdapter();
    const room = createRoom();
    const api = new FakeApi();
    vi.spyOn(api, "readFile").mockImplementation(async (_roomId, relativePath) => {
      if (relativePath === "Gone.md") throw new Error("not found");
      return { relativePath, version: 2, sha256: "sha-2", content: "kept" };
    });
    const onApplied = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const socket = new RoomSyncSocket(createServer(), {
      ...createDeps(),
      getMountedRoom: () => room,
      getApi: () => api as unknown as RelayApiClient,
      syncEngine: new VaultSyncEngine(vault, api),
      onApplied
    });

    await expect((socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot",
      roomId: "room_1",
      files: [
        { relativePath: "Gone.md", version: 2, sha256: "gone", deleted: false },
        { relativePath: "Kept.md", version: 2, sha256: "sha-2", deleted: false }
      ]
    }))).resolves.toBeUndefined();

    expect(vault.files.get("Vault Rooms/demo/Projects Demo/Kept.md")).toBe("kept");
    expect(onApplied).toHaveBeenCalledOnce();
    expect(consoleError).toHaveBeenCalledOnce();
  });
});

// The socket's job for presence is narrow: advertise the capability, and route the three server
// variants through the same mounted-room gate and ordering queue the CRDT lane already uses.
describe("RoomSyncSocket presence negotiation", () => {
  it("advertises crdt and presence together on hello", async () => {
    const sockets = stubControllableWebSockets();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const socket = new RoomSyncSocket(createServer(), createDeps());

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");

    const hello = sockets[0]?.sent.map((raw) => JSON.parse(raw)).find((message) => message.type === "hello");
    // extendedBinarySync (2026-08-03 sync-widening): this build always advertises it too - see
    // isLegacyEligiblePath's doc comment in @vault-rooms/protocol for why an older build must never
    // advertise this unconditionally the way crdt/presence are.
    expect(hello?.capabilities).toEqual({ crdt: true, presence: true, extendedBinarySync: true, portablePaths: true, rawBinarySyncV1: true });
    socket.disconnect();
  });

  it("routes every presence variant to the CRDT bridge for a mounted room", async () => {
    const sockets = stubControllableWebSockets();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const seen: string[] = [];
    const deps = createDeps();
    const socket = new RoomSyncSocket(createServer(), {
      ...deps,
      getMountedRoom: () => ({ ...createRoom(), unmounted: false }),
      crdt: {
        handleServerMessage: async (message) => {
          seen.push(message.type);
        },
        handleRoomSnapshot: () => undefined,
        onConnected: () => undefined,
        onDisconnected: () => undefined,
        registerKnownEpoch: () => undefined,
        isSessionOpen: () => true
      } as CrdtWsBridge
    });

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_1" }) });
    await flushAsyncWork();

    for (const message of [
      { type: "presence_snapshot", roomId: "room_1", relativePath: "Board.md", epoch: 0, states: [] },
      {
        type: "remote_presence",
        roomId: "room_1",
        relativePath: "Board.md",
        epoch: 0,
        state: { clientId: 1, user: { userId: "usr_a", displayName: "A" }, cursor: null }
      },
      { type: "presence_rejected", roomId: "room_1", relativePath: "Board.md", code: "PERMISSION_DENIED", message: "no" }
    ]) {
      sockets[0]?.emit("message", { data: JSON.stringify(message) });
    }
    await flushAsyncWork();

    expect(seen).toEqual(["presence_snapshot", "remote_presence", "presence_rejected"]);
    socket.disconnect();
  });

  it("ignores presence for a room this device no longer owns", async () => {
    const sockets = stubControllableWebSockets();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const seen: string[] = [];
    const deps = createDeps();
    const socket = new RoomSyncSocket(createServer(), {
      ...deps,
      // An unmount marks the room before it unsubscribes, so a queued cursor can still arrive.
      getMountedRoom: () => undefined,
      crdt: {
        handleServerMessage: async (message) => {
          seen.push(message.type);
        },
        handleRoomSnapshot: () => undefined,
        onConnected: () => undefined,
        onDisconnected: () => undefined,
        registerKnownEpoch: () => undefined,
        isSessionOpen: () => true
      } as CrdtWsBridge
    });

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_1" }) });
    await flushAsyncWork();
    sockets[0]?.emit("message", {
      data: JSON.stringify({
        type: "remote_presence",
        roomId: "room_1",
        relativePath: "Board.md",
        epoch: 0,
        state: { clientId: 1, user: { userId: "usr_a", displayName: "A" }, cursor: null }
      })
    });
    await flushAsyncWork();

    expect(seen).toEqual([]);
    socket.disconnect();
  });

  it("notifies the bridge on socket loss so presence stops advertising", async () => {
    const sockets = stubControllableWebSockets();
    vi.spyOn(window, "setTimeout").mockImplementation((() => 1) as unknown as typeof window.setTimeout);
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    let disconnects = 0;
    const deps = createDeps();
    const socket = new RoomSyncSocket(createServer(), {
      ...deps,
      crdt: {
        handleServerMessage: async () => undefined,
        handleRoomSnapshot: () => undefined,
        onConnected: () => undefined,
        // The single client-side socket-loss hook; CrdtSessionManager fans it out to every session's
        // presence so nothing is announced into a dead socket.
        onDisconnected: () => {
          disconnects += 1;
        },
        registerKnownEpoch: () => undefined,
        isSessionOpen: () => true
      } as CrdtWsBridge
    });

    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "hello_ok", requestId: "hello_1" }) });
    await flushAsyncWork();
    sockets[0]?.emit("close", { code: 1006 });
    await flushAsyncWork();

    expect(disconnects).toBeGreaterThanOrEqual(1);
    socket.disconnect();
  });
});


describe("portable snapshot safety", () => {
  it("passes durable quarantine spellings into a fresh bridge and pauses until the survivor pull completes", async () => {
    const vault = new FakeVaultAdapter();
    vault.files.set("Room/Note.md", "unique local");
    const api = new FakeApi();
    let finishPull!: (value: Awaited<ReturnType<FakeApi["readFile"]>>) => void;
    vi.spyOn(api, "readFile").mockImplementation(() => new Promise((resolve) => { finishPull = resolve; }));
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", pathCollisionKeys: ["note.md"], files: {
      "Note.md": { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: true }
    } };
    const bridge = new FakeCrdtBridge(false);
    const snapshot = vi.spyOn(bridge, "handleRoomSnapshot");
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), crdt: bridge, getMountedRoom: () => room,
      getApi: () => api as unknown as RelayApiClient, syncEngine: new VaultSyncEngine(vault, api) });
    const recovering = (socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot", roomId: "r", files: [{ relativePath: "note.md", version: 6, sha256: "server-6", deleted: false, crdtEpoch: 0 }]
    }));
    await vi.waitFor(() => expect(api.readFile).toHaveBeenCalled());
    expect(snapshot).toHaveBeenCalledWith("r", expect.any(Array), expect.arrayContaining(["note.md", "Note.md"]), undefined);
    expect(isMountedPathBlocked(room, "NOTE.MD")).toBe(true);
    finishPull({ relativePath: "note.md", version: 6, sha256: "server-6", content: "survivor" });
    await recovering;
    expect(isMountedPathBlocked(room, "NOTE.MD")).toBe(false);
    expect(vault.files.get("Room/Note.md")).toBe("survivor");
  });

  it("keeps recovery durable after a failed survivor pull and retries preservation before the next pull", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const vault = new FakeVaultAdapter();
    vault.files.set("Room/Note.md", "unique local");
    const api = new FakeApi();
    vi.spyOn(api, "readFile").mockRejectedValueOnce(new Error("pull failed"));
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", pathCollisionKeys: ["note.md"], files: {
      "Note.md": { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: true }
    } };
    const engine = new VaultSyncEngine(vault, api);
    const preserve = vi.spyOn(engine, "preserveRecoveredLocalFile");
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), getMountedRoom: () => room,
      getApi: () => api as unknown as RelayApiClient, syncEngine: engine });
    const handle = (socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage.bind(socket);
    const snapshot = JSON.stringify({ type: "room_snapshot", roomId: "r", files: [{ relativePath: "note.md", version: 6, sha256: "server-6", deleted: false }] });
    await handle(snapshot);
    expect(isMountedPathBlocked(room, "NOTE.MD")).toBe(true);
    const restored = JSON.parse(JSON.stringify(room)) as MountedRoomState;
    expect(isMountedPathBlocked(restored, "note.md")).toBe(true);
    await handle(snapshot);
    expect(preserve).toHaveBeenCalledTimes(2);
    expect(isMountedPathBlocked(room, "NOTE.MD")).toBe(false);
    errorLog.mockRestore();
  });

  it("retains quarantined tracking and skips reads and fanout for every alias", async () => {
    const vault = new FakeVaultAdapter();
    vault.files.set("Room/Note.md", "keep local");
    const api = new FakeApi();
    const readFile = vi.spyOn(api, "readFile");
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: {
      "Note.md": { serverVersion: 1, serverSha256: "old", localSha256: "old", dirty: true }
    } };
    const before = JSON.stringify(room.files);
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), getMountedRoom: () => room,
      getApi: () => api as unknown as RelayApiClient, syncEngine: new VaultSyncEngine(vault, api) });
    const handle = (socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage.bind(socket);
    await handle(JSON.stringify({ type: "room_snapshot", roomId: "r", files: [
      { relativePath: "NOTE.md", version: 3, sha256: "one", deleted: false, pathCollision: true },
      { relativePath: "note.md", version: 4, sha256: "two", deleted: false, pathCollision: true }
    ] }));
    await handle(JSON.stringify({ type: "remote_file_delete", roomId: "r", relativePath: "NOTE.md", version: 9,
      deletedBy: { displayName: "peer" } }));
    expect(readFile).not.toHaveBeenCalled();
    expect(room.pathCollisionKeys).toEqual(["note.md"]);
    expect(JSON.stringify(room.files)).toBe(before);
    expect(vault.files.get("Room/Note.md")).toBe("keep local");
  });
});


describe("portable live and tombstone aliases", () => {
  it("does not apply an aliased tombstone over a live snapshot entry", async () => {
    const vault = new FakeVaultAdapter();
    vault.files.set("Room/note.md", "live");
    const api = new FakeApi();
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", files: {
      "note.md": { serverVersion: 5, serverSha256: "live", localSha256: "live", dirty: false }
    } };
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), getMountedRoom: () => room,
      getApi: () => api as unknown as RelayApiClient, syncEngine: new VaultSyncEngine(vault, api) });
    await (socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot", roomId: "r", files: [
        { relativePath: "Note.md", version: 5, sha256: null, deleted: true },
        { relativePath: "note.md", version: 5, sha256: "live", deleted: false }
      ]
    }));
    expect(vault.files.get("Room/note.md")).toBe("live");
    expect(room.files["note.md"]?.serverSha256).toBe("live");
  });
});


describe("snapshot refresh", () => {
  it("requests a fresh snapshot for a room already subscribed", async () => {
    const sockets = stubControllableWebSockets();
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    const socket = new RoomSyncSocket(createServer(), createDeps());
    socket.subscribe("r");
    socket.connect();
    await flushAsyncWork();
    sockets[0]?.emit("open");
    sockets[0]?.emit("message", { data: JSON.stringify({ type: "hello_ok" }) });
    await flushAsyncWork();
    socket.refreshRoom("r");
    expect(sockets[0]?.sent.map((raw) => JSON.parse(raw)).filter((message) => message.type === "subscribe_room")).toHaveLength(2);
    socket.disconnect();
  });
});

describe("authoritative recovery of absent paths", () => {
  it("preserves local data and clears abandoned intent keys absent from the snapshot", async () => {
    const vault = new FakeVaultAdapter();
    vault.files.set("Room/offline.md", "abandoned local edit");
    const room: MountedRoomState = { roomId: "r", mountPath: "Room", pathRecoveryKeys: ["offline.md"], pathCollisionPaths: ["offline.md"], files: {} };
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), getMountedRoom: () => room,
      getApi: () => new FakeApi() as unknown as RelayApiClient, syncEngine: new VaultSyncEngine(vault, new FakeApi()) });
    await (socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage(JSON.stringify({ type: "room_snapshot", roomId: "r", files: [] }));
    expect([...vault.files.values()]).toContain("abandoned local edit");
    expect(vault.files.has("Room/offline.md")).toBe(false);
    expect(isMountedPathBlocked(room, "offline.md")).toBe(false);
  });
});

describe("RoomSyncSocket raw binary negotiation", () => {
  function stubOpenableSocket(): { sent: string[]; fire: (type: string) => void } {
    const sent: string[] = [];
    const listeners = new Map<string, () => void>();
    const WebSocketSpy = vi.fn(function (this: Record<string, unknown>) {
      this.readyState = 1;
      this.addEventListener = (type: string, listener: () => void) => listeners.set(type, listener);
      this.close = vi.fn();
      this.send = (data: string) => sent.push(data);
    });
    (WebSocketSpy as unknown as { OPEN: number }).OPEN = 1;
    vi.stubGlobal("WebSocket", WebSocketSpy);
    vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);
    return { sent, fire: (type) => listeners.get(type)?.() };
  }

  it("advertises raw binary sync and its payload limit in hello", async () => {
    const { sent, fire } = stubOpenableSocket();
    const socket = new RoomSyncSocket(createServer(), createDeps());
    socket.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fire("open");
    const hello = JSON.parse(sent[0]!) as { capabilities: Record<string, unknown>; rawBinaryMaxPayloadBytes?: number };
    expect(hello.capabilities.rawBinarySyncV1).toBe(true);
    expect(hello.rawBinaryMaxPayloadBytes).toBe(RAW_WS_MAX_PAYLOAD_BYTES);
    socket.disconnect();
  });

  it("records the hello_ok flag under the generation of the socket it opened", async () => {
    const { fire } = stubOpenableSocket();
    const capability = new RawBinaryCapability("server_1");
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), rawBinaryCapability: capability });
    socket.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fire("open");
    const generation = capability.generation();
    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(
      JSON.stringify({ type: "hello_ok", requestId: "h", userId: "u", deviceId: "d", capabilities: { rawBinarySyncV1: true, maxFileBytes: 5_242_880 } })
    );
    expect(capability.wsEnabled(generation)).toBe(true);
    expect(capability.httpEnabled(generation)).toBe(true);
    expect(capability.relayMaxFileBytes()).toBe(5_242_880);
    socket.disconnect();
  });

  it("leaves both flags off for a hello_ok without the flag", async () => {
    const { fire } = stubOpenableSocket();
    const capability = new RawBinaryCapability("server_1");
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), rawBinaryCapability: capability });
    socket.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fire("open");
    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(
      JSON.stringify({ type: "hello_ok", requestId: "h", userId: "u", deviceId: "d" })
    );
    expect(capability.wsEnabled(capability.generation())).toBe(false);
    expect(capability.httpEnabled(capability.generation())).toBe(false);
    socket.disconnect();
  });

  it("disables both flags as soon as an established socket closes, before any reconnect", async () => {
    const { fire } = stubOpenableSocket();
    const capability = new RawBinaryCapability("server_1");
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), rawBinaryCapability: capability });
    socket.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fire("open");
    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(
      JSON.stringify({ type: "hello_ok", requestId: "h", userId: "u", deviceId: "d", capabilities: { rawBinarySyncV1: true } })
    );
    expect(capability.wsEnabled(capability.generation())).toBe(true);
    expect(capability.httpEnabled(capability.generation())).toBe(true);
    fire("close");
    expect(capability.wsEnabled(capability.generation())).toBe(false);
    expect(capability.httpEnabled(capability.generation())).toBe(false);
    socket.disconnect();
  });

  it("a socket for another server starts with its own disabled capability (server switch)", async () => {
    const { fire } = stubOpenableSocket();
    const first = new RawBinaryCapability("server_1");
    const second = new RawBinaryCapability("server_2");
    const socketA = new RoomSyncSocket(createServer(), { ...createDeps(), rawBinaryCapability: first });
    socketA.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fire("open");
    await (socketA as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(
      JSON.stringify({ type: "hello_ok", requestId: "h", userId: "u", deviceId: "d", capabilities: { rawBinarySyncV1: true } })
    );
    socketA.disconnect();
    const socketB = new RoomSyncSocket({ ...createServer(), id: "server_2" }, { ...createDeps(), rawBinaryCapability: second });
    expect(second.wsEnabled(second.generation())).toBe(false);
    expect(second.httpEnabled(second.generation())).toBe(false);
    expect(first.wsEnabled(first.generation())).toBe(false);
    expect(first.httpEnabled(first.generation())).toBe(false);
    socketB.disconnect();
  });

  it("resets the capability on reconnect and on disconnect", async () => {
    const { fire } = stubOpenableSocket();
    const capability = new RawBinaryCapability("server_1");
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), rawBinaryCapability: capability });
    socket.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fire("open");
    const first = capability.generation();
    await (socket as unknown as { handleMessage: (raw: string) => Promise<void> }).handleMessage(
      JSON.stringify({ type: "hello_ok", requestId: "h", userId: "u", deviceId: "d", capabilities: { rawBinarySyncV1: true } })
    );
    expect(capability.wsEnabled(first)).toBe(true);
    expect(capability.httpEnabled(first)).toBe(true);
    socket.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(capability.generation()).toBeGreaterThan(first);
    expect(capability.wsEnabled(capability.generation())).toBe(false);
    expect(capability.httpEnabled(capability.generation())).toBe(false);
    const second = capability.generation();
    socket.disconnect();
    expect(capability.generation()).toBeGreaterThan(second);
    expect(capability.httpEnabled(capability.generation())).toBe(false);
    expect(capability.wsEnabled(capability.generation())).toBe(false);
  });
});

describe("snapshot pulls of binary files", () => {
  const A = Uint8Array.from([0xff, 0x00, 0x80, 0x7f]);
  const B = Uint8Array.from([1, 2, 3]);
  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

  function setup(room: MountedRoomState = { roomId: "r", mountPath: "Room", files: {} }, overrides: Partial<RoomSyncSocketDeps> = {}) {
    const relay = new FakeBinaryRelay();
    const vault = new FakeVaultAdapter();
    const onRoomSnapshotApplied = vi.fn();
    const socket = new RoomSyncSocket(createServer(), { ...createDeps(), getMountedRoom: () => room.unmounted ? undefined : room, onRoomSnapshotApplied,
      rawBinaryCapability: relay.capability, getApi: () => relay as unknown as RelayApiClient, syncEngine: new VaultSyncEngine(vault, relay), ...overrides });
    const snapshot = () => (socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot", roomId: "r", files: [...relay.files.keys()].map((path) => ({ ...relay.entry(path), deleted: false }))
    }));
    return { relay, vault, room, socket, snapshot, onRoomSnapshotApplied };
  }

  /** `a.png` is synced at version 1 and `b.png` unknown; the relay has a newer `a.png`. */
  function setupOutdated(encoding: string, overrides?: Partial<RoomSyncSocketDeps>) {
    const world = setup({ roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {} }, overrides);
    world.relay.put("a.png", 1, A);
    const { sha256 } = world.relay.entry("a.png");
    world.room.files["a.png"] = { serverVersion: 1, serverSha256: sha256, localSha256: sha256, dirty: false };
    world.vault.files.set("Room/a.png", base64(A));
    world.relay.put("a.png", 2, B);
    world.relay.put("b.png", 1, B);
    if (encoding === "raw") world.relay.enableRaw();
    return world;
  }

  it.each(["raw", "base64"])("applies the same file and tracking over %s", async (encoding) => {
    const { relay, vault, room, snapshot } = setup();
    relay.put("a.png", 3, A);
    if (encoding === "raw") relay.enableRaw();
    await snapshot();
    expect(relay.calls).toEqual([encoding === "raw" ? "GET raw a.png@3" : "GET base64 a.png"]);
    expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(A) });
    const { sha256 } = relay.entry("a.png");
    expect(room.files).toEqual({ "a.png": { serverVersion: 3, serverSha256: sha256, localSha256: sha256, dirty: false } });
    await snapshot();
    expect(relay.calls).toHaveLength(1);
  });

  it("leaves a file that changed during its pull to the next snapshot", async () => {
    const { relay, vault, room, snapshot } = setup();
    relay.put("a.png", 3, A);
    relay.enableRaw();
    relay.onRequest = (call) => {
      if (call === "GET raw a.png@3") relay.put("a.png", 4, B);
    };
    await snapshot();
    expect(vault.files.size).toBe(0);
    expect(room.files).toEqual({});
    await snapshot();
    expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(B) });
  });

  it("keeps a paused name paused, with a reason, when its survivor changed during the pull", async () => {
    const { relay, room, snapshot } = setup({ roomId: "r", mountPath: "Room", files: {}, pathCollisionKeys: ["a.png"] });
    relay.put("a.png", 3, A);
    relay.enableRaw();
    relay.onRequest = (call) => {
      if (call === "GET raw a.png@3") relay.put("a.png", 4, B);
    };
    await snapshot();
    expect(isMountedPathBlocked(room, "a.png")).toBe(true);
    expect(room.pathRecoveryErrors?.["a.png"]).toBe("The shared file changed while it was downloading. It will be tried again.");
    await snapshot();
    expect(isMountedPathBlocked(room, "a.png")).toBe(false);
    expect(room.files["a.png"]).toMatchObject({ serverVersion: 4 });
    expect(room.pathRecoveryErrors).toEqual({});
  });

  it("says that a paused name's download failed its check, rather than that the file changed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { relay, room, snapshot } = setup({ roomId: "r", mountPath: "Room", files: {}, pathCollisionKeys: ["a.png"] });
    relay.put("a.png", 3, A);
    relay.enableRaw();
    relay.rawBinary.readFileRawRevision = async () => ({ kind: "invalid" });
    await snapshot();
    expect(isMountedPathBlocked(room, "a.png")).toBe(true);
    expect(room.pathRecoveryErrors?.["a.png"]).toBe("The download did not match the server's file. It will be tried again.");
    warn.mockRestore();
  });

  describe.each(["raw", "base64"])("when something changes while a file downloads (%s)", (encoding) => {
    const LOCAL = Uint8Array.from([9, 9]);

    it.each(["the room is unmounted", "the active server changes", "the socket drops"])("stops writing when %s, keeping an edit made meanwhile", async (change) => {
      const { relay, vault, room, socket, snapshot, onRoomSnapshotApplied } = setupOutdated(encoding);
      relay.onRequest = (call) => {
        if (!call.startsWith("GET")) return;
        if (change === "the room is unmounted") room.unmounted = true;
        // Switching servers disconnects this socket; the room itself stays mounted.
        else if (change === "the active server changes") socket.disconnect();
        else (socket as unknown as { socket: unknown }).socket = {};
        vault.files.set("Room/a.png", base64(LOCAL));
      };
      const tracking = structuredClone(room.files);
      await snapshot();
      expect(relay.calls).toHaveLength(1);
      expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(LOCAL) });
      expect(room.files).toEqual(tracking);
      expect(onRoomSnapshotApplied).not.toHaveBeenCalled();
    });

    it("stops writing when the room was dropped and tracked anew", async () => {
      let current: MountedRoomState | undefined;
      const { relay, vault, room, snapshot } = setupOutdated(encoding, { getMountedRoom: () => current });
      current = room;
      relay.onRequest = (call) => {
        if (call.startsWith("GET")) current = { roomId: "r", mountPath: "Room", files: {} };
      };
      await snapshot();
      expect(relay.calls).toHaveLength(1);
      expect(Object.fromEntries(vault.files)).toEqual({ "Room/a.png": base64(A) });
    });

    it("stops before a queued snapshot of a closed connection touches the room", async () => {
      const handleRoomSnapshot = vi.fn();
      const { relay, room, socket, snapshot } = setupOutdated(encoding, { crdt: { handleRoomSnapshot, isSessionOpen: () => false, onDisconnected: () => undefined } as unknown as CrdtWsBridge });
      relay.onRequest = (call) => {
        if (call.startsWith("GET")) socket.disconnect();
      };
      const first = snapshot();
      const second = snapshot();
      await Promise.all([first, second]);
      expect(handleRoomSnapshot).toHaveBeenCalledOnce();
      expect(relay.calls).toHaveLength(1);
      expect(room.files["a.png"]).toMatchObject({ serverVersion: 1 });
    });

    it("does not finish recovering paused names once the room is gone", async () => {
      const { relay, vault, room, snapshot } = setupOutdated(encoding);
      vault.files.set("Room/absent.png", base64(LOCAL));
      room.pathRecoveryKeys = ["absent.png"];
      relay.onRequest = (call) => {
        if (call.startsWith("GET")) room.unmounted = true;
      };
      await snapshot();
      expect(vault.files.get("Room/absent.png")).toBe(base64(LOCAL));
      expect(room.pathRecoveryKeys).toEqual(["absent.png"]);
    });

    it("downloads nothing when the room is unmounted while a paused name's local file is kept", async () => {
      const { relay, vault, room, snapshot } = setupOutdated(encoding);
      room.pathCollisionKeys = ["a.png"];
      const writeBinary = vault.writeBinary.bind(vault);
      vault.writeBinary = async (path, data) => {
        await writeBinary(path, data);
        room.unmounted = true;
      };
      await snapshot();
      expect(relay.calls).toEqual([]);
      expect(vault.files.get("Room/a.png")).toBe(base64(A));
    });

    it("does nothing more after the room is gone, even when the download failed", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { relay, room, snapshot } = setupOutdated(encoding);
      relay.onRequest = (call) => {
        if (!call.startsWith("GET")) return;
        room.unmounted = true;
        throw new Error("aborted");
      };
      await snapshot();
      expect(relay.calls).toHaveLength(1);
      expect(error).not.toHaveBeenCalled();
      error.mockRestore();
    });

    it.each(["edited", "deleted", "paused"])("leaves a file that was %s meanwhile alone, and goes on with the rest", async (change) => {
      const { relay, vault, room, snapshot, onRoomSnapshotApplied } = setupOutdated(encoding);
      relay.onRequest = (call) => {
        if (!call.includes("a.png")) return;
        // What the push coordinator and the collision scan record synchronously.
        if (change === "edited") {
          vault.files.set("Room/a.png", base64(LOCAL));
          room.files["a.png"]!.dirty = true;
        } else if (change === "deleted") {
          vault.files.delete("Room/a.png");
          room.files["a.png"]!.localDeleted = true;
        } else {
          room.pathLocalCollisionKeys = ["a.png"];
        }
      };
      await snapshot();
      expect(vault.files.get("Room/a.png")).toBe({ edited: base64(LOCAL), deleted: undefined, paused: base64(A) }[change]);
      expect(room.files["a.png"]).toMatchObject({ serverVersion: 1 });
      expect(vault.files.get("Room/b.png")).toBe(base64(B));
      expect([...vault.files.keys()].filter((path) => path.includes("conflict"))).toEqual([]);
      expect(onRoomSnapshotApplied).toHaveBeenCalledOnce();
    });
  });

  it.each(["a pending operation claims it", "its live session opens"])("leaves a note alone when %s during the download", async (change) => {
    let claimed = false;
    const { relay, vault, room, socket } = setup(undefined, {
      isCrdtPathProtected: () => claimed && change === "a pending operation claims it",
      crdt: { handleRoomSnapshot: () => undefined, isSessionOpen: () => claimed && change === "its live session opens" } as unknown as CrdtWsBridge
    });
    relay.put("Board.md", 2, B);
    relay.onRequest = () => {
      claimed = true;
    };
    await (socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage(JSON.stringify({
      type: "room_snapshot", roomId: "r", files: [{ ...relay.entry("Board.md"), deleted: false, crdtEpoch: 1 }]
    }));
    expect(relay.calls).toEqual(["GET base64 Board.md"]);
    expect(vault.files.size).toBe(0);
    expect(room.files).toEqual({});
  });

  it("leaves the same copies of a paused name over raw and base64, however often its survivor changes", async () => {
    const LOCAL = Uint8Array.from([9, 9]);
    const outcomes: string[][] = [];
    for (const encoding of ["raw", "base64"]) {
      const { relay, vault, room, snapshot } = setup({ roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {}, pathCollisionKeys: ["a.png"] });
      vault.files.set("Room/a.png", base64(LOCAL));
      relay.put("a.png", 2, B);
      if (encoding === "raw") relay.enableRaw();
      let moves = 2;
      relay.onRequest = (call) => {
        if (call.startsWith("GET") && moves-- > 0) relay.put("a.png", relay.entry("a.png").version + 1, B);
      };
      for (let round = 0; round < 3; round += 1) await snapshot();
      expect(isMountedPathBlocked(room, "a.png")).toBe(false);
      expect(vault.files.get("Room/a.png")).toBe(base64(B));
      outcomes.push([...vault.files.values()].sort());
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
    expect(outcomes[0]).toContain(base64(LOCAL));
  });
});

describe("a paused name whose file changes while a snapshot downloads it", () => {
  const LOCAL = Uint8Array.from([9, 9]);
  const revision = (version: number) => Uint8Array.from([version, 0xff]);

  /** `names` are paused, with a local file each, and shared at version 1. */
  async function pausedWorld(names: string[]) {
    const world = await openSyncWorld({ room: { pathCollisionKeys: names } });
    const vault: VaultAdapter = world.vault;
    vault.recoverFile = async (path, copyPath, replacement) => {
      if (world.vault.files.has(path)) await vault.rename(path, copyPath);
      if (replacement && "bytes" in replacement) world.vault.files.set(path, replacement.bytes);
    };
    for (const name of names) {
      world.vault.files.set(`Room/${name}`, LOCAL);
      world.relay.put(name, 1, revision(1));
    }
    const ws = await world.connect();
    await world.hello(ws);
    /** Another device saves `name`: the relay sends the revision to this device as well. */
    const save = (name: string) => {
      const version = world.relay.entry(name).version + 1;
      world.relay.put(name, version, revision(version));
      ws.receive(world.frame(name));
    };
    /** Sends a snapshot, then answers every request for another one as the relay does. Gives up after 10. */
    const snapshots = async (): Promise<number> => {
      const before = ws.subscriptions().length;
      let sent = 0;
      do {
        ws.receive(world.snapshot());
        sent += 1;
        await settle();
      } while (ws.subscriptions().length - before === sent && sent < 10);
      return sent;
    };
    return { ...world, ws, save, snapshots };
  }

  it("asks for one more snapshot, which brings the newer revision", async () => {
    const { relay, room, vault, ws, save, snapshot } = await pausedWorld(["a.png"]);
    relay.onRequest = (call) => {
      if (call === "GET raw a.png@1") save("a.png");
    };
    ws.receive(snapshot());
    await settle();
    // The live change was ignored, because the name is still paused.
    expect(isMountedPathBlocked(room, "a.png")).toBe(true);
    expect(relay.calls).toEqual(["GET raw a.png@1"]);
    expect(ws.subscriptions()).toEqual(["r"]);

    ws.receive(snapshot());
    await settle();
    expect(isMountedPathBlocked(room, "a.png")).toBe(false);
    expect(room.files["a.png"]).toMatchObject({ serverVersion: 2, dirty: false });
    expect([...vault.files.get("Room/a.png")!]).toEqual([...revision(2)]);
    expect(room.pathRecoveryErrors).toEqual({});
    expect(ws.subscriptions()).toEqual(["r"]);
  });

  it("does not keep asking for a file that changes on every attempt", async () => {
    const { relay, room, save, snapshots } = await pausedWorld(["a.png"]);
    relay.onRequest = (call) => {
      if (call.startsWith("GET raw a.png")) save("a.png");
    };
    expect(await snapshots()).toBe(2);
    expect(isMountedPathBlocked(room, "a.png")).toBe(true);
    // A later snapshot that something else asked for starts over, with one more attempt.
    expect(await snapshots()).toBe(2);
    expect(relay.calls).toHaveLength(4);
  });

  it("gives each paused name its own second attempt, and no more than that", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { relay, room, save, snapshots } = await pausedWorld(["a.png", "b.png"]);
    let pullsOfB = 0;
    relay.onRequest = (call) => {
      if (call.startsWith("GET raw a.png")) save("a.png");
      if (!call.startsWith("GET raw b.png")) return;
      pullsOfB += 1;
      if (pullsOfB === 1) throw new Error("failed");
      // The attempt that a.png asked for is not b.png's second one.
      if (pullsOfB === 2) save("b.png");
    };
    expect(await snapshots()).toBe(3);
    expect(isMountedPathBlocked(room, "a.png")).toBe(true);
    expect(isMountedPathBlocked(room, "b.png")).toBe(false);
    expect(room.files["b.png"]).toMatchObject({ serverVersion: 2 });
    error.mockRestore();
  });
});

describe("raw binary frames", () => {
  const V1 = Uint8Array.from([1]);
  const V2 = Uint8Array.from([0xff, 0x00, 0x80, 0x7f]);

  /** `a.png` is synced at version 1 and the relay holds version 2. */
  async function outdatedWorld(options?: Parameters<typeof openSyncWorld>[0]) {
    const world = await openSyncWorld(options);
    world.relay.put("a.png", 1, V1);
    world.track("a.png");
    world.relay.put("a.png", 2, V2);
    return world;
  }

  async function connectedWorld(options?: Parameters<typeof openSyncWorld>[0]) {
    const world = await outdatedWorld(options);
    const ws = await world.connect();
    await world.hello(ws);
    return { ...world, ws };
  }

  /** Holds the remote apply chain with a slow write of another file, so what arrives next waits in the queue. */
  async function holdQueue(world: SyncWorld, ws: ControlledSocket): Promise<() => void> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    world.vault.beforeWrite = async (path) => {
      if (path !== "Room/slow.png") return;
      started = true;
      await gate;
    };
    world.relay.put("slow.png", 1, V1);
    ws.receive(world.json("slow.png"));
    await vi.waitFor(() => expect(started).toBe(true));
    return release;
  }

  it("asks a browser socket for ArrayBuffers", async () => {
    const world = await openSyncWorld();
    expect((await world.connect() as unknown as { binaryType?: string }).binaryType).toBe("arraybuffer");
  });

  it.each([
    ["ArrayBuffer", (frame: Uint8Array) => Uint8Array.from(frame).buffer],
    // Node hands out views into a larger buffer.
    ["Node Buffer", (frame: Uint8Array) => Buffer.concat([Buffer.from([9, 9, 9]), frame, Buffer.from([9])]).subarray(3, 3 + frame.byteLength)]
  ])("applies the bytes of a %s with the tracking of a JSON change", async (_name, wrap) => {
    const raw = await connectedWorld();
    raw.ws.receive(wrap(raw.frame("a.png")));
    await vi.waitFor(() => expect(raw.room.files["a.png"]?.serverVersion).toBe(2));
    const legacy = await connectedWorld();
    legacy.ws.receive(legacy.json("a.png"));
    await vi.waitFor(() => expect(legacy.room.files["a.png"]?.serverVersion).toBe(2));
    expect(raw.disk()).toEqual({ "Room/a.png": [...V2] });
    expect(legacy.disk()).toEqual(raw.disk());
    expect(raw.room.files).toEqual(legacy.room.files);
    expect(raw.onApplied).toHaveBeenCalledOnce();
    expect(raw.relay.calls).toEqual([]);
    expect(raw.ws.sent).toEqual([]);
  });

  it("keeps the same copies of an edited file as a JSON change", async () => {
    const outcomes = [];
    for (const encoding of ["frame", "json"] as const) {
      const world = await connectedWorld();
      world.vault.files.set("Room/a.png", Uint8Array.from([5]));
      world.room.files["a.png"]!.dirty = true;
      world.ws.receive(world[encoding]("a.png"));
      await vi.waitFor(() => expect(world.room.files["a.png"]).toMatchObject({ serverVersion: 2, dirty: false }));
      outcomes.push(Object.values(world.disk()).sort());
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
    expect(outcomes[0]).toHaveLength(2);
  });

  /** Exactly the default per-file limit, which is also what the relay announces as `maxFileBytes`. */
  const AT_LIMIT = new Uint8Array(5_242_880).fill(7);

  it("applies a frame whose body is exactly the relay's file limit", async () => {
    const { ws, relay, room, vault, frame } = await connectedWorld();
    relay.put("a.png", 3, AT_LIMIT);
    ws.receive(Uint8Array.from(frame("a.png")).buffer);
    await vi.waitFor(() => expect(room.files["a.png"]?.serverVersion).toBe(3));
    expect(Buffer.compare(vault.files.get("Room/a.png")!, AT_LIMIT)).toBe(0);
    expect(relay.calls).toEqual([]);
    expect(ws.sent).toEqual([]);
  });

  it("receives a frame at the relay's file limit through the pinned Node socket", async () => {
    const identity = await generateServerIdentity("srv_raw_frames");
    const world = await outdatedWorld();
    world.relay.put("a.png", 3, AT_LIMIT);
    const https = createHttpsServer({ key: identity.leafKeyPem, cert: tlsCertificateChainPem(identity) }, (_request, response) => response.end("{}"));
    const wss = new WebSocketServer({ server: https });
    wss.on("connection", (client) => client.on("message", (data) => {
      if ((JSON.parse(data.toString()) as { type: string }).type !== "hello") return;
      client.send(JSON.stringify({ type: "hello_ok", requestId: "h", userId: "u", deviceId: "d", capabilities: { rawBinarySyncV1: true, maxFileBytes: 5_242_880 } }));
      client.send(world.frame("a.png"));
    }));
    await new Promise<void>((resolve) => https.listen(0, "127.0.0.1", resolve));
    const socket = new RoomSyncSocket({
      ...createServer(), baseUrl: `https://127.0.0.1:${(https.address() as AddressInfo).port}`, securityMode: "pinned-tls", tlsName: identity.tlsName,
      identityCertificateDer: certPemToDerBase64Url(identity.identityCertPem), pinnedIdentitySpkiSha256: identity.identitySpkiSha256
    }, { ...createDeps(), getMountedRoom: () => world.room, syncEngine: new VaultSyncEngine(world.vault, world.relay), rawBinaryCapability: world.relay.capability });
    try {
      socket.connect();
      await vi.waitFor(() => expect(world.room.files["a.png"]?.serverVersion).toBe(3), { timeout: 4000 });
      expect(Buffer.compare(world.vault.files.get("Room/a.png")!, AT_LIMIT)).toBe(0);
      expect(world.relay.calls).toEqual([]);
    } finally {
      socket.disconnect();
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => https.close(resolve));
    }
  });

  describe("dropped frames", () => {
    it.each([
      ["valid", "before hello_ok"], ["malformed", "before hello_ok"],
      ["valid", "on a connection without raw binary"], ["malformed", "on a connection without raw binary"]
    ])("drops a %s frame %s", async (kind, when) => {
      const world = await outdatedWorld();
      const ws = await world.connect();
      if (when === "on a connection without raw binary") await world.hello(ws, {});
      ws.sent.length = 0;
      ws.receive(kind === "valid" ? world.frame("a.png") : Uint8Array.from([1, 2]));
      await settle();
      expect(ws.sent).toEqual([]);
      expect(world.disk()).toEqual({ "Room/a.png": [...V1] });
      expect(world.room.files["a.png"]?.serverVersion).toBe(1);
    });

    it("drops frames of a replaced socket, also after its capability was invalidated", async () => {
      const world = await connectedWorld();
      const next = await world.connect();
      await world.hello(next);
      world.ws.receive(world.frame("a.png"));
      world.ws.receive(Uint8Array.from([1, 2]));
      world.relay.capability.invalidate();
      world.ws.receive(world.frame("a.png"));
      await settle();
      expect(world.ws.sent).toEqual([]);
      expect(next.sent).toEqual([]);
      expect(world.room.files["a.png"]?.serverVersion).toBe(1);
    });

    it("drops a frame that carries the generation of an earlier socket", async () => {
      const world = await connectedWorld();
      const old = world.relay.capability.generation();
      const next = await world.connect();
      await world.hello(next);
      const { sync, frame } = world;
      await (sync as unknown as { handleBinaryMessage(bytes: Uint8Array, generation: number): Promise<void> }).handleBinaryMessage(frame("a.png"), old);
      expect(next.sent).toEqual([]);
      expect(world.room.files["a.png"]?.serverVersion).toBe(1);
    });

    it("drops a frame that was still queued when its connection closed", async () => {
      const world = await connectedWorld();
      // The slow write belongs to the previous connection, so it holds the apply chain but not this socket's messages.
      const release = await holdQueue(world, world.ws);
      const next = await world.connect();
      await world.hello(next);
      next.receive(world.frame("a.png"));
      await settle();
      world.sync.disconnect();
      release();
      await settle();
      expect(world.room.files["a.png"]?.serverVersion).toBe(1);
      expect(world.disk()["Room/a.png"]).toEqual([...V1]);
    });

    it.each([
      ["paused", (world: SyncWorld) => { world.room.pathCollisionKeys = ["a.png"]; }],
      ["in an unmounted room", (world: SyncWorld) => { world.room.unmounted = true; }],
      ["claimed by a pending operation", () => undefined],
      ["deleted later", (world: SyncWorld) => { world.vault.files.delete("Room/a.png"); world.room.files["a.png"] = { serverVersion: 3, serverSha256: null, localSha256: null, dirty: false }; }]
    ])("writes nothing for a queued frame whose file is now %s", async (name, overtake) => {
      let claimed = false;
      const world = await connectedWorld({ deps: { isCrdtPathProtected: () => claimed } });
      const release = await holdQueue(world, world.ws);
      world.ws.receive(world.frame("a.png"));
      await settle();
      overtake(world);
      claimed = name === "claimed by a pending operation";
      const tracking = structuredClone(world.room.files["a.png"]);
      const before = world.disk()["Room/a.png"];
      release();
      await settle();
      expect(world.room.files["a.png"]).toEqual(tracking);
      expect(world.disk()["Room/a.png"]).toEqual(before);
    });

    it("ignores an older or repeated revision", async () => {
      const world = await connectedWorld();
      const old = world.frame("a.png");
      world.relay.put("a.png", 3, V1);
      world.ws.receive(world.frame("a.png"));
      await vi.waitFor(() => expect(world.room.files["a.png"]?.serverVersion).toBe(3));
      world.ws.receive(old);
      await settle();
      expect(world.room.files["a.png"]?.serverVersion).toBe(3);
      expect(world.disk()).toEqual({ "Room/a.png": [...V1] });
    });
  });

  it("asks for a snapshot, which pulls over base64, when raw support was withdrawn on an open socket", async () => {
    const world = await connectedWorld();
    const { ws, relay, room, frame, snapshot, disk } = world;
    // A pull met a relay that ignores `ifVersion`: the capability is gone while this socket stays open.
    relay.phaseC = false;
    relay.capability.invalidate();
    ws.receive(frame("a.png"));
    ws.receive(frame("a.png"));
    await settle();
    expect(ws.subscriptions()).toEqual(["r"]);
    expect(room.files["a.png"]?.serverVersion).toBe(1);
    ws.receive(snapshot());
    await vi.waitFor(() => expect(room.files["a.png"]?.serverVersion).toBe(2));
    expect(relay.calls).toEqual(["GET base64 a.png"]);
    expect(disk()).toEqual({ "Room/a.png": [...V2] });
    // Every later frame is recovered as well.
    relay.put("a.png", 3, V1);
    ws.receive(frame("a.png"));
    await settle();
    expect(ws.subscriptions()).toEqual(["r", "r"]);
  });

  describe("malformed frames", () => {
    const flipLast = (frame: Uint8Array) => { frame[frame.length - 1]! ^= 1; return frame; };

    it.each([
      ["too short", () => Uint8Array.from([0, 0])],
      ["without readable metadata", () => Uint8Array.from([0, 0, 0, 2, 0x7b, 0x7b])],
      ["with a wrong length", (world: SyncWorld) => world.frame("a.png", { byteLength: 99 })],
      ["with a wrong digest", (world: SyncWorld) => flipLast(world.frame("a.png"))]
    ])("asks for a full snapshot of every subscribed room after a frame %s", async (_name, build) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const world = await connectedWorld();
      world.sync.subscribe("r2");
      world.ws.sent.length = 0;
      const tracking = structuredClone(world.room.files);
      world.ws.receive(build(world));
      await settle();
      expect(world.ws.subscriptions()).toEqual(["r", "r2"]);
      expect(world.relay.calls).toEqual([]);
      expect(world.room.files).toEqual(tracking);
      expect(world.disk()).toEqual({ "Room/a.png": [...V1] });
      expect(warn).toHaveBeenCalledOnce();
      // The snapshot then brings the lost revision.
      world.ws.receive(world.snapshot());
      await vi.waitFor(() => expect(world.room.files["a.png"]?.serverVersion).toBe(2));
      expect(world.relay.calls).toEqual(["GET raw a.png@2"]);
    });

    it("has at most one snapshot request open per room, however many frames are malformed", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { ws, snapshot } = await connectedWorld();
      const bad = () => ws.receive(Uint8Array.from([0]));
      for (let count = 0; count < 5; count += 1) bad();
      await settle();
      expect(ws.subscriptions()).toEqual(["r"]);
      ws.receive(snapshot());
      await settle();
      expect(ws.subscriptions()).toEqual(["r"]);
      bad();
      bad();
      await settle();
      expect(ws.subscriptions()).toEqual(["r", "r"]);
      // A refused request gets no snapshot and must not block the next one.
      ws.receive({ type: "file_change_rejected", requestId: "s", code: "VALIDATION_ERROR", message: "" });
      bad();
      await settle();
      expect(ws.subscriptions()).toEqual(["r", "r", "r"]);
    });

    it("asks for nothing while the room is still mounting, as its own subscription brings a snapshot", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const world = await connectedWorld();
      const { ws, sync, room, relay, frame, disk } = world;
      // RoomMountController: unmounted until local edits are known, unsubscribed until the watcher runs.
      room.unmounted = true;
      sync.unsubscribe("r");
      ws.sent.length = 0;
      ws.receive(frame("a.png"));
      ws.receive(Uint8Array.from([0]));
      relay.capability.invalidate();
      ws.receive(frame("a.png"));
      await settle();
      expect(ws.sent).toEqual([]);
      expect(room.unmounted).toBe(true);
      expect(room.files["a.png"]?.serverVersion).toBe(1);
      expect(disk()).toEqual({ "Room/a.png": [...V1] });
      room.unmounted = false;
      sync.subscribe("r");
      expect(ws.subscriptions()).toEqual(["r"]);
    });
  });

  it("pulls just the one file when a frame exceeds only the relay limit this socket was told", async () => {
    const world = await outdatedWorld();
    const ws = await world.connect();
    await world.hello(ws, { rawBinarySyncV1: true, maxFileBytes: V2.byteLength - 1 });
    world.relay.put("other.png", 1, V1);
    ws.receive(world.frame("a.png"));
    await vi.waitFor(() => expect(world.room.files["a.png"]?.serverVersion).toBe(2));
    expect(world.relay.calls).toEqual(["GET raw a.png@2"]);
    expect(world.disk()).toEqual({ "Room/a.png": [...V2] });
    expect(ws.sent).toEqual([]);
  });
});
