// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { EditorState, Transaction, type Extension } from "@codemirror/state";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { everywhere, openLive, settle, shared, times, until } from "./world.js";
import { MarkdownView } from "./obsidian.js";

const T = { timeout: 90_000 };
const same = (texts: Record<string, string>) => [texts, texts, texts];

it("attaches and keeps typing when a reused tab loads its note by replacing editor state", T, async () => {
  const { w, b } = await shared({ "shared.md": "destination\n" });
  const source = await b.vault.create("source.md", "source\n");
  const destination = b.vault.getAbstractFileByPath(b.path("shared.md"))! as typeof source;
  const tab = new MarkdownView(b.app, source, "source\n");
  b.app.workspace.views.push(tab);
  b.app.workspace.trigger("file-open", source);
  const manager = b.plugin.crdtSessionManager;
  const ensure = manager.ensureSessionIfKnown.bind(manager);
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  manager.ensureSessionIfKnown = async (...args: unknown[]) => { await waiting; return ensure(...args); };
  const view = tab.editor.cm;
  try {
    tab.file = destination;
    b.app.workspace.trigger("file-open", destination);
    view.setState(EditorState.create({ doc: "destination\n", extensions: b.app.editorExtensions as Extension[] }));
    view.dispatch({ changes: { from: 12, insert: "draft\n" }, annotations: Transaction.userEvent.of("input.type") });
    b.app.workspace.trigger("layout-change");
  } finally {
    release();
  }
  await until(() => b.plugin.crdtEditorController.isAttached(view), "the replaced editor state to attach", 4_000);
  expect(tab.text()).toBe("destination\ndraft\n");
  await until(async () => (await w.relayTexts())["shared.md"] === "destination\ndraft\n", "the new draft to reach the relay");
});

it("reattaches a reset live tab without pushing its older opening text to the relay", T, async () => {
  const { w, a, b } = await shared({ "shared.md": "base\n" });
  const tabA = await openLive(a, "shared.md");
  const tabB = await openLive(b, "shared.md");
  a.type(tabA, 5, "teammate\n");
  await until(() => tabB.text() === "base\nteammate\n", "the teammate's text to reach the tab");
  b.type(tabB, tabB.text().length, "before reset\n");
  await until(async () => (await w.relayTexts())["shared.md"] === "base\nteammate\nbefore reset\n", "B's edit before reset to reach the relay");
  const view = tabB.editor.cm;
  view.setState(EditorState.create({ doc: "base\n", extensions: b.app.editorExtensions as Extension[] }));
  await until(() => tabB.text() === "base\nteammate\nbefore reset\n", "the reset tab to reflect current shared text", 4_000);
  const { runScopeHandlers } = await import("@codemirror/view");
  const platform = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ...platform }), "editor")).toBe(true);
  expect(tabB.text()).toBe("base\nteammate\n");
  b.type(tabB, tabB.text().length, "from B\n");
  await until(async () => (await w.relayTexts())["shared.md"] === "base\nteammate\nfrom B\n", "B's next edit to reach the relay");
});

it.each([false, true])("keeps typing after a same-tab switch that leaves equal editor text in place (autosave: %s)", T, async (autosave) => {
  const { w, b } = await shared({ "shared.md": "template\n" });
  const original = await b.vault.create("original.md", "template\n");
  const destination = b.vault.getAbstractFileByPath(b.path("shared.md"))! as typeof original;
  const tab = new MarkdownView(b.app, original, "template\n");
  b.app.workspace.views.push(tab);
  b.app.workspace.trigger("file-open", original);
  const view = tab.editor.cm;
  view.dispatch({ changes: { from: 9, insert: "x" }, annotations: Transaction.userEvent.of("input.type") });
  view.dispatch({ changes: { from: 9, to: 10 }, annotations: Transaction.userEvent.of("delete.backward") });
  await tab.save();

  const manager = b.plugin.crdtSessionManager;
  const ensure = manager.ensureSessionIfKnown.bind(manager);
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  manager.ensureSessionIfKnown = async (...args: unknown[]) => { await waiting; return ensure(...args); };
  try {
    tab.file = destination;
    b.app.workspace.trigger("file-open", destination);
    view.dispatch({ selection: { anchor: 9 } });
    view.dispatch({ changes: { from: 9, insert: "new draft\n" }, annotations: Transaction.userEvent.of("input.type") });
    if (autosave) {
      await tab.save();
      await until(async () => (await w.relayTexts())["shared.md"] === "template\nnew draft\n", "the autosave to reach the relay before attachment");
    }
  } finally {
    release();
  }
  await until(() => b.plugin.crdtEditorController.isAttached(view), "the destination to attach");
  expect(tab.text()).toBe("template\nnew draft\n");
  await until(async () => (await w.relayTexts())["shared.md"] === "template\nnew draft\n", "the draft to reach the relay");
  if (autosave) {
    const { runScopeHandlers } = await import("@codemirror/view");
    const platform = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
    expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ...platform }), "editor")).toBe(true);
    expect(tab.text()).toBe("template\n");
  }
});

it("keeps a teammate's edit when the same tab finishes loading an older disk revision", T, async () => {
  const { w, a, b } = await shared({ "shared.md": "template\n" });
  const original = await b.vault.create("original.md", "another note\n");
  const destination = b.vault.getAbstractFileByPath(b.path("shared.md"))! as typeof original;
  const tab = new MarkdownView(b.app, original, "another note\n");
  b.app.workspace.views.push(tab);
  b.app.workspace.trigger("file-open", original);
  const view = tab.editor.cm;
  const manager = b.plugin.crdtSessionManager;
  const ensure = manager.ensureSessionIfKnown.bind(manager);
  let opened = false;
  manager.ensureSessionIfKnown = async (...args: unknown[]) => {
    const session = await ensure(...args);
    opened = true;
    return session;
  };

  const loaded = b.texts()["shared.md"]!;
  tab.file = destination;
  b.app.workspace.trigger("file-open", destination);
  await until(() => opened, "the destination session to open before the host load completes");
  const teammate = await openLive(a, "shared.md");
  a.type(teammate, loaded.length, "teammate\n");
  await until(async () => (await w.relayTexts())["shared.md"] === "template\nteammate\n", "the relay to accept the teammate's edit");
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: loaded }, annotations: Transaction.addToHistory.of(false) });

  await until(() => b.plugin.crdtEditorController.isAttached(view), "the destination to attach");
  await settle(2_500);
  expect(tab.text()).toBe("template\nteammate\n");
  expect(await w.relayTexts()).toEqual({ "shared.md": "template\nteammate\n" });
});

it("keeps a private draft out of a shared note while the same tab changes files", T, async () => {
  const { w, b } = await shared({ "shared.md": "template\n" });
  const privateFile = await b.vault.create("private.md", "template\n");
  const sharedFile = b.vault.getAbstractFileByPath(b.path("shared.md"))!;
  const tab = new MarkdownView(b.app, privateFile, "template\n");
  b.app.workspace.views.push(tab);
  b.app.workspace.trigger("file-open", privateFile);
  tab.editor.cm.dispatch({
    changes: { from: tab.text().length, insert: "private draft\n" },
    annotations: Transaction.userEvent.of("input.type")
  });
  await tab.save();
  // Obsidian can report the destination file before it replaces the editor's document.
  tab.file = sharedFile as typeof privateFile;
  b.app.workspace.trigger("file-open", sharedFile);
  await settle(300);
  expect(tab.text()).toBe("template\nprivate draft\n");
  tab.editor.cm.dispatch({ changes: { from: 0, to: tab.text().length, insert: "template\n" } });
  await until(() => b.plugin.crdtEditorController.isAttached(tab.editor.cm), "the shared tab to attach");
  expect.soft(tab.text()).toBe("template\n");
  await settle(2_500);
  expect(await everywhere(w)).toEqual(same({ "shared.md": "template\n" }));
  expect(b.vault.text("private.md")).toBe("template\nprivate draft\n");
});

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

it.each(["n.md", "x.md"])("renames a note again after the relay never got its first rename, now to %s", T, async (last) => {
  const { w, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  // The connection is lost with the request on its way.
  const socket = (b.plugin.syncSocket as any).socket;
  const send = socket.send.bind(socket);
  let dropped = false;
  socket.send = (data: unknown, ...rest: unknown[]) => {
    if (typeof data === "string" && data.includes('"crdt_rename"')) dropped = true;
    else send(data, ...rest);
  };
  await b.rename("n.md", "m.md");
  await until(() => dropped, "B to send the rename");
  b.offline(); await settle(100);
  await b.rename("m.md", last); await settle(400);
  b.online();
  const wanted = { "k.md": "k\n", [last]: "one\n" };
  await until(async () => (await everywhere(w)).every((texts) => texts[last] === "one\n" && Object.keys(texts).length === 2), "the last name to reach everyone");
  await settle(1_000);
  expect(await everywhere(w)).toEqual(same(wanted));
  // It is still the shared note, so edits go on arriving.
  b.writeNow(last, "one\ntwo\n");
  await until(async () => (await everywhere(w)).every((texts) => texts[last] === "one\ntwo\n"), "a later edit to reach everyone");
  expect(Object.keys(await w.relayTexts()).sort()).toEqual(Object.keys(wanted).sort());
});
