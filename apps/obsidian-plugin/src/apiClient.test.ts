import { afterEach, describe, expect, it, vi } from "vitest";
import { requestUrl } from "obsidian";
import { RawVersionConflictError, RelayApiClient, requestUrlWithTimeout } from "./apiClient.js";
import { pinnedRawRequest, pinnedRequest, type PinnedServerInfo } from "./pinnedTransport.js";
import { RawBinaryCapability } from "./rawBinaryCapability.js";

vi.mock("./pinnedTransport.js", () => ({
  pinnedRequest: vi.fn(),
  pinnedRawRequest: vi.fn()
}));

vi.stubGlobal("window", { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout });

describe("RelayApiClient.request", () => {
  afterEach(() => {
    vi.mocked(requestUrl).mockReset();
  });

  it("throws a clean error instead of a raw SyntaxError when the response body is not JSON", async () => {
    // Simulates a network-level proxy, empty response, or truncated body in front of (or from) the
    // relay - response.json() throws a raw SyntaxError for this, which used to bypass
    // onUnauthorized/toRelayError entirely instead of surfacing a clear, actionable error.
    const response = {
      status: 502,
      get json() {
        throw new SyntaxError("Unexpected end of JSON input");
      }
    };
    vi.mocked(requestUrl).mockResolvedValue(response as Awaited<ReturnType<typeof requestUrl>>);

    const onUnauthorized = vi.fn();
    const client = new RelayApiClient("https://relay.example", "token", onUnauthorized);

    await expect(client.listRooms()).rejects.toThrow("Unexpected non-JSON response from relay");
    await expect(client.listRooms()).rejects.not.toBeInstanceOf(SyntaxError);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("still parses a valid JSON error envelope and routes UNAUTHORIZED through onUnauthorized", async () => {
    const response = {
      status: 401,
      json: { error: { code: "UNAUTHORIZED", message: "Token no longer valid" } }
    };
    vi.mocked(requestUrl).mockResolvedValue(response as Awaited<ReturnType<typeof requestUrl>>);

    const onUnauthorized = vi.fn();
    const client = new RelayApiClient("https://relay.example", "token", onUnauthorized);

    await expect(client.listRooms()).rejects.toThrow("Token no longer valid");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("returns the parsed JSON body on success", async () => {
    const response = {
      status: 200,
      json: { rooms: [] }
    };
    vi.mocked(requestUrl).mockResolvedValue(response as Awaited<ReturnType<typeof requestUrl>>);

    const client = new RelayApiClient("https://relay.example", "token");
    await expect(client.listRooms()).resolves.toEqual({ rooms: [] });
  });

  it("advertises portable path handling alongside extended binary sync on file reads", async () => {
    const files = [{ relativePath: "Note.md", version: 3, sha256: "hash", deleted: false, fileId: "file_1", pathCollision: true }];
    vi.mocked(requestUrl).mockResolvedValue({ status: 200, json: { files } } as Awaited<ReturnType<typeof requestUrl>>);
    const client = new RelayApiClient("https://relay.example", "token");

    await expect(client.listFiles("room")).resolves.toEqual({ files });
    await client.readFile("room", "Note.md");

    for (const [request] of vi.mocked(requestUrl).mock.calls) {
      const url = new URL(typeof request === "string" ? request : request.url);
      expect(url.searchParams.get("capabilities")?.split(",")).toEqual(["extendedBinarySync", "portablePaths"]);
    }
  });

  it("lists owner collision groups using the authenticated room endpoint", async () => {
    const groups = [{ pathKey: "note.md", files: [
      { fileId: "file_1", relativePath: "Note.md", version: 3, crdtEpoch: 2 },
      { fileId: "file_2", relativePath: "note.md", version: 5, crdtEpoch: 1 }
    ] }];
    vi.mocked(requestUrl).mockResolvedValue({ status: 200, json: { groups } } as Awaited<ReturnType<typeof requestUrl>>);
    const client = new RelayApiClient("https://relay.example", "token");

    await expect(client.listPathCollisions("room")).resolves.toEqual({ groups });
    expect(requestUrl).toHaveBeenCalledWith(expect.objectContaining({
      url: "https://relay.example/api/rooms/room/path-collisions",
      method: "GET",
      headers: { authorization: "Bearer token" }
    }));
  });

  it("renames by stable file ID while retaining the owner's chosen spelling", async () => {
    const input = { fileId: "file_2", relativePath: "Notes/Cafe\u0301 Recovery.md" };
    const result = { ok: true, fileId: input.fileId, oldRelativePath: "note.md", relativePath: input.relativePath, version: 6, epoch: 1 };
    vi.mocked(requestUrl).mockResolvedValue({ status: 200, json: result } as Awaited<ReturnType<typeof requestUrl>>);
    const client = new RelayApiClient("https://relay.example", "token");

    await expect(client.renameRoomFile("room", input)).resolves.toEqual(result);
    expect(requestUrl).toHaveBeenCalledWith(expect.objectContaining({
      url: "https://relay.example/api/rooms/room/files/rename",
      method: "POST",
      body: JSON.stringify(input),
      headers: { authorization: "Bearer token", "content-type": "application/json" }
    }));
  });

  it("wraps non-Error requestUrl rejections in an Error", async () => {
    vi.mocked(requestUrl).mockRejectedValue("network failed");

    await expect(requestUrlWithTimeout({ url: "https://relay.example/health", throw: false }, 3_000)).rejects.toThrow("network failed");
    await expect(requestUrlWithTimeout({ url: "https://relay.example/health", throw: false }, 3_000)).rejects.toBeInstanceOf(Error);
  });
});

describe("RelayApiClient pinned material", () => {
  afterEach(() => {
    vi.mocked(requestUrl).mockReset();
    vi.mocked(pinnedRequest).mockReset();
  });

  it("resolves the pinned identity per request, so a rotation applied elsewhere reaches a long-lived client", async () => {
    // The regression this guards: a client that outlives one request (VaultSyncEngine's) snapshotted
    // its pin at construction, so every request after an applied identity rotation kept presenting
    // the superseded certificate and failed the TLS handshake for good.
    const saved: PinnedServerInfo = {
      tlsName: "srv-1.vault-rooms.internal",
      identityCertificateDer: "cert-superseded",
      pinnedIdentitySpkiSha256: "pin-superseded"
    };
    vi.mocked(pinnedRequest).mockResolvedValue({ status: 200, text: "{}", json: { rooms: [] } });
    const client = new RelayApiClient("https://relay.example", "token", undefined, () => saved);

    await client.listRooms();
    expect(vi.mocked(pinnedRequest).mock.calls[0]?.[0]).toMatchObject({ identityCertificateDer: "cert-superseded" });

    saved.identityCertificateDer = "cert-current";
    saved.pinnedIdentitySpkiSha256 = "pin-current";
    await client.listRooms();

    expect(vi.mocked(pinnedRequest).mock.calls[1]?.[0]).toMatchObject({
      identityCertificateDer: "cert-current",
      pinnedIdentitySpkiSha256: "pin-current"
    });
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it("routes through requestUrl when the resolver reports no pinned material", async () => {
    // A resolver is always truthy - reading it without calling it would push an unpinned server
    // into the pinned transport with undefined material.
    vi.mocked(requestUrl).mockResolvedValue({ status: 200, json: { rooms: [] } } as Awaited<ReturnType<typeof requestUrl>>);
    const client = new RelayApiClient("https://relay.example", "token", undefined, () => undefined);

    await expect(client.listRooms()).resolves.toEqual({ rooms: [] });
    expect(pinnedRequest).not.toHaveBeenCalled();
    expect(requestUrl).toHaveBeenCalledTimes(1);
  });
});

describe("RelayApiClient raw revision HTTP", () => {
  const bytes = new Uint8Array([0, 1, 2, 255]);
  const pin: PinnedServerInfo = { tlsName: "srv.vault-rooms.internal", identityCertificateDer: "cert", pinnedIdentitySpkiSha256: "pin" };
  const hex = async (data: Uint8Array) =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource)), (b) => b.toString(16).padStart(2, "0")).join("");
  const B64_SHA = "a".repeat(64);
  const ab = (data: Uint8Array) => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  const throwingJson = () => {
    throw new SyntaxError("binary body is not JSON");
  };

  type Transport = "requestUrl" | "pinned";
  type Reply = { status: number; headers?: Record<string, string>; body?: Uint8Array; json?: unknown };
  function reply(transport: Transport, r: Reply) {
    const response = { status: r.status, headers: r.headers ?? {}, arrayBuffer: ab(r.body ?? new Uint8Array()), text: "" };
    // Defined lazily like the real transports: reading `json` of a binary body throws.
    Object.defineProperty(response, "json", { get: () => (r.json !== undefined ? r.json : throwingJson()) });
    if (transport === "pinned") vi.mocked(pinnedRawRequest).mockResolvedValue(response as never);
    else vi.mocked(requestUrl).mockResolvedValue(response as never);
  }
  function makeClient(transport: Transport) {
    return new RelayApiClient("https://relay.example", "token", undefined, transport === "pinned" ? pin : undefined);
  }
  async function okHeaders(version: number, data = bytes, sha = B64_SHA) {
    return { "x-vault-rooms-version": String(version), "x-vault-rooms-sha256": sha, "x-vault-rooms-raw-sha256": await hex(data) };
  }

  afterEach(() => {
    vi.mocked(requestUrl).mockReset();
    vi.mocked(pinnedRawRequest).mockReset();
  });

  it("offers the raw adapter only to clients that track the server's capability", async () => {
    expect(makeClient("requestUrl").rawBinary).toBeUndefined();
    const capability = new RawBinaryCapability("server_1");
    const { rawBinary } = new RelayApiClient("https://relay.example", "token", undefined, undefined, undefined, undefined, capability);
    expect(rawBinary?.capability).toBe(capability);
    reply("requestUrl", { status: 200, headers: await okHeaders(4), body: bytes });
    expect(await rawBinary?.readFileRawRevision("room", "image.bin", 4)).toMatchObject({ kind: "ok", version: 4 });
    reply("requestUrl", { status: 200, json: { ok: true, relativePath: "image.bin", version: 5, sha256: "h" } });
    expect(await rawBinary?.writeFileRawBytes("room", "image.bin", 4, bytes)).toMatchObject({ version: 5 });
    reply("requestUrl", { status: 200, json: { files: [], capabilities: { rawBinarySyncV1: true } } });
    await rawBinary?.listFiles("room");
    expect(capability.httpEnabled(capability.generation())).toBe(true);
  });

  describe.each<Transport>(["requestUrl", "pinned"])("over %s", (transport) => {
    const sent = () =>
      transport === "pinned" ? vi.mocked(pinnedRawRequest).mock.calls[0]?.[1] : vi.mocked(requestUrl).mock.calls[0]?.[0];

    it("returns ok for a revision-bound read and never parses the body as JSON", async () => {
      reply(transport, { status: 200, headers: await okHeaders(4), body: bytes });
      const result = await makeClient(transport).readFileRawRevision("room 1", "image a.bin", 4);
      expect(result).toEqual({ kind: "ok", bytes, version: 4, sha256: B64_SHA, rawSha256: await hex(bytes) });
      expect(sent()).toMatchObject({
        url: "https://relay.example/api/rooms/room 1/files/raw?path=image%20a.bin&ifVersion=4",
        method: "GET"
      });
    });

    it("round-trips a zero-byte body", async () => {
      const empty = new Uint8Array();
      reply(transport, { status: 200, headers: await okHeaders(1, empty), body: empty });
      const result = await makeClient(transport).readFileRawRevision("room", "empty.bin", 1);
      expect(result).toMatchObject({ kind: "ok", version: 1 });
      expect((result as { bytes: Uint8Array }).bytes.byteLength).toBe(0);
    });

    it("matches response headers case-insensitively", async () => {
      const h = await okHeaders(2);
      reply(transport, {
        status: 200,
        headers: { "X-Vault-Rooms-Version": h["x-vault-rooms-version"], "X-Vault-Rooms-Sha256": B64_SHA, "X-Vault-Rooms-Raw-Sha256": h["x-vault-rooms-raw-sha256"] },
        body: bytes
      });
      await expect(makeClient(transport).readFileRawRevision("room", "a.bin", 2)).resolves.toMatchObject({ kind: "ok" });
    });

    it("maps a 409 VERSION_CONFLICT to a conflict result", async () => {
      reply(transport, {
        status: 409,
        json: { error: { code: "VERSION_CONFLICT", message: "changed", details: { serverVersion: 7, serverSha256: "s" } } }
      });
      await expect(makeClient(transport).readFileRawRevision("room", "a.bin", 4)).resolves.toEqual({
        kind: "conflict",
        serverVersion: 7,
        serverSha256: "s"
      });
    });

    it("returns not_phase_c for a 200 without the raw digest header", async () => {
      reply(transport, { status: 200, headers: { "x-vault-rooms-version": "4", "x-vault-rooms-sha256": B64_SHA }, body: bytes });
      await expect(makeClient(transport).readFileRawRevision("room", "a.bin", 4)).resolves.toEqual({ kind: "not_phase_c" });
    });

    it("returns invalid when the version header is not ifVersion", async () => {
      reply(transport, { status: 200, headers: await okHeaders(5), body: bytes });
      await expect(makeClient(transport).readFileRawRevision("room", "a.bin", 4)).resolves.toEqual({ kind: "invalid" });
    });

    it("returns invalid for malformed hex and for a digest that does not match the bytes", async () => {
      const h = await okHeaders(4);
      reply(transport, { status: 200, headers: { ...h, "x-vault-rooms-raw-sha256": "XYZ" }, body: bytes });
      await expect(makeClient(transport).readFileRawRevision("room", "a.bin", 4)).resolves.toEqual({ kind: "invalid" });
      reply(transport, { status: 200, headers: { ...h, "x-vault-rooms-sha256": "nothex" }, body: bytes });
      await expect(makeClient(transport).readFileRawRevision("room", "a.bin", 4)).resolves.toEqual({ kind: "invalid" });
      reply(transport, { status: 200, headers: h, body: new Uint8Array([9, 9, 9]) });
      await expect(makeClient(transport).readFileRawRevision("room", "a.bin", 4)).resolves.toEqual({ kind: "invalid" });
    });

    it("throws permission and missing-file errors like readFile", async () => {
      reply(transport, { status: 403, json: { error: { code: "FORBIDDEN", message: "no" } } });
      await expect(makeClient(transport).readFileRawRevision("room", "a.bin", 4)).rejects.toMatchObject({ code: "FORBIDDEN" });
      reply(transport, { status: 404, json: { error: { code: "NOT_FOUND", message: "gone" } } });
      await expect(makeClient(transport).readFileRawRevision("room", "a.bin", 4)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("uploads the exact bytes and returns the write result", async () => {
      reply(transport, { status: 200, json: { ok: true, relativePath: "image.bin", version: 3, sha256: "h", rawSha256: "r" } });
      const data = new Uint8Array([7, 8, 9]);
      await expect(makeClient(transport).writeFileRawBytes("room", "image.bin", 2, data)).resolves.toMatchObject({
        ok: true,
        version: 3,
        sha256: "h"
      });
      expect(sent()).toMatchObject({
        url: "https://relay.example/api/rooms/room/files/raw?path=image.bin&baseVersion=2",
        method: "PUT",
        headers: expect.objectContaining({ "content-type": "application/octet-stream" })
      });
      const body = (sent() as { body: ArrayBuffer }).body;
      expect(Array.from(new Uint8Array(body))).toEqual([7, 8, 9]);
    });

    it("sends a zero-byte upload", async () => {
      reply(transport, { status: 200, json: { ok: true, relativePath: "e.bin", version: 1, sha256: "h" } });
      await makeClient(transport).writeFileRawBytes("room", "e.bin", 0, new Uint8Array());
      const body = (sent() as { body: ArrayBuffer }).body;
      expect(body.byteLength).toBe(0);
      expect(sent()).toMatchObject({ headers: expect.objectContaining({ "content-type": "application/octet-stream" }) });
    });

    it("maps a 409 with metadata to RawVersionConflictError", async () => {
      reply(transport, {
        status: 409,
        json: { error: { code: "VERSION_CONFLICT", message: "changed", details: { serverVersion: 9, serverSha256: "s9" } } }
      });
      const error = await makeClient(transport).writeFileRawBytes("room", "a.bin", 1, bytes).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RawVersionConflictError);
      expect(error).toMatchObject({ code: "VERSION_CONFLICT", serverVersion: 9, serverSha256: "s9" });
      expect(error).not.toHaveProperty("serverContent");
    });

    it("maps a 409 without metadata (writer cannot read) to RawVersionConflictError with null metadata", async () => {
      reply(transport, { status: 409, json: { error: { code: "VERSION_CONFLICT", message: "changed" } } });
      const error = await makeClient(transport).writeFileRawBytes("room", "a.bin", 1, bytes).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RawVersionConflictError);
      expect(error).toMatchObject({ code: "VERSION_CONFLICT", serverVersion: null, serverSha256: null });
    });

    it("leaves 403, 404 and 413 as typed relay errors", async () => {
      for (const [status, code] of [[403, "FORBIDDEN"], [404, "NOT_FOUND"], [413, "FILE_TOO_LARGE"]] as const) {
        reply(transport, { status, json: { error: { code, message: code } } });
        const error = await makeClient(transport).writeFileRawBytes("room", "a.bin", 1, bytes).catch((e: unknown) => e);
        expect(error).not.toBeInstanceOf(RawVersionConflictError);
        expect(error).toMatchObject({ code });
      }
    });

    it("does not treat a different 409 code as a version conflict", async () => {
      reply(transport, { status: 409, json: { error: { code: "CRDT_WRITE_UNSUPPORTED", message: "live" } } });
      const error = await makeClient(transport).writeFileRawBytes("room", "a.md", 1, bytes).catch((e: unknown) => e);
      expect(error).not.toBeInstanceOf(RawVersionConflictError);
      expect(error).toMatchObject({ code: "CRDT_WRITE_UNSUPPORTED" });
    });
  });
});
