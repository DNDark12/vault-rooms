import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import * as net from "node:net";
import * as tls from "node:tls";
import { b64u, concatBytes, fromUtf8, utf8 } from "./bytes.js";
import { WorkspaceChain } from "./chain.js";
import { newSigningKeyPair, sign } from "./crypto.js";
import { makeAnnouncement, readAnnouncement } from "./discovery.js";
import { INDEX_DOC, openEnvelope, sealUpdate } from "./envelope.js";
import { encodeFrame, FrameReader } from "./frames.js";
import { randomId } from "./ids.js";
import { formatInviteLink, newInvite, parseInviteLink } from "./invite.js";
import { MeshNode } from "./mesh.js";
import { joinWorkspace, parseAddress, PeerManager } from "./peers.js";
import { createRoom, founder, invite, step } from "./testkit.js";
import { createTlsIdentity, type TlsIdentity } from "./tlsIdentity.js";
import { dial, PeerServer, Wire, workspaceTag, type PeerLink, type TransportConfig } from "./transport.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function world() {
  const tlsA = await createTlsIdentity();
  const tlsC = await createTlsIdentity();
  const { chain, ws, admin: ana } = founder("Team", "Ana", tlsA.fingerprint);
  const { joiner: cy } = invite(chain, ana, { userName: "Cy", tls: tlsC.fingerprint });
  const { roomId, key } = createRoom(chain, ana, "Plans", { [cy.userId]: "write" });
  return { chain, ws, ana, cy, tlsA, tlsC, roomId, key };
}

/** A peer: node, server, manager, all on localhost. */
async function peer(chain: WorkspaceChain, device: { id: string; sign: ReturnType<typeof newSigningKeyPair> }, tlsId: TlsIdentity, staticPeers: Array<{ host: string; port: number }> = []) {
  const node = new MeshNode(WorkspaceChain.load(chain.all()), device.id);
  const config: TransportConfig = { workspaceId: chain.workspaceId, deviceId: device.id, deviceKey: device.sign, tls: tlsId, membership: () => node.effective() };
  const manager = new PeerManager(node, config, () => staticPeers);
  const server = new PeerServer(config, (link) => manager.accept(link));
  const port = await server.listen(0, "127.0.0.1");
  manager.ownAddresses = () => [`127.0.0.1:${port}`];
  cleanups.push(() => server.close(), () => manager.stop());
  return { node, config, manager, server, port };
}

describe("frames", () => {
  it("keeps time by a monotonic clock: the computer's time put back stops neither pings nor the silence check", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date", "performance"] });
    try {
      const written: unknown[] = [];
      class QuietSocket extends EventEmitter { writableLength = 0; write(frame: Buffer) { written.push(frame); return true; } destroy() {} }
      const wire = new Wire(new QuietSocket() as unknown as tls.TLSSocket);
      const reasons: string[] = [];
      wire.onClose((reason) => reasons.push(reason));
      wire.promote();
      // The clock ran an hour fast and is put right.
      vi.setSystemTime(Date.now() - 3_600_000);
      vi.advanceTimersByTime(20_000);
      expect(written).toHaveLength(1);
      vi.advanceTimersByTime(30_000);
      expect(reasons).toEqual(["timeout"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for socket drain after write(false), and releases the wait on close", async () => {
    class SlowSocket extends EventEmitter { writableLength = 0; write() { return false; } destroy() {} }
    const socket = new SlowSocket();
    const wire = new Wire(socket as unknown as tls.TLSSocket);
    wire.write({ t: "test" });
    let ready = false;
    const waiting = wire.drained().then(() => { ready = true; });
    await Promise.resolve();
    expect(ready).toBe(false);
    socket.emit("drain");
    await waiting;
    expect(ready).toBe(true);
    wire.write({ t: "test" });
    const closing = wire.drained();
    wire.close("cancelled");
    await closing;
  });

  it("gives a member it doesn't know yet the longer wait to be let in once, however often it shows the record", () => {
    class Socket extends EventEmitter { writableLength = 0; write() { return true; } destroy() {} }
    const wire = new Wire(new Socket() as unknown as tls.TLSSocket);
    let widened = 0;
    const link = wire.link(randomId("d"), "in", true, undefined, undefined, () => widened++);
    for (let i = 0; i < 3; i++) link.channel.widen!();
    expect(widened).toBe(1);
  });

  it("connects two manually configured peers at one IP on different ports without discovery", async () => {
    const w = await world();
    const tlsB = await createTlsIdentity();
    const { joiner: ben } = invite(w.chain, w.ana, { userName: "Ben", tls: tlsB.fingerprint });
    const b = await peer(w.chain, ben, tlsB);
    const c = await peer(w.chain, w.cy, w.tlsC);
    const addresses = [{ host: "127.0.0.1", port: b.port }];
    const a = await peer(w.chain, w.ana, w.tlsA, addresses);
    for (const p of [a, b, c]) p.manager.ownAddresses = () => [];
    a.manager.start();
    await until(() => a.manager.connected().includes(ben.id));
    addresses.push({ host: "127.0.0.1", port: c.port });
    await until(() => a.manager.connected().includes(w.cy.id));
    expect(a.manager.connected().sort()).toEqual([ben.id, w.cy.id].sort());
  }, 15_000);

  it("doesn't dial again a computer it lists by address while connected to it, whichever side dialled", async () => {
    const w = await world();
    const toCy: Array<{ host: string; port: number }> = [];
    const a = await peer(w.chain, w.ana, w.tlsA, toCy);
    const c = await peer(w.chain, w.cy, w.tlsC, [{ host: "127.0.0.1", port: a.port }]);
    toCy.push({ host: "127.0.0.1", port: c.port });
    for (const p of [a, c]) p.manager.ownAddresses = () => [];
    let accepted = 0;
    const accept = c.manager.accept.bind(c.manager);
    c.manager.accept = (link) => {
      accepted++;
      accept(link);
    };
    // Cy's computer dials first; then Ana's, which lists Cy's address too, ticks a few times.
    c.manager.start();
    await until(() => a.manager.connected().includes(w.cy.id) && c.manager.connected().includes(w.ana.id));
    a.manager.start();
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    expect(accepted).toBeLessThanOrEqual(1);
    expect(a.manager.connected()).toEqual([w.cy.id]);
    expect(c.manager.connected()).toEqual([w.ana.id]);
  }, 20_000);

  it("reassemble messages split anywhere and refuse oversized ones", () => {
    const bytes = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: "two" })]);
    const reader = new FrameReader();
    const out: unknown[] = [];
    for (let i = 0; i < bytes.length; i += 3) out.push(...reader.push(bytes.subarray(i, i + 3)));
    expect(out).toEqual([{ a: 1 }, { b: "two" }]);
    const small = new FrameReader(10);
    expect(() => [...small.push(encodeFrame({ long: "x".repeat(50) }))]).toThrow(/frame_too_large/);
  });

  it("read a frame that trickles in a byte at a time, and refuse empty ones", () => {
    const bytes = encodeFrame({ text: "x".repeat(5000) });
    const reader = new FrameReader();
    const out: unknown[] = [];
    for (let i = 0; i < bytes.length; i++) out.push(...reader.push(bytes.subarray(i, i + 1)));
    expect(out).toEqual([{ text: "x".repeat(5000) }]);
    expect(() => [...new FrameReader().push(Buffer.from([0, 0, 0, 0]))]).toThrow(/bad_frame/);
  });
});

describe("TLS transport", () => {
  it("connects two members, pinned and mutually authenticated, and syncs over it", async () => {
    const w = await world();
    const a = await peer(w.chain, w.ana, w.tlsA);
    const c = await peer(w.chain, w.cy, w.tlsC, [{ host: "127.0.0.1", port: a.port }]);
    c.manager.start();
    await until(() => a.manager.connected().includes(w.cy.id) && c.manager.connected().includes(w.ana.id));
    a.node.publish(sealUpdate({ ws: w.ws, room: w.roomId, n: 1, key: w.key, author: w.ana.sign }, INDEX_DOC, 1, utf8("over TLS")));
    await until(() => c.node.store.envelopesOf(w.roomId, INDEX_DOC).updates.length === 1);
    expect(fromUtf8(openEnvelope(c.node.store.envelopesOf(w.roomId, INDEX_DOC).updates[0]!, w.key))).toBe("over TLS");
  });

  it("lets in a member that joined while this device was away, once its record shows it, and they sync", async () => {
    const w = await world();
    // Ana's device goes away; meanwhile Ben joins (through someone else). Ana's device comes back with the old record.
    const a = await peer(w.chain, w.ana, w.tlsA);
    a.node.publish(sealUpdate({ ws: w.ws, room: w.roomId, n: 1, key: w.key, author: w.ana.sign }, INDEX_DOC, 1, utf8("from Ana, while away")));
    const tlsB = await createTlsIdentity();
    const { joiner: ben } = invite(w.chain, w.ana, { userName: "Ben", tls: tlsB.fingerprint, rooms: { [w.roomId]: "write" } });
    // And a lot more happens meanwhile: what Ana's device lacks is far more than a frame before membership may hold.
    for (let i = 0; i < 60; i++) createRoom(w.chain, w.ana, `Room ${i}`);
    expect(a.node.effective().devices[ben.id]).toBeUndefined();
    const b = await peer(w.chain, ben, tlsB, [{ host: "127.0.0.1", port: a.port }]);
    b.manager.start();
    await until(() => a.node.connectedDevices().includes(ben.id) && b.node.connectedDevices().includes(w.ana.id));
    expect(a.node.effective().devices[ben.id]).toBeDefined();
    b.node.publish(sealUpdate({ ws: w.ws, room: w.roomId, n: 1, key: w.key, author: ben.sign }, INDEX_DOC, 1, utf8("from Ben")));
    // Each gets what the other wrote: Ben's device what Ana's wrote while away too.
    await until(() => a.node.store.envelopesOf(w.roomId, INDEX_DOC).updates.length === 2 && b.node.store.envelopesOf(w.roomId, INDEX_DOC).updates.length === 2);
  });

  it("turns away a computer that was revoked, at once, and never dials a port that can't be", async () => {
    const w = await world();
    const before = WorkspaceChain.load(w.chain.all());
    step(w.chain, w.ana, (state) => void (state.devices[w.cy.id]!.revoked = true));
    const a = await peer(w.chain, w.ana, w.tlsA);
    const reasons: string[] = [];
    const server = new PeerServer(a.config, () => reasons.push("accepted!"), (reason) => reasons.push(reason));
    const port = await server.listen(0, "127.0.0.1");
    cleanups.push(() => server.close());
    // Cy's computer doesn't know it was revoked yet.
    const cy: TransportConfig = { workspaceId: w.ws, deviceId: w.cy.id, deviceKey: w.cy.sign, tls: w.tlsC, membership: () => before.state };
    await expect(dial(cy, "127.0.0.1", port, { device: w.ana.id, fingerprint: w.tlsA.fingerprint })).rejects.toThrow();
    await until(() => reasons.length > 0);
    expect(reasons).toEqual(["revoked"]);
    await expect(dial(a.config, "127.0.0.1", 99999)).rejects.toThrow("bad_port");
    // An address with such a port, told of a member, isn't taken.
    const other = await world();
    const o = await peer(other.chain, other.ana, other.tlsA);
    o.manager.heard([[other.cy.id, "127.0.0.1:99999"]]);
    expect(o.manager.addressBook().some(([device]) => device === other.cy.id)).toBe(false);
  });

  it("keeps the others connected when the device that brought them together goes away", async () => {
    const w = await world();
    const tlsB = await createTlsIdentity();
    const { joiner: ben } = invite(w.chain, w.ana, { userName: "Ben", tls: tlsB.fingerprint, rooms: { [w.roomId]: "write" } });
    // No discovery: Cy's and Ben's devices know only the address of Ana's, which tells each where the other is.
    const a = await peer(w.chain, w.ana, w.tlsA);
    const c = await peer(w.chain, w.cy, w.tlsC, [{ host: "127.0.0.1", port: a.port }]);
    const b = await peer(w.chain, ben, tlsB, [{ host: "127.0.0.1", port: a.port }]);
    for (const p of [a, c, b]) p.manager.start();
    await until(() => b.node.connectedDevices().includes(w.cy.id) && c.node.connectedDevices().includes(ben.id), 20_000);
    expect(b.manager.addressBook()).toContainEqual([w.cy.id, `127.0.0.1:${c.port}`]);
    // Ana's device goes away: the others go on syncing with each other.
    a.manager.stop();
    await a.server.close();
    b.node.publish(sealUpdate({ ws: w.ws, room: w.roomId, n: 1, key: w.key, author: ben.sign }, INDEX_DOC, 1, utf8("without Ana")));
    await until(() => c.node.store.envelopesOf(w.roomId, INDEX_DOC).updates.length === 1);
  }, 30_000);

  it("dials a computer that ends each session as soon as it is made again after a while, not at every tick", async () => {
    const w = await world();
    const anaNode = new MeshNode(WorkspaceChain.load(w.chain.all()), w.ana.id);
    let accepted = 0;
    // As a computer whose record is far behind ends the session of a member it doesn't know yet.
    const server = new PeerServer({ workspaceId: w.ws, deviceId: w.ana.id, deviceKey: w.ana.sign, tls: w.tlsA, membership: () => anaNode.effective() }, (link) => {
      accepted++;
      link.channel.close("not_a_member");
    });
    const port = await server.listen(0, "127.0.0.1");
    let clock = 0;
    const node = new MeshNode(WorkspaceChain.load(w.chain.all()), w.cy.id);
    const manager = new PeerManager(node, { workspaceId: w.ws, deviceId: w.cy.id, deviceKey: w.cy.sign, tls: w.tlsC, membership: () => node.effective() }, () => [{ host: "127.0.0.1", port }], {}, () => clock);
    cleanups.push(() => server.close(), () => manager.stop());
    const tick = async (ms: number) => {
      clock += ms;
      (manager as unknown as { tick(): void }).tick();
      await new Promise((resolve) => setTimeout(resolve, 150));
    };
    await tick(0);
    await until(() => accepted === 1 && manager.connected().length === 0);
    for (let i = 0; i < 3; i++) await tick(500);
    expect(accepted).toBe(1);
    await tick(2_000);
    await until(() => accepted === 2);
  });

  it("waits before dialling an address whose connection ended at once, not after one that lasted nor one that gave way to another", async () => {
    const w = await world();
    let clock = 0;
    const managerFor = (events = {}) => {
      const node = new MeshNode(WorkspaceChain.load(w.chain.all()), w.cy.id);
      const manager = new PeerManager(node, { workspaceId: w.ws, deviceId: w.cy.id, deviceKey: w.cy.sign, tls: w.tlsC, membership: () => node.effective() }, () => [], events, () => clock);
      cleanups.push(() => manager.stop());
      const attach = (dialled: string) => {
        let closed: (reason: string) => void = () => {};
        const link = { remoteDevice: w.ana.id, remoteAddress: "127.0.0.1", direction: "out", joining: false, channel: { send() {}, close: (reason: string) => closed(reason) }, onMessage() {}, onClose(handler: (reason: string) => void) { closed = handler; } };
        (manager as unknown as { attach(link: unknown, dialled: string): void }).attach(link, dialled);
        return (reason: string) => closed(reason);
      };
      return { node, manager, attach, waits: () => [...(manager as unknown as { backoff: Map<string, unknown> }).backoff.keys()] };
    };
    const m = managerFor();
    m.attach("a@1")("not_a_member");
    expect(m.waits()).toEqual(["a@1"]);
    clock += 60_000;
    const lasting = m.attach("a@1");
    clock += 31_000;
    lasting("timeout");
    expect(m.waits()).toEqual([]);
    m.attach("a@2")("duplicate");
    expect(m.waits()).toEqual([]);
    // What the owner is told throws: the connection is gone all the same, its session closed.
    const t = managerFor({ dialFailed: () => { throw new Error("listener"); } });
    expect(() => t.attach("a@3")("not_a_member")).toThrow("listener");
    expect(t.manager.connected()).toEqual([]);
    expect(t.node.connectedDevices()).toEqual([]);
  });

  it("refuses a server whose certificate isn't the pinned one", async () => {
    const w = await world();
    const a = await peer(w.chain, w.ana, w.tlsA);
    const config: TransportConfig = { workspaceId: w.ws, deviceId: w.cy.id, deviceKey: w.cy.sign, tls: w.tlsC, membership: () => w.chain.state };
    await expect(dial(config, "127.0.0.1", a.port, { device: w.ana.id, fingerprint: w.tlsC.fingerprint })).rejects.toThrow("certificate_mismatch");
  });

  it.each([false, true])("hands on a coalesced post-auth frame, including above the auth size limit (%s)", async (large) => {
    const w = await world();
    const message = large ? { t: "digests", rooms: Object.fromEntries(Array.from({ length: 1000 }, () => [randomId("r"), "A".repeat(43)])) } : { t: "hello", ws: w.ws };
    if (large) expect(encodeFrame(message).length).toBeGreaterThan(64 * 1024);
    // Ana's side answers and says hello in one write, as a busy computer may.
    const sockets: tls.TLSSocket[] = [];
    const server = tls.createServer({ key: w.tlsA.keyPem, cert: w.tlsA.certPem, minVersion: "TLSv1.3" }, (socket) => {
      sockets.push(socket);
      socket.once("data", () => {
        const ekm = new Uint8Array(socket.exportKeyingMaterial(32, "EXPORTER-vault-rooms-peer-auth", Buffer.alloc(0)));
        const sig = sign(w.ana.sign.secretKey, "peer-auth-ok", concatBytes(ekm, utf8(`ok|${w.cy.id}|${w.ana.id}|${workspaceTag(w.ws)}`)));
        socket.write(Buffer.concat([encodeFrame({ t: "auth_ok", device: w.ana.id, sig }), encodeFrame(message)]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    });
    const config: TransportConfig = { workspaceId: w.ws, deviceId: w.cy.id, deviceKey: w.cy.sign, tls: w.tlsC, membership: () => w.chain.state };
    const link = await dial(config, "127.0.0.1", (server.address() as { port: number }).port, { device: w.ana.id, fingerprint: w.tlsA.fingerprint });
    const heard: unknown[] = [];
    link.onMessage((message) => heard.push(message));
    await until(() => heard.length > 0, 2000);
    expect(heard).toEqual([message]);
    link.channel.close("done");
  });

  it("refuses a caller that claims a member's id without its key", async () => {
    const w = await world();
    const rejected: string[] = [];
    const node = new MeshNode(WorkspaceChain.load(w.chain.all()), w.ana.id);
    const config: TransportConfig = { workspaceId: w.ws, deviceId: w.ana.id, deviceKey: w.ana.sign, tls: w.tlsA, membership: () => node.effective() };
    const server = new PeerServer(config, () => rejected.push("accepted!"), (reason) => rejected.push(reason));
    const port = await server.listen(0, "127.0.0.1");
    cleanups.push(() => server.close());
    const impostor: TransportConfig = { workspaceId: w.ws, deviceId: w.cy.id, deviceKey: newSigningKeyPair(), tls: await createTlsIdentity(), membership: () => w.chain.state };
    await expect(dial(impostor, "127.0.0.1", port, { device: w.ana.id, fingerprint: w.tlsA.fingerprint })).rejects.toThrow();
    await until(() => rejected.length > 0);
    expect(rejected).toEqual(["auth_signature"]);
  });

  it("refuses anything but a well-formed auth frame, and drops oversized frames before auth", async () => {
    const w = await world();
    const reasons: string[] = [];
    const config: TransportConfig = { workspaceId: w.ws, deviceId: w.ana.id, deviceKey: w.ana.sign, tls: w.tlsA, membership: () => w.chain.state };
    const server = new PeerServer(config, () => reasons.push("accepted!"), (reason) => reasons.push(reason));
    const port = await server.listen(0, "127.0.0.1");
    cleanups.push(() => server.close());
    const raw = (payload: Buffer) =>
      new Promise<void>((resolve) => {
        const socket = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false, minVersion: "TLSv1.3" }, () => socket.write(payload));
        socket.on("close", () => resolve());
        socket.on("error", () => resolve());
      });
    await raw(encodeFrame({ t: "hello", ws: w.ws }));
    await raw(Buffer.concat([Buffer.from([0, 2, 0, 0]), Buffer.alloc(16)]));
    await until(() => reasons.length >= 2);
    expect(reasons).toEqual(expect.arrayContaining(["auth_malformed", "bad_frame"]));
    expect(reasons).not.toContain("accepted!");
  });

  it("closes a connection that never finishes its handshake, so the server can stop", async () => {
    const w = await world();
    const config: TransportConfig = { workspaceId: w.ws, deviceId: w.ana.id, deviceKey: w.ana.sign, tls: w.tlsA, membership: () => w.chain.state };
    const server = new PeerServer(config, () => {});
    const port = await server.listen(0, "127.0.0.1");
    // Something on the network opens the port and says nothing (a port scan, a computer gone to sleep mid-handshake).
    const silent = net.connect({ host: "127.0.0.1", port });
    let closed = false;
    silent.on("close", () => (closed = true));
    silent.on("error", () => {});
    await until(() => closed, 15_000);
    let stopped = false;
    void server.close().then(() => (stopped = true));
    await until(() => stopped, 3_000);
  }, 25_000);

  it("lets a new device join over TLS with an invite link, then sync", async () => {
    const w = await world();
    const tlsD = await createTlsIdentity();
    const fresh = newInvite({ user: w.ana.userId, device: w.ana.id }, { [w.roomId]: "read" }, Date.now() + 3_600_000);
    step(w.chain, w.ana, (state) => (state.invites[fresh.inviteId] = fresh.record));
    const a = await peer(w.chain, w.ana, w.tlsA);
    a.node.publish(sealUpdate({ ws: w.ws, room: w.roomId, n: 1, key: w.key, author: w.ana.sign }, INDEX_DOC, 1, utf8("for Dee")));
    const link = parseInviteLink(formatInviteLink({ workspaceId: w.ws, inviteId: fresh.inviteId, secret: fresh.secret, peers: [`127.0.0.1:${a.port}`] }));
    const deeKey = newSigningKeyPair();
    const { chain, join, link: firstLink } = await joinWorkspace({ invite: link, userName: "Dee", deviceName: "Dee PC", deviceKey: deeKey, agreementKey: { publicKey: w.cy.agree.publicKey, secretKey: w.cy.agree.secretKey }, tls: tlsD, newUserId: randomId("u") });
    expect(chain.workspaceId).toBe(w.ws);
    const d = new MeshNode(chain, join.body.device.id);
    d.addJoin(join);
    const config: TransportConfig = { workspaceId: w.ws, deviceId: join.body.device.id, deviceKey: deeKey, tls: tlsD, membership: () => d.effective() };
    const manager = new PeerManager(d, config);
    cleanups.push(() => manager.stop());
    manager.accept(firstLink as PeerLink);
    await until(() => d.store.envelopesOf(w.roomId, INDEX_DOC).updates.length === 1);
    expect(a.node.effective().devices[join.body.device.id]).toBeDefined();
  });

  it("closes the connection of a join attempt that fails, and joins through the next peer", async () => {
    const w = await world();
    const fresh = newInvite({ user: w.ana.userId, device: w.ana.id }, {}, Date.now() + 3_600_000);
    step(w.chain, w.ana, (state) => (state.invites[fresh.inviteId] = fresh.record));
    const a = await peer(w.chain, w.ana, w.tlsA);
    // A peer that authenticates, then answers the join for another workspace.
    let closed = false;
    const sockets: tls.TLSSocket[] = [];
    const wrong = tls.createServer({ key: w.tlsC.keyPem, cert: w.tlsC.certPem, minVersion: "TLSv1.3" }, (socket) => {
      sockets.push(socket);
      let seen = 0;
      socket.on("data", () => {
        if (++seen === 1) socket.write(encodeFrame({ t: "auth_ok", device: w.cy.id, sig: b64u(new Uint8Array(64)) }));
        else socket.write(encodeFrame({ t: "hello", ws: `w${"x".repeat(43)}`, head: 0 }));
      });
      socket.on("close", () => (closed = true));
    });
    await new Promise<void>((resolve) => wrong.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => wrong.close(resolve));
    });
    const peers = [`127.0.0.1:${(wrong.address() as { port: number }).port}`, `127.0.0.1:${a.port}`];
    const link = parseInviteLink(formatInviteLink({ workspaceId: w.ws, inviteId: fresh.inviteId, secret: fresh.secret, peers }));
    const joined = await joinWorkspace({ invite: link, userName: "Dee", deviceName: "Dee PC", deviceKey: newSigningKeyPair(), agreementKey: w.cy.agree, tls: await createTlsIdentity(), newUserId: randomId("u") });
    cleanups.push(() => joined.link.channel.close("done"));
    expect(joined.chain.workspaceId).toBe(w.ws);
    await until(() => closed, 2000);
  });

  it("tries every address of the link at once, so one that never answers doesn't hold the join up", async () => {
    const w = await world();
    const fresh = newInvite({ user: w.ana.userId, device: w.ana.id }, {}, Date.now() + 3_600_000);
    step(w.chain, w.ana, (state) => (state.invites[fresh.inviteId] = fresh.record));
    const a = await peer(w.chain, w.ana, w.tlsA);
    // An address that takes connections and never answers (a virtual network's, say), and one nobody listens on.
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => silent.close(resolve));
    });
    const peers = ["127.0.0.1:1", `127.0.0.1:${(silent.address() as { port: number }).port}`, `127.0.0.1:${a.port}`];
    const link = parseInviteLink(formatInviteLink({ workspaceId: w.ws, inviteId: fresh.inviteId, secret: fresh.secret, peers }));
    const started = Date.now();
    const joined = await joinWorkspace({ invite: link, userName: "Dee", deviceName: "Dee PC", deviceKey: newSigningKeyPair(), agreementKey: w.cy.agree, tls: await createTlsIdentity(), newUserId: randomId("u") });
    cleanups.push(() => joined.link.channel.close("done"));
    expect(joined.chain.workspaceId).toBe(w.ws);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("won't join through a peer that isn't part of the workspace the link names", async () => {
    const w = await world();
    const other = await world();
    const b = await peer(other.chain, other.ana, other.tlsA);
    const fresh = newInvite({ user: w.ana.userId, device: w.ana.id }, {}, Date.now() + 3_600_000);
    const link = { workspaceId: w.ws, inviteId: fresh.inviteId, secret: fresh.secret, peers: [`127.0.0.1:${b.port}`] };
    await expect(joinWorkspace({ invite: link, userName: "Eve", deviceName: "Eve", deviceKey: newSigningKeyPair(), agreementKey: w.cy.agree, tls: await createTlsIdentity(), newUserId: randomId("u") })).rejects.toMatchObject({ code: "join_unreachable", message: expect.stringMatching(/could not join/) });
  });

  it("doesn't take one computer closing a second connection to it for a refusal", async () => {
    const w = await world();
    const fresh = newInvite({ user: w.ana.userId, device: w.ana.id }, {}, Date.now() + 3_600_000);
    // Two addresses of one computer (a network's and a VPN's, say): it closes the second connection, and the one it
    // kept turns out not to be of this workspace. Nothing refused the invite.
    const sockets: tls.TLSSocket[] = [];
    const servers = [300, 600].map((ms) =>
      tls.createServer({ key: w.tlsC.keyPem, cert: w.tlsC.certPem, minVersion: "TLSv1.3" }, (socket) => {
        sockets.push(socket);
        socket.once("data", () => {
          socket.write(encodeFrame({ t: "auth_ok", device: w.cy.id, sig: b64u(new Uint8Array(64)) }));
          setTimeout(() => (ms === 300 ? socket.end() : socket.write(encodeFrame({ t: "hello", ws: `w${"x".repeat(43)}`, head: 0 }))), ms);
        });
      })
    );
    for (const server of servers) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy();
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
    });
    const peers = servers.map((server) => `127.0.0.1:${(server.address() as { port: number }).port}`);
    const link = { workspaceId: w.ws, inviteId: fresh.inviteId, secret: fresh.secret, peers };
    await expect(joinWorkspace({ invite: link, userName: "Eve", deviceName: "Eve", deviceKey: newSigningKeyPair(), agreementKey: w.cy.agree, tls: await createTlsIdentity(), newUserId: randomId("u") })).rejects.toMatchObject({ code: "join_unreachable" });
    // A computer of the workspace that turns the link away on both connections refuses it all the same.
    const a = await peer(w.chain, w.ana, w.tlsA);
    const twice = { ...link, peers: [`127.0.0.1:${a.port}`, `127.0.0.1:${a.port}`] };
    await expect(joinWorkspace({ invite: twice, userName: "Eve", deviceName: "Eve", deviceKey: newSigningKeyPair(), agreementKey: w.cy.agree, tls: await createTlsIdentity(), newUserId: randomId("u") })).rejects.toMatchObject({ code: "join_refused" });
  });

  it("tells a link no computer answered for from one that was refused", async () => {
    const w = await world();
    const fresh = newInvite({ user: w.ana.userId, device: w.ana.id }, {}, Date.now() + 3_600_000);
    const link = { workspaceId: w.ws, inviteId: fresh.inviteId, secret: fresh.secret, peers: ["127.0.0.1:1", "not an address", "127.0.0.1:99999"] };
    await expect(joinWorkspace({ invite: link, userName: "Eve", deviceName: "Eve", deviceKey: newSigningKeyPair(), agreementKey: w.cy.agree, tls: await createTlsIdentity(), newUserId: randomId("u") })).rejects.toMatchObject({ code: "join_unreachable" });
    // A computer of the workspace answers, and turns away a link it doesn't know (expired, used, withdrawn).
    const a = await peer(w.chain, w.ana, w.tlsA);
    await expect(joinWorkspace({ invite: { ...link, peers: [`127.0.0.1:${a.port}`] }, userName: "Eve", deviceName: "Eve", deviceKey: newSigningKeyPair(), agreementKey: w.cy.agree, tls: await createTlsIdentity(), newUserId: randomId("u") })).rejects.toMatchObject({ code: "join_refused" });
    expect(parseAddress("[fe80::1]:47880")).toEqual({ host: "fe80::1", port: 47880 });
    expect(parseAddress(" 192.168.1.20:47880 ")).toEqual({ host: "192.168.1.20", port: 47880 });
    for (const wrong of ["192.168.1.20", ":47880", "pc:0", "pc:65536", "pc:4.5", "fe80::1", "::1"]) expect(parseAddress(wrong)).toBeNull();
  });
});

describe("discovery announcements", () => {
  it("accept fresh announcements signed by members, nothing else", async () => {
    const w = await world();
    const now = Date.now();
    const good = Buffer.from(JSON.stringify(makeAnnouncement(w.ws, w.cy.id, w.cy.sign, 4567, now)));
    expect(readAnnouncement(good, w.ws, w.chain.state, now)).toEqual({ device: w.cy.id, port: 4567 });
    // Clocks may differ as much as the record allows (no NTP offline), not more.
    expect(readAnnouncement(good, w.ws, w.chain.state, now + 5 * 60_000)).toEqual({ device: w.cy.id, port: 4567 });
    expect(readAnnouncement(good, w.ws, w.chain.state, now + 11 * 60_000)).toBeNull();
    expect(readAnnouncement(good, founder().ws, w.chain.state, now)).toBeNull();
    const forged = Buffer.from(JSON.stringify(makeAnnouncement(w.ws, w.cy.id, newSigningKeyPair(), 4567, now)));
    expect(readAnnouncement(forged, w.ws, w.chain.state, now)).toBeNull();
    const tampered = JSON.parse(good.toString());
    tampered.p = 9999;
    expect(readAnnouncement(Buffer.from(JSON.stringify(tampered)), w.ws, w.chain.state, now)).toBeNull();
    expect(readAnnouncement(Buffer.from("not json"), w.ws, w.chain.state, now)).toBeNull();
    expect(workspaceTag(w.ws)).not.toContain(w.ws.slice(0, 10));
  });
});
