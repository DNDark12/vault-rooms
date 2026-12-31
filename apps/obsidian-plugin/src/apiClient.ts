import { requestUrl, type RequestUrlParam } from "obsidian";
import type { FileIdentity, ListFilesResponse, SecurityUpgradeInfo } from "@vault-rooms/protocol";
import type { RawBinaryCapability } from "./rawBinaryCapability.js";
import { pinnedRawRequest, pinnedRequest, type PinnedServerInfo } from "./pinnedTransport.js";
import type { FileDeleteGuard, RawBinaryFileApi, RelayFileApi, RemoteFileContent } from "./syncClient.js";

export type RoomSummary = {
  id: string;
  name: string;
  type: "file" | "folder";
  sourcePath: string;
  mountName: string;
  ownerUserId: string;
  conflictPolicy: "keep_both" | "owner_wins";
  permissions: string[];
  writePaths?: { owner: boolean; rules: Array<{ effect: "allow" | "deny"; pathPattern: string }> };
  capabilities: Array<{ pluginId: string; displayName: string; mode: string; minVersion?: string; installed: boolean | null }>;
  /** Selects CRDT or whole-file sync for eligible files. */
  crdtEnabled: boolean;
  /** The room refuses programs, scripts and other files that can run code. Missing from relays that predate the setting. */
  blockExecutables?: boolean;
  /** The extensions blocking applies to. Missing from relays that predate per-room lists (they block the built-in list). */
  blockedFileExtensions?: string[];
  /** Current bytes referenced by this room; shared blobs count in each room. */
  storedBytes: number;
  accessSummary?: {
    level: "reader" | "editor" | "custom";
    sources: Array<
      | { type: "owner" }
      | { type: "direct" }
      | { type: "team"; teamId: string; teamName: string }
    >;
  };
};

export type CreateRoomInput = {
  name: string;
  type: "file" | "folder";
  sourcePath: string;
  mountName: string;
  conflictPolicy?: "keep_both" | "owner_wins";
  capabilities: Array<{ pluginId: string; displayName: string; mode: string; minVersion?: string }>;
};

export type TeamMemberSummary = {
  userId: string;
  displayName: string;
  role: "admin" | "member";
  revokedAt: string | null;
};

export type TeamSummary = {
  id: string;
  slug: string;
  name: string;
  ownerUserId: string;
};

/** Minimal directory entry for any team on the server - no ownerUserId or membership - used only
 *  to populate pickers (e.g. the room ACL "grant to a team" picker), never team-management UI. */
export type TeamDirectoryEntry = {
  id: string;
  slug: string;
  name: string;
};

export type MyTeamSummary = {
  id: string;
  name: string;
  slug: string;
  role: "admin" | "member";
};

export type FriendSummary = {
  id: string;
  displayName: string;
  revokedAt: string | null;
  teams: Array<{ id: string; role: "admin" | "member" }>;
};

export type AuditEventSummary = {
  id: string;
  teamId: string | null;
  actorType: "user" | "device" | "system";
  actorId: string;
  actorDisplayName: string | null;
  actorDeviceDisplayName: string | null;
  action: string;
  resourceType: string;
  resourceId: string;
  resourceDisplayName: string | null;
  metadata: unknown;
  ipAddress: string | null;
  createdAt: string;
};

export type BootstrapResponse = {
  user: { id: string; displayName: string };
  device: { id: string; displayName: string };
  deviceToken: string;
  isServerOwner: boolean;
  team?: { id: string; slug: string; name: string };
};

export type InviteLinkResponse = { inviteId: string; inviteToken: string; serverUrl: string; joinUrl: string };

export type InviteGrantResult =
  | { inviteType: "team"; team: { id: string; slug: string; name: string } }
  | { inviteType: "room"; room: { id: string; name: string } }
  | { inviteType: "friend" };

export type InviteJoinResponse = BootstrapResponse & InviteGrantResult;
export type InviteAcceptanceResponse = (InviteGrantResult | { inviteType: "friend"; alreadyConnected: true }) & {
  deviceToken?: string;
};

export type AclRuleSummary = {
  id: string;
  roomId: string;
  subjectType: "user" | "team";
  subjectId: string;
  effect: "allow" | "deny";
  permissions: string[];
  pathPattern: string;
  createdAt: string;
};

export type PathCollisionGroup = {
  pathKey: string;
  files: Array<{ fileId: string; relativePath: string; version: number; crdtEpoch: number }>;
};

export type RenameRoomFileInput = { fileId: string; relativePath: string };

export type RenameRoomFileResponse = {
  ok: true;
  oldRelativePath: string;
  relativePath: string;
  epoch: number;
  fileId: string;
  version: number;
};

export class RelayApiClient implements RelayFileApi {
  constructor(
    private readonly baseUrl: string,
    private readonly token?: string,
    /**
     * Called whenever a request fails with UNAUTHORIZED - i.e. the token this client was built
     * with no longer resolves to an active device on this server. That happens whenever the
     * server's data was reset/recreated after the token was issued (e.g. testing, reinstalling,
     * or switching between embedded/standalone modes with different data files) - the token
     * itself isn't malformed, the server simply has no record of it. Lets the caller (the plugin)
     * flag the saved team as needing to be re-set-up/re-joined instead of just failing silently.
     */
    private readonly onUnauthorized?: () => void,
    /**
     * A resolver, not a fixed value, for any client that outlives a single request: the saved
     * connection's pinned identity changes underneath it whenever an identity rotation is applied
     * (see ServerConnectionManager.handlePinnedConnectionFailure). A snapshot taken at construction
     * left the long-lived VaultSyncEngine client one identity behind every other client, so every
     * push failed the TLS handshake with `certificate signature failure` - same issuer subject,
     * different key - and could never recover, because by then the probe agrees with the *saved*
     * pin. Callers with genuinely fixed material (invite acceptance, TLS migration, diagnostics)
     * still pass a plain object.
     */
    private readonly pinned?: PinnedServerInfo | (() => PinnedServerInfo | undefined),
    private readonly onAuthenticated?: () => void,
    private readonly onPinnedTransportFailure?: (error: Error) => Promise<"retry" | "normal" | "stop">,
    /** Per-server raw binary state, owned by ServerConnectionManager so it outlives this short-lived client. */
    readonly rawBinaryCapability?: RawBinaryCapability
  ) {}

  /** Present only when this client shares its server's capability state; without it every file travels as base64. */
  get rawBinary(): RawBinaryFileApi | undefined {
    const capability = this.rawBinaryCapability;
    return capability && {
      capability,
      readFileRawRevision: (roomId, relativePath, ifVersion) => this.readFileRawRevision(roomId, relativePath, ifVersion),
      writeFileRawBytes: (roomId, relativePath, baseVersion, bytes) => this.writeFileRawBytes(roomId, relativePath, baseVersion, bytes),
      listFiles: (roomId) => this.listFiles(roomId)
    };
  }

  /** Never read `this.pinned` directly - a resolver is always truthy, which would route an
   *  unpinned server away from `requestUrl` into the pinned transport with undefined material. */
  private resolvePinned(): PinnedServerInfo | undefined {
    return typeof this.pinned === "function" ? this.pinned() : this.pinned;
  }

  async testConnection(): Promise<{ ok: true; version: string }> {
    return this.testConnectionAttempt(true);
  }

  /** Raw /health probe for the diagnostics flow (see connectionDiagnostics.ts): returns
   *  status + parsed body without interpreting them, so the diagnostics runner can distinguish
   *  "nothing answered" / "answered but not Vault Rooms" / "healthy" itself. Pinned-transport
   *  recovery is deliberately not attempted here - diagnostics should surface a pin failure as a
   *  finding, not silently repair it mid-test. */
  async fetchHealthRaw(timeoutMs = 3_000): Promise<{ status: number; body: unknown }> {
    const pinned = this.resolvePinned();
    const response = pinned
      ? await pinnedRequest(pinned, { url: `${this.baseUrl}/health`, timeoutMs })
      : await requestUrlWithTimeout({ url: `${this.baseUrl}/health`, throw: false }, timeoutMs);
    let body: unknown;
    try {
      body = response.json;
    } catch {
      body = undefined;
    }
    return { status: response.status, body };
  }

  private async testConnectionAttempt(allowPinnedRecovery: boolean): Promise<{ ok: true; version: string }> {
    let response: Awaited<ReturnType<typeof pinnedRequest>> | Awaited<ReturnType<typeof requestUrlWithTimeout>>;
    let pinned: PinnedServerInfo | undefined;
    try {
      pinned = this.resolvePinned();
      response = pinned
        ? await pinnedRequest(pinned, { url: `${this.baseUrl}/health`, timeoutMs: 3_000 })
        : await requestUrlWithTimeout({ url: `${this.baseUrl}/health`, throw: false }, 3_000);
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (allowPinnedRecovery && pinned && this.onPinnedTransportFailure) {
        const decision = await this.onPinnedTransportFailure(normalized);
        if (decision === "retry") {
          return this.testConnectionAttempt(false);
        }
      }
      throw normalized;
    }
    let body: { name?: string; version?: string };
    try {
      body = response.json as { name?: string; version?: string };
    } catch {
      // response.json is a synchronous getter that throws SyntaxError on invalid JSON - e.g. a
      // router admin page or some other non-Vault-Rooms HTTP service answering on that host/port.
      throw new Error("Something answered, but it is not a Vault Rooms server.");
    }
    if (body.name !== "vault-rooms") {
      throw new Error("Something answered, but it is not a Vault Rooms server.");
    }
    return { ok: true, version: body.version ?? "unknown" };
  }

  async bootstrapServer(input: { displayName: string; deviceName: string; teamName?: string; pin: string }): Promise<BootstrapResponse> {
    return this.request("/api/bootstrap", {
      method: "POST",
      body: input
    });
  }

  async me(): Promise<{
    serverId?: string;
    user: { id: string; displayName: string };
    device: { id: string; displayName: string };
    isServerOwner: boolean;
    serverOwner?: { id: string; displayName: string };
    /** Owner-only: the address a teammate last reached this server on, used to spot a stale Public URL
     *  override after the machine's LAN address changed. Absent for non-owners and until someone connects. */
    observedClientHost?: { host: string; at: string } | null;
    /** Authoritative server-wide stored-content usage. */
    storageUsageBytes: number;
    /** Configured server-wide stored-content ceiling. */
    maxStoredContentBytes: number;
    teams: MyTeamSummary[];
  }> {
    return this.request("/api/me");
  }

  async securityUpgradeInfo(): Promise<SecurityUpgradeInfo> {
    return this.request("/api/security/upgrade-info");
  }

  async completeTlsMigration(): Promise<{ deviceToken: string }> {
    return this.request("/api/security/complete-tls-migration", { method: "POST" });
  }

  async acceptInvite(inviteToken: string): Promise<InviteAcceptanceResponse> {
    return this.request("/api/invites/accept", {
      method: "POST",
      body: { inviteToken }
    });
  }

  async acceptInviteWithProof(input: {
    inviteToken: string;
    deviceId: string;
    deviceProof: string;
  }): Promise<InviteAcceptanceResponse> {
    return this.request("/api/invites/accept", {
      method: "POST",
      body: input
    });
  }

  async listFriends(): Promise<{ friends: FriendSummary[] }> {
    return this.request("/api/friends");
  }

  /** Newest-first audit page. Owner-only without teamId; team owner/admin with their teamId. */
  async listAuditEvents(options: { teamId?: string; limit?: number; offset?: number } = {}): Promise<{
    events: AuditEventSummary[];
    limit: number;
    offset: number;
  }> {
    const params = new URLSearchParams();
    if (options.teamId !== undefined) {
      params.set("teamId", options.teamId);
    }
    if (options.limit !== undefined) {
      params.set("limit", String(options.limit));
    }
    if (options.offset !== undefined) {
      params.set("offset", String(options.offset));
    }
    const query = params.toString();
    return this.request(query ? `/api/audit?${query}` : "/api/audit");
  }

  async revokeFriend(userId: string): Promise<{ ok: true }> {
    return this.request(`/api/friends/${userId}/revoke`, { method: "POST" });
  }

  async listTeams(): Promise<{ teams: TeamSummary[] }> {
    return this.request("/api/teams");
  }

  /** Every team on the server (id/name/slug only) - for pickers, e.g. the room ACL "Team" dropdown.
   *  Do not use for team-management UI, which needs ownerUserId/role from listTeams()/me(). */
  async listTeamDirectory(): Promise<{ teams: TeamDirectoryEntry[] }> {
    return this.request("/api/team-directory");
  }

  async createTeam(name: string): Promise<{ team: TeamSummary }> {
    return this.request("/api/teams", {
      method: "POST",
      body: { name }
    });
  }

  async addTeamMember(teamId: string, userId: string, role: "member" | "admin" = "member"): Promise<{ ok: true }> {
    return this.request(`/api/teams/${teamId}/members`, {
      method: "POST",
      body: { userId, role }
    });
  }

  async createInvite(teamId: string, role: "member" | "admin" = "member"): Promise<InviteLinkResponse> {
    return this.request(`/api/teams/${teamId}/invites`, {
      method: "POST",
      body: { role, expiresInMinutes: 60, maxUses: 1 }
    });
  }

  async createRoomInvite(roomId: string, preset: "reader" | "editor"): Promise<InviteLinkResponse> {
    return this.request(`/api/rooms/${roomId}/invites`, {
      method: "POST",
      body: { preset, expiresInMinutes: 60, maxUses: 1 }
    });
  }

  async createFriendInvite(): Promise<InviteLinkResponse> {
    return this.request("/api/invites", {
      method: "POST",
      body: { expiresInMinutes: 60, maxUses: 1 }
    });
  }

  async listMembers(teamId: string): Promise<{ members: TeamMemberSummary[] }> {
    return this.request(`/api/teams/${teamId}/members`);
  }

  async revokeMember(teamId: string, userId: string, reason?: string): Promise<{ ok: true }> {
    return this.request(`/api/teams/${teamId}/members/${userId}/revoke`, {
      method: "POST",
      body: { reason: reason ?? "Revoked from Vault Rooms plugin" }
    });
  }

  async join(inviteToken: string, displayName: string, deviceName: string): Promise<InviteJoinResponse> {
    return this.request("/api/join", {
      method: "POST",
      body: { inviteToken, displayName, deviceName }
    });
  }

  async listRooms(): Promise<{ rooms: RoomSummary[] }> {
    return this.request("/api/rooms");
  }

  async createRoom(input: CreateRoomInput): Promise<{ room: RoomSummary }> {
    return this.request("/api/rooms", {
      method: "POST",
      body: input
    });
  }

  async updateRoom(
    roomId: string,
    input: {
      name: string;
      type: "file" | "folder";
      sourcePath: string;
      mountName: string;
      conflictPolicy?: "keep_both" | "owner_wins";
      capabilities: Array<{ pluginId: string; displayName: string; mode: string; minVersion?: string }>;
      /** Omit to preserve the room's current sync mode. */
      crdtEnabled?: boolean;
      /** Omit to keep the room's current setting. */
      blockExecutables?: boolean;
      /** Omit to keep the room's list; null restores the built-in list. */
      blockedFileExtensions?: string[] | null;
    }
  ): Promise<{ room: RoomSummary }> {
    return this.request(`/api/rooms/${roomId}`, {
      method: "PATCH",
      body: input
    });
  }

  async grantAcl(roomId: string, input: { subjectType: "user" | "team"; subjectId: string; effect: "allow" | "deny"; preset?: "reader" | "editor" | "blocked"; permissions?: string[]; pathPattern: string }): Promise<{ aclRule: AclRuleSummary }> {
    return this.request(`/api/rooms/${roomId}/acl`, {
      method: "POST",
      body: input
    });
  }

  async listRoomAcl(roomId: string): Promise<{ aclRules: AclRuleSummary[] }> {
    return this.request(`/api/rooms/${roomId}/acl`);
  }

  async removeAcl(roomId: string, aclId: string): Promise<{ ok: true }> {
    return this.request(`/api/rooms/${roomId}/acl/${aclId}`, { method: "DELETE" });
  }

  async deleteRoom(roomId: string): Promise<{ ok: true }> {
    return this.request(`/api/rooms/${roomId}`, { method: "DELETE" });
  }

  async deleteTeam(teamId: string): Promise<{ ok: true }> {
    return this.request(`/api/teams/${teamId}`, { method: "DELETE" });
  }

  async listPathCollisions(roomId: string): Promise<{ groups: PathCollisionGroup[] }> {
    return this.request(`/api/rooms/${roomId}/path-collisions`);
  }

  async renameRoomFile(roomId: string, input: RenameRoomFileInput): Promise<RenameRoomFileResponse> {
    return this.request(`/api/rooms/${roomId}/files/rename`, { method: "POST", body: input });
  }

  // Appended to every GET below (2026-08-03 sync-widening): REST has no persistent handshake to
  // negotiate a capability the way the WS "hello" message does, so this build declares
  // extendedBinarySync and portablePaths fresh on each request instead. portablePaths means
  // collision entries can be retained without being reconciled onto the local filesystem.
  // Without extendedBinarySync the relay hides any path outside the
  // pre-widening whitelist from this request entirely, the same as it would for an older build
  // that never sends this at all.
  private static readonly CAPABILITIES_QUERY = "capabilities=extendedBinarySync,portablePaths";

  async listFiles(roomId: string): Promise<ListFilesResponse> {
    // Read the generation before the request so an answer that straddles a reconnect is ignored.
    const generation = this.rawBinaryCapability?.generation();
    const response = await this.request<ListFilesResponse>(`/api/rooms/${roomId}/files?${RelayApiClient.CAPABILITIES_QUERY}`);
    if (generation !== undefined) this.rawBinaryCapability?.setFromList(generation, response);
    return response;
  }

  async readFile(
    roomId: string,
    relativePath: string
  ): Promise<RemoteFileContent> {
    return this.request(
      `/api/rooms/${roomId}/files/content?path=${encodeURIComponent(relativePath)}&${RelayApiClient.CAPABILITIES_QUERY}`
    );
  }

  async writeFile(roomId: string, relativePath: string, baseVersion: number, content: string): Promise<{ ok: true; relativePath: string; version: number; sha256: string }> {
    return this.request(`/api/rooms/${roomId}/files/content`, {
      method: "PUT",
      body: { relativePath, baseVersion, content }
    });
  }

  /**
   * Reads exactly revision `ifVersion` as raw bytes. Returns `not_phase_c` for a 200 without the
   * raw digest header (a 0.3.0 relay) and `invalid` when the response disagrees with the request
   * or its own digests; the caller owns capability invalidation and retry. Permission, missing-file
   * and transport errors throw exactly as `readFile` does.
   */
  async readFileRawRevision(roomId: string, relativePath: string, ifVersion: number): Promise<RawRevisionRead> {
    let response: RawResponse;
    try {
      response = await this.rawRequest(
        `/api/rooms/${roomId}/files/raw?path=${encodeURIComponent(relativePath)}&ifVersion=${ifVersion}`,
        "GET"
      );
    } catch (error) {
      const conflict = error instanceof Error ? (error as Error & Record<string, unknown>) : undefined;
      if (conflict?.code === "VERSION_CONFLICT") {
        if (typeof conflict.serverVersion !== "number") return { kind: "invalid" };
        return {
          kind: "conflict",
          serverVersion: conflict.serverVersion,
          serverSha256: typeof conflict.serverSha256 === "string" ? conflict.serverSha256 : null
        };
      }
      throw error;
    }
    const rawDigest = response.headers["x-vault-rooms-raw-sha256"];
    if (rawDigest === undefined) return { kind: "not_phase_c" };
    const versionHeader = response.headers["x-vault-rooms-version"];
    const sha256 = response.headers["x-vault-rooms-sha256"];
    if (versionHeader === undefined || !/^\d+$/.test(versionHeader) || Number(versionHeader) !== ifVersion) {
      return { kind: "invalid" };
    }
    if (sha256 === undefined || !HEX_SHA256.test(sha256) || !HEX_SHA256.test(rawDigest)) return { kind: "invalid" };
    const bytes = new Uint8Array(response.arrayBuffer);
    if ((await sha256Hex(bytes)) !== rawDigest) return { kind: "invalid" };
    return { kind: "ok", bytes, version: ifVersion, sha256, rawSha256: rawDigest };
  }

  /** PUTs the original bytes. A 409 VERSION_CONFLICT becomes a `RawVersionConflictError`; other errors stay typed relay errors. */
  async writeFileRawBytes(
    roomId: string,
    relativePath: string,
    baseVersion: number,
    bytes: Uint8Array
  ): Promise<{ ok: true; relativePath: string; version: number; sha256: string }> {
    try {
      const response = await this.rawRequest(
        `/api/rooms/${roomId}/files/raw?path=${encodeURIComponent(relativePath)}&baseVersion=${baseVersion}`,
        "PUT",
        bytes,
        true,
        true
      );
      return response.json as { ok: true; relativePath: string; version: number; sha256: string };
    } catch (error) {
      const conflict = error instanceof Error ? (error as Error & Record<string, unknown>) : undefined;
      if (conflict?.code === "VERSION_CONFLICT") {
        // The relay omits serverVersion/serverSha256 for a writer that cannot read the file.
        throw new RawVersionConflictError(
          conflict.message,
          typeof conflict.serverVersion === "number" ? conflict.serverVersion : null,
          typeof conflict.serverSha256 === "string" ? conflict.serverSha256 : null
        );
      }
      throw error;
    }
  }

  /** Keep the version inside the guard so legacy relays cannot silently ignore the precondition. */
  async deleteJournalFile(roomId: string, relativePath: string, baseVersion: number, operationId?: string, expectedHashes?: readonly string[]): ReturnType<RelayFileApi["deleteFile"]> {
    return this.request(`/api/rooms/${roomId}/files/delete`, {
      method: "POST",
      body: { relativePath, guard: { baseVersion, operationId, expectedHashes } }
    });
  }

  async deleteFile(roomId: string, relativePath: string, baseVersion: number, guard?: FileDeleteGuard): ReturnType<RelayFileApi["deleteFile"]> {
    return this.request(`/api/rooms/${roomId}/files/delete`, {
      method: "POST",
      // A relay that predates guarded deletes rejects the missing top-level version.
      body: guard && !guard.byHistory ? { relativePath, guard: { baseVersion, ...guard } } : { relativePath, baseVersion, expectedHashes: guard?.expectedHashes }
    });
  }

  private async request<T = unknown>(
    path: string,
    options: { method?: string; body?: unknown } = {},
    allowPinnedRecovery = true
  ): Promise<T> {
    const headers = {
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(options.body ? { "content-type": "application/json" } : {})
    };
    let response: Awaited<ReturnType<typeof pinnedRequest>> | Awaited<ReturnType<typeof requestUrl>>;
    let pinned: PinnedServerInfo | undefined;
    try {
      pinned = this.resolvePinned();
      response = pinned
        ? await pinnedRequest(pinned, {
            url: `${this.baseUrl}${path}`,
            method: options.method ?? "GET",
            headers,
            body: options.body ? JSON.stringify(options.body) : undefined
          })
        : await requestUrl({
            url: `${this.baseUrl}${path}`,
            method: options.method ?? "GET",
            headers,
            throw: false,
            body: options.body ? JSON.stringify(options.body) : undefined
          });
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (allowPinnedRecovery && pinned && this.onPinnedTransportFailure) {
        const decision = await this.onPinnedTransportFailure(normalized);
        if (decision === "retry") {
          return this.request(path, options, false);
        }
      }
      throw normalized;
    }
    // A well-behaved relay always answers with JSON (success or error envelope), but a network-
    // level proxy, an empty response, or a truncated body could hand back something that isn't -
    // response.json() throws a raw SyntaxError for that, which would bypass toRelayError()'s
    // UNAUTHORIZED handling entirely and surface a confusing low-level error to the caller instead
    // of a clean, actionable one.
    let body: unknown;
    try {
      body = response.json;
    } catch {
      throw toRelayError(undefined, response.status, "Unexpected non-JSON response from relay");
    }
    if (response.status < 200 || response.status >= 300) {
      const error = toRelayError(body, response.status);
      if (error.code === "UNAUTHORIZED") {
        this.onUnauthorized?.();
      }
      throw error;
    }
    this.onAuthenticated?.();
    return body as T;
  }

  private async rawRequest(
    path: string,
    method: "GET" | "PUT",
    body?: Uint8Array,
    allowPinnedRecovery = true,
    parseJson = false
  ): Promise<RawResponse> {
    const headers = {
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/octet-stream" } : {})
    };
    // `!== undefined`, not truthiness: a zero-byte upload is still an upload.
    const requestBody = body !== undefined
      ? (body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer)
      : undefined;
    let response: Awaited<ReturnType<typeof pinnedRawRequest>> | Awaited<ReturnType<typeof requestUrl>>;
    let pinned: PinnedServerInfo | undefined;
    try {
      pinned = this.resolvePinned();
      response = pinned
        ? await pinnedRawRequest(pinned, { url: `${this.baseUrl}${path}`, method, headers, body: requestBody })
        : await requestUrl({ url: `${this.baseUrl}${path}`, method, headers, throw: false, body: requestBody });
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (allowPinnedRecovery && pinned && this.onPinnedTransportFailure) {
        const decision = await this.onPinnedTransportFailure(normalized);
        if (decision === "retry") {
          return this.rawRequest(path, method, body, false, parseJson);
        }
      }
      throw normalized;
    }
    if (response.status < 200 || response.status >= 300) {
      let errorBody: unknown;
      try {
        errorBody = response.json;
      } catch {
        errorBody = undefined;
      }
      const error = toRelayError(errorBody, response.status);
      if (error.code === "UNAUTHORIZED") {
        this.onUnauthorized?.();
      }
      throw error;
    }
    this.onAuthenticated?.();
    // A successful raw GET body is bytes: only the JSON answer of a write is parsed.
    let json: unknown;
    if (parseJson) {
      try {
        json = response.json;
      } catch {
        json = undefined;
      }
    }
    return { status: response.status, json, arrayBuffer: response.arrayBuffer, headers: lowerCaseHeaders(response.headers) };
  }
}

type RawResponse = { status: number; json: unknown; arrayBuffer: ArrayBuffer; headers: Record<string, string> };

export type RawRevisionRead =
  | { kind: "ok"; bytes: Uint8Array; version: number; sha256: string; rawSha256: string }
  | { kind: "conflict"; serverVersion: number; serverSha256: string | null }
  | { kind: "not_phase_c" }
  | { kind: "invalid" };

/** A raw PUT lost a version race. The relay omits the server metadata for a writer without read access, hence `null`. */
export class RawVersionConflictError extends Error {
  readonly code = "VERSION_CONFLICT" as const;
  constructor(
    message: string,
    readonly serverVersion: number | null,
    readonly serverSha256: string | null
  ) {
    super(message);
    this.name = "RawVersionConflictError";
  }
}

const HEX_SHA256 = /^[0-9a-f]{64}$/;

// Web Crypto hashes off the UI thread. `@vault-rooms/protocol`'s rawSha256 is synchronous, so a large download would
// freeze Obsidian while it is checked.
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function lowerCaseHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const lowered: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) lowered[name.toLowerCase()] = value;
  return lowered;
}

export function requestUrlWithTimeout(request: RequestUrlParam, timeoutMs: number): Promise<Awaited<ReturnType<typeof requestUrl>>> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(
      () => reject(Object.assign(new Error("Request timed out."), { code: "ETIMEDOUT" })),
      timeoutMs
    );
    requestUrl(request).then(
      (response) => {
        window.clearTimeout(timeout);
        resolve(response);
      },
      (error: unknown) => {
        window.clearTimeout(timeout);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

type RelayErrorBody = { error?: { message?: string; code?: string; details?: Record<string, unknown> } };

function toRelayError(body: unknown, status: number, fallbackMessage = "Relay request failed"): Error & { code?: string } {
  const errorBody = body as RelayErrorBody | undefined;
  const error = new Error(errorBody?.error?.message ?? fallbackMessage) as Error & Record<string, unknown>;
  error.code = errorBody?.error?.code;
  if (errorBody?.error?.details && typeof errorBody.error.details === "object") {
    Object.assign(error, errorBody.error.details);
  }
  error.httpStatus = status;
  return error;
}
