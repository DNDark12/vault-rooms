import { freezeDeep, keepEncoding } from "./canonical.js";
import { hashOf } from "./crypto.js";
import { blobKeyOf, envelopeKey, type BlobEnvelope, type DocId, type SnapshotEnvelope, type StoredEnvelope, type UpdateEnvelope } from "./envelope.js";

/** For each author device, the highest clock up to which every update of a document is held (or was folded into a snapshot here). */
export type VersionVector = Record<string, number>;

export function vvDominates(a: VersionVector, b: VersionVector): boolean {
  return Object.entries(b).every(([author, clock]) => (a[author] ?? 0) >= clock);
}

/** `ranges` sorted and merged, without what is at or below `mark` (the mark covers that). */
function mergeRanges(ranges: Array<[number, number]>, mark: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [from, to] of ranges.filter(([, to]) => to > mark).sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else out.push([Math.max(from, mark + 1), to]);
  }
  return out;
}

const inRanges = (ranges: Array<[number, number]> | undefined, clock: number) => ranges?.some(([from, to]) => clock >= from && clock <= to) ?? false;
/**
 * By their first part (unique), in the order a plain sort() gives them without turning every signature into text: ids and
 * keys hold no character below the comma that sort() joins the parts with, so it orders them by that first part too.
 */
const byFirst = (a: [string, ...unknown[]], b: [string, ...unknown[]]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

interface DocEntry {
  updates: Map<string, Map<number, UpdateEnvelope>>;
  snapshots: Map<string, SnapshotEnvelope>;
  /** Per author: every update up to here was held here and is in a kept snapshot, as a member checked (`compact`). */
  marks: VersionVector;
  /** The same on a snapshot's word alone, in rooms this device only relays; dropped if it joins the room. */
  claimed: VersionVector;
  /**
   * Per author: the newest of their snapshots dropped here as checked to be contained in another kept one (see compact).
   * An author's snapshot holds all its earlier ones did, so one up to here is never wanted again: remembering this keeps
   * a dropped snapshot that is still going around the mesh from being taken in and passed on again, forever.
   */
  dropped: VersionVector;
  /**
   * Per author: clock ranges [from, to] above the mark, dropped as checked to be in a kept snapshot (see compact) though
   * an earlier update of theirs never was here (folded into a snapshot before this device had it): the mark can't cover
   * them without covering that one too, so they are refused again by range.
   */
  gone: Record<string, Array<[number, number]>>;
  /** See fingerprint: cleared whenever an envelope is added or removed. */
  fingerprint?: string;
  /** Its part of the room's digest, its encoding kept (see computeDigest): cleared with the fingerprint. */
  digestPart?: readonly unknown[];
  /** Its part of the room summary, and that part's size (see summaryOf): cleared whenever its vector or snapshots may change. */
  summary?: { part: { vv: VersionVector; snaps: string[] }; bytes: number };
  /** Envelopes added to it so far (see addsOf). */
  adds: number;
}

/** What is kept in memory of a blob; the ciphertext itself stays in a BlobStorage. */
export interface BlobMeta {
  room: string;
  author: string;
  id: string;
  /** Key epoch it is sealed under. */
  n: number;
  /** Ciphertext length (base64url characters). */
  size: number;
  /** When it arrived here (ms). */
  at: number;
}

/** Where blob ciphertext lives: on disk in the plugin, in memory by default. */
export interface BlobStorage {
  put(env: BlobEnvelope): void;
  get(meta: BlobMeta): Promise<BlobEnvelope | null>;
  remove(meta: BlobMeta): void;
}

class MemoryBlobs implements BlobStorage {
  private blobs = new Map<string, BlobEnvelope>();

  put(env: BlobEnvelope): void {
    this.blobs.set(`${env.room}/${blobKeyOf(env.author, env.id)}`, env);
  }

  async get(meta: BlobMeta): Promise<BlobEnvelope | null> {
    return this.blobs.get(`${meta.room}/${blobKeyOf(meta.author, meta.id)}`) ?? null;
  }

  remove(meta: BlobMeta): void {
    this.blobs.delete(`${meta.room}/${blobKeyOf(meta.author, meta.id)}`);
  }
}

export type AddResult = "added" | "duplicate" | "conflict" | "quota";

export interface StoreListener {
  added?(env: UpdateEnvelope | SnapshotEnvelope): void;
  /** Envelopes of a document were removed or its marks changed: whatever mirrors it should write it out again. */
  docChanged?(room: string, doc: DocId): void;
  /** The blobs remembered as gone in a room changed. */
  goneChanged?(room: string): void;
}

/** Sizes are in ciphertext characters (base64url: 4 for every 3 bytes). */
export const STORE_LIMITS = {
  /** A room's documents. Past it, new document envelopes for the room are refused. */
  roomDocBytes: 256 << 20,
  /** Blobs of a room this device is in. Past it, new blobs are refused. */
  memberBlobBytes: 4 * 1024 ** 3,
  /** Blobs of a room this device only relays. Past it, the oldest are dropped. */
  relayBlobBytes: 1 << 30,
  /** How long a dropped blob is remembered, so peers don't send it again. */
  goneMs: 90 * 86_400_000
};

/**
 * Encrypted envelopes of every room this peer relays, members or not. Callers verify envelopes (`verifyEnvelope`)
 * before adding them. Documents are kept in memory; blob ciphertext goes to a BlobStorage and only its size is kept.
 *
 * Snapshots compact a document, but what a snapshot says it covers is only its author's claim. In a room this device
 * is in, nothing is dropped on a claim: the replica checks that a snapshot really contains an envelope before it
 * asks to drop it (`compact`). In a room it only relays (it can't decrypt), it takes the claim, but only for the
 * snapshot's own author and only for updates it holds: a lying snapshot can cost the relayed copy of its author's own
 * content, never another member's, never a member's own history, and can't push a counter past an update held here.
 */
export class EnvelopeStore {
  private docsByRoom = new Map<string, Map<DocId, DocEntry>>();
  private blobsByRoom = new Map<string, Map<string, BlobMeta>>();
  private goneByRoom = new Map<string, Map<string, number>>();
  private signatures = new Map<string, string>();
  private docBytes = new Map<string, number>();
  private blobBytes = new Map<string, number>();
  /** Whether this device is a member of a room; set by the mesh node. */
  isMember: (room: string) => boolean = () => true;
  /** A cached attachment was missing or corrupt: ask peers for another copy. */
  onMissingBlob?: () => void;
  private unreadable = new Set<string>();
  now: () => number = Date.now;
  /** Per room, a count raised whenever what its digest or summary says may change (see roomVersion). */
  private versions = new Map<string, number>();
  private digests = new Map<string, { version: number; digest: string }>();

  private touch(room: string): void {
    this.versions.set(room, (this.versions.get(room) ?? 0) + 1);
  }

  /** Changes whenever the room's documents, version vectors, snapshots, blobs or dropped blobs may have: a cache key. */
  roomVersion(room: string): number {
    return this.versions.get(room) ?? 0;
  }

  constructor(
    private readonly listener: StoreListener = {},
    readonly blobStorage: BlobStorage = new MemoryBlobs()
  ) {}

  private entry(room: string, doc: DocId): DocEntry {
    let docs = this.docsByRoom.get(room);
    if (!docs) this.docsByRoom.set(room, (docs = new Map()));
    let entry = docs.get(doc);
    if (!entry) {
      docs.set(doc, (entry = { updates: new Map(), snapshots: new Map(), marks: {}, claimed: {}, dropped: {}, gone: {}, adds: 0 }));
      this.docLists.delete(room);
      this.touch(room);
    }
    return entry;
  }

  private markOf(entry: DocEntry, author: string): number {
    return Math.max(entry.marks[author] ?? 0, entry.claimed[author] ?? 0);
  }

  /**
   * "conflict": an envelope with the same identity but different content (an author equivocating); the first stays.
   * "quota": the room is over its storage limit.
   */
  add(env: StoredEnvelope): AddResult {
    if (env.k === "b") return this.addBlob(env);
    const key = envelopeKey(env);
    const existing = this.signatures.get(key);
    if (existing !== undefined) return existing === env.sig ? "duplicate" : "conflict";
    const entry = this.entry(env.room, env.doc);
    const member = this.isMember(env.room);
    if (env.k === "u") {
      if (env.clock <= this.markOf(entry, env.author) || inRanges(entry.gone[env.author], env.clock)) return "duplicate";
    } else {
      if (env.seq <= (entry.dropped[env.author] ?? 0)) return "duplicate";
      if (!member) for (const kept of entry.snapshots.values()) if (kept.author === env.author && vvDominates(kept.covers, env.covers)) return "duplicate";
    }
    const bytes = this.docBytes.get(env.room) ?? 0;
    if (bytes + env.ct.length > STORE_LIMITS.roomDocBytes) return "quota";
    if (env.k === "u") {
      let byClock = entry.updates.get(env.author);
      if (!byClock) entry.updates.set(env.author, (byClock = new Map()));
      byClock.set(env.clock, env);
    } else {
      entry.snapshots.set(key, env);
    }
    this.docBytes.set(env.room, bytes + env.ct.length);
    this.signatures.set(key, env.sig);
    entry.fingerprint = entry.digestPart = entry.summary = undefined;
    entry.adds++;
    this.touch(env.room);
    this.listener.added?.(env);
    if (env.k === "s" && !member) this.compactOnClaim(env.room, env.doc, entry, env);
    return "added";
  }

  /**
   * A relayed room: a snapshot replaces what it claims to cover, but only of its own author (that author's updates
   * held here, and that author's older snapshots). So a lying snapshot can cost a relay at most its author's own
   * content, never another member's.
   */
  private compactOnClaim(room: string, doc: DocId, entry: DocEntry, snapshot: SnapshotEnvelope): void {
    const author = snapshot.author;
    // Up to the newest of its author's updates held here that it covers, past any gap: updates this device missed
    // while off were compacted away everywhere else, so stopping at a gap would keep all that author's later ones.
    const covers = snapshot.covers[author] ?? 0;
    let limit = 0;
    for (const clock of entry.updates.get(author)?.keys() ?? []) if (clock <= covers && clock > limit) limit = clock;
    const remove: StoredEnvelope[] = [];
    const raised = limit > (entry.claimed[author] ?? 0);
    if (raised) {
      for (const [clock, update] of entry.updates.get(author) ?? []) if (clock <= limit) remove.push(update);
      entry.claimed[author] = limit;
    }
    for (const kept of entry.snapshots.values()) if (kept !== snapshot && kept.author === author && vvDominates(snapshot.covers, kept.covers)) remove.push(kept);
    if (!raised && remove.length === 0) return;
    entry.summary = undefined;
    this.touch(room);
    this.removeFrom(room, entry, remove);
    this.listener.docChanged?.(room, doc);
  }

  /**
   * A member checked that a kept snapshot contains each of `remove`: drop them, and remember that each author's updates
   * up to `marks` are folded in (so they aren't fetched again).
   */
  compact(room: string, doc: DocId, remove: StoredEnvelope[], marks: VersionVector): void {
    const entry = this.docsByRoom.get(room)?.get(doc);
    if (!entry) return;
    for (const [author, clock] of Object.entries(marks)) entry.marks[author] = Math.max(entry.marks[author] ?? 0, clock);
    // Each snapshot dropped was checked to be in a kept one: never wanted again (a drop on a mere claim, in a room this
    // device only relays, is forgotten when it joins, like the claim).
    for (const env of remove) if (env.k === "s") entry.dropped[env.author] = Math.max(entry.dropped[env.author] ?? 0, env.seq);
    // Updates past their author's mark (see DocEntry.gone).
    const above = new Map<string, Array<[number, number]>>();
    for (const env of remove) {
      if (env.k !== "u" || env.clock <= (entry.marks[env.author] ?? 0)) continue;
      let list = above.get(env.author);
      if (!list) above.set(env.author, (list = [...(entry.gone[env.author] ?? [])]));
      list.push([env.clock, env.clock]);
    }
    for (const [author, list] of above) entry.gone[author] = mergeRanges(list, entry.marks[author] ?? 0);
    entry.summary = undefined;
    this.touch(room);
    this.removeFrom(room, entry, remove);
    this.listener.docChanged?.(room, doc);
  }

  private removeFrom(room: string, entry: DocEntry, envs: StoredEnvelope[]): void {
    for (const env of envs) {
      const key = envelopeKey(env);
      if (env.k === "b" || this.signatures.get(key) !== env.sig) continue;
      entry.fingerprint = entry.digestPart = entry.summary = undefined;
      if (env.k === "u") {
        const byClock = entry.updates.get(env.author);
        byClock?.delete(env.clock);
        if (byClock?.size === 0) entry.updates.delete(env.author);
      } else {
        entry.snapshots.delete(key);
      }
      this.signatures.delete(key);
      this.docBytes.set(room, (this.docBytes.get(room) ?? 0) - env.ct.length);
    }
  }

  /** This device joined the room: forget what it took on snapshots' word, so that is fetched again and checked. */
  distrustClaims(room: string): void {
    for (const [doc, entry] of this.docsByRoom.get(room) ?? []) {
      if (Object.keys(entry.claimed).length === 0) continue;
      entry.claimed = {};
      entry.summary = undefined;
      this.touch(room);
      this.listener.docChanged?.(room, doc);
    }
  }

  /**
   * Whether part of a document's history on this device couldn't be read yet (its file was in use, say): until it is,
   * the document is incomplete here (see RoomReplica.isComplete), and nothing is decided on the rest of it.
   */
  isUnreadable(room: string, doc: DocId): boolean {
    return this.unreadable.size > 0 && this.unreadable.has(`${room}\u0000${doc}`);
  }

  setUnreadable(room: string, doc: DocId, unreadable: boolean): void {
    if (unreadable) this.unreadable.add(`${room}\u0000${doc}`);
    else this.unreadable.delete(`${room}\u0000${doc}`);
  }

  /** A document's marks, for saving next to its envelopes. */
  marksOf(room: string, doc: DocId): { marks: VersionVector; claimed: VersionVector; dropped: VersionVector; gone: Record<string, Array<[number, number]>> } {
    const entry = this.docsByRoom.get(room)?.get(doc);
    return { marks: { ...(entry?.marks ?? {}) }, claimed: { ...(entry?.claimed ?? {}) }, dropped: { ...(entry?.dropped ?? {}) }, gone: structuredClone(entry?.gone ?? {}) };
  }

  /** Put saved marks back (loading from disk). */
  restoreMarks(room: string, doc: DocId, marks: VersionVector, claimed: VersionVector, dropped: VersionVector = {}, gone: Record<string, Array<[number, number]>> = {}): void {
    const entry = this.entry(room, doc);
    entry.summary = undefined;
    this.touch(room);
    for (const [author, clock] of Object.entries(marks)) entry.marks[author] = Math.max(entry.marks[author] ?? 0, clock);
    for (const [author, clock] of Object.entries(claimed)) entry.claimed[author] = Math.max(entry.claimed[author] ?? 0, clock);
    for (const [author, seq] of Object.entries(dropped)) entry.dropped[author] = Math.max(entry.dropped[author] ?? 0, seq);
    for (const [author, ranges] of Object.entries(gone)) entry.gone[author] = mergeRanges([...(entry.gone[author] ?? []), ...ranges], entry.marks[author] ?? 0);
  }

  /** A room's document ids, sorted: kept until a document is added (comparisons and passes ask for it often). */
  docs(room: string): readonly DocId[] {
    let list = this.docLists.get(room);
    if (!list) this.docLists.set(room, (list = Object.freeze([...(this.docsByRoom.get(room)?.keys() ?? [])].sort())));
    return list;
  }

  private docLists = new Map<string, readonly DocId[]>();

  /**
   * A document's part of the room summary peers compare against (see PeerSession.sendRoom), and its size there: built
   * again only once the document changed, not for every comparison of a room someone types in.
   */
  summaryOf(room: string, doc: DocId): { part: { vv: VersionVector; snaps: string[] }; bytes: number } {
    const entry = this.docsByRoom.get(room)?.get(doc);
    if (entry?.summary) return entry.summary;
    // Snapshots dropped here count as held: a peer that keeps one (a relay) doesn't send it at every comparison.
    const part = { vv: this.vv(room, doc), snaps: [...this.snapshotKeys(room, doc), ...this.droppedSnapshotKeys(room, doc)].slice(0, 100) };
    const summary = { part, bytes: Buffer.byteLength(JSON.stringify({ [doc]: part }), "utf8") + 1 };
    if (entry) entry.summary = summary;
    return summary;
  }

  private vvOf(entry: DocEntry): VersionVector {
    const vv: VersionVector = {};
    for (const author of new Set([...entry.updates.keys(), ...Object.keys(entry.marks), ...Object.keys(entry.claimed)])) {
      let clock = this.markOf(entry, author);
      const byClock = entry.updates.get(author);
      while (byClock?.has(clock + 1)) clock++;
      if (clock > 0) vv[author] = clock;
    }
    return vv;
  }

  /** What this device has of a document: per author, marks, then consecutive updates after them. */
  vv(room: string, doc: DocId): VersionVector {
    const entry = this.docsByRoom.get(room)?.get(doc);
    return entry ? this.vvOf(entry) : {};
  }

  /**
   * The highest counter `author` is known to have used for a document, to continue numbering after a restart. Only
   * what can be trusted for that author counts: updates held, marks, and that author's own snapshots.
   */
  maxClock(room: string, doc: DocId, author: string): number {
    const entry = this.docsByRoom.get(room)?.get(doc);
    if (!entry) return 0;
    let max = this.markOf(entry, author);
    for (const [, to] of entry.gone[author] ?? []) max = Math.max(max, to);
    for (const snapshot of entry.snapshots.values()) if (snapshot.author === author) max = Math.max(max, snapshot.covers[author] ?? 0);
    for (const clock of entry.updates.get(author)?.keys() ?? []) max = Math.max(max, clock);
    return max;
  }

  maxSnapshotSeq(room: string, doc: DocId, author: string): number {
    let max = this.docsByRoom.get(room)?.get(doc)?.dropped[author] ?? 0;
    for (const snapshot of this.docsByRoom.get(room)?.get(doc)?.snapshots.values() ?? []) if (snapshot.author === author) max = Math.max(max, snapshot.seq);
    return max;
  }

  /** Whether every envelope held here for a document is by an author `test` accepts (asked for every document of a room). */
  allBy(room: string, doc: DocId, test: (author: string) => boolean): boolean {
    const entry = this.docsByRoom.get(room)?.get(doc);
    if (!entry) return true;
    for (const author of entry.updates.keys()) if (!test(author)) return false;
    for (const snapshot of entry.snapshots.values()) if (!test(snapshot.author)) return false;
    return true;
  }

  /** Everything held for a document: snapshots, then updates in clock order per author. */
  envelopesOf(room: string, doc: DocId): { snapshots: SnapshotEnvelope[]; updates: UpdateEnvelope[] } {
    const entry = this.docsByRoom.get(room)?.get(doc);
    if (!entry) return { snapshots: [], updates: [] };
    const updates = [...entry.updates.values()].flatMap((byClock) => [...byClock.values()].sort((a, b) => a.clock - b.clock));
    return { snapshots: [...entry.snapshots.values()], updates };
  }

  /** Updates a peer that holds `theirs` lacks, in clock order per author (snapshots go by key, see the room summary). */
  missingFor(room: string, doc: DocId, theirs: VersionVector): UpdateEnvelope[] {
    const out: UpdateEnvelope[] = [];
    // Only what is missing is copied and sorted: usually nothing of a document of many.
    for (const [author, byClock] of this.docsByRoom.get(room)?.get(doc)?.updates ?? []) {
      const from = theirs[author] ?? 0;
      const missing: UpdateEnvelope[] = [];
      for (const update of byClock.values()) if (update.clock > from) missing.push(update);
      for (const update of missing.sort((a, b) => a.clock - b.clock)) out.push(update);
    }
    return out;
  }

  snapshotKeys(room: string, doc: DocId): string[] {
    return [...(this.docsByRoom.get(room)?.get(doc)?.snapshots.keys() ?? [])].sort();
  }

  snapshotByKey(room: string, doc: DocId, key: string): SnapshotEnvelope | undefined {
    return this.docsByRoom.get(room)?.get(doc)?.snapshots.get(key);
  }

  // ---- blobs ----

  private addBlob(env: BlobEnvelope): AddResult {
    const key = blobKeyOf(env.author, env.id);
    const blobs = this.blobsByRoom.get(env.room);
    if (blobs?.has(key) || this.goneByRoom.get(env.room)?.has(key)) return "duplicate";
    const member = this.isMember(env.room);
    const limit = member ? STORE_LIMITS.memberBlobBytes : STORE_LIMITS.relayBlobBytes;
    const over = (this.blobBytes.get(env.room) ?? 0) + env.ct.length - limit;
    if (over > 0 && (member || !this.dropOldest(env.room, over))) return "quota";
    this.keepBlob({ room: env.room, author: env.author, id: env.id, n: env.n, size: env.ct.length, at: this.now() });
    this.blobStorage.put(env);
    return "added";
  }

  private keepBlob(meta: BlobMeta): void {
    let blobs = this.blobsByRoom.get(meta.room);
    if (!blobs) this.blobsByRoom.set(meta.room, (blobs = new Map()));
    blobs.set(blobKeyOf(meta.author, meta.id), meta);
    this.blobBytes.set(meta.room, (this.blobBytes.get(meta.room) ?? 0) + meta.size);
    this.touch(meta.room);
  }

  /** Put back a blob found on disk at startup (its ciphertext stays there). */
  restoreBlob(meta: BlobMeta): void {
    if (!this.blobsByRoom.get(meta.room)?.has(blobKeyOf(meta.author, meta.id))) this.keepBlob(meta);
  }

  /** Put back blobs remembered as gone. */
  restoreGone(room: string, entries: Array<[string, number]>): void {
    let gone = this.goneByRoom.get(room);
    if (!gone) this.goneByRoom.set(room, (gone = new Map()));
    for (const [key, at] of entries) gone.set(key, at);
    this.touch(room);
  }

  /** Make room for `bytes` more in a relayed room by dropping its oldest blobs. */
  private dropOldest(room: string, bytes: number): boolean {
    const oldest = [...(this.blobsByRoom.get(room)?.values() ?? [])].sort((a, b) => a.at - b.at);
    const drop: string[] = [];
    let freed = 0;
    for (const meta of oldest) {
      if (freed >= bytes) break;
      drop.push(blobKeyOf(meta.author, meta.id));
      freed += meta.size;
    }
    if (freed < bytes) return false;
    this.dropBlobs(room, drop);
    return true;
  }

  /** Drop blobs for good, remembering them as gone so peers don't send them again. */
  dropBlobs(room: string, keys: string[]): void {
    const blobs = this.blobsByRoom.get(room);
    if (!blobs || keys.length === 0) return;
    let gone = this.goneByRoom.get(room);
    if (!gone) this.goneByRoom.set(room, (gone = new Map()));
    for (const key of keys) {
      const meta = blobs.get(key);
      if (!meta) continue;
      blobs.delete(key);
      this.blobBytes.set(room, (this.blobBytes.get(room) ?? 0) - meta.size);
      gone.set(key, this.now());
      this.blobStorage.remove(meta);
    }
    this.touch(room);
    this.listener.goneChanged?.(room);
  }

  /** A file needs a blob dropped earlier: forget that it is gone, so a peer can send it again. */
  undrop(room: string, key: string): void {
    if (!this.goneByRoom.get(room)?.delete(key)) return;
    this.touch(room);
    this.listener.goneChanged?.(room);
  }

  blob(room: string, author: string, id: string): BlobMeta | undefined {
    return this.blobsByRoom.get(room)?.get(blobKeyOf(author, id));
  }

  /** The ciphertext of a blob held here, or null. */
  async loadBlob(room: string, author: string, id: string): Promise<BlobEnvelope | null> {
    const meta = this.blob(room, author, id);
    if (!meta) return null;
    const env = await this.blobStorage.get(meta);
    if (!env && this.blob(room, author, id) === meta) this.invalidateBlob(room, author, id);
    return env;
  }

  /**
   * A damaged cache entry must neither claim to be held nor refuse a replacement as intentionally dropped. `askNow`: a
   * peer is asked for it at once (else at the next comparison).
   */
  invalidateBlob(room: string, author: string, id: string, askNow = true): void {
    if (!this.blob(room, author, id)) return;
    const key = blobKeyOf(author, id);
    this.dropBlobs(room, [key]);
    this.undrop(room, key);
    if (askNow) this.onMissingBlob?.();
  }

  /** Blobs held, as "author/id". */
  blobKeys(room: string): string[] {
    return [...(this.blobsByRoom.get(room)?.keys() ?? [])].sort();
  }

  blobsOf(room: string): BlobMeta[] {
    return [...(this.blobsByRoom.get(room)?.values() ?? [])];
  }

  /** Blobs dropped here within STORE_LIMITS.goneMs, as "author/id" with when. */
  gone(room: string): Array<[string, number]> {
    const gone = this.goneByRoom.get(room);
    if (!gone) return [];
    const cutoff = this.now() - STORE_LIMITS.goneMs;
    for (const [key, at] of gone) if (at < cutoff && gone.delete(key)) this.touch(room);
    return [...gone].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /**
   * One short hash of the envelopes held for a document. The same fingerprint, the same envelopes, so (with the keys
   * there were) the same text: a note need not be decrypted to know it hasn't changed (see RoomFolder.applyContent).
   */
  fingerprint(room: string, doc: DocId): string {
    const entry = this.docsByRoom.get(room)?.get(doc);
    if (!entry) return "";
    entry.fingerprint ??= hashOf("doc-fingerprint", {
      // Signatures too: two different envelopes under one key (an author equivocating) never look alike.
      updates: [...entry.updates].map(([author, byClock]): [string, unknown] => [author, [...byClock].sort(([a], [b]) => a - b).map(([clock, env]) => [clock, env.sig])]).sort(byFirst),
      snapshots: [...entry.snapshots].map(([key, env]): [string, string] => [key, env.sig]).sort(byFirst)
    }).slice(0, 22);
    return entry.fingerprint;
  }

  /** How many envelopes were added to a document so far: a replica that took in that many is caught up with it. */
  addsOf(room: string, doc: DocId): number {
    return this.docsByRoom.get(room)?.get(doc)?.adds ?? 0;
  }

  /** Whether this very envelope is held (same key and signature; a blob by its id, or dropped on purpose). */
  holds(env: StoredEnvelope): boolean {
    if (env.k === "b") {
      const key = blobKeyOf(env.author, env.id);
      return this.blobsByRoom.get(env.room)?.has(key) === true || this.goneByRoom.get(env.room)?.has(key) === true;
    }
    if (this.signatures.get(envelopeKey(env)) === env.sig) return true;
    // Or one add() would refuse as a duplicate anyway (an update up to a mark, a snapshot dropped here): neither is
    // stored, so its signature needn't be checked first (a relay sends dropped snapshots again and again).
    const entry = this.docsByRoom.get(env.room)?.get(env.doc);
    if (!entry) return false;
    return env.k === "u" ? env.clock <= this.markOf(entry, env.author) || inRanges(entry.gone[env.author], env.clock) : env.seq <= (entry.dropped[env.author] ?? 0);
  }

  /** Keys of the newest snapshot of each author dropped here (see compact): named as held when rooms are compared. */
  droppedSnapshotKeys(room: string, doc: DocId): string[] {
    const entry = this.docsByRoom.get(room)?.get(doc);
    return entry ? Object.entries(entry.dropped).map(([author, seq]) => `${room}/${doc}/s/${author}/${seq}`) : [];
  }

  /**
   * A short summary of a room's exact contents; two peers with equal digests hold the same envelopes. Cached until the
   * room changes (see roomVersion): every peer's session asks for it.
   */
  digest(room: string): string {
    const version = this.roomVersion(room);
    const cached = this.digests.get(room);
    if (cached?.version === version) return cached.digest;
    const digest = this.computeDigest(room);
    this.digests.set(room, { version, digest });
    return digest;
  }

  /** Each document's part is encoded once and kept until it changes: the digest of a large room is then mostly a join. */
  private computeDigest(room: string): string {
    const parts = this.docs(room).map((doc) => {
      const entry = this.docsByRoom.get(room)!.get(doc)!;
      if (!entry.digestPart) {
        const updates = [...entry.updates].map(([author, byClock]): [string, number[]] => [author, [...byClock.keys()].sort((a, b) => a - b)]).sort(byFirst);
        entry.digestPart = freezeDeep([doc, updates, this.snapshotKeys(room, doc)]);
        keepEncoding(entry.digestPart);
      }
      return entry.digestPart;
    });
    return hashOf("room-digest", { docs: parts, blobs: this.blobKeys(room) });
  }
}
