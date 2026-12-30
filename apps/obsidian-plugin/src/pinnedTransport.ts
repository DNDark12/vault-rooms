import type { ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import {
  checkServerIdentity as checkTlsServerIdentity,
  type DetailedPeerCertificate,
  type TLSSocket
} from "node:tls";
import { certDerBase64UrlToPem, spkiSha256FromCertDer } from "vault-rooms-relay/embedded-core";

export type PinnedServerInfo = {
  tlsName: string;
  identityCertificateDer: string;
  pinnedIdentitySpkiSha256: string;
};

export type PinnedInviteInfo = PinnedServerInfo & { serverId: string };

export class InvalidPinMaterialError extends Error {
  constructor() {
    super("Saved server identity certificate does not match its pinned fingerprint.");
    this.name = "InvalidPinMaterialError";
  }
}

export class PinMismatchError extends Error {
  constructor(
    readonly presentedSpkiSha256: string,
    readonly pinnedSpkiSha256: string
  ) {
    super("Server identity does not match the pinned fingerprint.");
    this.name = "PinMismatchError";
  }
}

export function assertPinMaterial(info: PinnedServerInfo): void {
  let actual: string;
  try {
    actual = spkiSha256FromCertDer(info.identityCertificateDer);
  } catch {
    throw new InvalidPinMaterialError();
  }
  if (actual !== info.pinnedIdentitySpkiSha256) {
    throw new InvalidPinMaterialError();
  }
}

export async function pinnedRequest(
  info: PinnedServerInfo,
  req: { url: string; method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }
): Promise<{ status: number; text: string; json: unknown }> {
  const response = await pinnedRequestBytes(info, req);
  return withLazyJson(response.status, response.bytes);
}

export async function pinnedRawRequest(
  info: PinnedServerInfo,
  req: { url: string; method?: string; headers?: Record<string, string>; body?: ArrayBuffer | Uint8Array; timeoutMs?: number }
): Promise<{ status: number; text: string; json: unknown; arrayBuffer: ArrayBuffer; headers: Record<string, string> }> {
  const response = await pinnedRequestBytes(info, req);
  return withLazyJson(response.status, response.bytes, response.headers);
}

async function pinnedRequestBytes(
  info: PinnedServerInfo,
  req: { url: string; method?: string; headers?: Record<string, string>; body?: string | ArrayBuffer | Uint8Array; timeoutMs?: number }
): Promise<{ status: number; bytes: Buffer; headers: Record<string, string> }> {
  assertPinMaterial(info);
  return new Promise((resolve, reject) => {
    const timeoutMs = req.timeoutMs ?? 10_000;
    const request = httpsRequest(
      req.url,
      {
        method: req.method ?? "GET",
        headers: req.headers,
        timeout: timeoutMs,
        agent: false,
        ca: certDerBase64UrlToPem(info.identityCertificateDer),
        servername: info.tlsName,
        rejectUnauthorized: true,
        checkServerIdentity: (_hostname, certificate) => {
          const hostnameError = checkTlsServerIdentity(info.tlsName, certificate);
          if (hostnameError) {
            return hostnameError;
          }
          // Node exposes `pubkey` as the algorithm-specific key bytes for EC certificates, not
          // the DER SubjectPublicKeyInfo used by the persisted pin. Derive from the issuer cert so
          // this compares the same SPKI representation as local pin validation.
          const issuerPin = certificate.issuerCertificate?.raw
            ? spkiSha256FromCertDer(certificate.issuerCertificate.raw.toString("base64url"))
            : undefined;
          return issuerPin && issuerPin !== info.pinnedIdentitySpkiSha256
            ? new PinMismatchError(issuerPin, info.pinnedIdentitySpkiSha256)
            : undefined;
        }
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        response.once("end", () => {
          connected();
          resolve({ status: response.statusCode ?? 0, bytes: Buffer.concat(chunks), headers: flattenHeaders(response.headers) });
        });
        response.once("error", (error) => {
          connected();
          reject(error);
        });
      }
    );
    // The `code` is load-bearing, not decoration: a bare "Request timed out." is prose, so
    // `isTransportFailure` reads it as a real relay answer and no transport recovery is offered for
    // the commonest LAN failure of all - an address that is routable but blackholed.
    const expire = () => request.destroy(timedOutError());
    const timeout = window.setTimeout(expire, timeoutMs);
    const connected = () => window.clearTimeout(timeout);
    request.once("socket", (socket) => socket.once("secureConnect", connected));
    // The request's timeout tracks socket inactivity after TLS connects.
    request.once("timeout", expire);
    request.once("error", (error: unknown) => {
      connected();
      reject(error instanceof Error ? error : new Error(String(error)));
    });
    sendBody(request, req.body);
  });
}

/** Sends the body piece by piece. Written at once, a large body counts as one activity of the socket that ends with its
 *  last byte, so an upload on a slow network would run into the timeout while it still moves. */
function sendBody(request: ClientRequest, body: string | ArrayBuffer | Uint8Array | undefined): void {
  const bytes = body === undefined ? Buffer.alloc(0) : typeof body === "string" ? Buffer.from(body)
    : ArrayBuffer.isView(body) ? Buffer.from(body.buffer, body.byteOffset, body.byteLength) : Buffer.from(body);
  let sent = 0;
  const sendNext = () => {
    while (sent < bytes.length) {
      if (request.destroyed) return;
      const more = request.write(bytes.subarray(sent, sent += BODY_CHUNK_BYTES));
      if (!more) return void request.once("drain", sendNext);
    }
    request.end();
  };
  sendNext();
}

const BODY_CHUNK_BYTES = 64 * 1024;

function timedOutError(): Error {
  return Object.assign(new Error("Request timed out."), { code: "ETIMEDOUT" });
}

export type RotationProbeResult = { body: unknown; presentedSpkiSha256: string };

const MAX_ROTATION_PROBE_BYTES = 256 * 1024;

export async function fetchRotationProbe(baseUrl: string, timeoutMs = 10_000): Promise<RotationProbeResult> {
  const probeUrl = new URL(baseUrl);
  if (probeUrl.protocol !== "https:") {
    throw new Error("Identity rotation probe requires HTTPS.");
  }
  if (probeUrl.username || probeUrl.password) {
    throw new Error("Identity rotation probe URL must not include credentials.");
  }
  probeUrl.pathname = "/api/identity/rotations";
  probeUrl.search = "";
  probeUrl.hash = "";

  return new Promise((resolve, reject) => {
    let settled = false;
    let timeout: number | undefined;
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) window.clearTimeout(timeout);
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const request = httpsRequest(
      probeUrl,
      { method: "GET", agent: false, rejectUnauthorized: false },
      (response) => {
        const peer = (response.socket as TLSSocket).getPeerCertificate(true);
        const chunks: Buffer[] = [];
        let responseBytes = 0;
        const declaredLength = Number.parseInt(response.headers["content-length"] ?? "", 10);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_ROTATION_PROBE_BYTES) {
          rejectOnce(new Error("Identity rotation response is too large."));
          response.destroy();
          request.destroy();
          return;
        }
        response.on("data", (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          responseBytes += buffer.byteLength;
          if (responseBytes > MAX_ROTATION_PROBE_BYTES) {
            rejectOnce(new Error("Identity rotation response is too large."));
            response.destroy();
            request.destroy();
            return;
          }
          chunks.push(buffer);
        });
        response.once("end", () => {
          if (settled) return;
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
            settled = true;
            if (timeout !== undefined) window.clearTimeout(timeout);
            resolve({
              body,
              presentedSpkiSha256: identitySpkiFromPeer(peer)
            });
          } catch (error) {
            rejectOnce(error);
          }
        });
        response.once("error", rejectOnce);
      }
    );
    timeout = window.setTimeout(() => request.destroy(timedOutError()), timeoutMs);
    request.once("error", rejectOnce);
    request.end();
  });
}

/** Node lower-cases header names; repeated headers arrive as arrays and are joined like fetch does. */
function flattenHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) flat[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return flat;
}

// Raw file downloads come through here, so the body is decoded only when a caller reads `text` or `json`:
// decoding it always made them slower than base64 and kept a string of the file's size that nobody used.
// `headers` rides along on the one object so callers never spread it: spreading would run both getters,
// and a binary body is not JSON.
function withLazyJson(
  status: number,
  bytes: Buffer,
  headers: Record<string, string> = {}
): { status: number; text: string; json: unknown; arrayBuffer: ArrayBuffer; headers: Record<string, string> } {
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return {
    status,
    arrayBuffer,
    headers,
    get text() {
      return bytes.toString("utf8");
    },
    get json() {
      return JSON.parse(bytes.toString("utf8")) as unknown;
    }
  };
}

function identitySpkiFromPeer(peer: DetailedPeerCertificate): string {
  let current: DetailedPeerCertificate = peer;
  const seen = new Set<string>();
  while (current.issuerCertificate?.raw) {
    const currentRaw = current.raw.toString("base64");
    const issuerRaw = current.issuerCertificate.raw.toString("base64");
    if (currentRaw === issuerRaw || seen.has(issuerRaw)) {
      break;
    }
    seen.add(currentRaw);
    current = current.issuerCertificate;
  }
  return spkiSha256FromCertDer(current.raw.toString("base64url"));
}
