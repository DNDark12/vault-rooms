// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { VaultSyncEngine } from "../src/syncClient.js";
import {
  BASE, NOTE, replaceNote, settle, sharedNote, sharedNoteClosedOnB, typeOffline, vaultPath, waitFor, withoutFileIdentities
} from "./crdtTwoClientWorld.js";

describe("CRDT two-client: a saved document only joins the note it came from", () => {
  let restoreIdentities: (() => void) | undefined;
  afterEach(() => {
    restoreIdentities?.();
    restoreIdentities = undefined;
  });

  it("keeps a replacement empty when the old note was tracked before its first materialized edit", { timeout: 30_000 }, async () => {
    restoreIdentities = withoutFileIdentities();
    const { a, b: first } = await sharedNote();
    await typeOffline(first);
    const b = await first.restart();
    const emptyHash = await VaultSyncEngine.sha256("");
    b.room.files[NOTE] = { serverVersion: 1, serverSha256: emptyHash, localSha256: emptyHash, dirty: false };
    await a.renameNote("moved.md");
    await a.createNote(NOTE, "");
    await b.scanLocalEdits();
    b.connect();

    await waitFor(() => b.vault.files.get(vaultPath) === "", "B to adopt the empty replacement");
    await settle(1_000);
    expect(await a.serverText()).toBe("");
    expect(await a.serverTextAt("moved.md")).toBe(BASE);
    expect(b.conflictCopies()).toContain(`${BASE}B offline\n`);
    expect(b.room.pendingCrdtTextPaths).not.toContain(NOTE);
  });

  it.each([false, true])("keeps an old note out of the one that took its name on a relay without file identities (unsent text: %s)", { timeout: 30_000 }, async (unsent) => {
    restoreIdentities = withoutFileIdentities();
    const { a, b: first } = await sharedNote();
    if (unsent) await typeOffline(first);
    const b = await first.restart();
    await replaceNote(a);
    await b.scanLocalEdits();
    b.connect();
    await waitFor(() => b.vault.files.get(vaultPath) === "replacement\n", "B to receive the replacement");
    await b.openEditor();
    await settle(1_500);
    expect(await a.serverText()).toBe("replacement\n");
    expect(await a.serverTextAt("moved.md")).toBe(BASE);
    if (unsent) expect(b.conflictCopies()).toContain(`${BASE}B offline\n`);
  });

  it("keeps an open note out of the one that took its name on a relay without file identities", { timeout: 30_000 }, async () => {
    restoreIdentities = withoutFileIdentities();
    const { a, b } = await sharedNote();
    await typeOffline(b);
    await replaceNote(a);
    b.socket.connect();
    await waitFor(() => b.editorText() === "replacement\n", "B's editor to show the replacement");
    await settle(1_500);
    expect(await a.serverText()).toBe("replacement\n");
    expect(b.conflictCopies()).toContain(`${BASE}B offline\n`);
  });

  it("still merges text typed while disconnected on a relay without file identities", { timeout: 30_000 }, async () => {
    restoreIdentities = withoutFileIdentities();
    const { a, b: first } = await sharedNote();
    await typeOffline(first);
    const b = await first.restart();
    a.type("A later\n");
    await waitFor(async () => (await a.serverText()).includes("A later"), "relay to materialize A's edit");
    await b.scanLocalEdits();
    b.connect();
    await waitFor(async () => (await a.serverText()).includes("B offline"), "relay to receive the offline text");
    await settle(500);
    expect((await a.serverText()).split("\n").sort()).toEqual(["", "A later", "B offline", "shared baseline"]);
    expect(b.conflictCopies()).toEqual([]);
  });

  it("keeps an old note tracked before file identities existed out of the one that took its name", { timeout: 30_000 }, async () => {
    const { a, b: first } = await sharedNote();
    const b = await first.restart();
    delete b.room.files[NOTE]!.fileIdentity;
    await replaceNote(a);
    await b.scanLocalEdits();
    b.connect();
    await waitFor(() => b.vault.files.get(vaultPath) === "replacement\n", "B to receive the replacement");
    await b.openEditor();
    await settle(1_500);
    expect(await a.serverText()).toBe("replacement\n");
  });

  it.each([1, 2])("checks a note opened after the connection dropped before sending it (run %s)", { timeout: 30_000 }, async () => {
    const { a, b } = await sharedNoteClosedOnB();
    b.dropConnection(3_000);
    await settle(100);
    void b.openEditor();
    await waitFor(() => b.sessionOpen(), "B to open the note offline");
    await replaceNote(a);
    await waitFor(() => b.socket.getState() === "connected", "B to reconnect by itself", 8_000);
    await waitFor(() => b.vault.files.get(vaultPath) === "replacement\n", "B to receive the replacement");
    await settle(1_500);
    expect(await a.serverText()).toBe("replacement\n");
  });

  it.each([false, true])("downloads a replaced note again when the first download failed (unsent text: %s)", { timeout: 30_000 }, async (unsent) => {
    const { a, b: first } = await sharedNote();
    let b = first;
    if (unsent) {
      await typeOffline(first);
      b = await first.restart();
      await b.scanLocalEdits();
    } else b.socket.disconnect();
    await replaceNote(a);
    const api = (b.socket as unknown as { deps: { getApi(): { readFile(...args: unknown[]): Promise<unknown> } } }).deps.getApi();
    const readFile = api.readFile.bind(api);
    let failures = 0;
    api.readFile = (...args) => args[1] === NOTE && failures++ === 0 ? Promise.reject(new Error("network")) : readFile(...args);
    b.connect();
    await waitFor(() => failures > 0, "the first download to fail");
    await settle(500);
    const session = await a.crdt.ensureSession(a.room.roomId, NOTE);
    session.ytext.insert(0, "A again\n");
    await waitFor(() => b.vault.files.get(vaultPath) === "A again\nreplacement\n", "B to receive the note");
    expect(await a.serverText()).toBe("A again\nreplacement\n");
    expect(b.conflictCopies()).toEqual(unsent ? [`${BASE}B offline\n`] : []);
  });
});
