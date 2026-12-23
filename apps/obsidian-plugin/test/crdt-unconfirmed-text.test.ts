// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { BASE, MOUNT, NOTE, replaceNote, settle, sharedNote, sharedNoteClosedOnB, typeOffline, vaultPath, waitFor } from "./crdtTwoClientWorld.js";

describe("CRDT two-client: text the relay may not have", () => {
  it.each([
    ["unmount", "delete"], ["unmount", "replace"], ["quit", "delete"], ["quit", "replace"]
  ])("keeps a closed note's offline edit after %s when a teammate then does a %s", { timeout: 30_000 }, async (how, change) => {
    const { a, b: first } = await sharedNoteClosedOnB();
    let b = first;
    b.socket.disconnect();
    b.saveClosedNote(`${BASE}B offline\n`);
    await settle(1_000);
    if (how === "unmount") await b.unmount();
    else {
      // A server switch saves the documents before anything else goes away.
      await b.crdt.dispose();
      b = await b.restart();
    }
    await settle(100);
    if (change === "delete") await a.deleteNote(NOTE);
    else await replaceNote(a);
    if (how === "unmount") {
      b.socket.connect();
      await b.mount();
    } else {
      await b.scanLocalEdits();
      b.connect();
    }
    await waitFor(() => b.vault.files.get(vaultPath) === (change === "delete" ? undefined : "replacement\n"), "B to apply the change");
    await settle(1_000);
    expect(b.conflictCopies()).toEqual([`${BASE}B offline\n`]);
    if (change === "replace") expect(await a.serverText()).toBe("replacement\n");
  });

  it.each(["unmount", "restart"])("shares text typed and renamed while disconnected after %s", { timeout: 30_000 }, async (how) => {
    const { a, b: first } = await sharedNote();
    let b = first;
    await typeOffline(b);
    b.controller.unbindRoom(b.room.roomId);
    await b.recordOfflineRename(NOTE, "renamed.md");
    if (how === "unmount") {
      await b.unmount();
      b.socket.connect();
      await b.mount();
    } else {
      b = await b.restart();
      await b.scanLocalEdits();
      b.connect();
    }
    await waitFor(async () => (await a.serverPaths()).includes("renamed.md"), "relay to apply the rename");
    await waitFor(async () => (await a.serverTextAt("renamed.md")) === `${BASE}B offline\n`, "relay to receive the offline text");
    expect(b.vault.files.get(`${MOUNT}/renamed.md`)).toBe(`${BASE}B offline\n`);
    expect(b.conflictCopies()).toEqual([]);
  });

  it.each([["quit", "delete"], ["quit", "move"], ["drop", "delete"], ["drop", "move"]])(
    "makes no copy of text the relay already has after a %s and a teammate's %s", { timeout: 30_000 }, async (how, change) => {
      const { a, b: first } = await sharedNote();
      let b = first;
      b.type("B online\n");
      b.saveEditor();
      await waitFor(async () => (await a.serverText()) === `${BASE}B online\n`, "relay to materialize B's text");
      await settle(500);
      if (how === "quit") b = await b.restart();
      else b.socket.disconnect();
      if (change === "delete") await a.deleteNote(NOTE);
      else await a.renameNote("moved.md");
      if (how === "quit") await b.scanLocalEdits();
      b.connect();
      await waitFor(() => !b.vault.files.has(vaultPath), "B to apply the change");
      await settle(1_000);
      expect(b.conflictCopies()).toEqual([]);
    });

  it.each([false, true])("shares text typed on a dead connection after a remount (teammate edits meanwhile: %s)", { timeout: 30_000 }, async (later) => {
    const { a, b } = await sharedNote();
    b.setDeadLink(true);
    b.type("B unheard\n");
    b.saveEditor();
    await settle(1_000);
    await b.unmount();
    b.setDeadLink(false);
    if (later) {
      a.type("A later\n");
      await waitFor(async () => (await a.serverText()).includes("A later"), "relay to materialize A's edit");
    }
    await b.mount();
    await waitFor(async () => (await a.serverText()).includes("B unheard"), "relay to receive the unheard text");
    await settle(500);
    expect((await a.serverText()).split("\n").sort()).toEqual(["", ...(later ? ["A later"] : []), "B unheard", "shared baseline"]);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("does not repeat text received while the room was read-only", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    let b = await first.restart();
    b.room.canPushLocalEdits = false;
    a.type("A later\n");
    await waitFor(async () => (await a.serverText()).includes("A later"), "relay to materialize A's edit");
    await b.scanLocalEdits();
    b.connect();
    await waitFor(() => b.vault.files.get(vaultPath) === `${BASE}A later\n`, "B to receive A's edit");
    await settle(500);
    b.room.canPushLocalEdits = true;
    b = await b.restart();
    b.vault.files.set(vaultPath, `${BASE}A later\nB edit\n`);
    await b.scanLocalEdits();
    b.connect();
    await settle(2_500);
    expect((await a.serverText()).match(/A later/g)).toHaveLength(1);
    expect([await a.serverText(), ...b.conflictCopies()].join("")).toContain("B edit\n");
  });
});
