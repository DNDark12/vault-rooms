import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { INDEX_DOC, keyCommitment, MeshNode, newRoomKey, nextVersion, randomId, RoomReplica, safeRoomPath, sealUpdate, STORE_LIMITS, WorkspaceChain, wrapRoomKey } from "@vault-rooms/secure";
import { createRoom, founder, invite, Network, type TestDevice } from "@vault-rooms/secure/testkit";
import { RoomFolder, type RoomFolderChanges, type RoomFolderOptions, type RoomFolderState } from "../../src/mesh/roomFolder.js";
import { DiskStore, fileNameOf } from "../../src/mesh/diskStore.js";
import { MemoryFiles } from "./memoryFiles.js";
import { folderProblem } from "../../src/mesh/roomPaths.js";
import { MemoryVault } from "./memoryVault.js";

/** The next file ids, when a test needs them in a fixed order (a clash is settled by id order); random otherwise. */
const forcedFileIds = vi.hoisted(() => [] as string[]);
vi.mock("@vault-rooms/secure", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@vault-rooms/secure")>();
  return { ...actual, randomId: (kind: Parameters<typeof actual.randomId>[0]) => (kind === "f" && forcedFileIds.length ? forcedFileIds.shift()! : actual.randomId(kind)) };
});
afterEach(() => void (forcedFileIds.length = 0));

interface Pc {
  device: TestDevice;
  node: MeshNode;
  replica: RoomReplica;
  vault: MemoryVault;
  folder: RoomFolder;
  folderPath: string;
  /** The room's folder is hidden (see hide): clashes reach no folder, as with the plugin. */
  hidden: boolean;
  notices: string[];
  saved: { state: RoomFolderState | null; saves: unknown };
  /** The stored saves can't be read, or written (a locked file, say). */
  savesLocked?: "read" | "write";
  /** The stored state can't be read (a locked file, say). */
  stateLocked?: boolean;
  bound: Set<string>;
  gone: string[];
  /** What the user answers when asked whether many deletions go out (asked: how many), once confirmGate settles. */
  deleteAnswer?: boolean;
  confirmGate?: Promise<void>;
  asked?: number[];
}

function setup(raeRole: "read" | "write" = "read") {
  const { chain, ws, admin: ana } = founder();
  const { joiner: cy } = invite(chain, ana, { userName: "Cy" });
  const { joiner: rae } = invite(chain, ana, { userName: "Rae" });
  const { roomId, key } = createRoom(chain, ana, "Team", { [cy.userId]: "write", [rae.userId]: raeRole });
  const net = new Network();
  const pcs = new Map<string, Pc>();
  /** A computer's room folder, on its replica. */
  const folderOf = (pc: Pc): RoomFolder => {
    const folder = new RoomFolder({
      folder: pc.folderPath,
      replica: pc.replica,
      vault: pc.vault,
      deviceName: pc.device.name,
      savesEveryMs: 0,
      isBound: (id) => pc.bound.has(id),
      folderGone: () => void pc.gone.push(pc.folderPath),
      loadState: async () => {
        if (pc.stateLocked) throw new Error("EBUSY");
        return pc.saved.state;
      },
      saveState: async (state) => {
        pc.saved.state = structuredClone(state);
      },
      loadSaves: async () => {
        if (pc.savesLocked === "read") throw new Error("EBUSY");
        return pc.saved.saves;
      },
      saveSaves: async (saves) => {
        if (pc.savesLocked === "write") throw new Error("EBUSY");
        pc.saved.saves = structuredClone(saves);
      },
      notify: (message) => pc.notices.push(message),
      confirmDeletions: async (count) => {
        (pc.asked ??= []).push(count);
        await pc.confirmGate;
        return pc.deleteAnswer ?? true;
      },
      log: (message) => process.env.FOLDER_LOG && console.log(`[${pc.device.name}] ${message}`),
      now: () => new Date("2026-10-26T12:30:00Z")
    });
    pc.vault.listener = {
      write: (path) => void folder.onLocalWrite(path),
      delete: (path) => void folder.onLocalDelete(path),
      rename: (from, to) => void folder.onLocalRename(from, to)
    };
    return folder;
  };
  /** A computer with this room's folder. `restart`: the same computer starting again (its stored envelopes kept). */
  const make = (device: TestDevice, folderPath: string, vault = new MemoryVault(), restart?: Pc): Pc => {
    restart?.replica.destroy();
    // As the plugin tells the folder (see MeshService.roomActivity): an envelope stored, for its note only (an index
    // change: what changed in the index; an attachment: the files using it), and a key that came in.
    const changed = (env: { k: string; doc?: string; author?: string; id?: string }) => {
      const folder = pcs.get(device.id)?.folder;
      if (env.k === "b") folder?.blobArrived(`${env.author}/${env.id}`);
      else folder?.remoteChanged(env.doc);
    };
    const node = restart?.node ?? new MeshNode(WorkspaceChain.load(chain.all()), device.id, {
      envelope: (env) => {
        pcs.get(device.id)?.replica.receive(env);
        changed(env);
      },
      stored: changed,
      wraps: () => {
        const pc = pcs.get(device.id);
        if (pc?.replica.refreshKeys()) pc.folder.remoteChanged();
      }
    });
    const replica = new RoomReplica(node, roomId, { sign: device.sign, agree: device.agree }, {
      clash: (docId, version) => {
        const pc = pcs.get(device.id);
        return pc && !pc.hidden ? pc.folder.noteClashed(docId, version) : false;
      }
    });
    const saved = { state: restart?.saved.state ?? null, saves: restart?.saved.saves ?? null };
    const pc: Pc = { device, node, replica, vault, folderPath, hidden: false, notices: [], saved, bound: new Set(), gone: [], folder: undefined as unknown as RoomFolder };
    pc.folder = folderOf(pc);
    pcs.set(device.id, pc);
    return pc;
  };
  /** Hide a computer's room folder (being moved, say): it stops, and clashes reach no folder until it is shown again. */
  const hide = async (pc: Pc) => {
    pc.hidden = true;
    await pc.folder.stop();
  };
  /** Show it again: a new folder on the same replica. */
  const show = async (pc: Pc) => {
    pc.folder = folderOf(pc);
    pc.hidden = false;
    await pc.folder.start();
  };
  const giveKey = (from: Pc, to: TestDevice) => from.node.addWrap(wrapRoomKey(ws, roomId, 1, key, { id: to.id, agree: to.agree.publicKey }, ana.sign));
  /** Run until the network and every folder are quiet. */
  const settle = async () => {
    for (let round = 0; round < 6; round++) {
      net.pump();
      for (const pc of pcs.values()) await pc.folder.settled();
    }
  };
  return { ws, ana, cy, rae, roomId, key, net, make, giveKey, settle, hide, show };
}

const text = (vault: MemoryVault, path: string) => vault.text(path);

describe("reported file regressions", () => {
  it("retries a rejected guarded write and reconciles a timestamp-preserving edit", async () => {
    const { s, a, c } = await pair({ "Plan.md": "OLD" });
    const before = c.vault.stat("Team/Plan.md");
    c.vault.files.set("Team/Plan.md", new Uint8Array(Buffer.from("NEW")));
    expect(c.vault.stat("Team/Plan.md")).toEqual(before);
    await a.vault.writeText("Team/Plan.md", "NET");
    await s.settle();
    expect(c.vault.text("Team/Plan.md")).toBe("NEW");
    expect(c.folder.health().failing).toContain("Plan.md");
    const deadline = Date.now() + 8000;
    while (c.folder.health().failing.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.values()].map((bytes) => Buffer.from(bytes).toString()).sort()).toEqual(["NET", "NEW"]);
    expect(c.folder.health().failing).toEqual([]);
  });

  it.each([160, 200, 6800])("holds a new note at its original path when the room has only %s bytes free", async (remaining) => {
    const { s, a, c } = await pair({});
    const limit = STORE_LIMITS.roomDocBytes;
    try {
      STORE_LIMITS.roomDocBytes = remaining;
      await a.vault.writeText("Team/New.md", "hello".repeat(1000));
      await s.settle();
      expect(a.vault.text("Team/New.md")).toBe("hello".repeat(1000));
      expect(a.vault.files.size).toBe(1);
      expect(c.replica.files().size).toBe(0);
      expect(a.folder.health().rejected).toEqual([{ path: "New.md", reason: expect.stringContaining("storage is full") }]);
      STORE_LIMITS.roomDocBytes = limit;
      a.folder.retryNow();
      await s.settle();
      expect(c.vault.text("Team/New.md")).toBe("hello".repeat(1000));
      expect(a.folder.health().heldBack).toEqual([]);
    } finally { STORE_LIMITS.roomDocBytes = limit; }
  });

  it("takes a file spelled otherwise on disk for the tracked one, as Windows keeps a folder's old case", async () => {
    const { s, a, c } = await pair({ "projects/x.md": "x" });
    await a.vault.rename("Team/projects/x.md", "Team/Projects/x.md");
    await s.settle();
    // After a restart on Windows, Cy's disk still has the folder as "projects": her vault lists the file that way.
    const bytes = c.vault.files.get("Team/Projects/x.md")!;
    c.vault.files.delete("Team/Projects/x.md");
    c.vault.files.set("Team/projects/x.md", bytes);
    c.folder.retryNow();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.replica.files().values()].map((entry) => entry.path)).toEqual(["Projects/x.md"]);
      expect([...pc.vault.files.keys()].filter((path) => path.includes("conflict"))).toEqual([]);
    }
    expect([...c.vault.files.keys()]).toEqual(["Team/Projects/x.md"]);
    expect(c.vault.text("Team/Projects/x.md")).toBe("x");
  });

  it("still deletes for everyone a file deleted just before its room's folder was moved", async () => {
    const { s, a, c } = await pair({ "Plan.md": "x", "Other.md": "y" });
    await a.vault.trash("Team/Plan.md"); // its deletion waits a moment
    // The folder is moved: the plugin says so, then stops the room (to start it at its new place).
    a.folder.folderMoved();
    for (const [path, bytes] of [...a.vault.files]) {
      a.vault.files.delete(path);
      a.vault.files.set(path.replace("Team/", "Moved/"), bytes);
    }
    a.vault.folders.delete("Team");
    await a.folder.stop();
    await s.settle();
    expect([...c.replica.files().values()].map((entry) => entry.path)).toEqual(["Other.md"]);
    expect(a.gone).toEqual([]);
  });

  it("tells once that a change can't be shared, not on every save while it can't", async () => {
    const { s, a } = await pair({ "Plan.md": "small" });
    const limit = STORE_LIMITS.roomDocBytes;
    try {
      STORE_LIMITS.roomDocBytes = 10;
      for (const text of ["one long change", "two long changes", "three long changes"]) {
        await a.vault.writeText("Team/Plan.md", text);
        await s.settle();
      }
      expect(a.notices.filter((notice) => notice.includes("couldn't be shared"))).toHaveLength(1);
    } finally { STORE_LIMITS.roomDocBytes = limit; }
  });

  it("preserves a local edit with unchanged size and timestamp when its shared file is deleted", async () => {
    const { s, a, c } = await pair({ "Plan.md": "OLD" });
    const before = c.vault.stat("Team/Plan.md");
    c.vault.files.set("Team/Plan.md", new Uint8Array(Buffer.from("NEW")));
    expect(c.vault.stat("Team/Plan.md")).toEqual(before);
    await a.vault.trash("Team/Plan.md");
    await s.settle();
    expect(c.vault.trashed).not.toContain("Team/Plan.md");
    expect(c.vault.text("Team/Plan.md")).toBe("NEW");
    expect(a.vault.text("Team/Plan.md")).toBe("NEW");
  });

  it("reports and retries a failed read when an untracked file is renamed into a supported type", async () => {
    const { s, a, c } = await pair({});
    await a.vault.writeText("Team/New.tmp", "renamed content");
    await s.settle();
    a.vault.failReads = (path) => path === "Team/New.md";
    await a.vault.rename("Team/New.tmp", "Team/New.md");
    await s.settle();
    expect(a.folder.health().failing).toContain("New.md");
    a.vault.failReads = undefined;
    const deadline = Date.now() + 8000;
    while (a.folder.health().failing.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    await s.settle();
    expect(c.vault.text("Team/New.md")).toBe("renamed content");
    expect(a.folder.health().failing).toEqual([]);
    expect(a.folder.health().heldBack).toEqual([]);
  });

  for (const when of ["startup", "addition", "rename"] as const) it(`keeps case-distinct physical files on ${when}`, async () => {
    const initial: Record<string, string> = when === "startup" ? { "A.md": "UPPER", "a.md": "lower" } : when === "rename" ? { "A.md": "UPPER", "other.md": "lower" } : { "A.md": "UPPER" };
    const { s, a, c } = await pair(initial);
    if (when === "addition") await a.vault.writeText("Team/a.md", "lower");
    if (when === "rename") await a.vault.rename("Team/other.md", "Team/a.md");
    await s.settle();
    for (const pc of [a, c]) {
      const entries = [...pc.replica.files()];
      expect(entries).toHaveLength(2);
      expect(new Set(entries.map(([, entry]) => entry.path.toLowerCase())).size).toBe(2);
      expect(entries.map(([id]) => pc.replica.noteText(id)).sort()).toEqual(["UPPER", "lower"]);
      expect(entries.map(([, entry]) => pc.vault.text(`Team/${entry.path}`)).sort()).toEqual(["UPPER", "lower"]);
    }
  });

  for (const bound of [false, true]) it(`keeps OLD in an ${bound ? "open editor" : "unbound note"} while dependencies wait, then writes XNEW directly`, async () => {
    const { s, a, c } = await pair({ "Plan.md": "OLD" });
    const id = [...a.replica.files().keys()][0]!;
    const observed: string[] = [];
    if (bound) {
      c.bound.add(id);
      c.replica.noteDoc(id).getText("content").observe(() => {
        const value = c.replica.noteText(id);
        observed.push(value);
        void c.vault.writeText("Team/Plan.md", value);
      });
    }
    const source = new Y.Doc();
    Y.applyUpdate(source, Y.encodeStateAsUpdate(a.replica.noteDoc(id)));
    const baseline = Y.encodeStateVector(source);
    source.transact(() => { source.getText("content").delete(0, 3); source.getText("content").insert(0, "X"); });
    const missing = Y.encodeStateAsUpdate(source, baseline);
    const afterX = Y.encodeStateVector(source);
    source.getText("content").insert(1, "NEW");
    const dependent = Y.encodeStateAsUpdate(source, afterX);
    const clock = a.node.store.maxClock(s.roomId, id, s.ana.id);
    const seal = (n: number, bytes: Uint8Array) => sealUpdate({ ws: s.ws, room: s.roomId, n: 1, key: s.key, author: s.ana.sign }, id, clock + n, bytes);
    const from = c.vault.written.length;
    a.node.publish(seal(2, dependent));
    await s.settle();
    expect(c.replica.isComplete(id)).toBe(true); // held whole: nothing half applied
    expect(c.folder.noteIdAt("Team/Plan.md")).toBe(id);
    expect(c.replica.noteText(id)).toBe("OLD");
    expect(observed).toEqual([]);
    expect(c.vault.text("Team/Plan.md")).toBe("OLD");
    a.node.publish(seal(1, missing));
    await s.settle();
    expect(c.replica.isComplete(id)).toBe(true);
    if (bound) expect(observed).toEqual(["XNEW"]);
    expect(c.vault.written.slice(from).filter((file) => file.path === "Team/Plan.md").map((file) => file.text)).toEqual(["XNEW"]);
  });

  for (const correction of ["rename", "delete"]) it(`clears an invalid local name after ${correction}`, async () => {
    const { s, a } = await pair();
    await a.vault.writeText("Team/bad?.md", "kept");
    await s.settle();
    expect(a.folder.health().heldBack).toContain("bad?.md");
    if (correction === "rename") await a.vault.rename("Team/bad?.md", "Team/good.md");
    else await a.vault.trash("Team/bad?.md");
    await s.settle();
    expect(a.folder.health().heldBack).toEqual([]);
    if (correction === "rename") expect(a.replica.noteText(a.folder.noteIdAt("Team/good.md")!)).toBe("kept");
  });

  it("keeps an untracked case variant as a local copy when a reader receives a case-only rename", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team"), r = s.make(s.rae, "Team");
    await a.vault.writeText("Team/A.md", "UPPER");
    s.giveKey(a, s.ana); s.giveKey(a, s.rae); a.replica.refreshKeys();
    await a.folder.start(); s.net.link(a.node, r.node); await s.settle();
    r.replica.refreshKeys(); await r.folder.start(); await s.settle();
    await r.vault.writeText("Team/a.md", "local lower"); await s.settle();
    await a.vault.rename("Team/A.md", "Team/a.md"); await s.settle();
    expect(r.vault.text("Team/a.md")).toBe("UPPER");
    const copy = [...r.vault.files.keys()].find((path) => path !== "Team/a.md" && r.vault.text(path) === "local lower");
    expect(copy).toBeDefined();
    expect(r.folder.health().failing).toEqual([]);
    await s.settle();
    expect(r.vault.text(copy!)).toBe("local lower");
  });

  for (const path of ["Plan.md", "scan.pdf"]) it(`retries a failed tracked save read of ${path} without another event`, async () => {
    const { s, a, c } = await pair({ [path]: "old" });
    let locked = true;
    a.vault.failReads = (file) => locked && file === `Team/${path}`;
    await a.vault.writeText(`Team/${path}`, "new");
    await a.folder.settled();
    expect(a.folder.health().failing).toContain(path);
    locked = false;
    await until(() => a.folder.health().failing.length === 0);
    await s.settle();
    expect(c.vault.text(`Team/${path}`)).toBe("new");
  });

  for (const path of ["Plan.md", "scan.pdf"]) it(`holds back an oversized tracked ${path} without reading content`, async () => {
    const { s, a, c } = await pair({ [path]: "old" });
    const stat = a.vault.stat.bind(a.vault);
    vi.spyOn(a.vault, "stat").mockImplementation((file) => { const info = stat(file); return info && file === `Team/${path}` ? { ...info, size: 1024 ** 3 } : info; });
    const reads = vi.spyOn(a.vault, path.endsWith(".md") ? "readText" : "readBytes");
    await a.vault.writeText(`Team/${path}`, "huge replacement");
    await s.settle();
    expect(reads).not.toHaveBeenCalled();
    expect(a.folder.health().heldBack).toContain(path);
    expect(c.vault.text(`Team/${path}`)).toBe("old");
  });

  it("keeps a shareable recovery copy when its directory leaves no suffix space", async () => {
    const path = `${"a".repeat(119)}/${"b".repeat(119)}/${"c".repeat(119)}/${"d".repeat(32)}.md`;
    expect(safeRoomPath(path)).toBe(path);
    const { s, a, c } = await pair({ [path]: "base" });
    a.folder.noteClashed([...a.replica.files().keys()][0]!, "saved local version");
    await s.settle();
    const copy = [...a.replica.files().values()].find((entry) => entry.path.includes("(conflict"))!;
    expect(safeRoomPath(copy.path)).toBe(copy.path);
    expect(a.vault.text(`Team/${copy.path}`)).toBe("saved local version");
    expect(c.vault.text(`Team/${copy.path}`)).toBe("saved local version");
  });

  it("keeps new size, type and quota rejections in health until fixed or removed", async () => {
    const { s, a } = await pair();
    const stat = a.vault.stat.bind(a.vault);
    let oversized = true;
    vi.spyOn(a.vault, "stat").mockImplementation((path) => { const info = stat(path); return info && oversized && path.endsWith("large.pdf") ? { ...info, size: 1024 ** 3 } : info; });
    await a.vault.writeText("Team/large.pdf", "small now");
    await a.vault.writeText("Team/run.exe", "unshared");
    await s.settle();
    expect(a.folder.health().heldBack.sort()).toEqual(["large.pdf", "run.exe"]);
    expect(a.folder.health().rejected?.map((item) => item.reason).join(" ")).toMatch(/too large.*type/);
    oversized = false;
    a.folder.retryNow();
    await a.vault.trash("Team/run.exe");
    await s.settle();
    expect(a.folder.health().heldBack).toEqual([]);
    const edit = vi.spyOn(a.replica, "editIndex").mockReturnValue("refused");
    await a.vault.writeText("Team/quota.md", "kept here");
    await s.settle();
    expect(a.folder.health().rejected).toEqual([{ path: "quota.md", reason: expect.stringContaining("storage is full") }]);
    edit.mockRestore();
    a.folder.retryNow();
    await s.settle();
    expect(a.folder.health().heldBack).toEqual([]);
  });

  it("puts back, and says so, a deletion or a rename the room refuses, and holds back an attachment it refuses", async () => {
    const { s, a, c } = await pair({ "gone.md": "one\n", "named.md": "two\n" });
    await a.vault.writeBytes("Team/pic.png", new Uint8Array([1, 2, 3]));
    await s.settle();
    // The room's storage is full: every change of its index is refused.
    const edit = vi.spyOn(a.replica, "editIndex").mockReturnValue("refused");
    await a.vault.trash("Team/gone.md");
    await a.vault.rename("Team/named.md", "Team/renamed.md");
    await a.vault.writeBytes("Team/pic.png", new Uint8Array([4, 5, 6]));
    await s.settle();
    edit.mockRestore();
    expect(a.vault.text("Team/gone.md")).toBe("one\n");
    expect(a.vault.text("Team/named.md")).toBe("two\n");
    expect(a.vault.files.has("Team/renamed.md")).toBe(false);
    expect(a.folder.health().heldBack).toEqual(["pic.png"]);
    expect(a.notices.some((message) => message.includes("storage may be full"))).toBe(true);
    expect([...c.replica.files().values()].map((entry) => entry.path).sort()).toEqual(["gone.md", "named.md", "pic.png"]);
  });

  it("doesn't share a file written and deleted while the folder was busy as the one renamed to its name after", async () => {
    const { s, a, c } = await pair({ "Two.md": "two\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // New.md is written, deleted, and Two.md renamed to its name, all before the folder gets to New.md's write.
    await a.vault.writeText("Team/New.md", "new\n");
    await a.vault.trash("Team/New.md");
    await a.vault.rename("Team/Two.md", "Team/New.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    // Two.md's text went out once, under its own entry (renamed): never as New.md's.
    expect([...a.replica.entries().values()].map((entry) => `${entry.path}${entry.deleted ? " (deleted)" : ""}`).sort()).toEqual(["Busy.md", "New.md"]);
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/New.md"]);
    expect(c.vault.text("Team/New.md")).toBe("two\n");
  });

  it("deletes for everyone a file renamed and then deleted while the folder was busy", async () => {
    const { s, a, c } = await pair({ "Old.md": "old\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Its deletion comes in before the folder got to the rename: it is of the renamed file, not of one it replaced.
    await a.vault.rename("Team/Old.md", "Team/Old 2.md");
    await a.vault.trash("Team/Old 2.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md"]);
  });

  it("takes a file renamed again, or deleted, before its first rename was put back for the same file", async () => {
    const { s, a, c } = await pair({ "Plan.md": "plan\n", "Old.md": "old\n", "Busy.md": "busy\n" });
    a.node.store.setUnreadable(s.roomId, INDEX_DOC, true);
    // The folder is busy (reading a large note, say) while Plan.md is renamed twice, and Old.md renamed and then
    // deleted: when it puts the first renames back, the files have moved on.
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await a.vault.rename("Team/Plan.md", "Team/Plan 2.md");
    await a.vault.rename("Team/Plan 2.md", "Team/Plan 3.md");
    await a.vault.rename("Team/Old.md", "Team/Old 2.md");
    await a.vault.trash("Team/Old 2.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    // Plan.md keeps its old name (once), and Old.md's deletion waits for the room's file list like any other.
    expect([...a.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/Plan.md"]);
    a.node.store.setUnreadable(s.roomId, INDEX_DOC, false);
    a.folder.remoteChanged(INDEX_DOC);
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/Plan.md"]);
    expect(c.vault.text("Team/Plan.md")).toBe("plan\n");
    expect(c.vault.text("Team/Busy.md")).toBe("busy\nmore\n");
  });

  for (const why of ["the room's file list isn't read", "it was renamed into another kind of file"]) {
    it(`doesn't move the file renamed onto a deleted file's name when putting that file's rename back (${why})`, async () => {
      const unread = why.includes("list");
      // X at A, W at D, of the same kind as the name X takes (so W's rename to it holds).
      const [A, B, D] = unread ? ["A.md", "B.md", "D.md"] : ["A.md", "B.txt", "D.txt"];
      const { s, a, c } = await pair({ [A]: "text of X\n", [D]: "text of W\n", "Busy.md": "busy\n" });
      if (unread) a.node.store.setUnreadable(s.roomId, INDEX_DOC, true);
      let release!: () => void;
      const slow = new Promise<void>((resolve) => (release = resolve));
      a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
      await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
      // While the folder is busy: X renamed to B and deleted, then W renamed to B. X's rename is to be put back, but B
      // holds W by then: W must not be moved to A.
      await a.vault.rename(`Team/${A}`, `Team/${B}`);
      await a.vault.trash(`Team/${B}`);
      await a.vault.rename(`Team/${D}`, `Team/${B}`);
      release();
      a.vault.gate = undefined;
      await s.settle();
      if (unread) {
        expect([...a.vault.files.keys()].sort()).toEqual(["Team/Busy.md", `Team/${D}`]);
        a.node.store.setUnreadable(s.roomId, INDEX_DOC, false);
        a.folder.remoteChanged(INDEX_DOC);
        await s.settle();
      }
      // X is deleted for everyone; W is where the user left it (a rename the room's list can't take yet is undone).
      const where = unread ? D : B;
      for (const pc of [a, c]) {
        expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", `Team/${where}`].sort());
        expect(pc.vault.text(`Team/${where}`)).toBe("text of W\n");
      }
    });
  }

  it("puts each file back under its own name when one was renamed twice and another onto its first new name", async () => {
    const { s, a, c } = await pair({ "A.md": "text of X\n", "D.md": "text of W\n", "Busy.md": "busy\n" });
    a.node.store.setUnreadable(s.roomId, INDEX_DOC, true);
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // X: A to B to C; W: D to B. Nothing can be renamed while the list isn't read: both go back where they were.
    await a.vault.rename("Team/A.md", "Team/B.md");
    await a.vault.rename("Team/B.md", "Team/C.md");
    await a.vault.rename("Team/D.md", "Team/B.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    expect([...a.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/Busy.md", "Team/D.md"]);
    expect(a.vault.text("Team/A.md")).toBe("text of X\n");
    expect(a.vault.text("Team/D.md")).toBe("text of W\n");
    a.node.store.setUnreadable(s.roomId, INDEX_DOC, false);
    a.folder.remoteChanged(INDEX_DOC);
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/Busy.md", "Team/D.md"]);
      expect(pc.vault.text("Team/A.md")).toBe("text of X\n");
      expect(pc.vault.text("Team/D.md")).toBe("text of W\n");
    }
  });

  it("doesn't read a file renamed onto a deleted file's name as that file's new text, when a pass runs before the rename is handled", async () => {
    const { s, a, c } = await pair({ "A.md": "text of X\n", "B.md": "text of Y\n", "Busy.md": "busy\n" });
    const edit = vi.spyOn(a.replica, "editIndex").mockReturnValue("refused");
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Y deleted, a pass queued (a retry, say), X renamed onto Y's name: the pass finds X's text at Y's name.
    await a.vault.trash("Team/B.md");
    a.folder.retryNow();
    await a.vault.rename("Team/A.md", "Team/B.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    // The room refused Y's deletion and X's rename: both are put back, each with its own text.
    edit.mockRestore();
    a.folder.retryNow();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/B.md", "Team/Busy.md"]);
      expect(pc.vault.text("Team/A.md")).toBe("text of X\n");
      expect(pc.vault.text("Team/B.md")).toBe("text of Y\n");
    }
  });

  for (const how of ["a save of it", "a pass over it"]) {
    it(`doesn't take what another file renamed onto a deleted file's name holds for that file, read during ${how}`, async () => {
      const { s, a, c } = await pair({ "X.md": "tag X\n", "Y.md": "tag Y\n" });
      const edit = vi.spyOn(a.replica, "editIndex").mockReturnValue("refused");
      // Y is being read (a slow disk) when it is deleted and X renamed onto its name: the read gives X's text.
      let reading!: () => void;
      const read = new Promise<void>((resolve) => (reading = resolve));
      let release!: () => void;
      const slow = new Promise<void>((resolve) => (release = resolve));
      a.vault.gate = (path) => {
        if (path !== "Team/Y.md") return undefined;
        reading();
        return slow;
      };
      if (how === "a save of it") await a.vault.writeText("Team/Y.md", "tag Y\nmore\n");
      else {
        a.vault.silently("Team/Y.md", "tag Y\nmore\n");
        a.folder.retryNow();
      }
      await read;
      await a.vault.trash("Team/Y.md");
      await a.vault.rename("Team/X.md", "Team/Y.md");
      release();
      a.vault.gate = undefined;
      await s.settle();
      // The room refused Y's deletion and X's rename: both are put back, each with its own text.
      edit.mockRestore();
      a.folder.retryNow();
      await s.settle();
      for (const pc of [a, c]) {
        expect([...pc.vault.files.keys()].sort()).toEqual(["Team/X.md", "Team/Y.md"]);
        expect(pc.vault.text("Team/X.md")).toBe("tag X\n");
        expect(pc.vault.text("Team/Y.md")).toMatch(/^tag Y\n/);
      }
    });
  }

  for (const how of ["written back under its old name", "shared again as a new file", "left as it was once the rename is put back"]) {
    it(`doesn't take a file renamed while the folder was busy for one missing, ${how}`, async () => {
      const { s, a, c } = await pair({ "X.md": "tag X\n", "Busy.md": "busy\n" });
      // A file the room doesn't share: the next retry looks for new files to share (see adoptLocalFiles).
      if (how.includes("new")) await a.vault.writeText("Team/run.exe", "no");
      await s.settle();
      // The room refuses the rename: the file goes back under its old name.
      const refused = how.includes("put back") ? vi.spyOn(a.replica, "editIndex").mockReturnValue("refused") : null;
      let release!: () => void;
      const slow = new Promise<void>((resolve) => (release = resolve));
      a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
      await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
      // Cy's edit of X arrives and a whole pass is queued, then the user renames X: the pass finds X missing under its
      // old name, and a file it doesn't know under the new one, before the rename is handled.
      await c.vault.writeText("Team/X.md", "tag X\nfrom Cy\n");
      await c.folder.settled();
      s.net.pump();
      a.folder.retryNow();
      await a.vault.rename("Team/X.md", "Team/R.md");
      release();
      a.vault.gate = undefined;
      await s.settle();
      const files = (pc: typeof a) => [...pc.vault.files.keys()].filter((path) => path.endsWith(".md")).sort();
      const name = refused ? "X.md" : "R.md";
      for (const pc of [a, c]) expect(files(pc)).toEqual(["Team/Busy.md", `Team/${name}`]);
      expect([...a.replica.files().values()].map((entry) => entry.path).sort()).toEqual(["Busy.md", name]);
      // Once the rename is handled, the file is looked at again where it is: Cy's edit reaches it.
      expect(a.vault.text(`Team/${name}`)).toBe("tag X\nfrom Cy\n");
      refused?.mockRestore();
    });
  }

  it("keeps tracking a file renamed while the folder was busy when someone else deleted it, so it is shared again, not left behind", async () => {
    const { s, a, c, link } = await pair({ "X.md": "tag X\n", "Busy.md": "busy\n" });
    link.cut();
    await c.vault.trash("Team/X.md");
    await c.folder.settled();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Cy's deletion arrives and a whole pass is queued; then Ana renames X, before the pass finds X missing.
    s.net.link(a.node, c.node);
    s.net.pump();
    a.folder.retryNow();
    await a.vault.rename("Team/X.md", "Team/R.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    // Ana was working on it (she made it moments ago), so her copy stays and is shared again, under its new name: not
    // left behind untracked because it was missing under its old name when Cy's deletion was applied.
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/R.md"]);
    expect(c.vault.text("Team/R.md")).toBe("tag X\n");
    expect(a.notices.some((message) => message.includes("deleted by someone else while you were working on it"))).toBe(true);
  });

  it("shares a file written and renamed under a deleted file's name as its own, and deletes the deleted one", async () => {
    const { s, a, c } = await pair({ "A.md": "text of X\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // X renamed into another kind of file (to be put back), deleted there, a new file written under that name and
    // renamed on: the deletion is X's, the new file is its own.
    await a.vault.rename("Team/A.md", "Team/B.txt");
    await a.vault.trash("Team/B.txt");
    await a.vault.writeText("Team/B.txt", "brand new\n");
    await a.vault.rename("Team/B.txt", "Team/C.txt");
    release();
    a.vault.gate = undefined;
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/C.txt"]);
    expect(c.vault.text("Team/C.txt")).toBe("brand new\n");
  });

  it("doesn't move a note onto a name whose deletion here is still pending", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "B.md": "tag Y\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Cy moves Y out of B's name and X into it; Ana, who hasn't applied that yet, deletes her B (Y). The pass must not
    // put X at B before that deletion is applied, or the deletion finds X there and spares Y.
    await c.vault.rename("Team/B.md", "Team/D.md");
    await c.vault.rename("Team/A.md", "Team/B.md");
    await c.folder.settled();
    s.net.pump();
    await a.vault.trash("Team/B.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/B.md", "Team/Busy.md"]);
      expect(pc.vault.text("Team/B.md")).toBe("tag X\n");
    }
  });

  it("doesn't move a note onto a name the user is renaming from here, nor take that rename for the note", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "B.md": "tag Y\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Cy moves Y out of B's name and X into it. Ana's pass applying that is queued, then Ana renames her B (Y) to E: the
    // pass must not put X at B meanwhile, or Ana's rename of B is taken for X.
    await c.vault.rename("Team/B.md", "Team/D.md");
    await c.vault.rename("Team/A.md", "Team/B.md");
    await c.folder.settled();
    s.net.pump();
    (a.folder as unknown as { queuePass(): void }).queuePass();
    await a.vault.rename("Team/B.md", "Team/E.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/B.md", "Team/Busy.md", "Team/E.md"]);
      expect(pc.vault.text("Team/B.md")).toBe("tag X\n");
      expect(pc.vault.text("Team/E.md")).toBe("tag Y\n");
    }
  });

  it("keeps a note aside under a name of its own when a new file took its old name before a refused rename was put back", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    const x = [...a.replica.files()].find(([, entry]) => entry.path === "A.md")![0];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // X renamed into another kind of file (to be put back), and a new note written under X's old name meanwhile.
    await a.vault.rename("Team/A.md", "Team/B.txt");
    await a.vault.writeText("Team/A.md", "tag NEW\n");
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    // X is still X, the new note its own: both texts on both computers, neither under the other's entry.
    expect(a.replica.noteText(x)).toBe("tag X\n");
    for (const pc of [a, c]) {
      const texts = [...pc.vault.files.keys()].filter((path) => path !== "Team/Busy.md").map((path) => pc.vault.text(path)).sort();
      expect(texts).toEqual(["tag NEW\n", "tag X\n"]);
    }
    // Told in full, though the refused rename was told of a moment before.
    expect(a.notices.some((message) => message.includes("A new file took the name"))).toBe(true);
  });

  it("keeps a note aside too when its rename to an unusable name is put back and a new file took its old name", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    const x = [...a.replica.files()].find(([, entry]) => entry.path === "A.md")![0];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await a.vault.rename("Team/A.md", "Team/bad?.md");
    await a.vault.writeText("Team/A.md", "tag NEW\n");
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    expect(a.replica.noteText(x)).toBe("tag X\n");
    for (const pc of [a, c]) {
      const texts = [...pc.vault.files.keys()].filter((path) => path !== "Team/Busy.md").map((path) => pc.vault.text(path)).sort();
      expect(texts).toEqual(["tag NEW\n", "tag X\n"]);
    }
  });

  it("tracks a note where it stands when neither its put-back nor keeping it aside can be made, the new file under its old name its own", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    const x = [...a.replica.files()].find(([, entry]) => entry.path === "A.md")![0];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await a.vault.rename("Team/A.md", "Team/B.txt");
    await a.vault.writeText("Team/A.md", "tag NEW\n");
    a.vault.failMoves = (from) => from === "Team/B.txt";
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    // Neither the put-back nor the move aside could be made: the file stays where the user put it, tracked there, so
    // the new file is shared as its own and not read as the note's edit; no mark of a move of the folder's own is left
    // to swallow a later rename of the user's from that name.
    expect(a.vault.text("Team/B.txt")).toBe("tag X\n");
    expect(a.replica.noteText(x)).toBe("tag X\n");
    expect([...c.vault.files.keys()].filter((path) => path !== "Team/Busy.md").map((path) => c.vault.text(path)).sort()).toEqual(["tag NEW\n", "tag X\n"]);
    expect((a.folder as unknown as { moving: Set<string> }).moving.size).toBe(0);
  });

  it("asks for a pass to move back a note that could be neither put back nor kept aside, and shows the moves failing meanwhile", async () => {
    const { s, a } = await pair({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await a.vault.rename("Team/A.md", "Team/B.txt");
    a.vault.failMoves = (from) => from === "Team/B.txt";
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    // Tracked where it stands, a pass trying to move it back (and failing, which the room's health shows).
    expect(a.vault.text("Team/B.txt")).toBe("tag X\n");
    expect(a.folder.health().failing).toContain("renames");
    // The disk lets go: the next try moves it back.
    a.vault.failMoves = undefined;
    a.folder.retryNow();
    await s.settle();
    expect([...a.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/Busy.md"]);
    expect(a.vault.text("Team/A.md")).toBe("tag X\n");
  });

  it("keeps backing off its retries while a write waits for the rename of the file at its name", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // X renamed (to be put back), deleted there before it is, and a new note written under its old name: the write
    // waits for X's deletion to settle. A retry pass before that (the deletion's quiet time still running) leaves it
    // waiting, and counts as unfinished, so the retries keep backing off.
    await a.vault.rename("Team/A.md", "Team/B.txt");
    await a.vault.trash("Team/B.txt");
    await a.vault.writeText("Team/A.md", "tag NEW\n");
    release();
    a.vault.gate = undefined;
    const folder = a.folder as unknown as { retrying: boolean; retryIn: number; retryTimer: ReturnType<typeof setTimeout> | null; queuePass(): void; run(task: () => Promise<void>): Promise<void> };
    await folder.run(async () => {});
    if (folder.retryTimer) clearTimeout(folder.retryTimer);
    folder.retryTimer = null;
    folder.retryIn = 4000;
    folder.retrying = true;
    folder.queuePass();
    await s.settle();
    // Armed again at 4 s and doubled for the next time, not back to the first delay as after a pass that went fine.
    expect(folder.retryIn).toBe(8000);
    a.folder.retryNow();
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/Busy.md"]);
      expect(pc.vault.text("Team/A.md")).toBe("tag NEW\n");
    }
  });

  it("holds a pass off a note whose file is on the move, so a new file under its name isn't read as its edit", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    const x = [...a.replica.files()].find(([, entry]) => entry.path === "A.md")![0];
    const seen: string[] = [];
    const text = a.replica.noteDoc(x).getText("content");
    text.observe(() => seen.push(text.toString()));
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Cy's edit of X arrives and its pass is queued; then X is renamed here (to be put back) and a new note written
    // under its old name. The pass runs first: it must not read the new note as X.
    await c.vault.writeText("Team/A.md", "tag X\nfrom Cy\n");
    await c.folder.settled();
    s.net.pump();
    (a.folder as unknown as { queuePass(): void }).queuePass();
    await a.vault.rename("Team/A.md", "Team/B.txt");
    await a.vault.writeText("Team/A.md", "tag NEW\n");
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    expect(seen.filter((version) => version.includes("NEW"))).toEqual([]);
    expect(a.replica.noteText(x)).toBe("tag X\nfrom Cy\n");
    for (const pc of [a, c]) {
      const texts = [...pc.vault.files.keys()].filter((path) => path !== "Team/Busy.md").map((path) => pc.vault.text(path)).sort();
      expect(texts).toEqual(["tag NEW\n", "tag X\nfrom Cy\n"]);
    }
  });

  it("keeps a note aside when a new file took its old name spelled in another case, on a disk that doesn't tell them apart", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    a.vault.windows = true;
    const x = [...a.replica.files()].find(([, entry]) => entry.path === "A.md")![0];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Renamed to a name no room can have (so it can't be tracked there), and "a.md" written: to this disk, "A.md".
    await a.vault.rename("Team/A.md", "Team/bad?.md");
    await a.vault.writeText("Team/a.md", "tag NEW\n");
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    expect(a.replica.noteText(x)).toBe("tag X\n");
    for (const pc of [a, c]) {
      const texts = [...pc.vault.files.keys()].filter((path) => path !== "Team/Busy.md").map((path) => pc.vault.text(path)).sort();
      expect(texts).toEqual(["tag NEW\n", "tag X\n"]);
    }
  });

  it("shares a new file written under a note's old name while that note moved on again, without taking it for the note", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    const x = [...a.replica.files()].find(([, entry]) => entry.path === "A.md")![0];
    const seen: string[] = [];
    const text = a.replica.noteDoc(x).getText("content");
    text.observe(() => seen.push(text.toString()));
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // X renamed into another kind of file (to be put back), a new note written under its old name, X renamed on again.
    await a.vault.rename("Team/A.md", "Team/B.txt");
    await a.vault.writeText("Team/A.md", "tag NEW\n");
    await a.vault.rename("Team/B.txt", "Team/C.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/Busy.md", "Team/C.md"]);
      expect(pc.vault.text("Team/A.md")).toBe("tag NEW\n");
      expect(pc.vault.text("Team/C.md")).toBe("tag X\n");
    }
    // The new note was never taken for X's text, not even for a moment.
    expect(seen.filter((version) => version.includes("NEW"))).toEqual([]);
  });

  /** The deletions' quiet time ends now (as settled() ends it), the folder busy: the flush is queued behind its work. */
  function endDeletionWait(pc: Pc): void {
    const folder = pc.folder as unknown as { deleteTimer: ReturnType<typeof setTimeout> | null; run(task: () => Promise<void>): Promise<void>; flushDeletions(): Promise<void> };
    if (folder.deleteTimer) clearTimeout(folder.deleteTimer);
    folder.deleteTimer = null;
    void folder.run(() => folder.flushDeletions());
  }

  it("takes up a deletion left to a rename once that rename is handled, its wait having ended before", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // A program saves X through a temporary file: deletes A.md, writes A.tmp, renames it onto A.md. The deletion's wait
    // ends in between, so the flush leaves the deletion to the rename, which doesn't take it (an untracked file renamed
    // onto the name is X's new content). It must still settle (dropped: X is there again), or every file missing here
    // waits for it forever.
    await a.vault.trash("Team/A.md");
    endDeletionWait(a);
    await a.vault.writeText("Team/A.tmp", "tag NEW\n");
    await a.vault.rename("Team/A.tmp", "Team/A.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    await c.vault.writeText("Team/Fresh.md", "fresh\n");
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/Busy.md", "Team/Fresh.md"]);
      expect(pc.vault.text("Team/A.md")).toBe("tag NEW\n");
    }
  });

  it("takes both deletions of a name deleted twice, the first's wait ending before the rename onto it is handled", async () => {
    const { s, a, c } = await pair({ "A.md": "tag F\n", "D.txt": "tag W\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // F renamed into another kind of file (to be put back) and deleted there; the deletion wait ends; W renamed onto the
    // name and deleted there too.
    await a.vault.rename("Team/A.md", "Team/B.txt");
    await a.vault.trash("Team/B.txt");
    endDeletionWait(a);
    await a.vault.rename("Team/D.txt", "Team/B.txt");
    await a.vault.trash("Team/B.txt");
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.keys()]).toEqual(["Team/Busy.md"]);
  });

  it("leaves a confirmed deletion of a name a rename touches to that rename, as the flush does", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `N${String(i + 1).padStart(2, "0")}.md`);
    const { s, a, c } = await pair(Object.fromEntries([...names.map((name) => [name, `tag ${name}\n`]), ["Busy.md", "busy\n"]]));
    const n01 = [...a.replica.files()].find(([, entry]) => entry.path === "N01.md")![0];
    let answer!: () => void;
    a.confirmGate = new Promise<void>((resolve) => (answer = resolve));
    for (const name of names) await a.vault.trash(`Team/${name}`);
    endDeletionWait(a);
    await a.folder.settled();
    expect(a.asked).toEqual([20]);
    // While the question is open: N01 is saved again (a save, as designed) and renamed. The answer is applied before
    // the rename is handled (the folder busy): N01's deletion is left to the rename, so the rename is N01's.
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    answer();
    await new Promise((resolve) => setImmediate(resolve));
    await a.vault.writeText("Team/N01.md", "tag N01\nsaved again\n");
    await a.vault.rename("Team/N01.md", "Team/Other.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/Other.md"]);
      expect(pc.vault.text("Team/Other.md")).toBe("tag N01\nsaved again\n");
      expect([...pc.replica.files()].find(([, entry]) => entry.path === "Other.md")![0]).toBe(n01);
    }
  });

  it("doesn't write a note anew at its shared name while the user is renaming it from its old name here", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    // Cy renames the note; Ana's computer gets the new name but can't apply it (its file list isn't read).
    a.node.store.setUnreadable(s.roomId, INDEX_DOC, true);
    await c.vault.rename("Team/A.md", "Team/R.md");
    await s.settle();
    expect(a.vault.text("Team/A.md")).toBe("tag X\n");
    // Ana renames it herself while the folder is busy, and a whole pass runs before that rename is handled.
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    a.folder.retryNow();
    await a.vault.rename("Team/A.md", "Team/M.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    a.node.store.setUnreadable(s.roomId, INDEX_DOC, false);
    a.folder.remoteChanged(INDEX_DOC);
    await s.settle();
    // One note, under Cy's name on both computers (Ana's rename was put back, and the shared name then applied).
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/R.md"]);
      expect([...pc.replica.files().values()].map((entry) => entry.path).sort()).toEqual(["Busy.md", "R.md"]);
    }
  });

  it("keeps someone's edit that arrives while a pass reads a note changed here, as a change made on both sides", async () => {
    const { s, a, c, link } = await pair({ "Plan.md": "base\n" });
    const [id] = [...a.replica.files().keys()];
    link.cut();
    await c.vault.writeText("Team/Plan.md", "from Cy\n");
    await s.settle();
    // Ana's file was changed while Obsidian was closed, say: a pass finds it changed. Cy's edit arrives while the pass
    // is still reading the file. Both changed the same line.
    a.vault.silently("Team/Plan.md", "from Ana\n");
    let reading!: () => void;
    const read = new Promise<void>((resolve) => (reading = resolve));
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => {
      if (path !== "Team/Plan.md") return undefined;
      reading();
      return slow;
    };
    a.folder.retryNow();
    await read;
    s.net.link(a.node, c.node);
    s.net.pump();
    expect(a.replica.noteText(id!)).toBe("from Cy\n");
    release();
    a.vault.gate = undefined;
    await s.settle();
    // Both versions survive: Cy's in the note, Ana's as a copy next to it, on both computers.
    for (const pc of [a, c]) {
      expect(pc.vault.text("Team/Plan.md")).toBe("from Cy\n");
      expect([...pc.vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => pc.vault.text(path))).toEqual(["from Ana\n"]);
    }
  });

  it("merges a note changed here with someone's edit of other lines that arrives while a pass reads it, without a copy", async () => {
    const { s, a, c, link } = await pair({ "Plan.md": "base\nmiddle\nend\n" });
    link.cut();
    await c.vault.writeText("Team/Plan.md", "base, Cy\nmiddle\nend\n");
    await s.settle();
    a.vault.silently("Team/Plan.md", "base\nmiddle\nend, Ana\n");
    let reading!: () => void;
    const read = new Promise<void>((resolve) => (reading = resolve));
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => {
      if (path !== "Team/Plan.md") return undefined;
      reading();
      return slow;
    };
    a.folder.retryNow();
    await read;
    s.net.link(a.node, c.node);
    s.net.pump();
    release();
    a.vault.gate = undefined;
    await s.settle();
    for (const pc of [a, c]) {
      expect(pc.vault.text("Team/Plan.md")).toBe("base, Cy\nmiddle\nend, Ana\n");
      expect([...pc.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
    }
  });

  it("puts back a file renamed onto a deleted name and on again, once, when the room's file list isn't read", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "B.md": "tag Y\n", "Busy.md": "busy\n" });
    a.node.store.setUnreadable(s.roomId, INDEX_DOC, true);
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Y deleted, X renamed onto its name, then on to C. The deletion pending at B is Y's, taken by the first rename:
    // the second is still of X, which goes back to A.
    await a.vault.trash("Team/B.md");
    await a.vault.rename("Team/A.md", "Team/B.md");
    await a.vault.rename("Team/B.md", "Team/C.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    a.node.store.setUnreadable(s.roomId, INDEX_DOC, false);
    a.folder.remoteChanged(INDEX_DOC);
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/Busy.md"]);
    expect(c.vault.text("Team/A.md")).toBe("tag X\n");
  });

  it("doesn't take a file a pass moved onto a deleted name for one renamed there by the user", async () => {
    const { s, a, c, link } = await pair({ "X.md": "tag X\n", "Y.md": "tag Y\n" });
    link.cut();
    // Apart: Cy deletes Y and renames X to its name; Ana deletes Y too. They meet while Ana's deletion still waits: the
    // pass moves X to Y's name here, and the deletion then finds X there.
    await c.vault.trash("Team/Y.md");
    await c.vault.rename("Team/X.md", "Team/Y.md");
    await c.folder.settled();
    await a.vault.trash("Team/Y.md");
    s.net.link(a.node, c.node);
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.keys()]).toEqual(["Team/Y.md"]);
    expect(a.vault.text("Team/Y.md")).toBe("tag X\n");
  });

  it("doesn't move a new file written under a deleted file's name when putting that file's rename back", async () => {
    const { s, a, c } = await pair({ "A.md": "text of X\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await a.vault.rename("Team/A.md", "Team/B.txt");
    await a.vault.trash("Team/B.txt");
    await a.vault.writeText("Team/B.txt", "brand new\n");
    release();
    a.vault.gate = undefined;
    await s.settle();
    // The new file is shared as its own; X, deleted and written again under one name, stays (a save, as designed).
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/B.txt", "Team/Busy.md"]);
      expect(pc.vault.text("Team/B.txt")).toBe("brand new\n");
      expect(pc.vault.text("Team/A.md")).toBe("text of X\n");
    }
  });

  for (const refused of [false, true]) {
    it(`reads a save handled late at a name a later rename vacated from the file it was about${refused ? ", the renames put back" : ""}`, async () => {
      const { s, a, c } = await pair({ "A.md": "tag X\n", "D.md": "tag W\n", "Busy.md": "busy\n" });
      const x = [...a.replica.files()].find(([, entry]) => entry.path === "A.md")![0];
      const seen: string[] = [];
      const text = a.replica.noteDoc(x).getText("content");
      text.observe(() => seen.push(text.toString()));
      if (refused) a.node.store.setUnreadable(s.roomId, INDEX_DOC, true);
      let release!: () => void;
      const slow = new Promise<void>((resolve) => (release = resolve));
      a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
      await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
      // X renamed to B and saved there, then renamed on to C; W renamed onto B. The save's event names B, which holds W
      // by the time the folder gets to it.
      await a.vault.rename("Team/A.md", "Team/B.md");
      await a.vault.writeText("Team/B.md", "tag X\nmore\n");
      await a.vault.rename("Team/B.md", "Team/C.md");
      await a.vault.rename("Team/D.md", "Team/B.md");
      release();
      a.vault.gate = undefined;
      await s.settle();
      if (refused) {
        a.node.store.setUnreadable(s.roomId, INDEX_DOC, false);
        a.folder.remoteChanged(INDEX_DOC);
        await s.settle();
      }
      const [xPath, wPath] = refused ? ["Team/A.md", "Team/D.md"] : ["Team/C.md", "Team/B.md"];
      for (const pc of [a, c]) {
        expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", xPath, wPath].sort());
        expect(pc.vault.text(xPath)).toBe("tag X\nmore\n");
        expect(pc.vault.text(wPath)).toBe("tag W\n");
      }
      // W's text never went out as X's, not even for a moment.
      expect(seen.filter((t) => t.includes("tag W"))).toEqual([]);
    });
  }

  it("applies a deletion whose wait ended while the folder was busy, before a rename onto its name is handled", async () => {
    const { s, a, c } = await pair({ "B.md": "tag X\n", "D.md": "tag W\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await a.vault.trash("Team/B.md");
    // The deletion wait ends while the folder is still busy: its flush is queued before the rename below is handled.
    const folder = a.folder as unknown as { run(task: () => Promise<void>): Promise<void>; flushDeletions(): Promise<void> };
    void folder.run(() => folder.flushDeletions());
    await a.vault.rename("Team/D.md", "Team/B.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/B.md", "Team/Busy.md"]);
    expect(c.vault.text("Team/B.md")).toBe("tag W\n");
  });

  it("writes back a file whose put-back failed when its deletion is put back unapplied with many others", async () => {
    const files: Record<string, string> = { "A.md": "text of X\n", "Busy.md": "busy\n" };
    for (let i = 0; i < 20; i++) files[`n${i}.md`] = `note ${i}\n`;
    const { s, a, c } = await pair(files);
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // X renamed into another kind of file (to be put back) and deleted there before the folder gets to it, with twenty
    // notes deleted at once: the user is asked, and says to put them back.
    a.deleteAnswer = false;
    await a.vault.rename("Team/A.md", "Team/B.txt");
    await a.vault.trash("Team/B.txt");
    for (let i = 0; i < 20; i++) await a.vault.trash(`Team/n${i}.md`);
    release();
    a.vault.gate = undefined;
    await s.settle();
    await s.settle();
    expect(a.asked).toEqual([20]);
    expect([...a.vault.files.keys()].sort()).toEqual(Object.keys(files).map((path) => `Team/${path}`).sort());
    expect(a.vault.text("Team/A.md")).toBe("text of X\n");
    expect([...c.vault.files.keys()].sort()).toEqual([...a.vault.files.keys()].sort());
  });

  it("gives the notes taken in before a stop their entries, rather than leaving them in the room without any", async () => {
    const s = setup();
    const vault = new MemoryVault();
    for (let i = 0; i < 30; i++) await vault.writeText(`Team/Note ${i}.md`, `note ${i}\n`);
    const a = s.make(s.ana, "Team", vault);
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    // Obsidian closes while the 26th note (in the order the folder takes them) is being read.
    const gated = [...vault.files.keys()].sort()[25]!;
    let reached!: () => void;
    const reading = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    vault.gate = (path) => {
      if (path !== gated) return undefined;
      reached();
      return slow;
    };
    const starting = a.folder.start();
    await reading;
    const stopping = a.folder.stop();
    release();
    await Promise.all([starting, stopping]);
    const entries = a.replica.files().size;
    expect(entries).toBeGreaterThanOrEqual(25);
    // Every note whose text went out has its entry: as many documents as entries, plus the file list's own.
    expect(a.node.store.docs(s.roomId).length).toBe(entries + 1);
  });

  it("goes on with the start when a batch of entries can't be made at all, and shares the notes at the next try", async () => {
    const s = setup();
    const vault = new MemoryVault();
    for (let i = 0; i < 5; i++) await vault.writeText(`Team/Note ${i}.md`, `note ${i}\n`);
    const a = s.make(s.ana, "Team", vault);
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    // This user was made a reader at that very moment, say: the change of the file list throws rather than refuses.
    const editIndex = a.replica.editIndex.bind(a.replica);
    let thrown = false;
    vi.spyOn(a.replica, "editIndex").mockImplementation((change) => {
      if (thrown) return editIndex(change);
      thrown = true;
      throw new Error("read_only");
    });
    await a.folder.start();
    await s.settle();
    expect(a.replica.files().size).toBe(5);
    expect(a.folder.health().failing).toEqual([]);
  });

  it("keeps tracking a file renamed twice while the folder was busy, the first rename to be put back, when someone else deleted it", async () => {
    const { s, a, c, link } = await pair({ "X.md": "tag X\n", "Busy.md": "busy\n" });
    link.cut();
    await c.vault.trash("Team/X.md");
    await c.folder.settled();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    s.net.link(a.node, c.node);
    s.net.pump();
    // Renamed into another kind of file (to be put back, but it moves on first), a whole pass queued in between, then
    // renamed to a note's name again: the pass finds X missing under its old name while its renames are pending.
    await a.vault.rename("Team/X.md", "Team/X.txt");
    a.folder.retryNow();
    await a.vault.rename("Team/X.txt", "Team/Y.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    // Ana was working on it (she made it moments ago): kept and shared again under its new name, and she is told.
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/Y.md"]);
    expect(c.vault.text("Team/Y.md")).toBe("tag X\n");
    expect(a.notices.some((message) => message.includes("deleted by someone else while you were working on it"))).toBe(true);
  });

  it("takes each deletion of a name deleted twice while the folder was busy, with a file renamed onto it in between", async () => {
    const { s, a, c } = await pair({ "A.md": "tag X\n", "B.md": "tag Y\n", "C.md": "tag Z\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    a.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await a.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // X deleted and Y renamed onto its name, then Y deleted there and Z renamed onto the name.
    await a.vault.trash("Team/A.md");
    await a.vault.rename("Team/B.md", "Team/A.md");
    await a.vault.trash("Team/A.md");
    await a.vault.rename("Team/C.md", "Team/A.md");
    release();
    a.vault.gate = undefined;
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/Busy.md"]);
      expect(pc.vault.text("Team/A.md")).toBe("tag Z\n");
    }
    expect([...a.replica.files().values()].map((entry) => entry.path).sort()).toEqual(["A.md", "Busy.md"]);
  });

  it("keeps one name for a note whose entry waits for the room key, renamed twice while the folder was busy", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    // Ana starts a new room key; Cy's computer hasn't got it yet, so a note Cy adds waits for it.
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    expect(a.vault.files.has("Team/New.md")).toBe(false);
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Renamed into another kind of file (to be put back, but it has moved on by then), then to another note's name.
    await c.vault.rename("Team/New.md", "Team/New.txt");
    await c.vault.rename("Team/New.txt", "Team/Other.md");
    release();
    c.vault.gate = undefined;
    await s.settle();
    // Cy gets the key: the note goes out under its name now.
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/Other.md"]);
    // A new note under the old name is a file of its own; deleting it deletes nothing else.
    await c.vault.writeText("Team/New.md", "scratch\n");
    await s.settle();
    expect(a.vault.text("Team/Other.md")).toBe("the note\n");
    expect(a.vault.text("Team/New.md")).toBe("scratch\n");
    await c.vault.trash("Team/New.md");
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/Other.md"]);
    expect(a.vault.text("Team/Other.md")).toBe("the note\n");
  });

  it("keeps aside a note whose entry waits for the room key when a new file took its old name before its refused rename was put back", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    expect(a.vault.files.has("Team/New.md")).toBe(false);
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Renamed into another kind of file (to be put back), and a new note written under its old name meanwhile.
    await c.vault.rename("Team/New.md", "Team/New.txt");
    await c.vault.writeText("Team/New.md", "another note\n");
    release();
    c.vault.gate = undefined;
    await s.settle();
    // Cy gets the key: both notes go out, each as its own.
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      const files = [...pc.vault.files.keys()].filter((path) => path !== "Team/Busy.md").sort();
      expect(files).toHaveLength(2);
      expect(files[0]).toMatch(/^Team\/New \(kept Cy PC [\d-]+ \d{4}\)\.md$/);
      expect(pc.vault.text(files[0]!)).toBe("the note\n");
      expect(files[1]).toBe("Team/New.md");
      expect(pc.vault.text("Team/New.md")).toBe("another note\n");
    }
  });

  it("keeps aside a note whose entry waits for the room key when its writer was made a reader meanwhile", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    // Cy may only read from now on; the note's entry still waits for the key.
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void (state.rooms[s.roomId]!.members[s.cy.userId] = "read"))]);
    await s.settle();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    await c.vault.writeText("Team/New.md", "another note\n");
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    // Kept aside without trying to rename the entry for everyone (a reader can't), the new note left as it is.
    expect(c.notices.some((message) => message.includes("A new file took the name"))).toBe(true);
    expect(c.vault.text("Team/New.md")).toBe("another note\n");
    const kept = [...c.vault.files.keys()].find((path) => path.includes("(kept "));
    expect(kept && c.vault.text(kept)).toBe("the note\n");
  });

  it("keeps a note whose entry waits for the room key apart from a new file under its old name when neither move can be made", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const q = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    await c.vault.writeText("Team/New.md", "another note\n");
    c.vault.failMoves = (from) => from === "Team/New.txt";
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    // Cy gets the key: the note goes out as it was, the new note as its own (one of the two under a clash name).
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    expect(c.replica.noteText(q)).toBe("the note\n");
    // (The copy left at New.txt, untracked, may be taken in as a file of its own too: a third text on Ana's side.)
    expect([...a.vault.files.keys()].filter((path) => path !== "Team/Busy.md").map((path) => a.vault.text(path))).toEqual(expect.arrayContaining(["another note\n", "the note\n"]));
  });

  it("tells when the kept name of a note whose entry waits for the room key couldn't be renamed for everyone", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    await c.vault.writeText("Team/New.md", "another note\n");
    const refused = vi.spyOn(c.replica, "editIndex").mockReturnValue("refused");
    release();
    c.vault.gate = undefined;
    await s.settle();
    refused.mockRestore();
    await s.settle();
    expect(c.notices.some((message) => message.includes("kept here as") && message.includes("couldn't be renamed for everyone"))).toBe(true);
  });

  it("moves a key-waiting note's file to its shared name rather than reading another note's file there, whichever name the clash gives it", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    // X's id sorts before the new note's: in the clash over New.md, X keeps the name and the new note gets another.
    const [xId, yId] = [`f${"0".repeat(22)}`, `f${"z".repeat(22)}`];
    forcedFileIds.push(xId);
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    expect([...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0]).toBe(xId);
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    forcedFileIds.push(yId);
    await c.vault.writeText("Team/New.md", "another note\n");
    c.vault.failMoves = (from) => from === "Team/New.txt";
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    // X, held while the new note's file stood at New.md, is tried again (its retry is due later).
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    // The new note's file is moved to its clash name (not read as X's and kept as a copy of a clash that wasn't); X's
    // comes back to New.md once the disk allows.
    expect(c.notices.filter((message) => message.includes("changed here and by someone else"))).toEqual([]);
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
    expect(c.replica.noteText(xId)).toBe("the note\n");
    const y = c.replica.entry(yId)!;
    expect(c.vault.text(`Team/${y.path}`)).toBe("another note\n");
    const notes = [...a.vault.files.keys()].filter((path) => path.endsWith(".md") && path !== "Team/Busy.md").map((path) => a.vault.text(path)).sort();
    expect(notes).toEqual(["another note\n", "the note\n"]);
  });

  it("waits with a rename onto a name where a key-waiting note's file stands, rather than moving either file onto the other", async () => {
    const { s, a, c } = await pair({ "Old.md": "tag K\n", "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    // X's id sorts after K's: K keeps New.md in the clash, X gets a clash name.
    forcedFileIds.push(`f${"z".repeat(22)}`);
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    // K renamed onto that name elsewhere: Cy reads it once he has the key, and finds X's file where K is to go.
    await a.vault.rename("Team/Old.md", "Team/New.md");
    await s.settle();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    expect(c.notices.filter((message) => message.includes("changed here and by someone else"))).toEqual([]);
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
      expect(pc.vault.text("Team/New.md")).toBe("tag K\n");
      const notes = [...pc.vault.files.keys()].filter((path) => path.endsWith(".md") && path !== "Team/Busy.md").map((path) => pc.vault.text(path)).sort();
      expect(notes).toEqual(["tag K\n", "the note\n"]);
    }
  });

  it("waits with a note whose name differs only in case from where a key-waiting note's file stands", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    forcedFileIds.push(`f${"z".repeat(22)}`);
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    await a.vault.writeText("Team/new.md", "tag K\n");
    await s.settle();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    expect(c.notices.filter((message) => message.includes("changed here and by someone else"))).toEqual([]);
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
      expect(pc.vault.text("Team/new.md")).toBe("tag K\n");
      const notes = [...pc.vault.files.keys()].filter((path) => path.endsWith(".md") && path !== "Team/Busy.md").map((path) => pc.vault.text(path)).sort();
      expect(notes).toEqual(["tag K\n", "the note\n"]);
    }
  });

  it("sees a key-waiting note's file as on the move while the user renames it from where it stands", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    let release!: () => void;
    let slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    c.vault.failMoves = (from) => from === "Team/New.txt";
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    // The key arrives: the note goes out, its file still where the user left it (the disk refusing to move it back).
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    expect(c.vault.text("Team/New.txt")).toBe("the note\n");
    // The disk lets go, but before the next try the user renames the file on; the try runs first, and must wait.
    c.vault.failMoves = undefined;
    slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\nstill\n");
    c.folder.retryNow();
    await c.vault.rename("Team/New.txt", "Team/Other.md");
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].filter((path) => path !== "Team/Busy.md")).toEqual(["Team/Other.md"]);
      expect(pc.vault.text("Team/Other.md")).toBe("the note\n");
    }
    expect(c.replica.entry(x)?.path).toBe("Other.md");
  });

  it("doesn't take in again a key-waiting note's file standing where the user left it", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    c.vault.failMoves = (from) => from === "Team/New.txt";
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    // A pass that takes in the folder's files (as after a refused attachment) must leave it alone.
    (c.folder as unknown as { needsAdopt: boolean }).needsAdopt = true;
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    // The key arrives, the disk lets go: one note, back at its name.
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    c.vault.failMoves = undefined;
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/New.md"]);
      expect(pc.vault.text("Team/New.md")).toBe("the note\n");
    }
  });

  it("brings a key-waiting note's file back from a name differing only in case, where a refused rename left it, without taking it for another's", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    // Cy may only read from now on: his rename is refused, and the disk refuses to put the file back.
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void (state.rooms[s.roomId]!.members[s.cy.userId] = "read"))]);
    await s.settle();
    c.vault.failMoves = (from) => from === "Team/new.md";
    await c.vault.rename("Team/New.md", "Team/new.md");
    await s.settle();
    expect(c.vault.text("Team/new.md")).toBe("the note\n");
    c.vault.failMoves = undefined;
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    expect(c.notices.filter((message) => message.includes("changed here and by someone else"))).toEqual([]);
    expect([...c.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/New.md"]);
    expect(c.vault.text("Team/New.md")).toBe("the note\n");
  });

  it("remembers a key-waiting note where its file stands when the user edits it there, and moves it to its name", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    c.vault.failMoves = (from) => from === "Team/New.txt";
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    // The key arrives; the move back keeps failing. Then the disk lets go, and the user edits the file where it stands.
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    expect(c.vault.text("Team/New.txt")).toBe("the note\n");
    c.vault.failMoves = undefined;
    await c.vault.writeText("Team/New.txt", "the note\nedited\n");
    await s.settle();
    await s.settle();
    expect(c.replica.noteText(x)).toBe("the note\nedited\n");
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/New.md"]);
      expect(pc.vault.text("Team/New.md")).toBe("the note\nedited\n");
    }
  });

  it("takes in an edit of a key-waiting note's file made just before the pass moves it to its name", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    let release!: () => void;
    let slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    c.vault.failMoves = (from) => from === "Team/New.txt";
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    // The disk lets go; a pass is queued behind busy work, then the user saves the file: the pass runs first.
    c.vault.failMoves = undefined;
    slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\nstill\n");
    c.folder.retryNow();
    await c.vault.writeText("Team/New.txt", "the note\nedited\n");
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    expect(c.replica.noteText(x)).toBe("the note\nedited\n");
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/New.md"]);
      expect(pc.vault.text("Team/New.md")).toBe("the note\nedited\n");
    }
  });

  it("keeps an edit of a key-waiting note's file where a refused rename left it, should Obsidian stop before it is stored", async () => {
    const { s, a, c, link } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    c.vault.failMoves = (from) => from === "Team/New.txt";
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    // Alone, with a disk that stores nothing more, Cy edits the file where it stands; Obsidian stops.
    link.cut();
    c.node.persist = () => Promise.reject(new Error("disk full"));
    await c.vault.writeText("Team/New.txt", "the note\nedited\n");
    await s.settle();
    await c.folder.stop();
    // Cy starts again, the disk letting go: the edit is in no store, only in the file, and must not be written over.
    c.vault.failMoves = undefined;
    const again = s.make(s.cy, "Team", c.vault);
    again.saved.state = c.saved.state;
    s.net.link(again.node, a.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    await s.settle();
    const texts = [...again.vault.files.keys()].filter((path) => path !== "Team/Busy.md").map((path) => again.vault.text(path));
    expect(texts).toContain("the note\nedited\n");
  });

  it("reads a key-waiting note's file as the user's version also when the read right after its move failed", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    let release!: () => void;
    let slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    c.vault.failMoves = (from) => from === "Team/New.txt";
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    // The disk lets go; the pass moves the edited file to its name but can't read it there (in use): the retry must
    // still take the file as the note's own.
    c.vault.failMoves = undefined;
    slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\nstill\n");
    c.folder.retryNow();
    await c.vault.writeText("Team/New.txt", "the note\nedited\n");
    c.vault.failReads = (path) => path === "Team/New.md";
    release();
    c.vault.gate = undefined;
    await s.settle();
    c.vault.failReads = undefined;
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    expect(c.notices.filter((message) => message.includes("changed here and by someone else"))).toEqual([]);
    expect(c.replica.noteText(x)).toBe("the note\nedited\n");
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/New.md"]);
      expect(pc.vault.text("Team/New.md")).toBe("the note\nedited\n");
    }
  });

  it("keeps someone's edit of a note that went out from here while its file still stood where a refused rename left it", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    c.vault.failMoves = (from) => from === "Team/New.txt";
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    // The key arrives: the note goes out; Ana edits it while Cy's file still can't be moved back. Then the disk lets go.
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    await a.vault.writeText("Team/New.md", "the note\nAna's line\n");
    await s.settle();
    await s.settle();
    c.vault.failMoves = undefined;
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    // Cy's file, unchanged since the note went out, takes Ana's edit rather than undoing it.
    expect(c.replica.noteText(x)).toBe("the note\nAna's line\n");
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/New.md"]);
      expect(pc.vault.text("Team/New.md")).toBe("the note\nAna's line\n");
    }
  });

  it("keeps both versions when someone edited a note that went out from here and its file was edited where a refused rename left it", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    c.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await c.vault.writeText("Team/Busy.md", "busy\nmore\n");
    await c.vault.rename("Team/New.md", "Team/New.txt");
    c.vault.failMoves = (from) => from === "Team/New.txt";
    release();
    c.vault.gate = undefined;
    await s.settle();
    await s.settle();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    await a.vault.writeText("Team/New.md", "the note\nAna's line\n");
    await s.settle();
    await s.settle();
    // Cy edits his file where it stands, then the disk lets go: changed on both sides, so Ana's version wins and
    // Cy's is kept as a copy, as for any note.
    await c.vault.writeText("Team/New.txt", "the note\nCy's line\n");
    await s.settle();
    c.vault.failMoves = undefined;
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    expect(c.replica.noteText(x)).toBe("the note\nAna's line\n");
    for (const pc of [a, c]) {
      expect(pc.vault.text("Team/New.md")).toBe("the note\nAna's line\n");
      const copy = [...pc.vault.files.keys()].find((path) => path.includes("(conflict"));
      expect(copy && pc.vault.text(copy)).toBe("the note\nCy's line\n");
    }
  });

  it("doesn't empty a key-waiting note's file when its text was dropped from the note before it went out and the user tries again", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    // What the plugin does when the note's publish is refused (the room full): held back, and its note reloaded from
    // the store, which holds nothing of it yet.
    c.folder.holdBackNote(x);
    c.replica.reload(x);
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    // "Try again now": the file is all there is of the note, so it is shared, not written over with the empty note.
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    expect(c.vault.text("Team/New.md")).toBe("the note\n");
    expect(c.replica.noteText(x)).toBe("the note\n");
    expect(a.vault.text("Team/New.md")).toBe("the note\n");
  });

  it("lets a key-waiting note held back for its size go again once saved small, so edits flow both ways afterwards", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    // Saved over the size a note may have (held back), then small again.
    await c.vault.writeText("Team/New.md", "x".repeat((6 << 20) + 1));
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\nmore\n");
    await s.settle();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    expect(a.vault.text("Team/New.md")).toBe("the note\nmore\n");
    // The hold is gone with the small save: Ana's edit reaches Cy's file, and Cy's next edit reaches Ana.
    await a.vault.writeText("Team/New.md", "the note\nmore\nAna\n");
    await s.settle();
    await s.settle();
    expect(c.vault.text("Team/New.md")).toBe("the note\nmore\nAna\n");
    await c.vault.writeText("Team/New.md", "the note\nmore\nAna\nCy\n");
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) expect(pc.vault.text("Team/New.md")).toBe("the note\nmore\nAna\nCy\n");
  });

  it("keeps what someone typed into a key-waiting note that went out empty, and the file here as a copy, when the user tries again", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    // As after a refused publish: held back, and the note reloaded from a store that holds nothing of it.
    c.folder.holdBackNote(x);
    c.replica.reload(x);
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    // Ana gets the entry with an empty note and types into it; then Cy tries again.
    expect(a.vault.text("Team/New.md")).toBe("");
    await a.vault.writeText("Team/New.md", "Ana's text\n");
    await s.settle();
    await s.settle();
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    expect(c.replica.noteText(x)).toBe("Ana's text\n");
    for (const pc of [a, c]) {
      expect(pc.vault.text("Team/New.md")).toBe("Ana's text\n");
      const copy = [...pc.vault.files.keys()].find((path) => path.includes("(conflict"));
      expect(copy && pc.vault.text(copy)).toBe("the note\n");
    }
  });

  it("takes a key-waiting note's file in again when its entry is gone from the file list (reloaded after a refused change)", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    // As after refused publishes of the note and of the file list: the note held back, the list reloaded without the
    // entry that waited.
    c.folder.holdBackNote(x);
    c.replica.reload(INDEX_DOC);
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    // A whole pass (as the key's arrival brings), not Try again: the hold must go with the entry.
    c.folder.remoteChanged();
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect([...pc.vault.files.keys()].sort()).toEqual(["Team/Busy.md", "Team/New.md"]);
      expect(pc.vault.text("Team/New.md")).toBe("the note\n");
    }
    // Nothing of the old entry is shown as held back.
    expect(c.folder.health().heldBack).toEqual([]);
  });

  it("takes a key-waiting note's file in anew when someone deleted the note that went out empty", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    c.folder.holdBackNote(x);
    c.replica.reload(x);
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    // Ana gets the entry with an empty note and deletes it; Cy's file, nothing of which was ever in that note, is a
    // file of its own: shared anew at the next whole pass.
    expect(a.vault.text("Team/New.md")).toBe("");
    await a.vault.trash("Team/New.md");
    await s.settle();
    await s.settle();
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) expect(pc.vault.text("Team/New.md")).toBe("the note\n");
    // Not a deletion of anything of Cy's: no word of a note deleted while he was working on it.
    expect(c.notices.filter((message) => message.includes("while you were working on it"))).toEqual([]);
  });

  it("removes, as a known note, a key-waiting note deleted elsewhere after its text went out but before it was remembered here", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    // Saved over the size a note may have: held back, so the pass after the key never remembers it here.
    await c.vault.writeText("Team/New.md", "x".repeat((6 << 20) + 1));
    await s.settle();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    expect(a.vault.text("Team/New.md")).toBe("the note\n");
    // Ana deletes the note. Cy's file, worked on here, is kept and goes out anew once saved small.
    await a.vault.trash("Team/New.md");
    await s.settle();
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\nmore\n");
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) expect(pc.vault.text("Team/New.md")).toBe("the note\nmore\n");
    expect(c.notices.some((message) => message.includes("while you were working on it"))).toBe(true);
  });

  it("tries the removal of a key-waiting note deleted elsewhere again when its file can't be read, rather than losing track of it", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    // Held back (as after a refused publish): the pass after the key never remembers it here.
    c.folder.holdBackNote(x);
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    expect(a.vault.text("Team/New.md")).toBe("the note\n");
    // Ana deletes the note while Cy's file can't be read: the removal fails, and must be tried again, not given up.
    c.vault.failReads = (path) => path === "Team/New.md";
    await a.vault.trash("Team/New.md");
    await s.settle();
    await s.settle();
    expect(c.vault.text("Team/New.md")).toBe("the note\n");
    c.vault.failReads = undefined;
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    // Worked on here (just made): kept, and shared anew (once), with word of the deletion.
    expect(c.notices.filter((message) => message.includes("while you were working on it"))).toHaveLength(1);
    for (const pc of [a, c]) {
      expect(pc.vault.text("Team/New.md")).toBe("the note\n");
      expect([...pc.replica.files().values()].map((entry) => entry.path).sort()).toEqual(["Busy.md", "New.md"]);
    }
  });

  it("shares again a note kept after someone's deletion also when taking it in failed at that moment", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    c.folder.holdBackNote(x);
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    // Ana deletes the note. Cy's removal reads the file (worked on here: kept), but taking it in anew fails to read it
    // (locked between the two reads): tried again.
    let reads = 0;
    c.vault.failReads = (path) => path === "Team/New.md" && ++reads === 2;
    await a.vault.trash("Team/New.md");
    await s.settle();
    await s.settle();
    expect(c.vault.text("Team/New.md")).toBe("the note\n");
    c.vault.failReads = undefined;
    c.folder.retryNow();
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect(pc.vault.text("Team/New.md")).toBe("the note\n");
      expect([...pc.replica.files().values()].map((entry) => entry.path).sort()).toEqual(["Busy.md", "New.md"]);
    }
  });

  it("doesn't keep an empty file as a copy when a key-waiting note that went out empty got someone's text", async () => {
    const { s, a, c } = await pair({ "Busy.md": "busy\n" });
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    a.replica.addOwnKey(2, k2);
    await s.settle();
    await c.vault.writeText("Team/New.md", "the note\n");
    await s.settle();
    const x = [...c.replica.files()].find(([, entry]) => entry.path === "New.md")![0];
    c.folder.holdBackNote(x);
    c.replica.reload(x);
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    await a.vault.writeText("Team/New.md", "Ana's text\n");
    await s.settle();
    await s.settle();
    // Cy empties his file: Ana's text takes its place, and no copy of nothing is kept.
    await c.vault.writeText("Team/New.md", "");
    await s.settle();
    await s.settle();
    for (const pc of [a, c]) {
      expect(pc.vault.text("Team/New.md")).toBe("Ana's text\n");
      expect([...pc.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
    }
  });

  for (const empty of [false, true]) it(`waits with a deletion and a new file while the room's file list here isn't read${empty ? " (none of it, as at a start)" : ""}, and shares them once it is`, async () => {
    const { s, a, c } = await pair({ "gone.md": "one\n", "named.md": "two\n" });
    await a.vault.writeBytes("Team/pic.png", new Uint8Array([1, 2, 3]));
    await s.settle();
    // Another program held the index's journal when Obsidian started: nothing of the index can go out meanwhile, and
    // (as at a start) what this computer knows of the index may be missing too.
    const store = a.node.store;
    const journal = store.envelopesOf(s.roomId, INDEX_DOC).updates;
    if (empty) {
      store.compact(s.roomId, INDEX_DOC, journal, {});
      a.replica.reload(INDEX_DOC);
    }
    store.setUnreadable(s.roomId, INDEX_DOC, true);
    await a.vault.trash("Team/gone.md");
    await a.vault.writeText("Team/new.md", "three\n");
    await a.vault.rename("Team/named.md", "Team/renamed.md");
    await a.vault.writeBytes("Team/pic.png", new Uint8Array([4, 5, 6]));
    await s.settle();
    // A whole pass meanwhile (a retry, say) writes nothing back.
    a.folder.retryNow();
    await s.settle();
    // The deletion waits (it isn't undone), the new file waits to be shared, the rename is undone: each says why.
    expect(a.vault.files.has("Team/gone.md")).toBe(false);
    expect(a.vault.text("Team/named.md")).toBe("two\n");
    expect(a.vault.files.has("Team/renamed.md")).toBe(false);
    const waiting = (empty ? ["new.md", "pic.png"] : ["new.md"]).map((path) => ({ path, reason: expect.stringContaining("hasn't read the room's file list") }));
    expect(a.folder.health().rejected?.sort((x, y) => (x.path < y.path ? -1 : 1))).toEqual(waiting);
    expect(a.notices.some((message) => message.includes("storage"))).toBe(false);
    expect(a.notices.filter((message) => message.includes("read the room's file list"))).not.toEqual([]);
    expect([...c.vault.files.keys()].sort()).toEqual(["Team/gone.md", "Team/named.md", "Team/pic.png"]);
    expect([...c.vault.files.get("Team/pic.png")!]).toEqual([1, 2, 3]);
    // Read now (see MeshService, disk.onLateRead): what waited goes ahead.
    if (empty) for (const env of journal) store.add(env);
    store.setUnreadable(s.roomId, INDEX_DOC, false);
    if (empty) for (const env of journal) a.replica.receive(env);
    a.folder.remoteChanged(INDEX_DOC);
    await s.settle();
    for (const pc of [a, c]) expect([...pc.vault.files.keys()].sort()).toEqual(["Team/named.md", "Team/new.md", "Team/pic.png"]);
    expect(c.vault.text("Team/new.md")).toBe("three\n");
    expect([...c.vault.files.get("Team/pic.png")!]).toEqual([4, 5, 6]);
    expect(a.folder.health().rejected ?? []).toEqual([]);
  });

  it("puts back a refused deletion after another file took the name, each file with its own text", async () => {
    const { s, a, c } = await pair({ "A.md": "text of A\n", "B.md": "text of B\n" });
    const edit = vi.spyOn(a.replica, "editIndex").mockReturnValue("refused");
    // A is deleted, and B renamed to A while the deletion waits its moment; the room refuses both.
    await a.vault.trash("Team/A.md");
    await a.vault.rename("Team/B.md", "Team/A.md");
    await s.settle();
    edit.mockRestore();
    await s.settle();
    for (const pc of [a, c]) {
      expect(pc.vault.text("Team/A.md")).toBe("text of A\n");
      expect(pc.vault.text("Team/B.md")).toBe("text of B\n");
    }
  });

  it("keeps passes small: one note's pass skips the file list, unchanged notes aren't hashed, unchanged state isn't saved", async () => {
    const files = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`n${i}.md`, `note ${i}`]));
    const { s, a, c } = await pair(files);
    const [id] = [...c.replica.files().keys()];
    await new Promise((resolve) => setTimeout(resolve, 600));
    const list = vi.spyOn(c.replica, "files");
    const text = vi.spyOn(c.replica, "noteText");
    const save = vi.spyOn((c.folder as unknown as { o: { saveState: () => Promise<void> } }).o, "saveState");
    // A note's pass: neither the room's file list nor any other note is gone over.
    c.folder.remoteChanged(id);
    await s.settle();
    expect(list).not.toHaveBeenCalled();
    expect(text.mock.calls.every(([doc]) => doc === id)).toBe(true);
    // A whole pass with nothing changed: nothing converted or hashed, and the state isn't written again.
    text.mockClear();
    c.folder.remoteChanged();
    await s.settle();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(text).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    // A real change still goes through, and is saved.
    await a.vault.writeText("Team/n3.md", "changed");
    await s.settle();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(c.vault.text("Team/n3.md")).toBe("changed");
    expect(save).toHaveBeenCalled();
  });

  it("writes an attachment when its content arrives, looking at the files using it only", async () => {
    const { s, c } = await pair({ "Image.png": "image bytes", "Plan.md": "plan" });
    const [id, entry] = [...c.replica.files()].find(([, e]) => e.kind === "bin")!;
    // It hadn't arrived when the pass came: nothing written then.
    c.vault.files.delete("Team/Image.png");
    const read = vi.spyOn(c.replica, "readBlob").mockResolvedValueOnce(null);
    c.folder.remoteChanged(id);
    await s.settle();
    expect(c.vault.files.has("Team/Image.png")).toBe(false);
    read.mockRestore();
    const text = vi.spyOn(c.replica, "noteText");
    // Versions arriving between changes of the index (a catch-up) are looked up by the pass, not one by one.
    const files = vi.spyOn(c.replica, "files");
    for (let i = 0; i < 10; i++) {
      c.replica.editIndex((all) => all.set(randomId("f"), { path: `x${i}.png`, kind: "bin" }));
      c.folder.blobArrived(`${entry!.blob!.by}/${entry!.blob!.id}`);
    }
    expect(files).not.toHaveBeenCalled();
    await s.settle();
    expect(c.vault.text("Team/Image.png")).toBe("image bytes");
    expect(text).not.toHaveBeenCalled();
  });

  it("doesn't read again the notes it has just shared from a folder, on the pass after", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    for (let i = 0; i < 5; i++) await a.vault.writeText(`Team/n${i}.md`, `note ${i}`);
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    const read = vi.spyOn(a.replica, "noteText");
    await a.folder.start();
    expect(a.replica.files().size).toBe(5);
    expect(read).not.toHaveBeenCalled();
  });

  it("handles repeated save events with direct lookups and no full index or known-path scans", async () => {
    const files = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`n${i}.md`, `note ${i}`]));
    const { a } = await pair(files);
    const allFiles = vi.spyOn(a.replica, "files");
    const known = (a.folder as unknown as { known: Map<string, unknown> }).known;
    const scans = vi.spyOn(known, Symbol.iterator);
    for (const path of Object.keys(files)) await a.folder.onLocalWrite(`Team/${path}`);
    expect(allFiles).not.toHaveBeenCalled();
    expect(scans).not.toHaveBeenCalled();
  });
});

describe("room folder", () => {
  it("shares a folder's files and keeps both sides in step", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "# Plan\n");
    await a.vault.writeBytes("Team/img.png", new Uint8Array([1, 2, 3]));
    const c = s.make(s.cy, "Shared/Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    expect(text(c.vault, "Shared/Team/Plan.md")).toBe("# Plan\n");
    expect([...c.vault.files.get("Shared/Team/img.png")!]).toEqual([1, 2, 3]);
    // Edits, renames and deletions travel both ways.
    await c.vault.writeText("Shared/Team/Plan.md", "# Plan\n\n- [ ] Kickoff\n");
    await s.settle();
    expect(text(a.vault, "Team/Plan.md")).toBe("# Plan\n\n- [ ] Kickoff\n");
    await a.vault.rename("Team/Plan.md", "Team/Roadmap.md");
    await s.settle();
    expect(text(c.vault, "Shared/Team/Roadmap.md")).toBe("# Plan\n\n- [ ] Kickoff\n");
    expect(c.vault.files.has("Shared/Team/Plan.md")).toBe(false);
    await c.vault.trash("Shared/Team/img.png");
    await s.settle();
    expect(a.vault.files.has("Team/img.png")).toBe(false);
    expect(a.vault.trashed).toContain("Team/img.png");
  });

  it("keeps a file changed on both sides as a conflict copy instead of overwriting it", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Notes.md", "base\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    // Cy closes Obsidian; while it's closed, his copy changes on disk, and Ana edits hers.
    link.cut();
    await c.folder.stop();
    c.vault.silently("Team/Notes.md", "base\nCy's offline edit\n");
    await a.vault.writeText("Team/Notes.md", "base\nAna's edit\n");
    await s.settle();
    // Cy restarts: his copy changed here and remotely since the last sync.
    const c2 = s.make(s.cy, "Team", c.vault);
    c2.saved.state = c.saved.state;
    s.net.link(a.node, c2.node);
    await s.settle();
    c2.replica.refreshKeys();
    await c2.folder.start();
    await s.settle();
    const copies = [...c2.vault.files.keys()].filter((path) => path.includes("(conflict"));
    expect(copies).toHaveLength(1);
    expect(text(c2.vault, copies[0]!)).toBe("base\nCy's offline edit\n");
    // The note itself now holds the shared version, on both sides.
    expect(text(c2.vault, "Team/Notes.md")).toBe("base\nAna's edit\n");
    expect(text(a.vault, "Team/Notes.md")).toBe("base\nAna's edit\n");
    expect(c2.notices.some((n) => n.includes("kept as"))).toBe(true);
    // The conflict copy is shared like any new file, so nothing is lost for anyone.
    await s.settle();
    expect([...a.vault.files.keys()].some((path) => path.includes("(conflict"))).toBe(true);
  });

  it("shares an offline edit made while Obsidian was closed when nothing changed remotely", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Todo.md", "one\n");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    await a.folder.stop();
    a.vault.silently("Team/Todo.md", "one\ntwo\n");
    const a2 = s.make(s.ana, "Team", a.vault, a);
    a2.replica.refreshKeys();
    await a2.folder.start();
    await s.settle();
    const [id] = [...a2.replica.files().keys()];
    expect(a2.replica.noteText(id!)).toBe("one\ntwo\n");
    expect([...a2.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
  });

  it("brings back a file deleted elsewhere if it was changed here", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Keep.md", "v1\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    link.cut();
    await c.folder.stop();
    c.vault.silently("Team/Keep.md", "v1\nimportant\n");
    await a.vault.trash("Team/Keep.md");
    await s.settle();
    const c2 = s.make(s.cy, "Team", c.vault);
    c2.saved.state = c.saved.state;
    s.net.link(a.node, c2.node);
    await s.settle();
    c2.replica.refreshKeys();
    await c2.folder.start();
    await s.settle();
    expect(text(c2.vault, "Team/Keep.md")).toBe("v1\nimportant\n");
    expect(text(a.vault, "Team/Keep.md")).toBe("v1\nimportant\n");
  });

  it("puts back a reader's change too large to share, keeping it on that computer as a copy, without reading it", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/photo.png", "small");
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    // The reader's version is over the size anything is shared at (said by its size alone, as for a huge file).
    const stat = r.vault.stat.bind(r.vault);
    const huge = (path: string) => path === "Team/photo.png" && Buffer.from(r.vault.files.get(path) ?? []).toString() === "a huge photo";
    vi.spyOn(r.vault, "stat").mockImplementation((path) => { const info = stat(path); return info && huge(path) ? { ...info, size: 1024 ** 3 } : info; });
    const read = vi.spyOn(r.vault, "readBytes");
    await r.vault.writeText("Team/photo.png", "a huge photo");
    await s.settle();
    expect(text(r.vault, "Team/photo.png")).toBe("small");
    const copy = [...r.vault.files.keys()].find((path) => path.includes("(your copy"))!;
    expect(text(r.vault, copy)).toBe("a huge photo");
    expect(read.mock.calls.some(([path]) => path === copy)).toBe(false);
    expect(r.notices.some((message) => message.includes("was put back"))).toBe(true);
    expect(r.folder.health().heldBack).toEqual([]);
    expect([...a.vault.files.keys()].some((path) => path.includes("(your copy"))).toBe(false);
  });

  it("takes the folder's own write of a note grown past the size anything is shared at as the room's version", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Big.md", "first\n");
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    // Typed text has no such limit: the note grows past it in Ana's editor, and is written as it is on both computers.
    for (const pc of [a, r]) {
      const stat = pc.vault.stat.bind(pc.vault);
      vi.spyOn(pc.vault, "stat").mockImplementation((path) => { const info = stat(path); return info && path === "Team/Big.md" && pc.vault.text(path)!.startsWith("first and more") ? { ...info, size: 13 << 20 } : info; });
    }
    const [id] = [...a.replica.files().keys()];
    a.replica.edit(id!, (doc) => doc.getText("content").insert(5, " and more"));
    a.folder.remoteChanged(id);
    await s.settle();
    // Typed on with the note open, and saved by the editor: its text went out through the editor, nothing is held back.
    // Rae has it open too (read-only): her editor saves what came in, which is the room's text, not a change.
    a.bound.add(id!);
    r.bound.add(id!);
    a.replica.edit(id!, (doc) => doc.getText("content").insert(14, ", typed"));
    await a.vault.writeText("Team/Big.md", "first and more, typed\n");
    await s.settle();
    await r.vault.writeText("Team/Big.md", "first and more, typed\n");
    await s.settle();
    for (const pc of [a, r]) {
      expect(text(pc.vault, "Team/Big.md")).toBe("first and more, typed\n");
      expect([...pc.vault.files.keys()].filter((path) => path.includes("(your copy"))).toEqual([]);
      expect(pc.folder.health().heldBack).toEqual([]);
    }
    expect(r.notices.some((message) => message.includes("was put back"))).toBe(false);
    expect(a.notices.some((message) => message.includes("couldn't be shared"))).toBe(false);
  });

  it("doesn't undo an edit that came in while its own edit waited for the room's new key, when the file is saved again", async () => {
    const { s, a, c, link } = await pair({ "Team/Plan.md": "a\nb\nc\nd\n" });
    const [id] = [...a.replica.files().keys()];
    link.cut();
    // Apart, Ana changes the first line under the room's key as it was, then starts a new key.
    await a.vault.writeText("Team/Plan.md", "A\nb\nc\nd\n");
    await s.settle();
    const k2 = newRoomKey();
    const version = nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }));
    a.node.offerVersions([version]);
    a.replica.addOwnKey(2, k2);
    // Cy's computer hears of the new key, not having it yet: Cy's change to the last line waits for it.
    c.node.offerVersions([version]);
    await c.vault.writeText("Team/Plan.md", "a\nb\nc\nD\n");
    await s.settle();
    expect(c.replica.hasUnsent(id!)).toBe(true);
    // They meet: Ana's edit comes in (not written to the file while Cy's waits). Another program saves the file again.
    s.net.link(a.node, c.node);
    await s.settle();
    await c.vault.writeText("Team/Plan.md", "a\nb\nc\nD\nE\n");
    await s.settle();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    // Ana's line stays on both computers; nothing of Cy's is lost either (in the note, or kept next to it).
    for (const pc of [a, c]) expect(text(pc.vault, "Team/Plan.md")).toMatch(/^A\n/);
    const cy = [...c.vault.files.keys()].map((path) => text(c.vault, path)).join("");
    expect(cy).toContain("D\nE\n");
  });

  it("takes a deletion made here later for one, when a file it was to trash was gone already", async () => {
    const { c } = await pair({ "Team/Plan.md": "x\n" });
    // As Obsidian does: a file that isn't there isn't trashed, and no deletion event comes.
    const trash = c.vault.trash.bind(c.vault);
    c.vault.trash = async (path: string) => (c.vault.files.has(path) ? trash(path) : undefined);
    await (c.folder as unknown as { trash(relative: string): Promise<void> }).trash("Moved away.md");
    expect((c.folder as unknown as { expected: Map<string, string> }).expected.has("Team/Moved away.md")).toBe(false);
  });

  it("takes in another program's save after the editor's, while the note's typing waits for the room's new key", async () => {
    const { s, a, c, link } = await pair({ "Team/Plan.md": "a\nb\nc\nd\n" });
    const [id] = [...a.replica.files().keys()];
    link.cut();
    const k2 = newRoomKey();
    const version = nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }));
    a.node.offerVersions([version]);
    a.replica.addOwnKey(2, k2);
    c.node.offerVersions([version]);
    // Cy types in the open note (it waits for the key), Obsidian saves it, the editor lets go, and the note's last
    // synced text is no longer kept (only so many are).
    c.bound.add(id!);
    expect(c.replica.edit(id!, (doc) => doc.getText("content").insert(0, "typed\n"))).toBe("queued");
    const typed = c.replica.noteText(id!);
    await c.vault.writeText("Team/Plan.md", typed);
    await s.settle();
    c.bound.delete(id!);
    c.folder.editorLetGo(id!);
    (c.folder as unknown as { texts: Map<string, string> }).texts.clear();
    // A Kanban board adds a line. Nobody else touched the note.
    await c.vault.writeText("Team/Plan.md", `${typed}E\n`);
    await s.settle();
    s.net.link(a.node, c.node);
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    await s.settle();
    expect([...c.vault.files.keys()].filter((path) => path.includes("conflict"))).toEqual([]);
    for (const pc of [a, c]) expect(text(pc.vault, "Team/Plan.md")).toBe("typed\na\nb\nc\nd\nE\n");
  });

  it("doesn't write what it last synced again at start when nothing changed", async () => {
    const { s, c } = await pair({ "Team/Plan.md": "x\n", "Team/Other.md": "y\n" });
    await c.folder.stop();
    const stored = c.saved.state;
    const again = s.make(s.cy, "Team", c.vault, c);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    await again.folder.stop();
    expect(again.saved.state).toBe(stored);
  });

  it("tries a file it couldn't read again on the retries' schedule, not with every change that comes in", async () => {
    const { s, a, c } = await pair({ "Team/Plan.md": "x\n", "Team/Locked.md": "y\n" });
    let reads = 0;
    const read = c.vault.readText.bind(c.vault);
    c.vault.readText = (path: string) => (path.endsWith("Locked.md") && reads++, read(path));
    c.vault.failReads = (path) => path.endsWith("Locked.md");
    await c.vault.writeText("Team/Locked.md", "y2\n");
    await s.settle();
    expect(reads).toBe(1);
    for (let i = 1; i <= 5; i++) {
      await a.vault.writeText("Team/Plan.md", `x${i}\n`);
      await s.settle();
    }
    expect(text(c.vault, "Team/Plan.md")).toBe("x5\n");
    expect(reads).toBe(1);
    // Let go of: taken in by the next retry.
    c.vault.failReads = undefined;
    await vi.waitFor(async () => {
      await s.settle();
      expect(text(a.vault, "Team/Locked.md")).toBe("y2\n");
    }, { timeout: 5_000, interval: 200 });
  });

  it("writes an edit that reached it before the record backing the edit's key, once that key comes", async () => {
    const { s, a, c, link } = await pair({ "Team/Plan.md": "Start\n" });
    const [id] = [...a.replica.files().keys()];
    link.cut();
    // Apart, both start epoch 2 with their own key; Ana's wins when they meet (she is an admin).
    const kc = newRoomKey();
    const ka = newRoomKey();
    c.node.offerVersions([nextVersion(s.ws, c.node.chain.head, s.cy.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, kc) }))]);
    c.replica.addOwnKey(2, kc);
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, ka) }))]);
    a.replica.addOwnKey(2, ka);
    // They meet and Ana types at once: her edit reaches Cy's computer before the record that backs her key.
    s.net.link(a.node, c.node);
    a.replica.edit(id!, (doc) => doc.getText("content").insert(5, " now"));
    await s.settle();
    expect(text(c.vault, "Team/Plan.md")).toBe("Start\n");
    c.replica.refreshKeys();
    a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, ka, { id: s.cy.id, agree: s.cy.agree.publicKey }, s.ana.sign));
    await s.settle();
    expect(c.replica.noteText(id!)).toBe("Start now\n");
    expect(text(c.vault, "Team/Plan.md")).toBe("Start now\n");
  });

  it("puts back a reader's local changes", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Rules.md", "be nice\n");
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    await r.vault.writeText("Team/Rules.md", "anything goes\n");
    await s.settle();
    expect(text(r.vault, "Team/Rules.md")).toBe("be nice\n");
    expect(text(a.vault, "Team/Rules.md")).toBe("be nice\n");
    // Nothing of the reader's is lost: their version stays next to it, on this computer only.
    const copy = [...r.vault.files.keys()].find((path) => path.includes("(your copy"))!;
    expect(text(r.vault, copy)).toBe("anything goes\n");
    expect(r.notices[0]).toContain("was put back");
    expect([...a.vault.files.keys()].some((path) => path.includes("(your copy"))).toBe(false);
    await r.vault.trash("Team/Rules.md");
    await s.settle();
    expect(text(r.vault, "Team/Rules.md")).toBe("be nice\n");
  });

  it("gives clashing names the same tie-break everywhere", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    const one = randomId("f");
    const two = randomId("f");
    a.replica.editIndex((files) => {
      files.set(one, { path: "Same.md", kind: "md" });
      files.set(two, { path: "same.md", kind: "md" });
    });
    a.folder.remoteChanged();
    await s.settle();
    const names = [...a.vault.files.keys()].sort();
    expect(names).toHaveLength(2);
    const loser = one < two ? two : one;
    expect(names.some((name) => name.includes(`(${loser.slice(1, 5)})`))).toBe(true);
    // Someone gives it the clashing name again (renaming it back on a computer of theirs, say): settled again.
    const settled = a.replica.files().get(loser)!.path;
    a.replica.editIndex((files) => files.set(loser, { ...files.get(loser)!, path: loser === one ? "Same.md" : "same.md" }));
    a.folder.remoteChanged();
    await s.settle();
    expect(a.replica.files().get(loser)!.path).toBe(settled);
  });

  it("never writes outside its folder, whatever a writer puts in the index", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    a.replica.editIndex((files) => {
      files.set(randomId("f"), { path: "../escape.md", kind: "md" });
      files.set(randomId("f"), { path: ".obsidian/plugins/x/main.js", kind: "bin" });
    });
    a.folder.remoteChanged();
    await s.settle();
    expect([...a.vault.files.keys()].filter((path) => !path.startsWith("Team/"))).toEqual([]);
    expect([...a.vault.files.keys()]).toEqual([]);
  });

  it("never takes something missing from the index for a deletion", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "keep me\n");
    await a.vault.writeBytes("Team/img.png", new Uint8Array([9, 9]));
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    await a.folder.stop();
    // The device's store is lost (or its key hasn't arrived): it starts from an empty index, remembering the files.
    const fresh = s.make(s.ana, "Team", a.vault);
    fresh.saved.state = a.saved.state;
    await fresh.folder.start();
    await s.settle();
    expect(text(fresh.vault, "Team/Plan.md")).toBe("keep me\n");
    expect(fresh.vault.files.has("Team/img.png")).toBe(true);
    expect(fresh.vault.trashed).toEqual([]);
  });

  it("keeps an attachment version made at the same time as someone else's", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeBytes("Team/img.png", new Uint8Array([1]));
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    link.cut();
    await a.vault.writeBytes("Team/img.png", new Uint8Array([2]));
    await c.vault.writeBytes("Team/img.png", new Uint8Array([3]));
    await s.settle();
    s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    // Both end up with the same file, and the version that lost is kept as a copy, on both sides.
    expect([...a.vault.files.get("Team/img.png")!]).toEqual([...c.vault.files.get("Team/img.png")!]);
    const copies = (pc: typeof a) => [...pc.vault.files.keys()].filter((path) => path.includes("(conflict"));
    expect(copies(a)).toHaveLength(1);
    expect(copies(c)).toHaveLength(1);
    const kept = [...a.vault.files.get(copies(a)[0]!)!];
    expect([[2], [3]]).toContainEqual(kept);
    expect(kept).not.toEqual([...a.vault.files.get("Team/img.png")!]);
  });

  it("doesn't share or write files that could run something", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeBytes("Team/tool.ps1", new Uint8Array([1]));
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    expect(a.replica.files().size).toBe(0);
    expect(a.notices.some((n) => n.includes("tool.ps1"))).toBe(true);
    const blob = a.replica.putBlob(new Uint8Array([7]));
    a.replica.editIndex((files) => files.set(randomId("f"), { path: "run.exe", kind: "bin", blob }));
    a.folder.remoteChanged();
    await s.settle();
    expect(a.vault.files.has("Team/run.exe")).toBe(false);
  });

  it("deleting the room's folder here deletes nothing for anyone else", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/One.md", "1\n");
    await a.vault.writeText("Team/Two.md", "2\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    c.vault.removeFolder("Team");
    await s.settle();
    expect(c.gone).toEqual(["Team"]);
    expect([...a.replica.files().values()].map((entry) => entry.path).sort()).toEqual(["One.md", "Two.md"]);
    expect(text(a.vault, "Team/One.md")).toBe("1\n");
  });

  it("keeps a note too large to share on this computer, and doesn't overwrite it", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    const big = "x".repeat(7 << 20);
    await a.vault.writeText("Team/Big.md", big);
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    expect(a.replica.files().size).toBe(0);
    expect(text(a.vault, "Team/Big.md")?.length).toBe(big.length);
    expect(a.notices.some((n) => n.includes("Big.md") && n.includes("too large"))).toBe(true);
  });

  it("puts a file back under its name when renamed to one that can't be shared", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "plan\n");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    await a.vault.rename("Team/Plan.md", `Team/${"x".repeat(130)}.md`);
    await s.settle();
    expect(text(a.vault, "Team/Plan.md")).toBe("plan\n");
    expect([...a.replica.files().values()].map((entry) => entry.path)).toEqual(["Plan.md"]);
    expect(a.notices.some((n) => n.includes("keeps its old name"))).toBe(true);
  });

  it("shares notes with Windows line endings as the editor sees them, without rewriting the file", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Win.md", "one\r\ntwo\r\n");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    const [id] = [...a.replica.files().keys()];
    expect(a.replica.noteText(id!)).toBe("one\ntwo\n");
    expect(text(a.vault, "Team/Win.md")).toBe("one\r\ntwo\r\n");
    await a.vault.writeText("Team/Win.md", "one\r\ntwo\r\nthree\r\n");
    await s.settle();
    expect(a.replica.noteText(id!)).toBe("one\ntwo\nthree\n");
  });

  it("brings someone else's edit into a note with Windows line endings", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Win.md", "one\r\ntwo\r\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    await c.vault.writeText("Team/Win.md", "one\ntwo\nthree from Cy\n");
    await s.settle();
    expect(text(a.vault, "Team/Win.md")).toBe("one\ntwo\nthree from Cy\n");
  });

  it("keeps an edit that may not have been stored before Obsidian stopped", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    link.cut();
    // Ana edits, but her disk never manages to store the change before Obsidian stops.
    a.node.persist = () => Promise.reject(new Error("disk full"));
    await a.vault.writeText("Team/Plan.md", "base\nAna's last words\n");
    await s.settle();
    await a.folder.stop();
    // Ana starts again: her store lacks the edit (Cy has the version before it), her file has it.
    const again = s.make(s.ana, "Team", a.vault);
    again.saved.state = a.saved.state;
    s.net.link(again.node, c.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    const files = [...again.vault.files.keys()];
    const copy = files.find((path) => path.includes("(conflict"));
    expect(copy && text(again.vault, copy)).toBe("base\nAna's last words\n");
  });

  it("keeps someone's edit it couldn't store, if Obsidian stops before anyone who has it is back", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const c = s.make(s.cy, "Team");
    const r = s.make(s.rae, "Team");
    for (const device of [s.ana, s.cy, s.rae]) s.giveKey(a, device);
    a.replica.refreshKeys();
    await a.folder.start();
    const toCy = s.net.link(a.node, c.node);
    const toRae = s.net.link(a.node, r.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    // Rae's computer goes away with the note as it was; then Cy's edit reaches Ana's, whose disk can't store it.
    toRae.cut();
    a.node.persist = () => Promise.reject(new Error("disk full"));
    await c.vault.writeText("Team/Plan.md", "base\nfrom Cy\n");
    await s.settle();
    expect(text(a.vault, "Team/Plan.md")).toBe("base\nfrom Cy\n");
    await a.folder.stop();
    toCy.cut();
    // Ana's computer starts again while Cy's is away, and hears only from Rae's, which never had the edit.
    const again = s.make(s.ana, "Team", a.vault);
    again.saved.state = a.saved.state;
    s.net.link(again.node, r.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    const copy = [...again.vault.files.keys()].find((path) => path.includes("(conflict"));
    expect(copy && text(again.vault, copy)).toBe("base\nfrom Cy\n");
  });

  it("keeps what was typed while the room's new key was missing, if Obsidian stops before it comes", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    // Ana starts a new room key and goes away before Cy's computer gets it; Cy types on in the open note.
    const k2 = newRoomKey();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) }))]);
    await s.settle();
    link.cut();
    const [id] = [...c.replica.files().keys()];
    c.bound.add(id!);
    expect(c.replica.edit(id!, (doc) => doc.getText("content").insert(5, "typed meanwhile\n"))).toBe("queued");
    await c.vault.writeText("Team/Plan.md", "base\ntyped meanwhile\n");
    await s.settle();
    await c.folder.stop();
    // Cy's computer starts again and hears from Ana's, which never had the typing: it stays, as changed here.
    const again = s.make(s.cy, "Team", c.vault);
    again.saved.state = c.saved.state;
    s.net.link(again.node, a.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect(text(again.vault, "Team/Plan.md")).toBe("base\ntyped meanwhile\n");
    expect([...again.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
  });

  it("trashes a note someone else deleted while it was off, once only what it received there was left unstored", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    // Ana's disk stores her own edit after a moment, and never Cy's.
    a.node.persist = (env) => (env.author === s.ana.id ? new Promise<void>((resolve) => setTimeout(resolve, 100)) : Promise.reject(new Error("disk full")));
    await c.vault.writeText("Team/Plan.md", "base\nfrom Cy\n");
    await s.settle();
    await a.vault.writeText("Team/Plan.md", "base\nfrom Cy\nfrom Ana\n");
    await new Promise((resolve) => setTimeout(resolve, 700));
    await s.settle();
    expect(text(c.vault, "Team/Plan.md")).toBe("base\nfrom Cy\nfrom Ana\n");
    await a.folder.stop();
    link.cut();
    // While Ana is away, Cy deletes the note.
    await c.vault.trash("Team/Plan.md");
    await s.settle();
    const again = s.make(s.ana, "Team", a.vault);
    again.saved.state = a.saved.state;
    s.net.link(again.node, c.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect(again.vault.files.has("Team/Plan.md")).toBe(false);
    expect(again.notices.filter((message) => message.includes("deleted by someone else"))).toEqual([]);
  });

  it("keeps an attachment's version whose entry it couldn't store, if Obsidian stops before anyone who has it is back", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeBytes("Team/plan.pdf", new Uint8Array([1, 1, 1]));
    const c = s.make(s.cy, "Team");
    const r = s.make(s.rae, "Team");
    for (const device of [s.ana, s.cy, s.rae]) s.giveKey(a, device);
    a.replica.refreshKeys();
    await a.folder.start();
    const toCy = s.net.link(a.node, c.node);
    const toRae = s.net.link(a.node, r.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    // Rae's computer goes away; Cy saves a new version, whose index entry Ana's disk can't store (the attachment
    // itself is stored).
    toRae.cut();
    a.node.persist = (env) => (env.k === "b" ? Promise.resolve() : Promise.reject(new Error("disk full")));
    await c.vault.writeBytes("Team/plan.pdf", new Uint8Array([2, 2, 2]));
    await s.settle();
    expect([...a.vault.files.get("Team/plan.pdf")!]).toEqual([2, 2, 2]);
    await a.folder.stop();
    toCy.cut();
    // Ana's computer starts again while Cy's is away, and hears only from Rae's, which has the old version.
    const again = s.make(s.ana, "Team", a.vault);
    again.saved.state = a.saved.state;
    s.net.link(again.node, r.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    const copy = [...again.vault.files.keys()].find((path) => path.includes("(conflict"));
    expect(copy && [...again.vault.files.get(copy)!]).toEqual([2, 2, 2]);
  });

  it("clears a note's mark once what it received there is stored, even with nothing else going on", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    // Ana's disk is slow: Cy's edit is stored there a second after her folder took it in and saved its state.
    a.node.persist = () => new Promise<void>((resolve) => setTimeout(resolve, 1_000));
    await c.vault.writeText("Team/Plan.md", "base\nfrom Cy\n");
    await s.settle();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(Object.values(a.saved.state!.known).map((known) => known.unstored)).toContain("received");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await s.settle();
    expect(Object.values(a.saved.state!.known).filter((known) => known.unstored)).toEqual([]);
  });

  it("starts on a folder of many synced files without looking each one up among all the others", async () => {
    const s = setup();
    // 5,000 files remembered as synced in an earlier session.
    const vault = new MemoryVault();
    const known: RoomFolderState["known"] = {};
    for (let i = 0; i < 5000; i++) {
      await vault.writeText(`Team/Note ${i}.md`, "");
      known[randomId("f")] = { path: `Note ${i}.md`, hash: "", size: 0, mtime: 0 };
    }
    const a = s.make(s.ana, "Team", vault);
    a.saved.state = { known };
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    const start = performance.now();
    await a.folder.start();
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("doesn't hold in doubt an edit stored just as Obsidian stopped", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    // A slow disk: Obsidian stops while the last edit is still being written.
    a.node.persist = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
    await a.vault.writeText("Team/Plan.md", "base\nlast words\n");
    await a.folder.stop();
    expect(Object.values(a.saved.state!.known).filter((known) => known.unstored)).toEqual([]);
  });

  it("keeps an edit that may not have been stored when someone else deletes the file", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    link.cut();
    a.node.persist = () => Promise.reject(new Error("disk full"));
    await a.vault.writeText("Team/Plan.md", "base\nAna's last words\n");
    await s.settle();
    await a.folder.stop();
    await c.vault.trash("Team/Plan.md");
    await s.settle();
    const again = s.make(s.ana, "Team", a.vault);
    again.saved.state = a.saved.state;
    s.net.link(again.node, c.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect(text(again.vault, "Team/Plan.md")).toBe("base\nAna's last words\n");
    expect(text(c.vault, "Team/Plan.md")).toBe("base\nAna's last words\n");
  });

  it("shares again a new file whose entry wasn't stored before Obsidian stopped", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    link.cut();
    a.node.persist = () => Promise.reject(new Error("disk full"));
    await a.vault.writeText("Team/New.md", "");
    await s.settle();
    await a.folder.stop();
    const again = s.make(s.ana, "Team", a.vault);
    again.saved.state = a.saved.state;
    s.net.link(again.node, c.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect([...c.replica.files().values()].map((entry) => entry.path)).toEqual(["New.md"]);
  });

  it("deletes a file it never changed when someone else does, even while its own writes are slow", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await c.vault.writeText("Team/Cy.md", "from Cy\n");
    await s.settle();
    // Ana's disk is stuck while she adds a note; meanwhile Cy edits his note, then deletes it.
    a.node.persist = () => new Promise<void>(() => {});
    await a.vault.writeText("Team/New.md", "new\n");
    await s.settle();
    await c.vault.writeText("Team/Cy.md", "from Cy, edited\n");
    await s.settle();
    expect(text(a.vault, "Team/Cy.md")).toBe("from Cy, edited\n");
    await c.vault.trash("Team/Cy.md");
    await s.settle();
    expect(a.vault.files.has("Team/Cy.md")).toBe(false);
    expect(a.notices.filter((message) => message.includes("deleted by someone else"))).toEqual([]);
  });

  it("deletes a file it never changed when someone else did while it was off, even if its own last writes failed", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await c.vault.writeText("Team/Cy.md", "from Cy\n");
    await s.settle();
    // Ana's disk fails while she adds a note and Cy's edit comes in; then Obsidian stops.
    a.node.persist = () => Promise.reject(new Error("disk full"));
    await a.vault.writeText("Team/New.md", "new\n");
    await s.settle();
    await c.vault.writeText("Team/Cy.md", "from Cy, edited\n");
    await s.settle();
    await a.folder.stop();
    link.cut();
    // While Ana is away, Cy deletes his note.
    await c.vault.trash("Team/Cy.md");
    await s.settle();
    const again = s.make(s.ana, "Team", a.vault);
    again.saved.state = a.saved.state;
    s.net.link(again.node, c.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect(again.vault.files.has("Team/Cy.md")).toBe(false);
    expect([...c.replica.files().values()].map((entry) => entry.path)).toEqual(["New.md"]);
  });

  it("never writes over a note held back here, even when someone else changes it", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    const [id] = [...a.replica.files().keys()];
    // An editor's change to the note couldn't be shared, so the note is held back here; then Cy changes it.
    a.folder.holdBackNote(id!);
    await c.vault.writeText("Team/Plan.md", "base\nfrom Cy\n");
    await s.settle();
    expect(text(a.vault, "Team/Plan.md")).toBe("base\n");
  });

  it("takes another change to a new note still waiting for the room key as a change, not as one more new note", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    const c = s.make(s.cy, "Team");
    s.net.link(a.node, c.node);
    await a.folder.start();
    await a.vault.writeText("Team/Early.md", "early\n");
    await s.settle();
    await a.vault.writeText("Team/Early.md", "early, then more\n");
    await s.settle();
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.folder.remoteChanged();
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    expect([...c.replica.files().values()].map((entry) => entry.path)).toEqual(["Early.md"]);
    expect(text(c.vault, "Team/Early.md")).toBe("early, then more\n");
  });

  it("shares again a note made while the room key was missing, if Obsidian stopped before its entry was stored", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    const c = s.make(s.cy, "Team");
    s.net.link(a.node, c.node);
    await a.folder.start();
    // No room key yet: Ana's new note waits for it; when it comes, her disk fails, and Obsidian stops.
    await a.vault.writeText("Team/Early.md", "early\n");
    await s.settle();
    a.node.persist = () => Promise.reject(new Error("disk full"));
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.folder.remoteChanged();
    await s.settle();
    await a.folder.stop();
    const again = s.make(s.ana, "Team", a.vault);
    again.saved.state = a.saved.state;
    s.net.link(again.node, c.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect([...c.replica.files().values()].map((entry) => entry.path)).toEqual(["Early.md"]);
  });

  it("keeps a change another program made as a copy, rather than undo someone's edit not written here yet", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    // Cy's edit reaches Ana's computer; before it is written there, a script changes the same line on Ana's.
    await c.vault.writeText("Team/Plan.md", "base, Cy\n");
    await c.folder.settled();
    s.net.pump();
    await a.vault.writeText("Team/Plan.md", "base, a script\n");
    await s.settle();
    expect(text(c.vault, "Team/Plan.md")).toBe("base, Cy\n");
    expect(text(a.vault, "Team/Plan.md")).toBe("base, Cy\n");
    const copy = [...a.vault.files.keys()].find((path) => path.includes("(conflict"));
    expect(copy && text(a.vault, copy)).toBe("base, a script\n");
    // Cy compares the two and deletes the copy moments later: it goes for everyone, not shared again as Ana's work.
    await s.settle();
    expect(c.vault.files.has(copy!)).toBe(true);
    await c.vault.trash(copy!);
    await s.settle();
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    await s.settle();
    for (const pc of [a, c]) expect(pc.vault.files.has(copy!)).toBe(false);
    expect(a.notices.some((n) => n.includes("deleted by someone else"))).toBe(false);
  });

  it("still shares again a copy of a clash changed here after someone else deleted it", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    await c.vault.writeText("Team/Plan.md", "base, Cy\n");
    await c.folder.settled();
    s.net.pump();
    await a.vault.writeText("Team/Plan.md", "base, a script\n");
    await s.settle();
    const copy = [...a.vault.files.keys()].find((path) => path.includes("(conflict"))!;
    // Ana works in the copy; Cy deletes it meanwhile.
    await a.vault.writeText(copy, "base, a script, and Ana's notes\n");
    await s.settle();
    await c.vault.trash(copy);
    await s.settle();
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    await s.settle();
    expect(text(a.vault, copy)).toBe("base, a script, and Ana's notes\n");
    expect(a.notices.some((n) => n.includes("deleted by someone else"))).toBe(true);
  }, 15_000);

  it("merges a save of other lines made while someone's edit waits to be written, rather than keep a copy", async () => {
    const { s, a, c } = await pair({ "Board.md": "## To do\n\n- [ ] task a\n- [ ] task b\n\n## Done\n\n" });
    // Cy's first edit is written on Ana's computer at once; his next one waits there (see NOTE_WRITE_GAP_MS), and Ana's
    // board is saved meanwhile, with a card of hers moved.
    await c.vault.writeText("Team/Board.md", "## To do\n\n- [ ] task a, Cy\n- [ ] task b\n\n## Done\n\n");
    await s.settle();
    await c.vault.writeText("Team/Board.md", "## To do\n\n- [ ] task a, Cy again\n- [ ] task b\n\n## Done\n\n");
    await c.folder.settled();
    s.net.pump();
    await a.vault.writeText("Team/Board.md", "## To do\n\n- [ ] task a, Cy\n\n## Done\n\n- [x] task b\n");
    await s.settle();
    for (const pc of [a, c]) {
      expect(text(pc.vault, "Team/Board.md")).toBe("## To do\n\n- [ ] task a, Cy again\n\n## Done\n\n- [x] task b\n");
      expect([...pc.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
    }
  });

  it("doesn't sync a folder whose last synced state can't be read, and leaves that state alone", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.vault.writeText("Team/Plan.md", "here\n");
    let saves = 0;
    const folder = new RoomFolder({
      folder: "Team",
      replica: a.replica,
      vault: a.vault,
      deviceName: "PC",
      isBound: () => false,
      loadState: () => Promise.reject(new Error("locked")),
      saveState: async () => void saves++,
      loadSaves: async () => null,
      saveSaves: async () => void saves++,
      notify: (message) => a.notices.push(message),
      log: () => {}
    });
    await folder.start();
    await folder.onLocalWrite("Team/Plan.md");
    await folder.stop();
    expect(saves).toBe(0);
    expect(a.replica.files().size).toBe(0);
    expect(a.notices.join()).toMatch(/isn't syncing/);
  });

  it("does nothing more once the room's replica is let go", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    const [id] = [...a.replica.files().keys()];
    // A change still queued when the room goes (access ended, or the room is being made again).
    void a.folder.onLocalWrite("Team/Plan.md");
    a.vault.files.set("Team/Plan.md", new TextEncoder().encode("changed\n"));
    a.replica.destroy();
    expect(() => a.replica.editIndex(() => {})).toThrow(/destroyed/);
    await a.folder.stop();
    expect(a.saved.state!.known[id!]!.hash).toBe(createHash("sha256").update("base\n").digest("base64url"));
  });

  it("doesn't call a newer version of someone else's attachment a clash", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeBytes("Team/img.png", new Uint8Array([1]));
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    link.cut();
    // Ana saves the image twice while Cy is away; Cy then gets only the newest.
    await a.vault.writeBytes("Team/img.png", new Uint8Array([2]));
    await s.settle();
    await a.vault.writeBytes("Team/img.png", new Uint8Array([3]));
    await s.settle();
    s.net.link(a.node, c.node);
    await s.settle();
    expect([...c.vault.files.get("Team/img.png")!]).toEqual([3]);
    expect([...c.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
  });

  it("shares a deletion made just before stopping, and an attachment added back after its blob was cleaned up", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Gone.md", "bye\n");
    await a.vault.writeBytes("Team/report.pdf", new Uint8Array([5, 5]));
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    await a.vault.trash("Team/Gone.md");
    await a.folder.stop();
    expect([...a.replica.files().values()].map((entry) => entry.path)).toEqual(["report.pdf"]);
    // The PDF is deleted and its blob cleaned up; the same file is added back later.
    const again = s.make(s.ana, "Team", a.vault, a);
    await again.folder.start();
    await a.vault.trash("Team/report.pdf");
    await s.settle();
    const [meta] = again.node.store.blobsOf(s.roomId);
    again.node.store.dropBlobs(s.roomId, [`${meta!.author}/${meta!.id}`]);
    await a.vault.writeBytes("Team/report.pdf", new Uint8Array([5, 5]));
    await s.settle();
    expect([...again.replica.files().values()].map((entry) => entry.path)).toEqual(["report.pdf"]);
    expect(again.node.store.blobKeys(s.roomId)).toHaveLength(1);
  });

  it("leaves notes open in an editor to the editor", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Live.md", "start\n");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    const [id] = [...a.replica.files().keys()];
    a.bound.add(id!);
    a.replica.noteDoc(id!).getText("content").insert(0, "typed ");
    a.folder.remoteChanged();
    await s.settle();
    expect(text(a.vault, "Team/Live.md")).toBe("start\n");
  });

  /** Ana and Cy, both writers, sharing the room's folder (Ana's files first). */
  async function pair(files: Record<string, string | Uint8Array> = {}) {
    const s = setup();
    const a = s.make(s.ana, "Team");
    for (const [path, content] of Object.entries(files)) {
      if (typeof content === "string") await a.vault.writeText(path, content);
      else await a.vault.writeBytes(path, content);
    }
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    return { s, a, c, link };
  }

  it("doesn't put back on a reader's computer a note whose history there can't be read", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "# Plan\n");
    const r = s.make(s.rae, "Team");
    for (const device of [s.ana, s.rae]) s.giveKey(a, device);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    const id = [...r.replica.files().keys()][0]!;
    link.cut();
    // As after a restart while another program holds the note's history on disk.
    const store = r.node.store;
    store.compact(s.roomId, id, store.envelopesOf(s.roomId, id).updates, {});
    store.setUnreadable(s.roomId, id, true);
    r.replica.reload(id);
    await r.vault.writeText("Team/Plan.md", "# Plan\nmine\n");
    await s.settle();
    expect(text(r.vault, "Team/Plan.md")).toBe("# Plan\nmine\n");
  });

  it("looks only at the note that changed when one of many is edited elsewhere", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i++) files[`Team/n${i}.md`] = `note ${i}\n`;
    const { s, a, c } = await pair(files);
    const read = new Set<string>();
    const noteText = c.replica.noteText.bind(c.replica);
    c.replica.noteText = (id) => {
      read.add(id);
      return noteText(id);
    };
    await a.vault.writeText("Team/n3.md", "note 3\nmore\n");
    await s.settle();
    expect(text(c.vault, "Team/n3.md")).toBe("note 3\nmore\n");
    expect([...read].map((id) => c.replica.files().get(id)?.path)).toEqual(["n3.md"]);
  });

  it("leaves a note as it is while its history here can't be read, and syncs it once it can", async () => {
    const { s, a, c, link } = await pair({ "Team/Plan.md": "# Plan\n- one\n" });
    const id = [...c.replica.files().keys()][0]!;
    link.cut();
    await c.folder.stop();
    // Cy restarts while another program holds the note's history on disk: the store opens without it.
    const store = c.node.store;
    const { snapshots, updates } = store.envelopesOf(s.roomId, id);
    expect(snapshots).toHaveLength(0);
    store.compact(s.roomId, id, updates, {});
    store.setUnreadable(s.roomId, id, true);
    const c2 = s.make(s.cy, "Team", c.vault, c);
    c2.replica.refreshKeys();
    await c2.folder.start();
    await s.settle();
    expect(text(c2.vault, "Team/Plan.md")).toBe("# Plan\n- one\n");
    // An edit made here meanwhile isn't shared on what little is known of the note.
    await c2.vault.writeText("Team/Plan.md", "# Plan\n- one\n- two\n");
    await s.settle();
    expect(c2.replica.noteText(id)).toBe("");
    // The history can be read now: it is taken in, and the edit made here is shared.
    for (const env of updates) store.add(env);
    store.setUnreadable(s.roomId, id, false);
    for (const env of updates) c2.replica.receive(env);
    c2.folder.remoteChanged(id);
    s.net.link(a.node, c2.node);
    await s.settle();
    expect(text(a.vault, "Team/Plan.md")).toBe("# Plan\n- one\n- two\n");
    expect(text(c2.vault, "Team/Plan.md")).toBe("# Plan\n- one\n- two\n");
  });

  it("keeps one of two values saved at the same moment in the same place, and the other as a copy", async () => {
    const { s, a, c, link } = await pair({ "Team/Task.md": "---\ndue: 2030-01-01\n---\nPlan\n" });
    link.cut();
    // Another plugin writes a different date on each computer while they are apart.
    await a.vault.writeText("Team/Task.md", "---\ndue: 2030-01-03\n---\nPlan\n");
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", "---\ndue: 2030-01-04\n---\nPlan\n");
    await c.folder.settled();
    s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    const main = text(a.vault, "Team/Task.md")!;
    expect(text(c.vault, "Team/Task.md")).toBe(main);
    expect(["---\ndue: 2030-01-03\n---\nPlan\n", "---\ndue: 2030-01-04\n---\nPlan\n"]).toContain(main);
    const other = main.includes("01-03") ? "---\ndue: 2030-01-04\n---\nPlan\n" : "---\ndue: 2030-01-03\n---\nPlan\n";
    const copies = [a.vault, c.vault].flatMap((vault) => [...vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => text(vault, path)));
    expect(copies).toContain(other);
  });

  it("keeps one of two dates written over the same one whole, and what only one side changed", async () => {
    const { s, a, c, link } = await pair({ "Team/Task.md": "---\ntitle: Plan\nstart: 2030-01-09\nend: 2030-01-20\n---\n" });
    link.cut();
    // Ana's plugin moves the task by three days, Cy's to the next month (and renames it); the dates share characters.
    const ana = "---\ntitle: Plan\nstart: 2030-01-12\nend: 2030-01-23\n---\n";
    const cy = "---\ntitle: Plan B\nstart: 2030-02-03\nend: 2030-01-20\n---\n";
    await a.vault.writeText("Team/Task.md", ana);
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", cy);
    await c.folder.settled();
    s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    const main = text(a.vault, "Team/Task.md")!;
    expect(text(c.vault, "Team/Task.md")).toBe(main);
    // One start date, whole (either may be kept, the same everywhere); what only one side changed stays.
    const start = /start: (.*)/.exec(main)?.[1];
    expect(["2030-01-12", "2030-02-03"]).toContain(start);
    expect(main).toBe(`---\ntitle: Plan B\nstart: ${start}\nend: 2030-01-23\n---\n`);
    // The other date is kept in a copy (shared like any file), in the note as it then was.
    const other = start === "2030-01-12" ? "2030-02-03" : "2030-01-12";
    const copies = [a.vault, c.vault].flatMap((vault) => [...vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => text(vault, path)));
    expect(new Set(copies)).toEqual(new Set([`---\ntitle: Plan B\nstart: ${other}\nend: 2030-01-23\n---\n`]));
  });

  /** Each computer saves `saves` (in turn) of a note while apart; then they meet. Returns the note and the copies. */
  async function savedApart(base: string, ana: string[], cy: string[], bind = false, restart = false) {
    const { s, a, c, link } = await pair({ "Team/Task.md": base });
    const id = [...a.replica.files().keys()][0]!;
    link.cut();
    for (const [pc, saves] of [[a, ana], [c, cy]] as const) {
      for (const save of saves) {
        await pc.vault.writeText("Team/Task.md", save);
        await pc.folder.settled();
      }
      if (bind) pc.bound.add(id);
    }
    let pcs = [a, c];
    if (restart) {
      // Both stop and start again; each has all of the other's saves before its folder starts.
      for (const pc of pcs) await pc.folder.stop();
      pcs = [s.make(s.ana, "Team", a.vault, a), s.make(s.cy, "Team", c.vault, c)];
      s.net.link(a.node, c.node);
      s.net.pump();
      for (const pc of pcs) {
        pc.replica.refreshKeys();
        await pc.folder.start();
      }
    } else s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    const notes = pcs.map((pc) => pc.replica.noteText(id));
    const copies = new Set([a.vault, c.vault].flatMap((vault) => [...vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => text(vault, path))));
    return { notes, copies };
  }

  const board = "## Todo\n- [ ] Ship release\n- [ ] Write notes\n## Done\n- [ ] Old task\n";
  const moved = "## Todo\n- [ ] Write notes\n## Done\n- [ ] Ship release\n- [ ] Old task\n";

  it("keeps a card checked off where it was rather than also the same card moved on another computer, and the move as a copy", async () => {
    const { notes, copies } = await savedApart(board, [moved], [board.replace("- [ ] Ship", "- [x] Ship")]);
    expect(notes).toEqual([board.replace("- [ ] Ship", "- [x] Ship"), board.replace("- [ ] Ship", "- [x] Ship")]);
    expect(copies).toEqual(new Set([moved]));
  });

  it("keeps one card of two computers that moved it to different places, and the other place as a copy", async () => {
    const elsewhere = "## Todo\n- [ ] Write notes\n## Done\n- [ ] Old task\n- [ ] Ship release\n";
    const { notes, copies } = await savedApart(board, [moved], [elsewhere]);
    expect(notes[1]).toBe(notes[0]);
    expect([moved, elsewhere]).toContain(notes[0]);
    expect(copies).toEqual(new Set([notes[0] === moved ? elsewhere : moved]));
  });

  it("keeps one line of two computers that each changed it twice while apart", async () => {
    const { notes, copies } = await savedApart("due: 2030-01-09\n", ["due: 2030-01-10\n", "due: 2030-01-11\n"], ["due: 2030-02-01\n", "due: 2030-02-02\n"]);
    expect(notes[1]).toBe(notes[0]);
    expect(["due: 2030-01-11\n", "due: 2030-02-02\n"]).toContain(notes[0]);
    expect(copies).toEqual(new Set([notes[0] === "due: 2030-01-11\n" ? "due: 2030-02-02\n" : "due: 2030-01-11\n"]));
  });

  it("keeps one line of two computers that each changed it twice while apart, after a restart too", async () => {
    const { notes, copies } = await savedApart("due: 2030-01-09\n", ["due: 2030-01-10\n", "due: 2030-01-11\n"], ["due: 2030-02-01\n", "due: 2030-02-02\n"], false, true);
    expect(notes[1]).toBe(notes[0]);
    expect(["due: 2030-01-11\n", "due: 2030-02-02\n"]).toContain(notes[0]);
    expect(copies).toEqual(new Set([notes[0] === "due: 2030-01-11\n" ? "due: 2030-02-02\n" : "due: 2030-01-11\n"]));
  });

  it("keeps the losing version as a copy when the note is open in an editor", async () => {
    const { notes, copies } = await savedApart("due: 2030-01-09\n", ["due: 2030-01-12\n"], ["due: 2030-02-03\n"], true);
    expect(notes[1]).toBe(notes[0]);
    expect(["due: 2030-01-12\n", "due: 2030-02-03\n"]).toContain(notes[0]);
    expect(copies).toEqual(new Set([notes[0] === "due: 2030-01-12\n" ? "due: 2030-02-03\n" : "due: 2030-01-12\n"]));
  });

  it("keeps a line a plugin wrote over one typed into at the same moment, and the typed version as a copy", async () => {
    const { s, a, c, link } = await pair({ "Team/Task.md": "---\ndue: 2030-01-09\n---\n" });
    const id = [...a.replica.files().keys()][0]!;
    link.cut();
    // A plugin on Ana's computer writes a new date; on Cy's, someone types over one digit of the old one.
    await a.vault.writeText("Team/Task.md", "---\ndue: 2030-02-03\n---\n");
    await a.folder.settled();
    c.bound.add(id);
    const typed = c.replica.noteDoc(id);
    const at = typed.getText("content").toString().indexOf("9");
    typed.transact(() => {
      typed.getText("content").delete(at, 1);
      typed.getText("content").insert(at, "7");
    });
    s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    // Ana's line is kept whole, on both computers; what was typed is kept on Cy's as a copy.
    expect(a.replica.noteText(id)).toBe("---\ndue: 2030-02-03\n---\n");
    expect(c.replica.noteText(id)).toBe("---\ndue: 2030-02-03\n---\n");
    const copies = new Set([a.vault, c.vault].flatMap((vault) => [...vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => text(vault, path))));
    expect(copies).toEqual(new Set(["---\ndue: 2030-01-07\n---\n"]));
  });

  it("never runs two lines together, even when the other's save only comes inside a snapshot", async () => {
    const { s, a, c, link } = await pair({ "Team/Task.md": "---\ndue: 2030-01-09\n---\n" });
    const id = [...a.replica.files().keys()][0]!;
    link.cut();
    await a.vault.writeText("Team/Task.md", "---\ndue: 2030-01-12\n---\n");
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", "---\ndue: 2030-02-03\n---\n");
    await c.folder.settled();
    // Cy's save now travels only inside a snapshot, which tells nobody whose lines it holds.
    expect(c.replica.snapshot(id, true)).not.toBeNull();
    s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    const note = a.replica.noteText(id);
    expect(c.replica.noteText(id)).toBe(note);
    const dates = note.split("\n").filter((line) => line.startsWith("due"));
    expect(dates.length).toBeGreaterThan(0);
    for (const line of dates) expect(line).toMatch(/^due: 2030-\d\d-\d\d$/);
    const copies = [a.vault, c.vault].flatMap((vault) => [...vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => text(vault, path)));
    for (const date of ["2030-01-12", "2030-02-03"]) expect([note, ...copies].join()).toContain(date);
    // The line it brings that wasn't there before counts like one in an update: one line stays, the other is a copy.
    expect(dates).toHaveLength(1);
    expect(new Set(copies)).toEqual(new Set([`---\ndue: ${dates[0] === "due: 2030-01-12" ? "2030-02-03" : "2030-01-12"}\n---\n`]));
  });

  it("doesn't take a line typed in front of a saved one long ago for a rival when a snapshot brings it", async () => {
    // Ids are random, and what decides depends on them: tried many times.
    for (let round = 0; round < 16; round++) {
      const { s, a, c, link } = await pair({ "Team/Task.md": "---\ndue: 2030-01-09\n---\n" });
      const id = [...a.replica.files().keys()][0]!;
      // A line added above "due" earlier, then Ana's computer starts the note afresh (another Yjs client from then on).
      const text = a.replica.noteDoc(id).getText("content");
      text.insert(text.toString().indexOf("due"), "x: 1\n");
      await s.settle();
      a.replica.reload(id);
      link.cut();
      await a.vault.writeText("Team/Task.md", "---\nx: 1\ndue: 2030-01-12\n---\n");
      await a.folder.settled();
      await c.vault.writeText("Team/Task.md", "---\nx: 1\ndue: 2030-02-03\n---\n");
      await c.folder.settled();
      expect(c.replica.snapshot(id, true)).not.toBeNull();
      s.net.link(a.node, c.node);
      await s.settle();
      await s.settle();
      const note = a.replica.noteText(id);
      expect(c.replica.noteText(id)).toBe(note);
      expect(note.split("\n").filter((line) => line.startsWith("due"))).toHaveLength(1);
      expect(note).toContain("x: 1\n");
    }
  });

  it("keeps what was typed elsewhere in a note whose saved line clashed, on the winner and the loser", async () => {
    const { s, a, c, link } = await pair({ "Team/Task.md": "---\ndue: 2030-01-09\n---\nPlan\nNotes here\n" });
    const id = [...a.replica.files().keys()][0]!;
    link.cut();
    await a.vault.writeText("Team/Task.md", "---\ndue: 2030-01-12\n---\nPlan\nNotes here\n");
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", "---\ndue: 2030-02-03\n---\nPlan\nNotes here\n");
    await c.folder.settled();
    // Both also type in the body, in an editor.
    for (const [pc, typed] of [[a, " by Ana"], [c, " by Cy"]] as const) {
      pc.bound.add(id);
      const body = pc.replica.noteDoc(id).getText("content");
      body.insert(body.toString().indexOf("here") + 4, typed);
    }
    s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    const note = a.replica.noteText(id);
    expect(c.replica.noteText(id)).toBe(note);
    expect(note.split("\n").filter((line) => line.startsWith("due"))).toHaveLength(1);
    expect(note).toMatch(/Notes here( by Ana| by Cy){2}\n$/);
  });

  it("settles a clash whose other line comes inside a snapshot that holds both lines", async () => {
    const s = setup("write");
    const [a, c, r] = [s.make(s.ana, "Team"), s.make(s.cy, "Team"), s.make(s.rae, "Team")];
    await a.vault.writeText("Team/Task.md", "---\ndue: 2030-01-09\n---\n");
    for (const pc of [a, c, r]) s.giveKey(a, pc.device);
    const links = [s.net.link(a.node, c.node), s.net.link(a.node, r.node), s.net.link(c.node, r.node)];
    for (const pc of [a, c, r]) {
      pc.replica.refreshKeys();
      await pc.folder.start();
    }
    await s.settle();
    const id = [...a.replica.files().keys()][0]!;
    for (const link of links) link.cut();
    await a.vault.writeText("Team/Task.md", "---\ndue: 2030-01-12\n---\n");
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", "---\ndue: 2030-02-03\n---\n");
    await c.folder.settled();
    // Rae gets Cy's save, then Ana's (and Ana settles against Cy's), and keeps both only in a snapshot of her own.
    let link = s.net.link(c.node, r.node);
    await s.settle();
    link.cut();
    link = s.net.link(a.node, r.node);
    await s.settle();
    expect(r.replica.snapshot(id, true)).not.toBeNull();
    link.cut();
    // Cy meets Rae alone: Ana's line reaches it only in that snapshot, along with Cy's own.
    s.net.link(c.node, r.node);
    await s.settle();
    s.net.link(a.node, c.node);
    s.net.link(a.node, r.node);
    await s.settle();
    await s.settle();
    const note = a.replica.noteText(id);
    for (const pc of [c, r]) expect(pc.replica.noteText(id)).toBe(note);
    expect(note.split("\n").filter((line) => line.startsWith("due"))).toHaveLength(1);
  });

  it("keeps the line of an earlier clash in the copy of a later one", async () => {
    const { s, a, c, link } = await pair({ "Team/Task.md": "---\ndue: 2030-01-09\n---\nstatus: open\n" });
    const id = [...a.replica.files().keys()][0]!;
    link.cut();
    await a.vault.writeText("Team/Task.md", "---\ndue: 2030-01-12\n---\nstatus: open\n");
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", "---\ndue: 2030-02-03\n---\nstatus: open\n");
    await c.folder.settled();
    let joined = s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    const due = /due: .*/.exec(a.replica.noteText(id))![0];
    joined.cut();
    // A second clash, on another line, found as the note loads after both restart.
    await a.vault.writeText("Team/Task.md", `---\n${due}\n---\nstatus: done A\n`);
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", `---\n${due}\n---\nstatus: done C\n`);
    await c.folder.settled();
    for (const pc of [a, c]) await pc.folder.stop();
    const restarted = [s.make(s.ana, "Team", a.vault, a), s.make(s.cy, "Team", c.vault, c)];
    joined = s.net.link(a.node, c.node);
    s.net.pump();
    for (const pc of restarted) {
      pc.replica.refreshKeys();
      await pc.folder.start();
    }
    await s.settle();
    await s.settle();
    const note = a.replica.noteText(id);
    expect(note).toContain(`${due}\n`);
    const kept = /status: (.*)/.exec(note)![1];
    const other = kept === "done A" ? "done C" : "done A";
    const copies = [a.vault, c.vault].flatMap((vault) => [...vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => text(vault, path)));
    expect(copies).toContain(`---\n${due}\n---\nstatus: ${other}\n`);
  });

  /** Ana, Cy and Rae, all writers, each with the room's folder, all linked; `links()` cuts them all. */
  async function trio(base: string) {
    const s = setup("write");
    const [a, c, r] = [s.make(s.ana, "Team"), s.make(s.cy, "Team"), s.make(s.rae, "Team")];
    await a.vault.writeText("Team/Task.md", base);
    for (const pc of [a, c, r]) s.giveKey(a, pc.device);
    const links = [s.net.link(a.node, c.node), s.net.link(a.node, r.node), s.net.link(c.node, r.node)];
    for (const pc of [a, c, r]) {
      pc.replica.refreshKeys();
      await pc.folder.start();
    }
    await s.settle();
    for (const link of links) link.cut();
    return { s, a, c, r, id: [...a.replica.files().keys()][0]! };
  }

  it("keeps a line put above a losing line by someone else, even once that line changed again", async () => {
    for (let round = 0; round < 4; round++) {
      const { s, a, c, r, id } = await trio("---\nmodified: 9\n---\n");
      await a.vault.writeText("Team/Task.md", "---\nmodified: Ana\n---\n");
      await a.folder.settled();
      await c.vault.writeText("Team/Task.md", "---\nmodified: Cy 1\n---\n");
      await c.folder.settled();
      // Rae, with Cy, adds a line above Cy's; then Cy's plugin rewrites its line again.
      let link = s.net.link(c.node, r.node);
      await s.settle();
      r.bound.add(id);
      const text = r.replica.noteDoc(id).getText("content");
      text.insert(text.toString().indexOf("modified"), "tags: x\n");
      await s.settle();
      await c.vault.writeText("Team/Task.md", "---\ntags: x\nmodified: Cy 2\n---\n");
      await c.folder.settled();
      await s.settle();
      link.cut();
      for (const [x, y] of [[a, c], [a, r], [c, r]] as const) s.net.link(x.node, y.node);
      await s.settle();
      await s.settle();
      const note = a.replica.noteText(id);
      for (const pc of [c, r]) expect(pc.replica.noteText(id)).toBe(note);
      expect(note).toContain("tags: x\n");
      expect(note.split("\n").filter((line) => line.startsWith("modified"))).toHaveLength(1);
      link = link;
    }
  });

  it("doesn't let a line typed above a saved one, seen only in a snapshot holding the save, push the saved line out", async () => {
    // Whether the typed line would win depends on random ids: tried many times.
    for (let round = 0; round < 10; round++) {
      const { s, a, c, r, id } = await trio("---\ndue: 1\n---\n");
      // Ana's plugin rewrites the line while Cy, in an editor, types a new line above it.
      await a.vault.writeText("Team/Task.md", "---\ndue: 2\n---\n");
      await a.folder.settled();
      c.bound.add(id);
      const text = c.replica.noteDoc(id).getText("content");
      text.insert(text.toString().indexOf("due"), "tags: x\n");
      // Rae gets both, and keeps them only in a snapshot of her own; Ana then gets Cy's line only in it.
      for (const pc of [a, c]) {
        const link = s.net.link(pc.node, r.node);
        await s.settle();
        link.cut();
      }
      expect(r.replica.snapshot(id, true)).not.toBeNull();
      s.net.link(a.node, r.node);
      await s.settle();
      // Both lines stay (in either order: they were put in front of the same line at once).
      expect(["---\ntags: x\ndue: 2\n---\n", "---\ndue: 2\ntags: x\n---\n"]).toContain(a.replica.noteText(id));
    }
  });

  it("keeps one line of three computers that changed it at once, and nothing else is taken out", async () => {
    const s = setup("write");
    const pcs = [s.make(s.ana, "Team"), s.make(s.cy, "Team"), s.make(s.rae, "Team")];
    await pcs[0]!.vault.writeText("Team/Task.md", "---\ndue: 2030-01-09\n---\nPlan\nNext line stays\n");
    for (const pc of pcs) s.giveKey(pcs[0]!, pc.device);
    const links = [s.net.link(pcs[0]!.node, pcs[1]!.node), s.net.link(pcs[1]!.node, pcs[2]!.node), s.net.link(pcs[0]!.node, pcs[2]!.node)];
    for (const pc of pcs) {
      pc.replica.refreshKeys();
      await pc.folder.start();
    }
    await s.settle();
    for (const link of links) link.cut();
    const dates = ["2030-01-03", "2030-01-04", "2030-01-05"];
    for (const [i, pc] of pcs.entries()) {
      await pc.vault.writeText("Team/Task.md", `---\ndue: ${dates[i]}\n---\nPlan\nNext line stays\n`);
      await pc.folder.settled();
    }
    s.net.link(pcs[0]!.node, pcs[1]!.node);
    s.net.link(pcs[1]!.node, pcs[2]!.node);
    s.net.link(pcs[0]!.node, pcs[2]!.node);
    await s.settle();
    await s.settle();
    const id = [...pcs[0]!.replica.files().keys()][0]!;
    const note = pcs[0]!.replica.noteText(id);
    for (const pc of pcs) expect(pc.replica.noteText(id)).toBe(note);
    const kept = /due: (.*)/.exec(note)?.[1];
    expect(note).toBe(`---\ndue: ${kept}\n---\nPlan\nNext line stays\n`);
    const copies = new Set(pcs.flatMap((pc) => [...pc.vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => text(pc.vault, path))));
    expect(copies).toEqual(new Set(dates.filter((date) => date !== kept).map((date) => `---\ndue: ${date}\n---\nPlan\nNext line stays\n`)));
  });

  /**
   * Ana's plugin writes `saved` while Cy types into the note (`typing`, on Cy's computer); then they meet. `typerLower`:
   * Cy's Yjs client id is the lower one (text put in at the same place at once is ordered by client id).
   */
  async function typedApart(base: string, saved: string, typing: (text: Y.Text) => void, typerLower?: boolean) {
    const { s, a, c, link } = await pair({ "Team/Task.md": base });
    const id = [...a.replica.files().keys()][0]!;
    link.cut();
    if (typerLower !== undefined) a.replica.reload(id).clientID = typerLower ? 2 : 1;
    await a.vault.writeText("Team/Task.md", saved);
    await a.folder.settled();
    c.bound.add(id);
    const doc = typerLower === undefined ? c.replica.noteDoc(id) : c.replica.reload(id);
    if (typerLower !== undefined) doc.clientID = typerLower ? 1 : 2;
    typing(doc.getText("content"));
    s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    const copies = new Set([a.vault, c.vault].flatMap((vault) => [...vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => text(vault, path))));
    return { notes: [a, c].map((pc) => pc.replica.noteText(id)), copies };
  }

  it("keeps a line added above a line a plugin rewrote at the same moment", async () => {
    // Enter at the start of the "due" line, up, and type: a line of its own, not a change inside "due".
    const { notes, copies } = await typedApart("---\ndue: 2030-01-01\n---\n", "---\ndue: 2030-02-02\n---\n", (text) => {
      const at = text.toString().indexOf("due");
      text.insert(at, "\n");
      text.insert(at, "tags: x");
    });
    expect(notes[1]).toBe(notes[0]);
    expect(["---\ntags: x\ndue: 2030-02-02\n---\n", "---\ndue: 2030-02-02\ntags: x\n---\n"]).toContain(notes[0]);
    expect(copies.size).toBe(0);
  });

  it("takes a line split in two inside a line a plugin rewrote at the same moment out whole, and keeps it as a copy", async () => {
    const { notes, copies } = await typedApart("---\ndue: 2030-01-01 note\n---\n", "---\ndue: 2030-02-02 note\n---\n", (text) => {
      text.insert(text.toString().indexOf(" note"), "\n");
    });
    expect(notes).toEqual(["---\ndue: 2030-02-02 note\n---\n", "---\ndue: 2030-02-02 note\n---\n"]);
    expect(copies).toEqual(new Set(["---\ndue: 2030-01-01\n note\n---\n"]));
  });

  it("leaves text typed at the end of a line alone when a save removes the last line after it", async () => {
    const { notes, copies } = await typedApart("first\nsecond\nlast", "FIRST\nsecond", (text) => {
      text.insert(text.toString().indexOf("\nlast"), " more");
    });
    expect(notes).toEqual(["FIRST\nsecond more", "FIRST\nsecond more"]);
    expect(copies.size).toBe(0);
  });

  it("keeps both of two lines added at the same moment to a note without a final line break", async () => {
    const { notes, copies } = await savedApart("# Log\n- one", ["# Log\n- one\n- from Ana"], ["# Log\n- one\n- from Cy"]);
    expect(notes[1]).toBe(notes[0]);
    expect(["# Log\n- one\n- from Ana\n- from Cy", "# Log\n- one\n- from Cy\n- from Ana"]).toContain(notes[0]);
    expect(copies.size).toBe(0);
  });

  it("keeps both of two lines added at the same moment to the end of a note with a final line break", async () => {
    const { notes, copies } = await savedApart("# Log\n- one\n", ["# Log\n- one\n- from Ana\n"], ["# Log\n- one\n- from Cy\n"]);
    expect(notes[1]).toBe(notes[0]);
    expect(["# Log\n- one\n- from Ana\n- from Cy\n", "# Log\n- one\n- from Cy\n- from Ana\n"]).toContain(notes[0]);
    expect(copies.size).toBe(0);
  });

  it("never leaves what was typed at the start of a line a plugin rewrote at the start of the next line", async () => {
    for (const typerLower of [true, false]) {
      const { notes, copies } = await typedApart("---\ndue: 2030-01-01\n---\n", "---\ndue: 2030-02-02\n---\n", (text) => text.insert(text.toString().indexOf("due"), "\t"), typerLower);
      expect(notes[1]).toBe(notes[0]);
      // Yjs puts the tab first if its client id is the lower: then it stays in front of the saved line. Otherwise it
      // would go to the start of the line after: it is taken out again, and kept in a copy.
      if (typerLower) {
        expect(notes[0]).toBe("---\n\tdue: 2030-02-02\n---\n");
        expect(copies.size).toBe(0);
      } else {
        expect(notes[0]).toBe("---\ndue: 2030-02-02\n---\n");
        expect(copies).toEqual(new Set(["---\n\tdue: 2030-01-01\n---\n"]));
      }
    }
  });

  it("leaves text typed after the line above alone when that line is joined to a line a plugin rewrote", async () => {
    for (const typerLower of [true, false]) {
      const { notes, copies } = await typedApart("foo\ndue: 2030-01-01\nend\n", "foo\ndue: 2030-02-02\nend\n", (text) => {
        text.insert(3, " bar");
        // The line break before "due" goes: the two lines are joined.
        text.delete(7, 1);
      }, typerLower);
      expect(notes).toEqual(["foo bardue: 2030-02-02\nend\n", "foo bardue: 2030-02-02\nend\n"]);
      expect(copies.size).toBe(0);
    }
  });

  it("doesn't take a losing line out before its copy is written", async () => {
    const { s, a, c, link } = await pair({ "Team/Task.md": "due: 2030-01-09\n" });
    const id = [...a.replica.files().keys()][0]!;
    link.cut();
    await a.vault.writeText("Team/Task.md", "due: 2030-01-12\n");
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", "due: 2030-02-03\n");
    await c.folder.settled();
    // No copy can be written for now (the disk is full, say).
    for (const pc of [a, c]) pc.vault.failWrites = (path) => path.includes("(conflict");
    s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    // Nothing gave way: both dates are still in the note, everywhere.
    const dues = (note: string) => note.split("\n").filter((line) => line.startsWith("due"));
    for (const pc of [a, c]) expect(dues(pc.replica.noteText(id))).toHaveLength(2);
    // Copies can be written again: the next pass writes it, and the clash is settled.
    for (const pc of [a, c]) {
      pc.vault.failWrites = undefined;
      pc.folder.remoteChanged();
    }
    await s.settle();
    await s.settle();
    const note = a.replica.noteText(id);
    expect(c.replica.noteText(id)).toBe(note);
    expect(dues(note)).toHaveLength(1);
    const copies = [a.vault, c.vault].flatMap((vault) => [...vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => text(vault, path)));
    expect(new Set(copies)).toEqual(new Set([note.includes("01-12") ? "due: 2030-02-03\n" : "due: 2030-01-12\n"]));
  });

  it("doesn't write a note to disk while its clash copy is being written", async () => {
    const { s, a, c } = await pair({ "Team/Task.md": "due: 1\n", "Team/Other.md": "other\n" });
    const id = [...a.replica.files()].find(([, entry]) => entry.path === "Task.md")![0];
    // Ana's folder is busy (reading another note, slowly) when someone else's change of the note comes in.
    let open!: () => void;
    const slow = new Promise<void>((resolve) => (open = resolve));
    a.vault.gate = (path) => (path === "Team/Other.md" ? slow : undefined);
    void a.folder.onLocalWrite("Team/Other.md");
    await c.vault.writeText("Team/Task.md", "due: 2\n");
    await c.folder.settled();
    s.net.pump();
    const done = a.folder.settled();
    // A pass waits now; then a clash copy of the note is to be written.
    expect(a.folder.noteClashed(id, "due: mine\n")).toBe(false);
    const from = a.vault.written.length;
    open();
    await done;
    await a.folder.settled();
    const written = a.vault.written.slice(from).map(({ path }) => path);
    const copy = written.findIndex((path) => path.includes("(conflict"));
    expect(copy).toBeGreaterThanOrEqual(0);
    expect(written.indexOf("Team/Task.md")).toBeGreaterThan(copy);
    expect(text(a.vault, "Team/Task.md")).toBe("due: 2\n");
  });

  it("never writes a clash copy under a name the folder doesn't share", async () => {
    const { a } = await pair({ "Team/Task.md": "due: 1\n" });
    const id = [...a.replica.files().keys()][0]!;
    // A writer renames the note's entry to a name that could run something, then makes it clash.
    a.replica.editIndex((files) => files.set(id, { ...files.get(id)!, path: "Task.bat" }));
    expect(a.folder.noteClashed(id, "@echo off\n")).toBe(false);
    await a.folder.settled();
    expect([...a.vault.files.keys()].filter((path) => !path.endsWith(".md"))).toEqual([]);
  });

  it("writes one copy of a clash when the room's folder is hidden and shown again while it waits", async () => {
    const { s, a, c, link } = await pair({ "Team/Task.md": "due: 2030-01-09\n" });
    link.cut();
    await a.vault.writeText("Team/Task.md", "due: 2030-01-12\n");
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", "due: 2030-02-03\n");
    await c.folder.settled();
    s.net.link(a.node, c.node);
    s.net.pump();
    // The clash is found; before its copy is written, the folders are hidden, and shown again.
    for (const pc of [a, c]) await s.hide(pc);
    for (const pc of [a, c]) await s.show(pc);
    await s.settle();
    await s.settle();
    for (const vault of [a.vault, c.vault]) expect([...vault.files.keys()].filter((path) => path.includes("(conflict"))).toHaveLength(1);
    expect(text(c.vault, "Team/Task.md")).toBe(text(a.vault, "Team/Task.md"));
  });

  it("never writes a note with both lines of a clash found as it loads after a restart", async () => {
    const { s, a, c, link } = await pair({ "Team/Task.md": "due: 2030-01-09\n" });
    link.cut();
    await a.vault.writeText("Team/Task.md", "due: 2030-01-12\n");
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", "due: 2030-02-03\n");
    await c.folder.settled();
    // Both stop, and start again with the other's save already in.
    for (const pc of [a, c]) await pc.folder.stop();
    const pcs = [s.make(s.ana, "Team", a.vault, a), s.make(s.cy, "Team", c.vault, c)];
    s.net.link(a.node, c.node);
    s.net.pump();
    const from = [a.vault.written.length, c.vault.written.length];
    for (const pc of pcs) {
      pc.replica.refreshKeys();
      await pc.folder.start();
    }
    await s.settle();
    await s.settle();
    // The computer whose line gave way (the other shows both lines until it sees that) never wrote the note with both.
    const loser = text(a.vault, "Team/Task.md")!.includes("01-12") ? 1 : 0;
    const vault = [a.vault, c.vault][loser]!;
    for (const { path, text: written } of vault.written.slice(from[loser])) {
      if (path === "Team/Task.md") expect(written.split("\n").filter((line) => line.startsWith("due"))).toHaveLength(1);
    }
  });

  it("stores what was synced even when its saves can't be read or written, and never writes the saves over", async () => {
    const { s, a } = await pair({ "Team/Task.md": "due: 1\n" });
    await a.vault.writeText("Team/Task.md", "due: 22\n");
    await a.folder.settled();
    await a.folder.stop();
    const saves = a.saved.saves;
    expect(Object.keys(saves as object)).toHaveLength(1);
    // Ana's saves file can't be written for a while: what was synced is stored all the same.
    a.savesLocked = "write";
    const again = s.make(s.ana, "Team", a.vault, a);
    again.savesLocked = "write";
    again.replica.refreshKeys();
    await again.folder.start();
    await again.vault.writeText("Team/Task.md", "due: 333\n");
    await again.folder.settled();
    await again.folder.stop();
    expect(Object.values(again.saved.state!.known).map((known) => known.size)).toEqual([9]);
    // Then it can't be read when Obsidian starts: the saves in it are never written over.
    const last = s.make(s.ana, "Team", again.vault, again);
    last.savesLocked = "read";
    last.replica.refreshKeys();
    await last.folder.start();
    await last.vault.writeText("Team/Task.md", "due: 4444\n");
    await last.folder.settled();
    await last.folder.stop();
    expect(last.saved.saves).toBe(saves);
  });

  it("stores the saves of notes again only when they change", async () => {
    const { s, a, c } = await pair({ "Team/Task.md": "due: 1\n" });
    // What was synced is stored a moment after it changes.
    const stored = async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      await a.folder.settled();
      return a.saved.saves;
    };
    const first = await stored();
    expect(first).toEqual({});
    // Someone else's change is written here: what was synced is stored again, the saves aren't.
    await c.vault.writeText("Team/Task.md", "due: 2\n");
    await s.settle();
    expect(text(a.vault, "Team/Task.md")).toBe("due: 2\n");
    expect(await stored()).toBe(first);
    // A save made here changes them.
    await a.vault.writeText("Team/Task.md", "due: 3\n");
    await s.settle();
    expect(Object.keys((await stored()) as object)).toHaveLength(1);
  });

  it("stores the saves at most once a minute while running, and always when it stops", async () => {
    const { s, a } = await pair({ "Team/Task.md": "due: 1\n" });
    const stored = async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      await a.folder.settled();
      return a.saved.saves;
    };
    await a.vault.writeText("Team/Task.md", "due: 2\n");
    await s.settle();
    const first = await stored();
    expect(Object.keys(first as object)).toHaveLength(1);
    // Within the minute after storing them, another save waits...
    (a.folder as any).o.savesEveryMs = 60_000;
    await a.vault.writeText("Team/Task.md", "due: 3\n");
    await s.settle();
    expect(await stored()).toBe(first);
    // ...and is stored when the folder stops.
    await a.folder.stop();
    expect(a.saved.saves).not.toEqual(first);
  });

  it("still notices a clash with a save made before a restart", async () => {
    const { s, a, c, link } = await pair({ "Team/Task.md": "---\nstart: 2030-01-09\n---\n" });
    const id = [...a.replica.files().keys()][0]!;
    link.cut();
    const ana = "---\nstart: 2030-01-12\n---\n";
    const cy = "---\nstart: 2030-02-03\n---\n";
    await a.vault.writeText("Team/Task.md", ana);
    await a.folder.settled();
    await c.vault.writeText("Team/Task.md", cy);
    await c.folder.settled();
    // Both computers restart, and meet: each has the other's save before its folder starts.
    await a.folder.stop();
    await c.folder.stop();
    const restarted = [s.make(s.ana, "Team", a.vault, a), s.make(s.cy, "Team", c.vault, c)];
    s.net.link(a.node, c.node);
    s.net.pump();
    for (const pc of restarted) {
      pc.replica.refreshKeys();
      pc.replica.noteText(id);
      await pc.folder.start();
    }
    await s.settle();
    await s.settle();
    const main = text(a.vault, "Team/Task.md")!;
    expect(text(c.vault, "Team/Task.md")).toBe(main);
    expect([ana, cy]).toContain(main);
    const copies = [a.vault, c.vault].flatMap((vault) => [...vault.files.keys()].filter((path) => path.includes("(conflict")).map((path) => text(vault, path)));
    expect(copies).toContain(main === ana ? cy : ana);
  });

  it("keeps a new save of an attachment made while its clash copy was being written", async () => {
    const { s, a, c, link } = await pair({ "Team/img.png": new Uint8Array([1]) });
    link.cut();
    await a.vault.writeBytes("Team/img.png", new Uint8Array([2]));
    await a.folder.settled();
    await c.vault.writeBytes("Team/img.png", new Uint8Array([3]));
    await c.folder.settled();
    // Whichever computer keeps its own version aside to take the other's, its user saves the image once more meanwhile.
    const saved: string[] = [];
    for (const [pc, again] of [[a, 4], [c, 5]] as const) {
      pc.vault.beforeGuardedWrite = (path) => {
        if (path !== "Team/img.png" || saved.includes(pc.device.name)) return;
        saved.push(pc.device.name);
        void pc.vault.writeBytes(path, new Uint8Array([again]));
      };
    }
    s.net.link(a.node, c.node);
    await s.settle();
    await s.settle();
    expect(saved).toHaveLength(1);
    const [pc, mine, again] = saved[0] === a.device.name ? [a, 2, 4] : [c, 3, 5];
    const versions = [...pc.vault.files.entries()].filter(([path]) => path.startsWith("Team/img")).map(([, bytes]) => [...bytes]);
    expect(versions).toContainEqual([again]);
    expect(versions).toContainEqual([mine]);
  });

  it("doesn't read attachments that didn't change when a note does", async () => {
    const { s, a, c } = await pair({ "Team/img.png": new Uint8Array(1000).fill(7), "Team/Plan.md": "plan\n" });
    let reads = 0;
    const read = a.replica.readBlob.bind(a.replica);
    a.replica.readBlob = (ref) => (reads++, read(ref));
    await c.vault.writeText("Team/Plan.md", "plan\nmore\n");
    await s.settle();
    expect(text(a.vault, "Team/Plan.md")).toBe("plan\nmore\n");
    expect(reads).toBe(0);
  });

  it("passes on the work of someone who may no longer write to a computer that catches up later", async () => {
    const { s, a, c } = await pair();
    await c.vault.writeText("Team/Cy.md", "from Cy\n");
    await c.vault.writeBytes("Team/pic.png", new Uint8Array([7, 7]));
    await s.settle();
    // Cy may only read from now on, and the room gets a new key; then Rae's computer catches up, from Ana's alone.
    const k2 = newRoomKey();
    a.node.offerVersions([
      nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => {
        state.rooms[s.roomId]!.members[s.cy.userId] = "read";
        state.rooms[s.roomId]!.epochs.push({ n: 2, commit: keyCommitment(s.ws, s.roomId, 2, k2) });
      })
    ]);
    s.giveKey(a, s.rae);
    for (const to of [s.ana, s.cy, s.rae]) a.node.addWrap(wrapRoomKey(s.ws, s.roomId, 2, k2, { id: to.id, agree: to.agree.publicKey }, s.ana.sign));
    a.replica.refreshKeys();
    const r = s.make(s.rae, "Team");
    s.net.link(r.node, a.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    await a.replica.passOnOldWork(true, (author) => author === s.ana.id);
    await s.settle();
    await s.settle();
    expect(text(r.vault, "Team/Cy.md")).toBe("from Cy\n");
    expect([...(r.vault.files.get("Team/pic.png") ?? [])]).toEqual([7, 7]);
    // Ana's copy of the picture (under the new key) holds the same bytes: no computer reads it again when a note changes.
    expect(a.replica.files().get([...a.replica.files()].find(([, e]) => e.path === "pic.png")![0])!.blob!.by).toBe(s.ana.id);
    let reads = 0;
    for (const pc of [a, c, r]) {
      const read = pc.replica.readBlob.bind(pc.replica);
      pc.replica.readBlob = (ref) => (reads++, read(ref));
    }
    await a.vault.writeText("Team/Cy.md", "from Cy\nand Ana\n");
    await s.settle();
    expect(text(r.vault, "Team/Cy.md")).toBe("from Cy\nand Ana\n");
    expect(reads).toBe(0);
  });
});

async function until(check: () => boolean, ms = 8_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Ana's and Cy's computers, both with the room's folder "Team", started and in step. */
async function pair(files: Record<string, string> = {}) {
  const s = setup();
  const a = s.make(s.ana, "Team");
  for (const [path, content] of Object.entries(files)) await a.vault.writeText(`Team/${path}`, content);
  const c = s.make(s.cy, "Team");
  s.giveKey(a, s.ana);
  s.giveKey(a, s.cy);
  a.replica.refreshKeys();
  await a.folder.start();
  const link = s.net.link(a.node, c.node);
  await s.settle();
  c.replica.refreshKeys();
  await c.folder.start();
  await s.settle();
  return { s, a, c, link };
}

describe("room folder, files on disk", () => {
  it("puts back a note renamed into another type of file, and keeps sharing its edits", async () => {
    const { s, a, c } = await pair({ "a.md": "hello\n" });
    await a.vault.rename("Team/a.md", "Team/a.txt");
    await s.settle();
    expect(a.vault.files.has("Team/a.txt")).toBe(false);
    expect(a.notices.some((message) => message.includes("can't be renamed into another type of file"))).toBe(true);
    await a.vault.writeText("Team/a.md", "new\n");
    await s.settle();
    a.folder.remoteChanged();
    await s.settle();
    expect(text(a.vault, "Team/a.md")).toBe("new\n");
    expect(text(c.vault, "Team/a.md")).toBe("new\n");
  });

  it("puts back a file renamed into a note, and keeps sharing it", async () => {
    const { s, a, c } = await pair({ "b.txt": "plain\n" });
    await a.vault.rename("Team/b.txt", "Team/b.md");
    await s.settle();
    expect(a.vault.files.has("Team/b.md")).toBe(false);
    await a.vault.writeText("Team/b.txt", "changed\n");
    await s.settle();
    a.folder.remoteChanged();
    await s.settle();
    expect(text(a.vault, "Team/b.txt")).toBe("changed\n");
    expect(text(c.vault, "Team/b.txt")).toBe("changed\n");
  });

  it("shares edits of a note an earlier version renamed into another type of file, as a note", async () => {
    const { s, a, c, link } = await pair({ "a.md": "hello\n" });
    // Cy's computer, on an earlier version, renamed the note to a.txt in the index, still as a note.
    const [id] = [...c.replica.files().keys()];
    c.replica.editIndex((files) => files.set(id!, { path: "a.txt", kind: "md" }));
    await s.settle();
    expect(text(a.vault, "Team/a.txt")).toBe("hello\n");
    await a.vault.writeText("Team/a.txt", "new\n");
    await s.settle();
    a.folder.remoteChanged();
    await s.settle();
    expect(c.replica.noteText(id!)).toBe("new\n");
    expect(text(a.vault, "Team/a.txt")).toBe("new\n");
    // And after Ana's computer starts again.
    await a.folder.stop();
    link.cut();
    const again = s.make(s.ana, "Team", a.vault);
    again.saved.state = a.saved.state;
    s.net.link(again.node, c.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect(text(again.vault, "Team/a.txt")).toBe("new\n");
    expect([...again.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
  });

  it("keeps trying a deletion it couldn't make yet, and never shares the file again for it", async () => {
    const { s, a, c } = await pair();
    await c.vault.writeText("Team/Plan.md", "base\n");
    await s.settle();
    // The file is held by another program on Ana's computer as Cy deletes it: reading it fails once, then trashing it.
    let reads = 1;
    let trashes = 1;
    a.vault.failReads = (path) => path === "Team/Plan.md" && reads-- > 0;
    a.vault.failTrash = (path) => path === "Team/Plan.md" && trashes-- > 0;
    await c.vault.trash("Team/Plan.md");
    await s.settle();
    await until(() => !a.vault.files.has("Team/Plan.md"));
    // Both failed once on the way.
    expect([reads < 0, trashes < 0]).toEqual([true, true]);
    await s.settle();
    expect([...a.replica.files().values()]).toEqual([]);
    expect([...c.replica.files().values()]).toEqual([]);
  }, 20_000);

  it("makes a deletion it couldn't make after a restart, and never shares the file again for it", async () => {
    const { s, a, c, link } = await pair();
    await c.vault.writeText("Team/Plan.md", "base\n");
    await s.settle();
    a.vault.failTrash = (path) => path === "Team/Plan.md";
    await c.vault.trash("Team/Plan.md");
    await s.settle();
    expect(a.vault.files.has("Team/Plan.md")).toBe(true);
    await a.folder.stop();
    link.cut();
    a.vault.failTrash = undefined;
    const again = s.make(s.ana, "Team", a.vault);
    again.saved.state = a.saved.state;
    s.net.link(again.node, c.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect(again.vault.files.has("Team/Plan.md")).toBe(false);
    expect([...c.replica.files().values()]).toEqual([]);
  });

  it("writes again by itself a file it couldn't write, once it can", async () => {
    const { s, a, c } = await pair();
    a.vault.failWrites = (path) => path === "Team/New.md";
    await c.vault.writeText("Team/New.md", "from Cy\n");
    await s.settle();
    expect(a.vault.files.has("Team/New.md")).toBe(false);
    a.vault.failWrites = undefined;
    await until(() => text(a.vault, "Team/New.md") === "from Cy\n");
  });

  it("gives files whose names collide names that fit every limit, so both stay shared", async () => {
    const { s, a, c } = await pair();
    const long = `${"x".repeat(117)}.md`;
    const deep = `${"d".repeat(100)}/${"e".repeat(100)}/${"f".repeat(100)}/${"y".repeat(90)}.md`;
    const ids = Array.from({ length: 4 }, () => randomId("f")).sort();
    // The lower id of each pair keeps the name.
    a.replica.editIndex((files) => {
      files.set(ids[0]!, { path: long, kind: "md" });
      files.set(ids[1]!, { path: long, kind: "md" });
      files.set(ids[2]!, { path: deep, kind: "md" });
      files.set(ids[3]!, { path: deep, kind: "md" });
    });
    for (const [i, id] of ids.entries()) a.replica.edit(id, (doc) => doc.getText("content").insert(0, `note ${i}\n`));
    a.folder.remoteChanged();
    await s.settle();
    const paths = [...a.replica.files()].sort(([x], [y]) => (x < y ? -1 : 1)).map(([, entry]) => entry.path);
    expect(paths).toHaveLength(4);
    expect(new Set(paths.map((path) => path.toLowerCase())).size).toBe(4);
    for (const path of paths) {
      expect(path.length).toBeLessThanOrEqual(400);
      for (const segment of path.split("/")) expect(segment.length).toBeLessThanOrEqual(120);
    }
    expect([paths[0], paths[2]]).toEqual([long, deep]);
    for (const [i, path] of paths.entries()) {
      expect(text(a.vault, `Team/${path}`)).toBe(`note ${i}\n`);
      expect(text(c.vault, `Team/${path}`)).toBe(`note ${i}\n`);
    }
  });

  it("takes a longer tag when a colliding file's suffixed name is taken", async () => {
    const { s, a } = await pair();
    const ids = Array.from({ length: 2 }, () => randomId("f")).sort();
    const other = randomId("f");
    a.replica.editIndex((files) => {
      files.set(ids[0]!, { path: "plan.md", kind: "md" });
      files.set(ids[1]!, { path: "plan.md", kind: "md" });
      files.set(other, { path: `plan (${ids[1]!.slice(1, 5)}).md`, kind: "md" });
    });
    a.folder.remoteChanged();
    await s.settle();
    expect(a.replica.files().get(ids[1]!)?.path).toBe(`plan (${ids[1]!.slice(1, 9)}).md`);
    expect(a.replica.files().get(other)?.path).toBe(`plan (${ids[1]!.slice(1, 5)}).md`);
  });

  it("lists the folder's files about once per pass, however many files come in", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    for (let i = 0; i < 200; i++) await a.vault.writeText(`Team/n${i}.md`, `note ${i}\n`);
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    c.vault.lists = 0;
    await c.folder.start();
    await s.settle();
    expect(c.vault.files.size).toBe(200);
    expect(c.vault.lists).toBeLessThan(10);
  });
});

describe("room folder, rules and health", () => {
  it("offers and shares a folder by one rule: names, dot folders anywhere, overlaps as the disk compares them", () => {
    expect(folderProblem("Notes/.hidden/Sub", [])).not.toBeNull();
    expect(folderProblem(".obsidian", [])).not.toBeNull();
    expect(folderProblem("Team/Sub", ["team"])).not.toBeNull();
    expect(folderProblem("Projects", ["projects/2026"])).not.toBeNull();
    expect(folderProblem("Café", ["Café"])).not.toBeNull();
    expect(folderProblem("Team", ["Teams"])).toBeNull();
    // A hidden room's folder isn't among the folders of rooms shown here: it can be shared again.
    expect(folderProblem("Team", [])).toBeNull();
  });

  it("tells what isn't syncing, until it does", async () => {
    const { s, a, c } = await pair();
    a.vault.failWrites = (path) => path === "Team/New.md";
    await c.vault.writeText("Team/New.md", "from Cy\n");
    await s.settle();
    expect(a.folder.health()).toEqual({ stopped: null, failing: ["New.md"], heldBack: [], syncing: 0 });
    a.vault.failWrites = undefined;
    a.folder.retryNow();
    await s.settle();
    expect(a.folder.health()).toEqual({ stopped: null, failing: [], heldBack: [], syncing: 0 });
    expect(text(a.vault, "Team/New.md")).toBe("from Cy\n");
  });

  it("tells that a folder doesn't sync when what it last synced can't be read", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    a.stateLocked = true;
    await a.folder.start();
    expect(a.folder.health().stopped).toContain("EBUSY");
  });

  it("tells which notes of yours stay as they are here, not shared", async () => {
    const { s, a } = await pair({ "Plan.md": "base\n" });
    const [id] = [...a.replica.files().keys()];
    a.folder.holdBackNote(id!);
    await s.settle();
    expect(a.folder.health().heldBack).toEqual(["Plan.md"]);
  });
});

describe("room folder, retries", () => {
  it("shares a file it couldn't trash yet only once when it is saved meanwhile", async () => {
    const { s, a, c } = await pair();
    await c.vault.writeText("Team/Plan.md", "base\n");
    await s.settle();
    a.vault.failTrash = (path) => path === "Team/Plan.md";
    await c.vault.trash("Team/Plan.md");
    await s.settle();
    await a.vault.writeText("Team/Plan.md", "base\nkept\n");
    await s.settle();
    const live = (pc: { replica: { files(): ReadonlyMap<string, { path: string }> } }) => [...pc.replica.files().values()].filter((entry) => entry.path.startsWith("Plan"));
    expect(live(a)).toHaveLength(1);
    expect(live(c)).toHaveLength(1);
    expect(text(c.vault, `Team/${live(c)[0]!.path}`)).toBe("base\nkept\n");
  });

  it("takes in a local file it couldn't read at first, once it can", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeBytes("Team/scan.pdf", new Uint8Array([1, 2, 3]));
    let blocked = true;
    a.vault.failReads = (path) => blocked && path === "Team/scan.pdf";
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    expect([...a.replica.files().values()]).toEqual([]);
    blocked = false;
    await until(() => [...a.replica.files().values()].some((entry) => entry.path === "scan.pdf"));
  });

  it("tries a failed deletion again on its own schedule, keeping other passes small", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i++) files[`n${i}.md`] = `note ${i}\n`;
    const { s, a, c } = await pair(files);
    await c.vault.writeText("Team/Plan.md", "base\n");
    await s.settle();
    a.vault.failTrash = (path) => path === "Team/Plan.md";
    await c.vault.trash("Team/Plan.md");
    await s.settle();
    // A change to one note right after: its pass looks at that note, not at every file of the room.
    let looked = 0;
    const list = a.replica.files.bind(a.replica);
    a.replica.files = () => (looked++, list());
    await c.vault.writeText("Team/n5.md", "note 5, edited\n");
    await s.settle();
    expect(text(a.vault, "Team/n5.md")).toBe("note 5, edited\n");
    expect(looked).toBe(0);
  });

  it("keeps one copy of a version it couldn't write over, however often it tries again", async () => {
    const { s, a, c } = await pair({ "Plan.md": "base\n" });
    // The same line changed here while Obsidian was closed, and by Cy: Ana's file can't be written while it is open elsewhere.
    a.vault.silently("Team/Plan.md", "base, ana\n");
    a.vault.failWrites = (path) => path === "Team/Plan.md";
    await c.vault.writeText("Team/Plan.md", "base, cy\n");
    await s.settle();
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    const copies = () => [...a.vault.files.keys()].filter((path) => path.includes("(conflict"));
    expect(copies()).toHaveLength(1);
    a.vault.failWrites = undefined;
    await until(() => text(a.vault, "Team/Plan.md") === "base, cy\n");
    expect(copies()).toHaveLength(1);
    expect(text(a.vault, copies()[0]!)).toBe("base, ana\n");
  }, 20_000);

  it("merges a note changed on both sides once, however often writing the merge is tried again", async () => {
    const { s, a, c } = await pair({ "Plan.md": "base\n" });
    // Other lines changed here and by Cy: the merge goes out at once, while Ana's file can't be written for a while.
    a.vault.silently("Team/Plan.md", "base\nana\n");
    a.vault.failWrites = (path) => path === "Team/Plan.md";
    await c.vault.writeText("Team/Plan.md", "cy\nbase\n");
    await s.settle();
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(text(c.vault, "Team/Plan.md")).toBe("cy\nbase\nana\n");
    a.vault.failWrites = undefined;
    await until(() => text(a.vault, "Team/Plan.md") === "cy\nbase\nana\n");
    await s.settle();
    for (const pc of [a, c]) {
      expect(text(pc.vault, "Team/Plan.md")).toBe("cy\nbase\nana\n");
      expect([...pc.vault.files.keys()].filter((path) => path.includes("(conflict"))).toEqual([]);
    }
  }, 20_000);

  it("looks again at files held back when asked, and forgets those gone", async () => {
    const { s, a } = await pair({ "Plan.md": "base\n", "Log.md": "log\n" });
    const ids = [...a.replica.files()].map(([id]) => id);
    for (const id of ids) a.folder.holdBackNote(id);
    expect(a.folder.health().heldBack.sort()).toEqual(["Log.md", "Plan.md"]);
    await a.vault.trash("Team/Log.md");
    await s.settle();
    expect(a.folder.health().heldBack).toEqual(["Plan.md"]);
    a.folder.retryNow();
    await s.settle();
    expect(a.folder.health().heldBack).toEqual([]);
  });

  it("lets a note an earlier version renamed into another type of file take a note's name again", async () => {
    const { s, a, c } = await pair({ "a.md": "hello\n" });
    const [id] = [...c.replica.files().keys()];
    c.replica.editIndex((files) => files.set(id!, { path: "a.txt", kind: "md" }));
    await s.settle();
    await a.vault.rename("Team/a.txt", "Team/a.md");
    await s.settle();
    expect(a.vault.files.has("Team/a.md")).toBe(true);
    expect(c.replica.files().get(id!)?.path).toBe("a.md");
    expect(a.notices.filter((message) => message.includes("can't be renamed"))).toEqual([]);
  });
});

describe("room folder, retries and renames", () => {
  it("backs off retrying a write that keeps failing, even while other notes change", async () => {
    const { s, a, c } = await pair({ "n0.md": "note\n" });
    let attempts = 0;
    a.vault.failWrites = (path) => path === "Team/Locked.md" && ++attempts > 0;
    await c.vault.writeText("Team/Locked.md", "from Cy\n");
    await s.settle();
    // Cy keeps typing in another note meanwhile: those passes go fine, and mustn't make the retries come sooner.
    const start = Date.now();
    for (let i = 0; Date.now() - start < 4_500; i++) {
      await c.vault.writeText("Team/n0.md", `note ${i}\n`);
      await s.settle();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(attempts).toBeLessThanOrEqual(3);
  }, 20_000);

  it("doesn't read a local file too large to share", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeBytes("Team/kickoff.mp4", new Uint8Array(33 << 20));
    a.vault.failReads = (path) => path === "Team/kickoff.mp4";
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    await s.settle();
    expect(a.folder.health().failing).toEqual([]);
    expect(a.notices.some((message) => message.includes("kickoff.mp4") && message.includes("too large"))).toBe(true);
  });

  it("never takes another file for one whose rename here is blocked", async () => {
    const { s, a, c } = await pair();
    await c.vault.writeBytes("Team/a.pdf", new Uint8Array([1]));
    await c.vault.writeBytes("Team/b.pdf", new Uint8Array([2]));
    await s.settle();
    // Ana has a.pdf open in a program that won't let it be moved or trashed when Cy replaces it with b.pdf.
    a.vault.failTrash = (path) => path === "Team/a.pdf";
    await c.vault.trash("Team/a.pdf");
    await s.settle();
    await c.vault.rename("Team/b.pdf", "Team/a.pdf");
    await s.settle();
    expect([...c.vault.files.get("Team/a.pdf")!]).toEqual([2]);
    a.vault.failTrash = undefined;
    await until(() => a.vault.files.get("Team/a.pdf")?.[0] === 2);
    expect([...c.vault.files.get("Team/a.pdf")!]).toEqual([2]);
  }, 20_000);
});

describe("room folder, blocked renames", () => {
  /** Cy renames plan.pdf away and draft.pdf to its name, while Ana's plan.pdf can't be moved (open in another program). */
  async function blocked() {
    const { s, a, c } = await pair();
    await c.vault.writeBytes("Team/plan.pdf", new Uint8Array([1]));
    await c.vault.writeBytes("Team/draft.pdf", new Uint8Array([2]));
    await s.settle();
    a.vault.failMoves = (path) => path === "Team/plan.pdf";
    a.vault.failTrash = (path) => path === "Team/plan.pdf";
    await c.vault.rename("Team/plan.pdf", "Team/plan v1.pdf");
    await s.settle();
    await c.vault.rename("Team/draft.pdf", "Team/plan.pdf");
    await s.settle();
    return { s, a, c };
  }
  const bytes = (vault: MemoryVault, path: string) => [...(vault.files.get(path) ?? [])];

  it("never writes a new file over one whose rename is blocked, nor takes it for the renamed one", async () => {
    const { s, a, c } = await blocked();
    await c.vault.writeBytes("Team/draft.pdf", new Uint8Array([3]));
    await s.settle();
    expect(bytes(a.vault, "Team/draft.pdf")).toEqual([2]);
    a.vault.failMoves = a.vault.failTrash = undefined;
    await until(() => bytes(a.vault, "Team/draft.pdf")[0] === 3);
    await s.settle();
    for (const pc of [a, c]) {
      expect(bytes(pc.vault, "Team/plan v1.pdf")).toEqual([1]);
      expect(bytes(pc.vault, "Team/plan.pdf")).toEqual([2]);
      expect(bytes(pc.vault, "Team/draft.pdf")).toEqual([3]);
    }
  }, 20_000);

  it("takes a change made to a file whose rename is blocked from its new name, once it is there", async () => {
    const { s, a, c } = await blocked();
    await a.vault.writeBytes("Team/draft.pdf", new Uint8Array([2, 9]));
    await s.settle();
    a.vault.failMoves = a.vault.failTrash = undefined;
    a.folder.retryNow();
    for (let i = 0; i < 20 && bytes(c.vault, "Team/plan.pdf").length !== 2; i++) {
      await s.settle();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(bytes(c.vault, "Team/plan.pdf")).toEqual([2, 9]);
    expect(bytes(c.vault, "Team/plan v1.pdf")).toEqual([1]);
    // Moved, not left behind under its old name (to come back for everyone as a new file).
    expect(a.vault.files.has("Team/draft.pdf")).toBe(false);
    expect([...c.replica.files().values()].map((entry) => entry.path).sort()).toEqual(["plan v1.pdf", "plan.pdf"]);
  }, 20_000);

  it("keeps telling of a local file that can't be taken in, whatever else syncs", async () => {
    const { s, a, c } = await pair();
    a.vault.failReads = (path) => path === "Team/scan.pdf";
    await a.vault.writeBytes("Team/scan.pdf", new Uint8Array([1, 2, 3]));
    await s.settle();
    a.folder.retryNow();
    await s.settle();
    expect(a.folder.health().failing).toContain("scan.pdf");
    await c.vault.writeText("Team/New.md", "from Cy\n");
    await s.settle();
    expect(a.folder.health().failing).toContain("scan.pdf");
  });

  it("doesn't load notes unchanged since the last sync when Obsidian starts again, and still writes a changed one", async () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`n${i}.md`, `note ${i}`]));
    const { s, a, c } = await pair(files);
    await c.folder.stop();
    const again = s.make(s.cy, "Team", c.vault, c);
    s.net.link(again.node, a.node);
    await again.folder.start();
    await s.settle();
    const loaded = () => [...(again.replica as unknown as { docs: Map<string, unknown> }).docs.keys()].filter((doc) => doc !== "index");
    expect(loaded()).toEqual([]);
    await a.vault.writeText("Team/n7.md", "note 7, changed");
    await s.settle();
    expect(c.vault.text("Team/n7.md")).toBe("note 7, changed");
    expect(loaded()).toHaveLength(1);
  });

  it("keeps telling of a file that couldn't be taken in at start, whatever else syncs, and takes it in later", async () => {
    const { s, a, c } = await pair();
    await a.folder.stop();
    // Saved while Obsidian was closed, and held by another program when it starts.
    a.vault.files.set("Team/scan.pdf", new Uint8Array([1, 2, 3]));
    a.vault.failReads = (path) => path === "Team/scan.pdf";
    const again = s.make(s.ana, "Team", a.vault, a);
    s.net.link(again.node, c.node);
    await again.folder.start();
    await s.settle();
    expect(again.folder.health().failing).toContain("scan.pdf");
    await c.vault.writeText("Team/New.md", "from Cy");
    await s.settle();
    expect(again.folder.health().failing).toContain("scan.pdf");
    a.vault.failReads = undefined;
    await until(() => again.folder.health().failing.length === 0);
    await s.settle();
    expect([...c.replica.files().values()].map((entry) => entry.path).sort()).toEqual(["New.md", "scan.pdf"]);
  });

  it("doesn't read a new local file too large to share", async () => {
    const { s, a } = await pair();
    a.vault.failReads = (path) => path === "Team/recording.mp4";
    await a.vault.writeBytes("Team/recording.mp4", new Uint8Array(33 << 20));
    await s.settle();
    expect(a.notices.some((message) => message.includes("recording.mp4") && message.includes("too large"))).toBe(true);
  });
});

describe("room folder, renames waiting", () => {
  const bytes = (vault: MemoryVault, path: string) => [...(vault.files.get(path) ?? [])];
  const copies = (vault: MemoryVault) => [...vault.files.keys()].filter((path) => path.includes("(conflict"));

  it("waits for a file whose removal is still to come rather than keep it as a copy", async () => {
    const { s, a, c } = await pair();
    await c.vault.writeBytes("Team/plan.pdf", new Uint8Array([1]));
    await c.vault.writeBytes("Team/draft.pdf", new Uint8Array([2]));
    await s.settle();
    // Ana has plan.pdf open in a program that won't let it be moved or trashed when Cy replaces it with the draft.
    a.vault.failTrash = (path) => path === "Team/plan.pdf";
    a.vault.failMoves = (path) => path === "Team/plan.pdf";
    await c.vault.trash("Team/plan.pdf");
    await s.settle();
    await c.vault.rename("Team/draft.pdf", "Team/plan.pdf");
    await s.settle();
    expect(copies(a.vault)).toEqual([]);
    a.vault.failTrash = a.vault.failMoves = undefined;
    a.folder.retryNow();
    for (let i = 0; i < 20 && bytes(a.vault, "Team/plan.pdf")[0] !== 2; i++) {
      await s.settle();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(bytes(a.vault, "Team/plan.pdf")).toEqual([2]);
    expect(a.vault.files.has("Team/draft.pdf")).toBe(false);
    expect([...copies(a.vault), ...copies(c.vault)]).toEqual([]);
    expect([...c.replica.files().values()].map((entry) => entry.path)).toEqual(["plan.pdf"]);
  }, 20_000);

  it("remembers an editor's save of a note whose rename waits, so no copy is made for it later", async () => {
    const { s, a, c } = await pair({ "Plan.md": "base\n" });
    const [id] = [...a.replica.files().keys()];
    a.vault.failMoves = (path) => path === "Team/Plan.md";
    await c.vault.rename("Team/Plan.md", "Team/Notes.md");
    await s.settle();
    // Ana types in the open note (the editor puts it into the shared text) and Obsidian saves it; Cy then edits too.
    a.bound.add(id!);
    a.replica.edit(id!, (doc) => doc.getText("content").insert(5, "typed\n"));
    await a.vault.writeText("Team/Plan.md", "base\ntyped\n");
    await s.settle();
    a.bound.delete(id!);
    await c.vault.writeText("Team/Notes.md", "base\ntyped\nfrom Cy\n");
    await s.settle();
    a.vault.failMoves = undefined;
    a.folder.retryNow();
    await s.settle();
    expect(text(a.vault, "Team/Notes.md")).toBe("base\ntyped\nfrom Cy\n");
    expect(copies(a.vault)).toEqual([]);
  });
});

describe("room folder, everyday load", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("shares a folder of many notes with one change of the file list per batch, not one per note", async () => {
    const s = setup();
    const vault = new MemoryVault();
    for (let i = 0; i < 450; i++) await vault.writeText(`Team/Note ${i}.md`, `note ${i}\n`);
    await vault.writeBytes("Team/pic.png", new Uint8Array([1, 2, 3]));
    const a = s.make(s.ana, "Team", vault);
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    const edits = vi.spyOn(a.replica, "editIndex");
    await a.folder.start();
    expect(a.replica.files().size).toBe(451);
    expect(edits.mock.calls.length).toBeLessThanOrEqual(3);
    // All shared and remembered: a restart loads none of them.
    expect(a.folder.health().rejected ?? []).toEqual([]);
    await a.folder.stop();
    expect(Object.values(a.saved.state!.known).filter((known) => known?.content !== undefined)).toHaveLength(450);
    // The room's new member gets every one.
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.cy);
    const again = s.make(s.ana, "Team", vault, a);
    again.replica.refreshKeys();
    await again.folder.start();
    s.net.link(again.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    expect(c.vault.files.size).toBe(451);
    expect(c.vault.text("Team/Note 449.md")).toBe("note 449\n");
  }, 30_000);

  it("shares the notes one by one when the room refuses a batch of them, as far as it takes them", async () => {
    const s = setup();
    const vault = new MemoryVault();
    for (let i = 0; i < 5; i++) await vault.writeText(`Team/Note ${i}.md`, `note ${i}\n`);
    const a = s.make(s.ana, "Team", vault);
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    // The room refuses the batch and the fourth note's entry alone (its storage ran out there).
    const editIndex = a.replica.editIndex.bind(a.replica);
    let calls = 0;
    vi.spyOn(a.replica, "editIndex").mockImplementation((change) => (++calls === 1 || calls === 5 ? "refused" : editIndex(change)));
    await a.folder.start();
    expect([...a.replica.files().values()].map((entry) => entry.path).sort()).toEqual(["Note 0.md", "Note 1.md", "Note 2.md", "Note 4.md"]);
    expect(a.folder.health().rejected).toEqual([{ path: "Note 3.md", reason: expect.stringContaining("storage is full") }]);
  });

  it("goes over many files while many deletions are pending without comparing every file with every deletion", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    s.giveKey(a, s.ana);
    a.replica.refreshKeys();
    await a.folder.start();
    // A room of 3,000 notes.
    a.replica.editIndex((files) => {
      for (let i = 0; i < 3000; i++) files.set(randomId("f"), { path: `Note ${i}.md`, kind: "md" });
    });
    a.folder.remoteChanged();
    await s.settle();
    expect(a.vault.files.size).toBe(3000);
    const pass = async () => {
      const started = performance.now();
      a.folder.retryNow();
      await (a.folder as unknown as { queue: Promise<void> }).queue;
      return performance.now() - started;
    };
    const quiet = await pass();
    // Half of them deleted at once (Explorer, say): their deletions wait, and a pass meanwhile looks at every file.
    for (let i = 0; i < 1500; i++) await a.vault.trash(`Team/Note ${i}.md`);
    const pending = await pass();
    const timing = `a pass with 1,500 deletions pending took ${pending.toFixed(0)} ms, one without ${quiet.toFixed(0)} ms`;
    if (process.env.FOLDER_LOG) console.log(timing);
    expect(pending, timing).toBeLessThan(3 * quiet + 200);
  }, 30_000);

  it("writes a note someone else is typing in at most every 1.5 s here, and the last text always", async () => {
    const { s, a, c } = await pair({ "Live.md": "start\n" });
    const id = [...a.replica.files()].find(([, entry]) => entry.path === "Live.md")![0];
    a.bound.add(id);
    a.replica.edit(id, (doc) => doc.getText("content").insert(0, "one\n"));
    await s.settle();
    expect(text(c.vault, "Team/Live.md")).toBe("one\nstart\n");
    a.replica.edit(id, (doc) => doc.getText("content").insert(0, "two\n"));
    s.net.pump();
    await sleep(400);
    // Written moments ago: the file waits, the shared note here doesn't.
    expect(text(c.vault, "Team/Live.md")).toBe("one\nstart\n");
    expect(c.replica.noteText(id)).toBe("two\none\nstart\n");
    await sleep(1_400);
    expect(text(c.vault, "Team/Live.md")).toBe("two\none\nstart\n");
    // Settling writes what waits at once.
    a.replica.edit(id, (doc) => doc.getText("content").insert(0, "three\n"));
    await s.settle();
    expect(text(c.vault, "Team/Live.md")).toBe("three\ntwo\none\nstart\n");
  });

  it("counts files whose shared content hasn't arrived yet, until it has", async () => {
    const { s, a, c, link } = await pair({ "Plan.md": "plan\n" });
    link.cut();
    await a.vault.writeBytes("Team/pic.png", new Uint8Array([1, 2, 3]));
    await a.folder.settled();
    expect(c.folder.health().syncing).toBe(0);
    // The index reaches Cy, the attachment not yet.
    const index = a.node.store.envelopesOf(s.roomId, INDEX_DOC).updates.sort((x, y) => y.clock - x.clock)[0]!;
    expect(c.node.publish(index)).toBe(true);
    await c.folder.settled();
    expect(c.folder.health().syncing).toBe(1);
    expect(c.vault.files.has("Team/pic.png")).toBe(false);
    s.net.link(a.node, c.node);
    await s.settle();
    expect(c.vault.files.has("Team/pic.png")).toBe(true);
    expect(c.folder.health().syncing).toBe(0);
  });

  it("tells once per kind of file that stays on this computer, however many there are", async () => {
    const { s, a } = await pair({ "Plan.md": "plan\n" });
    for (let i = 0; i < 5; i++) await a.vault.writeText(`Team/macro ${i}.exe`, "x");
    await s.settle();
    expect(a.notices.filter((n) => n.includes("stays on this computer only"))).toHaveLength(1);
    expect(a.folder.health().heldBack.filter((path) => path.endsWith(".exe"))).toHaveLength(5);
  });

  it("writes what an index change brings, and only that", async () => {
    const { s, a, c } = await pair({ "One.md": "one\n", "Two.md": "two\n" });
    const reads = vi.spyOn(c.vault, "stat");
    await a.vault.writeText("Team/Three.md", "three\n");
    await s.settle();
    expect(text(c.vault, "Team/Three.md")).toBe("three\n");
    // The other files aren't looked at for it (no stat of them).
    expect(reads.mock.calls.some(([path]) => path === "Team/One.md" || path === "Team/Two.md")).toBe(false);
    await a.vault.rename("Team/Two.md", "Team/Deux.md");
    await s.settle();
    expect(text(c.vault, "Team/Deux.md")).toBe("two\n");
    expect(c.vault.files.has("Team/Two.md")).toBe(false);
  });
});

describe("room folder, a rename heard late", () => {
  it("writes a note renamed and changed elsewhere, when the rename is taken in after its new text", async () => {
    const { s, a, c } = await pair({ "Old.md": "first\n" });
    const id = [...a.replica.files()].find(([, entry]) => entry.path === "Old.md")![0];
    // The index news doesn't reach Cy's folder at first (its history read late, say); the note's edit does.
    const told = c.folder.remoteChanged.bind(c.folder);
    c.folder.remoteChanged = (docId?: string) => (docId === INDEX_DOC ? undefined : told(docId));
    await a.vault.rename("Team/Old.md", "Team/New.md");
    await a.vault.writeText("Team/New.md", "second\n");
    await s.settle();
    expect(c.replica.entry(id)!.path).toBe("New.md");
    expect(text(c.vault, "Team/Old.md")).toBe("first\n");
    // Then it does (as a late read tells it): the file is moved, and written with its new text.
    c.folder.remoteChanged = told;
    c.folder.remoteChanged(INDEX_DOC);
    await s.settle();
    expect(c.vault.files.has("Team/Old.md")).toBe(false);
    expect(text(c.vault, "Team/New.md")).toBe("second\n");
  });
});

describe("room folder, progress", () => {
  it("stops counting a file deleted before its content arrived", async () => {
    const { s, a, c, link } = await pair({ "Plan.md": "plan\n" });
    link.cut();
    await a.vault.writeBytes("Team/pic.png", new Uint8Array([1, 2, 3]));
    await a.folder.settled();
    const newest = () => a.node.store.envelopesOf(s.roomId, INDEX_DOC).updates.sort((x, y) => y.clock - x.clock)[0]!;
    c.node.publish(newest());
    await c.folder.settled();
    expect(c.folder.health().syncing).toBe(1);
    await a.vault.trash("Team/pic.png");
    await a.folder.settled();
    c.node.publish(newest());
    await c.folder.settled();
    expect(c.folder.health().syncing).toBe(0);
  });
});

describe("room folder, progress told", () => {
  it("tells the panel the count a long pass ends with, however soon after the last time", async () => {
    const { s, a, c, link } = await pair({ "Plan.md": "plan\n" });
    link.cut();
    for (let i = 0; i < 60; i++) await a.vault.writeBytes(`Team/pic ${i}.png`, new Uint8Array([i, 1, 2]));
    await a.folder.settled();
    const told: number[] = [];
    (c.folder as unknown as { o: { healthChanged?: () => void } }).o.healthChanged = () => void told.push(c.folder.health().syncing);
    // Only the index reaches Cy: the pass goes over 60 files, and ends with all 60 still to come.
    for (const env of a.node.store.envelopesOf(s.roomId, INDEX_DOC).updates.sort((x, y) => x.clock - y.clock)) c.node.publish(env);
    await c.folder.settled();
    expect(c.folder.health().syncing).toBe(60);
    expect(told.at(-1)).toBe(60);
  });
});

describe("room folder, stopping and scratch files", () => {
  it("writes nothing more once stopped, also in the middle of a pass", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    for (let i = 0; i < 40; i++) await a.vault.writeText(`Team/n${i}.md`, `note ${i}\n`);
    const c = s.make(s.cy, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    let writes = 0;
    let afterStop = 0;
    let stopped: Promise<void> | null = null;
    c.vault.failWrites = () => {
      writes++;
      if (stopped) afterStop++;
      if (writes === 5) stopped = c.folder.stop();
      return false;
    };
    await c.folder.start();
    await stopped;
    expect(writes).toBe(5);
    expect(afterStop).toBe(0);
  });

  it("neither shares nor tells of Office's owner files and save temporaries", async () => {
    const { s, a, c } = await pair({ "Report.docx": "doc" });
    await a.vault.writeText("Team/~$port.docx", "Ana");
    await a.vault.writeText("Team/~WRL0001.tmp", "x");
    await s.settle();
    expect([...c.vault.files.keys()].sort()).toEqual(["Team/Report.docx"]);
    expect(a.notices).toEqual([]);
    expect(a.folder.health().heldBack).toEqual([]);
  });

  it("saves a change of a file's size and time alone only with a real change, or at stop", async () => {
    const { s, a } = await pair({ "Plan.md": "plan\n" });
    const id = [...a.replica.files()].find(([, entry]) => entry.path === "Plan.md")![0];
    a.bound.add(id);
    let saves = 0;
    const save = (a.folder as unknown as { o: { saveState: (state: RoomFolderState) => Promise<void> } }).o;
    const original = save.saveState;
    save.saveState = async (state) => {
      saves++;
      return original(state);
    };
    // An editor's autosaves of what is shared already: the same text, a new time. (The first drops what the note was
    // remembered with, a real change; the next ones change times only.)
    let first = -1;
    for (let i = 0; i < 4; i++) {
      if (i === 1) first = saves;
      await a.vault.writeText("Team/Plan.md", "plan\n");
      await a.folder.settled();
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
    expect(first).toBeLessThanOrEqual(1);
    expect(saves).toBe(first);
    await a.folder.stop();
    expect(saves).toBe(first + 1);
    expect(a.saved.state!.known[id]!.mtime).toBe(a.vault.stat("Team/Plan.md")!.mtime);
  });
});

describe("room folder, deletions from Explorer", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const deleteSlowly = async (pc: { vault: MemoryVault }, paths: string[], gapMs: number) => {
    for (const path of paths) {
      pc.vault.files.delete(path);
      pc.vault.listener.delete?.(path);
      await sleep(gapMs);
    }
  };

  it("deletes nothing for anyone when the whole folder goes file by file, slowly (a move to another drive)", async () => {
    const files = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`n${i}.md`, `note ${i}\n`]));
    const { s, a, c } = await pair(files);
    // As Obsidian reports what Explorer does: one file at a time, a pause longer than a second midway, the folder last.
    const paths = c.vault.listFiles("Team");
    await deleteSlowly(c, paths.slice(0, 5), 300);
    await sleep(1_200);
    await deleteSlowly(c, paths.slice(5), 300);
    c.vault.folders.delete("Team");
    await sleep(2_300);
    s.net.pump();
    await s.settle();
    expect([...a.replica.entries().values()].filter((entry) => entry.deleted)).toEqual([]);
    expect(a.vault.trashed).toEqual([]);
    expect(c.gone).toEqual(["Team"]);
  }, 30_000);

  const deleted = (pc: { replica: RoomReplica }) => [...pc.replica.entries().values()].filter((entry) => entry.deleted);
  const many = () => Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`n${i}.md`, `note ${i}\n`]));

  it("asks before many deletions at once go out: shared if the user says so, put back if not", async () => {
    for (const answer of [true, false]) {
      const { s, a, c } = await pair(many());
      c.deleteAnswer = answer;
      await deleteSlowly(c, c.vault.listFiles("Team"), 0);
      await sleep(2_300);
      s.net.pump();
      await s.settle();
      expect(c.asked).toEqual([25]);
      expect(deleted(a)).toHaveLength(answer ? 25 : 0);
      // Put back: every file is there again here, the same; nothing changed for anyone.
      // (Shared: Ana made them minutes ago, so her computer keeps hers and shares them again, as ever.)
      if (!answer) expect(c.vault.listFiles("Team")).toHaveLength(25);
      if (!answer) expect(a.vault.listFiles("Team")).toHaveLength(25);
    }
  }, 40_000);

  it("writes nothing back into a folder whose files are being deleted, so a move can take it away", async () => {
    const { s, a, c } = await pair(many());
    c.deleteAnswer = true;
    const paths = c.vault.listFiles("Team");
    await deleteSlowly(c, paths.slice(0, 10), 50);
    // Meanwhile Ana changes a note already gone here, and adds one: neither is written into the folder going away.
    await a.vault.writeText("Team/n0.md", "changed by Ana\n");
    await a.vault.writeText("Team/new.md", "new\n");
    await a.folder.settled();
    s.net.pump();
    await sleep(300);
    expect(c.vault.files.has("Team/n0.md")).toBe(false);
    expect(c.vault.files.has("Team/new.md")).toBe(false);
    await deleteSlowly(c, paths.slice(10), 50);
    c.vault.folders.delete("Team");
    await sleep(2_300);
    s.net.pump();
    await s.settle();
    expect(c.gone).toEqual(["Team"]);
    expect(deleted(a)).toEqual([]);
    expect(c.asked ?? []).toEqual([]);
  }, 40_000);

  it("doesn't ask a computer that trashes what someone else deleted, nor tell it anything went out", async () => {
    const { s, a, c } = await pair(many());
    for (const path of a.vault.listFiles("Team")) await a.vault.trash(path);
    await sleep(2_300);
    s.net.pump();
    await s.settle();
    await sleep(2_300);
    await s.settle();
    expect(c.vault.listFiles("Team")).toEqual([]);
    expect(c.asked ?? []).toEqual([]);
    expect(a.asked).toEqual([25]);
  }, 40_000);

  it("shares none of them when it stops while asking", async () => {
    const { s, a, c } = await pair(many());
    let answer!: (share: boolean) => void;
    (c.folder as unknown as { o: RoomFolderOptions }).o.confirmDeletions = () => new Promise<boolean>((resolve) => (answer = resolve));
    await deleteSlowly(c, c.vault.listFiles("Team"), 0);
    await sleep(2_300);
    await c.folder.stop();
    answer(true);
    await sleep(100);
    s.net.pump();
    await s.settle();
    expect(deleted(a)).toEqual([]);
  }, 40_000);
});

describe("room folder, a reader's own copies", () => {
  async function readerWithCopy() {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Rules.md", "be nice\n");
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    return { s, a, r };
  }
  const copies = (vault: MemoryVault) => [...vault.files.keys()].filter((path) => path.includes("(your copy") || path.includes("Mine"));

  it("stay on this computer after a restart, also renamed, once the reader may write", async () => {
    const { s, a, r } = await readerWithCopy();
    await r.vault.writeText("Team/Rules.md", "anything goes\n");
    await s.settle();
    const copy = copies(r.vault)[0]!;
    await r.vault.rename(copy, "Team/Mine.md");
    await s.settle();
    // Rae may now edit, and Obsidian starts again: her copy is still hers alone.
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void (state.rooms[s.roomId]!.members[s.rae.userId] = "write"))]);
    await s.settle();
    await r.folder.stop();
    const again = s.make(s.rae, "Team", r.vault, r);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect(copies(r.vault)).toEqual(["Team/Mine.md"]);
    expect(copies(a.vault)).toEqual([]);
    expect([...a.replica.files().values()].map((entry) => entry.path)).toEqual(["Rules.md"]);
  });

  it("aren't written unless they can be stored as such, and nothing of the reader's is lost", async () => {
    const { s, r } = await readerWithCopy();
    const save = (r.folder as unknown as { o: { saveState: (state: RoomFolderState) => Promise<void> } }).o;
    save.saveState = async () => {
      throw new Error("EBUSY: state held");
    };
    await r.vault.writeText("Team/Rules.md", "anything goes\n");
    await s.settle();
    expect(copies(r.vault)).toEqual([]);
    expect(text(r.vault, "Team/Rules.md")).toBe("anything goes\n");
  });
});

describe("room folder, Windows files", () => {
  it("writes others' changes to a note saved with a byte-order mark (a Windows script)", async () => {
    const { s, a, c } = await pair({ "Plan.md": "one\n" });
    // PowerShell 5.1 (Set-Content -Encoding UTF8) rewrites it with a byte-order mark, the same text.
    c.vault.silently("Team/Plan.md", "\uFEFFone\n");
    await c.folder.onLocalWrite("Team/Plan.md");
    await s.settle();
    await a.vault.writeText("Team/Plan.md", "two\n");
    await s.settle();
    expect(c.vault.text("Team/Plan.md")).toBe("two\n");
    expect(c.folder.health().failing).toEqual([]);
  });

  it("makes two renames that arrived while it was closed, one taking the other's old name in another case", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/draft.md", "draft\n");
    await a.vault.writeText("Team/meeting.md", "meeting\n");
    const windows = new MemoryVault();
    windows.windows = true;
    let c = s.make(s.cy, "Team", windows);
    s.giveKey(a, s.ana);
    s.giveKey(a, s.cy);
    a.replica.refreshKeys();
    await a.folder.start();
    const link = s.net.link(a.node, c.node);
    await s.settle();
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    link.cut();
    await s.hide(c);
    await a.vault.rename("Team/meeting.md", "Team/old.md");
    await a.vault.rename("Team/draft.md", "Team/Meeting.md");
    await a.folder.settled();
    s.net.link(a.node, c.node);
    s.net.pump();
    // Obsidian starts again on Cy's computer.
    c = s.make(s.cy, "Team", c.vault, c);
    c.replica.refreshKeys();
    await c.folder.start();
    await s.settle();
    expect([...c.vault.files.keys()].sort()).toEqual(["Team/Meeting.md", "Team/old.md"]);
    expect(c.vault.text("Team/Meeting.md")).toBe("draft\n");
    expect(c.folder.health().failing).toEqual([]);
  });
});

describe("room folder, its stored state", () => {
  it("stores only what changed while someone types, and reads back the same after a crash", async () => {
    const { s, a, c } = await pair({ "Plan.md": "plan\n", "Other.md": "other\n" });
    const files = new MemoryFiles();
    const disk = new DiskStore(files, "m");
    const o = (a.folder as unknown as { o: RoomFolderOptions }).o;
    const writes = { whole: 0, changes: 0 };
    o.saveState = (state) => {
      writes.whole++;
      return disk.saveRoomState(s.roomId, state);
    };
    o.saveStateChanges = (changes) => {
      writes.changes++;
      return disk.appendRoomChanges(s.roomId, changes);
    };
    (a.folder as unknown as { wholeNext: boolean }).wholeNext = true;
    const known = () => JSON.parse(JSON.stringify(Object.fromEntries((a.folder as unknown as { known: Map<string, unknown> }).known)));
    for (let i = 0; i < 5; i++) {
      await c.vault.writeText("Team/Plan.md", `plan ${i}\n`);
      await s.settle();
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
    expect(writes.whole).toBe(1);
    expect(writes.changes).toBeGreaterThan(0);
    // Obsidian stops here without saving: what is read back is what this computer had remembered.
    const read = await new DiskStore(files, "m").loadRoomState<RoomFolderState>(s.roomId);
    expect(read!.known).toEqual(known());
    // A clean stop stores it whole, and the changes go.
    await a.folder.stop();
    expect(writes.whole).toBe(2);
    expect([...files.data.keys()].some((key) => key.endsWith(".changes.jsonl"))).toBe(false);
    expect((await new DiskStore(files, "m").loadRoomState<RoomFolderState>(s.roomId))!.known).toEqual(known());
  }, 30_000);

  it("ignores changes stored on top of an older whole state", async () => {
    const files = new MemoryFiles();
    const disk = new DiskStore(files, "m");
    const room = randomId("r");
    await disk.saveRoomState(room, { gen: 1, known: { f1: { path: "a.md", hash: "x", size: 1, mtime: 1 } } });
    await disk.appendRoomChanges(room, { gen: 1, known: { f2: { path: "b.md", hash: "y", size: 1, mtime: 1 } }, localOnly: [] });
    // A whole state of the next generation, whose removal of the changes didn't happen (a stop right then).
    files.data.set(`m/rooms/${fileNameOf(room)}.json`, JSON.stringify({ gen: 2, known: { f1: { path: "a.md", hash: "x", size: 1, mtime: 1 } } }));
    await disk.appendRoomChanges(room, { gen: 2, known: { f1: null }, localOnly: ["Mine.md"] });
    await files.append(`m/rooms/${fileNameOf(room)}.changes.jsonl`, '{"gen":2,"known":{"f3"');
    const read = (await new DiskStore(files, "m").loadRoomState<RoomFolderState>(room))!;
    expect(read.known).toEqual({});
    expect(read.localOnly).toEqual(["Mine.md"]);
  });
});

describe("room folder, round 51", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("deletes a file and renames another onto its name, for everyone, without a duplicate", async () => {
    const { s, a, c } = await pair({ "Plan.md": "old plan\n", "Draft.md": "new draft\n" });
    await c.vault.trash("Team/Plan.md");
    await c.vault.rename("Team/Draft.md", "Team/Plan.md");
    await sleep(2_300);
    await c.folder.settled();
    // What Cy's computer shares: the old note deleted, the draft under its name (not both under one name).
    expect([...c.replica.files().values()].map((entry) => entry.path)).toEqual(["Plan.md"]);
    expect(c.replica.noteText([...c.replica.files().keys()][0]!)).toBe("new draft\n");
    expect([...c.replica.entries().values()].filter((entry) => entry.deleted).map((entry) => entry.path)).toEqual(["Plan.md"]);
  });

  it("renames onto a name an untracked file has here in another case: that file is kept aside", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/plan.md", "plan\n");
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    // Rae (a reader) has a note of her own, not shared; Ana renames hers onto its name in another case.
    await r.vault.writeText("Team/Notes.md", "mine\n");
    await s.settle();
    await a.vault.rename("Team/plan.md", "Team/NOTES.md");
    await s.settle();
    expect(r.vault.files.has("Team/NOTES.md")).toBe(true);
    expect(text(r.vault, "Team/NOTES.md")).toBe("plan\n");
    expect(r.folder.health().failing).toEqual([]);
    // Hers is kept, as a copy.
    expect([...r.vault.files.keys()].some((path) => path.includes("conflict") && text(r.vault, path) === "mine\n")).toBe(true);
  });

  it("keeps a reader's copy on this computer only after it was renamed while Obsidian was closed", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Rules.md", "be nice\n");
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    await r.vault.writeText("Team/Rules.md", "anything goes\n");
    await s.settle();
    const copy = [...r.vault.files.keys()].find((path) => path.includes("(your copy"))!;
    // Closed; the copy renamed in Explorer; she may now edit; Obsidian starts again.
    await r.folder.stop();
    const bytes = r.vault.files.get(copy)!;
    r.vault.files.delete(copy);
    r.vault.files.set("Team/Mine elsewhere.md", bytes);
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void (state.rooms[s.roomId]!.members[s.rae.userId] = "write"))]);
    await s.settle();
    const again = s.make(s.rae, "Team", r.vault, r);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect([...a.replica.files().values()].map((entry) => entry.path)).toEqual(["Rules.md"]);
    expect(a.vault.files.has("Team/Mine elsewhere.md")).toBe(false);
  });
});

describe("room folder, round 52", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const deletedOf = (pc: { replica: RoomReplica }) => [...pc.replica.entries().values()].filter((entry) => entry.deleted);

  it("shares only the deletions it asked about; those made while asking are asked about on their own", async () => {
    const files = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`n${i}.md`, `note ${i}\n`]));
    const { c } = await pair(files);
    let answer!: (share: boolean) => void;
    const asked: number[] = [];
    (c.folder as unknown as { o: RoomFolderOptions }).o.confirmDeletions = (count) => {
      asked.push(count);
      return new Promise<boolean>((resolve) => (answer = resolve));
    };
    for (let i = 0; i < 25; i++) await c.vault.trash(`Team/n${i}.md`);
    await sleep(2_300);
    for (let i = 25; i < 45; i++) await c.vault.trash(`Team/n${i}.md`);
    await sleep(2_300);
    answer(true);
    await sleep(2_300);
    await c.folder.settled();
    // The 20 deleted while it asked are asked about on their own (not answered yet): only the first 25 went out.
    expect(asked).toEqual([25, 20]);
    expect(deletedOf(c)).toHaveLength(25);
  }, 40_000);

  it("keeps a copy private when it is renamed onto the name of a file just deleted", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Rules.md", "be nice\n");
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    await r.vault.writeText("Team/Rules.md", "PRIVATE\n");
    await s.settle();
    const copy = [...r.vault.files.keys()].find((path) => path.includes("(your copy"))!;
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void (state.rooms[s.roomId]!.members[s.rae.userId] = "write"))]);
    await s.settle();
    await r.vault.trash("Team/Rules.md");
    await r.vault.rename(copy, "Team/Rules.md");
    await sleep(2_300);
    await s.settle();
    r.folder.remoteChanged();
    await s.settle();
    expect([...a.vault.files.keys()].some((path) => a.vault.text(path) === "PRIVATE\n")).toBe(false);
    // Still on Rae's computer, kept aside there only when Ana's computer shared its note under that name again.
    expect([...r.vault.files.keys()].some((path) => r.vault.text(path) === "PRIVATE\n")).toBe(true);
  }, 40_000);

  it("takes a program's save through a temporary file for the same note's new content", async () => {
    const { s, a, c } = await pair({ "Plan.md": "old plan\n" });
    const before = [...a.replica.files().keys()];
    c.vault.silently("Team/Plan.md.tmp", "edited plan\n");
    await c.vault.trash("Team/Plan.md");
    await c.vault.rename("Team/Plan.md.tmp", "Team/Plan.md");
    await sleep(2_300);
    await s.settle();
    expect([...a.replica.files().keys()]).toEqual(before);
    expect(deletedOf(a)).toEqual([]);
    expect(a.vault.text("Team/Plan.md")).toBe("edited plan\n");
  }, 40_000);

  it("deletes a file renamed over in another case, without a suffixed copy for everyone", async () => {
    const { s, c } = await pair({ "a.md": "old a\n", "B.md": "bee\n" });
    await c.vault.trash("Team/a.md");
    await c.vault.rename("Team/B.md", "Team/A.md");
    await sleep(2_300);
    await c.folder.settled();
    expect([...c.replica.files().values()].map((entry) => entry.path)).toEqual(["A.md"]);
    expect(deletedOf(c).map((entry) => entry.path)).toEqual(["a.md"]);
    s.net.pump();
  }, 40_000);
});

describe("room folder, round 53", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const deletedOf = (pc: { replica: RoomReplica }) => [...pc.replica.entries().values()].filter((entry) => entry.deleted);
  const leaked = (a: Pc) => [...a.vault.files.keys()].filter((path) => a.vault.text(path)?.includes("PRIVATE"));

  /** Rae, a reader, has her own copy of Rules.md, then may write. */
  async function privateCopy(files: Record<string, string> = {}) {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Rules.md", "be nice\n");
    await a.vault.writeText("Team/plan.md", "the plan\n");
    for (const [path, content] of Object.entries(files)) await a.vault.writeText(`Team/${path}`, content);
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    await r.vault.writeText("Team/Rules.md", "PRIVATE\n");
    await s.settle();
    const copy = [...r.vault.files.keys()].find((path) => path.includes("(your copy"))!;
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void (state.rooms[s.roomId]!.members[s.rae.userId] = "write"))]);
    await s.settle();
    return { s, a, r, copy };
  }

  for (const mode of ["rewrite", "temp"] as const) {
    it(`keeps a private copy private when saved by deleting and writing again (${mode})`, async () => {
      const { s, a, r, copy } = await privateCopy();
      if (mode === "rewrite") {
        await r.vault.trash(copy);
        await r.vault.writeText(copy, "PRIVATE edited\n");
      } else {
        r.vault.silently(`${copy}.tmp`, "PRIVATE edited\n");
        await r.vault.trash(copy);
        await r.vault.rename(`${copy}.tmp`, copy);
      }
      await sleep(2_300);
      await s.settle();
      await r.vault.writeText(copy, "PRIVATE edited again\n");
      await s.settle();
      expect(leaked(a)).toEqual([]);
    }, 40_000);
  }

  it("keeps a private copy private when edited, then renamed while Obsidian is closed", async () => {
    const { s, a, r, copy } = await privateCopy();
    await r.vault.writeText(copy, "PRIVATE and more\n");
    await s.settle();
    await r.folder.stop();
    r.vault.silently("Team/Mine.md", r.vault.text(copy)!);
    r.vault.files.delete(copy);
    const again = s.make(s.rae, "Team", r.vault, r);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect(leaked(a)).toEqual([]);
  }, 40_000);

  it("shares a note moved onto the name a private copy had", async () => {
    const { s, a, r, copy } = await privateCopy();
    await r.vault.rename(copy, "Team/Mine.md");
    await s.settle();
    await a.vault.rename("Team/plan.md", "Team/Mine.md");
    await s.settle();
    await r.vault.writeText("Team/Mine.md", "the plan, edited by Rae\n");
    await s.settle();
    expect(a.vault.text("Team/Mine.md")).toBe("the plan, edited by Rae\n");
    expect(leaked(a)).toEqual([]);
  }, 40_000);

  it("puts back, on Cancel, also the files deleted while asking", async () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`n${i}.md`, `note ${i}\n`]));
    const { s, a, c } = await pair(files);
    let answer!: (share: boolean) => void;
    (c.folder as unknown as { o: RoomFolderOptions }).o.confirmDeletions = () => new Promise<boolean>((resolve) => (answer = resolve));
    for (let i = 0; i < 25; i++) await c.vault.trash(`Team/n${i}.md`);
    await sleep(2_300);
    await c.folder.settled();
    for (let i = 25; i < 30; i++) await c.vault.trash(`Team/n${i}.md`);
    await sleep(500);
    answer(false);
    await sleep(2_500);
    await s.settle();
    expect(deletedOf(a)).toEqual([]);
    expect(c.vault.text("Team/n27.md")).toBe("note 27\n");
    expect(c.vault.text("Team/n3.md")).toBe("note 3\n");
  }, 40_000);

  it("keeps a private copy private when edited outside Obsidian while it was closed, then renamed while closed", async () => {
    const { s, a, r, copy } = await privateCopy();
    await r.folder.stop();
    r.vault.silently(copy, "PRIVATE edited elsewhere\n");
    const again = s.make(s.rae, "Team", r.vault, r);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    await again.folder.stop();
    r.vault.silently("Team/Mine.md", r.vault.text(copy)!);
    r.vault.files.delete(copy);
    const third = s.make(s.rae, "Team", r.vault, again);
    third.replica.refreshKeys();
    await third.folder.start();
    await s.settle();
    expect(leaked(a)).toEqual([]);
  }, 40_000);

  it("forgets an emptied private copy's old content, so it claims no other file", async () => {
    const { s, r, copy } = await privateCopy();
    await r.vault.writeText(copy, "");
    await s.settle();
    await r.folder.stop();
    const entry = (r.saved.state?.localOnly ?? []).find((item) => typeof item !== "string" && copy.endsWith(item.path));
    expect(entry).toEqual({ path: copy.slice("Team/".length) });
  }, 40_000);

  it("drops the private mark of a copy deleted along with many files, when Cancel puts the shared ones back", async () => {
    const files = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`n${i}.md`, `note ${i}\n`]));
    const { s, a, r, copy } = await privateCopy(files);
    (r.folder as unknown as { o: RoomFolderOptions }).o.confirmDeletions = () => Promise.resolve(false);
    await r.vault.trash(copy);
    for (let i = 0; i < 24; i++) await r.vault.trash(`Team/n${i}.md`);
    await sleep(2_300);
    await s.settle();
    expect(r.vault.text("Team/n3.md")).toBe("note 3\n");
    // A new note Rae writes under that name later is hers to share.
    await r.vault.writeText(copy, "for everyone\n");
    await s.settle();
    expect(a.vault.text(copy)).toBe("for everyone\n");
  }, 40_000);
});

describe("room folder, round 55", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Ana shares Rules.md; Rae, who can only read, is in step. */
  async function reader(files: Record<string, string> = {}) {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Rules.md", "be nice\n");
    for (const [path, content] of Object.entries(files)) await a.vault.writeText(`Team/${path}`, content);
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    const promote = async () => {
      a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void (state.rooms[s.roomId]!.members[s.rae.userId] = "write"))]);
      await s.settle();
    };
    return { s, a, r, promote };
  }

  for (const away of ["deleted", "moved out of the room"] as const) {
    it(`puts back for a reader a file ${away} and the one renamed to its name meanwhile, each with its own text`, async () => {
      const { s, a, r } = await reader({ "B.md": "text of B\n" });
      if (away === "deleted") await r.vault.trash("Team/Rules.md");
      else await r.vault.rename("Team/Rules.md", "Rules.md");
      await r.vault.rename("Team/B.md", "Team/Rules.md");
      await s.settle();
      for (const pc of [a, r]) {
        expect(pc.vault.text("Team/Rules.md")).toBe("be nice\n");
        expect(pc.vault.text("Team/B.md")).toBe("text of B\n");
      }
    });
  }

  it("brings a reader's note back to its name once a new file that took the name has one of its own", async () => {
    const { s, a, r } = await reader({ "A.md": "tag X\n", "Busy.md": "busy\n" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    r.vault.gate = (path) => (path === "Team/Busy.md" ? slow : undefined);
    await r.vault.writeText("Team/Busy.md", "busy\nmore\n");
    // Rae's rename is refused (a reader), and a new file of hers took the old name before it was put back: X is kept
    // aside, then a pass settles the two without waiting for a change elsewhere.
    await r.vault.rename("Team/A.md", "Team/B.md");
    await r.vault.writeText("Team/A.md", "tag NEW\n");
    release();
    r.vault.gate = undefined;
    await s.settle();
    await s.settle();
    for (const pc of [a, r]) expect(pc.vault.text("Team/A.md")).toBe("tag X\n");
    expect([...a.vault.files.keys()].sort()).toEqual(["Team/A.md", "Team/Busy.md", "Team/Rules.md"]);
    // Rae's new note is kept as a copy of her own, next to the copy of her edit of Busy.md (put back, as a reader's).
    const own = [...r.vault.files.keys()].filter((path) => !["Team/A.md", "Team/Busy.md", "Team/Rules.md"].includes(path));
    expect(own.map((path) => r.vault.text(path)).sort()).toEqual(["busy\nmore\n", "tag NEW\n"]);
  });

  it("keeps a file a reader added on their computer, as told, also once they may write and restart", async () => {
    const { s, a, r, promote } = await reader();
    await r.vault.writeText("Team/My thoughts.md", "PRIVATE\n");
    await s.settle();
    expect(r.notices.some((n) => n.includes("stays on this computer and isn't shared"))).toBe(true);
    await promote();
    await r.vault.writeText("Team/My thoughts.md", "PRIVATE, more\n");
    await s.settle();
    await r.folder.stop();
    const again = s.make(s.rae, "Team", r.vault, r);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect(a.vault.text("Team/My thoughts.md")).toBeUndefined();
  }, 40_000);

  it("keeps a reader's files that were in the folder before Obsidian started, once they may write", async () => {
    const { s, a, r, promote } = await reader();
    await r.folder.stop();
    r.vault.silently("Team/Old diary.md", "PRIVATE\n");
    const again = s.make(s.rae, "Team", r.vault, r);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    await promote();
    await again.folder.stop();
    const third = s.make(s.rae, "Team", r.vault, again);
    third.replica.refreshKeys();
    await third.folder.start();
    await s.settle();
    expect(a.vault.text("Team/Old diary.md")).toBeUndefined();
  }, 40_000);

  it("stores many copies kept here only a line each, not the whole list each time", async () => {
    const n = 500;
    const { s, a, r, promote } = await reader(Object.fromEntries(Array.from({ length: n }, (_, i) => [`note ${i}.md`, `line ${i}\n`])));
    // Stored as the plugin stores it: whole, with changes appended on top.
    let bytes = 0;
    const disk = new DiskStore(new MemoryFiles(), "m");
    const folder = r.folder as unknown as { wholeNext: boolean; o: { loadState(): Promise<RoomFolderState | null>; saveState(state: RoomFolderState): Promise<void>; saveStateChanges?(changes: RoomFolderChanges): Promise<void> } };
    folder.o.saveState = async (state) => { bytes += JSON.stringify(state).length; await disk.saveRoomState(s.roomId, state); };
    folder.o.saveStateChanges = async (change) => { bytes += JSON.stringify(change).length; await disk.appendRoomChanges(s.roomId, change); };
    folder.wholeNext = true;
    for (let i = 0; i < n; i++) r.vault.silently(`Team/note ${i}.md`, `changed ${i}\n`);
    for (let i = 0; i < n; i++) void r.folder.onLocalWrite(`Team/note ${i}.md`);
    await s.settle();
    expect([...r.vault.files.keys()].filter((path) => path.includes("your copy"))).toHaveLength(n);
    expect(bytes).toBeLessThan(1_000_000);
    // And they all stay here after a crash (the whole save at stop lost: the changes folded in), once Rae may write.
    await promote();
    folder.o.saveState = async () => { throw new Error("crashed"); };
    await r.folder.stop().catch(() => {});
    const again = s.make(s.rae, "Team", r.vault, r);
    (again.folder as unknown as typeof folder).o.loadState = () => disk.loadRoomState(s.roomId);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    expect([...a.vault.files.keys()].filter((path) => a.vault.text(path)?.startsWith("changed"))).toEqual([]);
  }, 120_000);

  it("doesn't read a copy kept here only again at start while it is unchanged", async () => {
    const { s, r } = await reader();
    await r.vault.writeText("Team/Rules.md", "PRIVATE\n");
    await s.settle();
    const copy = [...r.vault.files.keys()].find((path) => path.includes("your copy"))!;
    await r.vault.writeText(copy, "PRIVATE, edited\n");
    await s.settle();
    await r.folder.stop();
    const reads: string[] = [];
    const readBytes = r.vault.readBytes.bind(r.vault);
    r.vault.readBytes = async (path: string) => { reads.push(path); return readBytes(path); };
    const again = s.make(s.rae, "Team", r.vault, r);
    again.replica.refreshKeys();
    await again.folder.start();
    expect(reads).not.toContain(copy);
  }, 40_000);

  it("moves a file in a shared file's way aside without reading it", async () => {
    const { s, a, c } = await pair({ "x.pdf": "shared bytes" });
    await c.vault.writeText("Team/talk.pdf", "big recording");
    await s.settle();
    const readBytes = c.vault.readBytes.bind(c.vault);
    c.vault.readBytes = async (path: string) => {
      if (path === "Team/talk.pdf") throw new Error("too large to read");
      return readBytes(path);
    };
    // Cy's own file, shared by now: renamed away on Ana's side first, so a new untracked one takes its name on Cy's.
    await a.vault.rename("Team/talk.pdf", "Team/talk old.pdf");
    await s.settle();
    await c.folder.stop();
    c.vault.silently("Team/talk.pdf", "another recording");
    const again = s.make(s.cy, "Team", c.vault, c);
    again.replica.refreshKeys();
    again.folder.start();
    await a.vault.rename("Team/x.pdf", "Team/talk.pdf");
    await s.settle();
    await sleep(100);
    await s.settle();
    expect(c.vault.text("Team/talk.pdf")).toBe("shared bytes");
    expect([...c.vault.files.keys()].some((path) => path.includes("(conflict") && c.vault.text(path) === "another recording")).toBe(true);
  }, 40_000);

  it("doesn't ask about deleting files that were never shared", async () => {
    const { s, c } = await pair({ "a.md": "a\n" });
    const asked: number[] = [];
    (c.folder as unknown as { o: RoomFolderOptions }).o.confirmDeletions = async (count) => { asked.push(count); return false; };
    for (let i = 0; i < 25; i++) c.vault.silently(`Team/tool ${i}.exe`, "MZ");
    for (let i = 0; i < 25; i++) await c.vault.trash(`Team/tool ${i}.exe`);
    await sleep(2_300);
    await s.settle();
    expect(asked).toEqual([]);
  }, 40_000);

  it("doesn't take the files it trashes for others' deletions as deletions made here", async () => {
    const files = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`n${i}.md`, `note ${i}\n`]));
    const { s, a, c } = await pair(files);
    a.deleteAnswer = true;
    for (let i = 0; i < 25; i++) await a.vault.trash(`Team/n${i}.md`);
    await sleep(2_300);
    await s.settle();
    await sleep(2_300);
    await s.settle();
    expect(a.asked).toEqual([25]);
    expect(c.vault.files.has("Team/n3.md")).toBe(false);
    expect(c.asked ?? []).toEqual([]);
  }, 40_000);

  it("shares the edits of a promoted reader whose folder held the room's files before its index came", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Rules.md", "be nice\n");
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    // Rae's folder already has the room's file (copied from a colleague) when she starts, before anything came.
    r.vault.silently("Team/Rules.md", "be nice\n");
    r.replica.refreshKeys();
    await r.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await s.settle();
    await sleep(300);
    await s.settle();
    a.node.offerVersions([nextVersion(s.ws, a.node.chain.head, s.ana.sign, (state) => void (state.rooms[s.roomId]!.members[s.rae.userId] = "write"))]);
    await s.settle();
    await r.vault.writeText("Team/Rules.md", "be nice, always\n");
    await s.settle();
    await sleep(700);
    await s.settle();
    expect(a.vault.text("Team/Rules.md")).toBe("be nice, always\n");
  }, 40_000);

  it("doesn't write what it last synced again at start when nothing changed, with a copy kept here only either", async () => {
    const { s, r } = await reader();
    await r.vault.writeText("Team/Mine.md", "PRIVATE\n");
    await s.settle();
    await r.folder.stop();
    const stored = r.saved.state;
    const again = s.make(s.rae, "Team", r.vault, r);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    await again.folder.stop();
    expect(again.saved.state).toBe(stored);
  });

  it("stores since when a copy kept here only is missing, so that the while it is known by its content doesn't start again", async () => {
    const { s, r } = await reader();
    await r.vault.writeText("Team/Mine.md", "PRIVATE\n");
    await s.settle();
    await r.folder.stop();
    r.vault.files.delete("Team/Mine.md");
    const again = s.make(s.rae, "Team", r.vault, r);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    await again.folder.stop();
    const listed = (again.saved.state as { localOnly?: Array<{ path: string; missing?: number }> }).localOnly ?? [];
    expect(listed.find((entry) => entry.path === "Mine.md")?.missing).toBeGreaterThan(0);
  });

  it("shares a note given the name of a copy kept here only that went missing while Obsidian was closed", async () => {
    const { s, a, r, promote } = await reader();
    await r.vault.writeText("Team/A.md", "PRIVATE\n");
    await s.settle();
    await promote();
    const disk = new DiskStore(new MemoryFiles(), "m");
    const wire = (pc: typeof r) => {
      const o = (pc.folder as unknown as { o: { loadState(): Promise<unknown>; saveState(state: unknown): Promise<void>; saveStateChanges?(changes: unknown): Promise<void> } }).o;
      o.loadState = () => disk.loadRoomState(s.roomId);
      o.saveState = (state) => disk.saveRoomState(s.roomId, state);
      o.saveStateChanges = (changes) => disk.appendRoomChanges(s.roomId, changes);
    };
    wire(r);
    (r.folder as unknown as { stateChanged: boolean }).stateChanged = true;
    await r.folder.stop();
    r.vault.files.delete("Team/A.md");
    const again = s.make(s.rae, "Team", r.vault, r);
    wire(again);
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    await again.vault.writeText("Team/A.md", "for everyone\n");
    await s.settle();
    await sleep(700);
    await s.settle();
    expect(a.vault.text("Team/A.md")).toBe("for everyone\n");
    await again.folder.stop();
    const third = s.make(s.rae, "Team", r.vault, again);
    wire(third);
    third.replica.refreshKeys();
    await third.folder.start();
    await s.settle();
    await third.vault.writeText("Team/A.md", "for everyone, edited\n");
    await s.settle();
    await sleep(700);
    await s.settle();
    expect(a.vault.text("Team/A.md")).toBe("for everyone, edited\n");
  }, 40_000);
});

describe("room folder, an editor letting go", () => {
  const copies = (vault: MemoryVault) => [...vault.files.keys()].filter((path) => path.includes("(conflict") || path.includes("(your copy"));
  for (const quit of [false, true]) it(`takes the save Obsidian makes after ${quit ? "quitting" : "a tab closed"} while someone types for no change made here`, async () => {
    const { s, a, c } = await pair({ "Plan.md": "base\n" });
    const [id] = [...c.replica.files().keys()];
    // Cy has the note open while Ana types: the editor shows each edit, and Obsidian saves it now and then.
    c.bound.add(id!);
    a.replica.edit(id!, (doc) => doc.getText("content").insert(5, "Ana 1\n"));
    await s.settle();
    await c.vault.writeText("Team/Plan.md", "base\nAna 1\n");
    await s.settle();
    a.replica.edit(id!, (doc) => doc.getText("content").insert(11, "Ana 2\n"));
    await s.settle();
    // The editor lets go (closed, or Obsidian quitting) with "Ana 2" shown but not saved yet.
    c.bound.delete(id!);
    c.folder.editorLetGo(id!);
    if (quit) await s.hide(c);
    // Obsidian's last save of what it showed, made after the binding went (and before anything newer is written here:
    // views with unsaved edits save first, see the plugin's saveViews). Ana types on meanwhile.
    await c.vault.writeText("Team/Plan.md", "base\nAna 1\nAna 2\n");
    a.replica.edit(id!, (doc) => doc.getText("content").insert(17, "Ana 3\n"));
    if (quit) {
      s.net.pump();
      await s.show(c);
    }
    await s.settle();
    for (const pc of [a, c]) {
      expect(copies(pc.vault)).toEqual([]);
      expect(text(pc.vault, "Team/Plan.md")).toBe("base\nAna 1\nAna 2\nAna 3\n");
    }
  });

  it("keeps what was typed just before quitting when it couldn't be stored: the editor's last save is a change made here", async () => {
    const { s, a, c, link } = await pair({ "Plan.md": "base\n" });
    const [id] = [...c.replica.files().keys()];
    // Cy types and quits at once; the typing can't be stored (its log in use, say), so it hasn't gone out either.
    c.bound.add(id!);
    c.node.persist = () => Promise.reject(new Error("EBUSY"));
    c.replica.edit(id!, (doc) => doc.getText("content").insert(5, "typed\n"));
    await s.settle();
    c.bound.delete(id!);
    c.folder.editorLetGo(id!);
    await c.folder.stop();
    link.cut();
    // Obsidian's last save of the editor, made as it quits, after the folder stopped.
    c.vault.silently("Team/Plan.md", "base\ntyped\n");
    // The next start: the typing is in no store, only in the file, and must not be written over.
    const again = s.make(s.cy, "Team", c.vault);
    again.saved.state = c.saved.state;
    s.net.link(again.node, a.node);
    await s.settle();
    again.replica.refreshKeys();
    await again.folder.start();
    await s.settle();
    await s.settle();
    for (const pc of [a, again]) expect(text(pc.vault, "Team/Plan.md")).toBe("base\ntyped\n");
  });

  it("still keeps a change made after the editor let go, and doesn't take a save that never came for one", async () => {
    const { s, a, c } = await pair({ "Plan.md": "base\n" });
    const [id] = [...c.replica.files().keys()];
    c.bound.add(id!);
    a.replica.edit(id!, (doc) => doc.getText("content").insert(5, "Ana 1\n"));
    await s.settle();
    c.bound.delete(id!);
    c.folder.editorLetGo(id!);
    // No save came of what the editor showed; Cy changes the file another way, and Ana edits on.
    await c.vault.writeText("Team/Plan.md", "base\nCy's own line\n");
    a.replica.edit(id!, (doc) => doc.getText("content").insert(11, "Ana 2\n"));
    await s.settle();
    expect(a.replica.noteText(id!)).toContain("Cy's own line");
    expect(a.replica.noteText(id!)).toContain("Ana 2");
  });
});

describe("room folder, a reader's open note", () => {
  it("takes a save of what the reader's editor showed a moment ago for no change, and still puts back another program's", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    const [id] = [...r.replica.files().keys()];
    const copies = () => [...r.vault.files.keys()].filter((path) => path.includes("(your copy"));
    const putBack = () => r.notices.filter((notice) => notice.includes("only read"));
    // Rae has the note open (her editor can't be typed in) while Ana types. Obsidian saves what the editor showed, and
    // Ana's next keystroke comes in before that save is looked at.
    r.bound.add(id!);
    a.replica.edit(id!, (doc) => doc.getText("content").insert(5, "Ana 1\n"));
    s.net.pump();
    a.replica.edit(id!, (doc) => doc.getText("content").insert(11, "Ana 2\n"));
    s.net.pump();
    await r.vault.writeText("Team/Plan.md", "base\nAna 1\n");
    await s.settle();
    expect(copies()).toEqual([]);
    expect(putBack()).toEqual([]);
    // The open editor's next save brings the file up to date (a pass leaves a note open in an editor to it).
    await r.vault.writeText("Team/Plan.md", "base\nAna 1\nAna 2\n");
    await s.settle();
    expect(copies()).toEqual([]);
    // Another program changing the open note is still put back, with Rae's version kept beside it.
    await r.vault.writeText("Team/Plan.md", "base\nAna 1\nAna 2\nRae's line\n");
    await s.settle();
    expect(copies()).toHaveLength(1);
    expect(putBack()).toHaveLength(1);
    expect(text(r.vault, "Team/Plan.md")).toBe("base\nAna 1\nAna 2\n");
  });

  it("keeps each text a reader's open note showed once, however often its change is told", async () => {
    const s = setup();
    const a = s.make(s.ana, "Team");
    await a.vault.writeText("Team/Plan.md", "base\n");
    const r = s.make(s.rae, "Team");
    s.giveKey(a, s.ana);
    s.giveKey(a, s.rae);
    a.replica.refreshKeys();
    await a.folder.start();
    s.net.link(a.node, r.node);
    await s.settle();
    r.replica.refreshKeys();
    await r.folder.start();
    await s.settle();
    const [id] = [...r.replica.files().keys()];
    r.bound.add(id!);
    for (const line of ["Ana 1\n", "Ana 2\n"]) {
      a.replica.edit(id!, (doc) => doc.getText("content").insert(5, line));
      s.net.pump();
      // As the plugin tells it: as the change comes, and again once it is stored.
      r.folder.remoteChanged(id!);
    }
    expect((r.folder as unknown as { shown: Map<string, string[]> }).shown.get(id!)).toHaveLength(2);
  });
});
