import { describe, expect, it } from "vitest";
import { b64u, utf8 } from "./bytes.js";
import { canonicalJson } from "./canonical.js";
import { hashTagged } from "./crypto.js";
import { newRoomKey } from "./keys.js";
import { SecureError } from "./errors.js";
import { blobId, INDEX_DOC, openEnvelope, parseEnvelope, sealBlob, sealPresence, sealSnapshot, sealUpdate, verifyEnvelope, type SealContext } from "./envelope.js";
import { EnvelopeStore, STORE_LIMITS, vvDominates } from "./store.js";
import { createRoom, founder, invite, step } from "./testkit.js";
import { randomId } from "./ids.js";

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return error instanceof SecureError ? error.code : String(error);
  }
  return "no error";
};

function setup() {
  const { chain, ws, admin } = founder();
  const { joiner: writer } = invite(chain, admin, { userName: "Wen" });
  const { joiner: reader } = invite(chain, admin, { userName: "Rae" });
  const { roomId, key } = createRoom(chain, admin, "Docs", { [writer.userId]: "write", [reader.userId]: "read" });
  const ctx = (device: typeof writer): SealContext => ({ ws, room: roomId, n: 1, key, author: device.sign });
  return { chain, ws, admin, writer, reader, roomId, key, ctx };
}

describe("the store's fingerprints and digests", () => {
  it("stay what older versions compute, whatever the authors' ids (one the start of another, say)", () => {
    const { ctx, writer, roomId } = setup();
    const store = new EnvelopeStore();
    const doc = randomId("f");
    const update = sealUpdate(ctx(writer), doc, 1, utf8("x"));
    const snapshot = sealSnapshot(ctx(writer), doc, 1, {}, utf8("s"));
    const authors = ["dAb", "dA", "dAbc", "d_9", "d-x", "dZ", "dAb0", "d0"];
    for (const author of authors) {
      for (const clock of [1, 2, 10]) store.add({ ...update, author, clock, sig: `u${author}${clock}` });
      store.add({ ...snapshot, author, seq: 1, sig: `s${author}` });
    }
    // As sorted by older versions: each part as text.
    const updates = authors.map((author) => [author, [1, 2, 10].map((clock) => [clock, `u${author}${clock}`])]).sort();
    const snapshots = authors.map((author) => [`${roomId}/${doc}/s/${author}/1`, `s${author}`]).sort();
    expect(store.fingerprint(roomId, doc)).toBe(b64u(hashTagged("doc-fingerprint", utf8(canonicalJson({ updates, snapshots })))).slice(0, 22));
    const part = [doc, authors.map((author) => [author, [1, 2, 10]]).sort(), store.snapshotKeys(roomId, doc)];
    expect(store.digest(roomId)).toBe(b64u(hashTagged("room-digest", utf8(canonicalJson({ docs: [part], blobs: [] })))));
  });
});

describe("envelopes", () => {
  it("round-trip for every kind, through JSON and the strict parser", () => {
    const { chain, ws, writer, reader, key, ctx } = setup();
    const doc = randomId("f");
    const envelopes = [
      sealUpdate(ctx(writer), doc, 1, utf8("update")),
      sealSnapshot(ctx(writer), doc, 1, { [writer.id]: 1 }, utf8("state")),
      sealBlob(ctx(writer), utf8("attachment")),
      sealPresence(ctx(reader), 1234, utf8("cursor"))
    ];
    for (const env of envelopes) {
      const parsed = parseEnvelope(JSON.parse(JSON.stringify(env)));
      expect(parsed).toEqual(env);
      expect(verifyEnvelope(chain.state, ws, parsed)).toBe(true);
      expect(openEnvelope(parsed, key).length).toBeGreaterThan(0);
    }
  });

  it("can't be moved to another document, author, clock or room", () => {
    const { chain, ws, writer, key, ctx, admin } = setup();
    const env = sealUpdate(ctx(writer), INDEX_DOC, 1, utf8("text"));
    for (const change of [{ doc: randomId("f") }, { clock: 2 }, { author: admin.id }, { n: 2 }]) {
      const moved = { ...env, ...change };
      expect(verifyEnvelope(chain.state, ws, moved)).toBe(false);
    }
    // Even re-signed by a writer, ciphertext moved to another clock won't decrypt.
    const resealed = sealUpdate(ctx(writer), INDEX_DOC, 2, utf8("x"));
    expect(code(() => openEnvelope({ ...resealed, nonce: env.nonce, ct: env.ct }, key))).toBe("decrypt_failed");
  });

  it("are only accepted from current writers (any member for presence)", () => {
    const { chain, ws, admin, writer, reader, roomId, ctx } = setup();
    expect(verifyEnvelope(chain.state, ws, sealUpdate(ctx(reader), INDEX_DOC, 1, utf8("x")))).toBe(false);
    expect(verifyEnvelope(chain.state, ws, sealPresence(ctx(reader), Date.now(), utf8("x")))).toBe(true);
    const fromWriter = sealUpdate(ctx(writer), INDEX_DOC, 1, utf8("x"));
    step(chain, admin, (state) => (state.rooms[roomId]!.members[writer.userId] = "read"));
    expect(verifyEnvelope(chain.state, ws, fromWriter)).toBe(false);
  });

  it("check blob ids against the plaintext", () => {
    const { roomId, key, ctx, writer } = setup();
    const env = sealBlob(ctx(writer), utf8("real"));
    expect(env.id).toBe(blobId(key, roomId, utf8("real")));
    expect(code(() => openEnvelope({ ...env, id: blobId(key, roomId, utf8("fake")) }, key))).toBe("decrypt_failed");
    expect(blobId(newRoomKey(), roomId, utf8("real"))).not.toBe(env.id);
  });

  it("are parsed strictly", () => {
    const { ctx, writer } = setup();
    const env = JSON.parse(JSON.stringify(sealUpdate(ctx(writer), INDEX_DOC, 1, utf8("x"))));
    expect(code(() => parseEnvelope({ ...env, id: "x" }))).toBe("bad_record");
    expect(code(() => parseEnvelope({ ...env, doc: "../etc" }))).toBe("bad_record");
    expect(code(() => parseEnvelope({ ...env, clock: 0 }))).toBe("bad_record");
    expect(code(() => parseEnvelope({ ...env, extra: 1 }))).toBe("bad_record");
  });
});

describe("envelope store", () => {
  it("tracks contiguous coverage, duplicates and equivocation", () => {
    const { ctx, writer, roomId } = setup();
    const store = new EnvelopeStore();
    const doc = randomId("f");
    const u1 = sealUpdate(ctx(writer), doc, 1, utf8("a"));
    const u3 = sealUpdate(ctx(writer), doc, 3, utf8("c"));
    expect(store.add(u1)).toBe("added");
    expect(store.add(u1)).toBe("duplicate");
    expect(store.add(u3)).toBe("added");
    expect(store.vv(roomId, doc)).toEqual({ [writer.id]: 1 });
    expect(store.add(sealUpdate(ctx(writer), doc, 1, utf8("other a")))).toBe("conflict");
    store.add(sealUpdate(ctx(writer), doc, 2, utf8("b")));
    expect(store.vv(roomId, doc)).toEqual({ [writer.id]: 3 });
    expect(store.missingFor(roomId, doc, { [writer.id]: 1 }).map((e) => (e.k === "u" ? e.clock : -1))).toEqual([2, 3]);
  });

  it("in a room it only relays, lets a snapshot replace its own author's updates it holds and claims", () => {
    const { ctx, writer, admin, roomId } = setup();
    const changed: string[] = [];
    const store = new EnvelopeStore({ docChanged: (_room, doc) => changed.push(doc) });
    store.isMember = () => false;
    const doc = randomId("f");
    for (let clock = 1; clock <= 3; clock++) store.add(sealUpdate(ctx(writer), doc, clock, utf8(`w${clock}`)));
    store.add(sealUpdate(ctx(admin), doc, 1, utf8("a1")));
    store.add(sealSnapshot(ctx(writer), doc, 1, { [writer.id]: 2, [admin.id]: 1 }, utf8("state")));
    expect(changed).toEqual([doc]);
    // Only the writer's own updates go: what the snapshot says of the admin's isn't taken on its word.
    expect(store.envelopesOf(roomId, doc).updates.map((u) => `${u.author === writer.id ? "w" : "a"}${u.clock}`).sort()).toEqual(["a1", "w3"]);
    expect(store.vv(roomId, doc)).toEqual({ [writer.id]: 3, [admin.id]: 1 });
    // A newer snapshot drops the same author's older one; an older one arriving later is ignored.
    expect(store.add(sealSnapshot(ctx(writer), doc, 2, { [writer.id]: 3, [admin.id]: 1 }, utf8("state2")))).toBe("added");
    expect(store.envelopesOf(roomId, doc).snapshots).toHaveLength(1);
    expect(store.add(sealSnapshot(ctx(writer), doc, 3, { [writer.id]: 1 }, utf8("old")))).toBe("duplicate");
    // A lying snapshot can't remove another author's updates or snapshots, nor push any counter up.
    store.add(sealSnapshot(ctx(admin), doc, 1, { [writer.id]: Number.MAX_SAFE_INTEGER, [admin.id]: 1 }, utf8("liar")));
    expect(store.envelopesOf(roomId, doc).snapshots.some((s) => s.author === writer.id)).toBe(true);
    expect(store.vv(roomId, doc)).toEqual({ [writer.id]: 3, [admin.id]: 1 });
    expect(store.maxClock(roomId, doc, writer.id)).toBe(3);
    expect(store.add(sealUpdate(ctx(writer), doc, 4, utf8("w4")))).toBe("added");
    expect(store.missingFor(roomId, doc, { [writer.id]: 3, [admin.id]: 1 }).map((u) => u.clock)).toEqual([4]);
    expect(vvDominates({ a: 2 }, { a: 1 })).toBe(true);
  });

  it("in a room it only relays, keeps dropping an author's updates after missing some that were compacted away elsewhere", () => {
    const { ctx, writer, roomId } = setup();
    const store = new EnvelopeStore();
    store.isMember = () => false;
    const doc = randomId("f");
    const update = (clock: number) => store.add(sealUpdate(ctx(writer), doc, clock, utf8(`w${clock}`)));
    for (let clock = 1; clock <= 5; clock++) update(clock);
    // Off while the writer typed 6..200 and snapshotted them: those updates are gone everywhere, this snapshot covers them.
    store.add(sealSnapshot(ctx(writer), doc, 1, { [writer.id]: 200 }, utf8("state200")));
    for (let clock = 201; clock <= 210; clock++) update(clock);
    expect(store.add(sealSnapshot(ctx(writer), doc, 2, { [writer.id]: 210 }, utf8("state210")))).toBe("added");
    expect(store.envelopesOf(roomId, doc).updates).toEqual([]);
    expect(store.envelopesOf(roomId, doc).snapshots.map((s) => s.seq)).toEqual([2]);
    expect(store.vv(roomId, doc)).toEqual({ [writer.id]: 210 });
    expect(update(150)).toBe("duplicate");
    expect(update(211)).toBe("added");
    // Never past an update held here: a claim beyond what arrived moves the mark only as far as what did.
    store.add(sealSnapshot(ctx(writer), doc, 3, { [writer.id]: 1000 }, utf8("ahead")));
    expect(store.vv(roomId, doc)).toEqual({ [writer.id]: 211 });
    expect(update(212)).toBe("added");
  });

  it("in a room it is in, drops nothing on a snapshot's word", () => {
    const { ctx, writer, admin, roomId } = setup();
    const store = new EnvelopeStore();
    const doc = randomId("f");
    for (let clock = 1; clock <= 3; clock++) store.add(sealUpdate(ctx(writer), doc, clock, utf8(`w${clock}`)));
    store.add(sealSnapshot(ctx(admin), doc, 1, { [writer.id]: Number.MAX_SAFE_INTEGER }, utf8("empty")));
    expect(store.envelopesOf(roomId, doc).updates).toHaveLength(3);
    expect(store.vv(roomId, doc)).toEqual({ [writer.id]: 3 });
    expect(store.maxClock(roomId, doc, writer.id)).toBe(3);
    expect(store.add(sealUpdate(ctx(writer), doc, 4, utf8("w4")))).toBe("added");
    // What a member checked (compact) is dropped and counted as had.
    const [first] = store.envelopesOf(roomId, doc).updates;
    store.compact(roomId, doc, [first!], { [writer.id]: 1 });
    expect(store.envelopesOf(roomId, doc).updates.map((u) => u.clock)).toEqual([2, 3, 4]);
    expect(store.vv(roomId, doc)).toEqual({ [writer.id]: 4 });
    expect(store.add(first!)).toBe("duplicate");
  });

  it("keeps blobs per author, outside memory, and over quota drops the oldest of a relayed room", async () => {
    const { ctx, writer, admin, roomId } = setup();
    const store = new EnvelopeStore();
    const mine = sealBlob(ctx(writer), utf8("same bytes"));
    const theirs = sealBlob(ctx(admin), utf8("same bytes"));
    expect(store.add(mine)).toBe("added");
    expect(store.add(theirs)).toBe("added");
    expect(store.blobKeys(roomId)).toHaveLength(2);
    expect((await store.loadBlob(roomId, writer.id, mine.id))?.sig).toBe(mine.sig);
    store.dropBlobs(roomId, [`${writer.id}/${mine.id}`]);
    expect(store.add(mine)).toBe("duplicate");
    expect(store.gone(roomId).map(([key]) => key)).toEqual([`${writer.id}/${mine.id}`]);
  });

  it("gives equal digests for equal contents, whatever the order", () => {
    const { ctx, writer, admin, roomId } = setup();
    const doc = randomId("f");
    const envs = [sealUpdate(ctx(writer), doc, 1, utf8("a")), sealUpdate(ctx(admin), doc, 1, utf8("b")), sealBlob(ctx(writer), utf8("blob"))];
    const one = new EnvelopeStore();
    const two = new EnvelopeStore();
    envs.forEach((env) => one.add(env));
    [...envs].reverse().forEach((env) => two.add(env));
    expect(one.digest(roomId)).toBe(two.digest(roomId));
    two.add(sealUpdate(ctx(writer), doc, 5, utf8("gap")));
    expect(one.digest(roomId)).not.toBe(two.digest(roomId));
  });

  it("keeps a cached digest only while the room is unchanged, through every kind of change", () => {
    const { ctx, writer, admin, roomId } = setup();
    const store = new EnvelopeStore();
    const fresh = () => (store as unknown as { computeDigest(room: string): string }).computeDigest(roomId);
    const doc = randomId("f");
    const update = sealUpdate(ctx(writer), doc, 1, utf8("a"));
    const blob = sealBlob(ctx(writer), utf8("blob"));
    const snapshot = sealSnapshot(ctx(admin), doc, 1, { [writer.id]: 1 }, utf8("s"));
    const steps: Array<() => unknown> = [
      () => store.add(update),
      () => store.add(sealUpdate(ctx(admin), doc, 1, utf8("b"))),
      () => store.add(blob),
      () => store.add(snapshot),
      () => store.compact(roomId, doc, [update], { [writer.id]: 1 }),
      () => store.restoreMarks(roomId, randomId("f"), { [writer.id]: 3 }, {}),
      () => store.restoreMarks(roomId, doc, { [admin.id]: 4 }, {}),
      () => store.dropBlobs(roomId, [`${writer.id}/${blob.id}`]),
      () => store.undrop(roomId, `${writer.id}/${blob.id}`),
      // Refused for room (the room full): its document is listed all the same.
      () => {
        const limit = STORE_LIMITS.roomDocBytes;
        STORE_LIMITS.roomDocBytes = 0;
        try { store.add(sealUpdate(ctx(writer), randomId("f"), 1, utf8("q"))); } finally { STORE_LIMITS.roomDocBytes = limit; }
      }
    ];
    // As 0.3.8 made it, from scratch: peers on older versions compare against these very bytes.
    const original = () => {
      const docs = store.docs(roomId).map((d) => {
        const byAuthor = new Map<string, number[]>();
        for (const u of store.envelopesOf(roomId, d).updates) byAuthor.set(u.author, [...(byAuthor.get(u.author) ?? []), u.clock]);
        return [d, [...byAuthor].map(([author, clocks]) => [author, clocks.sort((x, y) => x - y)]).sort(), store.snapshotKeys(roomId, d)];
      });
      return b64u(hashTagged("room-digest", utf8(canonicalJson({ docs, blobs: store.blobKeys(roomId) }))));
    };
    const held = () => [...((store as unknown as { docsByRoom: Map<string, Map<string, unknown>> }).docsByRoom.get(roomId)?.keys() ?? [])].sort();
    for (const step of steps) {
      store.digest(roomId);
      store.summaryOf(roomId, doc);
      store.docs(roomId);
      step();
      expect(store.digest(roomId)).toBe(fresh());
      expect(store.digest(roomId)).toBe(original());
      // The document list and the document's part of the room summary are kept only while they hold.
      expect(store.docs(roomId)).toEqual(held());
      expect(store.summaryOf(roomId, doc).part).toEqual({ vv: store.vv(roomId, doc), snaps: [...store.snapshotKeys(roomId, doc), ...store.droppedSnapshotKeys(roomId, doc)] });
    }
  });
});

describe("envelope store, attachment limits", () => {
  it("lets a room it only relays drop its oldest attachments past the limit, and refuses more past a member's", () => {
    const { ctx, writer } = setup();
    const [relayLimit, memberLimit] = [STORE_LIMITS.relayBlobBytes, STORE_LIMITS.memberBlobBytes];
    try {
      let clock = 1_000;
      const store = new EnvelopeStore();
      store.now = () => clock;
      const blobs = [1, 2, 3].map((i) => sealBlob(ctx(writer), utf8(`attachment ${i} `.repeat(40))));
      STORE_LIMITS.relayBlobBytes = blobs[0]!.ct.length * 2 + 10;
      store.isMember = () => false;
      for (const blob of blobs) {
        clock += 1_000;
        expect(store.add(blob)).toBe("added");
      }
      // The oldest went, remembered as gone (not taken in again); the newest two stay.
      const held = store.blobsOf(blobs[0]!.room).map((meta) => meta.id);
      expect(held.sort()).toEqual([blobs[1]!.id, blobs[2]!.id].sort());
      expect(store.gone(blobs[0]!.room).map(([key]) => key)).toEqual([`${writer.id}/${blobs[0]!.id}`]);
      expect(store.add(blobs[0]!)).toBe("duplicate");
      // A room it is in keeps what it has, and refuses more.
      const member = new EnvelopeStore();
      member.isMember = () => true;
      STORE_LIMITS.memberBlobBytes = blobs[0]!.ct.length + 10;
      expect(member.add(blobs[0]!)).toBe("added");
      expect(member.add(blobs[1]!)).toBe("quota");
      expect(member.blobsOf(blobs[0]!.room)).toHaveLength(1);
    } finally {
      STORE_LIMITS.relayBlobBytes = relayLimit;
      STORE_LIMITS.memberBlobBytes = memberLimit;
    }
  });
});
