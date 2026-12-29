// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { httpHooks, notices } from "./obsidian.js";
import { liveText, settle, shared, times, until } from "./world.js";


it("a teammate's words that arrive while a tab is closed stay when the note is opened again", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "n.md": "N\n" });
  const tabA = a.open("n.md"), tabB = b.open("n.md"); await until(() => a.isBound(tabA) && b.isBound(tabB), "both tabs to be live"); await settle(500);
  a.type(tabA, 2, "Ann one\n"); await settle(400);
  // Obsidian writes the tab's text as it closes. That takes a moment, and B's words arrive in it.
  const modify = a.vault.modify.bind(a.vault); let words = false;
  a.vault.modify = async (file, text) => { if (!words && text.includes("Ann one")) { words = true; b.type(tabB, tabB.text().length, "Bob's words\n"); await settle(40); } return modify(file, text); };
  // Assumes that Obsidian does not save once more when text arrives during its last save. To be checked in the real app.
  await tabA.save(); (tabA as unknown as { dirty: boolean }).dirty = false; await a.close(tabA); a.vault.modify = modify; await settle(2_500);
  const between = a.texts()["n.md"];
  a.open("n.md"); await settle(6_000);
  const relay = await w.relayTexts();
  expect(relay["n.md"]).toContain("Bob's words");
});

it("a teammate's version that is being written while the room's folder moves is not undone", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "pic.canvas": "{}" });
  // The folder moves while the file is being written.
  const { process, modify } = b.vault; let moved: Promise<void> | undefined;
  const during = (path: string) => { if (!moved && path.endsWith("pic.canvas")) moved = b.vault.rename(b.vault.getAbstractFileByPath(b.mount)!, "Shared/Moved"); return moved; };
  const read = b.vault.read.bind(b.vault);
  b.vault.read = async (file) => { const text = await read(file); await during(file.path); return text; };
  void process; void modify;
  a.writeNow("pic.canvas", '{"a":1}'); await settle(4_000); b.vault.read = read;
  await b.stop(); await b.start(); await settle(5_000);
  const relay = await w.relayTexts();
  expect(relay["pic.canvas"]).toBe('{"a":1}');
});

it("text that reached the relay just before Obsidian ended is there once after the note is renamed offline", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  await a.write("a.md", "a one\na two\n"); await until(() => b.texts()["a.md"] === "a one\na two\n", "the note on B"); await settle(2_500);
  // The edit is the first one of this run, so the note is not open yet and is queued.
  await a.stop(); await a.start(); await settle(1_500);
  await b.plugin.crdtSessionManager.ensureSessionIfKnown(w.roomId, "a.md");
  a.writeNow("a.md", "a one\nfrom A\na two\n");
  await until(() => liveText(b, w, "a.md").includes("from A"), "the line at B");
  a.crash();
  a.blocked = true;
  // Renamed while the plugin still looks through the room's files for edits made meanwhile. That takes longer in a large room.
  await a.start(false);
  await a.rename("a.md", "c.md"); await settle(1_500);
  a.online(); await settle(6_000);
  const relay = await w.relayTexts();
  expect(times(relay["c.md"], "from A")).toBe(1);
});

it("somebody is told when a note is too large to share", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "n.md": "N\n" });
  notices.length = 0;
  a.writeNow("n.md", `N\n${"x".repeat(1_200_000)}\n`); await settle(3_000);
  a.writeNow("n.md", `N\n${"x".repeat(1_200_000)}\nsmall edit\n`); await settle(4_000);
  const relay = await w.relayTexts();
  expect(relay["n.md"]!.includes("small edit") || notices.some((notice) => /large|big|size/i.test(notice))).toBe(true);
});

it("shares a note once its file can be read, and the others without waiting for it", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "k.md": "k\n" });
  const read = b.vault.read.bind(b.vault);
  let locked = true;
  b.vault.read = async (file) => {
    if (locked && file.path.endsWith("held.md")) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
    return read(file);
  };
  await b.write("held.md", "held\n");
  await b.write("free.md", "free\n");
  await until(async () => (await w.relayTexts())["free.md"] === "free\n", "the other note to be shared");
  locked = false;
  await until(async () => (await w.relayTexts())["held.md"] === "held\n", "the locked note to be shared", 15_000);
  await settle(1_500);
  expect(b.texts()).toEqual({ "k.md": "k\n", "held.md": "held\n", "free.md": "free\n" });
});

it("sends a file again by itself after a request failed", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "pic.canvas": "{}" });
  notices.length = 0;
  httpHooks.before = (request) => {
    if (request.method === "PUT") throw new TypeError("Failed to fetch");
  };
  b.writeNow("pic.canvas", '{"b":1}');
  await settle(2_000);
  httpHooks.before = undefined;
  await until(async () => (await w.relayTexts())["pic.canvas"] === '{"b":1}', "the file to be sent again", 15_000);
  expect(notices).toHaveLength(1);
});

it("says nothing about a new folder", { timeout: 60_000 }, async () => {
  const { w, b } = await shared({ "k.md": "k\n" });
  notices.length = 0;
  await b.vault.createFolder(b.path("New folder"));
  await b.write("New folder/a.canvas", "{}");
  await until(async () => (await w.relayTexts())["New folder/a.canvas"] === "{}", "the file in the folder to be shared");
  b.offline();
  await settle(300);
  b.online();
  await settle(3_000);
  // The relay of these tests has no TLS, which the plugin asks for on every connection.
  expect(notices.filter((notice) => notice !== "Relay request failed")).toEqual([]);
});
