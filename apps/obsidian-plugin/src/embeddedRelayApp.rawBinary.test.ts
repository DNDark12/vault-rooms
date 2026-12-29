import { createServer } from "node:net";
import { canonicalBase64Sha256, decodeRawFileFrame, rawSha256 } from "@vault-rooms/protocol";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppWithDb } from "vault-rooms-relay/app-core";
import { openSqlJsDb } from "../../relay-server/src/db/sqlJsAdapter.js";
import { createEmbeddedRelayApp } from "./embeddedRelayApp.js";

(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

type Runtime = { baseUrl: string; pin: string; close(): Promise<void> };
const runtimes: Runtime[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function startEmbedded(maxFileBytes: number): Promise<Runtime> {
  for (let attempt = 1; ; attempt += 1) {
    const db = await openSqlJsDb(":memory:");
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const app = await createEmbeddedRelayApp(db, { publicUrl: baseUrl, maxFileBytes });
    try {
      await app.listen({ host: "127.0.0.1", port });
      return { baseUrl, pin: app.bootstrapPin, close: () => app.close() };
    } catch (error) {
      await app.close();
      // Another worker can claim the probe's port before the relay binds it.
      if (attempt === 3 || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
}

async function startStandalone(maxFileBytes: number): Promise<Runtime> {
  const db = await openSqlJsDb(":memory:");
  const app = await createAppWithDb(db, { maxFileBytes });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  return { baseUrl: `http://127.0.0.1:${address.port}`, pin: (app as unknown as { bootstrapPin: string }).bootstrapPin, close: () => app.close() };
}

async function start(kind: "standalone" | "embedded", maxFileBytes: number): Promise<Runtime> {
  const runtime = kind === "embedded" ? await startEmbedded(maxFileBytes) : await startStandalone(maxFileBytes);
  runtimes.push(runtime);
  return runtime;
}

async function json(response: Response): Promise<any> {
  return response.json();
}

async function setup(kind: "standalone" | "embedded", maxFileBytes = 5 * 1024 * 1024) {
  const runtime = await start(kind, maxFileBytes);
  const base = runtime.baseUrl;
  const owner = await json(await fetch(`${base}/api/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "A", deviceName: "A laptop", teamName: "Demo", pin: runtime.pin })
  }));
  const auth = { authorization: `Bearer ${owner.deviceToken}` };
  const room = (await json(await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ name: "Raw", type: "folder", sourcePath: "Raw", mountName: "Raw", capabilities: [], crdtEnabled: false })
  }))).room as { id: string };
  const rawUrl = (path: string, query = "") => `${base}/api/rooms/${room.id}/files/raw?path=${encodeURIComponent(path)}${query}`;
  const put = (path: string, bytes: Uint8Array<ArrayBuffer>, baseVersion: number, headers: Record<string, string> = auth) =>
    fetch(rawUrl(path, `&baseVersion=${baseVersion}`), { method: "PUT", headers: { ...headers, "content-type": "application/octet-stream" }, body: bytes });
  const putJson = (path: string, bytes: Uint8Array, baseVersion: number, headers: Record<string, string> = auth) =>
    fetch(`${base}/api/rooms/${room.id}/files/content`, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ relativePath: path, baseVersion, content: Buffer.from(bytes).toString("base64") })
    });
  const list = async () => json(await fetch(`${base}/api/rooms/${room.id}/files?capabilities=extendedBinarySync`, { headers: auth }));
  const join = async (path: string, body: unknown) => {
    const invite = await json(await fetch(`${base}${path}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) }));
    const joined = await json(await fetch(`${base}/api/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inviteToken: invite.inviteToken, displayName: "X", deviceName: "X laptop" })
    }));
    return { authorization: `Bearer ${joined.deviceToken}` };
  };
  return { owner, auth, room, rawUrl, put, putJson, list, join, teamId: owner.team.id as string };
}

describe.each(["standalone", "embedded"] as const)("revision-bound raw binary HTTP - %s", (kind) => {
  it("advertises rawBinarySyncV1 on the file list", async () => {
    const { list } = await setup(kind);
    expect((await list()).capabilities).toEqual({ rawBinarySyncV1: true });
  });

  it("returns the exact revision with digest headers and refuses a stale ifVersion", async () => {
    const { auth, rawUrl, put, list } = await setup(kind);
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect((await put("a.bin", bytes, 0)).status).toBe(200);
    const listed = (await list()).files.find((file: { relativePath: string }) => file.relativePath === "a.bin");

    const get = await fetch(rawUrl("a.bin", "&ifVersion=1"), { headers: auth });
    expect(get.status).toBe(200);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes);
    expect(get.headers.get("x-vault-rooms-version")).toBe("1");
    expect(get.headers.get("x-vault-rooms-sha256")).toBe(listed.sha256);
    expect(get.headers.get("x-vault-rooms-raw-sha256")).toBe(rawSha256(bytes));

    const stale = await fetch(rawUrl("a.bin", "&ifVersion=7"), { headers: auth });
    expect(stale.status).toBe(409);
    expect((await json(stale)).error).toMatchObject({ code: "VERSION_CONFLICT", details: { serverVersion: 1, serverSha256: listed.sha256 } });
    expect(stale.headers.get("x-vault-rooms-version")).toBeNull();

    const unbound = await fetch(rawUrl("a.bin"), { headers: auth });
    expect(unbound.status).toBe(200);
    expect(unbound.headers.get("x-vault-rooms-raw-sha256")).toBe(rawSha256(bytes));
  });

  it("answers a reader without file:read with the existing 403 and no bytes or headers", async () => {
    const { rawUrl, put, join, teamId } = await setup(kind);
    await put("a.bin", new Uint8Array([1]), 0);
    const outsider = await join(`/api/teams/${teamId}/invites`, { role: "member", expiresInMinutes: 60, maxUses: 1 });
    const denied = await fetch(rawUrl("a.bin", "&ifVersion=1"), { headers: outsider });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("x-vault-rooms-version")).toBeNull();
    expect(denied.headers.get("x-vault-rooms-raw-sha256")).toBeNull();
    expect((await json(denied)).error.details).toBeUndefined();
  });

  it("syncs an empty binary file over raw PUT", async () => {
    const { auth, rawUrl, put } = await setup(kind);
    const created = await put("empty.bin", new Uint8Array(0), 0);
    expect(created.status).toBe(200);
    expect((await json(created)).sha256).toBe(canonicalBase64Sha256(new Uint8Array()));
    const get = await fetch(rawUrl("empty.bin", "&ifVersion=1"), { headers: auth });
    expect(get.status).toBe(200);
    expect((await get.arrayBuffer()).byteLength).toBe(0);
    expect(get.headers.get("x-vault-rooms-sha256")).toBe(canonicalBase64Sha256(new Uint8Array()));
  });

  it("accepts a 5 MiB raw PUT and refuses one byte more with nothing stored", { timeout: 30_000 }, async () => {
    const { put, list } = await setup(kind);
    expect((await put("big.bin", new Uint8Array(5_242_880).fill(7), 0)).status).toBe(200);
    // The server may refuse and close before the client finishes writing 5 MiB; that reset is a
    // legitimate refusal. The deterministic 413 body check lives in file-api-flow.test.ts.
    const tooBig = await put("bigger.bin", new Uint8Array(5_242_881).fill(7), 0).catch(() => null);
    if (tooBig) {
      expect(tooBig.status).toBe(413);
      expect((await json(tooBig)).error.code).toBe("FILE_TOO_LARGE");
    }
    expect((await list()).files.map((file: { relativePath: string }) => file.relativePath)).toEqual(["big.bin"]);
  });

  it("stores and delivers a JSON PUT of exactly 5 MiB and refuses one byte more", { timeout: 30_000 }, async () => {
    const { putJson, join, room, list } = await setup(kind);
    const reader = await join(`/api/rooms/${room.id}/invites`, { preset: "reader" });
    const runtime = runtimes[runtimes.length - 1]!;
    const socket = new WebSocket(`${runtime.baseUrl.replace("http", "ws")}/sync`);
    const messages: any[] = [];
    socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve) => socket.once("open", () => resolve()));
    const ofType = (type: string) => messages.filter((message) => message.type === type);
    socket.send(JSON.stringify({ type: "hello", requestId: "h", token: reader.authorization.replace("Bearer ", ""), client: { kind: "obsidian-plugin", version: "0.3.0", deviceName: "R" }, capabilities: { extendedBinarySync: true } }));
    await vi.waitFor(() => expect(ofType("hello_ok")).toHaveLength(1));
    socket.send(JSON.stringify({ type: "subscribe_room", requestId: "s", roomId: room.id }));
    await vi.waitFor(() => expect(ofType("room_snapshot")).toHaveLength(1));

    const bytes = new Uint8Array(5_242_880).fill(7);
    const stored = await putJson("big.bin", bytes, 0);
    expect(stored.status).toBe(200);
    expect((await json(stored)).sha256).toBe(canonicalBase64Sha256(bytes));
    await vi.waitFor(() => expect(ofType("remote_file_change")).toHaveLength(1), { timeout: 4000 });
    expect(Buffer.compare(Buffer.from(ofType("remote_file_change")[0].content, "base64"), bytes)).toBe(0);

    const tooBig = await putJson("bigger.bin", new Uint8Array(5_242_881).fill(7), 0);
    expect(tooBig.status).toBe(413);
    expect((await json(tooBig)).error).toEqual({ code: "FILE_TOO_LARGE", message: "This file is larger than this server accepts (limit 5 MB)." });
    expect((await list()).files.map((file: { relativePath: string }) => file.relativePath)).toEqual(["big.bin"]);
    expect(ofType("remote_file_change")).toHaveLength(1);
    socket.close();
  });

  it("reports a stale raw PUT conflict with metadata only", async () => {
    const { put } = await setup(kind);
    await put("c.bin", new Uint8Array([1, 2, 3]), 0);
    await put("c.bin", new Uint8Array([4, 5, 6]), 1);
    const stale = await put("c.bin", new Uint8Array([9]), 1);
    expect(stale.status).toBe(409);
    const details = (await json(stale)).error.details;
    expect(details).toMatchObject({ serverVersion: 2, serverSha256: canonicalBase64Sha256(new Uint8Array([4, 5, 6])) });
    expect(details.serverContent).toBeUndefined();
  });

  it("stores the same version metadata for raw and JSON PUT of the same bytes", async () => {
    const { put, putJson } = await setup(kind);
    const bytes = new Uint8Array([5, 4, 3, 2, 1, 0]);
    const raw = await json(await put("r.bin", bytes, 0));
    const viaJson = await json(await putJson("j.bin", bytes, 0));
    expect(raw).toMatchObject({ ok: true, version: viaJson.version, sha256: viaJson.sha256 });
  });

  it("gives raw and JSON PUT the same codes for blocked types, path collisions and denied roles", async () => {
    const { put, putJson, join, room } = await setup(kind);
    const bytes = new Uint8Array([1, 2, 3]);
    const outcome = async (response: Response) => (response.status === 200 ? "ok" : `${response.status} ${(await json(response)).error.code}`);
    const both = async (path: string, headers?: Record<string, string>, baseVersion = 0) =>
      [await outcome(await put(path, bytes, baseVersion, headers)), await outcome(await putJson(path, bytes, baseVersion, headers))];

    const blocked = await both("run.exe");
    expect(blocked[0]).toBe(blocked[1]);
    expect(blocked[0]).not.toBe("ok");

    await put("Case.bin", bytes, 0);
    const collision = await both("case.bin");
    expect(collision[0]).toBe(collision[1]);
    expect(collision[0]).not.toBe("ok");

    const reader = await join(`/api/rooms/${room.id}/invites`, { preset: "reader" });
    const denied = await both("denied.bin", reader, 1);
    expect(denied).toEqual(["403 PERMISSION_DENIED", "403 PERMISSION_DENIED"]);
  });

  it("delivers a binary revision to a raw WebSocket client as one frame, and a notice when it exceeds the limit", async () => {
    const { put, join, room } = await setup(kind);
    const reader = await join(`/api/rooms/${room.id}/invites`, { preset: "reader" });
    const runtime = runtimes[runtimes.length - 1]!;
    const connect = async (rawBinaryMaxPayloadBytes: number) => {
      const socket = new WebSocket(`${runtime.baseUrl.replace("http", "ws")}/sync`);
      const messages: Array<string | Buffer> = [];
      socket.on("message", (data, isBinary) => messages.push(isBinary ? (data as Buffer) : data.toString()));
      await new Promise<void>((resolve) => socket.once("open", () => resolve()));
      const waitFor = (type: string) => vi.waitFor(() => expect(messages.some((m) => typeof m === "string" && JSON.parse(m).type === type)).toBe(true));
      socket.send(JSON.stringify({ type: "hello", requestId: "h", token: reader.authorization.replace("Bearer ", ""), client: { kind: "obsidian-plugin", version: "0.3.0", deviceName: "R" }, capabilities: { extendedBinarySync: true, rawBinarySyncV1: true }, rawBinaryMaxPayloadBytes }));
      await waitFor("hello_ok");
      socket.send(JSON.stringify({ type: "subscribe_room", requestId: "s", roomId: room.id }));
      await waitFor("room_snapshot");
      return { socket, messages };
    };
    const roomy = await connect(1_000_000);
    const tiny = await connect(4);
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect((await put("live.bin", bytes, 0)).status).toBe(200);
    await vi.waitFor(() => expect(roomy.messages.some((m) => typeof m !== "string")).toBe(true));
    const frame = roomy.messages.find((m): m is Buffer => typeof m !== "string")!;
    const decoded = decodeRawFileFrame(new Uint8Array(frame), { maxBodyBytes: 1_000 });
    expect(decoded).toMatchObject({ ok: true, metadata: { relativePath: "live.bin", version: 1, rawSha256: rawSha256(bytes) } });
    expect(Array.from((decoded as { bytes: Uint8Array }).bytes)).toEqual(Array.from(bytes));
    await vi.waitFor(() => expect(tiny.messages.some((m) => typeof m === "string" && JSON.parse(m).type === "remote_file_available")).toBe(true));
    expect(tiny.messages.some((m) => typeof m !== "string")).toBe(false);
    roomy.socket.close();
    tiny.socket.close();
  });
});
