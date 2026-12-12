import { afterEach, describe, expect, it, vi } from "vitest";
import { Discovery, makeAnnouncement } from "./discovery.js";
import { founder, invite } from "./testkit.js";

afterEach(() => vi.restoreAllMocks());

// A discovery port that can't be bound (reserved by the system, say): the socket only ever reports an error.
vi.mock("node:dgram", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    createSocket: () => {
      const socket = new EventEmitter() as InstanceType<typeof EventEmitter> & { bind(): void; close(): void };
      socket.bind = () => void setTimeout(() => socket.emit("error", new Error("EACCES")), 0);
      socket.close = () => {};
      return socket;
    }
  };
});

describe("discovery", () => {
  it("gives up quietly when its port can't be used, so starting goes on", async () => {
    const { chain, admin } = founder();
    const discovery = new Discovery({ workspaceId: chain.workspaceId, deviceId: admin.id, deviceKey: admin.sign, port: () => 47880, membership: () => chain.state, onPeer: () => {} });
    await discovery.start();
    discovery.stop();
  });

  it("keeps taking announcements after the computer's time is put back", () => {
    const { chain, admin } = founder();
    const { joiner: cy } = invite(chain, admin, { userName: "Cy" });
    const found: string[] = [];
    const discovery = new Discovery({ workspaceId: chain.workspaceId, deviceId: admin.id, deviceKey: admin.sign, port: () => 47880, membership: () => chain.state, onPeer: (device) => void found.push(device) });
    const hear = (at: number) => (discovery as unknown as { onPacket(packet: Buffer, address: string): void }).onPacket(Buffer.from(JSON.stringify(makeAnnouncement(chain.workspaceId, cy.id, cy.sign, 47881, at))), "192.168.1.20");
    let steady = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => steady);
    const wall = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(wall);
    hear(wall);
    // Put back an hour: the others' announcements, every few seconds, still find this computer listening.
    clock.mockReturnValue(wall - 3_600_000);
    for (let i = 0; i < 20; i++) {
      steady += 3_000;
      hear(wall - 3_600_000);
    }
    expect(found).toHaveLength(21);
  });
});
