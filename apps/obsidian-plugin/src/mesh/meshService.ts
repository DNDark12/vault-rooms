import { networkInterfaces } from "node:os";
import {
  activeDevice,
  cancel,
  canonicalJson,
  concurrentReductions,
  createGenesis,
  createJoinRecord,
  deviceIdFor,
  Discovery,
  every,
  foldJoinInto,
  forgetCachedKeys,
  formatInviteLink,
  INDEX_DOC,
  later,
  JOIN_EXPIRY_SLACK_MS,
  joinWorkspace,
  keyCommitment,
  MeshNode,
  newInvite,
  newRoomKey,
  nextVersion,
  openRoomName,
  parseAddress,
  parseInviteLink,
  PeerManager,
  PeerServer,
  randomId,
  rebaseChange,
  roleAtLeast,
  roleIn,
  RoomReplica,
  sealRoomName,
  takenBackOut,
  WorkspaceChain,
  wrapRoomKey,
  type JoinRecord,
  type KeyWrap,
  type MeshEvents,
  type OfferResult,
  type PresenceEnvelope,
  type Role,
  type SignedVersion,
  type StoredEnvelope,
  type Timer,
  type TransportConfig,
  type WorkspaceState
} from "@vault-rooms/secure";
import { DiskStore, type Files } from "./diskStore.js";
import { clearJoinAttempt, createDeviceSecrets, forgetDeviceSecrets, loadDeviceSecrets, loadJoinAttempt, saveDeviceSecrets, saveJoinAttempt, type DeviceSecrets, type SecretStore } from "./secrets.js";

/** What the plugin keeps in its settings about the workspace (nothing secret). */
export interface WorkspaceSettings {
  id: string;
  deviceId: string;
  userId: string;
  /** This device's TLS certificate (public; its key is in secret storage). */
  certPem: string;
  /** The first of the PORT_SPAN ports this device may listen on (the firewall rule covers them all); 0: any, for tests. */
  port: number;
  /** The one of them it listened on last time: tried first, so peers find it where they last did. */
  boundPort?: number;
  /** Peers given by address ("host:port"), for networks where discovery doesn't reach. */
  peers: string[];
  /** Where devices of the workspace were reached or said to be, [device id, "host:port"]: found again after a restart. */
  addresses?: Array<[string, string]>;
  /** Rooms of this vault and the folder each lives in ("hidden": its folder was deleted here, so it isn't shown). */
  rooms: Record<string, { folder: string; hidden?: true }>;
}

export interface MeshSettings {
  /** Keeps this vault's secrets apart from other vaults' in Obsidian's secret storage. */
  scope: string;
  workspace: WorkspaceSettings | null;
}

export interface MeshDeps {
  files: Files;
  /** Folder (vault-relative) for the plugin's workspace data. */
  dataRoot: string;
  secrets: SecretStore;
  settings: MeshSettings;
  save(): Promise<void>;
  notify(message: string): void;
  log(message: string): void;
}

const DEFAULT_PORT = 47880;
/** Rooms are compared with every peer at least this often (up to twice it), see start. */
const COMPARE_EVERY_MS = 5 * 60_000;
/** How many ports from WorkspaceSettings.port a device may listen on: the first free one is used. */
export const PORT_SPAN = 10;
/** Blobs no file uses any more are dropped after this long. */
const BLOB_GRACE_MS = 7 * 86_400_000;
/** How long a device may go without confirming a key before every holder sends it one. */
const STEP_IN_MS = 60_000;

export interface RoomInfo {
  id: string;
  /** Decrypted name, or null for rooms this device can't read. */
  name: string | null;
  role: Role | undefined;
  /** The people in it, removed ones left out (the record keeps their role there). */
  members: Record<string, Role>;
  epochs: number;
  /** A manager of the room still has a computer in the workspace (else no one can change its members any more). */
  managed: boolean;
}

export class MeshServiceError extends Error {}

/** Leaving now would lose work or leave this computer listed (see MeshService.signOff); nothing changed, or only here. */
export class NotHandedOver extends MeshServiceError {}

const CLOCK_BEHIND = "This computer's clock is behind the workspace's last change. Check the date and time here (set automatically, if you can), and on the computer that made the last change, then try again.";

/** Refusals of a change to the record that someone can run into, in words (the rest are bugs or tampering). */
const REFUSALS: Record<string, string> = {
  no_manager: "A room needs at least one manager: make someone else a manager first.",
  settings: "Only admins can change the workspace's settings.",
  room_create: "Only admins can share folders as rooms in this workspace.",
  room_limit: "You have made as many rooms as one person may. An admin can make more.",
  invite_limit: "You have as many open invites as one person may: withdraw one first.",
  device_limit: "That person has as many computers in the workspace as one person may.",
  invite_withdraw: "Only the person who made an invite, an admin, or a manager of all its rooms can withdraw it.",
  // On a change made here both mean the same: this computer's clock is behind the record's last change (or the
  // computer that made it was ahead).
  time_backwards: CLOCK_BEHIND,
  future: CLOCK_BEHIND
};

/** Rejections that mean the record moved on meanwhile (another change came first): trying again settles them. */
const RACES = new Set(["fork", "loses", "unknown_parent", "gap", "duplicate"]);

/** What a refused change means (`reason`: "forbidden:<what>:<id>", or how the record moved on meanwhile). */
export function refusalText(reason: string): string {
  if (RACES.has(reason)) return "Someone else changed the workspace at the same moment. Try again in a moment.";
  if (!reason.startsWith("forbidden:")) return `The change wasn't applied (${reason}).`;
  return REFUSALS[reason.split(":")[1]!] ?? "That change isn't allowed.";
}

/** Why joining failed, in words (see joinWorkspace). */
function joinText(error: unknown): string {
  const code = (error as { code?: string }).code;
  if (code === "bad_invite_link") return "That isn't a whole invite link. Copy the entire link again.";
  if (code === "join_refused") return "A computer of the workspace answered but didn't accept this link: it may have expired, been used or been withdrawn, or that computer doesn't know of it yet. Try again while the person who invited you has Obsidian open, or ask them for a new link.";
  return "No computer of the workspace answered. Make sure the person who invited you has Obsidian open on this network, or enter the address of a computer in the workspace below.";
}

/** Live rooms with a manager who has a computer that isn't revoked (`except`: as if that one were). */
function managedRooms(state: WorkspaceState, except?: string): Set<string> {
  const present = new Set(Object.entries(state.devices).filter(([deviceId, device]) => deviceId !== except && !device.revoked).map(([, device]) => device.user));
  return new Set(
    Object.entries(state.rooms)
      .filter(([, room]) => !room.deleted && Object.entries(room.members).some(([userId, role]) => role === "manage" && !state.users[userId]?.removed && present.has(userId)))
      .map(([roomId]) => roomId)
  );
}

export class MeshService {
  private listeners = new Set<() => void>();
  private presenceListeners = new Set<(env: PresenceEnvelope) => void>();
  private replicas = new Map<string, RoomReplica>();
  private replicaListeners = new Set<(roomId: string, replica: RoomReplica | null) => void>();
  private activityListeners = new Set<(roomId: string, docId?: string, blob?: string) => void>();
  private refusedListeners = new Set<(roomId: string, docId: string, code: string) => void>();
  private lostRoomListeners = new Set<(roomId: string) => void>();
  private clashListeners = new Set<(roomId: string, docId: string, version: string) => boolean>();
  private server: PeerServer | null = null;
  private manager: PeerManager | null = null;
  private discovery: Discovery | null = null;
  private port = 0;
  private timers: Timer[] = [];
  private automateTimer: Timer | null = null;
  /** The next comparison of rooms with every peer (see start). */
  private compareTimer: Timer | null = null;
  private saveTimers = new Map<string, Timer>();
  private automating = false;
  private automateAgain = false;
  private lastAutomate = 0;
  /** Keys of rooms this device just created, handed to the replica before anyone hears of it. */
  private ownKeys = new Map<string, { n: number; key: Uint8Array }>();
  /** Wraps to this device itself of keys it is making, stored before the record names the keys (see commit). */
  private newWraps = new Set<KeyWrap>();
  private quotaNoticeAt = new Map<string, number>();
  /** Since when each (room, epoch, device) has been seen without a receipt for the key. */
  private missingSince = new Map<string, number>();
  private stopped = false;

  private constructor(
    readonly deps: MeshDeps,
    readonly node: MeshNode,
    readonly disk: DiskStore,
    readonly secrets: DeviceSecrets,
    readonly settings: WorkspaceSettings,
    events: MeshEvents
  ) {
    events.chain = (result) => this.onChain(result);
    events.membership = () => {
      this.saveSoon("joins", () => this.disk.saveJoins(this.node.joinEntries()));
      this.syncReplicas();
      this.automateSoon();
      this.emit();
    };
    events.wraps = () => {
      this.saveSoon("wraps", () => this.saveWraps());
      this.refreshKeys();
      this.automateSoon();
      this.emit();
    };
    const take = (env: StoredEnvelope) => {
      const replica = this.replicas.get(env.room);
      if (!replica) return;
      replica.receive(env);
      this.envelopeActivity(env);
    };
    events.envelope = take;
    // History read from disk late (in use by another program when the workspace opened): taken in like news, and the
    // note looked at again (complete now), even if all of it came from peers meanwhile.
    disk.onLateRead = (room, doc, envelopes) => {
      const replica = this.replicas.get(room);
      for (const env of envelopes) replica?.receive(env);
      // A clash of the note that waited for its history to be read goes ahead now.
      replica?.retryTakeOuts();
      this.roomActivity(room, doc);
    };
    events.presence = (env) => {
      for (const listener of this.presenceListeners) listener(env);
    };
    events.stored = (env) => this.envelopeActivity(env);
    events.sessions = () => this.emit();
    events.compared = () => this.automateSoon();
    events.rejected = (reason, from) => {
      this.deps.log(`refused from ${from}: ${reason}`);
      if (reason.startsWith("quota:")) this.quotaNotice(reason.slice(6));
    };
    node.persist = (env) => this.disk.persisted(env);
  }

  // ---- creating, joining, opening ----

  private static diskFor(deps: MeshDeps, workspaceId: string): DiskStore {
    return new DiskStore(deps.files, `${deps.dataRoot}/${workspaceId.slice(0, 16).replace(/[^A-Za-z0-9]/g, "_")}`);
  }

  static async create(deps: MeshDeps, input: { workspaceName: string; userName: string; deviceName: string }): Promise<MeshService> {
    if (deps.settings.workspace) throw new MeshServiceError("This vault already belongs to a workspace.");
    const { secrets, certPem } = await createDeviceSecrets();
    const { genesis, workspaceId, userId, deviceId } = createGenesis({
      workspaceName: input.workspaceName,
      userName: input.userName,
      deviceName: input.deviceName,
      deviceKey: secrets.sign,
      agreementPublicKey: secrets.agree.publicKey,
      tlsFingerprint: secrets.tls.fingerprint
    });
    await MeshService.diskFor(deps, workspaceId).saveChain([genesis]);
    saveDeviceSecrets(deps.secrets, deps.settings.scope, secrets);
    deps.settings.workspace = { id: workspaceId, deviceId, userId, certPem, port: DEFAULT_PORT, peers: [], rooms: {} };
    try { await deps.save(); } catch (error) { deps.settings.workspace = null; throw error; }
    return (await MeshService.open(deps))!;
  }

  static async join(deps: MeshDeps, input: { link: string; userName: string; deviceName: string; peers?: string[] }): Promise<MeshService> {
    if (deps.settings.workspace) throw new MeshServiceError("This vault already belongs to a workspace.");
    let invite: ReturnType<typeof parseInviteLink>;
    try {
      invite = parseInviteLink(input.link);
    } catch {
      throw new MeshServiceError(joinText({ code: "bad_invite_link" }));
    }
    let attempt = loadJoinAttempt(deps.secrets, deps.settings.scope);
    if (!attempt || attempt.join.body.ws !== invite.workspaceId || attempt.join.body.invite !== invite.inviteId) {
      const { secrets } = await createDeviceSecrets();
      const join = createJoinRecord({ workspaceId: invite.workspaceId, inviteId: invite.inviteId, secret: invite.secret, user: { id: invite.forUser ?? randomId("u"), name: input.userName }, deviceName: input.deviceName, deviceKey: secrets.sign, agreementPublicKey: secrets.agree.publicKey, tlsFingerprint: secrets.tls.fingerprint });
      saveJoinAttempt(deps.secrets, deps.settings.scope, secrets, join);
      attempt = { secrets, join };
    }
    const { secrets, join } = attempt;
    const certPem = secrets.tls.certPem;
    const extraPeers = (input.peers ?? []).map(parseAddress).filter((a) => a !== null);
    let joined: Awaited<ReturnType<typeof joinWorkspace>>;
    try {
      joined = await joinWorkspace({ invite, extraPeers, join, userName: input.userName, deviceName: input.deviceName, deviceKey: secrets.sign, agreementKey: secrets.agree, tls: secrets.tls, newUserId: join.body.user.id });
    } catch (error) {
      deps.log(`join: ${String(error)}`);
      throw new MeshServiceError(joinText(error));
    }
    try {
      const disk = MeshService.diskFor(deps, invite.workspaceId);
      await disk.saveChain(joined.chain.all());
      await disk.saveJoins([{ join: joined.join, firstSeen: Date.now() }]);
      saveDeviceSecrets(deps.secrets, deps.settings.scope, secrets);
      // The invitation's addresses too: where discovery doesn't reach, they are how this device finds the others again.
      const peers = [...new Set([...(input.peers ?? []), ...invite.peers])];
      deps.settings.workspace = { id: invite.workspaceId, deviceId: joined.join.body.device.id, userId: joined.join.body.user.id, certPem, port: DEFAULT_PORT, peers, rooms: {} };
      await deps.save();
      const service = (await MeshService.open(deps))!;
      service.adoptFirstLink = joined.link;
      try { clearJoinAttempt(deps.secrets, deps.settings.scope); } catch (error) { deps.log(`clear saved join: ${String(error)}`); }
      return service;
    } catch (error) {
      joined.link.channel.close("join_failed");
      // Saved settings too: the attempt (kept) is resumed by the next join, not half opened at the next start.
      if (deps.settings.workspace) {
        deps.settings.workspace = null;
        await deps.save().catch(() => {});
      }
      throw error;
    }
  }

  private adoptFirstLink: Parameters<PeerManager["accept"]>[0] | null = null;

  /** Reopen the workspace this vault belongs to (null if none). */
  static async open(deps: MeshDeps): Promise<MeshService | null> {
    const settings = deps.settings.workspace;
    if (!settings) return null;
    const secrets = loadDeviceSecrets(deps.secrets, deps.settings.scope, settings.certPem);
    if (!secrets) throw new MeshServiceError("This device's keys are missing. If this vault is also opened on another computer (a network share, a synced folder), use a vault of this computer's own: leaving here would stop it there. If it was copied from another computer, leave the workspace and join again.");
    if (deviceIdFor(secrets.sign.publicKey) !== settings.deviceId) throw new MeshServiceError("This device's keys don't belong to this vault's workspace. Leave the workspace and join again from this computer.");
    const disk = MeshService.diskFor(deps, settings.id);
    const versions = await disk.loadChain();
    if (!versions) throw new MeshServiceError("The workspace record is missing from this vault.");
    const chain = WorkspaceChain.load(versions);
    if (chain.workspaceId !== settings.id) throw new MeshServiceError("The stored workspace record doesn't match this vault's workspace.");
    const store = await disk.open();
    const unread = disk.unreadDocs();
    if (unread > 0) {
      deps.log(`${unread} documents' history couldn't be read yet`);
      deps.notify(`Vault Rooms couldn't read the sync history of ${unread} ${unread === 1 ? "note" : "notes"} (a file in use by another program?). They are left as they are, and synced once it can be read.`);
    }
    const events: MeshEvents = {};
    const node = new MeshNode(chain, settings.deviceId, events, store);
    const service = new MeshService(deps, node, disk, secrets, settings, events);
    node.restore(await disk.loadJoins(), await disk.loadWraps());
    service.syncReplicas();
    return service;
  }

  /** Leave when the workspace can't even be opened: delete its data and this device's keys, and forget it. */
  static async forgetUnopened(deps: MeshDeps): Promise<void> {
    const settings = deps.settings.workspace;
    if (settings) await MeshService.diskFor(deps, settings.id).wipe();
    forgetDeviceSecrets(deps.secrets, deps.settings.scope);
    deps.settings.workspace = null;
    await deps.save();
  }

  // ---- running ----

  /** Go online: listen, find peers, run the automation. Does nothing once stopped (even if stopped meanwhile). */
  async start(): Promise<void> {
    if (this.stopped) return;
    const config: TransportConfig = { workspaceId: this.settings.id, deviceId: this.settings.deviceId, deviceKey: this.secrets.sign, tls: this.secrets.tls, membership: () => this.node.effective() };
    this.manager = new PeerManager(this.node, config, () => this.settings.peers.map(parseAddress).filter((a) => a !== null), {
      connected: () => this.emit(),
      disconnected: () => this.emit(),
      dialFailed: (target, reason) => this.deps.log(`dial ${target}: ${reason}`),
      addresses: () => this.rememberAddresses()
    });
    this.server = new PeerServer(config, (link) => this.manager?.accept(link), (reason, address) => this.deps.log(`refused ${address}: ${reason}`));
    // Saved by 0.3.5 or earlier: the port listened on, maybe the next one up after a busy 47880. The range starts there.
    if (this.settings.boundPort === undefined && this.settings.port > DEFAULT_PORT && this.settings.port < DEFAULT_PORT + PORT_SPAN) {
      this.settings.boundPort = this.settings.port;
      this.settings.port = DEFAULT_PORT;
    }
    try {
      this.port = await this.listen();
    } catch (error) {
      await this.abandonStart();
      throw error;
    }
    if (this.stopped) return this.abandonStart();
    if (this.port !== this.settings.boundPort && this.settings.port !== 0) {
      this.settings.boundPort = this.port;
      // Only a nicety (the port tried first next time): saved with the next settings save if it fails now.
      await this.deps.save().catch((error) => this.deps.log(`settings not saved: ${String(error)}`));
      if (this.stopped) return this.abandonStart();
    }
    // Looked at every few seconds, and reading the network adapters takes milliseconds (on Windows): read again every 30
    // seconds at most (a new network's address reaches the others that much later).
    let own = { at: -Infinity, list: [] as string[] };
    this.manager.ownAddresses = () => {
      if (performance.now() - own.at > 30_000) own = { at: performance.now(), list: this.addresses() };
      return own.list;
    };
    this.manager.start();
    this.manager.heard(this.settings.addresses);
    if (this.adoptFirstLink) {
      this.manager.accept(this.adoptFirstLink);
      this.adoptFirstLink = null;
    }
    this.discovery = new Discovery({
      workspaceId: this.settings.id,
      deviceId: this.settings.deviceId,
      deviceKey: this.secrets.sign,
      port: () => this.port,
      membership: () => this.node.effective(),
      onPeer: (device, host, port) => this.manager?.candidate(device, host, port)
    });
    await this.discovery.start();
    if (this.stopped) return this.abandonStart();
    const timer = every(() => this.automateSoon(), 30_000);
    this.timers.push(timer);
    // Rooms compared with every peer again now and then: a live edit a peer missed (refused for a moment, or not passed
    // on to it because another peer said it had been sent it) comes then at the latest. Comparisons are cached, so
    // this is cheap; the spread keeps computers from all asking at once.
    const compare = () => {
      this.compareTimer = later(() => {
        if (this.stopped) return;
        this.node.resync();
        compare();
      }, COMPARE_EVERY_MS * (1 + Math.random()));
    };
    compare();
    this.automateSoon();
    this.emit();
  }

  /** Stopped while starting: close what was opened (stop() closed what existed when it ran). */
  private async abandonStart(): Promise<void> {
    this.discovery?.stop();
    this.manager?.stop();
    await this.server?.close();
  }

  /**
   * Listen on the first free port of this device's range (see WorkspaceSettings.port), the one it had last time first;
   * never on one outside it, which the firewall rule wouldn't let others reach. (Port 0: any free port, for tests.)
   */
  private async listen(): Promise<number> {
    const first = this.settings.port;
    if (first === 0) return this.server!.listen(0);
    const range = Array.from({ length: PORT_SPAN }, (_, i) => first + i);
    const last = this.settings.boundPort;
    let problem = "";
    for (const port of last !== undefined && range.includes(last) ? [last, ...range.filter((p) => p !== last)] : range) {
      try {
        return await this.server!.listen(port);
      } catch (error) {
        problem = (error as { code?: string }).code ?? (error as Error).message;
      }
    }
    throw new MeshServiceError(
      `Other computers can't connect to this one: none of ports ${first}–${first + PORT_SPAN - 1} could be used (${problem}). Close the program using them, or choose another port in Vault Rooms' settings (and allow it in the firewall), then try again.`
    );
  }

  /** Nothing more is started, sent or timed, whether this service stops cleanly (stop) or is let go of (discard). */
  private halt(): void {
    this.stopped = true;
    this.node.stop();
    this.adoptFirstLink?.channel.close("stopped");
    this.adoptFirstLink = null;
    for (const timer of this.timers) cancel(timer);
    cancel(this.compareTimer);
    cancel(this.automateTimer);
    for (const timer of this.saveTimers.values()) cancel(timer);
    this.saveTimers.clear();
  }

  /** Go offline, having stored the record and what waits (not with `save` false: all of it is deleted next, see forget). */
  async stop(save = true): Promise<void> {
    this.halt();
    // Closing waits for connections still being let in (until their deadline, seconds): the last saves don't.
    const closed = this.abandonStart();
    let failed: unknown = null;
    const steps = [() => this.disk.saveChain(this.node.chain.all()), () => this.disk.saveJoins(this.node.joinEntries()), () => this.saveWraps(), () => this.disk.flush()];
    for (const step of save ? steps : []) {
      try {
        await step();
      } catch (error) {
        failed ??= error;
      }
    }
    await closed;
    for (const replica of this.replicas.values()) replica.destroy();
    this.replicas.clear();
    if (failed !== null) {
      // Nothing more is written later by this instance: the next one may be using the files already.
      this.disk.discard();
      throw failed;
    }
  }

  /**
   * Take this computer out of the workspace, its work kept: once a computer that can edit each of its rooms holds all
   * this one made there (it passes that on, see RoomReplica.passOnOldWork), this device revokes itself, and waits for a
   * peer to take that in (it drops this device). The only admin's last computer isn't revoked: the record keeps one.
   * Throws NotHandedOver when that can't be done within `waitMs` (nothing changed), or when no peer took the revocation
   * in (it goes out when this computer connects again); `anyway`, goes on all the same (revoked if a peer is online to
   * hear it). For a device that makes nothing more (its folders stopped).
   */
  async signOff(anyway = false, waitMs = 15_000): Promise<void> {
    if (!this.isMember()) return;
    const me = this.settings.deviceId;
    const revoke = !this.isLastAdminDevice();
    // Signed on top of the record itself: a computer whose joining isn't recorded yet can't revoke itself.
    const listed = () => activeDevice(this.node.chain.state, me) !== null;
    const pause = (ms: number) => new Promise<void>((resolve) => later(() => resolve(), ms));
    if (!anyway) {
      // Work of people who may no longer write that this computer holds, maybe alone (another computer that left handed
      // it over to this one): passed on as this one's own first, so it is handed over with the rest. A pass under way
      // finishes first.
      for (const replica of this.replicas.values()) {
        await replica.passOnOldWork(false);
        await replica.passOnOldWork(true);
      }
    }
    const unkept = () =>
      [...this.replicas]
        .filter(([roomId, replica]) => {
          const holders = this.node.holdersOfMine(roomId);
          return replica.hasUnsent() || (holders !== null && !holders.some((device) => replica.writes(device)));
        })
        .map(([roomId]) => roomId);
    const heard = () => !revoke || (listed() && this.node.recordCompared && this.connectedDevices().length > 0);
    const start = Date.now();
    let asked = 0;
    let next = 0;
    while (!anyway && (unkept().length > 0 || !heard())) {
      const now = Date.now();
      // With no other computer connected, not the whole wait: one that is online is connected long before.
      if (now >= start + waitMs || this.stopped || (this.connectedDevices().length === 0 && now >= start + Math.min(waitMs, 3_000))) {
        const rooms = unkept().map((roomId) => `"${this.roomName(roomId) ?? "a room"}"`);
        throw new NotHandedOver(
          rooms.length > 0
            ? `Your latest changes in ${rooms.join(", ")} haven't reached another computer that can edit there yet: none is online, or they're still being sent. If you leave now, what the others don't have yet stays only in this computer's files.`
            : !listed()
              ? "This computer's joining isn't recorded in the workspace yet: that takes the computer of an admin, or of whoever invited you, being online. If you leave now, the others keep listing this computer until an admin revokes it."
              : "No other computer of the workspace is online to hear that this one leaves. If you leave now, the others keep listing it until an admin revokes it."
        );
      }
      // Once all of it can go out, each peer asks for what it lacks of ours and says what it holds: three times over the
      // wait at most (a peer answers three at once, then one every half minute), later ones for a peer still catching up.
      if (asked < 3 && now >= next && !this.node.hasUnpersisted()) {
        this.node.compareNow();
        asked++;
        next = now + 5_000;
      }
      await pause(200);
    }
    const peers = this.connectedDevices();
    if (!revoke || !listed() || peers.length === 0) return;
    await this.revokeDevice(me);
    // A peer that takes the revocation in drops this device at once (and tells the others): one is enough.
    const until = Date.now() + 10_000;
    while (peers.every((device) => this.connectedDevices().includes(device))) {
      if (Date.now() >= until) throw new NotHandedOver("The other computers haven't confirmed yet that this one leaves. Cancel and keep Obsidian open, and they are told when they next connect to it. If you leave anyway, they may keep listing it until an admin revokes it.");
      await pause(100);
    }
  }

  /** Leave on this device: stop, and delete the workspace data and this device's keys. */
  async forget(): Promise<void> {
    // Nothing is stored first, as all of it goes: a file in use for a moment can't keep this computer from leaving.
    await this.stop(false);
    this.disk.discard();
    await this.disk.wipe();
    forgetDeviceSecrets(this.deps.secrets, this.deps.settings.scope);
    forgetCachedKeys();
    this.deps.settings.workspace = null;
    await this.deps.save();
  }

  // ---- events ----

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onPresence(listener: (env: PresenceEnvelope) => void): () => void {
    this.presenceListeners.add(listener);
    return () => this.presenceListeners.delete(listener);
  }

  onReplica(listener: (roomId: string, replica: RoomReplica | null) => void): () => void {
    this.replicaListeners.add(listener);
    return () => this.replicaListeners.delete(listener);
  }

  /**
   * Something arrived for a room (content or a key): its folder should look again, at `docId` only if given, or at the
   * files using attachment version `blob` ("author/id").
   */
  onRoomActivity(listener: (roomId: string, docId?: string, blob?: string) => void): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  /** An editor's change couldn't be shared ("read_only", "too_large", "publish_refused", ...). */
  onLocalRefused(listener: (roomId: string, docId: string, code: string) => void): () => void {
    this.refusedListeners.add(listener);
    return () => this.refusedListeners.delete(listener);
  }

  /** A whole-note save made here lost a clash; `version`: ours, to keep; true if kept (see RoomReplica's clash event). */
  onClash(listener: (roomId: string, docId: string, version: string) => boolean): () => void {
    this.clashListeners.add(listener);
    return () => this.clashListeners.delete(listener);
  }

  /** A room this device created didn't survive a conflict and couldn't be made again. */
  onLostRoom(listener: (roomId: string) => void): () => void {
    this.lostRoomListeners.add(listener);
    return () => this.lostRoomListeners.delete(listener);
  }

  private roomActivity(roomId: string, docId?: string, blob?: string): void {
    for (const listener of this.activityListeners) listener(roomId, docId, blob);
  }

  private envelopeActivity(env: StoredEnvelope): void {
    if (env.k === "b") this.roomActivity(env.room, undefined, `${env.author}/${env.id}`);
    else this.roomActivity(env.room, env.doc);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private quotaNotice(roomId: string): void {
    const last = this.quotaNoticeAt.get(roomId) ?? 0;
    if (Date.now() - last < 3_600_000 || !this.replicas.has(roomId)) return;
    this.quotaNoticeAt.set(roomId, Date.now());
    const name = this.roomName(roomId) ?? "a room";
    this.deps.notify(`"${name}" has reached its storage limit on this computer; new changes to it aren't stored or shared.`);
  }

  private saveSoon(key: string, save: () => Promise<void>, delay = 200): void {
    if (this.saveTimers.has(key) || this.stopped) return;
    this.saveTimers.set(
      key,
      later(() => {
        this.saveTimers.delete(key);
        // Failed (a file held by another program, a full disk): tried again, less often, until it is saved.
        save().catch((error: Error) => {
          this.deps.log(`save ${key}: ${error.message}`);
          this.saveSoon(key, save, Math.min(delay * 2, 30_000));
        });
      }, delay)
    );
  }

  private onChain(result: OfferResult): void {
    this.saveSoon("chain", () => this.disk.saveChain(this.node.chain.all()));
    this.refreshKeys();
    // After the node has finished taking in the winning branch.
    if (result.status === "replaced") void Promise.resolve().then(() => this.reapply(result.lost));
    this.syncReplicas();
    this.automateSoon();
    this.emit();
  }

  /** Keys are checked against the record whenever it changes: one it no longer backs is dropped (see RoomReplica). */
  private refreshKeys(): void {
    for (const [roomId, replica] of this.replicas) if (replica.refreshKeys()) this.roomActivity(roomId);
  }

  /**
   * Our versions that lost a race to someone else's are made again on top of the winner, change by change. A version
   * that started a new room key (with a removal, say) starts one again, with a fresh key, in the same change, so the
   * removal takes effect at once. Joins are left to the automation, which redoes them if they are still needed.
   */
  private async reapply(lost: SignedVersion[]): Promise<void> {
    const failed: string[] = [];
    const fork = this.node.chain.versionAt(lost[0]!.body.v - 1)?.body.state;
    const winner = this.node.chain.state;
    const won = this.node.chain.since(lost[0]!.body.v);
    if (!fork) return;
    for (let i = 0; i < lost.length; i++) {
      const version = lost[i]!;
      if (version.body.by !== this.settings.deviceId || version.body.joins) continue;
      const base = i === 0 ? fork : lost[i - 1]!.body.state;
      const keys = new Map(
        Object.entries(version.body.state.rooms)
          .filter(([roomId, room]) => base.rooms[roomId] !== undefined && room.epochs.length > base.rooms[roomId]!.epochs.length)
          .map(([roomId]) => [roomId, newRoomKey()] as const)
      );
      try {
        await this.commit((state) => {
          Object.assign(state, rebaseChange(base, version.body.state, state, fork, winner));
          for (const [roomId, key] of keys) {
            const room = state.rooms[roomId];
            if (!room || room.deleted || !roleAtLeast(roleIn(state, roomId, this.settings.userId), "write")) continue;
            const n = room.epochs.length + 1;
            room.epochs.push({ n, commit: keyCommitment(this.settings.id, roomId, n, key) });
          }
        }, [], keys);
      } catch {
        failed.push(String(version.body.v));
        for (const roomId of Object.keys(version.body.state.rooms)) if (!base.rooms[roomId] && !this.node.chain.state.rooms[roomId]) for (const listener of this.lostRoomListeners) listener(roomId);
      }
    }
    // Someone the lost branch brought in and took back out isn't in the winner's record at all, and the invite that
    // brought them is open there again: it is withdrawn (by a device that may), so its link can't bring them back.
    const reopened = lost
      .flatMap((version, i) => (version.body.joins ?? []).filter((join) => takenBackOut(version.body.state, lost.slice(i + 1), join)))
      .map((join) => join.body.invite)
      .filter((inviteId) => {
        const invite = this.node.chain.state.invites[inviteId];
        return invite !== undefined && invite.used === undefined && (this.isAdmin() || invite.by === this.settings.userId);
      });
    if (reopened.length > 0) {
      await this.commit((state) => {
        for (const inviteId of reopened) delete state.invites[inviteId];
      }).catch((error: Error) => this.deps.log(`withdraw reopened invites: ${error.message}`));
    }
    // Concurrent revocations add up: what the losing branch took away is taken away here too, by whoever may, and what
    // those it took standing from granted at the same moment is taken back (see concurrentReductions). Every computer
    // that may does it at once (the same change from several settles like any race): one that waited would leave
    // someone being revoked time to take the revoker's standing first.
    // Worked out once, on the head the change is then made on (nothing runs in between).
    const reduced = concurrentReductions(fork, lost, won, this.node.chain.head.body.state, { user: this.settings.userId, device: this.settings.deviceId }, this.settings.id);
    if (reduced) await this.commit((state) => void Object.assign(state, structuredClone(reduced))).catch((error: Error) => this.deps.log(`concurrent reductions: ${error.message}`));
    if (failed.length > 0) this.deps.notify("A change you made to the workspace clashed with someone else's at the same moment and couldn't be made again. Please check it and make it again if it's still needed.");
  }

  /** Let go of a service that was opened but never started: nothing is written (another instance may be using its files). */
  discard(): void {
    this.halt();
    this.disk.discard();
    for (const replica of this.replicas.values()) replica.destroy();
    this.replicas.clear();
  }

  // ---- state for the UI ----

  /**
   * The device whose change of the record ended this user's membership of a room (leaving it, or a manager removing
   * them), if one did: undefined when it ended otherwise (a deleted room keeps its members; this computer revoked).
   */
  membershipEndedBy(roomId: string): string | undefined {
    const versions = this.node.chain.all();
    for (let i = versions.length - 1; i > 0; i--) {
      if (versions[i]!.body.state.rooms[roomId]?.members[this.settings.userId] !== undefined) return undefined;
      if (versions[i - 1]!.body.state.rooms[roomId]?.members[this.settings.userId] !== undefined) return versions[i]!.body.by;
    }
    return undefined;
  }

  get me(): { deviceId: string; userId: string } {
    return { deviceId: this.settings.deviceId, userId: this.settings.userId };
  }

  get state(): WorkspaceState {
    return this.node.effective();
  }

  get listeningPort(): number {
    return this.port;
  }

  isMember(): boolean {
    return activeDevice(this.state, this.settings.deviceId) !== null;
  }

  isAdmin(): boolean {
    return this.isMember() && this.state.users[this.settings.userId]?.admin === true;
  }

  /** Whether this is the only active device of the only admin (leaving would leave the workspace without one). */
  isLastAdminDevice(): boolean {
    const state = this.state;
    if (!this.isAdmin()) return false;
    const adminDevices = Object.entries(state.devices).filter(([deviceId, device]) => activeDevice(state, deviceId) && state.users[device.user]?.admin);
    return adminDevices.length === 1;
  }

  connectedDevices(): string[] {
    return this.manager?.connected() ?? [];
  }

  /** This device's addresses on the local network, for invite links (none while it isn't listening). */
  addresses(): string[] {
    const out: string[] = [];
    if (this.port === 0) return out;
    for (const list of Object.values(networkInterfaces())) {
      for (const entry of list ?? []) if (entry.family === "IPv4" && !entry.internal) out.push(`${entry.address}:${this.port}`);
    }
    return out;
  }

  /**
   * Rooms no one could change the members of any more, were this device revoked: it is the last computer of their
   * managers. (Revoking still works, as a lost computer has to be shut out; an admin can then only delete them.)
   */
  roomsLeftUnmanaged(deviceId: string): string[] {
    const after = managedRooms(this.state, deviceId);
    return [...managedRooms(this.state)].filter((roomId) => !after.has(roomId));
  }

  /** Rooms this person is the only manager of: they can't leave them, nor be removed, before someone else manages them. */
  roomsOnlyManagedBy(userId: string): string[] {
    const state = this.state;
    return Object.entries(state.rooms)
      .filter(([, room]) => !room.deleted && room.members[userId] === "manage" && !Object.entries(room.members).some(([other, role]) => other !== userId && role === "manage" && !state.users[other]?.removed))
      .map(([roomId]) => roomId);
  }

  rooms(): RoomInfo[] {
    const state = this.state;
    const managed = managedRooms(state);
    return Object.entries(state.rooms)
      .filter(([, room]) => !room.deleted)
      .map(([id, room]) => {
        const name = this.roomName(id);
        const members = Object.fromEntries(Object.entries(room.members).filter(([userId]) => state.users[userId] && !state.users[userId]!.removed));
        return { id, name, role: roleIn(state, id, this.settings.userId), members, epochs: room.epochs.length, managed: managed.has(id) };
      });
  }

  /** One room's name, opened alone (rooms() opens every room's). Null for a room that's gone or whose key isn't held. */
  roomName(roomId: string): string | null {
    const room = this.state.rooms[roomId];
    if (!room || room.deleted) return null;
    const key = this.replicas.get(roomId)?.keyFor(room.name.n);
    if (!key) return null;
    try {
      return openRoomName(this.settings.id, roomId, key, room.name);
    } catch {
      return null;
    }
  }

  replica(roomId: string): RoomReplica | null {
    return this.replicas.get(roomId) ?? null;
  }

  // ---- changes to the workspace record ----

  /**
   * Sign and apply a change, and store the record before returning. A change that changes nothing isn't made.
   * `keys`: new room keys the change names, by room. Each is stored first, wrapped to this device itself, and only then
   * is the change made: once the others have it, a crash mustn't lose the only copy of its key. (After a restart, a wrap
   * of a key the record doesn't name yet is kept aside until it does, see MeshNode.restore.)
   */
  private async commit(change: (state: WorkspaceState) => void, joins: JoinRecord[] = [], keys = new Map<string, Uint8Array>()): Promise<SignedVersion | null> {
    const wraps: KeyWrap[] = [];
    try {
      for (;;) {
        // Stopped (while a new key was being stored, say): nothing more is changed or written, as the next session may
        // be using the files already.
        if (this.stopped) throw new MeshServiceError("The workspace is closing: the change wasn't made.");
        const head = this.node.chain.head;
        const draft = structuredClone(head.body.state);
        change(draft);
        if (joins.length === 0 && canonicalJson(draft) === canonicalJson(head.body.state)) return null;
        const missing = [...keys].flatMap(([roomId, key]) => {
          const epoch = draft.rooms[roomId]?.epochs.find((e) => e.commit === keyCommitment(this.settings.id, roomId, e.n, key));
          if (!epoch || wraps.some((wrap) => wrap.body.room === roomId && wrap.body.n === epoch.n)) return [];
          return [wrapRoomKey(this.settings.id, roomId, epoch.n, key, { id: this.settings.deviceId, agree: this.secrets.agree.publicKey }, this.secrets.sign)];
        });
        if (missing.length > 0) {
          for (const wrap of missing) {
            wraps.push(wrap);
            this.newWraps.add(wrap);
          }
          await this.saveWraps();
          // The record may have moved on meanwhile: the change is looked at again on top of it.
          continue;
        }
        const version = nextVersion(this.settings.id, head, this.secrets.sign, change, Date.now(), joins);
        const result = this.node.offerVersions([version]);
        if (result.status !== "appended") throw new MeshServiceError(refusalText(result.status === "rejected" ? result.reason : result.status));
        for (const wrap of wraps) {
          if (version.body.state.rooms[wrap.body.room]?.epochs[wrap.body.n - 1]?.commit !== wrap.body.commit) continue;
          this.replicas.get(wrap.body.room)?.addOwnKey(wrap.body.n, keys.get(wrap.body.room)!);
          this.node.addWrap(wrap);
        }
        try {
          await this.disk.saveChain(this.node.chain.all());
        } catch (error) {
          this.deps.log(`record: ${String(error)}`);
          this.saveSoon("chain", () => this.disk.saveChain(this.node.chain.all()));
        }
        return version;
      }
    } finally {
      for (const wrap of wraps) this.newWraps.delete(wrap);
    }
  }

  /** Store the wraps, with those of keys this device is making (see commit). */
  private saveWraps(): Promise<void> {
    return this.disk.saveWraps([...this.node.savedWraps(), ...this.newWraps]);
  }

  async createRoom(name: string, members: Record<string, Role> = {}, roomId = randomId("r")): Promise<string> {
    const key = newRoomKey();
    this.ownKeys.set(roomId, { n: 1, key });
    try {
      await this.commit((state) => {
        state.rooms[roomId] = {
          creator: this.settings.userId,
          name: sealRoomName(this.settings.id, roomId, 1, key, name),
          members: { ...members, [this.settings.userId]: "manage" },
          epochs: [{ n: 1, commit: keyCommitment(this.settings.id, roomId, 1, key) }]
        };
      }, [], new Map([[roomId, key]]));
      this.syncReplicas();
    } finally {
      this.ownKeys.delete(roomId);
    }
    this.automateSoon();
    return roomId;
  }

  /** Add, change or (with null) remove a member. Removing someone also starts a new room key, in the same change. */
  async setMember(roomId: string, userId: string, role: Role | null): Promise<void> {
    if (!this.node.chain.state.rooms[roomId]) throw new MeshServiceError("No such room.");
    // Someone who joined a moment ago, not recorded yet: recorded first, or their join would keep them in the room.
    await this.recordFirst((join) => join.body.user.id === userId);
    const key = role ? null : newRoomKey();
    await this.commit(
      (state) => {
        const next = state.rooms[roomId]!;
        if (role) {
          next.members[userId] = role;
          return;
        }
        // Out already (removed twice, from two clicks): no change, and no new key.
        if (!(userId in next.members)) return;
        delete next.members[userId];
        const n = next.epochs.length + 1;
        next.epochs.push({ n, commit: keyCommitment(this.settings.id, roomId, n, key!) });
      },
      [],
      key ? new Map([[roomId, key]]) : undefined
    );
    this.automateSoon();
  }

  async leaveRoom(roomId: string): Promise<void> {
    await this.commit((state) => {
      delete state.rooms[roomId]?.members[this.settings.userId];
    });
  }

  async deleteRoom(roomId: string): Promise<void> {
    await this.commit((state) => {
      const room = state.rooms[roomId];
      if (room) room.deleted = true;
    });
  }

  async renameRoom(roomId: string, name: string): Promise<void> {
    // Sealed anew, the same name would still make a new version of the record for every computer to take in.
    if (this.roomName(roomId) === name) return;
    const epoch = this.replicas.get(roomId)?.sealEpoch();
    if (!epoch) throw new MeshServiceError("This device doesn't have the room's newest key yet.");
    await this.commit((state) => {
      const room = state.rooms[roomId];
      if (room) room.name = sealRoomName(this.settings.id, roomId, epoch.n, epoch.key, name);
    });
  }

  /** An invite link for a new person, granting `rooms` (rooms this user manages); with `forUser`, for that user's next computer. */
  async createInvite(rooms: Record<string, Role>, days = 3, forUser?: string): Promise<string> {
    const invite = newInvite({ user: this.settings.userId, device: this.settings.deviceId }, rooms, this.recordTime() + days * 86_400_000, forUser);
    await this.commit((state) => {
      state.invites[invite.inviteId] = invite.record;
    });
    return formatInviteLink({ workspaceId: this.settings.id, inviteId: invite.inviteId, secret: invite.secret, peers: this.addresses(), forUser });
  }

  /** An invite link for another computer of your own. */
  createDeviceInvite(days = 1): Promise<string> {
    return this.createInvite({}, days, this.settings.userId);
  }

  async withdrawInvite(inviteId: string): Promise<void> {
    await this.commit((state) => {
      delete state.invites[inviteId];
    });
  }

  /** Revoke a device, and withdraw the open invites it made. */
  async revokeDevice(deviceId: string): Promise<void> {
    await this.shutOut((join) => join.body.device.id === deviceId, (state) => void (state.devices[deviceId] && (state.devices[deviceId]!.revoked = true)), (invite) => invite.dev === deviceId);
  }

  /** Remove a person, and withdraw the open invites they made. */
  async removeUser(userId: string): Promise<void> {
    await this.shutOut((join) => join.body.user.id === userId, (state) => void (state.users[userId] && (state.users[userId]!.removed = true)), (invite) => invite.by === userId);
  }

  /** Shut a computer or person out (`mark`), with their joins recorded first, and the open invites `made` by them withdrawn. */
  private async shutOut(joined: (join: JoinRecord) => boolean, mark: (state: WorkspaceState) => void, made: (invite: WorkspaceState["invites"][string]) => boolean): Promise<void> {
    const pending = await this.recordFirst(joined);
    await this.commit((state) => {
      mark(state);
      for (const inviteId of pending) if (state.invites[inviteId]?.used === undefined) delete state.invites[inviteId];
      for (const [inviteId, invite] of Object.entries(state.invites)) if (made(invite) && invite.used === undefined) delete state.invites[inviteId];
    });
  }

  /**
   * Joins that count here but aren't recorded yet (see MeshNode.joinsInEffect), of the computer or person about to be
   * shut out: recorded first, so shutting out takes hold of them, here and wherever they would be recorded later. Their
   * invites, for the change itself to withdraw should recording fail.
   */
  private async recordFirst(of: (join: JoinRecord) => boolean): Promise<string[]> {
    const pending = this.node.joinsInEffect().filter(of);
    for (const join of pending) await this.commit((state) => foldJoinInto(state, join), [join]).catch((error: Error) => this.deps.log(`record join: ${error.message}`));
    return pending.map((join) => join.body.invite);
  }

  async setAdmin(userId: string, admin: boolean): Promise<void> {
    // Someone who joined a moment ago, not recorded yet: recorded first, or the change would find no one to make admin.
    await this.recordFirst((join) => join.body.user.id === userId);
    await this.commit((state) => {
      const user = state.users[userId];
      if (user) user.admin = admin;
    });
  }

  async renameUser(userId: string, name: string): Promise<void> {
    await this.commit((state) => {
      const user = state.users[userId];
      if (user) user.name = name;
    });
  }

  async setRoomCreation(policy: "admins" | "members"): Promise<void> {
    await this.commit((state) => {
      state.roomCreation = policy;
    });
  }

  private recordTime(): number {
    return Math.max(Date.now(), this.node.chain.head.body.at);
  }

  // ---- replicas ----

  private syncReplicas(): void {
    if (this.stopped) return;
    const state = this.state;
    const mine = new Set(
      Object.entries(state.rooms)
        .filter(([roomId, room]) => !room.deleted && roleIn(state, roomId, this.settings.userId) !== undefined && this.isMember())
        .map(([roomId]) => roomId)
    );
    for (const [roomId, replica] of this.replicas) {
      if (mine.has(roomId)) continue;
      replica.destroy();
      this.replicas.delete(roomId);
      for (const listener of this.replicaListeners) listener(roomId, null);
    }
    for (const roomId of mine) {
      if (this.replicas.has(roomId)) continue;
      const replica = new RoomReplica(this.node, roomId, { sign: this.secrets.sign, agree: this.secrets.agree }, {
        // An editor's change that can't be shared (a reader, too large, the room full): the owner decides what to do.
        localRefused: (docId, code) => {
          for (const listener of this.refusedListeners) listener(roomId, docId, code);
        },
        clash: (docId, version) => {
          let kept = false;
          for (const listener of this.clashListeners) kept = listener(roomId, docId, version) || kept;
          return kept;
        }
      });
      const own = this.ownKeys.get(roomId);
      if (own) replica.addOwnKey(own.n, own.key);
      this.replicas.set(roomId, replica);
      for (const listener of this.replicaListeners) listener(roomId, replica);
    }
  }

  // ---- automation ----

  private automateSoon(): void {
    if (this.stopped || this.automateTimer) return;
    this.automateTimer = later(() => {
      this.automateTimer = null;
      void this.automate();
    }, 300);
  }

  private async automate(): Promise<void> {
    // Much longer than the 30-s tick since the last run: this computer was asleep, and its record may be old again.
    const now = Date.now();
    if (this.lastAutomate > 0 && now - this.lastAutomate > 120_000) this.node.recompare();
    this.lastAutomate = now;
    // Asked again while running (the record changed meanwhile: a new room key to hand out, say): once more after this
    // run, not at the next tick (half a minute), as the edits sealed under that key can't be read until then.
    if (this.automating) return void (this.automateAgain = true);
    if (this.stopped || !this.isMember()) return;
    this.automating = true;
    try {
      this.syncReplicas();
      this.ensureWraps();
      // Changes to the record wait until it has been compared with a member's since this device started: made on an
      // old record (an invite used meanwhile, say), they would only start a branch of their own.
      if (this.node.recordCompared) {
        await this.rotateWhereNeeded();
        await this.recordJoins();
        await this.withdrawExpiredInvites();
        await this.removeDeparted();
      }
      this.collectBlobs();
      this.passOnOldWork();
    } catch (error) {
      this.deps.log(`automation: ${(error as Error).message}`);
    } finally {
      this.automating = false;
      if (this.automateAgain) {
        this.automateAgain = false;
        this.automateSoon();
      }
    }
  }

  /** Where the others were reached, or said to be, kept for the next start (where discovery doesn't reach). */
  private rememberAddresses(): void {
    const book = (this.manager?.addressBook() ?? []).filter(([device]) => device !== this.settings.deviceId).sort();
    if (book.length === 0 || JSON.stringify(book) === JSON.stringify(this.settings.addresses ?? [])) return;
    this.settings.addresses = book;
    void this.deps.save().catch((error) => this.deps.log(`settings not saved: ${String(error)}`));
  }

  private entitled(state: WorkspaceState, roomId: string, deviceId: string): boolean {
    const device = activeDevice(state, deviceId);
    return device !== null && roleIn(state, roomId, device.user) !== undefined;
  }

  /**
   * Every key this device holds goes to every entitled device that hasn't confirmed holding it (no receipt yet),
   * once from each wrapper; and this device files its own receipt. The lowest online holder wraps at once; every
   * other holder steps in once a device has gone without a receipt for a while, so no single member (who might send
   * a wrong key, or nothing) can keep a key from anyone.
   */
  private ensureWraps(): void {
    const state = this.state;
    const now = Date.now();
    // The wraps, looked at once: who has shown they hold each key, and what this device wrapped. A device shows it holds
    // a key by wrapping it to itself (a receipt); a wrap someone else sent proves nothing (it could carry a wrong key).
    const holders = new Map<string, Set<string>>();
    const mine = new Set<string>();
    for (const { body } of this.node.allWraps()) {
      if (body.to === body.by) holders.set(`${body.room}/${body.n}`, (holders.get(`${body.room}/${body.n}`) ?? new Set<string>()).add(body.to));
      if (body.by === this.settings.deviceId) mine.add(`${body.room}/${body.n}/${body.to}`);
    }
    const online = new Set([...this.connectedDevices(), this.settings.deviceId]);
    const stillMissing = new Map<string, number>();
    for (const [roomId, replica] of this.replicas) {
      const room = state.rooms[roomId];
      if (!room) continue;
      const entitled = Object.entries(state.devices).filter(([deviceId]) => this.entitled(state, roomId, deviceId));
      for (const epoch of room.epochs) {
        const key = replica.keyFor(epoch.n);
        if (!key) continue;
        const held = holders.get(`${roomId}/${epoch.n}`) ?? new Set<string>();
        // Of the devices that hold the key and are online right now, the lowest id hands it out (fewer duplicates).
        const wrapper = [...held, this.settings.deviceId].filter((device) => online.has(device)).sort()[0] === this.settings.deviceId;
        for (const [deviceId, device] of entitled) {
          const slot = `${roomId}/${epoch.n}/${deviceId}`;
          if (held.has(deviceId) || mine.has(slot)) continue;
          const since = this.missingSince.get(slot) ?? now;
          stillMissing.set(slot, since);
          if (deviceId !== this.settings.deviceId && !wrapper && now - since < STEP_IN_MS) continue;
          try {
            this.node.addWrap(wrapRoomKey(this.settings.id, roomId, epoch.n, key, { id: deviceId, agree: device.agree }, this.secrets.sign));
          } catch (error) {
            this.deps.log(`wrap for ${deviceId}: ${(error as Error).message}`);
          }
        }
      }
    }
    this.missingSince = stillMissing;
  }

  /**
   * A device that held the current room key lost its access (revoked, removed, or left the room): start a new key.
   * Exactly one writer does it: the lowest device id among the room's writers that are online.
   */
  private async rotateWhereNeeded(): Promise<void> {
    const state = this.state;
    // The keys held by a device that lost access, looked up once for every room (there can be thousands of wraps).
    const stale = new Set(this.node.savedWraps().filter(({ body }) => !this.entitled(state, body.room, body.to)).map(({ body }) => `${body.room}/${body.n}/${body.commit}`));
    for (const [roomId, replica] of this.replicas) {
      const room = state.rooms[roomId];
      if (!room || room.deleted || !roleAtLeast(roleIn(state, roomId, this.settings.userId), "write")) continue;
      const n = room.epochs.length;
      if (!stale.has(`${roomId}/${n}/${room.epochs[n - 1]!.commit}`) || !replica.keyFor(n)) continue;
      if (!this.leads(replica)) continue;
      const key = newRoomKey();
      await this.commit(
        (next) => {
          // Another change may have started a new key meanwhile (a removal, say): then this one isn't needed.
          const epochs = next.rooms[roomId]?.epochs;
          if (epochs?.length === n) epochs.push({ n: n + 1, commit: keyCommitment(this.settings.id, roomId, n + 1, key) });
        },
        [],
        new Map([[roomId, key]])
      );
      this.ensureWraps();
    }
  }

  /** Write proven joins into the record. Done by admins and by the invite's creator, once each. */
  private async recordJoins(): Promise<void> {
    const state = this.node.chain.state;
    for (const join of this.node.joinsInEffect()) {
      const invite = state.invites[join.body.invite];
      if (!invite || invite.used !== undefined) continue;
      if (!(this.isAdmin() || invite.by === this.settings.userId)) continue;
      try {
        await this.commit((next) => foldJoinInto(next, join), [join]);
      } catch (error) {
        this.deps.log(`record join: ${(error as Error).message}`);
      }
    }
  }

  /** Admins withdraw invites that expired by the record's clock, which also closes the window for late joins. */
  private async withdrawExpiredInvites(): Promise<void> {
    if (!this.isAdmin()) return;
    const now = this.recordTime();
    const expired = Object.entries(this.node.chain.state.invites).filter(([, invite]) => invite.used === undefined && invite.expires + JOIN_EXPIRY_SLACK_MS < now);
    if (expired.length === 0) return;
    await this.commit((state) => {
      for (const [inviteId] of expired) delete state.invites[inviteId];
    });
  }

  /**
   * People none of whose computers is in the workspace any more (all left or were revoked) can't act again as themselves:
   * only a computer of theirs can invite another. The lowest online admin computer removes them, so they aren't listed;
   * not the only manager of a room, which must keep one.
   */
  private async removeDeparted(): Promise<void> {
    const state = this.state;
    const admin = (deviceId: string) => {
      const device = activeDevice(state, deviceId);
      return device !== null && state.users[device.user]!.admin;
    };
    if (!admin(this.settings.deviceId) || [...this.connectedDevices(), this.settings.deviceId].filter(admin).sort()[0] !== this.settings.deviceId) return;
    for (const [userId, user] of Object.entries(state.users)) {
      const devices = Object.values(state.devices).filter((device) => device.user === userId);
      if (user.removed || devices.length === 0 || devices.some((device) => !device.revoked) || this.roomsOnlyManagedBy(userId).length > 0) continue;
      await this.removeUser(userId).catch((error: Error) => this.deps.log(`remove ${userId}: ${error.message}`));
    }
  }

  /**
   * Work of people who may no longer write in a room is passed on by the writers holding it (RoomReplica.passOnOldWork):
   * the one that leads, the others only if it is still there a while later.
   */
  private passOnOldWork(): void {
    for (const replica of this.replicas.values()) void replica.passOnOldWork(this.leads(replica));
  }

  /** Whether this device has the lowest id among a room's writers that are online now (one of them acts for them all). */
  private leads(replica: RoomReplica): boolean {
    return [...this.connectedDevices(), this.settings.deviceId].filter((deviceId) => replica.writes(deviceId)).sort()[0] === this.settings.deviceId;
  }

  /**
   * Blobs no file of the room uses any more (older versions, deleted files) are dropped after a grace period, and a
   * blob a file needs again is fetched again. Only with the whole index decrypted, so nothing in use is ever taken.
   */
  private collectBlobs(): void {
    const store = this.node.store;
    let refetch = false;
    for (const [roomId, replica] of this.replicas) {
      if (!replica.isComplete(INDEX_DOC) || replica.epochsMissing().length > 0) continue;
      const used = new Set<string>();
      for (const entry of replica.files().values()) if (entry.blob) used.add(`${entry.blob.by}/${entry.blob.id}`);
      const cutoff = Date.now() - BLOB_GRACE_MS;
      store.dropBlobs(
        roomId,
        store
          .blobsOf(roomId)
          .filter((meta) => meta.at < cutoff && !used.has(`${meta.author}/${meta.id}`))
          .map((meta) => `${meta.author}/${meta.id}`)
      );
      for (const [key] of store.gone(roomId)) {
        if (!used.has(key)) continue;
        store.undrop(roomId, key);
        refetch = true;
      }
    }
    if (refetch) this.node.resync();
  }
}
