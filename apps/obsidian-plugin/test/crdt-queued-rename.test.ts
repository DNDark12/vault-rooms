// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { BASE, NOTE, replaceNote, settle, sharedNote, typeOffline, vaultPath, waitFor, withoutFileIdentities, type Device } from "./crdtTwoClientWorld.js";

/** Holds this device's queued note at one step of opening it, while teammates go on. Returns the release. */
function holdOpening(device: Device, step: "load" | "handshake"): () => void {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const deps = (device.crdt as unknown as { deps: {
    docStore: { loadDocument: (...args: unknown[]) => Promise<unknown> };
    send: (message: { type: string }) => boolean | void;
  } }).deps;
  if (step === "load") {
    // The first load only asks whether a document was saved.
    const load = deps.docStore.loadDocument.bind(deps.docStore);
    let loads = 0;
    deps.docStore.loadDocument = async (...args) => {
      const state = await load(...args);
      if (loads++ > 0) await released;
      return state;
    };
  } else {
    const send = deps.send;
    let held = false;
    deps.send = (message) => {
      if (message.type !== "crdt_sync_step1" || held) return send(message);
      held = true;
      void released.then(() => send(message));
      return true;
    };
  }
  return release;
}

describe("CRDT two-client: a teammate renames a note while this device is opening its queued document", () => {
  let restoreIdentities: (() => void) | undefined;
  afterEach(() => {
    restoreIdentities?.();
    restoreIdentities = undefined;
  });

  for (const step of ["load", "handshake"] as const) {
    for (const replacement of [undefined, "", "replacement\n"]) {
      for (const offline of [false, true]) {
        it(`follows the rename (held at ${step}, replacement ${JSON.stringify(replacement)}, unsent text ${offline})`, { timeout: 30_000 }, async () => {
          const { a, b: first } = await sharedNote();
          if (offline) await typeOffline(first);
          const b = await first.restart();
          a.type("A later\n");
          await waitFor(async () => (await a.serverText()).includes("A later"), "relay to materialize A's edit");
          a.saveEditor();
          await b.scanLocalEdits();
          const release = holdOpening(b, step);
          b.connect();
          await waitFor(() => Boolean(b.room.pendingCrdtTextPaths?.includes(NOTE)), "B to queue the note");
          await settle(300);
          await a.renameNote("moved.md");
          if (replacement !== undefined) await a.createNote(NOTE, replacement);
          await settle(500);
          release();

          const lines = ["", "A later", ...(offline ? ["B offline"] : []), "shared baseline"];
          const sorted = (text: string | undefined) => text?.split("\n").sort();
          await waitFor(() => sorted(b.vault.files.get("Room/moved.md"))?.join() === lines.join(), "B to hold the moved note");
          await waitFor(() => b.vault.files.get(vaultPath) === replacement, "B to hold only the replacement at the old name");
          // The relay stores a document's text some time after it receives the document.
          await waitFor(async () => sorted(await a.serverTextAt("moved.md"))?.join() === lines.join(), "relay to store the moved note", 8_000);
          if (replacement !== undefined) await waitFor(async () => (await a.serverText()) === replacement, "relay to store the replacement", 8_000);
          await settle(1_500);
          expect(sorted(await a.serverTextAt("moved.md"))).toEqual(lines);
          expect((await a.serverPaths()).sort()).toEqual(replacement === undefined ? ["moved.md"] : ["moved.md", NOTE]);
          if (replacement !== undefined) expect(await a.serverText()).toBe(replacement);
          expect(b.vault.files.get(vaultPath)).toBe(replacement);
          expect(b.conflictCopies()).toEqual([]);
          expect(b.room.pendingCrdtTextPaths).toEqual([]);
        });
      }
    }
  }

  // `waiting`: the local file is itself a note that waits to be created on the relay.
  for (const [queued, waiting] of [[false, false], [true, false], [true, true]] as const) {
    it(`keeps an unrelated local file with the new name as a copy (queued ${queued}, file waiting ${waiting})`, { timeout: 30_000 }, async () => {
      const { a, b: first } = await sharedNote();
      if (queued) await typeOffline(first);
      const b = await first.restart();
      b.vault.files.set("Room/moved.md", "local file\n");
      await b.scanLocalEdits();
      const release = holdOpening(b, "load");
      b.connect();
      await settle(500);
      // Added late, so that the relay still has the name free.
      if (waiting) b.room.pendingCrdtTextPaths!.push("moved.md");
      await a.renameNote("moved.md");
      await settle(500);
      release();
      const expected = queued ? `${BASE}B offline\n` : BASE;
      await waitFor(() => b.vault.files.get("Room/moved.md") === expected, "B to hold the moved note");
      if (queued) await waitFor(async () => (await a.serverTextAt("moved.md")) === expected, "relay to receive the offline text");
      // The harness's editor stays on the old name.
      (await a.crdt.ensureSession(a.room.roomId, "moved.md")).ytext.insert(0, "A later\n");
      await waitFor(async () => (await a.serverTextAt("moved.md")).includes("A later"), "relay to store A's edit", 8_000);
      await settle(1_500);
      expect(await a.serverTextAt("moved.md")).not.toContain("local file");
      expect(b.vault.files.get("Room/moved.md")).toBe(await a.serverTextAt("moved.md"));
      expect(b.vault.files.has(vaultPath)).toBe(false);
      expect(b.conflictCopies()).toEqual(["local file\n"]);
      expect(await a.serverPaths()).toEqual(["moved.md"]);
      expect(b.room.pendingCrdtTextPaths ?? []).toEqual([]);
    });
  }

  /** Fails this device's first download of one note. Returns whether that has happened. */
  function failFirstDownload(device: Device, relativePath: string): () => boolean {
    const api = (device.socket as unknown as { deps: { getApi(): { readFile(...args: unknown[]): Promise<unknown> } } }).deps.getApi();
    const readFile = api.readFile.bind(api);
    let failed = false;
    api.readFile = (...args) => {
      if (args[1] !== relativePath || failed) return readFile(...args);
      failed = true;
      return Promise.reject(new Error("network"));
    };
    return () => failed;
  }

  for (const state of ["queued", "closed", "open"] as const) {
    it(`does not take this device's old note for a replacement it could not download (${state})`, { timeout: 30_000 }, async () => {
      const { a, b: first } = await sharedNote();
      if (state !== "closed") await typeOffline(first);
      let b = first;
      if (state === "open") b.socket.disconnect();
      else {
        b = await first.restart();
        await b.scanLocalEdits();
      }
      await replaceNote(a);
      const failed = failFirstDownload(b, NOTE);
      b.connect();
      await waitFor(failed, "the first download to fail");
      await settle(500);
      await a.renameNote("second.md");
      await waitFor(() => b.vault.files.get("Room/second.md") === "replacement\n", "B to receive the replacement");
      await settle(1_500);
      expect(await a.serverTextAt("second.md")).toBe("replacement\n");
      expect(b.vault.files.get("Room/second.md")).toBe("replacement\n");
      expect(b.vault.files.has(vaultPath)).toBe(false);
      expect(await a.serverPaths()).not.toContain(NOTE);
      expect(b.conflictCopies()).toEqual(state === "closed" ? [] : [`${BASE}B offline\n`]);
    });
  }

  for (const waiting of [false, true]) {
    it(`leaves a note that only this device has when a teammate's note of the same name is renamed (waiting ${waiting})`, { timeout: 30_000 }, async () => {
      const { a, b: first } = await sharedNote();
      const b = await first.restart();
      b.vault.files.set("Room/draft.md", "mine\n");
      if (waiting) (b.room.pendingCrdtTextPaths ??= []).push("draft.md");
      await b.scanLocalEdits();
      await a.createNote("draft.md", "teammate\n");
      await waitFor(async () => (await a.serverTextAt("draft.md")) === "teammate\n", "relay to store A's note");
      const failed = failFirstDownload(b, "draft.md");
      b.connect();
      await waitFor(failed, "the first download to fail");
      await settle(500);
      await a.vault.rename("Room/draft.md", "Room/second.md");
      await a.crdt.renameSession(a.room.roomId, "draft.md", "second.md");
      await waitFor(() => b.vault.files.get("Room/second.md") === "teammate\n", "B to receive the teammate's note");
      await settle(1_500);
      expect(b.vault.files.get("Room/draft.md")).toBe("mine\n");
      expect(await a.serverTextAt("second.md")).toBe("teammate\n");
      expect(b.conflictCopies()).toEqual([]);
    });
  }

  it("follows the rename of a note it has only received through its document", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    await a.createNote("fresh.md", "new\n");
    await waitFor(() => b.vault.files.get("Room/fresh.md") === "new\n", "B to receive the new note");
    delete b.room.files["fresh.md"];
    await a.vault.rename("Room/fresh.md", "Room/second.md");
    await a.crdt.renameSession(a.room.roomId, "fresh.md", "second.md");
    await waitFor(() => b.vault.files.get("Room/second.md") === "new\n", "B to follow the rename");
    await settle(1_500);
    expect(b.vault.files.has("Room/fresh.md")).toBe(false);
    expect(b.conflictCopies()).toEqual([]);
  });

  for (const queued of [false, true]) {
    it(`follows a rename to the name of a note that was deleted before (queued ${queued})`, { timeout: 30_000 }, async () => {
      const { a, b: first } = await sharedNote();
      await a.createNote("moved.md", "old\n");
      await waitFor(() => first.vault.files.get("Room/moved.md") === "old\n", "B to receive the first note");
      if (queued) await typeOffline(first); else await settle(1_500);
      const b = await first.restart();
      await b.scanLocalEdits();
      const release = queued ? holdOpening(b, "load") : () => undefined;
      b.connect();
      await settle(800);
      await a.deleteNote("moved.md");
      await waitFor(() => !b.vault.files.has("Room/moved.md"), "B to apply the delete");
      await a.renameNote("moved.md");
      await settle(300);
      release();
      const expected = queued ? `${BASE}B offline\n` : BASE;
      await waitFor(() => b.vault.files.get("Room/moved.md") === expected, "B to follow the rename");
      if (queued) await waitFor(async () => (await a.serverTextAt("moved.md")) === expected, "relay to receive the offline text");
      expect(b.vault.files.has(vaultPath)).toBe(false);
      expect(b.room.pendingCrdtTextPaths ?? []).toEqual([]);
    });
  }

  it("ignores a rename that a snapshot has already brought", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    const b = await first.restart();
    await b.scanLocalEdits();
    await replaceNote(a);
    b.connect();
    await waitFor(() => b.vault.files.get("Room/moved.md") === BASE && b.vault.files.get(vaultPath) === "replacement\n", "B to receive both notes");
    await (b.socket as unknown as { handleMessage(raw: string): Promise<void> }).handleMessage(JSON.stringify({
      type: "remote_crdt_rename", roomId: a.room.roomId, oldRelativePath: NOTE, relativePath: "moved.md", epoch: 0,
      renamedBy: { userId: "usr_1", displayName: "A" }
    }));
    await settle(1_500);
    expect(b.vault.files.get("Room/moved.md")).toBe(BASE);
    expect(b.vault.files.get(vaultPath)).toBe("replacement\n");
    expect(b.conflictCopies()).toEqual([]);
  });

  it("follows the rename on a relay without file identities", { timeout: 30_000 }, async () => {
    restoreIdentities = withoutFileIdentities();
    const { a, b: first } = await sharedNote();
    await typeOffline(first);
    const b = await first.restart();
    await b.scanLocalEdits();
    const release = holdOpening(b, "load");
    b.connect();
    await settle(500);
    await a.renameNote("moved.md");
    await a.createNote(NOTE, "replacement\n");
    await settle(500);
    release();
    await waitFor(async () => (await a.serverTextAt("moved.md")) === `${BASE}B offline\n`, "relay to receive the offline text in the moved note");
    await waitFor(() => b.vault.files.get(vaultPath) === "replacement\n", "B to receive the replacement");
    await settle(1_000);
    expect(await a.serverText()).toBe("replacement\n");
  });
});
