import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { certPemToDerBase64Url, generateServerIdentity, tlsCertificateChainPem } from "vault-rooms-relay/embedded-core";
import { pinnedRawRequest } from "../src/pinnedTransport.js";

vi.stubGlobal("window", globalThis);
let server: Server | undefined;
afterEach(() => { server?.closeAllConnections(); server?.close(); });

it("does not run into the timeout while a large upload still moves", { timeout: 30_000 }, async () => {
  const identity = await generateServerIdentity("srv_slow");
  const body = new Uint8Array(20 * 1024 * 1024).map((_byte, index) => index % 251);
  let received = 0;
  server = createServer({ key: identity.leafKeyPem, cert: tlsCertificateChainPem(identity) }, (request, response) => {
    const start = Date.now();
    request.on("data", (chunk: Buffer) => {
      received += chunk.length;
      request.pause();
      setTimeout(() => request.resume(), Math.max(0, received / body.length * 6_000 - (Date.now() - start)));
    });
    request.on("end", () => response.end("{}"));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const info = { tlsName: identity.tlsName, identityCertificateDer: certPemToDerBase64Url(identity.identityCertPem), pinnedIdentitySpkiSha256: identity.identitySpkiSha256 };
  const answer = await pinnedRawRequest(info as never, { url: `https://127.0.0.1:${(server.address() as AddressInfo).port}/`, method: "PUT", body, timeoutMs: 2_000 });
  expect(answer.status).toBe(200);
  expect(received).toBe(body.length);
});
