// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { notices } from "./obsidian.js";
import { addRule, everywhere, NO_WRITE, openLive, settle, shared, until } from "./world.js";

const T = { timeout: 90_000 };
const copies = (texts: Record<string, string>) => Object.entries(texts).filter(([path]) => path.includes("conflict")).map(([, text]) => text);

it("keeps typing during the move that applies a teammate's delete", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  const tab = await openLive(b, "n.md");
  const adapter = b.plugin.vaultAdapter;
  const recover = adapter.recoverFile.bind(adapter);
  let typed = false;
  adapter.recoverFile = async (path: string, ...args: unknown[]) => {
    if (!typed && path === b.path("n.md")) {
      expect(b.plugin.crdtEditorController.isAttached(tab.editor.cm)).toBe(false);
      typed = true;
      b.type(tab, 4, "during move\n");
    }
    return recover(path, ...args);
  };
  await a.remove("n.md");
  await until(() => typed && b.texts()["n.md"] === undefined, "the delete to move the open file");
  await settle(2_500);
  expect(await w.relayTexts()).toEqual({ "k.md": "k\n" });
  expect(copies(b.texts())).toContain("one\nduring move\n");
});

it("does not use text seen in a different note to allow deletion after a name is reused", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\ntwo\n", "x.md": "one\n", "k.md": "k\n" });
  const originalN = w.relay.testRepo.getFile(w.roomId, "n.md");
  const originalX = w.relay.testRepo.getFile(w.roomId, "x.md");
  expect(originalN.id).not.toBe(originalX.id);
  const tab = await openLive(a, "x.md");
  const socket = b.plugin.syncSocket;
  const receive = socket.handleMessage.bind(socket);
  let received = false;
  socket.handleMessage = async (raw: string) => {
    const frame = JSON.parse(raw);
    if (frame.relativePath === "x.md" && ["remote_file_change", "remote_crdt_update", "crdt_sync_step2"].includes(frame.type)) {
      received ||= frame.type === "remote_crdt_update";
      return;
    }
    return receive(raw);
  };
  a.type(tab, 4, "two\n");
  await until(() => received, "relay to accept the unseen edit");
  expect(b.texts()["x.md"]).toBe("one\n");
  await b.rename("n.md", "m.md");
  await b.rename("x.md", "n.md");
  await b.remove("n.md");
  await settle(1_500);
  socket.handleMessage = receive;
  await until(() => w.relay.testRepo.getFile(w.roomId, "m.md")?.id === originalN.id, "the first note to move");
  const kept = w.relay.testRepo.getFile(w.roomId, "x.md");
  expect(kept.id).toBe(originalX.id);
  expect(kept.deleted_at).toBeNull();
  const want = { "k.md": "k\n", "m.md": "one\ntwo\n", "x.md": "one\ntwo\n" };
  await until(async () => (await everywhere(w)).every(texts =>
    Object.keys(texts).length === Object.keys(want).length &&
    Object.entries(want).every(([name, content]) => texts[name] === content)), "both disks and the relay to converge");
  expect(await everywhere(w)).toEqual(Array(3).fill(want));
});

it("keeps a legacy delete queued when the renamed note is hidden by read permissions", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  const id = w.relay.testRepo.getFile(w.roomId, "n.md").id;
  const socket = b.plugin.syncSocket;
  socket.supportsGuardedRenames = () => false;
  const receive = socket.handleMessage.bind(socket);
  let lost = false;
  socket.handleMessage = async (raw: string) => {
    if (!lost && JSON.parse(raw).type === "crdt_renamed") { lost = true; b.offline(); return; }
    return receive(raw);
  };
  await b.rename("n.md", "m.md");
  await until(() => lost && a.texts()["m.md"] === "one\n", "the move to land without its reply");
  await b.remove("m.md");
  await until(() => b.room.pendingCrdtOperations?.some(op => op.deleteAfterAck) === true, "the delete to be queued");
  await addRule(w, { effect: "deny", permissions: ["file:read"], pathPattern: "m.md" });
  b.online();
  const manager = b.plugin.crdtSessionManager;
  await until(() => b.plugin.syncState === "connected" && !manager.isNameShared(w.roomId, "m.md"), "the filtered snapshot");
  await settle(1_000);
  expect(w.relay.testRepo.getFile(w.roomId, "m.md").id).toBe(id);
  expect((await w.relayTexts())["m.md"]).toBe("one\n");
  expect(b.room.pendingCrdtOperations?.some(op => op.deleteAfterAck)).toBe(true);
});

it("syncs a replacement after the relay deleted the note in a legacy rename with a lost reply", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n", "x.md": "replacement\n" });
  const original = w.relay.testRepo.getFile(w.roomId, "n.md");
  const replacement = w.relay.testRepo.getFile(w.roomId, "x.md");
  const socket = b.plugin.syncSocket;
  socket.supportsGuardedRenames = () => false;
  const receive = socket.handleMessage.bind(socket);
  let lost = false;
  socket.handleMessage = async (raw: string) => {
    if (!lost && JSON.parse(raw).type === "crdt_renamed") { lost = true; b.offline(); return; }
    return receive(raw);
  };
  await b.rename("n.md", "m.md");
  await until(() => lost && a.texts()["m.md"] === "one\n", "A to receive the rename without a reply to B");
  await b.remove("m.md");
  await until(() => b.room.pendingCrdtOperations?.some(op => op.deleteAfterAck) === true, "B to queue the delete");
  await a.remove("m.md");
  await until(() => {
    const file = w.relay.testRepo.getFile(w.roomId, "m.md");
    return file?.id === original.id && Boolean(file.deleted_at);
  }, "the original to be deleted");
  await a.rename("x.md", "m.md");
  await until(() => w.relay.testRepo.getFile(w.roomId, "m.md")?.id === replacement.id, "A's replacement to reach the relay");
  b.online();
  await until(() => b.texts()["m.md"] === "replacement\n" && !b.texts()["x.md"], "B to receive the replacement", 8_000);
  expect(w.relay.testRepo.getFile(w.roomId, "m.md").id).toBe(replacement.id);
  expect(b.room.pendingCrdtOperations ?? []).toEqual([]);
});

it("keeps what was typed just before a teammate's delete arrives", T, async () => {
  const { a, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  const tab = await openLive(b, "n.md");
  const socket = b.plugin.syncSocket, real = socket.handleMessage.bind(socket); let typed = false;
  socket.handleMessage = async (raw: string) => { if (!typed && raw.includes('"remote_file_delete"')) { typed = true; b.type(tab, 4, "just typed\n"); } return real(raw); };
  await a.remove("n.md"); await until(() => typed, "the delete"); await settle(4_000);
  expect(copies(b.texts()).join()).toContain("just typed");
});

it("keeps what a viewer typed when a teammate deletes the note", T, async () => {
  const { a, b } = await shared({ "n.md": "one\n", "k.md": "k\n" }, { preset: "reader" });
  const tab = b.open("n.md"); await settle(1_500);
  b.type(tab, 4, "viewer text\n"); await settle(100); await a.remove("n.md"); await settle(5_000);
  expect(JSON.stringify(b.texts())).toContain("viewer text");
});

it("does not share a deleted file again when it was held while the room was added again", T, async () => {
  const { w, a, b } = await shared({ "a.md": "a\n", "k.md": "k\n" });
  await b.plugin.unmountRoom(w.roomId); await a.remove("a.md");
  await until(async () => Object.keys(await w.relayTexts()).join() === "k.md", "the delete");
  const remove = b.vault.delete.bind(b.vault); let held = true;
  b.vault.delete = async (file: any) => { if (held) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return remove(file); };
  b.vault.failWrites.add(b.path("a.md"));
  await b.mountRoom(); await settle(3_000); held = false; b.vault.failWrites.clear(); await settle(4_000);
  expect(Object.keys(await w.relayTexts())).toEqual(["k.md"]);
});

for (const [name, live, gap] of [["n.canvas", true, 0], ["n.canvas", true, 310], ["n.canvas", true, 330], ["n.md", false, 315], ["n.md", true, 0], ["n.md", true, 315]] as const)
  it(`shares ${name} when it is deleted and made again ${gap} ms later (live editing ${live})`, T, async () => {
    const { w, b } = await shared({ [name]: "old\n", "k.md": "k\n" }, { crdtEnabled: live });
    await b.remove(name); await settle(gap); await b.write(name, "new\n"); await settle(4_000);
    const want = { [name]: "new\n", "k.md": "k\n" };
    expect(await everywhere(w)).toEqual([want, want, want]);
  });

it("keeps one copy of each unshared edit when the room becomes view-only", T, async () => {
  const { w, b } = await shared({ "n.canvas": "old\n", "n.md": "old\n" });
  b.offline(); await settle(300); await b.write("n.canvas", "mine\n"); await b.write("n.md", "mine\n"); await settle(1_000);
  await addRule(w, NO_WRITE); b.online(); await settle(6_000);
  expect(copies(b.texts())).toEqual(["mine\n", "mine\n"]);
  expect(b.texts()).toMatchObject({ "n.canvas": "old\n", "n.md": "old\n" });
});

for (const name of ["n.md", "n.canvas"]) it(`goes on syncing ${name} when the user may not rename it`, T, async () => {
  const { w, a, b } = await shared({ [name]: "one\n", "k.md": "k\n" });
  await addRule(w, { effect: "deny", permissions: ["file:delete"] }); await b.plugin.refreshRooms({ notify: false }); await settle(1_500); notices.length = 0;
  await b.rename(name, `new-${name}`); await settle(3_000); b.writeNow(`new-${name}`, "one\nB\n"); await settle(2_500);
  a.writeNow(name, "one\nA\n"); await settle(4_000);
  const want = { [name]: "one\nA\n", [`new-${name}`]: "one\nB\n", "k.md": "k\n" };
  expect(await everywhere(w)).toEqual([want, want, want]);
  expect(notices.length).toBeGreaterThan(0);
  expect(b.room.pendingCrdtOperations ?? []).toEqual([]);
});

it("brings the shared note back when it was renamed offline and the room is view-only by now", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  b.offline(); await settle(300); await b.rename("n.md", "x.md"); await settle(500);
  await addRule(w, NO_WRITE); b.online(); await settle(6_000);
  const want = { "n.md": "one\n", "k.md": "k\n" };
  expect([await w.relayTexts(), a.texts()]).toEqual([want, want]);
  expect(b.texts()).toMatchObject(want);
});

it.each([[false, false], [true, false], [true, true]])(
  "keeps a teammate’s first edit when B still sees an empty note (materialized: %s, hash reported during delete: %s)",
  T, async (materialized, reportWhileRecording) => {
  const { w, a, b } = await shared({ "new.md": "" });
  const note = "new.md";
  const firstText = "A's first line\n";
  const tab = await openLive(a, note);
  const original = w.relay.testRepo.getFile(w.roomId, note);
  const socket = b.plugin.syncSocket;
  const receive = socket.handleMessage.bind(socket);
  let deliveredToSocket = false;
  socket.handleMessage = async (raw: string) => {
    const frame = JSON.parse(raw);
    if (frame.relativePath === note) {
      if (frame.type === "remote_crdt_update") { deliveredToSocket = true; return; }
      if (frame.type === "crdt_sync_step2" || frame.type === "remote_file_change") return;
    }
    return receive(raw);
  };
  a.type(tab, 0, firstText);
  await until(() => deliveredToSocket, "relay to accept A's edit");
  if (materialized) await until(async () => (await w.relayTexts())[note] === firstText, "relay to materialize A's edit");
  expect(b.texts()[note]).toBe("");
  if (reportWhileRecording) {
    const journal = b.plugin.crdtOperationJournal;
    const record = journal.recordDelete.bind(journal);
    journal.recordDelete = async (roomId: string, path: string) => {
      const result = await record(roomId, path);
      b.room.files[note]!.sharedSha256 = createHash("sha256").update(firstText).digest("hex");
      return result;
    };
  }
  await b.remove(note);
  await settle(1_000);
  socket.handleMessage = receive;
  await until(async () => (await w.relayTexts())[note] === firstText && b.texts()[note] === firstText, "B to recover the teammate’s note", 8_000);
  expect(w.relay.testRepo.getFile(w.roomId, note).id).toBe(original.id);
  expect(a.vault.trash).toEqual([]);
});

it.each(["mine", "a teammate's"])("deletes a note whose tab closed just before, with %s text that the file lacks", T, async (whose) => {
  const { w, a, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  const tab = await openLive(b, "n.md");
  notices.length = 0;
  if (whose === "mine") b.type(tab, 4, "two\n");
  else {
    a.type(await openLive(a, "n.md"), 4, "two\n");
    await until(() => tab.text() === "one\ntwo\n", "A's text to reach B's tab");
  }
  await settle(150);
  // Closes the tab without saving it, then deletes the file.
  await b.remove("n.md");
  await until(async () => !("n.md" in await w.relayTexts()), "the delete to reach the relay");
  await settle(1_500);
  expect(b.texts()).not.toHaveProperty("n.md");
  expect(notices).toEqual([]);
});

it("deletes a note that is tracked without an identity after live edits, but not over text it never showed", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n", "m.md": "one\n", "k.md": "k\n" });
  for (const path of ["n.md", "m.md"]) {
    a.type(await openLive(a, path), 4, "two\n");
    await until(() => b.texts()[path] === "one\ntwo\n", `A's text in ${path} on B`);
  }
  await until(async () => (await w.relayTexts())["m.md"] === "one\ntwo\n", "the relay to save the text");
  await settle(1_500);
  b.offline(); await settle(300);
  for (const path of ["n.md", "m.md"]) delete b.room.files[path]!.fileIdentity;
  await b.remove("n.md"); await b.remove("m.md");
  const tab = a.view("m.md")!;
  a.type(tab, tab.text().length, "new\n");
  await settle(3_000);
  b.online();
  await until(async () => !("n.md" in await w.relayTexts()), "the delete to reach the relay");
  await until(() => b.texts()["m.md"] === "one\ntwo\nnew\n", "the changed note to come back");
  expect(await everywhere(w)).toEqual(Array(3).fill({ "k.md": "k\n", "m.md": "one\ntwo\nnew\n" }));
});

it("keeps what was typed in a tab that still waits for its document when a teammate deletes the note", T, async () => {
  const { a, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  const manager = b.plugin.crdtSessionManager;
  const ensure = manager.ensureSessionIfKnown.bind(manager);
  let open!: () => void;
  const waiting = new Promise<void>((resolve) => { open = resolve; });
  manager.ensureSessionIfKnown = async (...args: unknown[]) => { await waiting; return ensure(...args); };
  const tab = b.open("n.md"); await settle(300);
  b.type(tab, 4, "typed\n"); await settle(100);
  await a.remove("n.md");
  await until(() => !("n.md" in b.texts()), "the delete to reach B");
  open(); await settle(1_000);
  expect(copies(b.texts())).toEqual(["one\ntyped\n"]);
});

it.each(["its file", "its tab"])("deletes a note that was edited in %s and renamed just before", T, async (where) => {
  const { w, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  notices.length = 0;
  if (where === "its tab") b.type(await openLive(b, "n.md"), 4, "two\n");
  else b.writeNow("n.md", "one\ntwo\n");
  await until(async () => (await w.relayTexts())["n.md"] === "one\ntwo\n", "the edit to reach the relay");
  // The relay has not confirmed the rename yet.
  await b.rename("n.md", "m.md"); await b.remove("m.md");
  await until(async () => Object.keys(await w.relayTexts()).join() === "k.md", "the delete to reach the relay");
  await settle(1_500);
  expect(await everywhere(w)).toEqual(Array(3).fill({ "k.md": "k\n" }));
  expect(notices).toEqual([]);
});

it("keeps a renamed and deleted note with a teammate's text that this device never got", T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  const tab = await openLive(a, "n.md");
  b.offline(); await settle(100);
  a.type(tab, 4, "unseen\n");
  await until(async () => (await w.relayTexts())["n.md"] === "one\nunseen\n", "A's text to reach the relay");
  await b.rename("n.md", "m.md"); await b.remove("m.md"); await settle(100);
  b.online();
  await until(() => b.texts()["n.md"] === "one\nunseen\n", "the note to come back");
  expect(await everywhere(w)).toEqual(Array(3).fill({ "k.md": "k\n", "n.md": "one\nunseen\n" }));
});

it("deletes a note that just got the name of another one that was renamed", T, async () => {
  const { w, b } = await shared({ "n.md": "one\n", "x.md": "ex\n", "k.md": "k\n" });
  notices.length = 0;
  b.writeNow("x.md", "ex\ntwo\n");
  await until(async () => (await w.relayTexts())["x.md"] === "ex\ntwo\n", "the edit to reach the relay");
  await b.rename("n.md", "m.md"); await b.rename("x.md", "n.md"); await b.remove("n.md");
  const wanted = { "k.md": "k\n", "m.md": "one\n" };
  await until(async () => Object.keys(await w.relayTexts()).sort().join() === "k.md,m.md", "the rename and the delete to reach the relay");
  await settle(1_500);
  expect(await everywhere(w)).toEqual(Array(3).fill(wanted));
  expect(notices).toEqual([]);
});
