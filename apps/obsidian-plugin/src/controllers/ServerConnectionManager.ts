import { Notice } from "obsidian";
import { createInviteAcceptanceProof, type IdentityRotationRecord, type MigrationMode } from "@vault-rooms/protocol";
import { verifyRotationRecord, type OwnerRecoveryOperation } from "vault-rooms-relay/embedded-core";
import { RelayApiClient } from "../apiClient.js";
import { runConnectionDiagnostics, type ConnectionDiagnosticsReport } from "../connectionDiagnostics.js";
import {
  LanShareReachabilityMonitor,
  probeLanShareTarget,
  type LanShareProbeTarget,
  type LanShareReachability
} from "../lanShareReachability.js";
import { classifyLanAddress } from "../lanAddress.js";
import { RawBinaryCapability } from "../rawBinaryCapability.js";
import {
  assertPinMaterial,
  fetchRotationProbe,
  InvalidPinMaterialError,
  type PinnedInviteInfo,
  type PinnedServerInfo
} from "../pinnedTransport.js";
import { activeServer, isOwnEmbeddedServerConnection, type ServerConnection } from "../settings.js";
import { EmbeddedRelayServer, type EmbeddedServerStatus } from "../serverManager.js";
import type { PluginContext } from "./PluginContext.js";
import { lanDiscoveryUnavailableReason, userFacingError } from "../errorMessages.js";
import {
  LanDiscoveryResponder,
  resolveLanDiscoveryClientInterface,
  resolveLanDiscoveryHostInterface,
  startLanDiscovery,
  type LanDiscoverySearch
} from "../lanDiscovery.js";

type ServerConnectionManagerContext = Pick<
  PluginContext,
  "app" | "manifest" | "settings" | "saveSettings" | "renderOpenRoomsViews" | "openJoinServer" | "removeSavedConnection"
> & {
  showPinMismatch?: (server: ServerConnection, presentedSpkiSha256: string) => void;
  createLanDiscoveryResponder?: (endpoint: {
    serverId: string;
    transport: "http" | "https";
    port: number;
    interfaceAddress?: string;
  }) => Pick<LanDiscoveryResponder, "start" | "stop">;
  resolveLanDiscoveryInterface?: (baseUrl: string) => Promise<string | undefined>;
  startLanDiscovery?: (serverId: string, interfaceAddress?: string) => LanDiscoverySearch;
  resolveLanDiscoveryClientInterface?: (baseUrl: string) => Promise<string | undefined>;
};

export type ServerActionOptions = { notify?: boolean };

/** Owns the embedded relay server lifecycle and per-server RelayApiClient construction/revocation. */
export class ServerConnectionManager {
  /** Connections whose missing SecretStorage token was already reported this session. */
  private readonly credentialsMissingNotified = new Set<string>();
  private embeddedServer: EmbeddedRelayServer | null = null;
  private readonly lanShareReachability: LanShareReachabilityMonitor;
  private suppressLanShareRender = false;
  private lanDiscoveryResponder: Pick<LanDiscoveryResponder, "start" | "stop"> | null = null;
  private lanDiscoveryState: { available: boolean; error?: string } = { available: false };
  /** Connection ids whose pin-mismatch prompt is being raised right now - see the catch in
   *  handlePinnedConnectionFailure. */
  private readonly pinMismatchPromptsInFlight = new Set<string>();

  /** One raw-binary capability per saved server id. `apiFor` builds a new client per call, so the state lives here. */
  private readonly rawBinaryCapabilities = new Map<string, RawBinaryCapability>();

  constructor(private readonly ctx: ServerConnectionManagerContext) {
    this.lanShareReachability = new LanShareReachabilityMonitor(probeLanShareTarget, () => {
      if (!this.suppressLanShareRender) {
        this.ctx.renderOpenRoomsViews();
      }
    });
  }

  getServerStatus(): EmbeddedServerStatus {
    const status = this.embeddedServer?.getStatus() ?? { running: false };
    return status.running
      ? {
          ...status,
          lanDiscoveryAvailable: this.lanDiscoveryState.available,
          ...(this.lanDiscoveryState.error ? { lanDiscoveryError: this.lanDiscoveryState.error } : {})
        }
      : status;
  }

  async startEmbeddedServer(options: ServerActionOptions = {}): Promise<EmbeddedServerStatus> {
    const server = this.getOrCreateEmbeddedServer();
    const previousPinnedPort = this.ctx.settings.server.pinnedPort;
    const previousTlsPort = this.ctx.settings.server.tlsPort;
    const status = await server.start(this.ctx.settings.server);
    this.ctx.renderOpenRoomsViews();
    if (status.running) {
      if (!this.lanDiscoveryResponder) {
        const url = new URL(status.localUrl);
        const endpoint = {
          serverId: status.serverId,
          transport: url.protocol === "https:" ? "https" as const : "http" as const,
          port: Number.parseInt(url.port, 10),
          interfaceAddress: status.lanUrl
            ? await (this.ctx.resolveLanDiscoveryInterface ?? resolveLanDiscoveryHostInterface)(status.lanUrl)
            : undefined
        };
        const responder = this.ctx.createLanDiscoveryResponder?.(endpoint) ?? new LanDiscoveryResponder(endpoint);
        this.lanDiscoveryResponder = responder;
        try {
          await responder.start();
          this.lanDiscoveryState = { available: true };
        } catch (error) {
          responder.stop();
          this.lanDiscoveryResponder = null;
          this.lanDiscoveryState = { available: false, error: lanDiscoveryUnavailableReason(error) };
        }
      }
      const pinnedPortChanged = !this.ctx.settings.server.port && status.port !== this.ctx.settings.server.pinnedPort;
      const embeddedConnection = this.ctx.settings.servers.find(
        (saved) => saved.isServerOwner && saved.serverId === status.serverId
      );
      const embeddedMarkerChanged =
        embeddedConnection !== undefined && this.ctx.settings.embeddedServerConnectionId !== embeddedConnection.id;
      if (pinnedPortChanged) {
        this.ctx.settings.server.pinnedPort = status.port;
      }
      if (embeddedMarkerChanged) {
        this.ctx.settings.embeddedServerConnectionId = embeddedConnection.id;
      }
      if (pinnedPortChanged || previousTlsPort !== this.ctx.settings.server.tlsPort || embeddedMarkerChanged) {
        await this.ctx.saveSettings();
      }
      if (status.portPinChanged) {
        const reason =
          status.portPinFallbackReason === "zombie"
            ? "The old port still looks like a previous Vault Rooms server instance."
            : status.portPinFallbackReason === "occupied"
              ? "The old port is occupied by another app."
              : "The old port is occupied.";
        new Notice(
          `Vault Rooms server moved from port ${previousPinnedPort} to ${status.port}. ${reason} Invite links and saved logins that reference the old port may need regenerating.`,
          0
        );
      }
      if (options.notify !== false) {
        new Notice("Vault Rooms is ready to share.");
      }
      this.refreshLanShareReachability();
      this.ctx.renderOpenRoomsViews();
    }
    return this.getServerStatus();
  }

  async stopEmbeddedServer(options: ServerActionOptions = {}): Promise<void> {
    this.lanDiscoveryResponder?.stop();
    this.lanDiscoveryResponder = null;
    this.lanDiscoveryState = { available: false };
    await this.embeddedServer?.stop();
    this.lanShareReachability.clear();
    if (options.notify !== false) {
      new Notice("Vault Rooms server stopped.");
    }
  }

  /**
   * Best-effort teardown for plugin unload. Both this method and
   * `{ notify: false }` suppress the generic stopped Notice; only this teardown
   * method also suppresses the reachability-clear render callback.
   */
  async stopSilently(): Promise<void> {
    this.lanDiscoveryResponder?.stop();
    this.lanDiscoveryResponder = null;
    this.lanDiscoveryState = { available: false };
    await this.embeddedServer?.stop();
    this.suppressLanShareRender = true;
    try {
      this.lanShareReachability.clear();
    } finally {
      this.suppressLanShareRender = false;
    }
  }

  async enableTlsMigration(mode: MigrationMode): Promise<EmbeddedServerStatus> {
    const status = await this.getOrCreateEmbeddedServer().enableTlsMigration(mode);
    await this.ctx.saveSettings();
    this.ctx.renderOpenRoomsViews();
    this.refreshLanShareReachability();
    return status;
  }

  async enforceTls(): Promise<EmbeddedServerStatus> {
    const status = await this.getOrCreateEmbeddedServer().enforceTls();
    this.ctx.renderOpenRoomsViews();
    this.refreshLanShareReachability();
    return status;
  }

  async rotateIdentity(): Promise<EmbeddedServerStatus> {
    const status = await this.getOrCreateEmbeddedServer().rotateIdentity();
    this.ctx.renderOpenRoomsViews();
    this.refreshLanShareReachability();
    return status;
  }

  getLanShareReachability(): LanShareReachability {
    return this.lanShareReachability.getState();
  }

  refreshLanShareReachability(force = false): void {
    this.lanShareReachability.check(this.getLanShareProbeTarget(), force);
  }

  async assertLanShareReachable(): Promise<void> {
    await this.lanShareReachability.require(this.getLanShareProbeTarget());
  }

  private getLanShareProbeTarget(): LanShareProbeTarget | undefined {
    return embeddedLanShareProbeTarget(this.getServerStatus());
  }

  private getOrCreateEmbeddedServer(): EmbeddedRelayServer {
    if (!this.embeddedServer) {
      const pluginDir = this.ctx.manifest.dir ?? `${this.ctx.app.vault.configDir}/plugins/${this.ctx.manifest.id}`;
      this.embeddedServer = new EmbeddedRelayServer(this.ctx.app.vault.adapter, `${pluginDir}/server-data/relay.sqlite`);
    }
    return this.embeddedServer;
  }

  getActiveServer(): ServerConnection | undefined {
    return activeServer(this.ctx.settings);
  }

  findInviteServer(baseUrl: string, serverId?: string): ServerConnection | undefined {
    const activeServers = this.ctx.settings.servers.filter((server) => server.status === "active" && !server.credentialsMissing);
    if (serverId) {
      return activeServers.find((server) => server.serverId === serverId);
    }
    return activeServers.find((server) => normalizeBaseUrl(server.baseUrl) === normalizeBaseUrl(baseUrl));
  }

  async updateServerAddress(serverId: string, address: string): Promise<ServerConnection> {
    const server = this.ctx.settings.servers.find((candidate) => candidate.id === serverId);
    if (!server) {
      throw new Error("Saved server not found.");
    }
    this.assertRemoteConnection(server);
    const baseUrl = normalizeReplacementServerUrl(address, server);
    const identity = await new RelayApiClient(
      baseUrl,
      server.deviceToken,
      undefined,
      pinnedInfoForServer(server)
    ).me();
    if (server.serverId && identity.serverId !== server.serverId) {
      throw new Error("That address belongs to a different Vault Rooms server.");
    }
    if (identity.user.id !== server.userId || identity.device.id !== server.deviceId) {
      throw new Error("The saved login was not accepted as the same user and device at that address.");
    }
    const candidate: ServerConnection = {
      ...server,
      baseUrl,
      serverId: identity.serverId ?? server.serverId,
      lastSuccessfulConnectionAt: new Date().toISOString()
    };
    await this.persistConnectionReplacement(server, candidate);
    return candidate;
  }

  async findServerOnLan(connectionId: string): Promise<ServerConnection> {
    const server = this.ctx.settings.servers.find((candidate) => candidate.id === connectionId);
    if (!server) {
      throw new Error("Saved server not found.");
    }
    this.assertRemoteConnection(server);
    if (server.securityMode !== "pinned-tls") {
      throw new Error("Find server on LAN requires pinned TLS. Update this legacy server address manually.");
    }
    if (!server.serverId) {
      throw new Error("This saved server has no stable identity. Use a fresh invite link.");
    }
    const pin = pinnedInfoForServer(server);
    if (!pin) {
      throw new Error("This saved server is missing pinned TLS identity data. Use a fresh invite link.");
    }
    const interfaceAddress = await (
      this.ctx.resolveLanDiscoveryClientInterface ?? resolveLanDiscoveryClientInterface
    )(server.baseUrl);
    const search = (this.ctx.startLanDiscovery ?? startLanDiscovery)(server.serverId, interfaceAddress);
    const candidates = await search.result;
    if (candidates.length === 0) {
      throw new Error("No matching Vault Rooms server responded on this LAN.");
    }

    let verifiedBaseUrl: string | undefined;
    for (const candidate of candidates) {
      if (candidate.transport !== "https") continue;
      try {
        const identity = await new RelayApiClient(
          candidate.baseUrl,
          server.deviceToken,
          undefined,
          pin
        ).me();
        if (
          identity.serverId === server.serverId &&
          identity.user.id === server.userId &&
          identity.device.id === server.deviceId
        ) {
          verifiedBaseUrl = candidate.baseUrl;
          break;
        }
      } catch {
        // Try another interface advertised by the same host.
      }
    }
    if (!verifiedBaseUrl) {
      throw new Error("Discovered a response, but could not verify the saved server identity.");
    }

    const candidate: ServerConnection = {
      ...server,
      baseUrl: verifiedBaseUrl,
      lastSuccessfulConnectionAt: new Date().toISOString()
    };
    await this.persistConnectionReplacement(server, candidate);
    return candidate;
  }

  async findInviteServerOnLan(pin: PinnedInviteInfo, advertisedBaseUrl?: string): Promise<string> {
    assertPinMaterial(pin);
    const interfaceAddress = advertisedBaseUrl
      ? await (this.ctx.resolveLanDiscoveryClientInterface ?? resolveLanDiscoveryClientInterface)(advertisedBaseUrl)
      : undefined;
    const search = (this.ctx.startLanDiscovery ?? startLanDiscovery)(pin.serverId, interfaceAddress);
    const candidates = await search.result;
    if (candidates.length === 0) {
      throw new Error("No matching Vault Rooms server responded on this LAN.");
    }
    for (const candidate of candidates) {
      if (candidate.transport !== "https") continue;
      try {
        await new RelayApiClient(candidate.baseUrl, undefined, undefined, pin).testConnection();
        return candidate.baseUrl;
      } catch {
        // Try the next interface.
      }
    }
    throw new Error("Discovered a response, but could not verify the invite server identity.");
  }

  private assertRemoteConnection(server: ServerConnection): void {
    if (server.id === this.ownEmbeddedServerId()) {
      throw new Error("Change this computer's advertised address in Public URL override.");
    }
  }

  async resolveInviteServer(baseUrl: string, serverId?: string): Promise<ServerConnection | undefined> {
    const direct = this.findInviteServer(baseUrl, serverId);
    if (direct || !serverId) {
      return direct;
    }

    const legacyCandidates = this.ctx.settings.servers.filter((server) => server.status === "active" && !server.credentialsMissing && !server.serverId);
    for (const server of legacyCandidates) {
      let identity: Awaited<ReturnType<RelayApiClient["me"]>>;
      try {
        identity = await new RelayApiClient(server.baseUrl, server.deviceToken).me();
      } catch {
        // A legacy saved server is queried only at its own URL. A failed identity lookup means it
        // is not safe to send that token to the pinned invite endpoint.
        continue;
      }
      if (identity.serverId !== serverId) {
        continue;
      }
      const candidate = { ...server, serverId };
      await this.persistConnectionReplacement(server, candidate);
      Object.assign(server, candidate);
      return server;
    }
    return undefined;
  }

  async acceptInviteForServer(
    server: ServerConnection,
    inviteToken: string,
    baseUrl = server.baseUrl,
    pin?: PinnedInviteInfo
  ) {
    if (pin) {
      assertPinMaterial(pin);
    }
    const candidate: ServerConnection = pin
      ? {
          ...server,
          baseUrl,
          securityMode: "pinned-tls",
          serverId: pin.serverId,
          tlsName: pin.tlsName,
          identityCertificateDer: pin.identityCertificateDer,
          pinnedIdentitySpkiSha256: pin.pinnedIdentitySpkiSha256,
          appliedRotationIds: server.serverId === pin.serverId ? (server.appliedRotationIds ?? []) : [],
          securityState: "ok"
        }
      : { ...server, baseUrl };
    const savedPin = pinnedInfoForServer(server);
    const inviteMatchesSavedPin =
      pin !== undefined &&
      savedPin !== undefined &&
      savedPin.tlsName === pin.tlsName &&
      savedPin.identityCertificateDer === pin.identityCertificateDer &&
      savedPin.pinnedIdentitySpkiSha256 === pin.pinnedIdentitySpkiSha256;
    const result =
      pin && !inviteMatchesSavedPin
        ? await new RelayApiClient(candidate.baseUrl, undefined, undefined, pinnedInfoForServer(candidate)).acceptInviteWithProof({
            inviteToken,
            deviceId: server.deviceId,
            deviceProof: createInviteAcceptanceProof(server.deviceToken, {
              deviceId: server.deviceId,
              serverId: pin.serverId,
              inviteToken,
              identitySpkiSha256: pin.pinnedIdentitySpkiSha256
            })
          })
        : await new RelayApiClient(
            candidate.baseUrl,
            candidate.deviceToken,
            undefined,
            pinnedInfoForServer(candidate)
          ).acceptInvite(inviteToken);
    if (!pin && !result.deviceToken && candidate.baseUrl === server.baseUrl) {
      return result;
    }
    if (result.deviceToken) {
      candidate.deviceToken = result.deviceToken;
    }
    await this.persistConnectionReplacement(server, candidate);
    return result;
  }

  async migrateConnection(server: ServerConnection): Promise<ServerConnection> {
    const info = await new RelayApiClient(server.baseUrl, server.deviceToken).securityUpgradeInfo();
    if (server.serverId && server.serverId !== info.serverId) {
      throw new Error("TLS upgrade belongs to a different server identity.");
    }
    const pin: PinnedInviteInfo = {
      serverId: info.serverId,
      tlsName: info.tlsName,
      identityCertificateDer: info.identityCertificateDer,
      pinnedIdentitySpkiSha256: info.identitySpkiSha256
    };
    assertPinMaterial(pin);
    const candidate: ServerConnection = {
      ...server,
      baseUrl: info.httpsUrl,
      securityMode: "pinned-tls",
      serverId: info.serverId,
      tlsName: info.tlsName,
      identityCertificateDer: info.identityCertificateDer,
      pinnedIdentitySpkiSha256: info.identitySpkiSha256,
      appliedRotationIds: server.serverId === info.serverId ? (server.appliedRotationIds ?? []) : [],
      securityState: "migrating"
    };
    const completed = await new RelayApiClient(candidate.baseUrl, candidate.deviceToken, undefined, pin).completeTlsMigration();
    candidate.deviceToken = completed.deviceToken;
    candidate.securityState = "ok";
    candidate.lastSuccessfulConnectionAt = new Date().toISOString();
    return await this.persistConnectionReplacement(server, candidate);
  }

  async handlePinnedConnectionFailure(server: ServerConnection, originalError: Error): Promise<ServerConnection | null> {
    // Every read below comes from the saved connection, never from the (possibly pre-replacement)
    // object the caller happens to hold: deriving the next state from stale fields is what rolled
    // settings back onto a superseded pin, rotation history, or an already-invalidated device token.
    const current = this.currentConnection(server);
    let probe: Awaited<ReturnType<typeof fetchRotationProbe>>;
    try {
      probe = await fetchRotationProbe(current.baseUrl);
    } catch {
      throw originalError;
    }
    if (probe.presentedSpkiSha256 === current.pinnedIdentitySpkiSha256) {
      throw originalError;
    }

    try {
      if (!current.serverId || !current.pinnedIdentitySpkiSha256 || !current.identityCertificateDer) {
        throw new Error("Saved pinned server identity is incomplete.");
      }
      const body = probe.body as { serverId?: unknown; rotations?: unknown };
      if (body.serverId !== current.serverId || !Array.isArray(body.rotations)) {
        throw new Error("Rotation response belongs to a different server.");
      }
      let workingPin = current.pinnedIdentitySpkiSha256;
      let workingCertificate = current.identityCertificateDer;
      const applied = new Set(current.appliedRotationIds ?? []);
      const responseIds = new Set<string>();
      const rotations = body.rotations.map((value) => {
        const record = value as IdentityRotationRecord;
        if (!record?.rotationId || record.serverId !== current.serverId || responseIds.has(record.rotationId)) {
          throw new Error("Identity rotation replay detected.");
        }
        responseIds.add(record.rotationId);
        return record;
      });
      let rotationIndex = 0;
      let appliedPrefixNewPin: string | undefined;
      while (rotationIndex < rotations.length && applied.has(rotations[rotationIndex]!.rotationId)) {
        const historical = rotations[rotationIndex]!;
        if (appliedPrefixNewPin !== undefined && historical.oldIdentitySpkiSha256 !== appliedPrefixNewPin) {
          throw new Error("Identity rotation replay detected.");
        }
        appliedPrefixNewPin = historical.newIdentitySpkiSha256;
        rotationIndex += 1;
      }
      if (appliedPrefixNewPin !== undefined && appliedPrefixNewPin !== workingPin) {
        throw new Error("Applied identity rotation history does not reach the saved pin.");
      }
      for (; rotationIndex < rotations.length; rotationIndex += 1) {
        const record = rotations[rotationIndex]!;
        if (applied.has(record.rotationId)) {
          throw new Error("Identity rotation replay detected.");
        }
        if (record.oldIdentitySpkiSha256 !== workingPin) {
          throw new Error("Identity rotation chain is incomplete or out of order.");
        }
        await verifyRotationRecord(record, workingPin, workingCertificate, applied);
        applied.add(record.rotationId);
        workingPin = record.newIdentitySpkiSha256;
        workingCertificate = record.newIdentityCertificateDer;
      }
      if (workingPin !== probe.presentedSpkiSha256) {
        throw new Error("No valid signed rotation reaches the presented server identity.");
      }
      const candidate: ServerConnection = {
        ...current,
        pinnedIdentitySpkiSha256: workingPin,
        identityCertificateDer: workingCertificate,
        appliedRotationIds: [...applied],
        securityState: "ok"
      };
      // Derived from `current`, persisted against `server`: the saved connection is the source of
      // truth, and the caller's own object is mirrored so it stops retrying with stale material.
      return await this.persistConnectionReplacement(server, candidate);
    } catch {
      // A single user action can produce many failing requests against the same unverifiable
      // identity (mountRoom pushes one pre-existing file at a time), and each one lands here. The
      // prompt is per-connection, not per-request: raise it only on the transition into
      // pin_mismatch. The in-flight set covers the await below, because concurrent failures would
      // otherwise all read the pre-persistence state and each open a modal; afterwards the
      // persisted state itself is the guard. markSuccessfulPinnedConnection and a verified rotation
      // both clear it, so a later genuine mismatch still prompts.
      const alreadyPrompted = current.securityState === "pin_mismatch" || this.pinMismatchPromptsInFlight.has(current.id);
      this.pinMismatchPromptsInFlight.add(current.id);
      let persisted: ServerConnection;
      try {
        persisted = await this.persistConnectionReplacement(server, { ...current, securityState: "pin_mismatch" });
      } finally {
        // Cleared unconditionally: on a persistence failure the state is rolled back to whatever it
        // was, and a later failure should be free to prompt again.
        this.pinMismatchPromptsInFlight.delete(current.id);
      }
      if (alreadyPrompted) {
        return null;
      }
      if (this.ctx.showPinMismatch) {
        this.ctx.showPinMismatch(persisted, probe.presentedSpkiSha256);
      } else {
        const { PinMismatchModal } = await import("../modals/PinMismatchModal.js");
        new PinMismatchModal(this.ctx.app, persisted, probe.presentedSpkiSha256, {
          onJoinWithNewInvite: this.ctx.openJoinServer,
          onRemoveSavedConnection: this.ctx.removeSavedConnection
            ? () => this.ctx.removeSavedConnection!(persisted)
            : undefined
        }).open();
      }
      return null;
    }
  }

  /**
   * Applies a replacement to the *one* object that represents this saved connection, in place.
   * Swapping a fresh object into settings.servers stranded every holder of the previous one - the
   * sync engine's callbacks, the live WebSocket, the panel - on superseded state, and a later write
   * derived from such a holder rolled the saved connection back (worst case: onto the device token
   * the relay invalidated during TLS migration). `original` is mirrored too, so a caller still
   * holding a pre-replacement object converges instead of retrying with stale material.
   */
  private async persistConnectionReplacement(
    original: ServerConnection,
    candidate: ServerConnection
  ): Promise<ServerConnection> {
    const target = this.currentConnection(original);
    // New token, URL or pin: whatever the old credentials negotiated no longer describes this connection.
    this.rawBinaryCapabilities.get(target.id)?.invalidate();
    const targetSnapshot: ServerConnection = { ...target };
    const originalSnapshot: ServerConnection = { ...original };
    applyConnectionState(target, candidate);
    if (original !== target) {
      applyConnectionState(original, candidate);
    }
    try {
      await this.ctx.saveSettings();
    } catch (error) {
      applyConnectionState(target, targetSnapshot);
      if (original !== target) {
        applyConnectionState(original, originalSnapshot);
      }
      throw error;
    }
    return target;
  }

  /** Same-process read, no network round-trip - see EmbeddedRelayServer.getBootstrapPin(). */
  getBootstrapPin(): string | null {
    return this.getOrCreateEmbeddedServer().getBootstrapPin();
  }

  recoverEmbeddedOwnerDevice(deviceName: string, pending?: OwnerRecoveryOperation[]) {
    return this.getOrCreateEmbeddedServer().recoverOwnerDevice(deviceName, pending);
  }

  revokeRecoveredEmbeddedOwnerDevice(deviceId: string): Promise<void> {
    return this.getOrCreateEmbeddedServer().revokeRecoveredOwnerDevice(deviceId);
  }

  /** Compacts the embedded relay database. */
  reclaimEmbeddedStorage(): Promise<void> {
    return this.getOrCreateEmbeddedServer().reclaimStorage();
  }

  async restoreEmbeddedLegacyV01Backup(): Promise<EmbeddedServerStatus> {
    const status = await this.getOrCreateEmbeddedServer().restoreLegacyV01Backup();
    this.ctx.renderOpenRoomsViews();
    this.refreshLanShareReachability();
    return status;
  }

  /**
   * Whether this device has already bootstrapped its own hosted server. Bootstrap is a one-time
   * action per device install (the embedded server is a singleton - one process, one database, one
   * owner identity - so there is no such thing as "another" server to set up on top of it), and the
   * created owner identity is permanent: the underlying database keeps its owner forever, even
   * across Stop/Start, so re-running setup against it always fails ("Bootstrap has already been
   * completed"). The panel uses this to stop offering "Set up server" once it would only ever fail.
   */
  hasOwnServer(): boolean {
    return this.ownEmbeddedServerId() !== undefined;
  }

  ownEmbeddedServerId(): string | undefined {
    // A connection whose token is missing from SecretStorage can't act as the owner: leaving it out lets the panel
    // offer Recover access for this computer's own relay.
    const usable = this.ctx.settings.servers.filter((server) => !server.credentialsMissing);
    const markedId = this.ctx.settings.embeddedServerConnectionId;
    if (markedId && usable.some((server) => server.id === markedId)) {
      return markedId;
    }
    return usable.find(isOwnEmbeddedServerConnection)?.id;
  }

  async testConnection(baseUrl: string, pin?: PinnedServerInfo): Promise<void> {
    if (pin) assertPinMaterial(pin);
    await new RelayApiClient(baseUrl, undefined, undefined, pin).testConnection();
    new Notice(`Connected to Vault Rooms`);
  }

  /** Structured "Test connection" (ROADMAP P1 #4): probes URL/reachability/identity/login and
   *  reports which step failed. Deliberately side-effect-free - no pinned-transport recovery, no
   *  markServerRevoked - so running diagnostics never mutates the saved connection it inspects;
   *  invalid pin material surfaces inside the reach step (pinnedRequest asserts it) instead of
   *  throwing before any step can report. */
  async diagnoseConnection(baseUrl: string, pin?: PinnedServerInfo, deviceToken?: string): Promise<ConnectionDiagnosticsReport> {
    const probe = new RelayApiClient(baseUrl, deviceToken, undefined, pin);
    return runConnectionDiagnostics(baseUrl, {
      pinned: Boolean(pin),
      fetchHealth: () => probe.fetchHealthRaw(),
      ...(deviceToken
        ? {
            fetchMe: async () => {
              await probe.me();
            }
          }
        : {})
    });
  }

  rawBinaryCapabilityFor(server: ServerConnection): RawBinaryCapability {
    let capability = this.rawBinaryCapabilities.get(server.id);
    if (!capability) {
      capability = new RawBinaryCapability(server.id);
      this.rawBinaryCapabilities.set(server.id, capability);
    }
    return capability;
  }

  /** Drops the state of a server that was removed. Credential replacement invalidates in place instead, so live holders keep one instance. */
  forgetRawBinaryCapability(serverId: string): void {
    this.rawBinaryCapabilities.get(serverId)?.invalidate();
    this.rawBinaryCapabilities.delete(serverId);
  }

  apiFor(server: ServerConnection): RelayApiClient {
    return new RelayApiClient(
      server.baseUrl,
      server.deviceToken,
      () => this.markServerRevoked(server),
      // Resolved per request, and resolved against *live settings by id* rather than the captured
      // `server` object: persistConnectionReplacement stores a brand-new object in settings.servers
      // and only patches the one object handed to it, so a closure over an older object would go
      // stale again on the next rotation. Snapshotting here is what stranded the long-lived
      // VaultSyncEngine client on a superseded identity - see RelayApiClient's `pinned` parameter.
      () => pinnedInfoForServer(this.currentConnection(server)),
      server.securityMode === "pinned-tls" ? () => this.markSuccessfulPinnedConnection(server) : undefined,
      server.securityMode === "pinned-tls" ? (error) => this.recoverPinnedTransport(server, error) : undefined,
      this.rawBinaryCapabilityFor(server)
    );
  }

  private currentConnection(server: ServerConnection): ServerConnection {
    return this.ctx.settings.servers.find((saved) => saved.id === server.id) ?? server;
  }

  markSuccessfulPinnedConnection(server: ServerConnection): void {
    const current = this.currentConnection(server);
    if (current.securityMode !== "pinned-tls") return;
    const state = { lastSuccessfulConnectionAt: new Date().toISOString(), securityState: "ok" } as const;
    Object.assign(current, state);
    // A caller may still hold a pre-replacement object; without this its own view stays stale even
    // though the connection just verified successfully.
    if (server !== current) Object.assign(server, state);
    void this.ctx.saveSettings();
  }

  private async recoverPinnedTransport(server: ServerConnection, originalError: Error): Promise<"retry" | "normal" | "stop"> {
    if (originalError instanceof InvalidPinMaterialError) {
      return "stop";
    }
    try {
      const updated = await this.handlePinnedConnectionFailure(server, originalError);
      this.ctx.renderOpenRoomsViews();
      return updated ? "retry" : "stop";
    } catch (error) {
      if (error === originalError) {
        return "normal";
      }
      new Notice(userFacingError(error, "Could not verify the server identity rotation."));
      return "stop";
    }
  }

  /**
   * A 401 from a server means the saved device token no longer resolves to anything there - most
   * commonly because that server's data was reset/recreated since the token was issued (fresh
   * install, wiped data dir, or switching between embedded/standalone with different data files).
   * Reflect that in the UI (Settings → Vault Rooms → Servers already shows `status`) instead of
   * leaving it as a one-off error toast with no lasting trace, so it's clear this server needs to
   * be removed and set up/joined again rather than retried.
   */
  private markServerRevoked(server: ServerConnection): void {
    const current = this.currentConnection(server);
    if (current.credentialsMissing) {
      // The token was kept in Obsidian's SecretStorage and couldn't be read: the server never saw a bad login. The
      // panel shows "No access" for this session, but it isn't saved as revoked - if the storage was only
      // unavailable, the next start reads the token again (see persistSettingsWithDeviceTokens).
      if (current.status !== "revoked") {
        current.status = "revoked";
        current.revokedForMissingCredentials = true;
        if (server !== current) server.status = "revoked";
      }
      if (this.credentialsMissingNotified.has(current.id)) return;
      this.credentialsMissingNotified.add(current.id);
      this.ctx.renderOpenRoomsViews();
      const nextStep = isOwnEmbeddedServerConnection(current)
        ? "Use Recover access in the Vault Rooms panel to sign this computer in to its own server again."
        : "If the login is lost, back up unsynced edits first. In Vault Rooms settings, choose Forget for this connection. Join with a new invite and choose Add to this computer for each room.";
      new Notice(`"${server.baseUrl}" - this computer's saved login couldn't be read from Obsidian's secret storage (app data was cleared, the storage isn't available right now, or this vault's settings came from another computer). ${nextStep}`, 15000);
      return;
    }
    if (current.status === "revoked") {
      return;
    }
    current.status = "revoked";
    if (server !== current) server.status = "revoked";
    void this.ctx.saveSettings();
    this.ctx.renderOpenRoomsViews();
    new Notice(`"${server.baseUrl}" - saved login is no longer valid on this server. Remove it and set up/join again from Settings → Vault Rooms → Servers.`);
  }

  requireActiveServer(): ServerConnection {
    const server = this.getActiveServer();
    if (!server) {
      throw new Error("No active Vault Rooms server.");
    }
    return server;
  }

  upsertServer(
    baseUrl: string,
    response: {
      user: { id: string; displayName: string };
      device: { id: string; displayName: string };
      deviceToken: string;
      isServerOwner: boolean;
    },
    pin?: PinnedInviteInfo
  ): void {
    if (pin) assertPinMaterial(pin);
    const config: ServerConnection = {
      id: response.device.id,
      baseUrl,
      userId: response.user.id,
      userDisplayName: response.user.displayName,
      deviceId: response.device.id,
      deviceName: response.device.displayName,
      deviceToken: response.deviceToken,
      isServerOwner: response.isServerOwner,
      status: "active",
      securityMode: pin ? "pinned-tls" : baseUrl.startsWith("https://") ? "os-trusted-tls" : "plain",
      appliedRotationIds: [],
      ...(pin
        ? {
            serverId: pin.serverId,
            tlsName: pin.tlsName,
            identityCertificateDer: pin.identityCertificateDer,
            pinnedIdentitySpkiSha256: pin.pinnedIdentitySpkiSha256,
            securityState: "ok" as const
          }
        : {})
    };
    this.rawBinaryCapabilities.get(config.id)?.invalidate();
    this.ctx.settings.servers = [...this.ctx.settings.servers.filter((server) => server.id !== config.id), config];
    this.ctx.settings.activeServerId = config.id;
  }
}

/** Builds one probe from one vault's running relay status. Hostname self-checks use that exact
 *  listener's loopback URL; no process-wide hostname/port lookup can cross vault boundaries. */
export function embeddedLanShareProbeTarget(status: EmbeddedServerStatus): LanShareProbeTarget | undefined {
  if (!status.running || !status.lanUrl) {
    return undefined;
  }
  return {
    baseUrl: status.lanUrl,
    ...(classifyLanAddress(status.lanUrl).class === "hostname"
      ? { connectionBaseUrl: status.localUrl }
      : {}),
    pin: status.pinnedInfo
  };
}

/** Replaces `target`'s fields with `source`'s, in place. Keys absent from `source` are dropped, so a
 *  replacement that stops being pinned cannot leave stale pin material behind on the object every
 *  holder shares. */
function applyConnectionState(target: ServerConnection, source: ServerConnection): void {
  for (const key of Object.keys(target)) {
    if (!(key in source)) {
      delete (target as Record<string, unknown>)[key];
    }
  }
  Object.assign(target, source);
}

export function pinnedInfoForServer(server: ServerConnection): PinnedServerInfo | undefined {
  if (server.securityMode !== "pinned-tls") {
    return undefined;
  }
  return {
    tlsName: server.tlsName ?? "",
    identityCertificateDer: server.identityCertificateDer ?? "",
    pinnedIdentitySpkiSha256: server.pinnedIdentitySpkiSha256 ?? ""
  };
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "").toLowerCase();
}

export function normalizeReplacementServerUrl(value: string, server: ServerConnection): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("Enter the server's new address.");
  }
  const current = new URL(server.baseUrl);
  const candidate = new URL(trimmed.includes("://") ? trimmed : `${current.protocol}//${trimmed}`);
  if (candidate.protocol !== current.protocol) {
    throw new Error(`This saved connection must keep using ${current.protocol.replace(":", "")}.`);
  }
  if (candidate.username || candidate.password || candidate.search || candidate.hash || candidate.pathname !== "/") {
    throw new Error("Enter only a server hostname or base URL, without credentials, query text, or a path.");
  }
  if (!candidate.port && current.port) {
    candidate.port = current.port;
  }
  return candidate.origin;
}
