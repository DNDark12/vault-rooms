// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { notices } from "./obsidian.js";
import { createConflictCopyPath, originalOfConflictCopy } from "../../src/syncClient.js";
import { addRule, everywhere, heldFile, NO_WRITE, openLive, post, setLive, settle, shared, until, type Dev } from "./world.js";

const T = { timeout: 90_000 };
/** Few long lines: the simulated editor draws every line. */
const largeText = (bytes: number) => ("0123456789 abcdefghij klmnopqrst uvwxyz ".repeat(2_500) + "\n").repeat(Math.ceil(bytes / 100_000));

for (const op of ["create", "rename", "delete"]) for (const online of [true, false])
  it(`shares a ${op} that was made while another program held data.json (online: ${online})`, T, async () => {
    const { w, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
    if (!online) { b.offline(); await settle(300); }
    const { adapter } = b.vault; const write = adapter.write.bind(adapter); let held = true;
    adapter.write = async (path: string, text: string) => { if (held && path.endsWith("data.json")) throw heldFile(); return write(path, text); };
    if (op === "create") await b.write("new.md", "new\n"); else if (op === "rename") await b.rename("n.md", "x.md"); else await b.remove("n.md");
    await settle(1_000); held = false; await settle(2_000); if (!online) b.online();
    await settle(5_000);
    const want = op === "create" ? { "n.md": "one\n", "k.md": "k\n", "new.md": "new\n" } : op === "rename" ? { "x.md": "one\n", "k.md": "k\n" } : { "k.md": "k\n" };
    expect(await everywhere(w)).toEqual([want, want, want]);
  });

for (const heldMs of [1_500, 7_000]) it(`merges edits made while Obsidian was closed when a saved document is held for ${heldMs} ms`, T, async () => {
  const { w, b } = await shared({ "a.md": "one\n", "n.md": "one\n" });
  await settle(2_000); await b.stop(); b.writeNow("a.md", "one\nedited\n"); b.writeNow("n.md", "one\nedited\n");
  const { adapter } = b.vault; const read = adapter.readBinary.bind(adapter); let held = true;
  adapter.readBinary = async (path: string) => { if (held && path.endsWith(".ydoc")) throw heldFile(); return read(path); };
  setTimeout(() => { held = false; }, heldMs);
  await b.start();
  const want = { "a.md": "one\nedited\n", "n.md": "one\nedited\n" };
  await until(async () => Object.values(await w.relayTexts()).every((text) => text === "one\nedited\n"), "both edits on the relay", 25_000);
  await settle(2_000);
  expect(await everywhere(w)).toEqual([want, want, want]);
});

it("keeps typed text when live editing is switched off while another program holds the file", T, async () => {
  const { w, b } = await shared({ "n.md": "one\n" });
  const tab = await openLive(b, "n.md");
  b.offline(); await settle(300); b.type(tab, 4, "typed\n"); await settle(100);
  await setLive(w, false); await settle(500);
  b.vault.failWrites.add(b.path("n.md")); b.online(); await settle(3_000); b.vault.failWrites.clear(); await settle(1_000);
  b.type(tab, tab.text().length, "typed on\n"); await settle(5_000);
  expect((await w.relayTexts())["n.md"]).toBe("one\ntyped\ntyped on\n");
});

it("goes on with the other notes after a restart when one is too large for live editing", T, async () => {
  const { a, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  const tab = await openLive(b, "n.md"); notices.length = 0;
  b.type(tab, 4, largeText(4_700_000)); await settle(4_000);
  expect(notices.join()).toContain("too large for live editing");
  await b.stop(); await b.start(); await settle(5_000);
  expect(b.plugin.syncState).toBe("connected");
  b.writeNow("k.md", "k\nB\n"); await until(() => a.texts()["k.md"] === "k\nB\n", "B's other note", 10_000);
  a.writeNow("k.md", "k\nB\nA\n"); await until(() => b.texts()["k.md"] === "k\nB\nA\n", "A's other note", 10_000);
});

it("shares what is typed after a paste that was too large is taken out again", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n" });
  const tab = await openLive(b, "n.md");
  const large = largeText(4_700_000); b.type(tab, 4, large); await settle(300); b.type(tab, 4, "", large.length); await settle(1_000);
  b.type(tab, tab.text().length, "typed after\n"); await settle(5_000);
  expect((await w.relayTexts())["n.md"]).toBe("one\ntyped after\n");
  a.writeNow("n.md", "one\ntyped after\nA\n"); await until(() => b.texts()["n.md"] === "one\ntyped after\nA\n", "A's line", 10_000);
});

it("shares what was typed while write access was taken away and given back", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n" });
  const tab = await openLive(b, "n.md");
  const { aclRule } = await addRule(w, NO_WRITE); for (let i = 0; i < 10; i++) { b.type(tab, tab.text().length, "x"); await settle(100); }
  await post(w, "DELETE", `/api/rooms/${w.roomId}/acl/${aclRule.id}`, undefined);
  for (let i = 0; i < 10; i++) { b.type(tab, tab.text().length, "y"); await settle(150); }
  await settle(3_000); b.type(tab, tab.text().length, "\nlast words\n"); await settle(5_000);
  expect((await w.relayTexts())["n.md"]).toContain("yyyyy\nlast words\n");
  a.writeNow("n.md", `${a.texts()["n.md"]}A\n`); await until(() => tab.text().endsWith("A\n"), "A's line", 10_000);
});

const copiesOf = (dev: Dev) => Object.entries(dev.texts()).filter(([path]) => path.includes("(conflict ")).map(([, text]) => text);
/** Another program holds the file until `release` is called. */
function holdNote(dev: Dev, rel: string, methods = ["read", "cachedRead"]): { release: () => void } {
  let held = true;
  const vault = dev.vault as any;
  for (const method of methods) {
    const real = vault[method].bind(vault);
    vault[method] = async (file: { path: string }, ...rest: unknown[]) => { if (held && file.path === dev.path(rel)) throw heldFile(); return real(file, ...rest); };
  }
  return { release: () => { held = false; } };
}

it("gets a room's other files although one was held when live editing had been turned off", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n" });
  const tab = await openLive(b, "n.md");
  b.offline(); await until(() => b.plugin.syncState !== "connected", "B to disconnect");
  b.type(tab, 4, "typed\n"); await b.close(tab);
  await setLive(w, false); await settle(500); await a.write("later.md", "later\n");
  await until(async () => (await w.relayTexts())["later.md"] === "later\n", "A's new file");
  const note = holdNote(b, "n.md");
  b.online(); await until(() => b.plugin.syncState === "connected", "B to connect"); await settle(1_500);
  note.release();
  const want = { "n.md": "one\ntyped\n", "later.md": "later\n" };
  await until(async () => JSON.stringify(Object.entries(b.texts()).sort()) === JSON.stringify(Object.entries(want).sort()), "A's new file on B", 10_000);
  await until(async () => (await w.relayTexts())["n.md"] === want["n.md"], "B's text on the relay", 10_000);
});

for (const savedByTab of [true, false]) it(`unmounts a room while a note with unsent text is held, and sends the text after the next mount (saved by its tab: ${savedByTab})`, T, async () => {
  const { w, b } = await shared({ "n.md": "one\n" });
  const tab = await openLive(b, "n.md");
  b.offline(); await until(() => b.plugin.syncState !== "connected", "B to disconnect");
  b.type(tab, 4, "typed\n"); await settle(50);
  const note = holdNote(b, "n.md", savedByTab ? undefined : ["read", "cachedRead", "modify", "process"]);
  if (!savedByTab) { await b.close(tab).catch(() => undefined); await settle(300); }
  await b.plugin.unmountRoom(w.roomId);
  const saved = JSON.parse(new TextDecoder().decode(b.vault.adapter.store.get([...b.vault.adapter.store.keys()].find((key) => key.endsWith("data.json"))!)));
  expect(saved.mountedRooms[w.roomId].unmounted).toBe(true);
  // The room may not be live any more when it is mounted again.
  expect(copiesOf(b)).toEqual(["one\ntyped\n"]);
  expect(notices.join("\n")).toContain('another program is using "n.md"');
  note.release();
  if (savedByTab) await b.close(tab);
  else expect(b.texts()["n.md"]).toBe("one\n");
  b.online(); await until(() => b.plugin.syncState === "connected", "B to connect");
  await b.mountRoom();
  await until(async () => (await w.relayTexts())["n.md"] === "one\ntyped\n", "B's text on the relay", 10_000);
  await settle(1_000);
  for (const texts of await everywhere(w)) expect(texts["n.md"]).toBe("one\ntyped\n");
  expect(copiesOf(b)).toEqual(["one\ntyped\n"]);
  expect(Object.keys(await w.relayTexts())).toEqual(["n.md"]);
});

it("keeps unsent text of a held note when live editing is turned off before the next mount", T, async () => {
  const { w, b } = await shared({ "n.md": "one\n" });
  const tab = await openLive(b, "n.md");
  b.offline(); await until(() => b.plugin.syncState !== "connected", "B to disconnect");
  b.type(tab, 4, "typed\n"); await settle(50);
  const note = holdNote(b, "n.md", ["read", "cachedRead", "modify", "process"]);
  await b.close(tab).catch(() => undefined); await settle(300);
  await b.plugin.unmountRoom(w.roomId);
  note.release(); await setLive(w, false);
  b.online(); await until(() => b.plugin.syncState === "connected", "B to connect");
  await b.mountRoom(); await settle(3_000);
  expect(copiesOf(b)).toEqual(["one\ntyped\n"]);
});

it("keeps the user's version of a live note with a shortened name whose original is gone", T, async () => {
  const { w, b } = await shared({ "k.md": "k\n" });
  const inRoom = (path: string) => path.slice(b.mount.length + 1);
  const copy = await createConflictCopyPath(b.plugin.vaultAdapter, b.path(`${"n".repeat(235)}.md`), "B", new Date());
  await b.write(inRoom(copy), "mine\n");
  const target = inRoom(originalOfConflictCopy(copy, await b.plugin.vaultAdapter.list(b.mount))!);
  await b.plugin.resolveRoomConflict(w.roomId, target, inRoom(copy), "mine");
  expect(notices.join("\n")).toContain("Kept your version");
  await settle(4_000);
  for (const texts of await everywhere(w)) expect(texts).toEqual({ "k.md": "k\n", [target]: "mine\n" });
});
