// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DataAdapter } from "obsidian";
import { createEmbeddedRelayApp } from "../src/embeddedRelayApp.js";
import { openObsidianSqlJsDb } from "../src/obsidianSqlJsDb.js";
import {
  BASE, FakeDataAdapter, MOUNT, NOTE, replaceNote, settle, sharedNote, sharedNoteClosedOnB, vaultPath, waitFor, withoutFileIdentities, withoutRenameChecks,
  type Device, type TestRelay
} from "./crdtTwoClientWorld.js";

type Send = (message: { type: string; relativePath?: string }) => boolean | void;
const depsOf = (device: Device) => (device.crdt as unknown as { deps: { send: Send } }).deps;

/** Types a line every `everyMs` in this device's editor, across the rename. Stops early if the note is closed, as
 *  Obsidian does when its file goes away. Returns the lines. */
async function typeThrough(device: Device, lines: number, everyMs: number, meanwhile: () => Promise<void>): Promise<string[]> {
  const typed: string[] = [];
  const done = () => typed.length === lines || (typed.length > 0 && !device.editorBound());
  const timer = setInterval(() => {
    if (done()) return;
    typed.push(`line ${typed.length}`);
    device.type(`${typed.at(-1)}\n`);
  }, everyMs);
  try {
    await settle(300);
    await meanwhile();
    await waitFor(done, "every line to be typed", 10_000);
  } finally {
    clearInterval(timer);
  }
  return typed;
}

/** Every line is somewhere: in the shared note, or in a conflict copy on the device. Never twice in the note. */
async function expectNothingLost(a: Device, b: Device, path: string, lines: string[]): Promise<void> {
  const shared = (await a.serverTextAt(path)).split("\n");
  const copies = b.conflictCopies().join("\n").split("\n");
  expect(lines.filter((line) => !shared.includes(line) && !copies.includes(line))).toEqual([]);
  expect(lines.filter((line) => shared.filter((other) => other === line).length > 1)).toEqual([]);
}

/** The plugin's own relay with a vault that takes a while to save, as a desktop vault does. */
async function startEmbeddedRelay(): Promise<TestRelay> {
  const wasm = readFileSync(join(dirname(createRequire(import.meta.url).resolve("sql.js/dist/sql-wasm-browser.js")), "sql-wasm-browser.wasm"));
  const adapter = new FakeDataAdapter();
  const save = adapter.writeBinary.bind(adapter);
  adapter.writeBinary = async (path, data) => {
    await settle(30);
    await save(path, data);
  };
  const db = await openObsidianSqlJsDb(adapter as unknown as DataAdapter, "vault-rooms/server.sqlite", {
    wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer
  });
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address() as { port: number };
      probe.close(() => resolve(address.port));
    });
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await createEmbeddedRelayApp(db, { publicUrl: baseUrl });
  await app.listen({ host: "127.0.0.1", port });
  return {
    baseUrl,
    bootstrapPin: app.bootstrapPin,
    inject: async ({ method, url, headers, payload }) => {
      const response = await fetch(`${baseUrl}${url}`, {
        method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload)
      });
      const body: unknown = await response.json();
      return { statusCode: response.status, json: () => body };
    },
    close: () => app.close()
  };
}

describe("CRDT two-client: a rename while text is on its way", () => {
  let restoreIdentities: (() => void) | undefined;
  afterEach(() => {
    restoreIdentities?.();
    restoreIdentities = undefined;
  });

  it.each([true, false])("follows the rename of a note whose name was used before (relay sends identities: %s)", { timeout: 30_000 }, async (identities) => {
    if (!identities) restoreIdentities = withoutFileIdentities();
    const { a, b } = await sharedNote();
    b.socket.disconnect();
    await replaceNote(a);
    b.connect();
    await waitFor(() => b.vault.files.get(vaultPath) === "replacement\n", "B to receive the replacement");
    await settle(500);
    await a.deleteNote(NOTE);
    await waitFor(() => !b.vault.files.has(vaultPath), "B to delete the replacement");
    await b.crdt.forgetLocalDelete(b.room.roomId, NOTE);
    await a.createNote(NOTE, "third\n");
    await waitFor(() => b.vault.files.get(vaultPath) === "third\n", "B to receive the third note");
    await settle(2_000);
    await b.openEditor();
    await waitFor(() => b.editorBound(), "B's editor to be live");
    await settle(300);

    // Without identities the replacement above already left a copy of the first note.
    const copies = b.conflictCopies();
    const typed = await typeThrough(b, 20, 40, async () => {
      await a.vault.rename(vaultPath, `${MOUNT}/fourth.md`);
      await a.crdt.renameSession(a.room.roomId, NOTE, "fourth.md");
    });
    const expected = `third\n${typed.join("\n")}\n`;
    await waitFor(async () => (await a.serverTextAt("fourth.md")) === expected, "relay to receive every line");
    expect(b.editorText()).toBe(expected);
    expect(b.conflictCopies()).toEqual(copies);
    expect(await a.serverPaths()).not.toContain(NOTE);
  });

  it("does not rename a note that took the name while an earlier attempt was lost", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    b.controller.unbindAll();
    await settle(1_500);
    b.socket.disconnect();
    await settle(100);
    b.saveClosedNote(`${BASE}B offline\n`);
    await settle(200);
    await b.recordOfflineRename(NOTE, "mine.md");
    b.markFirstOperationAttempted();
    // The relay gives the new note the file ID of the deleted one.
    await a.deleteNote(NOTE);
    delete a.room.files[NOTE];
    await a.createNote(NOTE, "second\n");
    await waitFor(async () => (await a.serverText()) === "second\n", "relay to hold the new note");
    b.connect();
    await waitFor(async () => (await a.serverPaths()).includes("mine.md"), "relay to receive the renamed note");
    await waitFor(async () => (await a.serverTextAt("mine.md")) === `${BASE}B offline\n`, "relay to materialize the renamed note");
    await waitFor(() => b.vault.files.get(vaultPath) === "second\n", "B to receive the new note");
    expect(await a.serverText()).toBe("second\n");
    expect(b.pendingOperationIds()).toEqual([]);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("keeps the text of a note renamed offline when both its old and its new name are taken", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    b.controller.unbindAll();
    await settle(1_500);
    b.socket.disconnect();
    await settle(100);
    await a.deleteNote(NOTE);
    delete a.room.files[NOTE];
    await a.createNote(NOTE, "second\n");
    await a.createNote("mine.md", "theirs\n");
    await waitFor(async () => (await a.serverTextAt("mine.md")) === "theirs\n", "relay to hold both notes");
    // A slow disk, so that a snapshot can arrive while the note opens under the name the relay gave it.
    const store = (b.crdt as unknown as { deps: { docStore: { loadDocument: (...args: unknown[]) => Promise<unknown> } } }).deps.docStore;
    const load = store.loadDocument.bind(store);
    store.loadDocument = async (...args) => {
      await settle(60);
      return load(...args);
    };
    await b.recordOfflineRename(NOTE, "mine.md");
    b.connect();
    await waitFor(async () => (await a.serverPaths()).length === 3, "relay to receive the renamed note");
    await settle(4_000);
    const texts = await Promise.all((await a.serverPaths()).map((path) => a.serverTextAt(path)));
    expect(texts.sort()).toEqual([BASE, "second\n", "theirs\n"].sort());
    expect([...b.vault.files.values()].sort()).toEqual(texts.sort());
    expect(b.pendingOperationIds()).toEqual([]);
  });

  it("does not mix a deleted note's saved document into the note that takes its name", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    await a.createNote("moved.md", "old note\n");
    await waitFor(() => first.vault.files.get(`${MOUNT}/moved.md`) === "old note\n", "B to receive the first note");
    await (await first.crdt.ensureSession(first.room.roomId, "moved.md")).initialSync;
    await settle(1_500);
    first.socket.disconnect();
    await a.createNote("fresh.md", "fresh one\n");
    await waitFor(async () => (await a.serverTextAt("fresh.md")) === "fresh one\n", "relay to hold the second note");
    const b = await first.restart();
    await b.scanLocalEdits();
    b.connect();
    await waitFor(() => b.vault.files.get(`${MOUNT}/fresh.md`) === "fresh one\n", "B to download the second note");
    await a.deleteNote("moved.md");
    await waitFor(() => !b.vault.files.has(`${MOUNT}/moved.md`), "B to delete the first note");
    await a.vault.rename(`${MOUNT}/fresh.md`, `${MOUNT}/moved.md`);
    await a.crdt.renameSession(a.room.roomId, "fresh.md", "moved.md");
    await waitFor(() => b.vault.files.get(`${MOUNT}/moved.md`) === "fresh one\n", "B to follow the rename");
    await settle(500);
    b.vault.files.set(`${MOUNT}/moved.md`, "fresh one\nB edit\n");
    await (await b.crdt.ensureSession(b.room.roomId, "moved.md")).initialSync;
    await waitFor(async () => (await a.serverTextAt("moved.md")).includes("B edit"), "relay to receive B's edit");
    await settle(1_500);
    expect(await a.serverTextAt("moved.md")).toBe("fresh one\nB edit\n");
    expect(b.vault.files.get(`${MOUNT}/moved.md`)).toBe("fresh one\nB edit\n");
  });

  for (const change of ["deletes", "deletes and replaces", "renames and replaces"] as const) {
    for (const edited of [false, true]) {
      it(`goes on with a note renamed offline when a teammate ${change} it meanwhile (edited too: ${edited})`, { timeout: 30_000 }, async () => {
        const { a, b } = await sharedNote();
        b.controller.unbindAll();
        await settle(1_500);
        b.socket.disconnect();
        await settle(100);
        if (change === "renames and replaces") await a.renameNote("moved.md");
        else {
          await a.deleteNote(NOTE);
          delete a.room.files[NOTE];
        }
        if (change !== "deletes") await a.createNote(NOTE, "second\n");
        await settle(1_200);
        if (edited) {
          b.saveClosedNote(`${BASE}B offline\n`);
          await settle(200);
        }
        await b.recordOfflineRename(NOTE, "mine.md");
        b.connect();
        // Without text of its own, the note keeps the name that the teammate gave it.
        const isFollowed = change === "renames and replaces" && !edited;
        if (!isFollowed) await waitFor(async () => (await a.serverPaths()).includes("mine.md"), "relay to receive the renamed note");
        await b.recordOfflineCreate("new.md", "new\n");
        await waitFor(async () => (await a.serverPaths()).includes("new.md"), "the queue to go on");
        if (change !== "deletes") await waitFor(() => b.vault.files.get(vaultPath) === "second\n", "B to receive the note that took the name");
        const mine = `${BASE}${edited ? "B offline\n" : ""}`;
        if (!isFollowed) await waitFor(async () => (await a.serverTextAt("mine.md")) === mine, "relay to materialize the renamed note");
        await settle(1_000);
        if (isFollowed) {
          expect((await a.serverPaths()).sort()).toEqual(["moved.md", "new.md", NOTE].sort());
          expect(b.vault.files.has(`${MOUNT}/mine.md`)).toBe(false);
          expect(b.vault.files.get(`${MOUNT}/moved.md`)).toBe(BASE);
        } else {
          expect(await a.serverTextAt("mine.md")).toBe(mine);
          expect(b.vault.files.get(`${MOUNT}/mine.md`)).toBe(mine);
        }
        if (change !== "deletes") expect(await a.serverText()).toBe("second\n");
        if (change === "renames and replaces") expect(await a.serverTextAt("moved.md")).toBe(BASE);
        expect(b.pendingOperationIds()).toEqual([]);
        expect(b.conflictCopies()).toEqual([]);
      });
    }
  }

  it.each([false, true])("does not rename a note that takes the name while the queued rename is on its way (edited too: %s)", { timeout: 30_000 }, async (edited) => {
    const { a, b } = await sharedNote();
    b.controller.unbindAll();
    await settle(1_500);
    b.socket.disconnect();
    await settle(100);
    if (edited) {
      b.saveClosedNote(`${BASE}B offline\n`);
      await settle(200);
    }
    await b.recordOfflineRename(NOTE, "mine.md");
    const deps = depsOf(b);
    const send = deps.send;
    let replaced: Promise<void> | undefined;
    // B's snapshot still had the first note under this name. The relay replaces it before the rename arrives.
    deps.send = (message) => {
      if (message.type !== "crdt_rename" || replaced) return send(message);
      replaced = replaceNote(a).then(() => { send(message); });
      return true;
    };
    b.connect();
    const mine = `${BASE}${edited ? "B offline\n" : ""}`;
    if (edited) await waitFor(async () => (await a.serverPaths()).includes("mine.md") && (await a.serverTextAt("mine.md")) === mine, "relay to receive the renamed note");
    await waitFor(() => b.vault.files.get(vaultPath) === "replacement\n", "B to receive the replacement");
    await settle(1_000);
    expect(replaced).toBeDefined();
    expect(await a.serverText()).toBe("replacement\n");
    expect(await a.serverTextAt("moved.md")).toBe(BASE);
    expect(Object.fromEntries(b.vault.files)).toEqual({ [vaultPath]: "replacement\n", [`${MOUNT}/moved.md`]: BASE, ...(edited ? { [`${MOUNT}/mine.md`]: mine } : {}) });
    expect((await a.serverPaths()).sort()).toEqual(["moved.md", NOTE, ...(edited ? ["mine.md"] : [])].sort());
    expect(b.pendingOperationIds()).toEqual([]);
  });

  it.each([
    ["sends no identities", withoutFileIdentities],
    ["does not check them", withoutRenameChecks]
  ] as const)("keeps an offline rename waiting on a relay that %s", { timeout: 30_000 }, async (_relay, asOlderRelay) => {
    restoreIdentities = asOlderRelay();
    const { a, b } = await sharedNoteClosedOnB();
    await settle(1_500);
    b.socket.disconnect();
    await settle(100);
    await b.recordOfflineRename(NOTE, "mine.md");
    await b.recordOfflineCreate("new.md", "new\n");
    const deps = depsOf(b);
    const send = deps.send;
    let replaced: Promise<void> | undefined;
    // B's snapshot still had the first note under this name. The relay replaces it before a rename could arrive.
    deps.send = (message) => {
      if (message.type !== "crdt_rename" || replaced) return send(message);
      replaced = replaceNote(a).then(() => { send(message); });
      return true;
    };
    b.connect();
    await waitFor(async () => (await a.serverPaths()).includes("new.md"), "the queue to go on");
    await settle(1_500);
    expect(replaced).toBeUndefined();
    expect((await a.serverPaths()).sort()).toEqual(["new.md", NOTE]);
    expect(await a.serverText()).toBe(BASE);
    expect(b.vault.files.get(`${MOUNT}/mine.md`)).toBe(BASE);
    expect(b.heldRenames).toEqual(["mine.md"]);
    deps.send = send;

    // What the notice asks for: rename the note back, then again while connected.
    b.vault.files.set(`${MOUNT}/mine.md`, `${BASE}B later\n`);
    await b.recordOfflineRename("mine.md", NOTE);
    await waitFor(async () => (await a.serverText()) === `${BASE}B later\n`, "relay to receive what was written meanwhile");
    await b.recordOfflineRename(NOTE, "mine.md");
    await waitFor(async () => (await a.serverPaths()).includes("mine.md"), "relay to accept the rename");
    await settle(2_500);
    expect((await a.serverPaths()).sort()).toEqual(["mine.md", "new.md"]);
    expect(await a.serverTextAt("mine.md")).toBe(`${BASE}B later\n`);
    expect(b.pendingOperationIds()).toEqual([]);
    expect(b.conflictCopies()).toEqual([]);
  });

  it.each([
    ["a new note takes the name of a deleted one", async (b: Device) => {
      await b.recordOfflineCreate("draft.md", "draft\n");
      await b.recordOfflineDelete("one.md");
      await b.recordOfflineRename("draft.md", "one.md");
    }, { "one.md": "draft\n", "two.md": "two\n" }],
    ["a new note takes the name of a renamed one", async (b: Device) => {
      await b.recordOfflineCreate("draft.md", "draft\n");
      await b.recordOfflineRename("one.md", "moved.md");
      await b.recordOfflineRename("draft.md", "one.md");
    }, { "one.md": "draft\n", "moved.md": "one\n", "two.md": "two\n" }],
    ["two notes swap their names", async (b: Device) => {
      await b.recordOfflineRename("one.md", "tmp.md");
      await b.recordOfflineRename("two.md", "one.md");
      await b.recordOfflineRename("tmp.md", "two.md");
    }, { "one.md": "two\n", "two.md": "one\n" }],
    ["a note takes the name of one that was renamed in between", async (b: Device) => {
      await b.recordOfflineRename("one.md", "tmp.md");
      await b.recordOfflineRename("two.md", "three.md");
      await b.recordOfflineRename("tmp.md", "two.md");
    }, { "two.md": "one\n", "three.md": "two\n" }]
  ] as const)("replays offline work in an order the relay can follow: %s", { timeout: 30_000 }, async (_what, work, expected) => {
    const { a: first, b } = await sharedNoteClosedOnB();
    const a = await first.restart();
    a.connect();
    await waitFor(() => a.socket.getState() === "connected", "A to reconnect");
    await a.createNote("one.md", "one\n");
    await a.createNote("two.md", "two\n");
    await waitFor(() => b.vault.files.get(`${MOUNT}/one.md`) === "one\n" && b.vault.files.get(`${MOUNT}/two.md`) === "two\n", "B to have both notes");
    await settle(2_500);
    b.socket.disconnect();
    await settle(100);
    await work(b);
    await settle(300);
    b.connect();
    const files = Object.fromEntries(Object.entries({ [NOTE]: BASE, ...expected }).map(([path, text]) => [`${MOUNT}/${path}`, text]));
    await waitFor(() => b.pendingOperationIds().length === 0, "the queue to empty");
    await settle(3_000);
    expect(Object.fromEntries(b.vault.files)).toEqual(files);
    expect(Object.fromEntries(a.vault.files)).toEqual(files);
    const relay: Record<string, string> = {};
    for (const path of await a.serverPaths()) relay[`${MOUNT}/${path}`] = await a.serverTextAt(path);
    expect(relay).toEqual(files);
    expect(b.refusedNames).toEqual([]);
  });

  it("goes on with the queue when a queued rename asks for a name that another note has", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    b.controller.unbindAll();
    await settle(1_500);
    b.socket.disconnect();
    await settle(100);
    await a.createNote("taken.md", "theirs\n");
    await waitFor(async () => (await a.serverTextAt("taken.md")) === "theirs\n", "relay to hold the other note");
    await b.recordOfflineRename(NOTE, "taken.md");
    await b.recordOfflineCreate("new.md", "new\n");
    b.connect();
    await waitFor(async () => (await a.serverPaths()).includes("new.md"), "relay to receive the independent note");
    await waitFor(async () => (await a.serverTextAt("new.md")) === "new\n", "relay to receive its text");
    // The name is the user's choice, so nothing is renamed or overwritten for them.
    expect(await a.serverText()).toBe(BASE);
    expect(await a.serverTextAt("taken.md")).toBe("theirs\n");
    expect(b.vault.files.get(`${MOUNT}/taken.md`)).toBe(BASE);
    expect(b.pendingOperationIds()).toHaveLength(1);
    await b.recordOfflineCreate("later.md", "later\n");
    await waitFor(async () => (await a.serverPaths()).includes("later.md"), "relay to receive a later note");
    expect(b.refusedNames).toEqual(["taken.md"]);

    await b.recordOfflineRename("taken.md", "free.md");
    await waitFor(async () => (await a.serverPaths()).includes("free.md"), "relay to accept the next name");
    await waitFor(() => b.vault.files.get(`${MOUNT}/taken.md`) === "theirs\n", "B to receive the note that has the name");
    await settle(500);
    expect((await a.serverPaths()).sort()).toEqual(["free.md", "later.md", "new.md", "taken.md"]);
    expect(await a.serverTextAt("free.md")).toBe(BASE);
    expect(b.pendingOperationIds()).toEqual([]);
    expect(b.conflictCopies()).toEqual([]);
  });

  it.each([["offline", false], ["offline, with a restart", true], ["online", false]] as const)(
    "gives a deleted note's name to another note (%s)", { timeout: 30_000 }, async (when, restarts) => {
      const { a: first, b: closed } = await sharedNoteClosedOnB();
      let b = closed;
      const a = await first.restart();
      a.connect();
      await waitFor(() => a.socket.getState() === "connected", "A to reconnect");
      await a.createNote("taken.md", "theirs\n");
      await waitFor(() => b.vault.files.get(`${MOUNT}/taken.md`) === "theirs\n", "B to have the other note");
      await settle(2_500);
      if (when !== "online") {
        b.socket.disconnect();
        await settle(100);
      }
      await b.recordOfflineDelete("taken.md");
      await b.recordOfflineRename(NOTE, "taken.md");
      b.vault.files.set(`${MOUNT}/taken.md`, `${BASE}B later\n`);
      await b.recordOfflineCreate("new.md", "new\n");
      if (when !== "online") {
        await settle(500);
        expect((await a.serverPaths()).sort()).toEqual([NOTE, "taken.md"]);
        if (restarts) b = await b.restart();
        b.connect();
      }
      const mine = `${BASE}B later\n`;
      await waitFor(async () => !(await a.serverPaths()).includes(NOTE), "relay to accept the rename");
      await waitFor(async () => (await a.serverTextAt("taken.md")) === mine, "relay to hold the renamed note");
      await waitFor(() => a.vault.files.get(`${MOUNT}/taken.md`) === mine && !a.vault.files.has(vaultPath), "A to receive the rename");
      await waitFor(async () => (await a.serverPaths()).includes("new.md"), "relay to receive the other new note");
      await settle(1_000);
      expect((await a.serverPaths()).sort()).toEqual(["new.md", "taken.md"]);
      expect(b.vault.files.get(`${MOUNT}/taken.md`)).toBe(mine);
      // Nothing went wrong, so the user is not told that the name is taken.
      expect(b.refusedNames).toEqual([]);
      expect(b.pushErrors).toEqual([]);
      expect(b.pendingOperationIds()).toEqual([]);
      expect(b.room.files["taken.md"]).toMatchObject({ dirty: false });
      expect(b.room.files["taken.md"]?.localDeleted).toBeFalsy();
      expect([...a.conflictCopies(), ...b.conflictCopies()]).toEqual([]);
    });

  it.each(["deletes", "renames"] as const)("gives a deleted note's name to another note when a teammate %s the deleted one too", { timeout: 30_000 }, async (change) => {
    const { a: first, b } = await sharedNoteClosedOnB();
    const a = await first.restart();
    a.connect();
    await waitFor(() => a.socket.getState() === "connected", "A to reconnect");
    await a.createNote("taken.md", "theirs\n");
    await waitFor(() => b.vault.files.get(`${MOUNT}/taken.md`) === "theirs\n", "B to have the other note");
    await settle(2_500);
    b.socket.disconnect();
    await settle(100);
    await b.recordOfflineDelete("taken.md");
    await b.recordOfflineRename(NOTE, "taken.md");
    if (change === "deletes") {
      await a.deleteNote("taken.md");
      delete a.room.files["taken.md"];
    } else {
      await a.vault.rename(`${MOUNT}/taken.md`, `${MOUNT}/theirs.md`);
      await a.crdt.renameSession(a.room.roomId, "taken.md", "theirs.md");
    }
    await settle(500);
    b.connect();
    await waitFor(async () => !(await a.serverPaths()).includes(NOTE), "relay to accept the rename");
    await waitFor(() => a.vault.files.get(`${MOUNT}/taken.md`) === BASE, "A to receive the rename");
    if (change === "renames") await waitFor(() => b.vault.files.get(`${MOUNT}/theirs.md`) === "theirs\n", "B to receive the note under its new name");
    await settle(1_000);
    expect((await a.serverPaths()).sort()).toEqual(change === "renames" ? ["taken.md", "theirs.md"] : ["taken.md"]);
    expect(await a.serverTextAt("taken.md")).toBe(BASE);
    expect(b.vault.files.get(`${MOUNT}/taken.md`)).toBe(BASE);
    expect(b.refusedNames).toEqual([]);
    expect(b.pendingOperationIds()).toEqual([]);
    expect([...a.conflictCopies(), ...b.conflictCopies()]).toEqual([]);
  });

  it("keeps a deleted note that a teammate edited, and tells that its name is taken for the note renamed to it", { timeout: 30_000 }, async () => {
    const { a: first, b } = await sharedNoteClosedOnB();
    const a = await first.restart();
    a.connect();
    await waitFor(() => a.socket.getState() === "connected", "A to reconnect");
    await a.createNote("taken.md", "theirs\n");
    await waitFor(() => b.vault.files.get(`${MOUNT}/taken.md`) === "theirs\n", "B to have the other note");
    await settle(2_500);
    b.socket.disconnect();
    await settle(100);
    await b.recordOfflineDelete("taken.md");
    await b.recordOfflineRename(NOTE, "taken.md");
    a.vault.files.set(`${MOUNT}/taken.md`, "theirs\nmore\n");
    await a.crdt.ensureSession(a.room.roomId, "taken.md");
    await waitFor(async () => (await a.serverTextAt("taken.md")) === "theirs\nmore\n", "relay to hold A's edit");
    await settle(2_500);
    b.connect();
    await waitFor(() => b.refusedNames.length > 0, "B to hear that the name is taken");
    expect(b.refusedNames).toEqual(["taken.md"]);
    expect(await a.serverTextAt("taken.md")).toBe("theirs\nmore\n");
    expect(b.vault.files.get(`${MOUNT}/taken.md`)).toBe(BASE);
    await b.recordOfflineRename("taken.md", "mine.md");
    await waitFor(() => a.vault.files.get(`${MOUNT}/mine.md`) === BASE, "A to receive the rename");
    await waitFor(() => b.vault.files.get(`${MOUNT}/taken.md`) === "theirs\nmore\n", "B to get the note back");
    expect((await a.serverPaths()).sort()).toEqual(["mine.md", "taken.md"]);
    expect(b.pendingOperationIds()).toEqual([]);
    expect([...a.conflictCopies(), ...b.conflictCopies()]).toEqual([]);
  });

  it("does not delete a note that took the name of the one this device deleted", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    b.controller.unbindAll();
    await a.createNote("taken.md", "theirs\n");
    await waitFor(() => b.vault.files.get(`${MOUNT}/taken.md`) === "theirs\n", "B to have the other note");
    await settle(2_500);
    b.socket.disconnect();
    await settle(100);
    await b.recordOfflineDelete("taken.md");
    await b.recordOfflineRename(NOTE, "taken.md");
    await a.vault.rename(`${MOUNT}/taken.md`, `${MOUNT}/theirs.md`);
    await a.crdt.renameSession(a.room.roomId, "taken.md", "theirs.md");
    await a.createNote("taken.md", "replacement\n");
    await waitFor(async () => (await a.serverTextAt("taken.md")) === "replacement\n", "relay to hold the replacement");
    b.connect();
    await waitFor(() => b.pushErrors.length > 0, "relay to refuse the delete");
    await waitFor(() => b.refusedNames.length > 0, "B to learn that the name is taken");
    await settle(1_000);
    expect(b.pushErrors).toEqual(["CRDT_DELETE_TARGET_CHANGED"]);
    expect((await a.serverPaths()).sort()).toEqual([NOTE, "taken.md", "theirs.md"]);
    expect(await a.serverTextAt("taken.md")).toBe("replacement\n");
    expect(await a.serverTextAt("theirs.md")).toBe("theirs\n");
    expect(b.vault.files.get(`${MOUNT}/taken.md`)).toBe(BASE);
    expect(b.pendingOperationIds()).toHaveLength(1);
  });

  it("keeps the notes apart when the renamed note is closed and another one takes its old name", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNoteClosedOnB();
    b.socket.disconnect();
    await settle(100);
    await a.createNote("taken.md", "theirs\n");
    await waitFor(async () => (await a.serverTextAt("taken.md")) === "theirs\n", "relay to hold the other note");
    await b.recordOfflineRename(NOTE, "taken.md");
    b.connect();
    await waitFor(() => b.refusedNames.length === 1, "relay to refuse the name");
    expect(b.crdt.isSessionOpen(b.room.roomId, NOTE)).toBe(false);
    await replaceNote(a);
    await settle(1_500);
    expect(await a.serverText()).toBe("replacement\n");
    b.vault.files.set(`${MOUNT}/taken.md`, `${BASE}B later\n`);
    await b.recordOfflineRename("taken.md", "free.md");
    await waitFor(async () => (await a.serverPaths()).includes("free.md") && (await a.serverTextAt("free.md")) === `${BASE}B later\n`, "relay to receive B's note under the next name");
    await waitFor(() => b.vault.files.get(`${MOUNT}/taken.md`) === "theirs\n" && b.vault.files.get(vaultPath) === "replacement\n", "B to receive the other notes");
    await settle(1_000);
    const texts = Object.fromEntries(await Promise.all((await a.serverPaths()).map(async (path) => [path, await a.serverTextAt(path)])));
    expect(texts).toEqual({ [NOTE]: "replacement\n", "moved.md": BASE, "taken.md": "theirs\n", "free.md": `${BASE}B later\n` });
    expect(b.pendingOperationIds()).toEqual([]);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("keeps what both devices wrote while a refused rename waited", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    b.controller.unbindAll();
    await settle(1_500);
    b.socket.disconnect();
    await settle(100);
    await a.createNote("taken.md", "theirs\n");
    await waitFor(async () => (await a.serverTextAt("taken.md")) === "theirs\n", "relay to hold the other note");
    await b.recordOfflineRename(NOTE, "taken.md");
    b.connect();
    await waitFor(() => b.refusedNames.length === 1, "relay to refuse the name");
    a.type("A new\n");
    await waitFor(async () => (await a.serverText()) === `${BASE}A new\n`, "relay to receive A's line");
    b.vault.files.set(`${MOUNT}/taken.md`, `B first\n${BASE}`);
    await settle(1_000);
    expect(b.vault.files.get(`${MOUNT}/taken.md`)).toBe(`B first\n${BASE}`);
    await b.recordOfflineRename("taken.md", "free.md");
    // B's document took nothing while its note waited, so both lines join once the relay has answered for it.
    const merged = `B first\n${BASE}A new\n`;
    await waitFor(() => b.vault.files.get(`${MOUNT}/free.md`) === merged, "B to receive A's line under the new name");
    await waitFor(async () => (await a.serverTextAt("free.md")) === merged, "relay to receive B's line");
    expect(b.conflictCopies()).toEqual([]);
  });

  it.each(["deletes", "renames"] as const)("sends a refused rename again when a teammate %s the note that has the name", { timeout: 30_000 }, async (change) => {
    const { a, b } = await sharedNote();
    b.controller.unbindAll();
    await settle(1_500);
    b.socket.disconnect();
    await settle(100);
    await a.createNote("taken.md", "theirs\n");
    await waitFor(async () => (await a.serverTextAt("taken.md")) === "theirs\n", "relay to hold the other note");
    await b.recordOfflineRename(NOTE, "taken.md");
    b.connect();
    await waitFor(() => b.refusedNames.length === 1, "relay to refuse the name");
    if (change === "deletes") await a.deleteNote("taken.md");
    else {
      await a.vault.rename(`${MOUNT}/taken.md`, `${MOUNT}/theirs.md`);
      await a.crdt.renameSession(a.room.roomId, "taken.md", "theirs.md");
    }
    await waitFor(async () => !(await a.serverPaths()).includes(NOTE), "relay to accept the rename");
    await waitFor(async () => (await a.serverTextAt("taken.md")) === BASE, "relay to hold the note under its new name");
    if (change === "renames") await waitFor(() => b.vault.files.get(`${MOUNT}/theirs.md`) === "theirs\n", "B to receive the other note");
    expect(b.vault.files.get(`${MOUNT}/taken.md`)).toBe(BASE);
    await waitFor(() => b.pendingOperationIds().length === 0, "B's queue to empty");
    expect(b.conflictCopies()).toEqual([]);
  });

  it.each([["deletes", false], ["deletes", true], ["renames", false], ["renames", true]] as const)(
    "goes on with the queue when a teammate %s a new note before its first handshake (answer lost: %s)", { timeout: 30_000 }, async (change, lost) => {
      const { a, b } = await sharedNote();
      b.controller.unbindAll();
      await settle(1_500);
      const deps = depsOf(b);
      const send = deps.send;
      const changeNote = async () => {
        await waitFor(async () => (await a.serverPaths()).includes("mine.md"), "relay to have the new note");
        await waitFor(() => a.vault.files.has(`${MOUNT}/mine.md`), "A to have the new note");
        if (change === "deletes") return a.deleteNote("mine.md");
        await a.vault.rename(`${MOUNT}/mine.md`, `${MOUNT}/else.md`);
        await a.crdt.renameSession(a.room.roomId, "mine.md", "else.md");
      };
      let changed: Promise<void> | undefined;
      deps.send = (message) => {
        const holds = message.type === (lost ? "crdt_create" : "crdt_sync_step1") && message.relativePath === "mine.md";
        if (changed || !holds) return send(message);
        if (!lost) {
          changed = changeNote().then(() => { send(message); });
          return true;
        }
        send(message);
        setTimeout(() => b.socket.disconnect(), 0);
        const answer = b.socket as unknown as { handleMessage: (raw: unknown) => Promise<void> };
        const receive = answer.handleMessage;
        answer.handleMessage = () => Promise.resolve();
        changed = changeNote().then(() => {
          answer.handleMessage = receive;
          b.connect();
        });
        return true;
      };
      await b.recordOfflineCreate("mine.md", "mine\n");
      await waitFor(() => changed !== undefined, "B to share the new note");
      await changed;
      await b.recordOfflineCreate("next.md", "next\n");
      await waitFor(async () => (await a.serverPaths()).includes("next.md"), "relay to receive the note after it");
      // A relay that answers a repeated create does not say which note it was, so B cannot follow that one.
      if (change === "renames" && !lost) {
        await waitFor(async () => (await a.serverTextAt("else.md")) === "mine\n", "relay to receive the text under the teammate's name");
        await waitFor(() => b.vault.files.get(`${MOUNT}/else.md`) === "mine\n", "B to follow the rename");
        expect(b.vault.files.has(`${MOUNT}/mine.md`)).toBe(false);
      }
      await settle(1_000);
      expect([...b.vault.files.values()].filter((text) => text === "mine\n")).toHaveLength(1);
      expect(b.pendingOperationIds()).toEqual([]);
      expect(b.crdt.missingDocuments(b.room.roomId)).toEqual([]);
    });

  it("keeps a teammate's text that still waits to be written when this device renames the note", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNoteClosedOnB();
    a.type("A zero\n");
    await waitFor(() => b.vault.files.get(vaultPath) === `${BASE}A zero\n`, "B to write the first line");
    await settle(1_200);
    const deps = depsOf(b);
    const send = deps.send;
    deps.send = (message) => {
      if (message.type !== "crdt_rename") return send(message);
      setTimeout(() => send(message), 1_500);
      return true;
    };
    a.type("A one\n");
    const session = await b.crdt.ensureSession(b.room.roomId, NOTE);
    await waitFor(() => session.ytext.toJSON().includes("A one"), "B's document to receive the second line");
    await b.recordOfflineRename(NOTE, "mine.md");

    const expected = `${BASE}A zero\nA one\n`;
    await waitFor(() => b.vault.files.get(`${MOUNT}/mine.md`) === expected, "B to write the second line under the new name");
    await settle(2_500);
    expect(await a.serverTextAt("mine.md")).toBe(expected);
    expect(b.vault.files.has(vaultPath)).toBe(false);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("keeps both texts when this device renames the note during its first handshake", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    first.socket.disconnect();
    await settle(200);
    const b = await first.restart();
    a.type("A new\n");
    await waitFor(async () => (await a.serverText()).includes("A new"), "relay to materialize A's edit");
    b.vault.files.set(vaultPath, `${BASE}B external\n`);
    await b.scanLocalEdits();
    const deps = depsOf(b);
    const send = deps.send;
    let asked = false;
    // Slow enough that the rename is made before the answer, and the answer arrives before the rename does.
    deps.send = (message) => {
      if (message.type === "crdt_sync_step1") asked = true;
      setTimeout(() => send(message), message.type === "crdt_rename" ? 1_500 : 80);
      return true;
    };
    b.connect();
    await waitFor(() => asked, "B to ask for the document");
    await b.recordOfflineRename(NOTE, "mine.md");
    await waitFor(async () => (await a.serverPaths()).includes("mine.md"), "relay to apply the rename");
    await settle(3_000);
    const shared = (await a.serverTextAt("mine.md")).split("\n").sort();
    expect(shared).toEqual(["", "A new", "B external", "shared baseline"]);
    expect(b.vault.files.has(vaultPath)).toBe(false);
    expect(await a.serverPaths()).not.toContain(NOTE);
  });

  it.each([[0, true], [3, true], [30, true], [3, false]])(
    "loses nothing typed when the old name is refused %s ms before the rename arrives (identities: %s)", { timeout: 30_000 }, async (gap, identities) => {
      if (!identities) restoreIdentities = withoutFileIdentities();
      const { a, b } = await sharedNote();
      const socket = b.socket as unknown as { handleMessage: (raw: unknown) => Promise<void> };
      const receive = socket.handleMessage.bind(b.socket);
      // The rename and everything sent after it. A refusal, or a snapshot, can overtake it on relays up to 0.2.9.
      let late: unknown[] | undefined;
      let refused = false;
      const deliver = () => {
        for (const raw of late!.splice(0)) void receive(raw);
        late = undefined;
        socket.handleMessage = receive;
      };
      socket.handleMessage = (raw) => {
        const text = String(raw);
        if (!late && text.includes('"remote_crdt_rename"')) late = [];
        if (!late) return receive(raw);
        if (!text.includes('"crdt_rejected"') && !text.includes('"room_snapshot"')) {
          late.push(raw);
          return Promise.resolve();
        }
        const handled = receive(raw);
        if (!refused) {
          refused = true;
          if (gap === 0) deliver();
          else setTimeout(deliver, gap);
        }
        return handled;
      };
      const typed = await typeThrough(b, 30, 30, async () => {
        await a.vault.rename(vaultPath, `${MOUNT}/moved.md`);
        await a.crdt.renameSession(a.room.roomId, NOTE, "moved.md");
      });
      await settle(4_000);
      expect(refused).toBe(true);
      await expectNothingLost(a, b, "moved.md", typed);
      expect(await a.serverPaths()).not.toContain(NOTE);
    });

  it("follows a rename on the relay inside the plugin while this device types", { timeout: 40_000 }, async () => {
    const { a, b } = await sharedNote(startEmbeddedRelay);
    let name = NOTE;
    const renamedAway = new Set<string>();
    const refusedTooEarly: string[] = [];
    const socket = b.socket as unknown as { handleMessage: (raw: unknown) => Promise<void> };
    const receive = socket.handleMessage.bind(b.socket);
    socket.handleMessage = (raw) => {
      const message = JSON.parse(String(raw)) as { type: string; relativePath: string; oldRelativePath: string };
      if (message.type === "remote_crdt_rename") renamedAway.add(message.oldRelativePath);
      if (message.type === "crdt_rejected" && !renamedAway.has(message.relativePath)) refusedTooEarly.push(message.relativePath);
      return receive(raw);
    };
    const session = await b.crdt.ensureSession(b.room.roomId, NOTE);
    const typed: string[] = [];
    for (const next of ["one.md", "two.md", "three.md"]) {
      await settle(200);
      const renamed = a.vault.rename(`${MOUNT}/${name}`, `${MOUNT}/${next}`).then(() => a.crdt.renameSession(a.room.roomId, name, next, { operationId: crypto.randomUUID() }));
      for (let index = 0; index < 25; index += 1) {
        typed.push(`${next} ${index}`);
        session.ytext.insert(session.ytext.length, `${typed.at(-1)}\n`);
        await settle(4);
      }
      await renamed;
      name = next;
    }
    const expected = `${BASE}${typed.join("\n")}\n`;
    await waitFor(async () => (await a.serverTextAt(name)) === expected, "relay to receive every line", 10_000);
    expect(refusedTooEarly).toEqual([]);
    expect(await a.serverPaths()).toEqual([name]);
    expect(b.conflictCopies()).toEqual([]);
  });
});

describe("CRDT two-client: a note renamed again before a snapshot arrives", () => {
  it.each(["three.md", NOTE])("keeps the last of two names given in a row (%s)", { timeout: 40_000 }, async (last) => {
    const { a, b } = await sharedNoteClosedOnB();
    await b.recordOfflineRename(NOTE, "two.md");
    await waitFor(() => b.pendingOperationIds().length === 0, "first rename to be answered");
    await b.recordOfflineRename("two.md", last);
    await settle(4_000);
    expect(await b.serverPaths()).toEqual([last]);
    for (const device of [a, b]) expect([...device.vault.files.keys()]).toEqual([`${MOUNT}/${last}`]);
  });

  it.each(["renamed again", "edited"])("shares a note that is %s offline after the answer to its rename was lost", { timeout: 40_000 }, async (next) => {
    const { a, b } = await sharedNoteClosedOnB();
    const handle = b.crdt.handleServerMessage.bind(b.crdt);
    let lost = false;
    b.crdt.handleServerMessage = async (message) => {
      if (message.type === "crdt_renamed" && !lost) {
        lost = true;
        return;
      }
      return handle(message);
    };
    void b.recordOfflineRename(NOTE, "two.md");
    await waitFor(async () => lost && (await a.serverPaths()).includes("two.md"), "the rename to reach the relay");
    b.dropConnection(1_500);
    await settle(200);
    const last = next === "edited" ? "two.md" : "three.md";
    if (next === "edited") {
      b.vault.files.set(`${MOUNT}/two.md`, `${BASE}B offline\n`);
      b.recordOfflineModify("two.md");
    } else {
      await b.recordOfflineRename("two.md", last);
    }
    await settle(7_000);
    expect(await b.serverPaths()).toEqual([last]);
    expect([...b.vault.files.keys()]).toEqual([`${MOUNT}/${last}`]);
    if (next === "edited") expect(await b.serverTextAt(last)).toContain("B offline");
  });
});
