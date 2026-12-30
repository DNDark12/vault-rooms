// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { Transaction } from "@codemirror/state";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { everywhere, openLive, settle, shared, times, until } from "./world.js";

const T = { timeout: 90_000 };
const same = (texts: Record<string, string>) => [texts, texts, texts];

it("follows a note that is renamed there and back after a restart, with its tab open", T, async () => {
  const { w, b } = await shared({ "n.md": "one\n" });
  await b.stop(); await b.start(); await settle(1_000);
  const tab = await openLive(b, "n.md");
  await b.rename("n.md", "x.md"); await settle(2_000); await b.rename("x.md", "n.md"); await settle(3_000);
  b.type(tab, tab.text().length, "typed on\n"); await settle(5_000);
  expect(await everywhere(w)).toEqual(same({ "n.md": "one\ntyped on\n" }));
});

it("keeps the tab with its note when the answer to a rename is lost", T, async () => {
  const { w, b } = await shared({ "n.md": "one\n" });
  const tab = await openLive(b, "n.md");
  const socket = b.plugin.syncSocket, real = socket.handleMessage.bind(socket); let lost = false;
  socket.handleMessage = async (raw: string) => {
    if (!lost && raw.includes('"type":"crdt_renamed"')) { lost = true; b.offline(); return; }
    return lost && b.blocked ? undefined : real(raw);
  };
  await b.rename("n.md", "x.md"); await until(() => lost, "the answer to get lost"); await settle(1_000);
  b.type(tab, 4, "typed offline\n"); await settle(500);
  b.online(); await settle(4_000); b.type(tab, tab.text().length, "typed on\n"); await settle(5_000);
  expect(await everywhere(w)).toEqual(same({ "x.md": "one\ntyped offline\ntyped on\n" }));
});

it("keeps an open tab with its note when a teammate renamed it as well", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n" });
  const tab = await openLive(b, "n.md");
  b.offline(); await settle(300);
  await a.rename("n.md", "a-name.md"); await until(async () => "a-name.md" in await w.relayTexts(), "the teammate's name");
  await b.rename("n.md", "b-name.md"); await settle(500);
  b.online(); await settle(5_000); b.type(tab, tab.text().length, "typed on\n"); await settle(5_000);
  expect(tab.file.path).toBe(b.path("a-name.md"));
  expect(await everywhere(w)).toEqual(same({ "a-name.md": "one\ntyped on\n" }));
});

it("keeps what was typed after a rename that was made offline", T, async () => {
  const { w, b } = await shared({ "n.md": "one\n" });
  const tab = await openLive(b, "n.md");
  b.offline(); await settle(300); await b.rename("n.md", "x.md"); await settle(300);
  b.type(tab, 4, "typed offline\n"); await settle(2_600);
  b.online(); await settle(6_000);
  expect(await everywhere(w)).toEqual(same({ "x.md": "one\ntyped offline\n" }));
  expect(tab.text()).toBe("one\ntyped offline\n");
});

for (const restart of [true, false]) it(`finishes a teammate's rename once the file can be moved (restart: ${restart})`, T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  b.vault.failWrites.add(b.path("n.md")); await a.rename("n.md", "x.md"); await settle(4_000); b.vault.failWrites.clear();
  if (restart) { await b.stop(); await b.start(); } else { b.offline(); await settle(300); b.online(); }
  await settle(5_000);
  expect(await everywhere(w)).toEqual(same({ "x.md": "one\n", "k.md": "k\n" }));
});

it("goes live in the tab of a note that was just made or renamed", T, async () => {
  const { b } = await shared({ "n.md": "one\n" });
  const renamed = await openLive(b, "n.md");
  await b.rename("n.md", "x.md"); await b.vault.create(b.path("new.md"), ""); const made = b.open("new.md");
  await settle(3_000);
  expect([b.isBound(renamed), b.isBound(made)]).toEqual([true, true]);
});

for (const typedFirst of [true, false]) it(`joins typing, a teammate's line and one of another program once (typed first: ${typedFirst})`, T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\ntwo\nthree\n" });
  await b.stop(); b.blocked = true; await b.start(false); await settle(1_000);
  const tab = b.open("n.md"); await settle(1_500);
  a.writeNow("n.md", "one\ntwo\nthree\nfrom A\n"); await settle(2_500);
  const lint = () => b.writeNow("n.md", `---\nlinted: yes\n---\n${b.texts()["n.md"]}`);
  const type = () => b.type(tab, tab.text().indexOf("two"), "typed\n");
  if (typedFirst) { type(); await settle(500); lint(); } else { lint(); await settle(500); type(); }
  await settle(500); b.online(); await settle(8_000);
  const text = (await w.relayTexts())["n.md"];
  for (const part of ["linted", "typed", "from A", "two"]) expect(times(text, part), part).toBe(1);
  expect(tab.text()).toBe(text);
});

it.each([
  { autosave: false, sessionOpen: false },
  { autosave: true, sessionOpen: false },
  { autosave: true, sessionOpen: true }
])("undoes text from an attaching editor (autosave: $autosave, session already open: $sessionOpen)", T, async ({ autosave, sessionOpen }) => {
  const { w, a, b } = await shared({ "undo.md": "base\n" });
  const { keymap, runScopeHandlers } = await import("@codemirror/view");
  const tabA = await openLive(a, "undo.md");
  if (autosave && !sessionOpen) {
    await b.stop();
    await b.start();
  }
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const manager = b.plugin.crdtSessionManager;
  if (sessionOpen) {
    const session = await manager.ensureSession(b.roomId, "undo.md");
    expect(await session.initialSync).toBe(true);
  }
  if (autosave) expect(manager.isSessionOpen(b.roomId, "undo.md")).toBe(sessionOpen);
  const ensure = manager.ensureSessionIfKnown.bind(manager);
  let started = false;
  manager.ensureSessionIfKnown = async (...args: unknown[]) => { started = true; await waiting; return ensure(...args); };
  const tabB = b.open("undo.md");
  const view = tabB.editor.cm;
  await until(() => started, "B's editor to wait for its document");
  view.dispatch({ changes: { from: 5, insert: "B before bind\n" }, annotations: Transaction.userEvent.of("input.type") });
  if (autosave) {
    await until(() => b.texts()["undo.md"] === "base\nB before bind\n", "Obsidian to autosave B's draft");
    await until(async () => (await w.relayTexts())["undo.md"] === "base\nB before bind\n", "B's saved draft to reach the relay before attachment");
    expect(view.state.facet(keymap).flat().some((binding) => binding.key === "Mod-z")).toBe(false);
  }
  release();
  await until(() => view.state.facet(keymap).flat().some((binding) => binding.key === "Mod-z"), "Yjs undo keymap to attach");
  await until(async () => (await w.relayTexts())["undo.md"] === "base\nB before bind\n", "B's draft to reach the relay");
  a.type(tabA, tabA.text().length, "A stays\n");
  await until(() => tabB.text() === "base\nB before bind\nA stays\n", "A's edit to reach B");
  const platform = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ...platform }), "editor")).toBe(true);
  expect(tabB.text()).toBe("base\nA stays\n");
  await until(async () => (await w.relayTexts())["undo.md"] === "base\nA stays\n", "only B's undo to reach the relay");
});
