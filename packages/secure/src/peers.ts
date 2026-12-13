import type { WorkspaceChain } from "./chain.js";
import { createJoinRecord, PEER_PATTERN, type InviteLink, type JoinRecord } from "./invite.js";
import { applyJoins } from "./invite.js";
import { JoinHandshake, type MeshNode, type PeerSession } from "./mesh.js";
import { dial, verifyAcceptor, type PeerLink, type TransportConfig } from "./transport.js";
import { activeDevice, type WorkspaceState } from "./workspace.js";
import type { KeyPair } from "./crypto.js";
import { fail } from "./errors.js";
import type { TlsIdentity } from "./tlsIdentity.js";
import { cancel, every } from "./timers.js";

/**
 * Keeps one connection per peer: dials devices seen by discovery or listed by address, accepts incoming ones, and
 * hands each authenticated connection to the mesh node. When two connections to the same device exist (both
 * dialled at once), the one dialled by the lower device id stays, so both ends drop the same one.
 */

export interface Address {
  host: string;
  port: number;
}

export interface PeerManagerEvents {
  connected?(device: string, link: PeerLink): void;
  disconnected?(device: string, reason: string): void;
  dialFailed?(target: string, reason: string): void;
  /** The address book changed (see addressBook). */
  addresses?(): void;
}

interface Seen extends Address {
  lastSeen: number;
}

/**
 * Where a device was announced from. Anyone can replay a member's announcement from another address, so a new address
 * never replaces one that worked: each address is tried, and backs off, on its own.
 */
interface Candidate {
  firstSeen: number;
  addresses: Map<string, Seen>;
  /** The address the last successful connection used. */
  good?: string;
}

const WAIT_FOR_DIAL_MS = 8_000;
const MIN_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;
/** A connection this device made that closes sooner counts as a failed dial (the other side ended the session, say). */
const STEADY_LINK_MS = 30_000;
const ADDRESSES_PER_DEVICE = 4;
const formatAddress = ({ host, port }: Address) => `${host.includes(":") ? `[${host}]` : host}:${port}`;

export class PeerManager {
  private links = new Map<string, { link: PeerLink; session: PeerSession }>();
  private candidates = new Map<string, Candidate>();
  private dialing = new Set<string>();
  private backoff = new Map<string, { until: number; delay: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  /** This device's own addresses ("host:port"), told to peers with the others' (see addressBook). */
  ownAddresses: () => string[] = () => [];
  /** The address book as peers were last told it. */
  private shared = "";
  /** Addresses given in the settings ("host:port"), and the device that answered there last. */
  private addressOwners = new Map<string, string>();

  constructor(
    private readonly node: MeshNode,
    private readonly config: TransportConfig,
    private readonly staticPeers: () => Address[] = () => [],
    private readonly events: PeerManagerEvents = {},
    private readonly now: () => number = () => performance.now()
  ) {
    node.addressBook = () => this.addressBook();
    node.onAddresses = (items) => this.heard(items);
  }

  start(): void {
    this.timer = every(() => this.tick(), 3_000);
    (this.timer as { unref?: () => void }).unref?.();
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    cancel(this.timer);
    for (const { link } of this.links.values()) link.channel.close("stopping");
    this.links.clear();
  }

  connected(): string[] {
    return [...this.links.keys()];
  }

  /** From discovery. */
  candidate(device: string, host: string, port: number): void {
    if (device === this.config.deviceId) return;
    const now = this.now();
    let candidate = this.candidates.get(device);
    if (!candidate) this.candidates.set(device, (candidate = { firstSeen: now, addresses: new Map() }));
    const key = `${host}:${port}`;
    candidate.addresses.set(key, { host, port, lastSeen: now });
    if (candidate.addresses.size > ADDRESSES_PER_DEVICE) {
      const oldest = [...candidate.addresses].filter(([k]) => k !== candidate!.good && k !== key).sort(([, a], [, b]) => a.lastSeen - b.lastSeen)[0];
      if (oldest) candidate.addresses.delete(oldest[0]);
    }
    this.maybeDial(device);
  }

  /** An authenticated connection: from the server, or made elsewhere (the one a joining device fetched the record over). */
  accept(link: PeerLink): void {
    this.attach(link);
  }

  private tick(): void {
    if (this.stopped) return;
    for (const device of this.candidates.keys()) this.maybeDial(device);
    for (const address of this.staticPeers()) this.dialAddress(address);
    // Peers hear where the others are whenever that changes, so they can reach each other without this device.
    const shared = JSON.stringify(this.addressBook().sort());
    if (shared !== this.shared) {
      this.shared = shared;
      this.node.shareAddresses();
      this.events.addresses?.();
    }
  }

  /**
   * Where devices can be reached: this device's own addresses, then per device the one that worked last and the latest
   * announced or told of. Peers are told it (see MeshNode.addressBook); the owner keeps it, to find the others again
   * after a restart where discovery doesn't reach (see heard).
   */
  addressBook(): Array<[string, string]> {
    const out: Array<[string, string]> = this.ownAddresses().map((address) => [this.config.deviceId, address]);
    for (const [device, candidate] of this.candidates) {
      const seen = [...candidate.addresses].sort(([a, x], [b, y]) => Number(b === candidate.good) - Number(a === candidate.good) || y.lastSeen - x.lastSeen);
      for (const [, address] of seen.slice(0, 2)) out.push([device, formatAddress(address)]);
    }
    return out;
  }

  /** Addresses peers told of, or kept from an earlier session: tried like announced ones, for members only. */
  heard(items: unknown): void {
    if (!Array.isArray(items)) return;
    const members = this.node.effective();
    for (const item of items as unknown[]) {
      if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "string" || !PEER_PATTERN.test(item[1])) continue;
      const address = parseAddress(item[1]);
      if (address && activeDevice(members, item[0])) this.candidate(item[0], address.host, address.port);
    }
  }

  private inBackoff(key: string): boolean {
    const entry = this.backoff.get(key);
    return entry !== undefined && entry.until > this.now();
  }

  private failed(key: string, reason: string): void {
    const previous = this.backoff.get(key)?.delay ?? MIN_BACKOFF_MS / 2;
    const delay = Math.min(MAX_BACKOFF_MS, previous * 2);
    this.backoff.set(key, { until: this.now() + delay, delay });
    this.events.dialFailed?.(key, reason);
  }

  private maybeDial(device: string): void {
    if (this.stopped || this.links.has(device) || this.dialing.has(device)) return;
    const candidate = this.candidates.get(device);
    const record = activeDevice(this.node.effective(), device);
    if (!candidate || !record) return;
    // The lower id dials; the higher one waits a little in case the other side can't reach it (a firewall), then dials too.
    if (this.config.deviceId > device && this.now() - candidate.firstSeen < WAIT_FOR_DIAL_MS) return;
    // The address that worked last, else the most recently announced one that isn't backing off.
    const usable = [...candidate.addresses].filter(([key]) => !this.inBackoff(`${device}@${key}`));
    const [key, address] = usable.find(([k]) => k === candidate.good) ?? usable.sort(([, a], [, b]) => b.lastSeen - a.lastSeen)[0] ?? [];
    if (!key || !address) return;
    this.dialing.add(device);
    dial(this.config, address.host, address.port, { device, fingerprint: record.tls })
      .then((link) => {
        candidate.good = key;
        this.attach(link, `${device}@${key}`);
      })
      .catch((error: Error) => this.failed(`${device}@${key}`, error.message))
      .finally(() => this.dialing.delete(device));
  }

  /** A peer known only by address: dial, then check who answered against the record. */
  private dialAddress(address: Address): void {
    const key = `${address.host}:${address.port}`;
    // Not while the device that answered there is connected, whichever side dialled (nor this device's own address).
    const owner = this.addressOwners.get(key);
    if (this.stopped || this.dialing.has(key) || this.inBackoff(key) || (owner !== undefined && (owner === this.config.deviceId || this.links.has(owner)))) return;
    if ([...this.links.values()].some(({ link }) => link.direction === "out" && link.endpoint?.host.toLowerCase() === address.host.toLowerCase() && link.endpoint.port === address.port)) return;
    this.dialing.add(key);
    dial(this.config, address.host, address.port)
      .then((link) => {
        if (!link.unverifiedAcceptor || !verifyAcceptor(this.node.effective(), this.node.workspaceId, this.config.deviceId, link.unverifiedAcceptor)) {
          link.channel.close("unverified_peer");
          return this.failed(key, "unverified_peer");
        }
        this.addressOwners.set(key, link.remoteDevice);
        if (link.remoteDevice === this.config.deviceId) return link.channel.close("duplicate");
        // A connection there already (both dialled at once) is settled as both ends settle it: see attach.
        this.attach(link, key);
      })
      .catch((error: Error) => this.failed(key, error.message))
      .finally(() => this.dialing.delete(key));
  }

  /** `dialled`: the backoff key of the address this device dialled for it. */
  private attach(link: PeerLink, dialled?: string): void {
    if (this.stopped) return link.channel.close("stopping");
    const existing = this.links.get(link.remoteDevice);
    if (existing) {
      // Keep the connection dialled by the lower device id; both ends reach the same decision.
      const dialerOf = (l: PeerLink) => (l.direction === "out" ? this.config.deviceId : l.remoteDevice);
      const lower = this.config.deviceId < link.remoteDevice ? this.config.deviceId : link.remoteDevice;
      if (dialerOf(existing.link) === lower || dialerOf(link) !== lower) return link.channel.close("duplicate");
      existing.link.channel.close("duplicate");
    }
    const session = this.node.connect(link.channel, link.remoteDevice);
    const entry = { link, session };
    this.links.set(link.remoteDevice, entry);
    link.onMessage((message) => session.receive(message));
    const opened = this.now();
    link.onClose((reason) => {
      // Gone from the connections, and its session closed, before the owner hears of anything: should what the owner is
      // told throw, the device is still dialled again, not taken for connected for good.
      const current = this.links.get(link.remoteDevice) === entry;
      if (current) this.links.delete(link.remoteDevice);
      session.close(reason);
      // Ended right after it was made (refused by the other side, say): dialled again after a while, not at every tick.
      // One of two connections at once giving way to the other is no refusal.
      if (dialled && !this.stopped && reason !== "duplicate") this.now() - opened < STEADY_LINK_MS ? this.failed(dialled, reason) : this.backoff.delete(dialled);
      if (current) this.events.disconnected?.(link.remoteDevice, reason);
    });
    this.events.connected?.(link.remoteDevice, link);
  }
}

/** "host:port" or "[v6 host]:port", as addresses are written in links, settings and address books; null if it isn't one. */
export function parseAddress(text: string): Address | null {
  const trimmed = text.trim();
  const at = trimmed.lastIndexOf(":");
  if (at <= 0) return null;
  const written = trimmed.slice(0, at);
  const host = written.replace(/^\[|\]$/g, "");
  const port = Number(trimmed.slice(at + 1));
  if (host.includes(":") && !/^\[.*\]$/.test(written)) return null;
  return host && Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : null;
}

/** An empty membership, for a device that has no workspace record yet. */
function noMembership(): WorkspaceState {
  return { name: "joining", roomCreation: "admins", users: {}, devices: {}, invites: {}, rooms: {} };
}

/**
 * Join a workspace with an invite link: dial the peers the link lists, send the join record, receive and check the
 * workspace record, then check the peer that answered against it. Resolves with the record, the join record and the
 * open connection (to be adopted by a PeerManager once the node exists).
 */
export async function joinWorkspace(input: {
  invite: InviteLink;
  extraPeers?: Address[];
  userName: string;
  deviceName: string;
  deviceKey: KeyPair;
  agreementKey: KeyPair;
  tls: TlsIdentity;
  /** For joining as another device of an existing user (invites made "for" that user). */
  existingUserId?: string;
  newUserId: string;
  /** The exact durable attempt to resume, including its original timestamp and signatures. */
  join?: JoinRecord;
}): Promise<{ chain: WorkspaceChain; join: JoinRecord; link: PeerLink }> {
  const { invite } = input;
  const config: TransportConfig = { workspaceId: invite.workspaceId, deviceId: "", deviceKey: input.deviceKey, tls: input.tls, membership: noMembership };
  const join = input.join ?? createJoinRecord({
    workspaceId: invite.workspaceId,
    inviteId: invite.inviteId,
    secret: invite.secret,
    user: { id: input.existingUserId ?? invite.forUser ?? input.newUserId, name: input.userName },
    deviceName: input.deviceName,
    deviceKey: input.deviceKey,
    agreementPublicKey: input.agreementKey.publicKey,
    tlsFingerprint: input.tls.fingerprint
  });
  config.deviceId = join.body.device.id;
  const addresses: Address[] = [...invite.peers.map(parseAddress).filter((address) => address !== null), ...(input.extraPeers ?? [])];
  const errors: string[] = [];
  // A computer of the workspace that answered and then let us go (the connection closed from its side) refused the
  // invite: expired, used, withdrawn, or not known there yet. A check failing here, or no answer, isn't that.
  let refused = false;
  // Every address at once: a computer has addresses no one else can reach (a VPN's, a virtual network's), and each
  // would cost the whole auth timeout. The first whose record checks out is kept; every other connection is closed.
  let won = null as { chain: WorkspaceChain; link: PeerLink } | null;
  let first!: () => void;
  const settled = new Promise<void>((resolve) => (first = resolve));
  const open = new Set<PeerLink>();
  const attempts = addresses.map(async (address) => {
    let link: PeerLink | null = null;
    let dialed = false;
    try {
      const opened = (link = await dial(config, address.host, address.port));
      dialed = true;
      if (won) return;
      open.add(opened);
      const chain = await new Promise<WorkspaceChain>((resolve, reject) => {
        const handshake = new JoinHandshake(opened.channel, invite.workspaceId, join, resolve, (reason) => reject(new Error(reason)));
        opened.onMessage((message) => handshake.receive(message));
        opened.onClose((reason) => reject(new Error(reason)));
        handshake.start();
      });
      // Now that the record is known, check that whoever answered is the device it claimed, with its pinned certificate.
      const membership = applyJoins(chain.state, chain.workspaceId, [{ join, firstSeen: Date.now() }]).state;
      if (!opened.unverifiedAcceptor || !verifyAcceptor(membership, chain.workspaceId, join.body.device.id, opened.unverifiedAcceptor)) throw new Error("unverified_peer");
      if (won) return;
      won = { chain, link: opened };
      link = null;
      first();
    } catch (error) {
      // A computer we have another connection to (at another of its addresses) closing this one keeps the other: no
      // refusal, unless the other is closed too.
      const closedBy = link?.remoteDevice;
      const another = [...open].some((other) => other !== link && other.remoteDevice === closedBy);
      if (dialed && !another && (error as Error).message === "socket_closed") refused = true;
      errors.push(`${address.host}:${address.port} ${(error as Error).message}`);
    } finally {
      // Only the connection that worked is kept (for the first session).
      if (link) {
        open.delete(link);
        link.channel.close("join_failed");
      }
    }
  });
  await Promise.race([settled, Promise.allSettled(attempts)]);
  if (won) {
    for (const other of open) if (other !== won.link) other.channel.close("join_failed");
    return { chain: won.chain, join, link: won.link };
  }
  fail(refused ? "join_refused" : "join_unreachable", `could not join: ${errors.join("; ") || "no peer addresses"}`);
}
