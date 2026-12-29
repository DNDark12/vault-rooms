import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeRawFileFrame, rawSha256, canonicalBase64Sha256, type RawFileFrameMetadata } from "@vault-rooms/protocol";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { createApp } from "../src/app.js";
import type { DevicePrincipal, RelayRepository } from "../src/db/repositories/relayRepository.js";
import { deliverBinaryRevision } from "../src/sync/binaryDelivery.js";
import { ConnectionRegistry, type SyncConnection } from "../src/sync/connectionRegistry.js";
import { injectBootstrap } from "./bootstrapHelper.js";

const apps: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
});

type Kind = "raw" | "legacy" | "pre-extended";
type Recorded = { connection: SyncConnection; sent: Array<string | Uint8Array> };

function fakeConnection(kind: Kind, principal: DevicePrincipal | null, roomId: string, rawLimit = 1_000_000, id: string = kind): Recorded {
  const sent: Array<string | Uint8Array> = [];
  const connection: SyncConnection = {
    id,
    principal,
    subscriptions: new Set([roomId]),
    capabilities: { crdt: false, presence: false, extendedBinarySync: kind !== "pre-extended", rawBinarySyncV1: kind === "raw" },
    rawBinaryMaxPayloadBytes: kind === "raw" ? rawLimit : 0,
    socket: { OPEN: 1, readyState: 1, send: (payload) => { sent.push(payload); }, close() {}, ping() {} }
  };
  return { connection, sent };
}

const bytes = Uint8Array.from([1, 2, 3, 4, 5, 6, 7]);
const principal = { deviceId: "d1", userId: "u1" } as DevicePrincipal;
const author = { userId: "u1", displayName: "Owner" };

function revision(overrides: Partial<Parameters<typeof deliverBinaryRevision>[1]> = {}): Parameters<typeof deliverBinaryRevision>[1] {
  return {
    roomId: "room_1",
    relativePath: "pic.png",
    version: 3,
    sha256: canonicalBase64Sha256(bytes),
    rawSha256: rawSha256(bytes),
    bytes,
    updatedBy: author,
    updatedAt: "2026-12-21T00:00:00.000Z",
    canReceive: () => true,
    connectionFilter: () => true,
    ...overrides
  };
}

function metadataFor(): RawFileFrameMetadata {
  const r = revision();
  return { type: "remote_file_change", roomId: r.roomId, relativePath: r.relativePath, version: r.version, sha256: r.sha256, rawSha256: r.rawSha256, byteLength: bytes.byteLength, updatedBy: author, updatedAt: r.updatedAt };
}

describe("deliverBinaryRevision", () => {
  it("sends each subscriber the encoding it negotiated and skips ineligible paths", () => {
    const registry = new ConnectionRegistry();
    const raw = fakeConnection("raw", principal, "room_1");
    const legacy = fakeConnection("legacy", principal, "room_1");
    for (const { connection } of [raw, legacy]) registry.add(connection);
    deliverBinaryRevision(registry, revision());
    expect(raw.sent).toHaveLength(1);
    const frame = decodeRawFileFrame(raw.sent[0] as Uint8Array, { maxBodyBytes: 100 });
    expect(frame).toMatchObject({ ok: true, metadata: metadataFor() });
    expect(Array.from((frame as { bytes: Uint8Array }).bytes)).toEqual(Array.from(bytes));
    expect(legacy.sent).toHaveLength(1);
    expect(JSON.parse(legacy.sent[0] as string)).toMatchObject({ type: "remote_file_change", relativePath: "pic.png", content: Buffer.from(bytes).toString("base64"), contentEncoding: "base64", sha256: revision().sha256 });
  });

  it("passes legacy-only extra fields to legacy JSON and not to frames", () => {
    const registry = new ConnectionRegistry();
    const raw = fakeConnection("raw", principal, "room_1");
    const legacy = fakeConnection("legacy", principal, "room_1");
    registry.add(raw.connection);
    registry.add(legacy.connection);
    deliverBinaryRevision(registry, revision({ extra: { crdtEpoch: 2 } }));
    expect(JSON.parse(legacy.sent[0] as string).crdtEpoch).toBe(2);
    expect((decodeRawFileFrame(raw.sent[0] as Uint8Array, { maxBodyBytes: 100 }) as { metadata: object }).metadata).not.toHaveProperty("crdtEpoch");
  });

  it("never builds base64 when only raw recipients exist", () => {
    const registry = new ConnectionRegistry();
    registry.add(fakeConnection("raw", principal, "room_1").connection);
    registry.add(fakeConnection("raw", principal, "room_1", 6, "tiny").connection);
    const input = revision();
    const spy = vi.spyOn(Buffer.prototype, "toString");
    deliverBinaryRevision(registry, input);
    expect(spy.mock.calls.filter(([encoding]) => encoding === "base64")).toHaveLength(0);
  });

  it("builds each encoding once however many recipients share it", () => {
    const registry = new ConnectionRegistry();
    for (let i = 0; i < 3; i++) registry.add(fakeConnection("legacy", principal, "room_1", 0, `l${i}`).connection);
    const input = revision();
    const spy = vi.spyOn(Buffer.prototype, "toString");
    deliverBinaryRevision(registry, input);
    expect(spy.mock.calls.filter(([encoding]) => encoding === "base64")).toHaveLength(1);
  });

  it("sends remote_file_available with every metadata field and no body when the file exceeds the limit", () => {
    const registry = new ConnectionRegistry();
    const small = fakeConnection("raw", principal, "room_1", 6);
    registry.add(small.connection);
    deliverBinaryRevision(registry, revision());
    expect(small.sent).toHaveLength(1);
    const { type: _type, ...fields } = metadataFor();
    expect(JSON.parse(small.sent[0] as string)).toEqual({ type: "remote_file_available", ...fields });
  });

  it("measures the file body, without the frame metadata, against the limit", () => {
    const registry = new ConnectionRegistry();
    const exact = fakeConnection("raw", principal, "room_1", bytes.length, "exact");
    const short = fakeConnection("raw", principal, "room_1", bytes.length - 1, "short");
    registry.add(exact.connection);
    registry.add(short.connection);
    deliverBinaryRevision(registry, revision());
    expect(exact.sent[0]).toBeInstanceOf(Uint8Array);
    expect(typeof short.sent[0]).toBe("string");
    expect(JSON.parse(short.sent[0] as string).type).toBe("remote_file_available");
  });

  it("treats a raw client that sent no limit (0) as one that takes no file content in a frame", () => {
    const registry = new ConnectionRegistry();
    const noLimit = fakeConnection("raw", principal, "room_1", 0);
    registry.add(noLimit.connection);
    deliverBinaryRevision(registry, revision());
    expect(noLimit.sent).toHaveLength(1);
    expect(JSON.parse(noLimit.sent[0] as string).type).toBe("remote_file_available");
  });

  it("delivers nothing to subscribers who cannot read the path or are filtered out", () => {
    const registry = new ConnectionRegistry();
    const denied = fakeConnection("raw", { deviceId: "d2", userId: "u2" } as DevicePrincipal, "room_1", 1_000_000, "denied");
    const old = fakeConnection("pre-extended", principal, "room_1");
    const anonymous = fakeConnection("raw", null, "room_1", 1_000_000, "anon");
    for (const { connection } of [denied, old, anonymous]) registry.add(connection);
    deliverBinaryRevision(registry, revision({
      canReceive: (p) => p.userId === "u1",
      connectionFilter: (c) => c.capabilities.extendedBinarySync
    }));
    expect(denied.sent).toEqual([]);
    expect(old.sent).toEqual([]);
    expect(anonymous.sent).toEqual([]);
  });

  it("sends an unauthorized subscriber with a too-small raw limit neither a frame nor a notice", () => {
    const registry = new ConnectionRegistry();
    const denied = fakeConnection("raw", { deviceId: "d2", userId: "u2" } as DevicePrincipal, "room_1", 6, "denied-small");
    registry.add(denied.connection);
    deliverBinaryRevision(registry, revision({ canReceive: (p) => p.userId === "u1" }));
    expect(denied.sent).toEqual([]);
  });

  it("skips the sender device and the excluded connection", () => {
    const registry = new ConnectionRegistry();
    const sender = fakeConnection("raw", principal, "room_1", 1_000_000, "sender");
    const other = fakeConnection("raw", { deviceId: "d2", userId: "u1" } as DevicePrincipal, "room_1", 1_000_000, "other");
    registry.add(sender.connection);
    registry.add(other.connection);
    deliverBinaryRevision(registry, revision({ excludeDeviceId: "d1" }));
    expect(sender.sent).toEqual([]);
    expect(other.sent).toHaveLength(1);
    deliverBinaryRevision(registry, revision({ exclude: other.connection }));
    expect(other.sent).toHaveLength(1);
    expect(sender.sent).toHaveLength(1);
  });

  it("keeps delivering when one socket throws", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const registry = new ConnectionRegistry();
    const broken = fakeConnection("raw", principal, "room_1", 1_000_000, "broken");
    broken.connection.socket.send = () => { throw new Error("boom"); };
    const healthy = fakeConnection("raw", principal, "room_1", 1_000_000, "healthy");
    registry.add(broken.connection);
    registry.add(healthy.connection);
    deliverBinaryRevision(registry, revision());
    expect(healthy.sent).toHaveLength(1);
  });

  it("rejects non-binary paths", () => {
    expect(() => deliverBinaryRevision(new ConnectionRegistry(), revision({ relativePath: "note.md" }))).toThrow(/binary/);
  });
});

describe("binary delivery at every broadcast site", () => {
  async function setup() {
    const app = await createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787" });
    apps.push(app);
    const owner = (await injectBootstrap(app, { displayName: "A", deviceName: "A laptop", teamName: "Demo" })).json();
    const headers = { authorization: `Bearer ${owner.deviceToken}` };
    const room = (await app.inject({ method: "POST", url: "/api/rooms", headers, payload: { name: "R", type: "folder", sourcePath: "R", mountName: "R", capabilities: [], crdtEnabled: false } })).json().room;
    const invite = (await app.inject({ method: "POST", url: `/api/teams/${owner.team.id}/invites`, headers, payload: { role: "member", expiresInMinutes: 60, maxUses: 1 } })).json();
    const member = (await app.inject({ method: "POST", url: "/api/join", payload: { inviteToken: invite.inviteToken, displayName: "B", deviceName: "B phone" } })).json();
    const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;
    const registry = (app as unknown as { testConnectionRegistry: ConnectionRegistry }).testConnectionRegistry;
    const ownerPrincipal = repo.authenticateDeviceToken(owner.deviceToken)!;
    const memberPrincipal = repo.authenticateDeviceToken(member.deviceToken)!;
    const raw = fakeConnection("raw", ownerPrincipal, room.id, 1_000_000, "raw");
    const legacy = fakeConnection("legacy", ownerPrincipal, room.id, 0, "legacy");
    const old = fakeConnection("pre-extended", ownerPrincipal, room.id, 0, "old");
    const stranger = fakeConnection("raw", memberPrincipal, room.id, 1_000_000, "stranger");
    for (const { connection } of [raw, legacy, old, stranger]) registry.add(connection);
    const senderPrincipal = { ...ownerPrincipal, deviceId: "other-device" } as DevicePrincipal;
    return { app, owner, headers, room, raw, legacy, old, stranger, registry, senderPrincipal, repo };
  }

  function expectEncodings(ctx: Awaited<ReturnType<typeof setup>>, path: string, payload: Uint8Array) {
    expect(ctx.raw.sent).toHaveLength(1);
    const frame = decodeRawFileFrame(ctx.raw.sent[0] as Uint8Array, { maxBodyBytes: 1_000 });
    expect(frame).toMatchObject({ ok: true, metadata: { relativePath: path, rawSha256: rawSha256(payload), sha256: canonicalBase64Sha256(payload) } });
    expect(Array.from((frame as { bytes: Uint8Array }).bytes)).toEqual(Array.from(payload));
    expect(ctx.legacy.sent).toHaveLength(1);
    expect(JSON.parse(ctx.legacy.sent[0] as string)).toMatchObject({ type: "remote_file_change", relativePath: path, content: Buffer.from(payload).toString("base64"), contentEncoding: "base64" });
    expect(ctx.old.sent).toEqual([]);
    expect(ctx.stranger.sent).toEqual([]);
  }

  const payload = Uint8Array.from([9, 8, 7, 6, 5]);

  it("sends a file of exactly the default limit to a raw client as one frame", { timeout: 30_000 }, async () => {
    const { app, headers, room } = await setup();
    const address = await app.listen({ host: "127.0.0.1", port: 0 }).then(() => app.server.address() as AddressInfo);
    const invite = (await app.inject({ method: "POST", url: `/api/rooms/${room.id}/invites`, headers, payload: { preset: "reader" } })).json();
    const reader = (await app.inject({ method: "POST", url: "/api/join", payload: { inviteToken: invite.inviteToken, displayName: "C", deviceName: "C laptop" } })).json();
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/sync`);
    const received: Array<string | Buffer> = [];
    socket.on("message", (data, isBinary) => received.push(isBinary ? (data as Buffer) : data.toString()));
    const ofType = (type: string) => received.filter((message) => typeof message === "string" && JSON.parse(message).type === type);
    await new Promise<void>((resolve) => socket.once("open", () => resolve()));
    // What the plugin advertises: far above the relay's own limit, which then decides.
    socket.send(JSON.stringify({ type: "hello", requestId: "h", token: reader.deviceToken, client: { kind: "obsidian-plugin", version: "0.3.0", deviceName: "C" }, capabilities: { extendedBinarySync: true, rawBinarySyncV1: true }, rawBinaryMaxPayloadBytes: 104_792_064 }));
    await vi.waitFor(() => expect(ofType("hello_ok")).toHaveLength(1));
    expect(JSON.parse(ofType("hello_ok")[0] as string).capabilities.maxFileBytes).toBe(5_242_880);
    socket.send(JSON.stringify({ type: "subscribe_room", requestId: "s", roomId: room.id }));
    await vi.waitFor(() => expect(ofType("room_snapshot")).toHaveLength(1));

    const file = Buffer.alloc(5_242_880, 7);
    const response = await app.inject({ method: "PUT", url: `/api/rooms/${room.id}/files/raw?path=photo.png&baseVersion=0`, headers: { ...headers, "content-type": "application/octet-stream" }, payload: file });
    expect(response.statusCode).toBe(200);
    await vi.waitFor(() => expect(received.length).toBe(3), { timeout: 10_000 });
    expect(ofType("remote_file_available")).toEqual([]);
    const frame = decodeRawFileFrame(new Uint8Array(received[2] as Buffer), { maxBodyBytes: 5_242_880 });
    expect(frame).toMatchObject({ ok: true, metadata: { relativePath: "photo.png", byteLength: 5_242_880 } });
    expect(Buffer.compare((frame as { bytes: Uint8Array }).bytes, file)).toBe(0);
    socket.terminate();
  });

  it("stores and delivers a WebSocket file_change of exactly 5 MiB and refuses one byte more", { timeout: 30_000 }, async () => {
    const { app, owner, headers, room, repo } = await setup();
    const address = await app.listen({ host: "127.0.0.1", port: 0 }).then(() => app.server.address() as AddressInfo);
    const invite = (await app.inject({ method: "POST", url: `/api/rooms/${room.id}/invites`, headers, payload: { preset: "reader" } })).json();
    const reader = (await app.inject({ method: "POST", url: "/api/join", payload: { inviteToken: invite.inviteToken, displayName: "C", deviceName: "C laptop" } })).json();
    const connect = async (token: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/sync`);
      const messages: any[] = [];
      socket.on("message", (data, isBinary) => messages.push(isBinary ? { type: "frame", data } : JSON.parse(data.toString())));
      const closed: number[] = [];
      socket.on("close", (code) => closed.push(code));
      await new Promise<void>((resolve) => socket.once("open", () => resolve()));
      const ofType = (type: string) => messages.filter((message) => message.type === type);
      socket.send(JSON.stringify({ type: "hello", requestId: "h", token, client: { kind: "obsidian-plugin", version: "0.3.0", deviceName: "D" }, capabilities: { extendedBinarySync: true, rawBinarySyncV1: true }, rawBinaryMaxPayloadBytes: 104_792_064 }));
      await vi.waitFor(() => expect(ofType("hello_ok")).toHaveLength(1));
      socket.send(JSON.stringify({ type: "subscribe_room", requestId: "s", roomId: room.id }));
      await vi.waitFor(() => expect(ofType("room_snapshot")).toHaveLength(1));
      return { socket, ofType, closed };
    };
    const writer = await connect(owner.deviceToken);
    const peer = await connect(reader.deviceToken);
    const change = (requestId: string, relativePath: string, bytes: Buffer) =>
      writer.socket.send(JSON.stringify({ type: "file_change", requestId, roomId: room.id, relativePath, baseVersion: 0, content: bytes.toString("base64") }));

    const file = Buffer.alloc(5_242_880, 7);
    change("fits", "photo.png", file);
    await vi.waitFor(() => expect(writer.ofType("file_change_ack")).toHaveLength(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(peer.ofType("frame")).toHaveLength(1), { timeout: 10_000 });
    const frame = decodeRawFileFrame(new Uint8Array(peer.ofType("frame")[0].data), { maxBodyBytes: 5_242_880 });
    expect(frame).toMatchObject({ ok: true, metadata: { relativePath: "photo.png", sha256: canonicalBase64Sha256(file) } });
    expect(Buffer.compare((frame as { bytes: Uint8Array }).bytes, file)).toBe(0);

    change("over", "bigger.png", Buffer.alloc(5_242_881, 7));
    await vi.waitFor(() => expect(writer.ofType("file_change_rejected")).toHaveLength(1), { timeout: 10_000 });
    expect(writer.ofType("file_change_rejected")[0]).toEqual({ type: "file_change_rejected", requestId: "over", code: "FILE_TOO_LARGE", message: "This file is larger than this server accepts (limit 5 MB)." });
    expect(repo.getFile(room.id, "bigger.png")).toBeFalsy();
    expect(peer.ofType("frame")).toHaveLength(1);
    expect(writer.closed).toEqual([]);
    writer.socket.terminate();
    peer.socket.terminate();
  });

  it("raw PUT", async () => {
    const ctx = await setup();
    const res = await ctx.app.inject({ method: "PUT", url: `/api/rooms/${ctx.room.id}/files/raw?path=attachment.docx&baseVersion=0`, headers: { ...ctx.headers, "content-type": "application/octet-stream" }, payload: Buffer.from(payload) });
    expect(res.statusCode).toBe(200);
    // The writer's own device is excluded; the fake connections share the owner principal, so use another device.
    expect(ctx.raw.sent).toHaveLength(0);
    ctx.raw.connection.principal = ctx.senderPrincipal;
    ctx.legacy.connection.principal = ctx.senderPrincipal;
    ctx.old.connection.principal = ctx.senderPrincipal;
    const second = await ctx.app.inject({ method: "PUT", url: `/api/rooms/${ctx.room.id}/files/raw?path=attachment.docx&baseVersion=1`, headers: { ...ctx.headers, "content-type": "application/octet-stream" }, payload: Buffer.from(payload) });
    expect(second.statusCode).toBe(200);
    expectEncodings(ctx, "attachment.docx", payload);
  });

  it("JSON PUT", async () => {
    const ctx = await setup();
    for (const r of [ctx.raw, ctx.legacy, ctx.old]) r.connection.principal = ctx.senderPrincipal;
    const res = await ctx.app.inject({ method: "PUT", url: `/api/rooms/${ctx.room.id}/files/content`, headers: ctx.headers, payload: { relativePath: "attachment.docx", baseVersion: 0, content: Buffer.from(payload).toString("base64") } });
    expect(res.statusCode).toBe(200);
    expectEncodings(ctx, "attachment.docx", payload);
  });

  it("rename broadcast", async () => {
    const ctx = await setup();
    for (const r of [ctx.raw, ctx.legacy, ctx.old]) r.connection.principal = ctx.senderPrincipal;
    await ctx.app.inject({ method: "PUT", url: `/api/rooms/${ctx.room.id}/files/content`, headers: ctx.headers, payload: { relativePath: "attachment.docx", baseVersion: 0, content: Buffer.from(payload).toString("base64") } });
    for (const r of [ctx.raw, ctx.legacy, ctx.old, ctx.stranger]) r.sent.length = 0;
    const fileId = ctx.repo.getFile(ctx.room.id, "attachment.docx")!.id;
    const res = await ctx.app.inject({ method: "POST", url: `/api/rooms/${ctx.room.id}/files/rename`, headers: ctx.headers, payload: { fileId, relativePath: "renamed.docx" } });
    expect(res.statusCode).toBe(200);
    const frames = ctx.raw.sent.filter((m): m is Uint8Array => m instanceof Uint8Array);
    expect(frames).toHaveLength(1);
    expect(decodeRawFileFrame(frames[0]!, { maxBodyBytes: 1_000 })).toMatchObject({ ok: true, metadata: { relativePath: "renamed.docx" } });
    const legacyChanges = ctx.legacy.sent.map((m) => JSON.parse(m as string)).filter((m) => m.type === "remote_file_change");
    expect(legacyChanges).toEqual([expect.objectContaining({ relativePath: "renamed.docx", contentEncoding: "base64", content: Buffer.from(payload).toString("base64") })]);
    expect(ctx.old.sent).toEqual([]);
  });

  it("WebSocket file_change excludes only the writer's connection", async () => {
    const ctx = await setup();
    await ctx.app.ready();
    const socket = await ctx.app.injectWS("/sync");
    const received: string[] = [];
    socket.on("message", (raw) => received.push(raw.toString()));
    const waitFor = async (type: string) => vi.waitFor(() => expect(received.some((m) => JSON.parse(m).type === type)).toBe(true));
    socket.send(JSON.stringify({ type: "hello", requestId: "h", token: ctx.owner.deviceToken, client: { kind: "obsidian-plugin", version: "0.3.0", deviceName: "W" }, capabilities: { extendedBinarySync: true } }));
    await waitFor("hello_ok");
    socket.send(JSON.stringify({ type: "subscribe_room", requestId: "s", roomId: ctx.room.id }));
    await waitFor("room_snapshot");
    socket.send(JSON.stringify({ type: "file_change", requestId: "f", roomId: ctx.room.id, relativePath: "attachment.docx", baseVersion: 0, content: Buffer.from(payload).toString("base64") }));
    await waitFor("file_change_ack");
    expectEncodings(ctx, "attachment.docx", payload);
    expect(received.some((m) => JSON.parse(m).type === "remote_file_change")).toBe(false);
    socket.close();
  });
});
