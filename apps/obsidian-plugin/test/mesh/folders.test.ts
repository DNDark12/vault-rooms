import { afterEach, describe, expect, it, vi } from "vitest";
import { TFolder } from "obsidian";

vi.mock("obsidian", async (original) => {
  const actual = await original<object>();
  const { UiModal, UiSetting, UiElement } = await import("../uiDom.js");
  return {
    ...actual, Modal: UiModal, Setting: UiSetting, setIcon: () => {},
    Plugin: class { constructor(public app: unknown, public manifest: unknown) {} },
    ItemView: class { contentEl = new UiElement("div"); app = {}; },
    PluginSettingTab: class {}, MarkdownView: class {}, TAbstractFile: class {}
  };
});

import { INDEX_DOC } from "@vault-rooms/secure";
import VaultRoomsPlugin from "../../src/plugin.js";
import { NotHandedOver } from "../../src/mesh/meshService.js";
import { RoomFolder } from "../../src/mesh/roomFolder.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const folderAt = (path: string): TFolder => Object.assign(Object.create(TFolder.prototype), { path });

/** A plugin whose room "r1" was last in `folder`, in a vault holding `folders`. */
function setup(folder: string, folders: string[], hidden = false) {
  const items = new Map<string, unknown>(folders.map((path) => [path, folderAt(path)]));
  const created: string[] = [];
  const app: any = {
    vault: {
      getAbstractFileByPath: (path: string) => items.get(path) ?? null,
      getRoot: () => Object.assign(folderAt(""), { children: [] }),
      getAllLoadedFiles: () => [...items.values()],
      createFolder: async (path: string) => { created.push(path); items.set(path, folderAt(path)); }
    },
    workspace: { getActiveFile: () => null }
  };
  const plugin: any = new VaultRoomsPlugin(app, {} as any);
  plugin.settings = { mountRoot: "Rooms", mesh: { scope: "testscope", workspace: { id: "ws", rooms: { r1: { folder, ...(hidden ? { hidden } : {}) } } } } };
  const replica = {};
  plugin.service = { rooms: () => [{ id: "r1", name: "Plans" }], roomName(id: string) { return this.rooms().find((r: { id: string }) => r.id === id)?.name ?? null; }, replica: () => replica, state: { devices: {}, users: {} }, me: { deviceId: "d" }, secrets: { sign: {} } };
  plugin.saveSettings = async () => {};
  plugin.syncEditors = () => {};
  plugin.editors = { unbindRoom: () => {}, isBound: () => false };
  vi.spyOn(RoomFolder.prototype, "start").mockResolvedValue();
  return { plugin, replica, items, created, room: () => plugin.settings.mesh.workspace.rooms.r1 };
}

const cleanup = (plugin: any) => { for (const presence of plugin.presences.values()) presence.destroy(); };

describe("a change the room refused", () => {
  it("holds back the note it was about, but not the room's file list, and reloads both", () => {
    const { plugin } = setup("Rooms/Plans", ["Rooms/Plans"]);
    const reloaded: string[] = [];
    plugin.service = { replica: () => ({ reload: (docId: string) => void reloaded.push(docId) }) };
    const held: string[] = [];
    plugin.folders.set("r1", { holdBackNote: (id: string) => void held.push(id), remoteChanged: () => {} });
    plugin.editors = { unbindNote: () => {} };
    plugin.syncEditorsSoon = () => {};
    const note = `f${"a".repeat(22)}`;
    plugin.handleRefused("r1", note, "publish_refused");
    plugin.handleRefused("r1", INDEX_DOC, "publish_refused");
    expect(held).toEqual([note]);
    expect(reloaded).toEqual([note, INDEX_DOC]);
    cleanup(plugin);
  });
});

describe("a room's folder on this computer", () => {
  it("isn't made again when it is gone (renamed or deleted outside Obsidian): the room is hidden, not downloaded twice", async () => {
    const { plugin, replica, created, room } = setup("Team", ["Team renamed"]);
    await plugin.onReplica("r1", replica);
    expect(room().hidden).toBe(true);
    expect(created).toEqual([]);
    expect(plugin.folders.has("r1")).toBe(false);
  });

  it("places a room shared with you once, even when it is looked at twice while its folder is being made", async () => {
    const { plugin, replica, created } = setup("unused", []);
    delete plugin.settings.mesh.workspace.rooms.r1;
    plugin.saveSettings = () => new Promise((resolve) => setTimeout(resolve, 10));
    await Promise.all([plugin.onReplica("r1", replica), plugin.onReplica("r1", replica)]);
    const room = plugin.settings.mesh.workspace.rooms.r1;
    expect(room.hidden).toBeUndefined();
    expect(room.folder).toBe("Rooms/Plans");
    expect(created).toContain("Rooms/Plans");
    expect(plugin.folders.has("r1")).toBe(true);
    cleanup(plugin);
  });

  it("places a room again later when its settings couldn't be saved the first time, not left half placed", async () => {
    const { plugin, replica, created } = setup("unused", []);
    delete plugin.settings.mesh.workspace.rooms.r1;
    let busy = true;
    plugin.saveSettings = async () => {
      if (busy) throw new Error("EBUSY: data.json in use");
    };
    await plugin.onReplica("r1", replica);
    expect(plugin.settings.mesh.workspace.rooms.r1).toBeUndefined();
    expect(plugin.folders.has("r1")).toBe(false);
    expect(plugin.pendingMounts.has("r1")).toBe(true);
    // The room's next news places it.
    busy = false;
    plugin.retryPendingMounts();
    await vi.waitFor(() => expect(plugin.folders.has("r1")).toBe(true));
    expect(plugin.settings.mesh.workspace.rooms.r1.folder).toBe("Rooms/Plans");
    expect(created).toContain("Rooms/Plans");
    cleanup(plugin);
  });

  it("starts syncing a room shared with you only once its place is saved, also when it is looked at twice meanwhile", async () => {
    const { plugin, replica } = setup("unused", []);
    delete plugin.settings.mesh.workspace.rooms.r1;
    const order: string[] = [];
    vi.mocked(RoomFolder.prototype.start).mockImplementation(async () => void order.push("started"));
    let busy = true;
    plugin.saveSettings = () => new Promise<void>((resolve, reject) => setTimeout(() => (order.push(busy ? "not saved" : "saved"), busy ? reject(new Error("EBUSY: data.json in use")) : resolve()), 10));
    await Promise.all([plugin.onReplica("r1", replica), plugin.onReplica("r1", replica)]);
    // Shown in a folder its settings don't name, its files wouldn't be shared from there.
    expect(order).toEqual(["not saved"]);
    expect(plugin.folders.has("r1")).toBe(false);
    expect(plugin.pendingMounts.has("r1")).toBe(true);
    busy = false;
    plugin.retryPendingMounts();
    plugin.retryPendingMounts();
    await vi.waitFor(() => expect(plugin.folders.has("r1")).toBe(true));
    expect(order).toEqual(["not saved", "saved", "started"]);
    cleanup(plugin);
  });

  it("shows a room with its new replica when the one it was being placed for was let go of meanwhile", async () => {
    const { plugin, replica } = setup("unused", []);
    delete plugin.settings.mesh.workspace.rooms.r1;
    let current: object = replica;
    plugin.service.replica = () => current;
    plugin.saveSettings = () => new Promise((resolve) => setTimeout(resolve, 10));
    const placing = plugin.onReplica("r1", replica);
    current = {};
    await plugin.onReplica("r1", current);
    await placing;
    expect(plugin.folders.get("r1")?.o.replica).toBe(current);
    cleanup(plugin);
  });

  it("shows no room whose folder was being made as the folders stopped", async () => {
    const { plugin, replica } = setup("unused", []);
    delete plugin.settings.mesh.workspace.rooms.r1;
    plugin.editors.unbindAll = () => {};
    let saved: (() => void) | undefined;
    plugin.saveSettings = () => new Promise<void>((resolve) => (saved = resolve));
    const placing = plugin.onReplica("r1", replica);
    await vi.waitFor(() => expect(saved).toBeDefined());
    await plugin.stopFolders();
    saved!();
    await placing;
    // Nothing would ever stop it, or save what it knows.
    expect(plugin.folders.has("r1")).toBe(false);
    expect(plugin.presences.has("r1")).toBe(false);
  });

  it("shows a room the service before a Try again was placing, with the new service", async () => {
    const { plugin, replica } = setup("unused", []);
    delete plugin.settings.mesh.workspace.rooms.r1;
    plugin.editors.unbindAll = () => {};
    let release: (() => void) | undefined;
    plugin.saveSettings = () => new Promise<void>((resolve) => (release = resolve));
    const old = plugin.service;
    const placing = plugin.onReplica("r1", replica);
    await vi.waitFor(() => expect(release).toBeDefined());
    // Try again: the folders stop, the old service stops (letting go of its replicas), a new one starts.
    await plugin.stopFolders();
    old.replica = () => null;
    plugin.service = null;
    const replica2 = {};
    const none = () => () => {};
    const svc2 = { ...old, replica: () => replica2, onChange: none, onReplica: none, onRoomActivity: none, onPresence: none, onLocalRefused: none, onLostRoom: none, onClash: none, start: async () => {} };
    plugin.saveSettings = async () => {};
    await plugin.startNow(svc2);
    release!();
    await placing;
    await vi.waitFor(() => expect(plugin.folders.get("r1")?.o.replica).toBe(replica2));
    cleanup(plugin);
  });

  it("starts the workspace again on the Try again whose stop failed", async () => {
    const { plugin } = setup("Team", ["Team"]);
    plugin.editors.unbindAll = () => {};
    plugin.service.stop = async () => {
      throw new Error("EPERM: rename chain.json");
    };
    const started = vi.fn(async () => {});
    plugin.startNow = started;
    await plugin.restartService();
    expect(plugin.service).toBeNull();
    expect(started).toHaveBeenCalledTimes(1);
  });

  it("saves the settings again until they are saved, after a leave whose last save failed", async () => {
    const timers: Array<() => void> = [];
    vi.stubGlobal("window", { setTimeout: (run: () => void) => (timers.push(run), timers.length), clearTimeout: () => {} });
    const { plugin } = setup("Team", ["Team"]);
    plugin.editors.unbindAll = () => {};
    let busy = true;
    let saved = 0;
    plugin.saveSettings = async () => {
      if (busy) throw new Error("EBUSY: data.json in use");
      saved++;
    };
    plugin.service.signOff = async () => {};
    // As MeshService.forget ends: the workspace forgotten, then its settings saved.
    plugin.service.forget = async () => {
      plugin.settings.mesh.workspace = null;
      await plugin.saveSettings();
    };
    await plugin.leaveWorkspace();
    expect(plugin.serviceError).toBeNull();
    busy = false;
    for (const run of timers.splice(0)) run();
    await vi.waitFor(() => expect(saved).toBe(1));
  });

  it("goes on with the workspace here when leaving can't hand this computer's work over yet, deleting nothing", async () => {
    const { plugin } = setup("Team", ["Team"]);
    plugin.editors.unbindAll = () => {};
    plugin.service.signOff = async () => {
      throw new NotHandedOver("not yet");
    };
    plugin.service.stop = async () => {};
    const forget = vi.fn(async () => {});
    plugin.service.forget = forget;
    const started = vi.fn(async () => {});
    plugin.startNow = started;
    await expect(plugin.leaveWorkspace()).rejects.toThrow("not yet");
    expect(forget).not.toHaveBeenCalled();
    expect(started).toHaveBeenCalledTimes(1);
    expect(plugin.settings.mesh.workspace).not.toBeNull();
  });

  it("does nothing more of a leave once Vault Rooms was turned off meanwhile", async () => {
    const { plugin } = setup("Team", ["Team"]);
    plugin.editors.unbindAll = () => {};
    const forget = vi.fn(async () => {});
    plugin.service.forget = forget;
    // Turned off (or updated) while the leave waited for the others: the next instance may be using the files already.
    plugin.service.signOff = async () => void ((plugin as unknown as { unloaded: boolean }).unloaded = true);
    await plugin.leaveWorkspace();
    expect(forget).not.toHaveBeenCalled();
    await expect(plugin.leaveWorkspace(true)).rejects.toThrow("turned off");
    expect(plugin.settings.mesh.workspace).not.toBeNull();
  });

  it("lets go of a service whose stop failed, so that Try again starts a new one", async () => {
    const { plugin } = setup("Team", ["Team"]);
    plugin.editors.unbindAll = () => {};
    plugin.service.stop = async () => {
      throw new Error("EPERM: rename chain.json");
    };
    await expect(plugin.stopService()).rejects.toThrow("EPERM");
    expect(plugin.service).toBeNull();
  });

  it("follows a folder renamed only by case outside Obsidian", async () => {
    const { plugin, replica, created, room } = setup("Team", ["team"]);
    await plugin.onReplica("r1", replica);
    expect(room().folder).toBe("team");
    expect(created).toEqual([]);
    expect(plugin.folders.has("r1")).toBe(true);
    cleanup(plugin);
  });

  it("is shown again in its folder once that is back (restored from the trash)", async () => {
    const { plugin, created, room } = setup("Team", ["Team"], true);
    await plugin.showRoom("r1");
    expect(room()).toEqual({ folder: "Team" });
    expect(created).toEqual([]);
    expect(plugin.folders.has("r1")).toBe(true);
    cleanup(plugin);
  });

  it("follows two quick renames to the last name", async () => {
    vi.stubGlobal("window", { setTimeout: () => 0 });
    const { plugin, room } = setup("A", []);
    const moved = vi.fn();
    plugin.folders.set("r1", { stop: () => new Promise((resolve) => setTimeout(resolve, 30)), folderMoved: moved });
    const first = plugin.onFolderRename("B", "A");
    const second = plugin.onFolderRename("C", "B");
    await Promise.all([first, second]);
    expect(room().folder).toBe("C");
    expect(moved).toHaveBeenCalled();
  });

  it("puts an attachment of a room's note into the room, next to the note", () => {
    const { plugin, items } = setup("Team", ["Team"]);
    expect(plugin.attachmentInRoom("Pasted image.png", "Pasted image.png", "Team/Notes/Plan.md")).toBe("Team/Notes/Pasted image.png");
    items.set("Team/Notes/Pasted image.png", {});
    expect(plugin.attachmentInRoom("Pasted image.png", "Pasted image.png", "Team/Notes/Plan.md")).toBe("Team/Notes/Pasted image 2.png");
    // Already in the room, or a note outside any room: Obsidian's choice stays.
    expect(plugin.attachmentInRoom("Team/files/x.png", "x.png", "Team/Plan.md")).toBe("Team/files/x.png");
    expect(plugin.attachmentInRoom("x.png", "x.png", "Private/Plan.md")).toBe("x.png");
    // Obsidian's choice is in a room the note isn't in (attachments set to go there): next to the note instead.
    expect(plugin.attachmentInRoom("Team/Images/scan.png", "scan.png", "Diary/Today.md")).toBe("Diary/scan.png");
    expect(plugin.attachmentInRoom("Team/Images/scan.png", "scan.png", "Today.md")).toBe("scan.png");
  });

  it("puts a note made from a room note's link into the room, next to that note", () => {
    const { plugin } = setup("Team", ["Team", "Team/Notes"]);
    let writable = true;
    plugin.service.replica = () => ({ canWrite: () => writable });
    plugin.app.metadataCache = { unresolvedLinks: { "Team/Notes/Board.md": { "Connection pool": 1 }, "Private/Plan.md": { "Connection pool": 1 } } };
    const root = folderAt("/");
    expect(plugin.linkedNoteFolder(root, "Team/Notes/Board.md", "Connection pool")?.path).toBe("Team/Notes");
    expect(plugin.linkedNoteFolder(root, "Team/Notes/Board.md", "Connection pool#Steps")?.path).toBe("Team/Notes");
    expect(plugin.linkedNoteFolder(folderAt("Elsewhere"), "Team/Notes/Board.md", "Connection pool")?.path).toBe("Team/Notes");
    // Obsidian's choice already in the room, a note outside rooms, a new note no link asked for: Obsidian's choice stays.
    expect(plugin.linkedNoteFolder(folderAt("Team/Inbox"), "Team/Notes/Board.md", "Connection pool")).toBeNull();
    expect(plugin.linkedNoteFolder(root, "Private/Plan.md", "Connection pool")).toBeNull();
    expect(plugin.linkedNoteFolder(root, "Team/Notes/Board.md", "Untitled")).toBeNull();
    expect(plugin.linkedNoteFolder(root, "Team/Notes/Board.md")).toBeNull();
    expect(plugin.linkedNoteFolder(root, "", "Connection pool")).toBeNull();
    // A room you may only read would refuse the note.
    writable = false;
    expect(plugin.linkedNoteFolder(root, "Team/Notes/Board.md", "Connection pool")).toBeNull();
  });

  it("puts a note Kanban makes from a card of a room's board into the room, next to the board", () => {
    const { plugin } = setup("Team", ["Team", "Team/Notes"]);
    let writable = true;
    plugin.service.replica = () => ({ canWrite: () => writable });
    const boards = new Set(["Team/Notes/Board.md", "Private/Board.md"]);
    plugin.app.metadataCache = { unresolvedLinks: {}, getCache: (p: string) => ({ frontmatter: boards.has(p) ? { "kanban-plugin": "basic" } : {} }) };
    const root = folderAt("/");
    const kanban = "Error\n    at onClick (plugin:obsidian-kanban:67:20000)";
    expect(plugin.cardNoteFolder(root, "Team/Notes/Board.md", undefined, kanban)?.path).toBe("Team/Notes");
    expect(plugin.cardNoteFolder(folderAt("Elsewhere"), "Team/Notes/Board.md", undefined, kanban)?.path).toBe("Team/Notes");
    // Obsidian's own New note, Kanban's new board, a note that isn't a board, a board outside rooms, a link to follow (the
    // link rule's case) and Obsidian's choice already in the room: Obsidian's choice stays.
    expect(plugin.cardNoteFolder(root, "Team/Notes/Board.md", undefined, "Error\n    at JI.executeCommand (app://obsidian.md/app.js:585:12523)")).toBeNull();
    expect(plugin.cardNoteFolder(root, "Team/Notes/Board.md", undefined, "Error\n    at wf.newKanban (plugin:obsidian-kanban:67:11381)")).toBeNull();
    // Kanban wraps the command runner, so it is deeper in every command's stack: only the immediate caller counts.
    const command = "Error\n    at Object.callback (app://obsidian.md/app.js:585:10910)\n    at JI.<anonymous> (plugin:obsidian-kanban:67:17160)";
    expect(plugin.cardNoteFolder(root, "Team/Notes/Board.md", undefined, command)).toBeNull();
    // vault-rooms' own frames (this wrapper) are skipped when finding the caller.
    expect(plugin.cardNoteFolder(root, "Team/Notes/Board.md", undefined, `Error\n    at files.getNewFileParent (plugin:vault-rooms:1:1)${kanban.slice(5)}`)?.path).toBe("Team/Notes");
    expect(plugin.cardNoteFolder(root, "Team/Notes/Plan.md", undefined, kanban)).toBeNull();
    expect(plugin.cardNoteFolder(root, "Private/Board.md", undefined, kanban)).toBeNull();
    expect(plugin.cardNoteFolder(root, "Team/Notes/Board.md", "Connection pool", kanban)).toBeNull();
    expect(plugin.cardNoteFolder(folderAt("Team/Inbox"), "Team/Notes/Board.md", undefined, kanban)).toBeNull();
    // A room you may only read would refuse the note.
    writable = false;
    expect(plugin.cardNoteFolder(root, "Team/Notes/Board.md", undefined, kanban)).toBeNull();
  });

  it("hooks attachments where Obsidian's paste and drop and Kanban ask for their path: the vault", async () => {
    const { plugin, items } = setup("Team", ["Team", "Team/Notes"]);
    items.set("Team/Notes", Object.assign(folderAt("Team/Notes"), { children: [] }));
    plugin.register = () => {};
    plugin.app.vault.getAvailablePathForAttachments = async (name: string, ext: string) => `${name}.${ext}`;
    plugin.hookAttachments();
    expect(await plugin.app.vault.getAvailablePathForAttachments("Pasted image", "png", { path: "Team/Notes/Plan.md" })).toBe("Team/Notes/Pasted image.png");
    expect(await plugin.app.vault.getAvailablePathForAttachments("Pasted image", "png", { path: "Private/Plan.md" })).toBe("Pasted image.png");
    expect(await plugin.app.vault.getAvailablePathForAttachments("Pasted image", "png", null)).toBe("Pasted image.png");
  });

  it("gives an attachment a name no file of that folder has, whatever its case", () => {
    const { plugin, items } = setup("Team", ["Team"]);
    items.set("Team/Notes", Object.assign(folderAt("Team/Notes"), { children: [{ path: "Team/Notes/Scan.pdf" }] }));
    expect(plugin.attachmentInRoom("scan.pdf", "scan.pdf", "Team/Notes/Plan.md")).toBe("Team/Notes/scan 2.pdf");
  });

  it("frees a deleted room's folder, to be shared again", async () => {
    const { plugin } = setup("Team", ["Team"]);
    plugin.service.replica = () => null;
    plugin.service.state = { devices: {}, users: {}, rooms: { r1: { deleted: true, members: {} } } };
    plugin.service.membershipEndedBy = () => undefined;
    await plugin.onReplica("r1", null);
    expect(plugin.settings.mesh.workspace.rooms.r1).toBeUndefined();
  });
});

describe("the editors a room's notes are bound to", () => {
  it("are only those of tabs in editing view: a note in reading view is its file, as a closed one is", async () => {
    const { MarkdownView } = await import("obsidian");
    const { plugin } = setup("Rooms/Plans", ["Rooms/Plans"]);
    const tab = (path: string, mode: string) => ({ view: Object.assign(Object.create(MarkdownView.prototype), { file: { path }, getMode: () => mode, editor: { cm: { path } } }) });
    plugin.app.workspace.getLeavesOfType = () => [tab("Rooms/Plans/editing.md", "source"), tab("Rooms/Plans/reading.md", "preview")];
    plugin.editors = { needsBinding: () => false };
    const open = await plugin.collectEditors();
    expect(open.map((e: { path: string }) => e.path)).toEqual(["Rooms/Plans/editing.md"]);
  });
});

describe("whether another plugin may change a file", () => {
  it("follows the room's role: false for a reader, true for an editor, null outside rooms or while the room isn't loaded", () => {
    const { plugin, replica } = setup("Team", ["Team"]);
    (replica as any).canWrite = () => false;
    expect(plugin.canWrite("Team/Plan.md")).toBe(false);
    (replica as any).canWrite = () => true;
    expect(plugin.canWrite("Team/Sub/Plan.md")).toBe(true);
    expect(plugin.canWrite("Elsewhere/Plan.md")).toBeNull();
    expect(plugin.canWrite("Teamwork/Plan.md")).toBeNull();
    plugin.service.replica = () => null;
    expect(plugin.canWrite("Team/Plan.md")).toBeNull();
  });
});

describe("the plugin's settings", () => {
  it("are never saved over when data.json is there but can't be read, and nothing starts", async () => {
    const app: any = { vault: { adapter: { exists: async () => true, write: vi.fn() } } };
    const plugin: any = new VaultRoomsPlugin(app, { dir: ".obsidian/plugins/vault-rooms" } as any);
    plugin.loadData = async () => null;
    await plugin.loadSettings();
    expect(plugin.settingsUnreadable).toBe(true);
    await expect(plugin.saveSettings()).rejects.toThrow("can't be read");
    await expect(plugin.leaveWorkspace()).rejects.toThrow("can't be read");
    await expect(plugin.createWorkspace({ workspaceName: "Team", userName: "Ana", deviceName: "PC" })).rejects.toThrow("can't be read");
    await expect(plugin.joinWorkspace({ link: "x", userName: "Ana", deviceName: "PC" })).rejects.toThrow("can't be read");
    expect(app.vault.adapter.write).not.toHaveBeenCalled();
    // Readable again (the other program let go): read as usual on the next try.
    plugin.loadData = async () => ({ mountRoot: "Shared", mesh: { scope: "testscope0000000", workspace: null } });
    await plugin.loadSettings();
    expect(plugin.settingsUnreadable).toBe(false);
    expect(plugin.settings.mountRoot).toBe("Shared");
  });

  it("say so when data.json can't be written, which saveData doesn't, and are written again later where the change stands", async () => {
    const timers: Array<() => void> = [];
    vi.stubGlobal("window", { setTimeout: (run: () => void) => (timers.push(run), 0) });
    let busy = true;
    const written: string[] = [];
    const write = vi.fn(async (_path: string, text: string) => {
      if (busy) throw new Error("EBUSY: data.json in use");
      written.push(text);
    });
    const app: any = { vault: { adapter: { exists: async () => false, write } } };
    const plugin: any = new VaultRoomsPlugin(app, { dir: ".obsidian/plugins/vault-rooms" } as any);
    plugin.loadData = async () => null;
    // The first start's save fails: the plugin loads all the same, and saves again later.
    await plugin.loadSettings();
    await expect(plugin.saveSettings()).rejects.toThrow("EBUSY");
    expect(timers).toHaveLength(1);
    busy = false;
    timers.shift()!();
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(JSON.parse(written[0]!)).toEqual(plugin.settings);
  });

  it("are saved once more as the plugin is turned off, when a save failed and waits for its next try", async () => {
    vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => {} });
    let busy = true;
    const write = vi.fn(async () => {
      if (busy) throw new Error("EBUSY: data.json in use");
    });
    const app: any = { vault: { adapter: { exists: async () => true, write } } };
    const plugin: any = new VaultRoomsPlugin(app, { dir: ".obsidian/plugins/vault-rooms" } as any);
    plugin.settings = { mountRoot: "Rooms", mesh: { scope: "testscope0000000", workspace: { id: "ws", rooms: { r1: { folder: "Moved/Team" } } } } };
    // A followed folder move, say, whose save failed.
    await plugin.persist();
    busy = false;
    plugin.stopService = async () => {};
    await plugin.onunload();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("registers nothing when the plugin is turned off while it reads them", async () => {
    vi.stubGlobal("window", globalThis);
    const plugin: any = new VaultRoomsPlugin({} as any, { dir: ".obsidian/plugins/vault-rooms" } as any);
    plugin.loadSettings = async () => {
      plugin.unloaded = true;
    };
    plugin.registerEditorExtension = vi.fn();
    plugin.registerView = vi.fn();
    await plugin.onload();
    expect(plugin.registerEditorExtension).not.toHaveBeenCalled();
    expect(plugin.registerView).not.toHaveBeenCalled();
  });

  it("aren't written again at start when nothing in them changed", async () => {
    const app: any = { vault: { adapter: { exists: async () => true, write: vi.fn() } } };
    const plugin: any = new VaultRoomsPlugin(app, { dir: ".obsidian/plugins/vault-rooms" } as any);
    plugin.loadData = async () => ({ mesh: { scope: "testscope0000000", workspace: null }, mountRoot: "Shared" });
    await plugin.loadSettings();
    expect(plugin.settings.mountRoot).toBe("Shared");
    expect(app.vault.adapter.write).not.toHaveBeenCalled();
  });

  it("start fresh when there is no data.json yet", async () => {
    const app: any = { vault: { adapter: { exists: async () => false, write: vi.fn() } } };
    const plugin: any = new VaultRoomsPlugin(app, { dir: ".obsidian/plugins/vault-rooms" } as any);
    plugin.loadData = async () => null;
    await plugin.loadSettings();
    expect(plugin.settingsUnreadable).toBe(false);
    // What saveData would write, where it would write it.
    expect(app.vault.adapter.write).toHaveBeenCalledWith(".obsidian/plugins/vault-rooms/data.json", JSON.stringify(plugin.settings, null, 2));
  });
});
