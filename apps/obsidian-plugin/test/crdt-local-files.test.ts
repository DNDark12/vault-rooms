// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { BASE, MOUNT, NOTE, settle, sharedNote, sharedNoteClosedOnB, typeOffline, vaultPath, waitFor, withoutFileIdentities, type Device } from "./crdtTwoClientWorld.js";

type Message = { type: string; relativePath?: string };
type Deps = {
  send: (message: Message) => boolean | void;
  readDiskText: (roomId: string, relativePath: string) => Promise<string | null>;
  writeDiskText: (...args: unknown[]) => Promise<unknown>;
  writeDiskTextIfUnchanged: (...args: unknown[]) => Promise<unknown>;
  docStore: { adapter: { rename: (from: string, to: string) => Promise<void> } };
};
const depsOf = (device: Device) => (device.crdt as unknown as { deps: Deps }).deps;

/** The next write of a note fails, as when an antivirus holds the file. Returns whether it happened. */
function failNextWrite(device: Device): () => boolean {
  const deps = depsOf(device);
  let failed = false;
  for (const name of ["writeDiskText", "writeDiskTextIfUnchanged"] as const) {
    const write = deps[name];
    deps[name] = (...args) => {
      if (failed) return write(...args);
      failed = true;
      return Promise.reject(new Error("EBUSY"));
    };
  }
  return () => failed;
}

/** Downloads of this note fail once. Returns whether it happened. */
function failNextDownload(device: Device, relativePath: string): () => boolean {
  const api = (device.socket as unknown as { deps: { getApi: () => { readFile: (...args: unknown[]) => Promise<unknown> } } }).deps.getApi();
  const readFile = api.readFile.bind(api);
  let failed = false;
  api.readFile = (...args) => {
    if (failed || args[1] !== relativePath) return readFile(...args);
    failed = true;
    return Promise.reject(new Error("network"));
  };
  return () => failed;
}

/** Another program saves a note that is not open; main.ts's vault watcher then reports it. */
function saveOutside(device: Device, relativePath: string, text: string): void {
  device.vault.files.set(`${MOUNT}/${relativePath}`, text);
  if (!device.crdt.isSessionOpen(device.room.roomId, relativePath)) device.recordOfflineModify(relativePath);
  void device.crdt.ensureSession(device.room.roomId, relativePath, { brandNewNote: false }).then(async (session) => {
    if (await session.initialSync === false) return;
    device.room.pendingCrdtTextPaths = device.room.pendingCrdtTextPaths?.filter((path) => path !== relativePath);
  }).catch(() => undefined);
}

/** Everything this device and the relay have of a note: its shared text, its file and its copies. */
async function everything(a: Device, b: Device, relativePath: string): Promise<string> {
  const shared = (await a.serverPaths()).includes(relativePath) ? await a.serverTextAt(relativePath) : "";
  return [shared, b.vault.files.get(`${MOUNT}/${relativePath}`) ?? "", ...b.conflictCopies()].join("\n");
}

const lines = (text: string) => text.split("\n").filter(Boolean).sort();

describe("CRDT two-client: the file and the document of a note are not at the same text", () => {
  let restoreIdentities: (() => void) | undefined;
  afterEach(() => {
    restoreIdentities?.();
    restoreIdentities = undefined;
  });

  it.each(["before the first answer", "while the note is opened"])(
    "keeps a save made %s of a note with no saved document", { timeout: 30_000 }, async (when) => {
      const { a, b: first } = await sharedNote();
      first.socket.disconnect();
      await a.createNote("fresh.md", "fresh base\n");
      await waitFor(async () => (await a.serverTextAt("fresh.md")) === "fresh base\n", "relay to hold the note");
      const b = await first.restart();
      await b.scanLocalEdits();
      b.connect();
      await waitFor(() => b.vault.files.get(`${MOUNT}/fresh.md`) === "fresh base\n", "B to download the note");
      await settle(500);

      const deps = depsOf(b);
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let held = false;
      if (when === "before the first answer") {
        const send = deps.send;
        deps.send = (message) => {
          if (held || message.type !== "crdt_sync_step1" || message.relativePath !== "fresh.md") return send(message);
          held = true;
          void released.then(() => send(message));
          return true;
        };
      } else {
        const read = deps.readDiskText;
        deps.readDiskText = async (roomId, path) => {
          const text = await read(roomId, path);
          if (held || path !== "fresh.md") return text;
          held = true;
          await released;
          return text;
        };
      }
      (await a.crdt.ensureSession(a.room.roomId, "fresh.md")).ytext.insert(0, "A typed\n");
      await waitFor(() => held, "B to open the note");
      saveOutside(b, "fresh.md", "fresh base\nB external\n");
      await settle(200);
      release();
      await waitFor(async () => (await a.serverTextAt("fresh.md")).includes("B external") || b.conflictCopies().length > 0, "B's save to be kept");
      await settle(3_000);
      const shared = lines(await a.serverTextAt("fresh.md"));
      expect(shared).toEqual([...new Set(shared)]);
      expect(shared).toEqual(expect.arrayContaining(["A typed", "fresh base"]));
      expect([...shared, ...b.conflictCopies().flatMap(lines)]).toContain("B external");
      expect(b.vault.files.get(`${MOUNT}/fresh.md`)).toBe(await a.serverTextAt("fresh.md"));
    });

  it.each([false, true])("keeps a teammate's text whose write failed when the device restarts (more text before: %s)", { timeout: 30_000 }, async (more) => {
    const { a, b: first } = await sharedNoteClosedOnB();
    a.type("A zero\n");
    await waitFor(() => first.vault.files.get(vaultPath) === `${BASE}A zero\n`, "B to write the first line");
    await settle(1_200);
    const failed = failNextWrite(first);
    a.type("A one\n");
    await waitFor(failed, "the write to fail");
    if (more) {
      a.type("A two\n");
      await settle(1_500);
    }
    const b = await first.restart();
    await b.scanLocalEdits();
    b.connect();
    const expected = `${BASE}A zero\nA one\n${more ? "A two\n" : ""}`;
    await waitFor(() => b.vault.files.get(vaultPath) === expected, "B to write everything");
    await settle(2_500);
    expect(await a.serverText()).toBe(expected);
    expect(b.vault.files.get(vaultPath)).toBe(expected);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("keeps a teammate's text whose write failed when another program edits the note", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNoteClosedOnB();
    a.type("A zero\n");
    await waitFor(() => b.vault.files.get(vaultPath) === `${BASE}A zero\n`, "B to write the first line");
    await settle(1_200);
    const failed = failNextWrite(b);
    a.type("A one\n");
    await waitFor(failed, "the write to fail");
    b.saveClosedNote(`${BASE}A zero\nB external\n`);
    await waitFor(() => b.vault.files.get(vaultPath)!.includes("A one"), "B to write the second line");
    await settle(2_500);
    const shared = lines(await a.serverText());
    expect(shared).toEqual([...new Set(shared)]);
    expect(shared).toEqual(expect.arrayContaining(["A one", "A zero", "shared baseline"]));
    expect([...shared, ...b.conflictCopies().flatMap(lines)]).toContain("B external");
    expect(b.vault.files.get(vaultPath)).toBe(await a.serverText());
  });

  it("goes on with the queue when a note cannot be written", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    await typeOffline(first);
    const b = await first.restart();
    b.vault.files.set(`${MOUNT}/other.md`, "other\n");
    await b.scanLocalEdits();
    b.recordOfflineModify("other.md");
    a.type("A new\n");
    await waitFor(async () => (await a.serverText()).includes("A new"), "relay to materialize A's edit");
    const failed = failNextWrite(b);
    b.connect();
    await waitFor(failed, "the write to fail");
    await waitFor(async () => (await a.serverPaths()).includes("other.md"), "relay to receive the other note");
    await waitFor(async () => (await a.serverText()).includes("B offline"), "relay to receive the offline text");
    await waitFor(() => b.vault.files.get(vaultPath)!.includes("A new"), "B to write A's edit");
    await settle(1_000);
    expect(lines(await a.serverText())).toEqual(["A new", "B offline", "shared baseline"]);
    expect(await a.serverTextAt("other.md")).toBe("other\n");
    expect(b.vault.files.get(vaultPath)).toBe(await a.serverText());
    expect(b.room.pendingCrdtTextPaths ?? []).toEqual([]);
  });

  it.each(["nothing", "typed", "deleted text"])(
    "keeps text typed offline that the editor never saved (teammate meanwhile: %s)", { timeout: 30_000 }, async (change) => {
      const { a, b: first } = await sharedNote();
      a.type("keep\nlast\n");
      await waitFor(() => first.editorText().includes("last"), "B to receive the text");
      a.saveEditor();
      first.saveEditor();
      await settle(1_500);
      first.socket.disconnect();
      first.type("B unsaved\n");
      await settle(900);
      const expected = ["B unsaved", "last", "shared baseline"];
      if (change === "deleted text") {
        const at = a.editorText().indexOf("keep\n");
        a.replace(at, at + 5, "");
      } else expected.push("keep");
      if (change === "typed") {
        a.type("A new\n");
        expected.push("A new");
      }
      await settle(800);
      const b = await first.restart();
      await b.scanLocalEdits();
      b.connect();
      await waitFor(async () => (await a.serverText()).includes("B unsaved"), "relay to receive the unsaved text");
      await settle(2_500);
      expect(lines(await a.serverText())).toEqual(expected.sort());
      expect(b.vault.files.get(vaultPath)).toBe(await a.serverText());
      expect(b.conflictCopies()).toEqual([]);
    });

  it("keeps a note only this device has as a copy when a teammate's note of the same name could not be downloaded", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    const b = await first.restart();
    b.vault.files.set(`${MOUNT}/draft.md`, "mine\n");
    await b.scanLocalEdits();
    await a.createNote("draft.md", "teammate\n");
    await waitFor(async () => (await a.serverTextAt("draft.md")) === "teammate\n", "relay to hold A's note");
    const failed = failNextDownload(b, "draft.md");
    b.connect();
    await waitFor(failed, "the download to fail");
    await settle(500);
    (await a.crdt.ensureSession(a.room.roomId, "draft.md")).ytext.insert(0, "A more\n");
    await waitFor(() => b.vault.files.get(`${MOUNT}/draft.md`) === "A more\nteammate\n", "B to receive A's note");
    await settle(2_000);
    expect(b.conflictCopies()).toEqual(["mine\n"]);
    expect(await a.serverTextAt("draft.md")).toBe("A more\nteammate\n");
  });

  it.each(["renamed", "deleted"])("shares a queued note when a teammate has %s the note that had its name", { timeout: 30_000 }, async (change) => {
    const { a, b: first } = await sharedNote();
    const b = await first.restart();
    b.vault.files.set(`${MOUNT}/draft.md`, "mine\n");
    b.recordOfflineModify("draft.md");
    await b.scanLocalEdits();
    await a.createNote("draft.md", "teammate\n");
    await waitFor(async () => (await a.serverTextAt("draft.md")) === "teammate\n", "relay to hold A's note");
    if (change === "renamed") {
      // B learns of the rename live, after it failed to download the note under the name.
      const failed = failNextDownload(b, "draft.md");
      b.connect();
      await waitFor(failed, "the download to fail");
      await settle(500);
      await a.vault.rename(`${MOUNT}/draft.md`, `${MOUNT}/second.md`);
      await a.crdt.renameSession(a.room.roomId, "draft.md", "second.md");
      await settle(1_500);
      b.socket.disconnect();
      await settle(200);
    } else await a.deleteNote("draft.md");
    b.connect();
    await waitFor(async () => (await a.serverPaths()).includes("draft.md"), "relay to receive B's note");
    await settle(2_500);
    expect(await a.serverTextAt("draft.md")).toBe("mine\n");
    expect(b.vault.files.get(`${MOUNT}/draft.md`)).toBe("mine\n");
    if (change === "renamed") expect(await a.serverTextAt("second.md")).toBe("teammate\n");
    expect(b.room.pendingCrdtTextPaths ?? []).toEqual([]);
  });

  it.each(["stays open", "restarts"])("follows a rename when the saved document cannot be moved and the device then %s", { timeout: 30_000 }, async (next) => {
    const { a, b: first } = await sharedNote();
    await typeOffline(first);
    let b = await first.restart();
    b.vault.files.set(`${MOUNT}/other.md`, "other\n");
    await b.scanLocalEdits();
    b.recordOfflineModify("other.md");
    const deps = depsOf(b);
    const send = deps.send;
    let held: Message | undefined;
    deps.send = (message) => {
      if (held || message.type !== "crdt_sync_step1") return send(message);
      held = message;
      return true;
    };
    const adapter = deps.docStore.adapter;
    const rename = adapter.rename.bind(adapter);
    let failed = false;
    adapter.rename = (from, to) => {
      if (failed || [from, to].some((path) => /\.tmp$|backup$/.test(path))) return rename(from, to);
      failed = true;
      return Promise.reject(new Error("EBUSY"));
    };
    b.connect();
    await waitFor(() => held !== undefined, "B to ask for the document");
    await a.renameNote("moved.md");
    await waitFor(() => failed, "the document's rename to fail");
    await settle(300);
    send(held!);
    await waitFor(async () => (await a.serverTextAt("moved.md")) === `${BASE}B offline\n`, "relay to receive the offline text");
    await waitFor(async () => (await a.serverPaths()).includes("other.md"), "the queue to go on");
    if (next === "restarts") {
      b = await b.restart();
      await b.scanLocalEdits();
      b.connect();
    }
    await settle(2_500);
    expect((await a.serverPaths()).sort()).toEqual(["moved.md", "other.md"]);
    expect(await a.serverTextAt("moved.md")).toBe(`${BASE}B offline\n`);
    expect(b.vault.files.get(`${MOUNT}/moved.md`)).toBe(`${BASE}B offline\n`);
    expect(b.vault.files.has(vaultPath)).toBe(false);
    expect(b.conflictCopies()).toEqual([]);
  });

  it.each(["the documents are retired", "the plugin is killed", "the tab is closed"])(
    "keeps another program's edit of an open note when %s", { timeout: 30_000 }, async (next) => {
      const { a, b: first } = await sharedNote();
      let b = first;
      await settle(500);
      b.vault.files.set(vaultPath, `${BASE}B external\n`);
      if (next === "the tab is closed") {
        b.controller.unbindAll();
        await settle(50);
        await b.crdt.ensureSession(b.room.roomId, NOTE);
      } else {
        if (next === "the documents are retired") await b.crdt.dispose();
        else {
          await b.crdt.ensureSession(b.room.roomId, NOTE);
          await settle(50);
          b.crdt.dispose = async () => undefined;
        }
        b = await b.restart();
        await b.scanLocalEdits();
        b.connect();
      }
      await settle(3_000);
      expect(await everything(a, b, NOTE)).toContain("B external");
      expect(lines(await a.serverText()).filter((line) => line === "shared baseline")).toHaveLength(1);
    });

  it.each([true, false])("keeps an edit that was not noticed before a note with no saved document opens (teammate types: %s)", { timeout: 30_000 }, async (typing) => {
    const { a, b: first } = await sharedNote();
    first.socket.disconnect();
    await a.createNote("fresh.md", "fresh base\n");
    await waitFor(async () => (await a.serverTextAt("fresh.md")) === "fresh base\n", "relay to hold the note");
    const b = await first.restart();
    await b.scanLocalEdits();
    b.connect();
    await waitFor(() => b.vault.files.get(`${MOUNT}/fresh.md`) === "fresh base\n", "B to download the note");
    await settle(500);
    b.vault.files.set(`${MOUNT}/fresh.md`, "fresh base\nB external\n");
    if (typing) (await a.crdt.ensureSession(a.room.roomId, "fresh.md")).ytext.insert(0, "A typed\n");
    else await b.crdt.ensureSessionIfKnown(b.room.roomId, "fresh.md");
    await settle(3_500);
    expect(await everything(a, b, "fresh.md")).toContain("B external");
  });

  it("keeps an edit made offline when the note is then opened on a relay without file identities", { timeout: 30_000 }, async () => {
    restoreIdentities = withoutFileIdentities();
    const { a, b } = await sharedNote();
    b.controller.unbindAll();
    await b.crdt.ensureSession(b.room.roomId, NOTE);
    await settle(300);
    b.socket.disconnect();
    await settle(300);
    b.saveClosedNote(`${BASE}B external\n`);
    await settle(300);
    await b.openEditor();
    b.type("typed\n");
    b.saveEditor();
    await settle(500);
    b.connect();
    await settle(3_000);
    expect(b.conflictCopies()).toEqual([`${BASE}B external\n`]);
    // The editor took the edit over from the file, so it is part of the note as well.
    expect(await a.serverText()).toBe(`${BASE}B external\ntyped\n`);
  });

  it.each(["", "first\n"])("does not delete a new note's text that arrived just before the connection and the plugin stopped (file: %j)", { timeout: 30_000 }, async (onDisk) => {
    // Without identities, the document may not write its file while it is disconnected.
    restoreIdentities = withoutFileIdentities();
    const { a, b: first } = await sharedNote();
    const file = `${MOUNT}/fresh.md`;
    await a.createNote("fresh.md", onDisk);
    await waitFor(() => first.vault.files.get(file) === onDisk, "B to get the file");
    const received = await first.crdt.ensureSession(first.room.roomId, "fresh.md");
    await received.initialSync;
    (await a.crdt.ensureSession(a.room.roomId, "fresh.md")).ytext.insert(onDisk.length, "A's text\n");
    await waitFor(() => received.ytext.toJSON() === `${onDisk}A's text\n`, "B to receive the text");
    first.socket.disconnect();
    await settle(1_200);
    expect(first.vault.files.get(file)).toBe(onDisk);
    const b = await first.restart();
    await b.scanLocalEdits();
    b.connect();
    await waitFor(() => b.vault.files.get(file) === `${onDisk}A's text\n`, "B to write the text to the file");
    await settle(1_000);
    expect(await a.serverTextAt("fresh.md")).toBe(`${onDisk}A's text\n`);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("follows a teammate's rename when the file cannot be renamed at first", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNoteClosedOnB();
    const rename = b.vault.rename.bind(b.vault);
    let failed = false;
    b.vault.rename = (from, to) => {
      if (failed) return rename(from, to);
      failed = true;
      return Promise.reject(new Error("EBUSY"));
    };
    await a.renameNote("moved.md");
    await waitFor(() => b.vault.files.has(`${MOUNT}/moved.md`), "B to follow the rename");
    await settle(1_000);
    expect(failed).toBe(true);
    expect(Object.fromEntries(b.vault.files)).toEqual({ [`${MOUNT}/moved.md`]: BASE });
  });

  it.each([true, false])("still gets a renamed note whose file can never be moved (document open: %s)", { timeout: 30_000 }, async (open) => {
    const { a, b } = await sharedNoteClosedOnB();
    if (open) await (await b.crdt.ensureSession(b.room.roomId, NOTE)).initialSync;
    expect(b.crdt.isSessionOpen(b.room.roomId, NOTE)).toBe(open);
    b.vault.rename = () => Promise.reject(new Error("EBUSY"));
    await a.renameNote("moved.md");
    await waitFor(() => b.vault.files.get(`${MOUNT}/moved.md`) === BASE, "B to have the note under its new name", 8_000);
    await settle(500);
    expect(await a.serverPaths()).toEqual(["moved.md"]);
    b.vault.files.set(`${MOUNT}/moved.md`, `${BASE}B later\n`);
    await (await b.crdt.ensureSession(b.room.roomId, "moved.md")).initialSync;
    await waitFor(async () => (await a.serverTextAt("moved.md")) === `${BASE}B later\n`, "relay to receive an edit under the new name");
  });

  it.each([
    [true, "shared\n", "", "shared\n"],
    [true, "shared\n", "A new\n", "shared\nA new\n"],
    [true, "shared\nB new\n", "", "shared\nB new\n"],
    [false, "shared\n", "", "shared\n"],
    [false, "shared\n", "A new\n", "shared\nA new\n"]
  ])("shares that the end of a line was removed while Obsidian was closed (file text recorded: %s, file: %j, teammate adds: %j)", { timeout: 30_000 }, async (recorded, file, teammate, expected) => {
    const { a, b: first } = recorded ? await sharedNote() : await sharedNoteClosedOnB();
    await settle(1_500);
    const b = await first.restart();
    expect(b.room.files[NOTE]?.documentFileSha256 !== undefined).toBe(recorded);
    if (teammate) {
      a.type(teammate);
      await waitFor(async () => (await a.serverText()) === `${BASE}${teammate}`, "relay to receive A's line");
    }
    b.vault.files.set(vaultPath, file);
    await b.scanLocalEdits();
    b.connect();
    await waitFor(async () => (await a.serverText()) === expected, "relay to receive B's file");
    await settle(1_500);
    expect(await a.serverText()).toBe(expected);
    expect(b.vault.files.get(vaultPath)).toBe(expected);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("shares that a note was emptied while Obsidian was closed", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNoteClosedOnB();
    await settle(1_500);
    const b = await first.restart();
    b.vault.files.set(vaultPath, "");
    await b.scanLocalEdits();
    b.connect();
    await waitFor(async () => (await a.serverText()) === "", "relay to receive the empty note");
    await settle(1_500);
    expect(b.vault.files.get(vaultPath)).toBe("");
    expect(b.conflictCopies()).toEqual([]);
  });

  it.each([0, 60])("keeps what this device types while a teammate deletes the note (messages take %s ms)", { timeout: 30_000 }, async (delayMs) => {
    const { a, b } = await sharedNote();
    // As in main.ts: the vault's delete event retires the document, and Obsidian closes the editor.
    b.vault.onChange((event) => {
      if (event.type !== "delete") return;
      b.controller.unbindAll();
      void b.crdt.forgetLocalDelete(b.room.roomId, NOTE);
    });
    const socket = b.socket as unknown as { handleMessage: (raw: unknown) => Promise<void> };
    const receive = socket.handleMessage.bind(b.socket);
    socket.handleMessage = async (raw) => {
      await settle(delayMs);
      return receive(raw);
    };
    const typed: string[] = [];
    const timer = setInterval(() => {
      if (!b.editorBound()) return;
      typed.push(`line ${typed.length}`);
      b.type(`${typed.at(-1)}\n`);
    }, 20);
    await settle(200);
    await a.deleteNote(NOTE);
    await waitFor(() => !b.vault.files.has(vaultPath), "B to delete the note");
    clearInterval(timer);
    await settle(2_000);
    const kept = lines(b.conflictCopies().join("\n"));
    expect(typed.length).toBeGreaterThan(3);
    expect(typed.filter((line) => !kept.includes(line))).toEqual([]);
    expect(await a.serverPaths()).toEqual([]);
  });

  it.each(["the editor", "another program"])("does not repeat text that %s saved just before the plugin was killed", { timeout: 30_000 }, async (from) => {
    const { a, b: first } = from === "the editor" ? await sharedNote() : await sharedNoteClosedOnB();
    a.type("one\n");
    await waitFor(async () => (await a.serverText()) === `${BASE}one\n`, "relay to materialize A's line");
    await settle(1_500);
    if (from === "the editor") {
      first.type("B line\n");
      first.saveEditor();
    } else first.saveClosedNote(`${BASE}one\nB line\n`);
    await settle(60);
    first.crdt.dispose = async () => undefined;
    const b = await first.restart();
    await b.scanLocalEdits();
    b.connect();
    await settle(3_500);
    expect(await a.serverText()).toBe(`${BASE}one\nB line\n`);
    expect(b.vault.files.get(vaultPath)).toBe(`${BASE}one\nB line\n`);
    expect(b.conflictCopies()).toEqual([]);
  });
});
