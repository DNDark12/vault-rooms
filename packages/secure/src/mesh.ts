import { MAX_FORK_DEPTH, WorkspaceChain, type OfferResult } from "./chain.js";
import { hashOf } from "./crypto.js";
import { cancel, later } from "./timers.js";
import { envelopeKey, isBlobKey, isDocId, parseEnvelope, verifyEnvelope, type Envelope, type PresenceEnvelope, type StoredEnvelope } from "./envelope.js";
import { fail, SecureError } from "./errors.js";
import { MAX_FRAME, PROVEN_MAX_FRAME } from "./frames.js";
import { isId } from "./ids.js";
import { applyJoins, joinHash, parseJoinRecord, PEER_PATTERN, takenBackOut, verifyJoinRecord, type JoinRecord } from "./invite.js";
import { parseKeyWrap, verifyKeyWrap, wrapCounts, wrapSignatureValid, type KeyWrap } from "./keys.js";
import { EnvelopeStore, type VersionVector } from "./store.js";
import * as v from "./validate.js";
import { activeDevice, liveRoom, MAX_CLOCK_SKEW_MS, parseSignedVersion, roleIn, versionHash, type SignedVersion, type WorkspaceState } from "./workspace.js";

/**
 * A mesh node: this device's copy of the workspace (record, pending joins, key wraps, encrypted room content) and
 * its sessions with other peers. Peers exchange only what the other side lacks and pass new things on, so the
 * workspace converges whichever peers happen to be online. Everything received is verified before it is kept or
 * passed on. Transport (TLS, proving who is on the other end) is the caller's job: a session is created for a
 * channel whose remote device id the transport has already proven.
 */

export interface Channel {
  send(message: PeerMessage): void;
  /** Resolves when the transport can accept another bulk batch, or closes. */
  drained?(): Promise<void>;
  close(reason: string): void;
  /** Called once the other side is a member and the session is running (a transport lifts its pre-membership limits). */
  ready?(): void;
  /** Called before that once the other side has shown it holds our record: its versions may come in large messages. */
  widen?(): void;
}

type Recent = Array<[number, string]>;
type DocSummary = { vv: VersionVector; snaps: string[] };

export type PeerMessage =
  /** First message on a session: where my workspace record stands (`head` -1: I have none yet, I'm joining). */
  | { t: "hello"; ws: string; head: number; recent: Recent; items?: string[] }
  /** Consecutive workspace versions, starting right after one the receiver has (or at genesis for a joiner). */
  | { t: "versions"; versions: unknown[]; end?: number; hash?: string }
  | { t: "joins"; joins: unknown[] }
  | { t: "wraps"; wraps: unknown[] }
  /** Summaries of the rooms I hold. */
  | { t: "digests"; rooms: Record<string, string> }
  /** Exactly what I hold of one room (blobs as "author/id", those dropped here included), so the other side can send what I lack. */
  | { t: "room"; room: string; docs: Record<string, DocSummary>; blobs: string[] }
  | { t: "envelopes"; items: unknown[] }
  /** One new envelope, live. `items`: devices it has been sent to already, not to be sent it again (0.3.6 ignores it). */
  | { t: "push"; env: unknown; items?: string[] }
  /** A joining device's first message: its join record. */
  | { t: "join"; join: unknown }
  /** Where devices of the workspace can be reached: [device id, "host:port"] (see MeshNode.addressBook). */
  | { t: "addresses"; items: unknown[] };

export interface MeshEvents {
  /** The workspace record changed; for "replaced", `lost` lists our versions that a winning branch replaced. */
  chain?(result: OfferResult): void;
  /** A new room envelope was stored (from a peer or published here). */
  envelope?(env: StoredEnvelope): void;
  /**
   * An envelope made here is now safely stored (and on its way to peers), or the last of those received for a document
   * that were waiting to be.
   */
  stored?(env: StoredEnvelope): void;
  presence?(env: PresenceEnvelope): void;
  wraps?(): void;
  /** The effective membership changed (record or joins). */
  membership?(): void;
  /** A peer sent something invalid. Reported for diagnostics; never thrown at the caller. */
  rejected?(reason: string, from: string): void;
  sessions?(): void;
  /** The record has just been compared with a member's (see MeshNode.recordCompared). */
  compared?(): void;
}

const RECENT = 64;
const MAX_ITEMS = 500;
const MAX_ADDRESSES = 64;
const MAX_BATCH_BYTES = 8 << 20;
const PRESENCE_MEMORY = 2000;
/** Cursors this far from this computer's clock are let go: as far as the record allows clocks to differ (no NTP offline). */
const PRESENCE_WINDOW_MS = MAX_CLOCK_SKEW_MS;
const MAX_PENDING = 2000;
const MAX_PENDING_WRAPS = 500;
const MAX_STALE = 10_000;
const MAX_JOIN_VERSIONS = 1_000_000;
/** A catch-up quiet for this long has the other peers compare (see MeshNode.compareOthersSoon). */
const CATCH_UP_QUIET_MS = 1_000;
/** A join whose peer makes no progress for this long is given up on (see JoinHandshake). */
const JOIN_IDLE_MS = 30_000;
/** Every key a peer message may carry (each kind checks its own). */
const MESSAGE_KEYS = ["t", "ws", "head", "recent", "versions", "end", "hash", "joins", "wraps", "rooms", "room", "docs", "blobs", "items", "env", "join"];
const MAX_BRANCH_BYTES = 256 << 20;
/** Devices a push may name as having it already (see MeshNode.push): more than a workspace holds. */
const MAX_TOLD = 2000;

/** `items` in runs of at most `maxItems`, and of at most `maxBytes` by `size` (an item larger on its own goes alone). */
function batches<T>(items: readonly T[], maxItems: number, maxBytes = Infinity, size: (item: T) => number = () => 0): T[][] {
  const out: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const n = size(item);
    if (batch.length > 0 && (batch.length >= maxItems || bytes + n > maxBytes)) {
      out.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += n;
  }
  if (batch.length > 0) out.push(batch);
  return out;
}

const versionBytes = (version: SignedVersion) => Buffer.byteLength(JSON.stringify(version), "utf8");

/**
 * Record versions in runs of at most about `maxBytes` (a version is at most LIMITS.versionBytes, so one always fits the
 * frame limits that apply): all of them in one when they fit.
 */
export function versionBatches(versions: SignedVersion[], maxBytes: number): SignedVersion[][] {
  return batches(versions, Infinity, maxBytes, versionBytes);
}

/** Add `by` to a count, dropped at zero: the count after. */
function tally(counts: Map<string, number>, key: string, by: number): number {
  const n = (counts.get(key) ?? 0) + by;
  if (n > 0) counts.set(key, n);
  else counts.delete(key);
  return n;
}

function errorText(error: unknown): string {
  return error instanceof SecureError ? `${error.code}:${error.message}` : `error:${String(error)}`;
}

/** A token bucket: `burst` at once, then one more every `everyMs`. */
/** @internal */
export class Budget {
  private tokens: number;
  private last: number;

  constructor(
    private readonly burst: number,
    private readonly everyMs: number,
    now: number
  ) {
    this.tokens = burst;
    this.last = now;
  }

  /** The budget kept in `budgets` under `key` (a full one at first; once there are `max`, all start again), taken from. */
  static take(budgets: Map<string, Budget>, key: string, max: number, burst: number, everyMs: number, now: number): boolean {
    let budget = budgets.get(key);
    if (!budget) {
      if (budgets.size >= max) budgets.clear();
      budgets.set(key, (budget = new Budget(burst, everyMs, now)));
    }
    return budget.take(now);
  }

  take(now: number): boolean {
    this.tokens = Math.min(this.burst, this.tokens + Math.max(0, now - this.last) / this.everyMs);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens--;
    return true;
  }
}

export class MeshNode {
  readonly store: EnvelopeStore;
  chain: WorkspaceChain;
  private joins = new Map<string, { join: JoinRecord; firstSeen: number }>();
  /** One wrap per (room, epoch, recipient, wrapper): a member can't pile up wraps. */
  private wraps = new Map<string, KeyWrap>();
  /** Joins and wraps that didn't verify yet (our record may be behind); retried when membership changes. */
  private pendingJoins = new Map<string, { join: JoinRecord; firstSeen: number }>();
  /** Kept per device that sent them, so no one can push out what others sent. */
  private pendingWraps = new Map<string, Map<string, KeyWrap>>();
  /**
   * Saved wraps that don't count now. Kept (and saved again) while they may: one of a key the record no longer has (it
   * lost a race) counts again if the record names that key again, as when a room whose creation lost a race is made
   * again; one of the room's newest key shows who holds it, so the key is replaced if they lost access.
   */
  private staleWraps = new Map<string, KeyWrap>();
  private sessions = new Set<PeerSession>();
  private seenPresence = new Set<string>();
  private olderPresence = new Set<string>();
  private presenceBudgets = new Map<string, Budget>();
  private memberRooms = new Set<string>();
  private effectiveCache: { state: WorkspaceState; applied: JoinRecord[] } | null = null;
  /** Envelopes made here that aren't safely stored yet: they don't leave this device until they are. */
  private unpersisted = new Set<string>();
  /** How many of them each document has (`room/doc/`, see envelopeKey): a room folder's pass asks for every file. */
  private unpersistedDocs = new Map<string, number>();
  /** Envelopes received that aren't safely stored yet, counted by document (`room/doc/`, see envelopeKey). */
  private unstoredReceived = new Map<string, number>();
  /** Attempts to store them that are under way. */
  private storing = new Set<Promise<void>>();
  /**
   * Set by the owner: resolves once an envelope is safely on disk. One made here is sent only then, so a crash can never
   * lose an envelope a peer already has, and the counter it used is never handed out twice. One received is passed on at
   * once (its author has it), and stored again until it is (an attachment isn't, see publish).
   */
  persist: ((env: StoredEnvelope) => Promise<void>) | null = null;
  /**
   * Set by the owner (see PeerManager): where devices of the workspace can be reached, told to each peer and to all of
   * them when it changes (shareAddresses), so peers can reach each other without the one that brought them together.
   */
  addressBook: () => Array<[string, string]> = () => [];
  /** Addresses a peer told of, in form only: whoever answers there is checked when dialled. */
  onAddresses: (items: Array<[string, string]>) => void = () => {};
  /** The record listed no other active device when this node started, and it hasn't been away since (see recompare). */
  private alone: boolean;
  /** When a member last answered our hello, and since when an answer counts (see recompare). */
  private answeredAt = 0;
  private answersSince = 0;
  private stopped = false;
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private wrapsDigestCache: string | null = null;
  /** @internal Room summaries, shared by the sessions (see PeerSession.sendRoom). */
  readonly summaries = new Map<string, { version: number; message: PeerMessage }>();
  /** Per room, the devices last seen holding all this one held there, and when (a count shared with madeAt, see holdersOfMine). */
  private sameAs = new Map<string, Map<string, number>>();
  /** Per room, when this device last added something it made. */
  private madeAt = new Map<string, number>();
  private moment = 0;
  /** A received attachment that couldn't be stored is asked for again after this (see publish). */
  private refetchIn = 5_000;
  private refetchTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    chain: WorkspaceChain,
    readonly deviceId: string,
    readonly events: MeshEvents = {},
    store?: EnvelopeStore,
    readonly now: () => number = Date.now
  ) {
    this.chain = chain;
    this.store = store ?? new EnvelopeStore();
    this.store.isMember = (room) => this.isMemberOf(room);
    this.store.onMissingBlob = () => this.resync();
    this.store.now = now;
    this.memberRooms = this.currentMemberRooms();
    this.alone = !this.othersActive();
  }

  get workspaceId(): string {
    return this.chain.workspaceId;
  }

  /**
   * The record has been compared with a member's: a device the signed record lists answered our hello since this node
   * started, or since recompare (a device joining through us doesn't count: it only has what we gave it). Or there is no
   * one to compare with: the record lists no other active device, or listed none when this node started (the devices
   * listed since joined through this one) and it hasn't been away since. Until then, changes the device would make to
   * the record on its own (see MeshService.automate) wait: made on an old record, they would only start a branch.
   */
  get recordCompared(): boolean {
    return this.answeredAt > this.answersSince || this.alone || !this.othersActive();
  }

  private othersActive(): boolean {
    const state = this.chain.state;
    return Object.keys(state.devices).some((id) => id !== this.deviceId && activeDevice(state, id));
  }

  /** Only answers from now on count (see recordCompared), and every peer is asked again: this device may have been away. */
  recompare(): void {
    this.alone = false;
    this.answersSince = this.now();
    for (const session of this.sessions) session.askAgain();
  }

  /** @internal `from` answered our hello. */
  noteAnswer(from: string): void {
    if (!activeDevice(this.chain.state, from)) return;
    const was = this.recordCompared;
    this.answeredAt = Math.max(this.now(), this.answersSince + 1);
    if (!was) this.events.compared?.();
  }

  /** The signed record plus valid joins no one has recorded yet: the membership every check uses. */
  effective(): WorkspaceState {
    return this.withJoins().state;
  }

  /** The joins not recorded yet that take effect here (see applyJoins), in the order they do: the ones to record. */
  joinsInEffect(): JoinRecord[] {
    return this.withJoins().applied;
  }

  private withJoins(): { state: WorkspaceState; applied: JoinRecord[] } {
    if (!this.effectiveCache) this.effectiveCache = applyJoins(this.chain.state, this.workspaceId, this.joins.values());
    return this.effectiveCache;
  }

  /** Whether this device may read a room (its user is a member). */
  isMemberOf(room: string): boolean {
    const state = this.effective();
    const device = activeDevice(state, this.deviceId);
    return device !== null && roleIn(state, room, device.user) !== undefined;
  }

  private currentMemberRooms(): Set<string> {
    return new Set(Object.keys(this.effective().rooms).filter((room) => this.isMemberOf(room)));
  }

  /**
   * Keep a valid join unless one for the same invite with a lower hash is kept already (the one every peer picks, see
   * applyJoins): whoever holds an invite link can make any number of joins with it, but only one is ever kept.
   */
  private keepJoin(hash: string, entry: { join: JoinRecord; firstSeen: number }): boolean {
    for (const [other, kept] of this.joins) {
      if (kept.join.body.invite !== entry.join.body.invite) continue;
      if (other <= hash) return false;
      this.joins.delete(other);
    }
    this.joins.set(hash, entry);
    return true;
  }

  private membershipChanged(): void {
    // Joins the record now covers, or that turned invalid, are dropped; pending ones get another chance.
    for (const [hash, entry] of [...this.joins, ...this.pendingJoins]) {
      this.joins.delete(hash);
      this.pendingJoins.delete(hash);
      try {
        verifyJoinRecord(this.chain.state, this.workspaceId, entry.join, entry.firstSeen);
        this.keepJoin(hash, entry);
      } catch (error) {
        // Kept for later too when the invite's creator lost standing: the invite works again if they get it back.
        if (error instanceof SecureError && (error.code === "join_no_invite" || error.code === "join_creator")) this.pendingJoins.set(hash, entry);
      }
    }
    this.effectiveCache = null;
    // Wraps that stop counting (a key the record no longer has, a room deleted, someone who lost access) are set aside as
    // at start (see restore): kept while worth keeping, so a key that lost a race counts again if the record names it.
    let wrapsChanged = false;
    for (const [slot, wrap] of this.wraps) {
      if (wrapCounts(this.effective(), this.workspaceId, wrap.body)) continue;
      this.dropWrap(slot);
      this.keepAside(wrap);
      wrapsChanged = true;
    }
    for (const waiting of [this.staleWraps, ...this.pendingWraps.values()]) {
      for (const [hash, wrap] of waiting) {
        if (verifyKeyWrap(this.effective(), this.workspaceId, wrap)) {
          waiting.delete(hash);
          const slot = wrapSlot(wrap);
          if (!this.wraps.has(slot)) this.setWrap(slot, wrap);
          wrapsChanged = true;
        } else if (waiting === this.staleWraps && !this.worthKeeping(wrap)) {
          waiting.delete(hash);
          wrapsChanged = true;
        }
      }
    }
    for (const [sender, waiting] of this.pendingWraps) if (waiting.size === 0) this.pendingWraps.delete(sender);
    if (wrapsChanged) this.events.wraps?.();
    // Rooms this device just joined: what it took on snapshots' word while it only relayed them is checked now.
    const rooms = this.currentMemberRooms();
    for (const room of rooms) if (!this.memberRooms.has(room)) this.store.distrustClaims(room);
    this.memberRooms = rooms;
    for (const session of [...this.sessions]) {
      if (session.ready && !activeDevice(this.effective(), session.remoteDevice)) session.close("not_a_member");
      else session.resync();
    }
    this.events.membership?.();
  }

  /**
   * Compare rooms with the other peers once a catch-up has been quiet for a moment (see the "envelopes" message): one
   * comparison for a catch-up of any length, not one per batch (each costs a room summary, and they are rationed).
   * Its source is left out only when it was the only one: two catch-ups at once must reach each other.
   */
  compareOthersSoon(source: PeerSession): void {
    this.compareSources.add(source);
    if (this.stopped) return;
    cancel(this.compareTimer);
    this.compareTimer = later(() => {
      this.compareTimer = null;
      const sources = this.compareSources;
      this.compareSources = new Set();
      for (const session of this.sessions) if (!(sources.size === 1 && sources.has(session))) session.resync();
    }, CATCH_UP_QUIET_MS);
    this.compareTimer.unref?.();
  }

  private compareTimer: ReturnType<typeof setTimeout> | null = null;
  private compareSources = new Set<PeerSession>();

  /** Compare rooms with every peer again (e.g. after forgetting that a blob was dropped). */
  resync(): void {
    if (this.stopped || this.resyncTimer) return;
    // Ask for their summaries so they send what we lack; one request covers a burst of missing files.
    this.resyncTimer = later(() => {
      this.resyncTimer = null;
      for (const session of this.sessions) session.askAgain();
    }, 100);
    this.resyncTimer.unref?.();
  }

  /** Every peer is sent our digests (it asks for what it lacks) and asked for its own (see holdersOfMine), now. */
  compareNow(): void {
    for (const session of this.sessions) {
      session.resync();
      session.askAgain();
    }
  }

  /** @internal `device` holds all this device made in `room`: its digest was ours, or its room summary lacked none of it. */
  holdsMine(room: string, device: string): void {
    let seen = this.sameAs.get(room);
    if (!seen) this.sameAs.set(room, (seen = new Map()));
    seen.set(device, ++this.moment);
  }

  /**
   * The devices known to hold everything this device made in a room: seen holding all it held, at a moment after it
   * last made something there. Null if it holds nothing it made there (nothing to hand over).
   */
  holdersOfMine(room: string): string[] | null {
    const store = this.store;
    const others = (author: string) => author !== this.deviceId;
    const own = this.madeAt.has(room) || store.docs(room).some((doc) => !store.allBy(room, doc, others)) || store.blobsOf(room).some((blob) => blob.author === this.deviceId);
    if (!own) return null;
    const since = this.madeAt.get(room) ?? 0;
    return [...(this.sameAs.get(room) ?? [])].filter(([, at]) => at > since).map(([device]) => device);
  }

  pendingJoinRecords(): JoinRecord[] {
    return [...this.joins.values()].map((entry) => entry.join);
  }

  /** Joins and when this device first saw them, for saving; `restore` puts them back after a restart. */
  joinEntries(): Array<{ join: JoinRecord; firstSeen: number }> {
    return [...this.joins.values(), ...this.pendingJoins.values()];
  }

  /** Reload saved joins and wraps (see savedWraps) without passing them on (peers get them at the next sync). */
  restore(joins: Array<{ join: JoinRecord; firstSeen: number }>, wraps: KeyWrap[]): void {
    for (const entry of joins) this.pendingJoins.set(joinHash(entry.join), entry);
    this.membershipChanged();
    for (const wrap of wraps) {
      if (verifyKeyWrap(this.effective(), this.workspaceId, wrap)) {
        const slot = wrapSlot(wrap);
        if (!this.wraps.has(slot)) this.setWrap(slot, wrap);
      } else if (this.worthKeeping(wrap)) this.keepAside(wrap);
    }
    this.events.wraps?.();
  }

  private keepAside(wrap: KeyWrap): void {
    this.staleWraps.set(hashOf("wrap-hash", wrap), wrap);
    if (this.staleWraps.size > MAX_STALE) this.staleWraps.delete(this.staleWraps.keys().next().value!);
  }

  /**
   * Whether a wrap that doesn't count is worth keeping: its key isn't the record's (the record may name it again), it is
   * of a room's newest key (it shows who holds that key, see staleWraps), or of a room deleted recently enough for a
   * fork to undo that. Otherwise it doesn't count because of who gave or got it: should they get access again, the key
   * is simply wrapped for them anew.
   */
  private worthKeeping(wrap: KeyWrap): boolean {
    const room = this.effective().rooms[wrap.body.room];
    if (!room) return true;
    if (room.deleted) return this.chain.versionAt(this.chain.length - 1 - MAX_FORK_DEPTH)?.body.state.rooms[wrap.body.room]?.deleted !== true;
    return room.epochs[wrap.body.n - 1]?.commit !== wrap.body.commit || wrap.body.n === room.epochs.length;
  }

  /** The wraps that count: of a key the record has, from a device that may give it. */
  allWraps(): KeyWrap[] {
    return [...this.wraps.values()];
  }

  // The wraps are only changed through these, so their digest (see wrapsDigest) is never stale.
  private setWrap(slot: string, wrap: KeyWrap): void {
    this.wraps.set(slot, wrap);
    this.wrapsDigestCache = null;
  }

  private dropWrap(slot: string): void {
    if (this.wraps.delete(slot)) this.wrapsDigestCache = null;
  }

  /** One hash of the wraps that count here: a peer holding the same set isn't sent them again (see PeerSession.hello). */
  wrapsDigest(): string {
    this.wrapsDigestCache ??= hashOf("wraps", [...this.wraps.values()].map((wrap) => wrap.sig).sort());
    return this.wrapsDigestCache;
  }

  /** Wraps to keep on disk: those that count, and those set aside because the record may name their key again. */
  savedWraps(): KeyWrap[] {
    return [...this.wraps.values(), ...this.staleWraps.values()];
  }

  // ---- adding things (made here or received) ----

  /** `appendOnly`: from a device that isn't a member here, only versions that extend our record are taken. */
  offerVersions(versions: SignedVersion[], from?: PeerSession, appendOnly = false): OfferResult {
    const result = this.chain.offer(versions, this.now(), appendOnly);
    if (result.status === "replaced") {
      // Joins recorded in versions that lost wait again, until an admin or the invite's creator records them again;
      // not someone the lost branch itself took back out.
      result.lost.forEach((version, i) => {
        for (const join of version.body.joins ?? []) {
          if (!takenBackOut(version.body.state, result.lost.slice(i + 1), join) && this.pendingJoins.size < MAX_PENDING) this.pendingJoins.set(joinHash(join), { join, firstSeen: version.body.at });
        }
      });
    }
    if (result.status === "appended" || result.status === "replaced") {
      this.effectiveCache = null;
      this.events.chain?.(result);
      // Pass on only what is new here.
      this.broadcast({ t: "versions", versions: this.chain.since(this.chain.length - result.count) }, from);
      this.membershipChanged();
    }
    return result;
  }

  /**
   * True if the join was new and valid. A join for an invite our record doesn't know yet is kept for later, but only
   * when a member passed it on (`keepPending`): a stranger presenting a made-up join gets nothing stored.
   */
  addJoin(join: JoinRecord, from?: PeerSession, keepPending = true): boolean {
    const hash = joinHash(join);
    if (this.joins.has(hash) || this.pendingJoins.has(hash)) return false;
    const entry = { join, firstSeen: this.now() };
    try {
      verifyJoinRecord(this.chain.state, this.workspaceId, join, entry.firstSeen);
    } catch (error) {
      if (keepPending && error instanceof SecureError && error.code === "join_no_invite" && this.pendingJoins.size < MAX_PENDING) this.pendingJoins.set(hash, entry);
      throw error;
    }
    if (!this.keepJoin(hash, entry)) return false;
    this.broadcast({ t: "joins", joins: [join] }, from);
    this.membershipChanged();
    return true;
  }

  addWrap(wrap: KeyWrap, from?: PeerSession): boolean {
    const slot = wrapSlot(wrap);
    if (this.wraps.has(slot)) return false;
    if (!verifyKeyWrap(this.effective(), this.workspaceId, wrap)) {
      // Our record may be behind (a device, room or epoch it doesn't know yet): keep the wrap for later. Kept by its
      // contents, so a wrap that never verifies can't take the place of a genuine one, and not kept at all when its
      // wrapper is known and the signature simply doesn't hold. Kept apart per sender: when too many from one sender
      // wait, its oldest goes, so no one can push out wraps others sent.
      if (wrapSignatureValid(this.effective(), wrap) === false) return false;
      const sender = from?.remoteDevice ?? this.deviceId;
      let waiting = this.pendingWraps.get(sender);
      if (!waiting) this.pendingWraps.set(sender, (waiting = new Map()));
      const hash = hashOf("wrap-hash", wrap);
      if (waiting.has(hash)) return false;
      if (waiting.size >= MAX_PENDING_WRAPS) waiting.delete(waiting.keys().next().value!);
      waiting.set(hash, wrap);
      return false;
    }
    this.setWrap(slot, wrap);
    // Told and passed on together, once the message (or loop) that brought it is done: one event and a few messages
    // for a burst of thousands, not one each (that froze the app and filled every peer's send queue).
    const queued = this.wrapsOut.get(from) ?? [];
    if (queued.push(wrap) === 1) this.wrapsOut.set(from, queued);
    if (this.wrapsOut.size === 1 && queued.length === 1) queueMicrotask(() => this.flushWraps());
    return true;
  }

  /** Wraps taken in since the last flush, by the session they came from (not sent back to it). */
  private wrapsOut = new Map<PeerSession | undefined, KeyWrap[]>();

  /** @internal Tell of and pass on the wraps taken in since the last flush (at once: after a message, in tests). */
  flushWraps(): void {
    const out = this.wrapsOut;
    this.wrapsOut = new Map();
    if (out.size === 0) return;
    this.events.wraps?.();
    if (this.stopped) return;
    for (const [from, wraps] of out) for (const chunk of batches(wraps, MAX_ITEMS)) this.broadcast({ t: "wraps", wraps: chunk }, from);
  }

  /** Store and pass on a room envelope (presence is only passed on). False if invalid, already known or refused. */
  /** `told`: devices that have it already (see push), not sent it again. */
  publish(env: Envelope, from?: PeerSession, told: readonly string[] = []): boolean {
    // Held already, this very envelope (same key and signature, checked when it came first): every peer of a mesh
    // passes each one on, so most copies end here, before the costly check.
    if (env.k === "p" ? this.presenceSeen(env) : this.store.holds(env)) return false;
    if (env.k === "p" && !this.isMemberOf(env.room) && !this.hasTargets(from, told)) return false;
    if (!verifyEnvelope(this.effective(), this.workspaceId, env, !from && env.author === this.deviceId)) return false;
    if (env.k === "p") return this.presence(env, from, told);
    const result = this.store.add(env);
    if (result === "conflict") this.events.rejected?.("equivocation", env.author);
    if (result === "quota") this.events.rejected?.(`quota:${env.room}`, env.author);
    if (result !== "added") return false;
    // Whatever the owner does with it, what follows still happens: one made here unstored would go out in comparisons,
    // and its counter could be used again after a restart.
    try {
      this.events.envelope?.(env);
    } catch (error) {
      this.events.rejected?.(`envelope_event:${errorText(error)}`, this.deviceId);
    }
    const mine = !from && env.author === this.deviceId;
    if (mine) this.madeAt.set(env.room, ++this.moment);
    if (!mine || !this.persist) this.push(env, from, told);
    if (!this.persist) return true;
    if (!mine && env.k === "b") {
      // An attachment received isn't held in memory to be stored again (it can be large): should storing it fail (a full
      // disk, say), it no longer counts as held here, so no one counts on this computer for it, and a peer is asked for
      // it again a while later (longer each time it fails again).
      const { room, author, id } = env;
      this.persist(env).then(
        () => void (this.refetchIn = 5_000),
        () => {
          this.store.invalidateBlob(room, author, id, false);
          if (this.stopped || this.refetchTimer) return;
          this.refetchTimer = later(() => {
            this.refetchTimer = null;
            this.resync();
          }, this.refetchIn);
          this.refetchTimer.unref?.();
          this.refetchIn = Math.min(this.refetchIn * 2, 300_000);
        }
      );
      return true;
    }
    const key = envelopeKey(env);
    const doc = `${env.room}/${env.k === "b" ? "b" : env.doc}/`;
    if (mine) this.unpersisted.add(key);
    tally(mine ? this.unpersistedDocs : this.unstoredReceived, doc, 1);
    const attempt = (retryIn: number): void => {
      // Once stopped, nothing more is written: storage may be gone (left), or in use by the next session.
      if (this.stopped) return;
      const done = this.persist!(env).then(
        () => {
          if (!mine) {
            if (tally(this.unstoredReceived, doc, -1) > 0) return;
            // All that came for the document is stored now: the owner may count on it (see RoomFolder).
            if (!this.stopped) this.events.stored?.(env);
            return;
          }
          this.unpersisted.delete(key);
          tally(this.unpersistedDocs, doc, -1);
          if (this.stopped) return;
          this.push(env, undefined);
          this.events.stored?.(env);
        },
        (error: unknown) => {
          // Not stored yet (a full disk, say): tried again later. One made here isn't sent until then.
          this.events.rejected?.(`not_stored:${errorText(error)}`, this.deviceId);
          if (this.stopped) return;
          const timer = later(() => attempt(Math.min(retryIn * 2, 300_000)), retryIn);
          (timer as { unref?: () => void }).unref?.();
        }
      ).catch((error: unknown) => this.events.rejected?.(`stored:${errorText(error)}`, this.deviceId));
      this.storing.add(done);
      void done.then(() => this.storing.delete(done));
    };
    attempt(5_000);
    return true;
  }

  /** Resolves once the envelopes being stored right now are stored (or failed to be, this time). */
  async stored(): Promise<void> {
    await Promise.all([...this.storing]);
  }

  /** Stop: nothing more is sent, stored or retried (the owner closes the connections). */
  stop(): void {
    this.stopped = true;
    for (const timer of [this.resyncTimer, this.compareTimer, this.refetchTimer]) cancel(timer);
    this.resyncTimer = this.compareTimer = this.refetchTimer = null;
  }

  /** Whether an envelope made here (or the one with this key, see envelopeKey) is still waiting to be stored, so isn't sent yet. */
  isUnpersisted(env: StoredEnvelope | string): boolean {
    return this.unpersisted.size > 0 && this.unpersisted.has(typeof env === "string" ? env : envelopeKey(env));
  }

  /** Whether an envelope made here for a document (`room/doc/`, see envelopeKey; any, without one) is still waiting to be stored. */
  hasUnpersisted(doc?: string): boolean {
    return doc === undefined ? this.unpersisted.size > 0 : this.unpersistedDocs.has(doc);
  }

  /** Whether an envelope received for a document (`room/doc/`, see envelopeKey) is still waiting to be stored. */
  hasUnstoredReceived(doc: string): boolean {
    return this.unstoredReceived.has(doc);
  }

  /** Presence: only fresh messages, at a bounded rate per author, each passed on once. */
  private presenceSeen(env: PresenceEnvelope): boolean {
    const key = `${env.room}/${env.author}/${env.at}/${env.sig}`;
    return this.seenPresence.has(key) || this.olderPresence.has(key);
  }

  private presence(env: PresenceEnvelope, from?: PeerSession, told: readonly string[] = []): boolean {
    const now = this.now();
    if (Math.abs(now - env.at) > PRESENCE_WINDOW_MS) return false;
    const key = `${env.room}/${env.author}/${env.at}/${env.sig}`;
    if (!Budget.take(this.presenceBudgets, env.author, PRESENCE_MEMORY, 60, 40, now)) return false;
    // Two generations, so a message seen just before a turnover still isn't passed on twice.
    if (this.seenPresence.size >= PRESENCE_MEMORY) {
      this.olderPresence = this.seenPresence;
      this.seenPresence = new Set();
    }
    this.seenPresence.add(key);
    this.events.presence?.(env);
    this.push(env, from, told);
    return true;
  }

  // ---- sessions ----

  /** Start a session over an authenticated channel. `remoteDevice` is the device id the transport proved. */
  connect(channel: Channel, remoteDevice: string): PeerSession {
    const session = new PeerSession(this, channel, remoteDevice);
    this.sessions.add(session);
    session.start();
    this.events.sessions?.();
    return session;
  }

  /** @internal */
  detach(session: PeerSession): void {
    if (this.sessions.delete(session)) this.events.sessions?.();
  }

  connectedDevices(): string[] {
    return [...this.sessions].filter((s) => s.ready).map((s) => s.remoteDevice);
  }

  /** Tell every peer where the devices of the workspace can be reached (see addressBook). */
  shareAddresses(): void {
    const items = this.addressBook().slice(0, MAX_ADDRESSES);
    if (items.length > 0) this.broadcast({ t: "addresses", items });
  }

  /**
   * Pass an envelope on to the peers that don't have it yet, saying who does (its author, who sent it, and everyone it
   * goes to now): each of them passes it on only to others. One message for all of them, encoded once.
   */
  private pushTargets(from: PeerSession | undefined, told: readonly string[]): PeerSession[] {
    const known = new Set(told);
    return [...this.sessions].filter((session) => session !== from && session.ready && !known.has(session.remoteDevice));
  }

  private hasTargets(from: PeerSession | undefined, told: readonly string[]): boolean {
    return this.pushTargets(from, told).length > 0;
  }

  private push(env: Envelope, from: PeerSession | undefined, told: readonly string[] = []): void {
    const targets = this.pushTargets(from, told);
    if (targets.length === 0) return;
    const items = [...new Set([...told, env.author, ...(from ? [from.remoteDevice] : []), ...targets.map((session) => session.remoteDevice)])].slice(0, MAX_TOLD);
    const message: PeerMessage = { t: "push", env, items };
    for (const session of targets) session.send(message);
  }

  private broadcast(message: PeerMessage, except?: PeerSession): void {
    for (const session of this.sessions) if (session !== except && session.ready) session.send(message);
  }

  /** @internal Recent version hashes, for working out where two chains meet. */
  recent(): Recent {
    const head = this.chain.head.body.v;
    const out: Recent = [];
    for (let at = Math.max(0, head - RECENT + 1); at <= head; at++) out.push([at, this.chain.hashAt(at)!]);
    return out;
  }
}

function wrapSlot(wrap: KeyWrap): string {
  const { room, n, to, by } = wrap.body;
  return `${room}/${n}/${to}/${by}`;
}

/** One peer, over one channel. The node owns the shared state; the session only speaks the protocol. */
export class PeerSession {
  ready = false;
  private closed = false;
  private budgets = new Map<string, Budget>();
  /** A hello received before the other side was a member here: answered in full once it is (see begin). */
  private earlyHello: Record<string, unknown> | null = null;
  /** Our hello was sent and its answer hasn't ended yet (see MeshNode.recordCompared). */
  private awaiting = false;
  /** Since our hello: versions came (its answer has begun); and the head its own last hello named. */
  private answering = false;
  private theirHead = -1;
  private branch: { chain: WorkspaceChain; start: number; end: number; hash: string; bytes: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private outbound: Promise<void> = Promise.resolve();
  private queuedSends = 0;
  private versionsQueued = 0;
  private roomSends = new Map<string, () => Promise<void>>();
  private sendingRooms = false;
  /** Its hello said it reads versions in parts, judged as one branch (see hello); otherwise it gets them as 0.3.6 sends them. */
  private fragments = false;

  constructor(
    private readonly node: MeshNode,
    private readonly channel: Channel,
    readonly remoteDevice: string
  ) {}

  /** @internal */
  start(): void {
    // A device that isn't a member yet may only introduce itself with a join record.
    if (activeDevice(this.node.effective(), this.remoteDevice)) this.begin();
  }

  /** `answered`: its answer to our hello will come (a joining device has no record to answer with). */
  private begin(answered = true): void {
    this.ready = true;
    this.channel.ready?.();
    this.send(this.hello());
    this.awaiting = answered;
    this.answering = false;
    const items = this.node.addressBook().slice(0, MAX_ADDRESSES);
    if (items.length > 0) this.send({ t: "addresses", items });
    // A hello it sent before it was let in is answered now, as any hello is (with what it lacks, and our rooms).
    const early = this.earlyHello;
    this.earlyHello = null;
    if (early) this.onHello(early);
  }

  /** @internal Ask again where the other side's record stands: its answer counts anew (see MeshNode.recompare). */
  askAgain(): void {
    if (!this.ready) return;
    this.send(this.hello());
    this.awaiting = true;
    this.answering = false;
  }

  /** Compare rooms again (envelopes refused earlier may verify now). */
  resync(): void {
    if (this.ready) this.sendDigests();
  }

  /**
   * `items` says what this side reads beyond 0.3.6: "fragments", versions sent in parts with `end` and `hash`; and
   * "wraps:<digest>", the wraps it holds (see MeshNode.wrapsDigest), not sent to it again. 0.3.6 takes a hello with
   * `items` (a key its messages may have) and drops a versions message with keys it doesn't know.
   */
  private hello(): PeerMessage {
    return { t: "hello", ws: this.node.workspaceId, head: this.node.chain.head.body.v, recent: this.node.recent(), items: ["fragments", `wraps:${this.node.wrapsDigest()}`] };
  }

  send(message: PeerMessage): void {
    if (message.t === "versions" && message.versions.length > 0 && message.end === undefined) {
      const versions = message.versions as SignedVersion[];
      const last = versions[versions.length - 1]!;
      const parts = batches(versions, MAX_ITEMS, PROVEN_MAX_FRAME - (1 << 20), versionBytes);
      // `end` and `hash` only to a side that said it reads them: 0.3.6 drops a message with keys it doesn't know.
      const whole = this.fragments ? { end: last.body.v, hash: versionHash(last) } : {};
      // A change just made (a computer leaving, say) goes at once, not behind a room's transfer of minutes, unless
      // versions sent earlier still wait: the record's order is kept.
      if (parts.length === 1 && this.versionsQueued === 0) {
        if (!this.closed) this.channel.send({ t: "versions", versions: parts[0]!, ...whole });
        return;
      }
      this.versionsQueued++;
      return this.enqueue(async () => {
        try {
          for (const batch of parts) {
            if (this.closed) return;
            this.channel.send({ t: "versions", versions: batch, ...whole });
            if (this.channel.drained) await this.channel.drained();
          }
        } finally {
          this.versionsQueued--;
        }
      });
    }
    // Live edits and cursors go at once, not behind a room's bulk transfer.
    if (message.t === "push") {
      if (!this.closed) this.channel.send(message);
      return;
    }
    this.enqueue(async () => {
      if (this.closed) return;
      this.channel.send(message);
      if (this.channel.drained) await this.channel.drained();
    });
  }

  private enqueue(task: () => Promise<void>): void {
    if (!this.channel.drained) { void task().catch((error) => this.reject(errorText(error))); return; }
    if (++this.queuedSends > 1000) { this.queuedSends--; return this.close("outbound_full"); }
    const start = () => (this.closed ? undefined : task());
    // Nothing queued: sent at once, so a message just before a close still goes (a revoked device learns it is).
    const run = this.queuedSends === 1 ? Promise.resolve(start()) : this.outbound.then(start);
    this.outbound = run.catch((error) => this.reject(errorText(error))).finally(() => this.queuedSends--);
  }

  private clearBranch(): void {
    if (this.branch) cancel(this.branch.timer);
    this.branch = null;
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.clearBranch();
    this.roomSends.clear();
    this.ready = false;
    this.node.detach(this);
    this.channel.close(reason);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private reject(reason: string): void {
    this.node.events.rejected?.(reason, this.remoteDevice);
  }

  /** Requests that make this side send a lot are rationed per session; honest peers stay well within it. */
  private allow(kind: string, burst: number, everyMs: number): boolean {
    if (Budget.take(this.budgets, kind, 5000, burst, everyMs, this.node.now())) return true;
    this.reject(`rate:${kind}`);
    return false;
  }

  /** Feed one message from the channel. Never throws: bad input is reported, and before membership ends the session. */
  receive(raw: unknown): void {
    if (this.closed) return;
    try {
      this.handle(raw);
    } catch (error) {
      this.reject(errorText(error));
      if (!this.ready) this.close("protocol");
    }
  }

  private handle(raw: unknown): void {
    const message = v.obj(raw, "message", MESSAGE_KEYS);
    // An answer to our hello always ends with digests: the records have been compared (see MeshNode.recordCompared).
    // Digests it sent before it read our hello (a comparison of its own) don't count while it named a newer head and
    // the versions it owes us haven't begun.
    if (this.awaiting && message.t === "versions") this.answering = true;
    if (this.awaiting && message.t === "digests" && (this.answering || this.node.chain.head.body.v >= this.theirHead)) {
      this.awaiting = false;
      this.node.noteAnswer(this.remoteDevice);
    }
    if (!this.ready) return this.beforeMembership(message);
    switch (message.t) {
      case "hello":
        if (!this.allow("hello", 3, 30_000)) return;
        return this.onHello(message);
      case "versions":
        this.offer(message);
        return;
      case "joins":
        return this.each(message.joins, (join) => this.node.addJoin(parseJoinRecord(join), this));
      case "wraps":
        this.each(message.wraps, (wrap) => this.node.addWrap(parseKeyWrap(wrap), this));
        return this.node.flushWraps();
      case "digests":
        if (!this.allow("digests", 20, 3_000)) return;
        return this.onDigests(message.rooms);
      case "room":
        return this.onRoom(message);
      case "envelopes": {
        // An answer to our comparison: not pushed to the other peers, one by one (most hold it already); they are asked
        // to compare with us instead, once, and ask for what they lack.
        const told = this.node.connectedDevices();
        let added = false;
        this.each(message.items, (item) => void (this.node.publish(parseEnvelope(item), this, told) && (added = true)));
        if (added) this.node.compareOthersSoon(this);
        return;
      }
      case "push": {
        const told = Array.isArray(message.items) ? message.items.slice(0, MAX_TOLD).filter((id): id is string => isId(id, "d")) : [];
        return this.each([message.env], (item) => this.node.publish(parseEnvelope(item), this, told));
      }
      case "join":
        return this.each([message.join], (join) => this.node.addJoin(parseJoinRecord(join), this));
      case "addresses":
        if (!this.allow("addresses", 5, 60_000)) return;
        return this.onAddresses(message.items);
      default:
        return this.reject("unknown_message");
    }
  }

  /**
   * The other side isn't a member here: a device joining, or a member this device doesn't know of yet (it joined while
   * this one was away, through someone else). Only what proves membership is taken in, each checked as always: its
   * join record, or the record's versions and joins (asked for with a hello of ours, when it counts us as a member).
   * Anything else is let go. Once the record names it, the session starts.
   */
  private beforeMembership(message: Record<string, unknown>): void {
    switch (message.t) {
      case "join": {
        const join = parseJoinRecord(message.join);
        if (join.body.device.id !== this.remoteDevice) return this.close("join_mismatch");
        this.node.addJoin(join, this, false);
        if (!activeDevice(this.node.effective(), this.remoteDevice)) return this.close("not_a_member");
        return this.begin(false);
      }
      case "hello":
        // It holds our record (one of its latest versions after the first is ours): our hello tells it what we lack,
        // and its versions may come in messages as large as members send. To anyone else, nothing is said.
        if (message.ws !== this.node.workspaceId || this.readHello(message).common < 1) return this.close("not_a_member");
        if (!this.allow("hello", 3, 30_000)) return;
        this.earlyHello = message;
        this.channel.widen?.();
        return this.send(this.hello());
      case "versions": {
        // Only after such a hello, and only versions that extend our record, each message as it comes (a branch that
        // would replace part of it comes from members alone); anything else ends the session.
        if (!this.earlyHello || !Array.isArray(message.versions)) return this.close("not_a_member");
        // Parsed once (a message can be 16 MiB); a first version of all among them (parseVersions leaves it out) ends it.
        const versions = this.parseVersions(message.versions);
        if (versions.length !== message.versions.length) return this.close("not_a_member");
        const result = this.offer(message, true, versions);
        if (this.branch) return;
        if (!result || (result.status !== "appended" && result.status !== "duplicate")) return this.close("not_a_member");
        break;
      }
      case "joins":
        // Checked, and nothing kept for later: a made-up join for an invite we don't know yet is dropped.
        this.each(message.joins, (join) => this.node.addJoin(parseJoinRecord(join), this, false));
        break;
      case "digests":
        // Its answer is over, and it isn't a member: nothing more to wait for.
        return this.close("not_a_member");
      default:
        return;
    }
    if (activeDevice(this.node.effective(), this.remoteDevice)) this.begin();
    else if (message.t === "joins") this.close("not_a_member");
  }

  private onAddresses(raw: unknown): void {
    if (!Array.isArray(raw) || raw.length > MAX_ADDRESSES) v.bad("addresses");
    const items: Array<[string, string]> = [];
    for (const item of raw) {
      if (Array.isArray(item) && item.length === 2 && isId(item[0], "d") && typeof item[1] === "string" && PEER_PATTERN.test(item[1])) items.push([item[0], item[1]]);
    }
    this.node.onAddresses(items);
  }

  /** Handle each item of a batch; one bad item doesn't spoil the rest. */
  private each(value: unknown, handle: (item: unknown) => unknown): void {
    if (!Array.isArray(value) || value.length > MAX_ITEMS) v.bad("message.items");
    for (const item of value) {
      try {
        handle(item);
      } catch (error) {
        this.reject(errorText(error));
      }
    }
  }

  /** A hello's head, and the newest version both sides have (-1 if none of its latest versions is ours). */
  private readHello(message: Record<string, unknown>): { theirHead: number; theirHeadHash?: string; common: number } {
    if (Array.isArray(message.items) && message.items.includes("fragments")) this.fragments = true;
    const theirHead = v.int(message.head, "hello.head", -1, 1e12);
    if (!Array.isArray(message.recent) || message.recent.length > RECENT) v.bad("hello.recent");
    let common = -1;
    let theirHeadHash: string | undefined;
    for (const entry of message.recent as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== 2) v.bad("hello.recent");
      const at = v.int(entry[0], "hello.recent.v", 0, 1e12);
      const hash = v.hash(entry[1], "hello.recent.hash");
      if (at === theirHead) theirHeadHash = hash;
      if (this.node.chain.hashAt(at) === hash) common = Math.max(common, at);
    }
    return { theirHead, theirHeadHash, common };
  }

  private onHello(message: Record<string, unknown>): void {
    if (message.ws !== this.node.workspaceId) return this.close("other_workspace");
    // If the other side's head isn't ours, send everything after the newest version both have; a joiner (head -1)
    // gets the whole record from genesis. With none of its latest versions ours, only a branch from inside them could
    // win there (see MAX_FORK_DEPTH): when this side is behind, that is nothing.
    const { theirHead, theirHeadHash, common } = this.readHello(message);
    this.theirHead = theirHead;
    if (theirHead !== this.node.chain.head.body.v || theirHeadHash !== this.node.chain.headHash) {
      const versions = theirHead === -1 ? this.node.chain.all() : this.node.chain.since(common >= 0 ? common + 1 : Math.max(1, theirHead - RECENT + 1));
      if (versions.length > 0) this.send({ t: "versions", versions });
    }
    const joins = this.node.pendingJoinRecords();
    if (joins.length > 0) this.send({ t: "joins", joins });
    // Unless its hello shows it holds the same wraps already (thousands of them in a large workspace).
    if (!(Array.isArray(message.items) && message.items.includes(`wraps:${this.node.wrapsDigest()}`))) {
      const wraps = this.node.allWraps();
      for (const chunk of batches(wraps, MAX_ITEMS)) this.send({ t: "wraps", wraps: chunk });
    }
    this.sendDigests();
  }

  private parseVersions(raw: unknown): SignedVersion[] {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ITEMS) v.bad("versions");
    return raw.map(parseSignedVersion).filter((version) => version.body.v > 0);
  }

  private offer(message: Record<string, unknown>, appendOnly = false, versions = this.parseVersions(message.versions)): OfferResult | undefined {
    if (versions.length === 0) return;
    let complete = versions;
    if (message.end !== undefined || message.hash !== undefined) {
      const end = v.int(message.end, "versions.end", 1, 1e12);
      const hash = v.hash(message.hash, "versions.hash");
      const first = versions[0]!.body.v;
      if (!this.branch && versions[versions.length - 1]!.body.v === end) {
        if (versionHash(versions[versions.length - 1]!) !== hash) v.bad("versions.hash");
      } else {
        if (!this.branch || this.branch.end !== end || this.branch.hash !== hash) {
          this.clearBranch();
          if (first > this.node.chain.length || end < first || end - first >= MAX_JOIN_VERSIONS) v.bad("versions.range");
          const chain = this.node.chain.prefix(first);
          const timer = later(() => { this.reject("versions:incomplete"); this.close("versions:incomplete"); }, 30_000);
          timer.unref?.();
          this.branch = { chain, start: first, end, hash, bytes: 0, timer };
        }
        const branch = this.branch;
        branch.bytes += Buffer.byteLength(JSON.stringify(versions), "utf8");
        if (branch.bytes > MAX_BRANCH_BYTES || versions[versions.length - 1]!.body.v > end || (appendOnly && first < this.node.chain.length)) {
          this.clearBranch();
          v.bad("versions.range");
        }
        const checked = branch.chain.offer(versions, this.node.now(), true);
        if (checked.status !== "appended" && checked.status !== "duplicate") {
          this.clearBranch();
          const reason = checked.status === "rejected" ? checked.reason : "fork";
          this.reject(`versions:${reason}`);
          return { status: "rejected", reason };
        }
        if (checked.status === "appended") branch.timer.refresh();
        if (branch.chain.head.body.v < end) return;
        this.clearBranch();
        if (branch.chain.headHash !== hash) v.bad("versions.hash");
        complete = branch.chain.since(branch.start);
      }
    }
    const result = this.node.offerVersions(complete, this, appendOnly);
    if (result.status === "rejected" && result.reason !== "loses") this.reject(`versions:${result.reason}`);
    return result;
  }

  /** Every room of the record that isn't deleted: peers relay rooms they aren't in, as ciphertext. */
  private rooms(): string[] {
    return Object.entries(this.node.effective().rooms)
      .filter(([, room]) => !room.deleted)
      .map(([roomId]) => roomId);
  }

  private sendDigests(): void {
    const rooms: Record<string, string> = {};
    for (const room of this.rooms()) rooms[room] = this.node.store.digest(room);
    this.send({ t: "digests", rooms });
  }

  private onDigests(raw: unknown): void {
    const theirs = v.idMap(raw, "digests", "r", 10_000);
    this.enqueue(async () => {
      for (const room of this.rooms()) {
        if (this.closed) return;
        if (theirs[room] === this.node.store.digest(room)) {
          this.node.holdsMine(room, this.remoteDevice);
          continue;
        }
        this.sendRoom(room);
        if (this.channel.drained) await this.channel.drained();
      }
    });
  }

  private sendRoom(room: string): void {
    const store = this.node.store;
    const gone = store.gone(room); // lets go of expired entries (a change) before the cache is looked at
    const version = store.roomVersion(room);
    const cached = this.node.summaries.get(room);
    if (cached?.version === version) return this.channel.send(cached.message);
    const docs: Record<string, DocSummary> = {};
    // As large as a member reads. These are hints: what is left out is sent again, never lost.
    let remaining = MAX_FRAME - (1 << 20);
    const fits = (value: unknown) => {
      const bytes = Buffer.byteLength(JSON.stringify(value), "utf8") + 1;
      if (bytes > remaining) return false;
      remaining -= bytes;
      return true;
    };
    // Blob keys first: one left out makes the other side send a whole attachment again.
    const blobs: string[] = [];
    for (const key of [...store.blobKeys(room), ...gone.map(([key]) => key)]) {
      if (blobs.length >= 100_000 || !fits(key)) break;
      blobs.push(key);
    }
    for (const doc of store.docs(room).slice(0, 100_000)) {
      const { part, bytes } = store.summaryOf(room, doc);
      if (bytes > remaining) break;
      remaining -= bytes;
      docs[doc] = part;
    }
    const message: PeerMessage = { t: "room", room, docs, blobs };
    // The same for every peer: built once per change of the room, for the few rooms compared last.
    const summaries = this.node.summaries;
    const entry = { version, message };
    summaries.delete(room);
    summaries.set(room, entry);
    // Few, and for the comparisons of the moment only (every peer asks after a change), not for the session: each keeps
    // its encoded frame too (see encodeFrame), up to tens of MB for a very large room.
    if (summaries.size > 4) summaries.delete(summaries.keys().next().value!);
    later(() => summaries.get(room) === entry && summaries.delete(room), 60_000).unref?.();
    this.channel.send(message);
  }

  /** Send history absent from the other side's bounded hints (omitted entries count as unknown). */
  private onRoom(message: Record<string, unknown>): void {
    const room = v.id(message.room, "room.room", "r");
    if (!liveRoom(this.node.effective(), room)) return;
    if (!this.allow(`room:${room}`, 6, 10_000)) return;
    const theirs = parseRoomSummary(message.docs);
    if (!Array.isArray(message.blobs) || message.blobs.length > 100_000) v.bad("room.blobs");
    const theirBlobs = new Set(message.blobs.map((key) => (isBlobKey(key) ? key : v.bad("room.blob"))));
    const store = this.node.store;
    const missing: StoredEnvelope[] = [];
    for (const doc of store.docs(room)) {
      const summary = theirs.get(doc) ?? { vv: {}, snaps: [] };
      const snaps = new Set(summary.snaps);
      for (const key of store.snapshotKeys(room, doc)) if (!snaps.has(key)) missing.push(store.snapshotByKey(room, doc, key)!);
      for (const env of store.missingFor(room, doc, summary.vv)) missing.push(env);
    }
    // Envelopes still being stored go out on their own once they are.
    const blobs = store.blobsOf(room).filter((meta) => !theirBlobs.has(`${meta.author}/${meta.id}`));
    // Busy with others' changes, it may never hold just what this side does: what counts is that it lacks none of ours.
    const me = this.node.deviceId;
    if (!missing.some((env) => env.author === me) && !blobs.some((meta) => meta.author === me)) this.node.holdsMine(room, this.remoteDevice);
    const send = async () => {
      await this.sendBatched(missing.filter((env) => !this.node.isUnpersisted(env)));
      if (blobs.length > 0) await this.sendBlobs(room, blobs);
    };
    if (!this.channel.drained) return this.enqueue(send);
    // One pending response per room, even while a slow peer asks about every room.
    this.roomSends.set(room, send);
    if (this.sendingRooms) return;
    this.sendingRooms = true;
    this.enqueue(async () => {
      try {
        while (!this.closed && this.roomSends.size > 0) {
          const [id, next] = this.roomSends.entries().next().value!;
          this.roomSends.delete(id);
          await next();
        }
      } finally {
        this.sendingRooms = false;
        this.roomSends.clear();
      }
    });
  }

  /** Blobs are read from storage one at a time and sent in their own batches. */
  private async sendBlobs(room: string, blobs: Array<{ author: string; id: string }>): Promise<void> {
    for (const { author, id } of blobs) {
      if (this.closed) return;
      let env;
      try { env = await this.node.store.loadBlob(room, author, id); }
      catch (error) { this.reject(`blob_read:${errorText(error)}`); continue; }
      if (env && !this.node.isUnpersisted(env)) {
        this.channel.send({ t: "envelopes", items: [env] });
        if (this.channel.drained) await this.channel.drained();
      }
    }
  }

  /** Keep at most one bounded batch in the socket, then wait for drain before sending another. */
  private async sendBatched(envs: StoredEnvelope[]): Promise<void> {
    for (const batch of batches(envs, MAX_ITEMS, MAX_BATCH_BYTES, (env) => env.ct.length)) {
      if (this.closed) return;
      this.channel.send({ t: "envelopes", items: batch });
      if (this.channel.drained) await this.channel.drained();
    }
  }
}

function parseRoomSummary(raw: unknown): Map<string, DocSummary> {
  const entries = Object.entries(v.plain(raw, "room.docs"));
  if (entries.length > 100_000) v.bad("room.docs");
  const out = new Map<string, DocSummary>();
  for (const [doc, value] of entries) {
    if (!isDocId(doc)) v.bad("room.docs.id");
    const o = v.obj(value, "room.doc", ["vv", "snaps"]);
    const vv: VersionVector = {};
    for (const [author, clock] of Object.entries(v.idMap(o.vv, "room.vv", "d", 5000))) vv[author] = v.int(clock, "room.vv.clock", 0, Number.MAX_SAFE_INTEGER);
    if (!Array.isArray(o.snaps) || o.snaps.length > 100) v.bad("room.snaps");
    out.set(doc, { vv, snaps: o.snaps.map((key) => v.str(key, "room.snaps.key", 200)) });
  }
  return out;
}

/**
 * A device joining with an invite link has no workspace record yet. It sends its join record, receives the record
 * from genesis, and checks that it is the workspace the link named and that the record knows this invite. Then the
 * caller starts a normal node and session on the same channel.
 */
export class JoinHandshake {
  /**
   * The record as it comes, checked message by message (the first version must be this workspace's genesis, each next
   * one must extend it): whoever answers at an address of the link isn't known yet, so nothing unchecked is held, and
   * one that stops sending is given up on (JOIN_IDLE_MS), so the link's next address is tried.
   */
  private chain: WorkspaceChain | null = null;
  private targetHead = -1;
  private done = false;
  private idle: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly channel: Channel,
    private readonly workspaceId: string,
    private readonly join: JoinRecord,
    private readonly onChain: (chain: WorkspaceChain) => void,
    private readonly onFail: (reason: string) => void
  ) {}

  start(): void {
    this.channel.send({ t: "join", join: this.join });
    this.waitForMore();
  }

  private waitForMore(): void {
    cancel(this.idle);
    this.idle = later(() => this.finish(() => this.onFail("join_timeout")), JOIN_IDLE_MS);
    this.idle.unref?.();
  }

  private finish(then: () => void): void {
    if (this.done) return;
    this.done = true;
    cancel(this.idle);
    then();
  }

  receive(raw: unknown): void {
    if (this.done) return;
    try {
      const message = v.obj(raw, "message", MESSAGE_KEYS);
      if (message.t === "hello") {
        if (message.ws !== this.workspaceId) fail("other_workspace");
        if (this.targetHead < 0) this.waitForMore();
        this.targetHead = v.int(message.head, "hello.head", 0, MAX_JOIN_VERSIONS);
        this.channel.send({ t: "hello", ws: this.workspaceId, head: -1, recent: [] });
      } else if (message.t === "versions") {
        if (!Array.isArray(message.versions) || message.versions.length > MAX_ITEMS) v.bad("versions");
        const versions = message.versions.map(parseSignedVersion);
        const before = this.chain?.head.body.v ?? -1;
        if (!this.chain && versions.length > 0) {
          this.chain = new WorkspaceChain(versions.shift()!);
          if (this.chain.workspaceId !== this.workspaceId) fail("other_workspace");
        }
        if (this.chain && versions.length > 0) {
          if (this.chain.head.body.v + versions.length > MAX_JOIN_VERSIONS) fail("too_many_versions");
          const result = this.chain.offer(versions, Date.now(), true);
          if (result.status !== "appended" && result.status !== "duplicate") fail("bad_chain", result.status === "rejected" ? result.reason : result.status);
        }
        if ((this.chain?.head.body.v ?? -1) > before) this.waitForMore();
      }
      if (this.targetHead >= 0 && this.chain && this.chain.head.body.v >= this.targetHead) {
        const chain = this.chain;
        // The record must know this invite: still open for this join, or already recorded for this device.
        const invite = chain.state.invites[this.join.body.invite];
        if (invite?.used !== this.join.body.device.id) verifyJoinRecord(chain.state, this.workspaceId, this.join, Date.now());
        this.finish(() => this.onChain(chain));
      }
    } catch (error) {
      this.finish(() => this.onFail(errorText(error)));
    }
  }
}
