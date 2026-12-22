/**
 * A disposable standalone relay on loopback, the simulated devices of the Phase C benchmark, and the
 * count of application payload bytes the relay sends or receives for each of them.
 */
import { decodeRawFileFrame, RAW_FRAME_HEADER_BYTES, rawSha256 } from "@vault-rooms/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { WebSocket } from "ws";
import { createApp } from "../../src/app.js";
import { createFsBlobStore } from "../../src/storage/fsBlobStore.js";
import type { ConnectionRegistry, SyncConnection } from "../../src/sync/connectionRegistry.js";
import { injectBootstrap } from "../bootstrapHelper.js";

export const BINARY_PATH = "fixture.png";
export const NOTE_PATH = "notes.md";
/** What the plugin advertises (RAW_WS_MAX_PAYLOAD_BYTES); the relay clamps it to its own file limit. */
const ADVERTISED_RAW_LIMIT = 104_792_064;
const WAIT_MS = 60_000;

export type Encoding = "raw" | "base64";
export type Channel = "live" | "upload" | "pull";
export type Sent = { role: string; channel: Channel; bytes: number; version: number };
/** Application bytes of one transfer, and how many of them are not the file itself (raw or base64). */
export type Transfer = { payload: number; framing: number; ms: number };
export type Upload = Transfer & { started: number };

export async function waitFor<T>(what: string, read: () => T | undefined): Promise<T> {
  const deadline = performance.now() + WAIT_MS;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

export type World = Awaited<ReturnType<typeof openWorld>>;

export async function openWorld(options: { maxFileBytes: number; crdtEnabled?: boolean }) {
  const directory = mkdtempSync(join(tmpdir(), "vault-rooms-phase-c-relay-"));
  const app = await createApp({
    dbPath: join(directory, "relay.sqlite"),
    blobStore: createFsBlobStore(join(directory, "blobs")),
    publicUrl: "http://127.0.0.1:8787",
    maxFileBytes: options.maxFileBytes,
    maxStoredContentBytes: 1024 * 1024 * 1024
  });

  const sent: Sent[] = [];
  const rolesByDevice = new Map<string, string>();
  const rolesByToken = new Map<string, string>();
  const peers: Peer[] = [];

  // Every delivery goes through the connection's SyncSocket.send: count the ones that carry the file.
  const registry = (app as unknown as { testConnectionRegistry: ConnectionRegistry }).testConnectionRegistry;
  const add = registry.add.bind(registry);
  registry.add = (connection: SyncConnection) => {
    const send = connection.socket.send.bind(connection.socket);
    connection.socket.send = (payload) => {
      const version = fileVersionIn(payload);
      if (version !== undefined) {
        const bytes = typeof payload === "string" ? Buffer.byteLength(payload) : payload.byteLength;
        sent.push({ role: rolesByDevice.get(connection.principal!.deviceId) ?? "unknown", channel: "live", bytes, version });
      }
      send(payload);
    };
    add(connection);
  };

  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  app.server.prependListener("request", (request, response) => {
    const url = new URL(request.url ?? "/", origin);
    if (!/\/files\/(raw|content)$/.test(url.pathname)) return;
    const role = rolesByToken.get((request.headers.authorization ?? "").replace("Bearer ", "")) ?? "unknown";
    const ifVersion = url.searchParams.get("ifVersion");
    const end = response.end.bind(response) as (...args: unknown[]) => typeof response;
    response.end = ((...args: unknown[]) => {
      const chunk = args[0];
      if (request.method === "PUT") {
        sent.push({ role, channel: "upload", bytes: Number(request.headers["content-length"] ?? 0), version: 0 });
      } else if (typeof chunk === "string" || chunk instanceof Uint8Array) {
        // A base64 pull has no precondition in its query: the version served is in the response.
        const version = Number(ifVersion ?? /"version":(\d+)/.exec(chunk.slice(0, 512).toString())?.[1] ?? 0);
        sent.push({ role, channel: "pull", bytes: Buffer.byteLength(chunk), version });
      }
      return end(...args);
    }) as typeof response.end;
  });

  const owner = (await injectBootstrap(app, { displayName: "Writer", deviceName: "Writer laptop", teamName: "Bench" })).json();
  const auth = { authorization: `Bearer ${owner.deviceToken as string}` };
  rolesByToken.set(owner.deviceToken, "writer");
  const roomId: string = (await app.inject({ method: "POST", url: "/api/rooms", headers: auth, payload: { name: "Bench", type: "folder", sourcePath: "Bench", mountName: "Bench", capabilities: [], crdtEnabled: false } })).json().room.id;
  if (options.crdtEnabled) {
    await app.inject({ method: "PATCH", url: `/api/rooms/${roomId}`, headers: auth, payload: { name: "Bench", type: "folder", sourcePath: "Bench", mountName: "Bench", crdtEnabled: true } });
  }

  function register(role: string, token: string): { role: string; token: string } {
    rolesByToken.set(token, role);
    return { role, token };
  }

  /** A device that may read the room. */
  async function addReader(role: string) {
    const invite = (await app.inject({ method: "POST", url: `/api/rooms/${roomId}/invites`, headers: auth, payload: { preset: "reader" } })).json();
    const joined = (await app.inject({ method: "POST", url: "/api/join", payload: { inviteToken: invite.inviteToken, displayName: role, deviceName: role } })).json();
    return register(role, joined.deviceToken);
  }

  /** A device that may subscribe to the room but cannot read the benchmark's files. */
  async function addUnauthorized(role: string) {
    const invite = (await app.inject({ method: "POST", url: `/api/teams/${owner.team.id}/invites`, headers: auth, payload: { role: "member", expiresInMinutes: 60, maxUses: 1 } })).json();
    const joined = (await app.inject({ method: "POST", url: "/api/join", payload: { inviteToken: invite.inviteToken, displayName: role, deviceName: role } })).json();
    for (const rule of [{ preset: "reader", pathPattern: "Other/**/*" }, { permissions: ["sync:subscribe"], pathPattern: "**/*" }]) {
      await app.inject({ method: "POST", url: `/api/rooms/${roomId}/acl`, headers: auth, payload: { subjectType: "user", subjectId: joined.user.id, effect: "allow", ...rule } });
    }
    return register(role, joined.deviceToken);
  }

  /** SHA-256 of the bytes each uploaded version must carry. */
  const expected = new Map<number, string>();

  return {
    app,
    origin,
    roomId,
    auth,
    sent,
    expected,
    writer: { role: "writer", token: owner.deviceToken as string },
    addReader,
    addUnauthorized,

    /** Uploads one revision the way a Phase C or a 0.3.0 client does. */
    async upload(encoding: Encoding, bytes: Buffer, baseVersion: number): Promise<Upload> {
      expected.set(baseVersion + 1, rawSha256(bytes));
      const started = performance.now();
      const content = encoding === "base64" ? bytes.toString("base64") : "";
      const body = encoding === "base64" ? Buffer.from(JSON.stringify({ relativePath: BINARY_PATH, baseVersion, content })) : bytes;
      const from = sent.length;
      const url = encoding === "base64"
        ? `${origin}/api/rooms/${roomId}/files/content`
        : `${origin}/api/rooms/${roomId}/files/raw?path=${BINARY_PATH}&baseVersion=${baseVersion}`;
      const response = await fetch(url, { method: "PUT", headers: { ...auth, "content-type": encoding === "base64" ? "application/json" : "application/octet-stream" }, body: new Uint8Array(body) });
      await response.arrayBuffer();
      const ms = performance.now() - started;
      const payload = sent.slice(from).find((entry) => entry.channel === "upload")!.bytes;
      const framing = body.byteLength - (encoding === "base64" ? content.length : bytes.byteLength);
      if (!response.ok) throw new Error(`Upload failed with ${response.status}`);
      return { payload, framing, ms, started };
    },

    /** Downloads exactly `version` and verifies it against what was uploaded. */
    async pull(device: { role: string; token: string }, encoding: Encoding, version: number): Promise<Transfer & { bytes: Buffer }> {
      const headers = { authorization: `Bearer ${device.token}` };
      const started = performance.now();
      const from = sent.length;
      let bytes: Buffer;
      let framing = 0;
      if (encoding === "raw") {
        const response = await fetch(`${origin}/api/rooms/${roomId}/files/raw?path=${BINARY_PATH}&ifVersion=${version}`, { headers });
        if (!response.ok) throw new Error(`Pull failed with ${response.status}`);
        bytes = Buffer.from(await response.arrayBuffer());
        if (response.headers.get("x-vault-rooms-raw-sha256") !== rawSha256(bytes)) throw new Error("Pulled bytes do not match their digest.");
      } else {
        const response = await fetch(`${origin}/api/rooms/${roomId}/files/content?path=${BINARY_PATH}&capabilities=extendedBinarySync`, { headers });
        if (!response.ok) throw new Error(`Pull failed with ${response.status}`);
        const text = await response.text();
        const { content, version: served } = JSON.parse(text) as { content: string; version: number };
        if (served !== version) throw new Error(`Pulled version ${served} instead of ${version}.`);
        framing = Buffer.byteLength(text) - content.length;
        bytes = Buffer.from(content, "base64");
      }
      const ms = performance.now() - started;
      if (rawSha256(bytes) !== expected.get(version)) throw new Error(`Pulled bytes are not version ${version}.`);
      const payload = sent.slice(from).find((entry) => entry.channel === "pull" && entry.role === device.role)!.bytes;
      return { payload, framing, ms, bytes };
    },

    /** A connected device's live sync socket. */
    async peer(device: { role: string; token: string }, encoding: Encoding): Promise<Peer> {
      const peer = new Peer(this, device, encoding, `ws://127.0.0.1:${port}/sync`, (deviceId) => rolesByDevice.set(deviceId, device.role));
      peers.push(peer);
      await peer.connect();
      return peer;
    },

    /** Sync connections the relay currently holds. */
    connections(): number {
      return registry.size();
    },

    /** Revisions the relay has sent a connected device that the device has not read yet. */
    unread(peer: Peer): number {
      return sent.filter((entry) => entry.role === peer.device.role && entry.channel === "live" && !peer.applied.has(entry.version)).length;
    },

    /** Drops a device and waits until the relay has let go of it, so that nothing more is sent its way. */
    async disconnect(peer: Peer): Promise<void> {
      const before = registry.size();
      peer.drop();
      await waitFor(`the relay to close ${peer.device.role}`, () => (registry.size() < before ? true : undefined));
    },

    async close(): Promise<void> {
      for (const peer of peers) peer.drop();
      await app.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

/** The version of the benchmark file a relay message carries or announces; undefined for anything else. */
function fileVersionIn(payload: string | Uint8Array): number | undefined {
  if (typeof payload !== "string") {
    const length = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0);
    return (JSON.parse(Buffer.from(payload.subarray(RAW_FRAME_HEADER_BYTES, RAW_FRAME_HEADER_BYTES + length)).toString("utf8")) as { version: number }).version;
  }
  const head = payload.slice(0, 512);
  if (!/^\{"type":"remote_file_(change|available)"/.test(head) || !head.includes(`"relativePath":"${BINARY_PATH}"`)) return undefined;
  return Number(/"version":(\d+)/.exec(head)![1]);
}

export class Peer {
  private socket!: WebSocket;
  private messages: Array<Record<string, unknown>> = [];
  /** Highest version applied to this device's "disk". */
  version = 0;
  stale = 0;
  corrupt = 0;
  /** Set by a burst: pause reading this long after each delivered revision. */
  slowMs = 0;
  private held = false;
  private connects = 0;
  applied = new Map<number, { at: number; framing: number }>();
  /** Markdown updates this device received, by their base64 text. */
  updates = new Map<string, number>();

  constructor(
    private readonly world: World,
    readonly device: { role: string; token: string },
    readonly encoding: Encoding,
    private readonly url: string,
    private readonly identify: (deviceId: string) => void
  ) {}

  /** Connects, subscribes and pulls whatever the snapshot shows is newer than the disk. */
  async connect(): Promise<void> {
    this.messages = [];
    this.connects += 1;
    this.socket = new WebSocket(this.url);
    this.socket.on("message", (data, isBinary) => this.receive(data as Buffer, isBinary));
    await new Promise<void>((resolve, reject) => {
      this.socket.once("open", () => resolve());
      this.socket.once("error", reject);
    });
    const raw = this.encoding === "raw";
    this.send({
      type: "hello",
      requestId: "hello",
      token: this.device.token,
      client: { kind: "obsidian-plugin", version: "0.3.0", deviceName: this.device.role },
      capabilities: { crdt: true, extendedBinarySync: true, ...(raw ? { rawBinarySyncV1: true } : {}) },
      ...(raw ? { rawBinaryMaxPayloadBytes: ADVERTISED_RAW_LIMIT } : {})
    });
    this.identify((await this.next("hello_ok")).deviceId as string);
    const files = await this.subscribe();
    const file = files.find((entry) => entry.relativePath === BINARY_PATH);
    if (file && file.version > this.version) await this.fetch(file.version);
  }

  async subscribe(): Promise<Array<{ relativePath: string; version: number }>> {
    this.send({ type: "subscribe_room", requestId: "subscribe", roomId: this.world.roomId });
    return (await this.next("room_snapshot")).files as Array<{ relativePath: string; version: number }>;
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  /** Identifies the current connection; 0 while there is none. */
  connection(): number {
    return this.socket.readyState === WebSocket.OPEN ? this.connects : 0;
  }

  /** `waitFor` something this device receives on `connection`. Fails at once when that connection is gone. */
  wait<T>(what: string, read: () => T | undefined, connection = this.connection()): Promise<T> {
    return waitFor(`${what} on ${this.device.role}`, () => {
      const value = read();
      if (value === undefined && (connection === 0 || this.connection() !== connection)) {
        throw new Error(`${this.device.role} was disconnected early, while waiting for ${what}.`);
      }
      return value;
    });
  }

  /** The next control message of one type. */
  next(type: string): Promise<Record<string, unknown>> {
    return this.wait(type, () => {
      const index = this.messages.findIndex((message) => message.type === type);
      return index === -1 ? undefined : this.messages.splice(index, 1)[0];
    });
  }

  /** Stays connected but reads nothing until `release`. */
  hold(): void {
    this.held = true;
    this.socket.pause();
  }

  release(): void {
    this.held = false;
    this.socket.resume();
  }

  drop(): void {
    this.socket.terminate();
  }

  private receive(data: Buffer, isBinary: boolean): void {
    if (isBinary) {
      const frame = decodeRawFileFrame(data, { maxBodyBytes: data.byteLength });
      if (!frame.ok) this.corrupt += 1;
      else this.apply(frame.metadata.version, frame.bytes, data.byteLength - frame.bytes.byteLength);
      return;
    }
    const text = data.toString("utf8");
    const message = JSON.parse(text) as Record<string, unknown>;
    if (message.type === "remote_crdt_update") {
      this.updates.set(message.update as string, performance.now());
    } else if (message.type === "remote_file_change" || message.type === "remote_file_available") {
      if (message.relativePath !== BINARY_PATH) return;
      if (message.type === "remote_file_available") void this.fetch(message.version as number);
      else {
        const content = message.content as string;
        this.apply(message.version as number, Buffer.from(content, "base64"), Buffer.byteLength(text) - content.length);
      }
    } else {
      this.messages.push(message);
    }
  }

  private async fetch(version: number): Promise<void> {
    const pulled = await this.world.pull(this.device, this.encoding, version);
    this.apply(version, pulled.bytes, pulled.framing);
  }

  private apply(version: number, bytes: Uint8Array, framing: number): void {
    if (rawSha256(bytes) !== this.world.expected.get(version)) this.corrupt += 1;
    else if (version <= this.version) this.stale += 1;
    else {
      this.version = version;
      this.applied.set(version, { at: performance.now(), framing });
    }
    if (this.slowMs > 0) {
      this.socket.pause();
      const socket = this.socket;
      setTimeout(() => {
        if (!this.held) socket.resume();
      }, this.slowMs);
    }
  }

  reached(version: number): Promise<{ at: number; framing: number }> {
    return this.wait(`version ${version}`, () => this.applied.get(version));
  }
}
