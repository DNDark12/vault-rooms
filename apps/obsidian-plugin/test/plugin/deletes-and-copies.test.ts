// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { notices } from "./obsidian.js";
import { addRule, everywhere, NO_WRITE, openLive, settle, shared, until } from "./world.js";

const T = { timeout: 90_000 };
const copies = (texts: Record<string, string>) => Object.entries(texts).filter(([path]) => path.includes("conflict")).map(([, text]) => text);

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
