import { requestUrl } from "obsidian";
import { encodeRawFileFrame, rawSha256, type RawFileFrameMetadata } from "@vault-rooms/protocol";
import { vi } from "vitest";
import type { RelayApiClient } from "../src/apiClient.js";
import type { ServerConnection } from "../src/settings.js";
import { VaultSyncEngine, type MountedRoomState, type VaultAdapter } from "../src/syncClient.js";
import { RoomSyncSocket, type RoomSyncSocketDeps } from "../src/syncWsClient.js";
import { FakeBinaryRelay } from "./fakeBinaryRelay.js";

/** A vault that stores exact bytes. */
export class ByteVault implements VaultAdapter {
  readonly files = new Map<string, Uint8Array>();
  /** Runs before each write, so a test can hold one open. */
  beforeWrite: (path: string) => void | Promise<void> = () => undefined;
  /** What the room's watcher does once a deleted file is gone. */
  afterDelete: (path: string) => void = () => undefined;

  async read(path: string): Promise<string> {
    return new TextDecoder().decode(this.stored(path));
  }

  async write(path: string, content: string): Promise<void> {
    await this.beforeWrite(path);
    this.files.set(path, new TextEncoder().encode(content));
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    return Uint8Array.from(this.stored(path)).buffer;
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    await this.beforeWrite(path);
    this.files.set(path, new Uint8Array(data.slice(0)));
  }

  async delete(path: string): Promise<void> {
    this.files.delete(path);
    this.afterDelete(path);
  }

  async rename(oldPath: string, newPath: string): Promise<boolean> {
    this.files.set(newPath, this.stored(oldPath));
    this.files.delete(oldPath);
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

  private stored(path: string): Uint8Array {
    const bytes = this.files.get(path);
    if (!bytes) throw new Error(`Missing file: ${path}`);
    return bytes;
  }
}

type SocketEvent = "open" | "message" | "close";

export class ControlledSocket {
  readyState = 1;
  readonly sent: Array<{ type: string; roomId?: string }> = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as { type: string; roomId?: string });
  }

  close(): void {}

  emit(type: SocketEvent, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  /** Delivers one message: an object as JSON text, anything else as the socket's own binary type. */
  receive(message: Record<string, unknown> | ArrayBuffer | Uint8Array): void {
    const binary = message instanceof ArrayBuffer || ArrayBuffer.isView(message);
    this.emit("message", { data: binary ? message : JSON.stringify(message) });
  }

  subscriptions(): string[] {
    return this.sent.filter((message) => message.type === "subscribe_room").map((message) => message.roomId!);
  }
}

const SERVER: ServerConnection = {
  id: "server_1", baseUrl: "http://localhost:8787", userId: "user_1", userDisplayName: "A laptop", deviceId: "device_1",
  deviceName: "A laptop", deviceToken: "token", isServerOwner: false, status: "active", securityMode: "plain"
};

/** Lets everything already queued finish. Only for asserting that nothing happened. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setTimeout(resolve, 2));
}

/** A sync socket for room "r" over fakes. `hello()` completes the raw binary negotiation. */
export async function openSyncWorld(options: { room?: Partial<MountedRoomState>; deps?: Partial<RoomSyncSocketDeps> } = {}) {
  const sockets: ControlledSocket[] = [];
  const WebSocketSpy = vi.fn(function () {
    const socket = new ControlledSocket();
    sockets.push(socket);
    return socket;
  });
  (WebSocketSpy as unknown as { OPEN: number }).OPEN = 1;
  vi.stubGlobal("WebSocket", WebSocketSpy);
  vi.mocked(requestUrl).mockResolvedValue({ status: 200 } as Awaited<ReturnType<typeof requestUrl>>);

  const relay = new FakeBinaryRelay();
  const vault = new ByteVault();
  const room: MountedRoomState = { roomId: "r", mountPath: "Room", canPushLocalEdits: true, files: {}, ...options.room };
  const engine = new VaultSyncEngine(vault, relay);
  const onApplied = vi.fn();
  const onRoomSnapshotApplied = vi.fn();
  const sync = new RoomSyncSocket(SERVER, {
    getMountedRoom: (roomId) => (roomId === "r" && !room.unmounted ? room : undefined),
    getApi: () => relay as unknown as RelayApiClient,
    syncEngine: engine,
    rawBinaryCapability: relay.capability,
    onApplied,
    onRoomSnapshotApplied,
    onRevoked: () => undefined,
    onRoomDeleted: () => undefined,
    onAccessRevoked: () => undefined,
    ...options.deps
  });
  sync.subscribe("r");

  const connect = async (): Promise<ControlledSocket> => {
    const count = sockets.length;
    sync.connect();
    await vi.waitFor(() => { if (sockets.length === count) throw new Error("not open yet"); });
    const socket = sockets[count]!;
    socket.emit("open");
    return socket;
  };
  const hello = async (socket: ControlledSocket, capabilities: Record<string, unknown> = { rawBinarySyncV1: true, maxFileBytes: 5_242_880 }): Promise<void> => {
    socket.receive({ type: "hello_ok", requestId: "h", userId: "u", deviceId: "d", capabilities });
    await settle();
    socket.sent.length = 0;
  };
  const metadata = (path: string, overrides: Partial<RawFileFrameMetadata> = {}): RawFileFrameMetadata => ({
    type: "remote_file_change",
    roomId: "r",
    ...relay.entry(path),
    rawSha256: rawSha256(relay.files.get(path)!.bytes),
    byteLength: relay.files.get(path)!.bytes.byteLength,
    updatedBy: { userId: "user_2", displayName: "Teammate" },
    updatedAt: "2026-01-01",
    ...overrides
  });

  return {
    relay, vault, room, sync, engine, onApplied, onRoomSnapshotApplied, connect, hello, metadata,
    /** The relay's current revision of `path` as a raw frame. */
    frame: (path: string, overrides?: Partial<RawFileFrameMetadata>) => encodeRawFileFrame(metadata(path, overrides), relay.files.get(path)!.bytes),
    notice: (path: string) => ({ ...metadata(path), type: "remote_file_available" }),
    json: (path: string) => ({
      type: "remote_file_change", roomId: "r", ...relay.entry(path), content: Buffer.from(relay.files.get(path)!.bytes).toString("base64"),
      contentEncoding: "base64", updatedBy: { userId: "user_2", displayName: "Teammate" }, updatedAt: "2026-01-01"
    }),
    tombstone: (path: string, version: number) => ({
      type: "remote_file_delete", roomId: "r", relativePath: path, version, deletedBy: { userId: "user_2", displayName: "Teammate" }, deletedAt: "2026-01-01"
    }),
    snapshot: () => ({ type: "room_snapshot", requestId: "s", roomId: "r", files: [...relay.files].map(([path, file]) => ({ ...relay.entry(path), deleted: Boolean(file.deleted) })) }),
    /** Marks `path` as synced at the relay's current revision. */
    track: (path: string) => {
      const { version, sha256 } = relay.entry(path);
      room.files[path] = { serverVersion: version, serverSha256: sha256, localSha256: sha256, dirty: false };
      vault.files.set(`Room/${path}`, Uint8Array.from(relay.files.get(path)!.bytes));
    },
    disk: () => Object.fromEntries([...vault.files].map(([path, bytes]) => [path, [...bytes]]))
  };
}

export type SyncWorld = Awaited<ReturnType<typeof openSyncWorld>>;

/** Holds the next request that starts with `prefix` until `release()`. */
export function holdRequest(relay: FakeBinaryRelay, prefix: string): { started: Promise<void>; release: () => void } {
  let release!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const previous = relay.onRequest;
  relay.onRequest = async (call) => {
    await previous(call);
    if (!call.startsWith(prefix)) return;
    markStarted();
    await gate;
  };
  return { started, release };
}
