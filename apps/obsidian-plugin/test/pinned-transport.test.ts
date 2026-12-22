import { createHash } from "node:crypto";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  certPemToDerBase64Url,
  generateServerIdentity,
  tlsCertificateChainPem,
  type ServerIdentity
} from "vault-rooms-relay/embedded-core";
import {
  fetchRotationProbe,
  InvalidPinMaterialError,
  pinnedRawRequest,
  pinnedRequest,
  type PinnedServerInfo
} from "../src/pinnedTransport.js";
import { RawVersionConflictError, RelayApiClient } from "../src/apiClient.js";
import { openSyncSocket } from "../src/syncWsClient.js";
import type { ServerConnection } from "../src/settings.js";

(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

const servers: Server[] = [];
const webSocketServers: WebSocketServer[] = [];

afterEach(async () => {
  for (const webSocketServer of webSocketServers.splice(0)) {
    for (const client of webSocketServer.clients) client.terminate();
    await new Promise<void>((resolve, reject) =>
      webSocketServer.close((error) => (error ? reject(error) : resolve()))
    );
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

describe("pinned REST transport", () => {
  it("reaches a server only when the saved identity certificate, pin, and remote chain agree", async () => {
    const identity = await generateServerIdentity("srv_pinned_transport");
    const remote = await startServer(identity, { ok: true });
    const info = pinnedInfo(identity);

    const response = await pinnedRequest(info, { url: `${remote.baseUrl}/health` });

    expect(response.status).toBe(200);
    expect(response.json).toEqual({ ok: true });
    expect(remote.requests()).toBe(1);
  });

  it("routes RelayApiClient health checks through the pinned transport", async () => {
    const identity = await generateServerIdentity("srv_pinned_api_client");
    const remote = await startServer(identity, { name: "vault-rooms", version: "0.1.0" });

    await expect(new RelayApiClient(remote.baseUrl, undefined, undefined, pinnedInfo(identity)).testConnection()).resolves.toEqual({
      ok: true,
      version: "0.1.0"
    });
    expect(remote.requests()).toBe(1);
  });

  it("preserves raw request and response bytes", async () => {
    const identity = await generateServerIdentity("srv_pinned_raw_transport");
    const responseBytes = Buffer.from([0, 1, 2, 127, 128, 255]);
    let requestBytes = Buffer.alloc(0);
    const server = createServer(
      { key: identity.leafKeyPem, cert: tlsCertificateChainPem(identity) },
      (request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          requestBytes = Buffer.concat(chunks);
          response.writeHead(200, { "content-type": "application/octet-stream" });
          response.end(responseBytes);
        });
      }
    );
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as AddressInfo).port;
    const uploadBytes = new Uint8Array([255, 128, 127, 2, 1, 0]);

    const result = await pinnedRawRequest(pinnedInfo(identity), {
      url: `https://127.0.0.1:${port}/raw`,
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: uploadBytes
    });

    expect(result.status).toBe(200);
    expect(Buffer.from(result.arrayBuffer)).toEqual(responseBytes);
    expect(requestBytes).toEqual(Buffer.from(uploadBytes));
  });

  it("uploads RelayApiClient.writeFileRawBytes bytes through the pinned transport", async () => {
    // The client hands the transport an ArrayBuffer (the shape `requestUrl` needs); Node's
    // ClientRequest#write rejects that with ERR_INVALID_ARG_TYPE unless the transport normalizes it.
    const identity = await generateServerIdentity("srv_pinned_raw_upload");
    let requestBytes = Buffer.alloc(0);
    let requestContentType: string | undefined;
    const server = createServer(
      { key: identity.leafKeyPem, cert: tlsCertificateChainPem(identity) },
      (request, response) => {
        requestContentType = request.headers["content-type"];
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          requestBytes = Buffer.concat(chunks);
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ ok: true, relativePath: "image.bin", version: 1, sha256: "hash" }));
        });
      }
    );
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // A view into a larger buffer: only the viewed bytes may go on the wire.
    const backing = new Uint8Array([9, 0, 1, 2, 127, 128, 255, 9]);
    const uploadBytes = backing.subarray(1, 7);

    const result = await new RelayApiClient(baseUrl, "tr_device", undefined, pinnedInfo(identity)).writeFileRawBytes(
      "room",
      "image.bin",
      0,
      uploadBytes
    );

    expect(result).toEqual({ ok: true, relativePath: "image.bin", version: 1, sha256: "hash" });
    expect(requestContentType).toBe("application/octet-stream");
    expect(requestBytes).toEqual(Buffer.from([0, 1, 2, 127, 128, 255]));
  });

  it("reads a revision-bound raw GET with response headers through the real pinned transport", async () => {
    const identity = await generateServerIdentity("srv_pinned_raw_get");
    const body = Buffer.from([0, 1, 2, 255]);
    const digest = createHash("sha256").update(body).digest("hex");
    const server = createServer(
      { key: identity.leafKeyPem, cert: tlsCertificateChainPem(identity) },
      (_request, response) => {
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "X-Vault-Rooms-Version": "3",
          "X-Vault-Rooms-Sha256": "b".repeat(64),
          "X-Vault-Rooms-Raw-Sha256": digest
        });
        response.end(body);
      }
    );
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const result = await new RelayApiClient(baseUrl, "tr_device", undefined, pinnedInfo(identity)).readFileRawRevision(
      "room",
      "image.bin",
      3
    );

    expect(result).toEqual({ kind: "ok", bytes: new Uint8Array(body), version: 3, sha256: "b".repeat(64), rawSha256: digest });
  });

  it("does not decode a raw body to text unless a caller reads it", async () => {
    const identity = await generateServerIdentity("srv_pinned_raw_no_decode");
    // An odd length that nothing else in the exchange has, so a decode of the body can be recognized.
    const body = Buffer.alloc(70_001, "a");
    const server = createServer(
      { key: identity.leafKeyPem, cert: tlsCertificateChainPem(identity) },
      (_request, response) => {
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "x-vault-rooms-version": "3",
          "x-vault-rooms-sha256": "b".repeat(64),
          "x-vault-rooms-raw-sha256": createHash("sha256").update(body).digest("hex")
        });
        response.end(body);
      }
    );
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const toText = vi.spyOn(Buffer.prototype, "toString");
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    const decodedBodies = () =>
      toText.mock.contexts.filter((buffer) => (buffer as Buffer).byteLength === body.byteLength).length +
      decode.mock.calls.filter(([input]) => input?.byteLength === body.byteLength).length;
    try {
      const client = new RelayApiClient(baseUrl, "tr_device", undefined, pinnedInfo(identity));
      await expect(client.readFileRawRevision("room", "image.bin", 3)).resolves.toMatchObject({ kind: "ok", version: 3 });
      expect(decodedBodies()).toBe(0);

      const response = await pinnedRawRequest(pinnedInfo(identity), { url: `${baseUrl}/raw` });
      expect(response.arrayBuffer.byteLength).toBe(body.byteLength);
      expect(decodedBodies()).toBe(0);
      expect(response.text).toBe("a".repeat(body.byteLength));
    } finally {
      toText.mockRestore();
      decode.mockRestore();
    }
  });

  it("turns a 409 on a raw upload into the same RawVersionConflictError as the mocked transport", async () => {
    const identity = await generateServerIdentity("srv_pinned_raw_conflict");
    const requests: string[] = [];
    const server = createServer(
      { key: identity.leafKeyPem, cert: tlsCertificateChainPem(identity) },
      (request, response) => {
        requests.push(`${request.method} ${request.url}`);
        request.resume();
        request.on("end", () => {
          response.writeHead(409, { "content-type": "application/json" });
          // The body apiClient.test.ts feeds the mocked transport.
          response.end(JSON.stringify({ error: { code: "VERSION_CONFLICT", message: "changed", details: { serverVersion: 9, serverSha256: "s9" } } }));
        });
      }
    );
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const error = await new RelayApiClient(baseUrl, "tr_device", undefined, pinnedInfo(identity))
      .writeFileRawBytes("room", "a.bin", 1, new Uint8Array([1, 2, 255]))
      .catch((thrown: unknown) => thrown);

    expect(requests).toEqual(["PUT /api/rooms/room/files/raw?path=a.bin&baseVersion=1"]);
    expect(error).toBeInstanceOf(RawVersionConflictError);
    expect(error).toMatchObject({ message: "changed", code: "VERSION_CONFLICT", serverVersion: 9, serverSha256: "s9" });
    expect(error).not.toHaveProperty("serverContent");
  });

  it("rejects tampered local pin material before opening a network request", async () => {
    const identity = await generateServerIdentity("srv_local_pin_validation");
    const remote = await startServer(identity, { ok: true });

    await expect(
      pinnedRequest({ ...pinnedInfo(identity), pinnedIdentitySpkiSha256: "tampered" }, { url: `${remote.baseUrl}/health` })
    ).rejects.toBeInstanceOf(InvalidPinMaterialError);
    expect(remote.requests()).toBe(0);
  });

  it("keeps a different remote identity as a normal TLS authorization failure and probes it without credentials", async () => {
    const savedIdentity = await generateServerIdentity("srv_saved_identity");
    const presentedIdentity = await generateServerIdentity("srv_presented_identity");
    const remote = await startServer(presentedIdentity, { rotations: [] });

    await expect(
      pinnedRequest(pinnedInfo(savedIdentity), { url: `${remote.baseUrl}/api/identity/rotations` })
    ).rejects.toThrow();
    expect(remote.requests()).toBe(0);

    const probe = await fetchRotationProbe(remote.baseUrl);
    expect(probe.body).toEqual({ rotations: [] });
    expect(probe.presentedSpkiSha256).toBe(presentedIdentity.identitySpkiSha256);
    expect(remote.requests()).toBe(1);
    expect(remote.authorizationHeaders()).toEqual([undefined]);
  });

  it("rejects URL credentials before networking and always probes the exact public rotation path", async () => {
    const identity = await generateServerIdentity("srv_probe_url");
    const remote = await startServer(identity, { rotations: [] });
    const credentialedUrl = remote.baseUrl.replace("https://", "https://alice:secret@");

    await expect(fetchRotationProbe(credentialedUrl)).rejects.toThrow("must not include credentials");
    expect(remote.requests()).toBe(0);

    await fetchRotationProbe(`${remote.baseUrl}/ignored/path?authorization=secret#fragment`);
    expect(remote.requestPaths()).toEqual(["/api/identity/rotations"]);
    expect(remote.authorizationHeaders()).toEqual([undefined]);
  });

  it("rejects an oversized credentialless rotation response", async () => {
    const identity = await generateServerIdentity("srv_probe_limit");
    const remote = await startServer(identity, { rotations: [], padding: "x".repeat(300 * 1024) });

    await expect(fetchRotationProbe(remote.baseUrl)).rejects.toThrow("response is too large");
  });

  it("keeps a client built before an identity rotation working once the saved connection is updated", async () => {
    // Regression (real-device): every mountRoom push failed with `certificate signature failure`
    // while the same mount's reads succeeded. Two identities for the *same* serverId share a subject
    // DN, so OpenSSL picks the pinned certificate as issuer and then fails the signature check -
    // which is what a client holding a superseded pin sees. The long-lived VaultSyncEngine client
    // snapshotted its pin at construction, so a rotation applied through any other client never
    // reached it and nothing could repair it.
    const supersededIdentity = await generateServerIdentity("srv_rotated_identity");
    const currentIdentity = await generateServerIdentity("srv_rotated_identity");
    const remote = await startServer(currentIdentity, { name: "vault-rooms", version: "0.1.0" });
    const connection = serverConnection(remote.baseUrl, supersededIdentity);
    const client = new RelayApiClient(remote.baseUrl, connection.deviceToken, undefined, () => livePinnedInfo(connection));

    await expect(client.testConnection()).rejects.toThrow("certificate signature failure");
    expect(remote.requests()).toBe(0);

    // A verified rotation applied through some other client updates the saved connection in place.
    connection.identityCertificateDer = certPemToDerBase64Url(currentIdentity.identityCertPem);
    connection.pinnedIdentitySpkiSha256 = currentIdentity.identitySpkiSha256;

    await expect(client.testConnection()).resolves.toEqual({ ok: true, version: "0.1.0" });
    expect(remote.requests()).toBe(1);
  });

  it.each([
    ["a new key for the same server name", "srv_code_saved", "CERT_SIGNATURE_FAILURE"],
    ["another server name", "srv_code_other", "SELF_SIGNED_CERT_IN_CHAIN"]
  ])("surfaces the certificate error code on the thrown error for %s", async (_name, presentedId, code) => {
    // A mount stops on these codes (stopsMount in RoomMountController.ts), so they must not be wrapped.
    const saved = await generateServerIdentity("srv_code_saved");
    const remote = await startServer(await generateServerIdentity(presentedId), {});
    const client = new RelayApiClient(remote.baseUrl, "tr_device", undefined, pinnedInfo(saved));

    await expect(client.readFileRawRevision("r", "a.png", 1)).rejects.toMatchObject({ code });
    await expect(client.readFile("r", "a.png")).rejects.toMatchObject({ code });
    expect(remote.requests()).toBe(0);
  });

  it("reports the same identity pin when only the leaf is expired", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2020-01-01T00:00:00.000Z"));
    const identity = await generateServerIdentity("srv_expired_leaf");
    vi.useRealTimers();
    const remote = await startServer(identity, { rotations: [] });

    const probe = await fetchRotationProbe(remote.baseUrl);

    expect(probe.presentedSpkiSha256).toBe(identity.identitySpkiSha256);
  });
});

describe("pinned WSS transport", () => {
  it("opens pinned WSS and completes a hello exchange", async () => {
    const identity = await generateServerIdentity("srv_pinned_wss");
    const remote = await startServer(identity, { name: "vault-rooms", version: "0.1.0" }, true);
    const socket = openSyncSocket(serverConnection(remote.baseUrl, identity));

    await once(socket, "open");
    socket.send(JSON.stringify({ type: "hello", requestId: "req_1", token: "tr_device", client: { kind: "test" } }));
    const raw = await onceMessage(socket);

    expect(JSON.parse(raw)).toMatchObject({ type: "hello_ok", requestId: "req_1" });
    expect(remote.frames()).toHaveLength(1);
    socket.close();
    await once(socket, "close");
  });

  it("rejects invalid local material before constructing a socket", async () => {
    const identity = await generateServerIdentity("srv_invalid_wss_pin");
    const remote = await startServer(identity, { ok: true }, true);
    const server = serverConnection(remote.baseUrl, identity);
    server.pinnedIdentitySpkiSha256 = "tampered";

    expect(() => openSyncSocket(server)).toThrow(InvalidPinMaterialError);
    expect(remote.frames()).toHaveLength(0);
  });

  it("sends no hello frames to a server presenting a different identity", async () => {
    const savedIdentity = await generateServerIdentity("srv_saved_wss_identity");
    const remoteIdentity = await generateServerIdentity("srv_remote_wss_identity");
    const remote = await startServer(remoteIdentity, { ok: true }, true);
    const socket = openSyncSocket(serverConnection(remote.baseUrl, savedIdentity));

    await once(socket, "error");

    expect(remote.frames()).toHaveLength(0);
  });
});

/** Mirrors ServerConnectionManager.pinnedInfoForServer, which cannot be imported here: it pulls in
 *  the embedded server (sql.js/wasm). What matters for this test is only that the pin is read from
 *  the saved connection at call time rather than snapshotted. */
function livePinnedInfo(server: ServerConnection): PinnedServerInfo {
  return {
    tlsName: server.tlsName!,
    identityCertificateDer: server.identityCertificateDer!,
    pinnedIdentitySpkiSha256: server.pinnedIdentitySpkiSha256!
  };
}

function pinnedInfo(identity: ServerIdentity): PinnedServerInfo {
  return {
    tlsName: identity.tlsName,
    identityCertificateDer: certPemToDerBase64Url(identity.identityCertPem),
    pinnedIdentitySpkiSha256: identity.identitySpkiSha256
  };
}

async function startServer(identity: ServerIdentity, body: unknown, withWebSocket = false) {
  let requestCount = 0;
  const authorizationHeaders: Array<string | undefined> = [];
  const requestPaths: string[] = [];
  const frames: string[] = [];
  const server = createServer(
    { key: identity.leafKeyPem, cert: tlsCertificateChainPem(identity) },
    (request, response) => {
      requestCount += 1;
      authorizationHeaders.push(request.headers.authorization);
      requestPaths.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    }
  );
  if (withWebSocket) {
    const webSocketServer = new WebSocketServer({ server });
    webSocketServers.push(webSocketServer);
    webSocketServer.on("connection", (socket) => {
      socket.on("message", (data) => {
        const raw = data.toString();
        frames.push(raw);
        const message = JSON.parse(raw) as { type?: string; requestId?: string };
        if (message.type === "hello") {
          socket.send(JSON.stringify({ type: "hello_ok", requestId: message.requestId, device: { id: "dev_1" } }));
        }
      });
    });
  }
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `https://127.0.0.1:${port}`,
    requests: () => requestCount,
    authorizationHeaders: () => authorizationHeaders,
    requestPaths: () => requestPaths,
    frames: () => frames
  };
}

function serverConnection(baseUrl: string, identity: ServerIdentity): ServerConnection {
  return {
    id: "dev_1",
    baseUrl,
    userId: "user_1",
    userDisplayName: "Test",
    deviceId: "dev_1",
    deviceName: "Test device",
    deviceToken: "tr_device",
    isServerOwner: false,
    status: "active",
    securityMode: "pinned-tls",
    tlsName: identity.tlsName,
    identityCertificateDer: certPemToDerBase64Url(identity.identityCertPem),
    pinnedIdentitySpkiSha256: identity.identitySpkiSha256,
    appliedRotationIds: []
  };
}

function once(socket: WebSocket, event: "open" | "close" | "error"): Promise<void> {
  return new Promise((resolve) => socket.addEventListener(event, () => resolve(), { once: true }));
}

function onceMessage(socket: WebSocket): Promise<string> {
  return new Promise((resolve) =>
    socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true })
  );
}
