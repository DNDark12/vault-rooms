// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { notices } from "./obsidian.js";
import { settle, shared, until } from "./world.js";


it("a room that is added again after its folder was deleted brings its files back", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "a.md": "one\n", "b.canvas": "{}" });
  await b.plugin.unmountRoom(w.roomId); await settle(300);
  await b.vault.delete(b.vault.getAbstractFileByPath(b.mount)!); await settle(300);
  await b.mountRoom(); await settle(3_000);
  expect(b.texts()).toEqual({ "a.md": "one\n", "b.canvas": "{}" });
});

it("a new note stays one note when the plugin stops while the relay creates it", { timeout: 60_000 }, async () => {
  const { w, a } = await shared({ "k.md": "k\n" });
  // The room is removed from this computer just after the request went out, and added again.
  const socket = a.plugin.syncSocket, send = socket.sendCrdtMessage.bind(socket); let stopped: Promise<void> | undefined;
  socket.sendCrdtMessage = (message: { type: string }) => { const sent = send(message); if (!stopped && message.type === "crdt_create") stopped = Promise.resolve().then(() => a.plugin.unmountRoom(w.roomId)); return sent; };
  await a.write("Plan.md", "the plan\n"); await until(() => stopped !== undefined, "the create to be sent"); await stopped; await settle(1_500);
  await a.mountRoom(); await settle(6_000);
  const relay = await w.relayTexts();
  expect(Object.keys(relay).sort()).toEqual(["Plan.md", "k.md"]); expect(relay["Plan.md"]).toBe("the plan\n");
});

it("files that were added or deleted while Obsidian was closed end the same for both", { timeout: 60_000 }, async () => {
  const { w, b, a } = await shared({ "one.md": "one\n", "gone.canvas": "{}" });
  await b.stop(); await b.vault.create(b.path("added.md"), "added\n"); await b.vault.delete(b.vault.getAbstractFileByPath(b.path("gone.canvas"))!);
  await b.start(); await settle(5_000);
  const relay = await w.relayTexts();
  expect.soft(relay["added.md"]).toBe("added\n"); expect.soft(b.texts()["gone.canvas"]).toBe(relay["gone.canvas"]);
});

it("a teammate's note arrives although this computer had queued one of that name, deleted while Obsidian was closed", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  b.offline(); await settle(300); await b.write("new.md", "B\n"); await settle(1_000);
  await b.stop(); await b.vault.delete(b.vault.getAbstractFileByPath(b.path("new.md"))!);
  await a.write("new.md", "A's note\n"); await settle(1_500);
  b.blocked = false; await b.start(); await settle(5_000); await b.stop(); await b.start(); await settle(4_000);
  expect(b.texts()["new.md"]).toBe("A's note\n");
});

for (const what of ["deleted", "renamed"] as const) it(`words typed just before the connection returns are kept when a teammate has ${what} the note`, { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "n.md": "N\n" });
  b.offline(); await settle(300);
  if (what === "deleted") await a.remove("n.md"); else await a.rename("n.md", "m.md");
  await settle(1_500);
  await b.stop(); b.blocked = true; await b.start(false); await settle(800);
  const tab = b.open("n.md"); await settle(500);
  // Obsidian saves a tab two seconds after the last change. The connection is back before that.
  b.type(tab, 2, "Bob's words\n"); await settle(500); b.online(); await settle(7_000);
  const all = JSON.stringify([await w.relayTexts(), a.texts(), b.texts()]);
  expect(all).toContain("Bob's words");
});

it("keeps a new note one note when the plugin is reloaded while the relay creates it", { timeout: 60_000 }, async () => {
  const { w, a } = await shared({ "k.md": "k\n" });
  const socket = a.plugin.syncSocket, send = socket.sendCrdtMessage.bind(socket);
  let stopped: Promise<void> | undefined;
  socket.sendCrdtMessage = (message: { type: string }) => {
    const sent = send(message);
    if (!stopped && message.type === "crdt_create") stopped = Promise.resolve().then(() => a.stop());
    return sent;
  };
  await a.write("Plan.md", "the plan\n");
  await until(() => stopped !== undefined, "the create to be sent");
  await stopped;
  await a.start();
  await settle(5_000);
  expect(await w.relayTexts()).toEqual({ "k.md": "k\n", "Plan.md": "the plan\n" });
  expect(a.texts()).toEqual({ "k.md": "k\n", "Plan.md": "the plan\n" });
});

it("brings notes back that were deleted while Obsidian was closed, and says so", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "one.md": "one\n", "sub/two.md": "two\n" });
  await b.stop();
  await b.vault.delete(b.vault.getAbstractFileByPath(b.path("one.md"))!);
  a.writeNow("one.md", "one\nwritten meanwhile\n");
  await settle(1_500);
  notices.length = 0;
  await b.start();
  await until(() => b.texts()["one.md"] === "one\nwritten meanwhile\n", "the note to come back");
  await settle(2_000);
  expect(await w.relayTexts()).toEqual({ "one.md": "one\nwritten meanwhile\n", "sub/two.md": "two\n" });
  expect(notices.filter((notice) => notice.includes("deleted while Obsidian was closed"))).toEqual([expect.stringContaining('"one.md"')]);
});

it("does not share a file again that a teammate deleted while Obsidian was closed", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n", "old.md": "old\n", "old.canvas": "{}" });
  await b.stop();
  await a.remove("old.md");
  await a.remove("old.canvas");
  await settle(1_500);
  await b.start();
  await settle(4_000);
  expect(await w.relayTexts()).toEqual({ "k.md": "k\n" });
  expect(b.texts()).toEqual({ "k.md": "k\n" });
});
