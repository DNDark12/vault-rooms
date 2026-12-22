import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { requestUrl, type App, type RequestUrlParam } from "obsidian";
import { createApp } from "vault-rooms-relay/app";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import type { RoomSummary } from "../src/apiClient.js";
import { RoomMountController } from "../src/controllers/RoomMountController.js";
import { ServerConnectionManager } from "../src/controllers/ServerConnectionManager.js";
import { persistSettingsWithDeviceTokens, restoreDeviceTokens } from "../src/deviceTokenStorage.js";
import { registerMountedRoomWatcher } from "../src/fileWatcher.js";
import { RoomPushCoordinator } from "../src/pushCoordinator.js";
import { migrateVaultRoomsSettings, type PersistedVaultRoomsSettings, type VaultRoomsSettings } from "../src/settings.js";
import { VaultSyncEngine, type MountedFileState, type MountedRoomState, type VaultChangeEvent } from "../src/syncClient.js";
import { RoomSyncSocket } from "../src/syncWsClient.js";
import { ByteVault } from "./syncSocketWorld.js";

/*
 * Real plugin clients of this build and 0.3.0 peers around one relay, over loopback HTTP and WebSocket. Importing
 * this file installs the hooks below. The test file itself has to mock "sql.js/dist/sql-wasm-browser.wasm".
 */
(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

export type JoinResponse = Parameters<ServerConnectionManager["upsertServer"]>[1];
export type ListedFile = { relativePath: string; version: number; sha256: string | null; deleted: boolean };
export type Relay = { baseUrl: string; roomId: string; join(name: string): Promise<JoinResponse> };

/** Run after each test, last first. */
export const cleanups: Array<() => unknown> = [];

/** What each device token sent over HTTP and received on its socket. */
const httpLog = new Map<string, string[]>();
const socketLog = new Map<string, string[]>();
const logOf = (log: Map<string, string[]>, token: string): string[] => log.get(token) ?? log.set(token, []).get(token)!;

beforeEach(() => {
  httpLog.clear();
  socketLog.clear();
  // The shared mock turns bodies into text, which would damage raw bytes.
  vi.mocked(requestUrl).mockImplementation((async (request: RequestUrlParam) => {
    const token = request.headers?.authorization?.replace("Bearer ", "");
    if (token) logOf(httpLog, token).push(describeRequest(request));
    const response = await fetch(request.url, { method: request.method ?? "GET", headers: request.headers, body: request.body });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => { headers[name] = value; });
    const arrayBuffer = await response.arrayBuffer();
    const text = Buffer.from(arrayBuffer).toString("utf8");
    return { status: response.status, headers, arrayBuffer, text, get json() { return JSON.parse(text) as unknown; } };
  }) as unknown as typeof requestUrl);
  vi.stubGlobal("WebSocket", class extends WebSocket {
    private token = "";
    constructor(url: string) {
      super(url);
      this.addEventListener("message", ({ data }) => {
        logOf(socketLog, this.token).push(typeof data === "string" ? (JSON.parse(data) as { type: string }).type : "binary frame");
      });
    }
    override send(data: string): void {
      const message = JSON.parse(data) as { type: string; token: string };
      if (message.type === "hello") this.token = message.token;
      super.send(data);
    }
  });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
  vi.mocked(requestUrl).mockReset();
});

/** `PUT raw a.png@1`, `GET base64 a.png`, or the plain path for a request that carries no file. */
function describeRequest(request: RequestUrlParam): string {
  const method = request.method ?? "GET";
  const url = new URL(request.url);
  const kind = /\/files\/(raw|content)$/.exec(url.pathname)?.[1];
  if (!kind) return `${method} ${url.pathname.replace(/^\/api\/rooms\/[^/]+/, "")}`;
  const body = typeof request.body === "string" ? JSON.parse(request.body) as { relativePath: string; baseVersion: number } : undefined;
  const version = body?.baseVersion ?? url.searchParams.get("baseVersion") ?? url.searchParams.get("ifVersion");
  return `${method} ${kind === "raw" ? "raw" : "base64"} ${body?.relativePath ?? url.searchParams.get("path")}${version === null ? "" : `@${version}`}`;
}

/** A vault that reports every write the way Obsidian does, including the plugin's own. */
export class WatchedVault extends ByteVault {
  private readonly listeners = new Set<(event: VaultChangeEvent) => void>();

  override async write(path: string, content: string): Promise<void> {
    const type = this.files.has(path) ? "modify" : "create";
    await super.write(path, content);
    this.emit({ type, path });
  }

  override async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    const type = this.files.has(path) ? "modify" : "create";
    await super.writeBinary(path, data);
    this.emit({ type, path });
  }

  override async delete(path: string): Promise<void> {
    await super.delete(path);
    this.emit({ type: "delete", path });
  }

  override onChange(listener?: (event: VaultChangeEvent) => void): () => void {
    if (listener) this.listeners.add(listener);
    return () => { if (listener) this.listeners.delete(listener); };
  }

  emit(event: VaultChangeEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

export const MOUNT = "Vault Rooms/Room";
/** Long enough for a download to record its tracking before the watcher looks at the write, as the real 300 ms is. */
const PUSH_DEBOUNCE_MS = 30;

/** One computer running this build: the plugin's own classes, wired as in main.ts, around a vault and a data.json. */
export class Device {
  settings!: VaultRoomsSettings;
  /** What the plugin saved last. */
  dataJson = "";
  private readonly manager: ServerConnectionManager;
  private readonly mounts: RoomMountController;
  private engine!: VaultSyncEngine;
  private socket?: RoomSyncSocket;
  private generations = new Map<string, string>();
  private readonly watchers = new Map<string, () => void>();
  private readonly errors: unknown[] = [];

  private constructor(readonly vault: WatchedVault, private readonly secrets: Map<string, string>) {
    const readSettings = () => this.settings;
    const context = {
      app: { vault: { configDir: ".obsidian" } } as App,
      get settings() { return readSettings(); },
      visibleRooms: [] as RoomSummary[],
      saveSettings: () => this.save(),
      renderOpenRoomsViews: () => undefined
    };
    this.manager = new ServerConnectionManager(context as unknown as ConstructorParameters<typeof ServerConnectionManager>[0]);
    this.mounts = new RoomMountController({
      app: context.app,
      get settings() { return readSettings(); },
      visibleRooms: context.visibleRooms,
      saveSettings: context.saveSettings,
      renderOpenRoomsViews: context.renderOpenRoomsViews,
      vaultAdapter: vault,
      apiFor: (server) => this.manager.apiFor(server),
      requireActiveServer: () => this.manager.requireActiveServer(),
      getSyncEngine: () => this.engine,
      ensureCrdtSession: () => Promise.reject(new Error("These rooms have no live notes.")),
      stopWatchingRoom: (roomId) => this.stopWatching(roomId),
      watchMountedRoom: (roomId) => this.watch(roomId),
      subscribeRoom: (roomId) => this.socket?.subscribe(roomId),
      unsubscribeRoom: (roomId) => this.socket?.unsubscribe(roomId),
      unbindCrdtRoom: () => undefined
    });
    cleanups.push(() => this.close());
  }

  /** A new installation that accepted an invite. */
  static async joined(relay: Relay, name: string): Promise<Device> {
    const device = new Device(new WatchedVault(), new Map());
    device.settings = migrateVaultRoomsSettings(null).settings;
    device.manager.upsertServer(relay.baseUrl, await relay.join(name));
    await device.save();
    return device;
  }

  /** An installation that starts with an existing vault and data.json. */
  static restarted(vault: WatchedVault, dataJson: string, secrets: Map<string, string>): Device {
    const device = new Device(vault, secrets);
    const { settings, migratedLegacy } = migrateVaultRoomsSettings(JSON.parse(dataJson) as PersistedVaultRoomsSettings);
    expect(migratedLegacy).toBe(false);
    device.settings = settings;
    expect(restoreDeviceTokens(settings, device.secretStore(), device.generations)).toBe(false);
    device.dataJson = dataJson;
    return device;
  }

  restart(): Device {
    this.close();
    return Device.restarted(this.vault, this.dataJson, this.secrets);
  }

  get token(): string { return this.manager.requireActiveServer().deviceToken; }
  get room(): MountedRoomState { return Object.values(this.settings.mountedRooms)[0]!; }
  /** Every request that carries or names file content, in order. */
  get transfers(): string[] { return logOf(httpLog, this.token).filter((entry) => /^(GET|PUT) (raw|base64) /.test(entry)); }
  get requests(): string[] { return logOf(httpLog, this.token); }
  get received(): string[] { return logOf(socketLog, this.token); }

  forgetTraffic(): void {
    this.requests.length = 0;
    this.received.length = 0;
  }

  /** Starts watchers and live sync, as after Obsidian's layout is ready. */
  async start(): Promise<void> {
    const server = this.manager.requireActiveServer();
    this.engine = new VaultSyncEngine(this.vault, this.manager.apiFor(server));
    const live = () => Object.values(this.settings.mountedRooms).filter((room) => !room.unmounted);
    for (const room of live()) this.watch(room.roomId);
    this.socket = new RoomSyncSocket(server, {
      getMountedRoom: (roomId) => live().find((room) => room.roomId === roomId),
      getApi: () => this.manager.apiFor(server),
      rawBinaryCapability: this.manager.rawBinaryCapabilityFor(server),
      syncEngine: this.engine,
      onApplied: () => { void this.save(); },
      onRevoked: () => { throw new Error("Unexpected revocation"); },
      onRoomDeleted: () => undefined,
      onAccessRevoked: () => undefined
    });
    this.socket.connect();
    for (const room of live()) this.socket.subscribe(room.roomId);
    await vi.waitFor(() => expect(this.received).toContain("hello_ok"));
    if (live().length > 0) await vi.waitFor(() => expect(this.received).toContain("room_snapshot"));
    await quiet();
  }

  async mount(): Promise<void> {
    const { rooms } = await this.manager.apiFor(this.manager.requireActiveServer()).listRooms();
    await this.mounts.mountRoom(rooms[0]!);
    await quiet();
  }

  async unmount(): Promise<void> {
    await this.mounts.unmountRoom(this.room.roomId);
  }

  /** The network drops; Obsidian and its watcher keep running. */
  goOffline(): void {
    this.socket?.disconnect();
    this.received.length = 0;
  }

  async goOnline(): Promise<void> {
    this.socket?.connect();
    await vi.waitFor(() => expect(this.received).toContain("room_snapshot"));
    await quiet();
  }

  /** The user saves a file. */
  async edit(relativePath: string, bytes: Uint8Array): Promise<void> {
    await this.vault.writeBinary(`${MOUNT}/${relativePath}`, Uint8Array.from(bytes).buffer);
    await quiet();
  }

  disk(): Record<string, number[]> {
    return Object.fromEntries([...this.vault.files].map(([path, bytes]) => [path.slice(MOUNT.length + 1), [...bytes]]));
  }

  conflictCopies(): string[] {
    return Object.keys(this.disk()).filter((path) => path.includes("(conflict "));
  }

  close(): void {
    this.socket?.disconnect();
    for (const roomId of [...this.watchers.keys()]) this.stopWatching(roomId);
    expect(this.errors.splice(0)).toEqual([]);
  }

  private watch(roomId: string): void {
    const room = this.settings.mountedRooms[roomId];
    if (!room || room.unmounted || this.watchers.has(roomId)) return;
    const coordinator = new RoomPushCoordinator({
      room, syncEngine: this.engine, deviceName: this.manager.requireActiveServer().deviceName, debounceMs: PUSH_DEBOUNCE_MS,
      onPersist: () => { void this.save(); },
      onError: (_path, error) => { this.errors.push(error); },
      isStillMounted: () => this.settings.mountedRooms[roomId] === room && !room.unmounted
    });
    const unsubscribe = registerMountedRoomWatcher(this.vault, room, (event, relativePath, hint) => {
      coordinator.handleLocalChange(event.type as "create" | "modify" | "delete", relativePath, hint);
    }, ".obsidian");
    this.watchers.set(roomId, () => {
      unsubscribe();
      coordinator.dispose();
    });
  }

  private stopWatching(roomId: string): void {
    this.watchers.get(roomId)?.();
    this.watchers.delete(roomId);
  }

  private secretStore() {
    return { getSecret: (id: string) => this.secrets.get(id) ?? null, setSecret: (id: string, secret: string) => { this.secrets.set(id, secret); } };
  }

  private async save(): Promise<void> {
    this.generations = await persistSettingsWithDeviceTokens(this.settings, this.secretStore(), async (data) => {
      this.dataJson = JSON.stringify(data, null, 2);
    }, this.generations);
  }
}

/** Waits until nothing was sent or received for three debounce periods, so "no transfer" also covers a push the watcher started. */
export async function quiet(): Promise<void> {
  const traffic = () => [...httpLog.values(), ...socketLog.values()].reduce((sum, entries) => sum + entries.length, 0);
  for (let still = 0, last = traffic(); still * 10 < PUSH_DEBOUNCE_MS * 3;) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const now = traffic();
    still = now === last ? still + 1 : 0;
    last = now;
  }
}

/** The hash 0.3.0 records: SHA-256 of the text it sent or received. */
export const sha256Text030 = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");

/** A 0.3.0 device: base64 JSON over HTTP, its own `hello`, and a socket that can only read text. */
export class Peer030 {
  readonly disk = new Map<string, Uint8Array>();
  readonly tracked: Record<string, MountedFileState> = {};
  /** Message types, or "binary frame" for what 0.3.0 cannot read. */
  readonly received: string[] = [];
  private socket!: NodeWebSocket;

  private constructor(private readonly relay: Relay, private readonly token: string) {}

  static async join(relay: Relay, name: string): Promise<Peer030> {
    const peer = new Peer030(relay, (await relay.join(name)).deviceToken);
    await peer.connect();
    return peer;
  }

  async list(): Promise<ListedFile[]> {
    return (await this.http<{ files: ListedFile[] }>("GET", "?capabilities=extendedBinarySync,portablePaths")).files;
  }

  async upload(relativePath: string, content: Uint8Array | { text: string } | { base64: string }): Promise<void> {
    const text = content instanceof Uint8Array ? Buffer.from(content).toString("base64") : "text" in content ? content.text : content.base64;
    const tracked = this.tracked[relativePath];
    const result = await this.http<{ version: number; sha256: string }>("PUT", "/content", {
      relativePath, baseVersion: tracked?.serverSha256 != null ? tracked.serverVersion : 0, content: text
    });
    this.disk.set(relativePath, Buffer.from(text, "text" in content ? "utf8" : "base64"));
    this.tracked[relativePath] = { serverVersion: result.version, serverSha256: result.sha256, localSha256: sha256Text030(text), dirty: false };
  }

  async remove(relativePath: string): Promise<void> {
    await this.http("POST", "/delete", { relativePath, baseVersion: this.tracked[relativePath]!.serverVersion });
    delete this.tracked[relativePath];
    this.disk.delete(relativePath);
  }

  private async connect(): Promise<void> {
    const socket = this.socket = new NodeWebSocket(`${this.relay.baseUrl.replace("http", "ws")}/sync`);
    cleanups.push(() => socket.terminate());
    socket.on("message", (data, binary) => {
      if (binary) {
        this.received.push("binary frame");
        return;
      }
      const message = JSON.parse(data.toString()) as { type: string; relativePath: string; version: number; sha256: string; content: string; contentEncoding: string };
      this.received.push(message.type);
      if (message.type === "remote_file_change") {
        this.disk.set(message.relativePath, Buffer.from(message.content, message.contentEncoding === "base64" ? "base64" : "utf8"));
        this.tracked[message.relativePath] = { serverVersion: message.version, serverSha256: message.sha256, localSha256: sha256Text030(message.content), dirty: false };
      }
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    // 0.3.0 sends `PRODUCT_VERSION`, a constant that still said "0.2.8" in that release.
    this.send({ type: "hello", requestId: "h", token: this.token, client: { kind: "obsidian-plugin", version: "0.2.8", deviceName: "Peer" },
      capabilities: { crdt: true, presence: true, extendedBinarySync: true, portablePaths: true } });
    await vi.waitFor(() => expect(this.received).toContain("hello_ok"));
    this.send({ type: "subscribe_room", requestId: "s", roomId: this.relay.roomId });
    await vi.waitFor(() => expect(this.received).toContain("room_snapshot"));
  }

  private send(message: object): void {
    this.socket.send(JSON.stringify(message));
  }

  private async http<T>(method: string, path: string, body?: object): Promise<T> {
    const response = await fetch(`${this.relay.baseUrl}/api/rooms/${this.relay.roomId}/files${path}`, {
      method, headers: { authorization: `Bearer ${this.token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {})
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return response.json() as Promise<T>;
  }
}

/** This build's relay, listening on loopback. */
export async function startRelay(): Promise<Relay> {
  const app = await createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:0" });
  cleanups.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const { bootstrapPin } = app as unknown as { bootstrapPin: string };
  const post = async (url: string, payload: object, token?: string) =>
    (await app.inject({ method: "POST", url, remoteAddress: "127.0.0.1", payload, headers: token ? { authorization: `Bearer ${token}` } : {} })).json();
  const owner = await post("/api/bootstrap", { displayName: "Owner", deviceName: "Owner laptop", teamName: "Demo", pin: bootstrapPin });
  const { room } = await post("/api/rooms", { name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", capabilities: [], crdtEnabled: false }, owner.deviceToken);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    roomId: room.id,
    join: async (name) => {
      const { inviteToken } = await post(`/api/rooms/${room.id}/invites`, { preset: "editor" }, owner.deviceToken);
      return post("/api/join", { inviteToken, displayName: name, deviceName: `${name} laptop` });
    }
  };
}
