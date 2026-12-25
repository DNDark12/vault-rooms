// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { BASE, MOUNT, NOTE, settle, sharedNote, typeOffline, vaultPath, waitFor, withoutFileIdentities } from "./crdtTwoClientWorld.js";

describe("CRDT two-client: text typed while disconnected", () => {
  it.each(["restart", "remount"])("shares text typed while disconnected after a %s", { timeout: 30_000 }, async (how) => {
    const { a, b: first } = await sharedNote();
    let b = first;
    await typeOffline(b);
    if (how === "restart") {
      b = await b.restart();
      await b.scanLocalEdits();
      b.connect();
    } else {
      await b.unmount();
      b.socket.connect();
      await b.mount();
    }
    await waitFor(async () => (await a.serverText()) === `${BASE}B offline\n`, "relay to receive the offline text");
    await waitFor(() => a.editorText() === `${BASE}B offline\n`, "A to receive the offline text");
    expect(b.vault.files.get(vaultPath)).toBe(`${BASE}B offline\n`);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("merges text typed while disconnected with a teammate's edit after a remount", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    await typeOffline(b);
    await b.unmount();
    a.replace(0, 0, "A online\n");
    const merged = `A online\n${BASE}B offline\n`;
    await waitFor(async () => (await a.serverText()).includes("A online"), "relay to materialize A's edit");
    b.socket.connect();
    await b.mount();
    await waitFor(async () => (await a.serverText()) === merged, "relay to merge both edits");
    await waitFor(() => b.vault.files.get(vaultPath) === merged, "B to materialize the merged text");
    expect(b.conflictCopies()).toEqual([]);
  });

  it.each([false, true])("does not mix an open note into another that took its name while offline (unsent text: %s)", { timeout: 30_000 }, async (unsent) => {
    const { a, b } = await sharedNote();
    if (unsent) await typeOffline(b);
    else b.socket.disconnect();
    await a.renameNote("moved.md");
    await a.createNote(NOTE, "replacement\n");
    await waitFor(async () => (await a.serverText()) === "replacement\n", "relay to store the replacement");
    b.socket.connect();
    await waitFor(() => b.vault.files.get(vaultPath) === "replacement\n", "B to receive the replacement");
    await settle(1_500);
    expect(await a.serverText()).toBe("replacement\n");
    expect(b.conflictCopies()).toEqual(unsent ? [`${BASE}B offline\n`] : []);
  });

  it("keeps text typed while disconnected when a teammate deleted the note", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    await typeOffline(b);
    await a.deleteNote(NOTE);
    b.socket.connect();
    await waitFor(() => !b.vault.files.has(vaultPath), "B to remove the deleted note");
    await settle(1_000);
    expect(b.conflictCopies()).toEqual([`${BASE}B offline\n`]);
    expect(await a.serverPaths()).toEqual([]);
  });

  it("sends text typed while disconnected to the note under the name a teammate gave it", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNote();
    await typeOffline(b);
    await a.renameNote("moved.md");
    b.socket.connect();
    await waitFor(async () => (await a.serverTextAt("moved.md")) === `${BASE}B offline\n`, "relay to receive the offline text");
    await settle(2_000);
    for (const device of [a, b]) expect(Object.fromEntries(device.vault.files)).toEqual({ [`${MOUNT}/moved.md`]: `${BASE}B offline\n` });
    expect(await a.serverPaths()).toEqual(["moved.md"]);
  });

  it("keeps text typed while disconnected as a copy when an older relay cannot tell that a teammate moved the note", { timeout: 30_000 }, async () => {
    const restoreIdentities = withoutFileIdentities();
    try {
      const { a, b } = await sharedNote();
      await typeOffline(b);
      await a.renameNote("moved.md");
      b.socket.connect();
      await waitFor(() => b.vault.files.has(`${MOUNT}/moved.md`), "B to receive the moved note");
      await settle(2_000);
      expect(b.conflictCopies()).toEqual([`${BASE}B offline\n`]);
      expect(await a.serverPaths()).toEqual(["moved.md"]);
      expect(await a.serverTextAt("moved.md")).toBe(BASE);
    } finally {
      restoreIdentities();
    }
  });
});
