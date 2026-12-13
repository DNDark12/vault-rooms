import { once } from "node:events";
import { connect, createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as secure from "@vault-rooms/secure";
import { createJoinRecord, keyCommitment, newRoomKey, nextVersion, parseInviteLink, type WorkspaceState } from "@vault-rooms/secure";
import { newDevice } from "@vault-rooms/secure/testkit";
import { MeshService, type MeshDeps, type MeshSettings } from "../../src/mesh/meshService.js";
import { createDeviceSecrets, loadJoinAttempt, type SecretStore } from "../../src/mesh/secrets.js";
import { MemoryFiles } from "./memoryFiles.js";

const services: MeshService[] = [];
afterEach(async () => {
  while (services.length > 0) await services.pop()!.stop();
});

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function deps(name: string): MeshDeps & { notices: string[]; secretValues: Map<string, string> } {
  const secretValues = new Map<string, string>();
  const secrets: SecretStore = { get: (id) => secretValues.get(id) ?? null, set: (id, value) => void secretValues.set(id, value), remove: (id) => void secretValues.delete(id) };
  const settings: MeshSettings = { scope: `test${name.toLowerCase()}scope`, workspace: null };
  const notices: string[] = [];
  return { files: new MemoryFiles(), dataRoot: ".obsidian/plugins/vault-rooms/mesh", secrets, settings, save: async () => {}, notify: (m) => notices.push(m), log: () => {}, notices, secretValues };
}

/** Start a service on localhost with no discovery reach: peers are given by address. */
async function started(service: MeshService): Promise<MeshService> {
  service.settings.port = 0;
  await service.start();
  services.push(service);
  return service;
}

describe("mesh service, clean-up", () => {
  it("drops an attachment version no file uses after a week only, never one in use, and fetches one needed again", async () => {
    const svc = await MeshService.create(deps("Blobs"), { workspaceName: "Team", userName: "Ana", deviceName: "PC" });
    services.push(svc);
    const roomId = await svc.createRoom("Files");
    const replica = svc.replica(roomId)!;
    const used = replica.putBlob(new TextEncoder().encode("in use"));
    const old = replica.putBlob(new TextEncoder().encode("an older version"));
    replica.editIndex((files) => files.set(secure.randomId("f"), { path: "a.png", kind: "bin", blob: used }));
    const store = svc.node.store;
    const collect = () => (svc as unknown as { collectBlobs(): void }).collectBlobs();
    collect();
    expect(store.blobKeys(roomId)).toHaveLength(2);
    const real = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(real + 8 * 86_400_000);
    try {
      collect();
      expect(store.blobKeys(roomId)).toEqual([`${used.by}/${used.id}`]);
      // A file names the dropped version again: it is asked for again.
      const resync = vi.spyOn(svc.node, "resync");
      replica.editIndex((files) => files.set(secure.randomId("f"), { path: "b.png", kind: "bin", blob: old }));
      collect();
      expect(store.gone(roomId).map(([key]) => key)).not.toContain(`${old.by}/${old.id}`);
      expect(resync).toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("withdraws an invite expired by the record's clock, and no other", async () => {
    const svc = await MeshService.create(deps("Expiry"), { workspaceName: "Team", userName: "Ana", deviceName: "PC" });
    services.push(svc);
    await svc.createInvite({}, 1);
    const expired = secure.newInvite({ user: svc.me.userId, device: svc.me.deviceId }, {}, Date.now() - secure.JOIN_EXPIRY_SLACK_MS - 60_000);
    await (svc as unknown as { commit(change: (state: WorkspaceState) => void): Promise<unknown> }).commit((state) => void (state.invites[expired.inviteId] = expired.record));
    expect(Object.keys(svc.node.chain.state.invites)).toHaveLength(2);
    await (svc as unknown as { withdrawExpiredInvites(): Promise<void> }).withdrawExpiredInvites();
    const left = Object.keys(svc.node.chain.state.invites);
    expect(left).toHaveLength(1);
    expect(left).not.toContain(expired.inviteId);
  });
});

describe("mesh service", () => {
  it.each(["userName", "deviceName"] as const)("does not persist an invalid %s, and accepts the corrected join", async (field) => {
    const host = await started(await MeshService.create(deps("NameHost"), { workspaceName: "Team", userName: "Host", deviceName: "PC" }));
    const link = (await host.createInvite({})).replace(/p=[^&]*/, `p=127.0.0.1%3A${host.listeningPort}`);
    const d = deps("NameJoin");
    await expect(MeshService.join(d, { link, userName: "Guest", deviceName: "PC", [field]: "X".repeat(81) })).rejects.toThrow();
    expect(d.secretValues.size).toBe(0);
    const joined = await MeshService.join(d, { link, userName: "Guest", deviceName: "PC" });
    services.push(joined);
    expect(joined.state.users[joined.me.userId]!.name).toBe("Guest");
  });

  it("recovers an invalid-name attempt saved by an older build", async () => {
    const host = await started(await MeshService.create(deps("LegacyHost"), { workspaceName: "Team", userName: "Host", deviceName: "PC" }));
    const link = (await host.createInvite({})).replace(/p=[^&]*/, `p=127.0.0.1%3A${host.listeningPort}`);
    const invite = parseInviteLink(link);
    const d = deps("LegacyJoin");
    const { secrets } = await createDeviceSecrets();
    const join = createJoinRecord({ workspaceId: invite.workspaceId, inviteId: invite.inviteId, secret: invite.secret, user: { id: secure.randomId("u"), name: "X".repeat(81) }, deviceName: "PC", deviceKey: secrets.sign, agreementPublicKey: secrets.agree.publicKey, tlsFingerprint: secrets.tls.fingerprint });
    d.secretValues.set(`vault-rooms-${d.settings.scope}-join`, JSON.stringify({ signSeed: secrets.sign.secretKey, agreeSecret: secrets.agree.secretKey, keyPem: secrets.tls.keyPem, certPem: secrets.tls.certPem, join }));
    const joined = await MeshService.join(d, { link, userName: "Corrected", deviceName: "PC" });
    services.push(joined);
    expect(joined.state.users[joined.me.userId]!.name).toBe("Corrected");
    expect(d.secretValues.size).toBe(3);
  });

  it("allows workspace creation again after saving its configuration failed", async () => {
    const d = deps("CreateRetry");
    d.save = async () => { throw new Error("disk full"); };
    await expect(MeshService.create(d, { workspaceName: "Team", userName: "Host", deviceName: "PC" })).rejects.toThrow("disk full");
    expect(d.settings.workspace).toBeNull();
    d.save = async () => {};
    const service = await MeshService.create(d, { workspaceName: "Team", userName: "Host", deviceName: "PC" });
    services.push(service);
    const again = (await MeshService.open(d))!;
    services.push(again);
    expect(again.me.deviceId).toBe(service.me.deviceId);
  });

  it("keeps a failed join attempt apart from the active credentials, and resumes it", async () => {
    const ana = await started(await MeshService.create(deps("LifecycleHost"), { workspaceName: "Team", userName: "Ana", deviceName: "PC" }));
    const link = (await ana.createInvite({})).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const d = deps("LifecycleJoin");
    const join = vi.spyOn(secure, "joinWorkspace").mockRejectedValueOnce(new Error("unreachable"));
    try {
      await expect(MeshService.join(d, { link, userName: "Old", deviceName: "PC" })).rejects.toThrow("No computer of the workspace answered");
      // A link cut short is said to be one, whatever part of it is missing.
      await expect(MeshService.join(d, { link: link.slice(0, -5), userName: "Old", deviceName: "PC" })).rejects.toThrow("whole invite link");
      // Only the attempt is saved: no active keys until the record is stored.
      expect([...d.secretValues.keys()]).toEqual([`vault-rooms-${d.settings.scope}-join`]);
      expect(d.settings.workspace).toBeNull();
      const device = loadJoinAttempt(d.secrets, d.settings.scope)!.join.body.device.id;
      const service = await MeshService.join(d, { link, userName: "Old", deviceName: "PC" });
      services.push(service);
      expect(service.me.deviceId).toBe(device);
      expect(d.secretValues.size).toBe(3);
    } finally { join.mockRestore(); }
  });

  it("saves the workspace as cleared when a join fails after its settings were saved", async () => {
    const host = await started(await MeshService.create(deps("LateHost"), { workspaceName: "Team", userName: "Host", deviceName: "PC" }));
    const link = (await host.createInvite({})).replace(/p=[^&]*/, `p=127.0.0.1%3A${host.listeningPort}`);
    const d = deps("LateJoin");
    const saved: unknown[] = [];
    d.save = async () => { saved.push(structuredClone(d.settings.workspace)); };
    const open = vi.spyOn(MeshService, "open").mockRejectedValueOnce(new Error("store unreadable"));
    try {
      await expect(MeshService.join(d, { link, userName: "Guest", deviceName: "PC" })).rejects.toThrow("store unreadable");
    } finally { open.mockRestore(); }
    expect(saved.at(-1)).toBeNull();
    expect(loadJoinAttempt(d.secrets, d.settings.scope)).not.toBeNull();
  });

  it.each(["record", "settings"])("resumes the exact accepted join after a local %s save failure and restart", async (failure) => {
    const host = await started(await MeshService.create(deps("ResumeHost"), { workspaceName: "Team", userName: "Host", deviceName: "PC" }));
    const link = (await host.createInvite({})).replace(/p=[^&]*/, `p=127.0.0.1%3A${host.listeningPort}`);
    const d = deps("ResumeJoin");
    if (failure === "record") (d.files as MemoryFiles).failNextWriteTo = "000000.jsonl.tmp";
    else d.save = async () => { throw new Error("disk full"); };
    await expect(MeshService.join(d, { link, userName: "Guest", deviceName: "PC" })).rejects.toThrow("disk full");
    expect(d.settings.workspace).toBeNull();
    const attempt = loadJoinAttempt(d.secrets, d.settings.scope)!;
    expect(attempt).not.toBeNull();
    const device = attempt.join.body.device.id;
    await until(() => host.node.chain.state.invites[parseInviteLink(link).inviteId]?.used === device);
    const restarted = { ...d, settings: structuredClone(d.settings), save: async () => {} };
    const guest = await MeshService.join(restarted, { link, userName: "Guest", deviceName: "PC" });
    services.push(guest);
    expect(guest.me.deviceId).toBe(device);
    expect(loadJoinAttempt(d.secrets, d.settings.scope)).toBeNull();
    expect(d.secretValues.size).toBe(3);
    const reopened = (await MeshService.open(restarted))!;
    services.push(reopened);
    expect(reopened.me.deviceId).toBe(device);
    expect(Object.keys(host.node.chain.state.devices)).toHaveLength(2);
  });

  it("creates a workspace, invites someone, and shares an encrypted room with them", async () => {
    const anaDeps = deps("Ana");
    const ana = await started(await MeshService.create(anaDeps, { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    // Nothing secret in the settings or in the stored files.
    const stored = [...(anaDeps.files as MemoryFiles).data.values()].join("\n") + JSON.stringify(anaDeps.settings);
    for (const secret of anaDeps.secretValues.values()) expect(stored.includes(secret)).toBe(false);

    const roomId = await ana.createRoom("Plans");
    const link = (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const benDeps = deps("Ben");
    const ben = await started(await MeshService.join(benDeps, { link, userName: "Ben", deviceName: "Ben PC" }));
    // Ana's device records the join, hands Ben the room key, and Ben's device can read the room.
    await until(() => ben.rooms().some((room) => room.id === roomId && room.name === "Plans" && room.role === "write"));
    await until(() => ana.node.chain.state.devices[ben.me.deviceId] !== undefined);

    const anaReplica = ana.replica(roomId)!;
    const fileId = "f" + "A".repeat(22);
    anaReplica.editIndex((files) => files.set(fileId, { path: "Plan.md", kind: "md" }));
    anaReplica.noteDoc(fileId).getText("content").insert(0, "Secret plan");
    await until(() => ben.replica(roomId)?.files().has(fileId) === true && ben.replica(roomId)!.noteText(fileId) === "Secret plan");
  });

  it("keeps the invitation's addresses, so a device that joined finds the others again after a restart", async () => {
    const ana = await started(await MeshService.create(deps("AnaR"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const address = `127.0.0.1:${ana.listeningPort}`;
    const link = (await ana.createInvite({})).replace(/p=[^&]*/, `p=${encodeURIComponent(address)}`);
    const benDeps = deps("BenR");
    const ben = await started(await MeshService.join(benDeps, { link, userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ana.node.chain.state.devices[ben.me.deviceId] !== undefined);
    expect(benDeps.settings.workspace!.peers).toEqual([address]);
    await ben.stop();
    services.splice(services.indexOf(ben), 1);
    const again = await started((await MeshService.open(benDeps))!);
    await until(() => again.node.connectedDevices().includes(ana.me.deviceId));
  });

  it("finds the others again after a restart, also while the device it joined through is away", async () => {
    const ana = await started(await MeshService.create(deps("AnaH"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const address = `127.0.0.1:${ana.listeningPort}`;
    const link = async () => (await ana.createInvite({})).replace(/p=[^&]*/, `p=${encodeURIComponent(address)}`);
    const benDeps = deps("BenH");
    const ben = await started(await MeshService.join(benDeps, { link: await link(), userName: "Ben", deviceName: "Ben PC" }));
    const cy = await started(await MeshService.join(deps("CyH"), { link: await link(), userName: "Cy", deviceName: "Cy PC" }));
    // No discovery (it may reach between services on one computer): only what they tell each other.
    const noDiscovery = (service: MeshService) => (service as unknown as { discovery?: { stop(): void } }).discovery?.stop();
    for (const service of [ana, ben, cy]) noDiscovery(service);
    for (const service of [ben, cy]) service.addresses = () => [`127.0.0.1:${service.listeningPort}`];
    // Ana's device tells each where the other is: they connect, and Ben's remembers where Cy's is.
    await until(() => ben.node.connectedDevices().includes(cy.me.deviceId), 20_000);
    await until(() => (benDeps.settings.workspace!.addresses ?? []).some(([device]) => device === cy.me.deviceId));
    // Ana's device goes away, and Ben's restarts on another port (nothing answers where Cy's knew Ana's and Ben's): it
    // finds Cy's on its own.
    const ports = [ana.listeningPort, ben.listeningPort];
    for (const service of [ana, ben]) {
      await service.stop();
      services.splice(services.indexOf(service), 1);
    }
    const taken = ports.map((port) => createServer().listen(port, "0.0.0.0"));
    await Promise.all(taken.map((server) => once(server, "listening")));
    try {
      const again = await started((await MeshService.open(benDeps))!);
      noDiscovery(again);
      expect(ports).not.toContain(again.listeningPort);
      await until(() => again.node.connectedDevices().includes(cy.me.deviceId), 20_000);
    } finally {
      for (const server of taken) server.close();
    }
  }, 60_000);

  it("keeps trying to store a change made here until it is stored", async () => {
    const ana = await MeshService.create(deps("AnaRetry"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" });
    const disk = (ana as unknown as { disk: { saveChain: (versions: unknown[]) => Promise<void> } }).disk;
    const save = disk.saveChain.bind(disk);
    let failures = 0;
    let saved = 0;
    disk.saveChain = async (versions) => {
      if (failures++ < 3) throw new Error("EBUSY: chain held by a backup tool");
      await save(versions);
      saved = versions.length;
    };
    // The change is made (and would be sent) though storing it fails three times.
    await ana.createRoom("Plans");
    await until(() => saved === ana.node.chain.all().length, 5_000);
    expect(failures).toBeGreaterThanOrEqual(4);
    await ana.stop();
  });

  it("finishes stopping when storing the record fails, and writes nothing later", async () => {
    const ana = await MeshService.create(deps("AnaStop"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" });
    const roomId = await ana.createRoom("Plans");
    const disk = (ana as unknown as { disk: { saveChain: () => Promise<void>; saveWraps: () => Promise<void>; discard: () => void } }).disk;
    disk.saveChain = async () => {
      throw new Error("EPERM: rename chain.json");
    };
    const wraps = vi.spyOn(disk, "saveWraps");
    const discard = vi.spyOn(disk, "discard");
    await expect(ana.stop()).rejects.toThrow("EPERM");
    expect(wraps).toHaveBeenCalled();
    expect(discard).toHaveBeenCalled();
    expect(ana.replica(roomId)).toBeNull();
  });

  it("rotates the room key when a member is removed, so new content is out of their reach", async () => {
    const ana = await started(await MeshService.create(deps("Ana2"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const link = (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("Ben2"), { link, userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ben.replica(roomId)?.keyFor(1) !== undefined);
    await ana.setMember(roomId, ben.me.userId, null);
    await until(() => ben.replica(roomId) === null);
    expect(ana.state.rooms[roomId]!.epochs).toHaveLength(2);
    expect(ana.replica(roomId)!.sealEpoch()!.n).toBe(2);
    // Ben's device never received a wrap of the new key.
    expect(ana.node.allWraps().some((w) => w.body.room === roomId && w.body.n === 2 && w.body.to === ben.me.deviceId)).toBe(false);    // Who ended it, from the record: Ana's computer. Then Ben, added again, leaves himself: his own.
    expect(ben.membershipEndedBy(roomId)).toBe(ana.me.deviceId);
    await ana.setMember(roomId, ben.me.userId, "write");
    await until(() => ben.replica(roomId) !== null && ben.replica(roomId)!.keyFor(2) !== undefined);
    expect(ben.membershipEndedBy(roomId)).toBeUndefined();
    await ben.leaveRoom(roomId);
    expect(ben.membershipEndedBy(roomId)).toBe(ben.me.deviceId);
    await ana.deleteRoom(roomId);
    await until(() => ben.state.rooms[roomId]?.deleted === true);
    expect(ana.membershipEndedBy(roomId)).toBeUndefined();
  });

  it("takes a computer that leaves out of the workspace once the others hold its latest work, which stays in the room", async () => {
    const ana = await started(await MeshService.create(deps("AnaOff"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const invite = async () => (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("BenOff"), { link: await invite(), userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ben.replica(roomId)?.keyFor(1) !== undefined && ana.node.chain.state.devices[ben.me.deviceId] !== undefined);
    // Ben's last change, made just before he leaves, is slow to be stored, so it can't go out yet.
    const persist = ben.node.persist!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    ben.node.persist = async (env) => {
      await held;
      return persist(env);
    };
    const fileId = "f" + "B".repeat(22);
    const replica = ben.replica(roomId)!;
    replica.editIndex((files) => files.set(fileId, { path: "Plan.md", kind: "md" }));
    replica.noteDoc(fileId).getText("content").insert(0, "Ben's plan");
    const leaving = ben.signOff();
    // Not out before Ana's computer has it: from then on, it would refuse it.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(ana.state.devices[ben.me.deviceId]!.revoked).toBeUndefined();
    release();
    await leaving;
    expect(ana.replica(roomId)!.noteText(fileId)).toBe("Ben's plan");
    await until(() => ana.state.devices[ben.me.deviceId]?.revoked === true);
    // That was Ben's only computer: Ana's, the admin's, takes him off the list.
    await until(() => ana.state.users[ben.me.userId]?.removed === true);
    // The room's people (the panel counts them) leave him out too.
    expect(Object.keys(ana.rooms().find((room) => room.id === roomId)!.members)).toEqual([ana.me.userId]);
    // Cy joins later: what Ben's computer made is refused from it now, so it comes from Ana's, passed on as hers.
    await (ana as unknown as { automate(): Promise<void> }).automate();
    const cy = await started(await MeshService.join(deps("CyOff"), { link: await invite(), userName: "Cy", deviceName: "Cy PC" }));
    await until(() => cy.replica(roomId)?.noteText(fileId) === "Ben's plan", 15_000);
  }, 30_000);

  it("passes on the work of someone who left that it alone holds, before leaving itself", async () => {
    const ana = await started(await MeshService.create(deps("AnaHeld"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const invite = async () => (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    // Ana's computer doesn't lead (another writer online does, or did): it would pass on old work only ten minutes on.
    (ana as unknown as { leads(): boolean }).leads = () => false;
    const ben = await started(await MeshService.join(deps("BenHeld"), { link: await invite(), userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ben.replica(roomId)?.keyFor(1) !== undefined && ana.node.chain.state.devices[ben.me.deviceId] !== undefined);
    const fileId = "f" + "H".repeat(22);
    ben.replica(roomId)!.editIndex((files) => files.set(fileId, { path: "Plan.md", kind: "md" }));
    ben.replica(roomId)!.noteDoc(fileId).getText("content").insert(0, "Ben's plan");
    await until(() => ana.replica(roomId)?.noteText(fileId) === "Ben's plan");
    // Ben leaves (Ana's computer holds his work), and Cy joins after: Ben's own envelopes are refused from anyone now.
    await ben.signOff();
    await until(() => ana.state.devices[ben.me.deviceId]?.revoked === true);
    await ben.stop();
    services.splice(services.indexOf(ben), 1);
    const cy = await started(await MeshService.join(deps("CyHeld"), { link: await invite(), userName: "Cy", deviceName: "Cy PC" }));
    await until(() => cy.replica(roomId)?.keyFor(cy.replica(roomId)!.sealEpoch()?.n ?? 0) !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(cy.replica(roomId)!.noteText(fileId)).not.toBe("Ben's plan");
    // Ana's computer leaves too (it stays listed, as the only admin's, but hands its rooms over all the same).
    await ana.signOff();
    expect(cy.replica(roomId)!.noteText(fileId)).toBe("Ben's plan");
  }, 30_000);

  it("doesn't try to take out a computer whose joining isn't recorded yet, and says why", async () => {
    const ana = await started(await MeshService.create(deps("AnaRec"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const cy = await started(await MeshService.join(deps("CyRec"), { link: (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`), userName: "Cy", deviceName: "Cy PC" }));
    const link = await ana.createInvite({ [roomId]: "write" });
    // Cy's computer knows the invite, and is recorded itself (a joiner checks who answers against the record).
    await until(() => cy.node.chain.state.invites[parseInviteLink(link).inviteId] !== undefined && cy.node.chain.state.devices[cy.me.deviceId] !== undefined);
    // Ana's computer goes off: only it (the admin's, and the invite's maker's) records Ben's joining, made through Cy's.
    await ana.stop();
    services.splice(services.indexOf(ana), 1);
    const ben = await started(await MeshService.join(deps("BenRec"), { link: link.replace(/p=[^&]*/, `p=127.0.0.1%3A${cy.listeningPort}`), userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ben.isMember() && ben.node.recordCompared && ben.connectedDevices().length > 0);
    expect(ben.node.chain.state.devices[ben.me.deviceId]).toBeUndefined();
    await expect(ben.signOff(false, 1_000)).rejects.toThrow(/joining isn't recorded/);
    // Anyway: it can't sign that it leaves, so nothing is recorded, and nothing fails.
    await ben.signOff(true);
    expect(cy.state.devices[ben.me.deviceId]?.revoked).toBeUndefined();
  }, 30_000);

  it("says so when no other computer took in that this one leaves", async () => {
    const ana = await started(await MeshService.create(deps("AnaDeaf"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const ben = await started(await MeshService.join(deps("BenDeaf"), { link: (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`), userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ana.node.chain.state.devices[ben.me.deviceId] !== undefined && ben.node.chain.state.devices[ben.me.deviceId] !== undefined && ben.node.recordCompared);
    // As if every peer refused the revocation (a clock far behind, say): nobody drops this computer.
    ben.revokeDevice = async () => {};
    await expect(ben.signOff()).rejects.toThrow(/haven't confirmed yet that this one leaves/);
  }, 30_000);

  it("keeps a person whose computers all left listed while they are the only manager of a room", async () => {
    const ana = await started(await MeshService.create(deps("AnaKeep"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    await ana.setRoomCreation("members");
    const roomId = await ana.createRoom("Plans");
    const link = (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("BenKeep"), { link, userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ben.node.chain.state.devices[ben.me.deviceId] !== undefined && ben.node.recordCompared);
    await ben.createRoom("Ben's");
    await until(() => Object.keys(ana.node.chain.state.rooms).length === 2);
    await ben.signOff(true);
    await until(() => ana.state.devices[ben.me.deviceId]?.revoked === true);
    const remove = vi.spyOn(ana, "removeUser");
    await (ana as unknown as { automate(): Promise<void> }).automate();
    expect(remove).not.toHaveBeenCalled();
    expect(ana.state.users[ben.me.userId]!.removed).toBeUndefined();
  });

  it("doesn't take a computer out while no one who can edit its room holds its latest work, and changes nothing", async () => {
    const ana = await started(await MeshService.create(deps("AnaAway"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const link = (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("BenAway"), { link, userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ben.replica(roomId)?.keyFor(1) !== undefined && ana.node.chain.state.devices[ben.me.deviceId] !== undefined);
    // Ana's computer is off when Ben writes, and leaves.
    await ana.stop();
    services.splice(services.indexOf(ana), 1);
    await until(() => ben.connectedDevices().length === 0);
    ben.replica(roomId)!.noteDoc("f" + "C".repeat(22)).getText("content").insert(0, "Ben's draft");
    await expect(ben.signOff(false, 1_000)).rejects.toThrow(/"Plans".*stays only in this computer's files/);
    expect(ben.state.devices[ben.me.deviceId]!.revoked).toBeUndefined();
    // Anyway, with no one to hear it: nothing is recorded.
    await ben.signOff(true);
    expect(ben.state.devices[ben.me.deviceId]!.revoked).toBeUndefined();
  });

  it("hands out a new room key at once when it came while keys were being handed out, not at the next round", async () => {
    const ana = await started(await MeshService.create(deps("AnaBusy"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const invite = async () => (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("BenBusy"), { link: await invite(), userName: "Ben", deviceName: "Ben PC" }));
    const cy = await started(await MeshService.join(deps("CyBusy"), { link: await invite(), userName: "Cy", deviceName: "Cy PC" }));
    await until(() => ben.replica(roomId)?.keyFor(1) !== undefined && cy.replica(roomId)?.keyFor(1) !== undefined);
    const auto = ana as unknown as { automate(): Promise<void>; automating: boolean; withdrawExpiredInvites(): Promise<void> };
    await until(() => ana.node.recordCompared && !auto.automating);
    // A round that takes a while (a slow disk, say) is under way when Cy is taken out and a new key made.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const withdraw = auto.withdrawExpiredInvites.bind(ana);
    auto.withdrawExpiredInvites = async () => {
      await gate;
      return withdraw();
    };
    const busy = auto.automate();
    expect(auto.automating).toBe(true);
    await ana.setMember(roomId, cy.me.userId, null);
    await new Promise((resolve) => setTimeout(resolve, 600));
    release();
    await busy;
    // Ben gets the new key from the round after it, not half a minute later: edits sealed under it are unreadable until then.
    await until(() => ben.replica(roomId)?.keyFor(2) !== undefined, 5_000);
  });

  it("takes out someone who joined a moment ago, and makes a change asked for twice at once (two clicks) once: one new room key, no new version for the same name", async () => {
    const ana = await started(await MeshService.create(deps("Twice"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const link = (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("TwiceBen"), { link, userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ana.state.rooms[roomId]!.members[ben.me.userId] === "write");
    // Just joined, not recorded yet: taken out all the same, with one new key.
    await Promise.all([ana.setMember(roomId, ben.me.userId, null), ana.setMember(roomId, ben.me.userId, null)]);
    expect(ana.state.rooms[roomId]!.epochs).toHaveLength(2);
    expect(ana.state.rooms[roomId]!.members[ben.me.userId]).toBeUndefined();
    const versions = ana.node.chain.all().length;
    await ana.renameRoom(roomId, "Plans");
    expect(ana.node.chain.all()).toHaveLength(versions);
    // A link for another computer of one's own names its user, in the link and in the record.
    const own = parseInviteLink(await ana.createDeviceInvite());
    expect(own.forUser).toBe(ana.me.userId);
    expect(ana.state.invites[own.inviteId]!.forUser).toBe(ana.me.userId);
  });

  it("makes its last saves as it stops without waiting for a connection still being let in", async () => {
    const ana = await started(await MeshService.create(deps("Quick"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    services.splice(services.indexOf(ana), 1);
    // Connected, but no secure handshake yet: the server waits for it until its deadline, seconds away.
    const socket = connect(ana.listeningPort!, "127.0.0.1");
    await once(socket, "connect");
    const saved = vi.spyOn((ana as unknown as { disk: { saveChain(): Promise<void> } }).disk, "saveChain");
    const stopping = ana.stop();
    await vi.waitFor(() => expect(saved).toHaveBeenCalled(), { timeout: 1_000 });
    socket.destroy();
    await stopping;
  });

  it("stores a new room key before the others can hear of it, so Obsidian stopping right then doesn't lose it", async () => {
    const anaDeps = deps("AnaK");
    const ana = await started(await MeshService.create(anaDeps, { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    // What is on disk as each version is taken in (and sent to the others): Obsidian may stop right after.
    const files = anaDeps.files as MemoryFiles;
    const disks = new Map<unknown, Map<string, string>>();
    const offer = ana.node.offerVersions.bind(ana.node);
    ana.node.offerVersions = (versions, ...rest) => {
      for (const version of versions) disks.set(version, new Map(files.data));
      return offer(versions, ...rest);
    };
    /** Ana's computer starting again from that moment, then hearing of the version from someone: does it hold key `n`? */
    const keyAfterCrash = async (version: typeof ana.node.chain.head, n: number) => {
      const disk = new MemoryFiles();
      for (const [path, data] of disks.get(version)!) disk.data.set(path, data);
      const again = (await MeshService.open({ ...anaDeps, files: disk }))!;
      services.push(again);
      expect(again.node.offerVersions([version]).status).toBe("appended");
      return again.replica(roomId)?.keyFor(n) !== undefined;
    };
    const roomId = await ana.createRoom("Plans");
    expect(await keyAfterCrash(ana.node.chain.head, 1)).toBe(true);
    const link = async () => (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("BenK"), { link: await link(), userName: "Ben", deviceName: "Ben PC" }));
    const cy = await started(await MeshService.join(deps("CyK"), { link: await link(), userName: "Cy", deviceName: "Cy PC" }));
    await until(() => ben.replica(roomId)?.keyFor(1) !== undefined && cy.replica(roomId)?.keyFor(1) !== undefined);
    // A removal starts a new key.
    await ana.setMember(roomId, ben.me.userId, null);
    expect(await keyAfterCrash(ana.node.chain.head, 2)).toBe(true);
    // So does revoking a computer that held the newest one.
    await until(() => cy.replica(roomId)?.keyFor(2) !== undefined);
    await ana.revokeDevice(cy.me.deviceId);
    await until(() => ana.state.rooms[roomId]!.epochs.length === 3);
    expect(await keyAfterCrash(ana.node.chain.all().find((version) => version.body.state.rooms[roomId]?.epochs.length === 3)!, 3)).toBe(true);
  }, 30_000);

  it("leaves out a key replacement once another change has replaced the key meanwhile", async () => {
    const ana = await started(await MeshService.create(deps("AnaQ"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const link = (await ana.createInvite({ [roomId]: "write" })).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const cy = await started(await MeshService.join(deps("CyQ"), { link, userName: "Cy", deviceName: "Cy PC" }));
    await until(() => cy.replica(roomId)?.keyFor(1) !== undefined);
    // Ana's automation is held, so the two replacements below, made at once, are the only ones.
    const automation = ana as unknown as { automating: boolean; rotateWhereNeeded(): Promise<void> };
    automation.automating = true;
    await ana.revokeDevice(cy.me.deviceId);
    await Promise.all([automation.rotateWhereNeeded(), automation.rotateWhereNeeded()]);
    expect(ana.state.rooms[roomId]!.epochs).toHaveLength(2);
    automation.automating = false;
  });

  it("keeps the key of a room whose creation lost a race to someone ranking higher", async () => {
    const ana = await started(await MeshService.create(deps("Ana3"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    await ana.setRoomCreation("members");
    const link = (await ana.createInvite({})).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("Ben3"), { link, userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ben.node.chain.state.devices[ben.me.deviceId] !== undefined);
    const parent = ben.node.chain.head;
    const roomId = await ben.createRoom("Design");
    // Ana changed something else at the same moment: her version wins, and Ben's device makes the room again.
    const sibling = nextVersion(ben.settings.id, parent, ana.secrets.sign, (state) => (state.name = "Ana's team"));
    expect(ben.node.offerVersions([sibling]).status).toBe("replaced");
    await until(() => ben.state.rooms[roomId] !== undefined && ben.state.name === "Ana's team");
    await until(() => ben.rooms().find((room) => room.id === roomId)?.name === "Design");
  });

  it("makes a removal that lost a race again, with a new room key in the same change", async () => {
    const ana = await started(await MeshService.create(deps("Ana4"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const link = (await ana.createInvite({})).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("Ben4"), { link, userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ben.node.chain.state.devices[ben.me.deviceId] !== undefined);
    await ana.setAdmin(ben.me.userId, true);
    await until(() => ben.isAdmin());
    const roomId = await ben.createRoom("Design");
    // Mal joins the workspace, and Ben adds him to his room.
    const invite = parseInviteLink(await ana.createInvite({}));
    const mal = newDevice(`u${"M".repeat(22)}`, "Mal PC");
    ana.node.addJoin(createJoinRecord({ workspaceId: ana.settings.id, inviteId: invite.inviteId, secret: invite.secret, user: { id: mal.userId, name: "Mal" }, deviceName: mal.name, deviceKey: mal.sign, agreementPublicKey: mal.agree.publicKey, tlsFingerprint: mal.tls }));
    await until(() => ben.node.chain.state.devices[mal.id] !== undefined);
    await ben.setMember(roomId, mal.userId, "write");
    // Ben takes Mal out (with a new key) while Ana, at the same moment, makes him an admin no more: hers wins.
    const parent = ben.node.chain.head;
    await ben.setMember(roomId, mal.userId, null);
    const sibling = nextVersion(ben.settings.id, parent, ana.secrets.sign, (state) => (state.users[ben.me.userId]!.admin = false));
    expect(ben.node.offerVersions([sibling]).status).toBe("replaced");
    await until(() => ben.node.chain.since(sibling.body.v + 1).some((version) => version.body.by === ben.me.deviceId));
    const redo = ben.node.chain.since(sibling.body.v + 1).find((version) => version.body.by === ben.me.deviceId)!;
    expect(redo.body.state.rooms[roomId]!.members[mal.userId]).toBeUndefined();
    expect(redo.body.state.rooms[roomId]!.epochs).toHaveLength(2);
    await until(() => ben.replica(roomId)?.keyFor(2) !== undefined);
  });

  it("withdraws the invite of someone let in and taken back out in a branch that lost a race", async () => {
    const ana = await started(await MeshService.create(deps("Ana5"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const link = (await ana.createInvite({})).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("Ben5"), { link, userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ben.node.chain.state.devices[ben.me.deviceId] !== undefined);
    await ana.setAdmin(ben.me.userId, true);
    await until(() => ben.isAdmin());
    // Ana's computer is off from now on (so Ben's device is the one recording the join).
    services.splice(services.indexOf(ana), 1);
    await ana.stop();
    // Ben's invite link leaks; Mal joins with it, Ben's device lets him in, and Ben takes him back out.
    const invite = parseInviteLink(await ben.createInvite({}));
    const parent = ben.node.chain.head;
    const mal = newDevice(`u${"L".repeat(22)}`, "Mal PC");
    ben.node.addJoin(createJoinRecord({ workspaceId: ben.settings.id, inviteId: invite.inviteId, secret: invite.secret, user: { id: mal.userId, name: "Mal" }, deviceName: mal.name, deviceKey: mal.sign, agreementPublicKey: mal.agree.publicKey, tlsFingerprint: mal.tls }));
    await until(() => ben.node.chain.state.devices[mal.id] !== undefined);
    await ben.removeUser(mal.userId);
    // At the same moment, Ana made Ben an admin no more: her change wins, and Mal's recording with it is gone.
    const sibling = nextVersion(ben.settings.id, parent, ana.secrets.sign, (state) => (state.users[ben.me.userId]!.admin = false));
    expect(ben.node.offerVersions([sibling]).status).toBe("replaced");
    await until(() => ben.node.chain.state.invites[invite.inviteId] === undefined);
    expect(ben.state.devices[mal.id]).toBeUndefined();
  });

  it("makes again at once a revocation in a losing branch it didn't sign, while its signer is away", async () => {
    const ana = await started(await MeshService.create(deps("Ana6"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const join = async (name: string, letter: string) => {
      const invite = parseInviteLink(await ana.createInvite({}));
      const device = newDevice(`u${letter.repeat(22)}`, `${name} PC`);
      ana.node.addJoin(createJoinRecord({ workspaceId: ana.settings.id, inviteId: invite.inviteId, secret: invite.secret, user: { id: device.userId, name }, deviceName: device.name, deviceKey: device.sign, agreementPublicKey: device.agree.publicKey, tlsFingerprint: device.tls }));
      await until(() => ana.node.chain.state.devices[device.id] !== undefined);
      return device;
    };
    const cy = await join("Cy", "C");
    const mal = await join("Mal", "M");
    const dan = await join("Dan", "D");
    await ana.setAdmin(cy.userId, true);
    // Cy revokes Mal's computer while Ana revokes Dan's, and hers wins; Ana's computer had Cy's change first.
    const parent = ana.node.chain.head;
    expect(ana.node.offerVersions([nextVersion(ana.settings.id, parent, cy.sign, (state) => (state.devices[mal.id]!.revoked = true))]).status).toBe("appended");
    expect(ana.node.offerVersions([nextVersion(ana.settings.id, parent, ana.secrets.sign, (state) => (state.devices[dan.id]!.revoked = true))]).status).toBe("replaced");
    // Cy's computer is away: Ana's makes Cy's revocation again right away, leaving Mal no time to act against Cy.
    await until(() => ana.state.devices[mal.id]!.revoked === true, 2_000);
    expect(ana.state.devices[dan.id]!.revoked).toBe(true);
  });

  it("makes no change of its own to the record before comparing it with a member's since it started", async () => {
    const anaDeps = deps("AnaC");
    const ana = await started(await MeshService.create(anaDeps, { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const address = `127.0.0.1:${ana.listeningPort}`;
    const link = (await ana.createInvite({})).replace(/p=[^&]*/, `p=${encodeURIComponent(address)}`);
    const benDeps = deps("BenC");
    const ben = await started(await MeshService.join(benDeps, { link, userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ana.node.chain.state.devices[ben.me.deviceId] !== undefined);
    // Both close Obsidian; Ana's computer starts again alone, and a join comes in.
    for (const service of [ana, ben]) {
      await service.stop();
      services.splice(services.indexOf(service), 1);
    }
    const again = await started((await MeshService.open(anaDeps))!);
    const invite = parseInviteLink(await again.createInvite({}));
    const eve = newDevice(`u${"E".repeat(22)}`, "Eve PC");
    again.node.addJoin(createJoinRecord({ workspaceId: again.settings.id, inviteId: invite.inviteId, secret: invite.secret, user: { id: eve.userId, name: "Eve" }, deviceName: eve.name, deviceKey: eve.sign, agreementPublicKey: eve.agree.publicKey, tlsFingerprint: eve.tls }));
    // No member has answered since it started: recording the join waits (on an old record, it could start a branch).
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(again.node.chain.state.devices[eve.id]).toBeUndefined();
    // Ben's computer comes back and answers: the join is recorded.
    benDeps.settings.workspace!.peers = [`127.0.0.1:${again.listeningPort}`];
    await started((await MeshService.open(benDeps))!);
    await until(() => again.node.chain.state.devices[eve.id] !== undefined, 20_000);
    // Much longer than the automation's tick since it last ran (the computer slept): it waits for an answer again.
    (again as unknown as { lastAutomate: number }).lastAutomate = Date.now() - 300_000;
    await (again as unknown as { automate(): Promise<void> }).automate();
    expect(again.node.recordCompared).toBe(false);
    // Asked again, Ben's computer answers.
    await until(() => again.node.recordCompared);
  }, 60_000);

  it("listens only on its own ports, the one it had first, and says so when none of them is free", async () => {
    // Ten ports no other test uses, all held by another program at first.
    const base = 48_000 + (process.pid % 90) * 10;
    const hold = async (port: number) => {
      const server = createServer().listen(port, "0.0.0.0");
      await once(server, "listening");
      return server;
    };
    const held = new Map<number, ReturnType<typeof createServer>>();
    for (let i = 0; i < 10; i++) held.set(base + i, await hold(base + i));
    const free = async (port: number) => {
      const server = held.get(port)!;
      held.delete(port);
      await new Promise((resolve) => server.close(resolve));
    };
    const d = deps("Ports");
    const first = await MeshService.create(d, { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" });
    d.settings.workspace!.port = base;
    try {
      await expect(first.start()).rejects.toThrow(`${base}–${base + 9}`);
      expect(first.listeningPort).toBe(0);
      expect(first.addresses()).toEqual([]);
      await first.stop();
      /** Obsidian starting again: the port it listens on. */
      const restart = async () => {
        const service = (await MeshService.open(d))!;
        await service.start();
        const port = service.listeningPort;
        await service.stop();
        return port;
      };
      // One comes free: it is used, and kept to after that, even once the first of them is free too.
      await free(base + 3);
      expect(await restart()).toBe(base + 3);
      await free(base);
      expect(await restart()).toBe(base + 3);
      // Taken again: the first free one of the range, never one past it.
      held.set(base + 3, await hold(base + 3));
      expect(await restart()).toBe(base);
    } finally {
      for (const port of [...held.keys()]) await free(port);
    }
  }, 30_000);

  it("says which rooms no one could manage any more, were a computer revoked, and shows them so once it is", async () => {
    const ana = await started(await MeshService.create(deps("AnaM"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const link = (await ana.createInvite({})).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const ben = await started(await MeshService.join(deps("BenM"), { link, userName: "Ben", deviceName: "Ben PC" }));
    await until(() => ana.node.chain.state.devices[ben.me.deviceId] !== undefined);
    await ana.setAdmin(ben.me.userId, true);
    await until(() => ben.isAdmin());
    // Ana's PC is the last computer of the room's only manager.
    expect(ben.roomsLeftUnmanaged(ana.me.deviceId)).toEqual([roomId]);
    expect(ana.roomsOnlyManagedBy(ana.me.userId)).toEqual([roomId]);
    // With a second computer of hers, it isn't.
    const deviceLink = (await ana.createDeviceInvite()).replace(/p=[^&]*/, `p=127.0.0.1%3A${ana.listeningPort}`);
    const laptop = await started(await MeshService.join(deps("AnaM2"), { link: deviceLink, userName: "Ana", deviceName: "Ana laptop" }));
    await until(() => ben.state.devices[laptop.me.deviceId] !== undefined);
    expect(ben.roomsLeftUnmanaged(ana.me.deviceId)).toEqual([]);
    // Both revoked: the room is shown as one no one can manage.
    await ben.revokeDevice(laptop.me.deviceId);
    expect(ben.roomsLeftUnmanaged(ana.me.deviceId)).toEqual([roomId]);
    await ben.revokeDevice(ana.me.deviceId);
    expect(ben.rooms().find((room) => room.id === roomId)?.managed).toBe(false);
  }, 30_000);

  it("looks at the key wraps once a round of handing out keys, however many keys its rooms have had", async () => {
    const ana = await started(await MeshService.create(deps("AnaW"), { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" }));
    const roomId = await ana.createRoom("Plans");
    const service = ana as unknown as { commit(change: (state: WorkspaceState) => void, joins: unknown[], keys: Map<string, Uint8Array>): Promise<unknown>; ensureWraps(): void };
    for (let n = 2; n <= 6; n++) {
      const key = newRoomKey();
      await service.commit((state) => void state.rooms[roomId]!.epochs.push({ n, commit: keyCommitment(ana.settings.id, roomId, n, key) }), [], new Map([[roomId, key]]));
    }
    expect(ana.state.rooms[roomId]!.epochs).toHaveLength(6);
    let scans = 0;
    const allWraps = ana.node.allWraps.bind(ana.node);
    ana.node.allWraps = () => (scans++, allWraps());
    service.ensureWraps();
    expect(scans).toBe(1);
  });

  it("never goes online once stopped", async () => {
    const service = await MeshService.create(deps("Gone"), { workspaceName: "Team", userName: "Ana", deviceName: "PC" });
    service.settings.port = 0;
    await service.stop();
    await service.start();
    expect(service.listeningPort).toBe(0);
  });

  it("makes no change once stopped, even one whose new key was being stored as it stopped", async () => {
    const d = deps("Closing");
    const service = await MeshService.create(d, { workspaceName: "Team", userName: "Ana", deviceName: "Ana PC" });
    // Storing the new room key takes a while, and Obsidian closes meanwhile.
    const files = d.files as MemoryFiles;
    const write = files.write.bind(files);
    let release: (() => void) | undefined;
    files.write = async (path, data) => {
      if (path.includes("wraps") && !release) await new Promise<void>((resolve) => (release = resolve));
      return write(path, data);
    };
    const creating = service.createRoom("Plans");
    await until(() => release !== undefined);
    const stopping = service.stop();
    release!();
    await expect(creating).rejects.toThrow(/closing/);
    await stopping;
    expect(service.state.rooms).toEqual({});
  });

  it("refuses to open when this device's keys are missing (a copied vault), and can still be left", async () => {
    const d = deps("Copy");
    const service = await MeshService.create(d, { workspaceName: "Team", userName: "Ana", deviceName: "PC" });
    await service.stop();
    d.secretValues.clear();
    await expect(MeshService.open(d)).rejects.toThrow(/keys are missing/);
    await MeshService.forgetUnopened(d);
    expect(d.settings.workspace).toBeNull();
    expect([...(d.files as MemoryFiles).data.keys()].filter((key) => key.startsWith(d.dataRoot))).toEqual([]);
  });

});
