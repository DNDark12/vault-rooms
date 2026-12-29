import Fastify from "fastify";
import websocket from "@fastify/websocket";
import {
  clearInterval as clearNodeInterval,
  clearTimeout as clearNodeTimeout,
  setInterval as setNodeInterval,
  setTimeout as setNodeTimeout
} from "node:timers";
import { AppError, MAX_CRDT_FRAME_BYTES, PRODUCT_NAME, PRODUCT_VERSION, toApiError, type HealthResponse } from "@vault-rooms/protocol";
import type { RelayDb } from "./db/sqlJsAdapter.js";
import { registerAuditRoutes } from "./routes/audit.routes.js";
import { registerAuthRoutes } from "./routes/auth.routes.js";
import { registerFileRoutes } from "./routes/file.routes.js";
import { registerFriendRoutes } from "./routes/friend.routes.js";
import type { InviteSecurityContext } from "./routes/inviteResponse.js";
import { registerRoomRoutes } from "./routes/room.routes.js";
import { assertTransportAllowed, registerSecurityRoutes, type RequestTransport } from "./routes/security.routes.js";
import { registerTeamRoutes } from "./routes/team.routes.js";
import { createCrdtMaterializedHandler, createCrdtRepositoryPort, createRelayCore, type RelayCoreOptions } from "./relayCore.js";
import { certPemToDerBase64Url } from "./security/identity.js";
import { CrdtDocManager } from "./sync/crdtDocManager.js";
import { registerSyncRoutes, type SyncTimerHost } from "./sync/syncServer.js";
import { isRawHttpResponse } from "./services/rawHttpResponse.js";
import { authenticateBeforeBody, bodyLimitFor, bodyTooLargeError, corsHeadersFor, SMALL_JSON_BODY_BYTES } from "./services/httpPolicy.js";

const nodeSyncTimerHost: SyncTimerHost = {
  setInterval: (callback, delayMs) => setNodeInterval(callback, delayMs),
  clearInterval: (handle) => clearNodeInterval(handle as ReturnType<typeof setNodeInterval>),
  setTimeout: (callback, delayMs) => setNodeTimeout(callback, delayMs),
  clearTimeout: (handle) => clearNodeTimeout(handle as ReturnType<typeof setNodeTimeout>)
};

export type { PreparedStatement, RelayDb, SqlJsLocator, SqlRow } from "./db/sqlJsAdapter.js";

export type CreateAppCoreOptions = RelayCoreOptions & {
  publicUrl?: string;
  allowRemoteBootstrap?: boolean;
  https?: { key: string; cert: string };
  core?: ReturnType<typeof createRelayCore>;
  ownsDb?: boolean;
  /** In-process test seam. Never derived from request-controlled data. */
  transportOverrideForTests?: RequestTransport;
  /** Test seam: override the CRDT lane's materialize-debounce/idle-eviction timer host. Defaults
   *  to real Node timers - lets tests fast-forward the materialization SLA (contract 1.6)
   *  deterministically instead of sleeping 2 real seconds. */
  crdtTimerHost?: SyncTimerHost;
};

export async function createAppWithDb(db: RelayDb, options: CreateAppCoreOptions = {}) {
  const core = options.core ?? createRelayCore(db, options);
  const {
    repo,
    contentWriteService,
    connectionRegistry,
    bootstrapPin,
    bootstrapRateLimiter,
    rotationProbeRateLimiter,
    presenceService,
    maxFileBytes,
    maxConnections,
    maxStoredContentBytes
  } = core;
  const security = options.security ?? core.security;
  const crdtDocManager = new CrdtDocManager(
    createCrdtRepositoryPort(repo, contentWriteService),
    options.crdtTimerHost ?? nodeSyncTimerHost,
    createCrdtMaterializedHandler(repo, connectionRegistry)
  );
  // Each route gets its own body limit (httpPolicy.ts); this default covers requests that match no route.
  const app = Fastify({
    logger: false,
    bodyLimit: SMALL_JSON_BODY_BYTES,
    ...(options.https ? { https: options.https } : {})
  });
  app.addHook("onRoute", (routeOptions) => {
    const method = typeof routeOptions.method === "string" ? routeOptions.method : "";
    routeOptions.bodyLimit = bodyLimitFor(method, routeOptions.url, maxFileBytes);
  });
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  app.addHook("preSerialization", (_request, reply, payload, done) => {
    if (!isRawHttpResponse(payload)) {
      done(null, payload);
      return;
    }
    reply.type(payload.contentType);
    for (const [name, value] of Object.entries(payload.headers ?? {})) {
      reply.header(name, value);
    }
    reply.serializer(((value: unknown) => (Buffer.isBuffer(value) ? value : JSON.stringify(value))) as never);
    done(null, Buffer.from(payload.body));
  });
  // Bootstrap PIN (see security/bootstrapPin.ts): required by POST /api/bootstrap in addition to
  // the existing localhost-only check, so a DNS-rebound "local-looking" request from a malicious
  // web page still can't provision a server owner. Exposed in-process only (decorated below, plus
  // printed to the console by the standalone CLI in index.ts) - the embedded plugin reads it
  // directly off this same object instead of ever sending it over the network unprompted.

  app.addHook("onRequest", (request, _reply, done) => {
    const transport = fastifyRequestTransport(request, options.transportOverrideForTests);
    (request as typeof request & { transport: RequestTransport }).transport = transport;
    assertTransportAllowed(repo, transport, request.url);
    done();
  });

  app.addHook("onRequest", (request, reply, done) => {
    for (const [name, value] of Object.entries(corsHeadersFor(request.headers.origin))) {
      reply.header(name, value);
    }
    if (request.method === "OPTIONS") {
      void reply.code(204).send();
      return;
    }
    done();
  });

  // Only POST /api/bootstrap gets a dedicated request-rate limiter: it is the sole unauthenticated
  // route that can provision a server owner, so it's a takeover surface worth capping tightly.
  // There is intentionally no general per-IP request limiter beyond this: authenticated file/sync
  // traffic (REST reads/writes plus the /sync WebSocket) legitimately scales with vault size - a
  // single "mount an existing room" reconciliation can fire well over a hundred requests in a
  // burst - and is already bounded by the WS connection cap (maxConnections) and the body-size
  // limit above, not by request volume. The other unauthenticated routes (/api/join,
  // /api/invites/accept) require a valid, single-use invite token and are low-volume by nature.
  app.addHook("onRequest", (request, reply, done) => {
    if (request.method === "POST" && request.url === "/api/bootstrap" && !bootstrapRateLimiter.consume(request.ip)) {
      void reply.status(429).send({ error: { code: "RATE_LIMITED", message: "Too many bootstrap attempts. Try again later." } });
      return;
    }

    done();
  });

  // Runs before Fastify parses the body, so an unauthenticated caller never gets one read.
  app.addHook("onRequest", (request, _reply, done) => {
    if (request.routeOptions.url !== undefined) {
      authenticateBeforeBody(repo, request.method, request.routeOptions.url, request);
    }
    done();
  });

  void app.register(websocket, { options: { maxPayload: Math.max(maxFileBytes * 2, MAX_CRDT_FRAME_BYTES) } });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      reply.status(error.statusCode).send(toApiError(error));
      return;
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      const tooLarge = bodyTooLargeError(request.method, request.routeOptions.url ?? "", maxFileBytes);
      reply.status(tooLarge.statusCode).send(toApiError(tooLarge));
      return;
    }
    reply.status(500).send(toApiError(new AppError("VALIDATION_ERROR", "Unexpected server error.", 500)));
  });

  app.get("/health", async (): Promise<HealthResponse> => ({
    ok: true,
    name: PRODUCT_NAME,
    version: PRODUCT_VERSION
  }));

  const currentInviteSecurity = () => inviteSecurityContext(repo.getSecurityState(), security?.runtime.getIdentity() ?? null);
  const inviteSecurity = currentInviteSecurity();
  registerAuthRoutes(app, repo, {
    connectionRegistry,
    inviteSecurity: currentInviteSecurity,
    publicUrl: options.publicUrl,
    maxStoredContentBytes
  });
  registerTeamRoutes(app, repo, {
    publicUrl: options.publicUrl ?? "http://127.0.0.1:8787",
    allowRemoteBootstrap: options.allowRemoteBootstrap ?? false,
    bootstrapPin,
    connectionRegistry,
    presenceService,
    security: inviteSecurity
  });
  const publicUrl = options.publicUrl ?? "http://127.0.0.1:8787";
  registerRoomRoutes(app, repo, { publicUrl, connectionRegistry, presenceService, security: inviteSecurity, crdtDocManager, contentWriteService });
  registerFriendRoutes(app, repo, { publicUrl, connectionRegistry, security: inviteSecurity });
  registerFileRoutes(app, repo, {
    maxFileBytes,
    connectionRegistry,
    presenceService,
    crdtDocManager,
    contentWriteService
  });
  registerAuditRoutes(app, repo);
  if (security) {
    registerSecurityRoutes(app, repo, { runtime: security.runtime, connectionRegistry, rotationProbeRateLimiter });
  }
  void app.register(async (syncApp) => {
    registerSyncRoutes(syncApp, repo, connectionRegistry, {
      maxFileBytes,
      maxConnections,
      timerHost: nodeSyncTimerHost,
      crdtDocManager,
      presenceService,
      contentWriteService
    });
  });

  app.addHook("onClose", async () => {
    crdtDocManager.dispose();
  });
  if (options.ownsDb !== false) {
    app.addHook("onClose", async () => {
      await db.close();
    });
  }

  // In-process bootstrap PIN access (not test-only): the embedded plugin (serverManager.ts) reads
  // this directly off the running app instance - same process, no network round-trip - to supply
  // it transparently when it calls POST /api/bootstrap. Integration tests read it the same way.
  app.decorate("bootstrapPin", bootstrapPin);
  // Test-only hook: there is no REST route yet for registering a second device on an existing
  // account, so integration tests that need a multi-device fixture (e.g. per-device revoke)
  // reach into the repository through this decorator instead of duplicating repo internals.
  app.decorate("testRepo", repo);
  // Test-only hook: integration tests assert WebSocket connection-cap behavior without exposing
  // registry internals through production routes.
  app.decorate("testConnectionRegistry", connectionRegistry);
  // Test-only hook: CRDT compaction/eviction/materialization tests need to observe cache state
  // (e.g. isCached/size) that has no other externally-observable signal.
  app.decorate("testCrdtDocManager", crdtDocManager);

  return app;
}

function inviteSecurityContext(
  state: ReturnType<ReturnType<typeof createRelayCore>["repo"]["getSecurityState"]>,
  persisted: ReturnType<NonNullable<CreateAppCoreOptions["security"]>["runtime"]["getIdentity"]>
): InviteSecurityContext | undefined {
  if (state === "plain_legacy" || !persisted) {
    return undefined;
  }
  return {
    serverId: persisted.serverId,
    tlsName: persisted.identity.tlsName,
    identitySpkiSha256: persisted.identity.identitySpkiSha256,
    identityCertificateDer: certPemToDerBase64Url(persisted.identity.identityCertPem)
  };
}

function fastifyRequestTransport(
  request: { raw: { socket?: unknown } },
  overrideForTests?: RequestTransport
): RequestTransport {
  return overrideForTests ?? ((request.raw.socket as { encrypted?: boolean } | undefined)?.encrypted ? "https" : "http");
}
