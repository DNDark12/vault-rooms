import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalBase64Sha256, decodeRawFileFrame, rawSha256, type RawFileFrameMetadata } from "@vault-rooms/protocol";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { createApp } from "../src/app.js";
import type { RelayRepository } from "../src/db/repositories/relayRepository.js";
import { injectBootstrap } from "./bootstrapHelper.js";
import { NONCANONICAL_BINARY } from "./fixtures/noncanonical-binary.js";

/** The query of the list and JSON content reads, in 0.3.0 and in the current plugin. Uploads and raw requests have none. */
const CAPABILITIES = "capabilities=extendedBinarySync,portablePaths";
const PHASE_C_LIMIT = 104_792_064;

const sockets: WebSocket[] = [];
const apps: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const app of apps.splice(0)) await app.close();
});

type JsonMessage = Record<string, unknown> & { type: string };
type Revision = { relativePath: string; version: number; sha256: string };

/** One device: its own token for HTTP, and a real socket that keeps every message in the form it arrived. */
class Peer {
  readonly received: Array<{ binary: boolean; data: Buffer }> = [];

  constructor(
    private readonly app: Awaited<ReturnType<typeof createApp>>,
    private readonly roomId: string,
    private readonly token: string,
    private readonly socket: WebSocket
  ) {
    socket.on("message", (data, binary) => this.received.push({ binary, data: data as Buffer }));
  }

  send(message: Record<string, unknown>): void {
    this.socket.send(JSON.stringify(message));
  }

  json(): JsonMessage[] {
    return this.received.filter((message) => !message.binary).map((message) => JSON.parse(message.data.toString()) as JsonMessage);
  }

  frames(): Array<{ metadata: RawFileFrameMetadata; bytes: Uint8Array }> {
    return this.received.filter((message) => message.binary).map((message) => {
      const frame = decodeRawFileFrame(new Uint8Array(message.data), { maxBodyBytes: PHASE_C_LIMIT });
      if (!frame.ok) throw new Error(`Bad frame: ${frame.reason}`);
      return frame;
    });
  }

  async waitFor(type: string, count = 1): Promise<JsonMessage[]> {
    return vi.waitFor(() => {
      const found = this.json().filter((message) => message.type === type);
      expect(found).toHaveLength(count);
      return found;
    });
  }

  async waitForFrames(count: number): Promise<ReturnType<Peer["frames"]>> {
    return vi.waitFor(() => {
      expect(this.frames()).toHaveLength(count);
      return this.frames();
    });
  }

  /** The upload of a 0.3.0 plugin. */
  async putJson(relativePath: string, baseVersion: number, base64: string) {
    return this.request("PUT", "files/content", { relativePath, baseVersion, content: base64 });
  }

  async putRaw(relativePath: string, baseVersion: number, bytes: Uint8Array): Promise<Revision> {
    const response = await this.app.inject({
      method: "PUT",
      url: `/api/rooms/${this.roomId}/files/raw?path=${encodeURIComponent(relativePath)}&baseVersion=${baseVersion}`,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/octet-stream" },
      payload: Buffer.from(bytes)
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  }

  async list(): Promise<{ files: Array<Revision & { deleted: boolean; fileId?: string }> }> {
    return (await this.request("GET", `files?${CAPABILITIES}`)).json();
  }

  async getJson(relativePath: string) {
    return (await this.request("GET", `files/content?path=${encodeURIComponent(relativePath)}&${CAPABILITIES}`)).json();
  }

  async getRaw(relativePath: string, ifVersion: number) {
    const response = await this.request("GET", `files/raw?path=${encodeURIComponent(relativePath)}&ifVersion=${ifVersion}`);
    expect(response.statusCode).toBe(200);
    return {
      bytes: new Uint8Array(response.rawPayload),
      version: response.headers["x-vault-rooms-version"],
      sha256: response.headers["x-vault-rooms-sha256"],
      rawSha256: response.headers["x-vault-rooms-raw-sha256"]
    };
  }

  request(method: "GET" | "PUT" | "POST", path: string, payload?: object) {
    return this.app.inject({
      method, url: `/api/rooms/${this.roomId}/${path}`, headers: { authorization: `Bearer ${this.token}` }, ...(payload ? { payload } : {})
    });
  }
}

async function setup() {
  const app = await createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787" });
  apps.push(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const owner = (await injectBootstrap(app, { displayName: "Owner", deviceName: "Owner laptop", teamName: "Demo" })).json();
  const headers = { authorization: `Bearer ${owner.deviceToken}` };
  const room = (await app.inject({
    method: "POST", url: "/api/rooms", headers,
    payload: { name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", capabilities: [], crdtEnabled: false }
  })).json().room;

  const connect = async (token: string, hello: Record<string, unknown>): Promise<Peer> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/sync`);
    sockets.push(socket);
    const peer = new Peer(app, room.id, token, socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    // 0.3.0 sends `PRODUCT_VERSION` here, a constant that still said "0.2.8" in that release.
    peer.send({ type: "hello", requestId: "h", token, client: { kind: "obsidian-plugin", version: "0.2.8", deviceName: "Laptop" }, ...hello });
    await peer.waitFor("hello_ok");
    peer.send({ type: "subscribe_room", requestId: "s", roomId: room.id });
    await peer.waitFor("room_snapshot");
    expect(peer.received.every((message) => !message.binary)).toBe(true);
    peer.received.length = 0;
    return peer;
  };
  const join = async (displayName: string): Promise<string> => {
    const invite = (await app.inject({ method: "POST", url: `/api/rooms/${room.id}/invites`, headers, payload: { preset: "editor" } })).json();
    const joined = (await app.inject({ method: "POST", url: "/api/join", payload: { inviteToken: invite.inviteToken, displayName, deviceName: displayName } })).json();
    return joined.deviceToken;
  };
  return {
    repo: (app as unknown as { testRepo: RelayRepository }).testRepo,
    room: room as { id: string },
    owner: owner as { user: { id: string }; deviceToken: string },
    connect,
    /** The `hello` of the 0.3.0 plugin, field by field (07a8b00:apps/obsidian-plugin/src/syncWsClient.ts, line 231). */
    connect030: async (name: string) => connect(await join(name), { capabilities: { crdt: true, presence: true, extendedBinarySync: true, portablePaths: true } }),
    connectPhaseC: async (name: string, rawBinaryMaxPayloadBytes = PHASE_C_LIMIT) => connect(await join(name), {
      capabilities: { crdt: true, presence: true, extendedBinarySync: true, portablePaths: true, rawBinarySyncV1: true }, rawBinaryMaxPayloadBytes
    })
  };
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const fromBase64 = (text: unknown) => new Uint8Array(Buffer.from(text as string, "base64"));
const sha256Text = (text: unknown) => rawSha256(new TextEncoder().encode(text as string));

const A = Uint8Array.from([0xff, 0x00, 0x80, 0x7f]);
const B = Uint8Array.from([1, 2, 3, 4, 5]);

describe("a 0.3.0 client on a Phase C relay", () => {
  it("only ever receives text messages, with every binary revision as the base64 JSON that 0.3.0 sent", async () => {
    const { connect030, connectPhaseC, connect, owner, room } = await setup();
    const old = await connect030("Old");
    // Its own small limit makes the same revisions leave the relay as frames and as notices too.
    const tiny = await connectPhaseC("Tiny", 4);
    const writer = await connect(owner.deviceToken, { capabilities: { extendedBinarySync: true, portablePaths: true } });

    await writer.putRaw("photo.png", 0, A);
    await writer.putRaw("photo.png", 1, B);
    await writer.putJson("docs/report.pdf", 0, base64(A));
    writer.send({ type: "file_change", requestId: "f", roomId: room.id, relativePath: "LICENSE", baseVersion: 0, content: base64(B) });
    await writer.waitFor("file_change_ack");
    await writer.putRaw("empty.bin", 0, new Uint8Array());

    const changes = await old.waitFor("remote_file_change", 5);
    expect(changes.map(({ relativePath, version, content }) => [relativePath, version, [...fromBase64(content)]])).toEqual([
      ["photo.png", 1, [...A]], ["photo.png", 2, [...B]], ["docs/report.pdf", 1, [...A]], ["LICENSE", 1, [...B]], ["empty.bin", 1, []]
    ]);
    for (const change of changes) {
      // The exact 0.3.0 message: nothing added, nothing missing.
      expect(Object.keys(change)).toEqual(["type", "roomId", "relativePath", "version", "sha256", "content", "contentEncoding", "updatedBy", "updatedAt"]);
      expect(change.contentEncoding).toBe("base64");
      // 0.3.0 stores both as serverSha256 and localSha256; a difference would read as a local edit.
      expect(sha256Text(change.content)).toBe(change.sha256);
    }
    expect(old.received.filter((message) => message.binary)).toEqual([]);
    expect(new Set(old.json().map((message) => message.type))).toEqual(new Set(["remote_file_change"]));
    // The control: these revisions did go out in both Phase C forms.
    expect(tiny.frames().map(({ metadata }) => metadata.relativePath)).toEqual(["photo.png", "docs/report.pdf", "empty.bin"]);
    expect((await tiny.waitFor("remote_file_available", 2)).map((notice) => notice.relativePath)).toEqual(["photo.png", "LICENSE"]);
  });

  it("gets a renamed raw upload as a delete and base64 JSON", async () => {
    const { connect030, connect, owner, repo, room } = await setup();
    const old = await connect030("Old");
    const writer = await connect(owner.deviceToken, {});
    await writer.putRaw("photo.png", 0, A);
    await old.waitFor("remote_file_change");
    old.received.length = 0;
    const renamed = await writer.request("POST", "files/rename", { fileId: repo.getFile(room.id, "photo.png")!.id, relativePath: "renamed.png" });
    expect(renamed.statusCode).toBe(200);
    const [change] = await old.waitFor("remote_file_change");
    expect(change).toMatchObject({ relativePath: "renamed.png", content: base64(A), contentEncoding: "base64", sha256: canonicalBase64Sha256(A) });
    expect(old.json().map((message) => message.type)).toEqual(["remote_file_delete", "remote_file_change"]);
    expect(old.received.some((message) => message.binary)).toBe(false);
  });

  it("reaches a raw peer with binary frames, through the JSON PUT it uses and the file_change its protocol allows", async () => {
    const { connect030, connectPhaseC, room } = await setup();
    const old = await connect030("Old");
    const raw = await connectPhaseC("Raw");
    const put = await old.putJson("photo.png", 0, base64(A));
    expect(put.json()).toEqual({ ok: true, relativePath: "photo.png", version: 1, sha256: canonicalBase64Sha256(A) });
    old.send({ type: "file_change", requestId: "f", roomId: room.id, relativePath: "photo.png", baseVersion: 1, content: base64(B) });
    const [ack] = await old.waitFor("file_change_ack");
    expect(ack).toEqual({ type: "file_change_ack", requestId: "f", roomId: room.id, relativePath: "photo.png", version: 2, sha256: canonicalBase64Sha256(B) });

    const frames = await raw.waitForFrames(2);
    expect(frames.map(({ metadata, bytes }) => [metadata.version, metadata.sha256, [...bytes]])).toEqual([
      [1, canonicalBase64Sha256(A), [...A]], [2, canonicalBase64Sha256(B), [...B]]
    ]);
    expect(raw.json()).toEqual([]);
    // The uploader hears nothing about its own writes except the acknowledgement.
    expect(old.json()).toEqual([ack]);
  });

  it("resolves a conflict with a raw upload from the base64 server copy in the answer", async () => {
    const { connect030, connectPhaseC } = await setup();
    const old = await connect030("Old");
    const raw = await connectPhaseC("Raw");
    await raw.putRaw("photo.png", 0, A);
    await raw.putRaw("photo.png", 1, B);
    const stale = await old.putJson("photo.png", 1, base64(Uint8Array.from([9])));
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({
      code: "VERSION_CONFLICT", details: { serverVersion: 2, serverSha256: canonicalBase64Sha256(B), serverContent: base64(B) }
    });
    expect(await old.getJson("photo.png")).toEqual({
      relativePath: "photo.png", version: 2, sha256: canonicalBase64Sha256(B), content: base64(B), contentEncoding: "base64"
    });
  });
});

describe("a base64 upload with only 0.3.0 recipients", () => {
  it.each([
    ["JSON PUT", "canonical", NONCANONICAL_BINARY.canonicalBase64],
    ["JSON PUT", "noncanonical", NONCANONICAL_BINARY.base64],
    ["WebSocket file_change", "canonical", NONCANONICAL_BINARY.canonicalBase64],
    ["WebSocket file_change", "noncanonical", NONCANONICAL_BINARY.base64]
  ])("passes the submitted text on without encoding the file again (%s, %s)", async (lane, _form, text) => {
    const { connect030, room } = await setup();
    const writer = await connect030("Writer");
    const readers = [await connect030("Reader 1"), await connect030("Reader 2")];
    const encoded = vi.spyOn(Buffer.prototype, "toString");
    if (lane === "JSON PUT") await writer.putJson("scan.png", 0, text);
    else writer.send({ type: "file_change", requestId: "f", roomId: room.id, relativePath: "scan.png", baseVersion: 0, content: text });
    for (const reader of readers) {
      expect(await reader.waitFor("remote_file_change")).toEqual([expect.objectContaining({ version: 1, sha256: sha256Text(text), content: text })]);
    }
    expect(encoded.mock.calls.filter(([encoding]) => encoding === "base64")).toEqual([]);
  });
});

describe("a room with both client kinds", () => {
  it("gives each recipient its own encoding of an upload from either kind, with the same bytes and hash", async () => {
    const { connect030, connectPhaseC } = await setup();
    const [oldWriter, oldReader] = [await connect030("Old writer"), await connect030("Old reader")];
    const [rawWriter, rawReader] = [await connectPhaseC("Raw writer"), await connectPhaseC("Raw reader")];
    const small = await connectPhaseC("Raw with a small limit", 1);

    const fromRaw = await rawWriter.putRaw("from-raw.png", 0, A);
    const fromOld: Revision = (await oldWriter.putJson("from-old.png", 0, base64(B))).json();
    const expected = [[fromRaw, A], [fromOld, B]] as const;

    // Each writer misses only its own upload, so the rows line up with the expected revisions.
    const inFrames = async (peer: Peer, uploads: typeof expected | [typeof expected[number]]) => {
      const frames = await peer.waitForFrames(uploads.length);
      expect(peer.json()).toEqual([]);
      frames.forEach(({ metadata, bytes }, index) => {
        const [{ relativePath, version, sha256 }, source] = uploads[index]!;
        expect(metadata).toMatchObject({ relativePath, version, sha256, rawSha256: rawSha256(source), byteLength: source.byteLength });
        expect([...bytes]).toEqual([...source]);
      });
    };
    const inBase64 = async (peer: Peer, uploads: typeof expected | [typeof expected[number]]) => {
      const changes = await peer.waitFor("remote_file_change", uploads.length);
      expect(peer.received).toHaveLength(uploads.length);
      changes.forEach((change, index) => {
        const [{ relativePath, version, sha256 }, source] = uploads[index]!;
        expect(change).toMatchObject({ relativePath, version, sha256, content: base64(source), contentEncoding: "base64" });
      });
    };
    await inFrames(rawReader, expected);
    await inBase64(oldReader, expected);
    await inFrames(rawWriter, [expected[1]]);
    await inBase64(oldWriter, [expected[0]]);

    const notices = await small.waitFor("remote_file_available", 2);
    expect(small.received).toHaveLength(2);
    for (const [index, [revision, source]] of expected.entries()) {
      const { relativePath, version, sha256 } = revision;
      expect(sha256).toBe(canonicalBase64Sha256(source));
      expect(notices[index]).toMatchObject({ relativePath, version, sha256, rawSha256: rawSha256(source), byteLength: source.byteLength });
      // The relay's own copy, over both reads.
      expect((await oldReader.list()).files.find((file) => file.relativePath === relativePath)).toMatchObject({ version, sha256, deleted: false });
      expect(await rawReader.getRaw(relativePath, version)).toEqual({ bytes: source, version: String(version), sha256, rawSha256: rawSha256(source) });
      expect(await oldReader.getJson(relativePath)).toMatchObject({ version, sha256, content: base64(source) });
    }
  });
});

describe("a version whose recorded hash belongs to noncanonical base64", () => {
  const { base64: sentText, bytes, canonicalBase64, sha256, canonicalSha256, rawSha256: bytesSha256 } = NONCANONICAL_BINARY;

  it("is a fixture whose recorded hash no device can compute from the bytes", () => {
    expect([...fromBase64(sentText)]).toEqual([...bytes]);
    expect(base64(bytes)).toBe(canonicalBase64);
    expect(sha256Text(sentText)).toBe(sha256);
    expect(canonicalBase64Sha256(bytes)).toBe(canonicalSha256);
    expect(sha256).not.toBe(canonicalSha256);
  });

  /** Every read of the current revision, checked against the recorded pair and the bytes. */
  async function expectStored(peer: Peer, relativePath: string, version: number): Promise<void> {
    const before = await peer.list();
    expect(before.files.filter((file) => !file.deleted)).toEqual([expect.objectContaining({ relativePath, version, sha256 })]);
    expect(await peer.getRaw(relativePath, version)).toEqual({ bytes: Uint8Array.from(bytes), version: String(version), sha256, rawSha256: bytesSha256 });
    const read = await peer.getJson(relativePath);
    expect(read).toMatchObject({ relativePath, version, sha256, contentEncoding: "base64" });
    expect([...fromBase64(read.content)]).toEqual([...bytes]);
    // Reading repairs nothing: same version, same hash.
    expect(await peer.list()).toEqual(before);
  }

  it.each(["JSON PUT", "WebSocket file_change"])("keeps its hash, version and bytes in every encoding after a %s", async (lane) => {
    const { connect030, connectPhaseC, room } = await setup();
    const [writer, old] = [await connect030("Writer"), await connect030("Old")];
    const raw = await connectPhaseC("Raw");
    const small = await connectPhaseC("Raw with a small limit", bytes.byteLength - 1);
    if (lane === "JSON PUT") {
      expect((await writer.putJson("scan.png", 0, sentText)).json()).toEqual({ ok: true, relativePath: "scan.png", version: 1, sha256 });
    } else {
      writer.send({ type: "file_change", requestId: "f", roomId: room.id, relativePath: "scan.png", baseVersion: 0, content: sentText });
      expect((await writer.waitFor("file_change_ack"))[0]).toMatchObject({ version: 1, sha256 });
    }

    const metadata = { relativePath: "scan.png", version: 1, sha256, rawSha256: bytesSha256, byteLength: bytes.byteLength };
    const [frame] = await raw.waitForFrames(1);
    expect(frame!.metadata).toMatchObject(metadata);
    expect([...frame!.bytes]).toEqual([...bytes]);
    expect((await small.waitFor("remote_file_available"))[0]).toMatchObject(metadata);
    // Live delivery passes on the submitted text, as 0.3.0 did: `sha256` is the hash of exactly that text.
    expect((await old.waitFor("remote_file_change"))[0]).toMatchObject({ relativePath: "scan.png", version: 1, sha256, content: sentText, contentEncoding: "base64" });
    for (const peer of [raw, small, old]) expect(peer.received).toHaveLength(1);
    await expectStored(raw, "scan.png", 1);
  });

  /**
   * An accepted difference: 0.3.0 delivered the rename of an inline row with the row's own text, this relay
   * encodes the bytes again. The recorded hash, the version and the bytes are the same.
   */
  it("keeps them for an inline row from before blob storage, also when a rename delivers it re-encoded", async () => {
    const { connect030, connectPhaseC, connect, owner, repo, room } = await setup();
    const old = await connect030("Old");
    const raw = await connectPhaseC("Raw");
    const small = await connectPhaseC("Raw with a small limit", bytes.byteLength - 1);
    const writer = await connect(owner.deviceToken, {});
    // Without a blob key the repository stores the text itself, as relays did before blob storage.
    repo.writeFile({ roomId: room.id, relativePath: "scan.png", baseVersion: 0, content: sentText, actorUserId: owner.user.id });
    expect(repo.readFileContent(room.id, "scan.png")).toMatchObject({ content: sentText, blobKey: null });
    await expectStored(raw, "scan.png", 1);

    const renamed = await writer.request("POST", "files/rename", { fileId: repo.getFile(room.id, "scan.png")!.id, relativePath: "renamed.png" });
    expect(renamed.statusCode).toBe(200);
    const { version } = renamed.json() as { version: number };
    const metadata = { relativePath: "renamed.png", version, sha256, rawSha256: bytesSha256 };
    const [frame] = await raw.waitForFrames(1);
    expect(frame!.metadata).toMatchObject(metadata);
    expect([...frame!.bytes]).toEqual([...bytes]);
    expect((await small.waitFor("remote_file_available"))[0]).toMatchObject(metadata);
    const [change] = await old.waitFor("remote_file_change");
    expect(change).toMatchObject({ relativePath: "renamed.png", version, sha256, content: canonicalBase64, contentEncoding: "base64" });
    expect([...fromBase64(change!.content)]).toEqual([...bytes]);
    await expectStored(raw, "renamed.png", version);
  });
});
