import { hostname } from "node:os";
import { getLinkpath, MarkdownView, Notice, normalizePath, Plugin, TAbstractFile, TextFileView, TFile, TFolder, type WorkspaceLeaf } from "obsidian";
import type { EditorView } from "@codemirror/view";
import { cleanName, INDEX_DOC, isWithin, MAX_PATH, MAX_SEGMENT, pathKey, randomId, safeRoomPath, type Role, type RoomReplica } from "@vault-rooms/secure";
import { EditorBinding, type BindTarget } from "./mesh/editorBinding.js";
import { MeshService, MeshServiceError, type MeshDeps, type MeshSettings } from "./mesh/meshService.js";
import { ObsidianVault } from "./mesh/obsidianVault.js";
import { RoomPresence } from "./mesh/presence.js";
import { RoomFolder, type RoomFolderState, type RoomHealth } from "./mesh/roomFolder.js";
import { folderProblem, normalizeNote } from "./mesh/roomPaths.js";
import { isScope, obsidianSecrets } from "./mesh/secrets.js";
import { confirmAction, JoinModal } from "./ui/modals.js";
import { ROOMS_VIEW, RoomsView } from "./ui/roomsView.js";
import { RoomsSettingTab } from "./ui/settingsTab.js";

export interface PluginSettings {
  mesh: MeshSettings;
  /** Where rooms shared with you are put, unless you choose a folder. */
  mountRoot: string;
}

/** Where an instance of this plugin that is stopping leaves its promise for the next one (shared by every instance). */
const STOPPING = Symbol.for("vault-rooms.stopping");
const shared = globalThis as unknown as Record<symbol, Promise<void> | undefined>;

/** Resolves once `promise` settles, or after `ms` at most. */
function within(promise: Promise<unknown> | undefined, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    const done = () => {
      window.clearTimeout(timer);
      resolve();
    };
    void Promise.resolve(promise).then(done, done);
  });
}

function randomScope(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join("");
}

/** One folder name made from a room's name: nothing that could mean another place, or that Windows refuses. */
function folderName(name: string): string {
  const cleaned = cleanName(name)
    .replace(/[\\/:*?"<>|#^[\]]/g, "-")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 80)
    .trim();
  return cleaned && safeRoomPath(cleaned) !== null ? cleaned : cleaned && safeRoomPath(`Room ${cleaned}`) !== null ? `Room ${cleaned}` : "Room";
}

const SETTINGS_UNREADABLE = "Vault Rooms' settings (data.json in its plugin folder) are there but can't be read: in use by another program (a sync or backup tool?), or damaged. Nothing was changed. Close that program and choose Try again, or restart Obsidian. If it stays so, put back data.json from a backup.";

export default class VaultRoomsPlugin extends Plugin {
  declare settings: PluginSettings;
  service: MeshService | null = null;
  serviceError: string | null = null;
  private folders = new Map<string, RoomFolder>();
  private presences = new Map<string, RoomPresence>();
  private editors!: EditorBinding;
  private changeListeners = new Set<() => void>();
  private unsubscribers: Array<() => void> = [];
  private pausedFolders = new Set<string>();
  /** Rooms shared with us whose name we can't read yet (no key): mounted once the key arrives. */
  private pendingMounts = new Set<string>();

  async onload(): Promise<void> {
    // An instance of the plugin still stopping (updated, or turned off and on) finishes writing before this one reads
    // anything (a while at most: one that hangs doesn't keep this one from starting).
    await within(shared[STOPPING], 15_000);
    if (this.unloaded) return;
    await this.loadSettings();
    // Turned off while reading them: nothing is registered, as it would never be unregistered.
    if (this.unloaded) return;
    this.editors = new EditorBinding(
      (path) => this.bindTarget(path),
      (delayMs) => this.syncEditorsSoon(delayMs),
      (roomId, fileId) => this.folders.get(roomId)?.editorLetGo(fileId)
    );
    this.registerEditorExtension(this.editors.extension());
    this.registerView(ROOMS_VIEW, (leaf) => new RoomsView(leaf, this));
    this.addRibbonIcon("users", "Vault Rooms", () => void this.openPanel());
    this.addSettingTab(new RoomsSettingTab(this.app, this));
    this.addCommand({ id: "open-panel", name: "Open rooms panel", callback: () => void this.openPanel() });
    this.addCommand({ id: "join", name: "Join a workspace with an invite link", callback: () => new JoinModal(this).open() });
    this.registerObsidianProtocolHandler("vault-rooms", (params) => {
      if (params.mode === "join-secure") new JoinModal(this, params).open();
    });

    // Vault events: each goes to the room folder that contains the path.
    this.registerEvent(this.app.vault.on("create", (file) => this.onVaultWrite(file)));
    this.registerEvent(this.app.vault.on("modify", (file) => this.onVaultWrite(file)));
    this.registerEvent(this.app.vault.on("delete", (file) => this.onVaultDelete(file)));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.onVaultRename(file, oldPath)));
    // Editors: bind every open note of a room, whichever pane it is in.
    for (const event of ["active-leaf-change", "file-open"] as const) this.registerEvent(this.app.workspace.on(event as "file-open", () => this.syncEditors()));
    // Fired on every pane drag and sidebar toggle: one check for a burst of them.
    this.registerEvent(this.app.workspace.on("layout-change", () => this.syncEditorsSoon()));
    // Obsidian quitting (best effort, it says): the room folders stop first and save what they know, so the next start
    // tells an open note's last save, made as Obsidian went, from a change made here.
    this.registerEvent(this.app.workspace.on("quit", (tasks) => tasks.add(() => this.stopFolders().finally(() => this.saveWhatWaits()))));

    // A file dropped or pasted into a room's note (or onto a card of a room's board) goes into the room, so the others
    // get it too (Obsidian's default puts attachments in the vault's root folder).
    this.hookAttachments();
    // Likewise a note made by opening a room note's link that leads nowhere yet (a Kanban card's link, say), or with
    // Kanban's "New note from card" on a board in a room: it goes into the room, so the card's link leads to it for the
    // others too. A note you start yourself (new note, daily note, a new board) stays where Obsidian puts it: that may be
    // private.
    this.patch(this.app.fileManager, "getNewFileParent", (newFileParent) => (sourcePath, newFilePath) => {
      const parent = newFileParent(sourcePath, newFilePath);
      return this.linkedNoteFolder(parent, sourcePath, newFilePath) ?? this.cardNoteFolder(parent, sourcePath, newFilePath) ?? parent;
    });

    this.app.workspace.onLayoutReady(() => {
      if (!this.unloaded) void this.startService();
    });
  }

  private unloaded = false;
  /** The last start of the service, done (or given up, once unloaded) when this resolves. */
  private starting: Promise<void> = Promise.resolve();

  async onunload(): Promise<void> {
    // Obsidian doesn't wait for this: the next instance waits for it instead (see onload). A start under way gives up
    // first, so nothing of this instance goes (or stays) online after it.
    this.unloaded = true;
    const done = Promise.all([shared[STOPPING], within(this.starting, 10_000).then(() => this.stopService()).finally(() => this.saveWhatWaits())]).then(
      () => {},
      (error: Error) => console.debug(`Vault Rooms: stopping: ${error.message}`)
    );
    shared[STOPPING] = done;
    await done;
  }

  // ---- settings ----

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Partial<PluginSettings> | null;
    // There but unreadable (in use, or torn by a crash): never saved over with defaults, which would drop this computer
    // out of its workspace. Nothing starts until it can be read (Try again).
    this.settingsUnreadable = data == null && (await this.app.vault.adapter.exists(normalizePath(`${this.manifest.dir}/data.json`)));
    if (this.settingsUnreadable) {
      this.settings = { mesh: { scope: randomScope(), workspace: null }, mountRoot: "Rooms" };
      return;
    }
    const raw = data ?? {};
    // A damaged scope doesn't drop the workspace: opening it then fails visibly and Leave cleans up.
    const mesh: MeshSettings = { scope: isScope(raw.mesh?.scope) ? raw.mesh!.scope : randomScope(), workspace: raw.mesh?.workspace ?? null };
    this.settings = { mesh, mountRoot: typeof raw.mountRoot === "string" && raw.mountRoot ? raw.mountRoot : "Rooms" };
    // Written only when that changed them (the first start, say): not at every start of Obsidian.
    if (JSON.stringify(this.settings) !== JSON.stringify(data)) await this.persist();
  }

  /** Save the settings again soon, and again less often until it works (never once unloaded, or while unreadable). */
  private saveSettingsLater(delay = 1_000): void {
    window.setTimeout(() => {
      if (this.unloaded || this.settingsUnreadable) return;
      this.saveSettings().catch((error: Error) => {
        console.debug(`Vault Rooms: settings: ${error.message}`);
        this.saveSettingsLater(Math.min(delay * 2, 60_000));
      });
    }, delay);
  }

  async saveSettings(): Promise<void> {
    if (this.settingsUnreadable) throw new Error(SETTINGS_UNREADABLE);
    // The file and text saveData writes, but saveData says nothing when the write fails (data.json held by another
    // program a moment): written here, a failure reaches the caller.
    await this.app.vault.adapter.write(normalizePath(`${this.manifest.dir}/data.json`), JSON.stringify(this.settings, null, 2));
    this.settingsPending = false;
  }

  /** A save that failed waits for its next try (see persist): made once more as the plugin stops or Obsidian quits. */
  private settingsPending = false;

  private saveWhatWaits(): Promise<void> {
    return this.settingsPending ? this.saveSettings().catch((error: Error) => console.debug(`Vault Rooms: settings: ${error.message}`)) : Promise.resolve();
  }

  /** Save the settings, and should that fail, again later until saved: for changes that stand meanwhile. */
  persist(): Promise<void> {
    return this.saveSettings().catch((error: Error) => {
      console.debug(`Vault Rooms: settings: ${error.message}`);
      this.settingsPending = true;
      this.saveSettingsLater();
    });
  }

  /** data.json is there but couldn't be read (see loadSettings). */
  settingsUnreadable = false;

  /** Why a folder can't be where rooms shared with you go, or null if it can. */
  mountRootProblem(path: string): string | null {
    const root = normalizePath(path);
    if (safeRoomPath(root) === null) return "Use a folder name without a leading dot or special characters.";
    if (root.length > MAX_PATH - MAX_SEGMENT - 1) return "That folder's path is too long.";
    if (this.roomFolders().some(([, folder]) => isWithin(root, folder))) return "That folder is a room's folder, or inside one.";
    return null;
  }

  /** Where rooms shared with you go: the chosen folder, or the first usable of "Rooms", "Rooms 2", ... (null if none). */
  private mountRoot(): string | null {
    const candidates = [this.settings.mountRoot, "Rooms", ...Array.from({ length: 8 }, (_, i) => `Rooms ${i + 2}`)];
    return candidates.map((root) => normalizePath(root)).find((root) => this.mountRootProblem(root) === null) ?? null;
  }

  private deps(): MeshDeps {
    return {
      // The plugin's own data (encrypted envelopes, the record), through the vault's data adapter.
      files: this.app.vault.adapter,
      dataRoot: normalizePath(`${this.manifest.dir}/mesh`),
      secrets: obsidianSecrets(this.app.secretStorage as unknown as Parameters<typeof obsidianSecrets>[0]),
      settings: this.settings.mesh,
      save: () => this.saveSettings(),
      notify: (message) => new Notice(message, 8000),
      log: (message) => console.debug(`Vault Rooms: ${message}`)
    };
  }

  // ---- service lifecycle ----

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  changed(): void {
    for (const listener of this.changeListeners) listener();
  }

  startService(service?: MeshService): Promise<void> {
    return this.lifecycle(() => this.startNow(service));
  }

  private lifecycle(task: () => Promise<void>): Promise<void> {
    const run = this.starting.then(task);
    this.starting = run.catch(() => {});
    return run;
  }

  private async startNow(service?: MeshService): Promise<void> {
    if (!service && this.service) return;
    this.serviceError = null;
    if (this.settingsUnreadable) await this.loadSettings();
    if (this.settingsUnreadable) {
      this.serviceError = SETTINGS_UNREADABLE;
      return this.changed();
    }
    let svc: MeshService | null;
    try {
      svc = service ?? (await MeshService.open(this.deps()));
    } catch (error) {
      this.service = null;
      this.serviceError = error instanceof MeshServiceError ? error.message : `Couldn't open the workspace: ${(error as Error).message}`;
      this.changed();
      return;
    }
    // Unloaded meanwhile: this instance doesn't go online (the next one opens the workspace instead).
    if (svc && this.unloaded) return svc.discard();
    this.service = svc;
    this.closing = false;
    if (!svc) return this.changed();
    this.unsubscribers.push(
      svc.onChange(() => {
        this.retryPendingMounts();
        // A role may have changed: editors open on the room's notes become editable or read-only at once.
        this.syncEditorsSoon();
        this.changed();
      }),
      svc.onReplica((roomId, replica) => void this.onReplica(roomId, replica)),
      svc.onRoomActivity((roomId, docId, blob) => {
        if (this.pendingMounts.has(roomId)) this.retryPendingMounts();
        const folder = this.folders.get(roomId);
        if (blob) folder?.blobArrived(blob);
        else folder?.remoteChanged(docId);
      }),
      svc.onPresence((env) => this.presences.get(env.room)?.receive(env)),
      svc.onLocalRefused((roomId, docId, code) => this.onLocalRefused(roomId, docId, code)),
      svc.onLostRoom((roomId) => void this.forgetFolder(roomId)),
      // Without the room's folder (hidden, being moved) the clash waits for it, and is settled when it starts again.
      svc.onClash((roomId, docId, version) => this.folders.get(roomId)?.noteClashed(docId, version) ?? false)
    );
    // Online first: a room's first pass (a minute or more for a large room after a crash) doesn't keep this computer
    // from the others. What arrives before a room's folder is there is taken in by that pass.
    try {
      await svc.start();
    } catch (error) {
      this.serviceError = `Couldn't start sharing on this computer: ${(error as Error).message}`;
    }
    for (const room of svc.rooms()) {
      const replica = svc.replica(room.id);
      // One room that can't be shown doesn't keep the others from showing.
      if (replica) await this.onReplica(room.id, replica).catch((error: Error) => console.debug(`Vault Rooms: room ${room.id}: ${error.message}`));
      if (this.unloaded) return;
    }
    this.syncEditors();
    this.changed();
  }

  private async stopFolders(): Promise<void> {
    this.closing = true;
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    this.editors?.unbindAll();
    await Promise.all([...this.folders.values()].map((folder) => folder.stop()));
    this.folders.clear();
    // Folders let go of earlier (a room re-made, a folder moved) finish too.
    await Promise.all(this.stopping.values());
    for (const presence of this.presences.values()) presence.destroy();
    this.presences.clear();
  }

  async stopService(): Promise<void> {
    await this.stopFolders();
    try {
      await this.service?.stop();
    } finally {
      // Stopped even when its last save failed: never kept as the running service.
      this.service = null;
    }
  }

  /**
   * Open the workspace and start sharing again (after either failed: shown until it works). One at a time: a second
   * call while one runs gets that one, so two services of this device never run at once; and an unload waits for it.
   */
  restartService(): Promise<void> {
    if (!this.restarting) {
      // A stop whose last save failed has let go of the service all the same: started anew at once.
      const run = this.lifecycle(async () => {
        await this.stopService().catch((error: Error) => console.debug(`Vault Rooms: stopping: ${error.message}`));
        await this.startNow();
      });
      this.restarting = run.finally(() => (this.restarting = null));
    }
    return this.restarting;
  }

  private restarting: Promise<void> | null = null;

  async createWorkspace(input: { workspaceName: string; userName: string; deviceName: string }): Promise<void> {
    // Unreadable settings: a new workspace would be saved over the one they name.
    if (this.settingsUnreadable) throw new Error(SETTINGS_UNREADABLE);
    return this.lifecycle(async () => this.startNow(await MeshService.create(this.deps(), input)));
  }

  async joinWorkspace(input: { link: string; userName: string; deviceName: string; peers?: string[] }): Promise<void> {
    if (this.settingsUnreadable) throw new Error(SETTINGS_UNREADABLE);
    return this.lifecycle(async () => this.startNow(await MeshService.join(this.deps(), input)));
  }

  /**
   * Leave on this computer: taken out of the workspace once the others hold its work (see MeshService.signOff, which
   * may throw NotHandedOver: `anyway` to go on), then the workspace data and this device's keys deleted. Folders stay.
   */
  async leaveWorkspace(anyway = false): Promise<void> {
    return this.lifecycle(() => this.leaveNow(anyway));
  }

  private async leaveNow(anyway: boolean): Promise<void> {
    if (this.settingsUnreadable) throw new Error(SETTINGS_UNREADABLE);
    // Turned off while a leave waited for the others: the workspace's files may be the next instance's by now.
    if (this.unloaded) throw new Error("Vault Rooms was turned off meanwhile, so nothing more was done.");
    const service = this.service;
    await this.stopFolders();
    try {
      await service?.signOff(anyway);
    } catch (error) {
      // Not done (nothing changed, or this computer only says it left): the workspace goes on here, as after Try again.
      await this.stopService().catch((stopError: Error) => console.debug(`Vault Rooms: stopping: ${stopError.message}`));
      if (!this.unloaded) await this.startNow();
      throw error;
    }
    // Turned off meanwhile: the next start finds this computer out of the workspace, and offers to remove it here.
    if (this.unloaded) return;
    this.service = null;
    // Also when the workspace couldn't be opened at all (keys missing, record damaged).
    try {
      if (service) await service.forget();
      else await MeshService.forgetUnopened(this.deps());
    } catch (error) {
      // Left, all but the settings saying so (data.json held a moment, say): they are saved again until they are.
      if (!this.settings.mesh.workspace) await this.persist();
      else {
        // Part of it may be left (a file in use): said, with Try again and Leave, not shown as no workspace at all.
        this.serviceError = `Couldn't finish leaving the workspace: ${(error as Error).message}`;
        this.changed();
        throw error;
      }
    }
    this.serviceError = null;
    this.changed();
  }

  defaultDeviceName(): string {
    try {
      return cleanName(hostname()).slice(0, 60) || "This computer";
    } catch {
      return "This computer";
    }
  }

  async openPanel(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(ROOMS_VIEW)[0];
    const leaf: WorkspaceLeaf = existing ?? this.app.workspace.getRightLeaf(false)!;
    if (!existing) await leaf.setViewState({ type: ROOMS_VIEW, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  // ---- rooms in this vault ----

  private roomFolders(): Array<[string, string]> {
    return Object.entries(this.settings.mesh.workspace?.rooms ?? {})
      .filter(([, room]) => !room.hidden)
      .map(([roomId, room]) => [roomId, room.folder]);
  }

  /** Room folders' keys with the "/" after them, by folder (asked for every file of every pass: a few strings, kept). */
  private folderKeys = new Map<string, string>();

  /** The room whose folder holds a vault path (the innermost, if folders were ever nested), compared like the disk does. */
  private roomAt(path: string): string | null {
    const key = pathKey(path);
    let best: { roomId: string; length: number } | null = null;
    const rooms = this.settings.mesh.workspace?.rooms ?? {};
    // Asked for every file of every pass: no list of the rooms is made each time.
    for (const roomId in rooms) {
      const room = rooms[roomId]!;
      if (room.hidden) continue;
      let folderKey = this.folderKeys.get(room.folder);
      if (folderKey === undefined) this.folderKeys.set(room.folder, (folderKey = `${pathKey(room.folder)}/`));
      if (key.startsWith(folderKey) && (!best || room.folder.length > best.length)) best = { roomId, length: room.folder.length };
    }
    return best?.roomId ?? null;
  }

  /**
   * Wrap `obj[name]` while the plugin runs. At unload it is put back only if still ours: a wrapper another plugin added
   * after ours stays.
   */
  private patch<T extends object, K extends keyof T>(obj: T, name: K, wrap: (original: T[K]) => T[K]): void {
    const own = Object.prototype.hasOwnProperty.call(obj, name);
    const fn = obj[name];
    const wrapper = wrap((fn as unknown as (...args: unknown[]) => unknown).bind(obj) as T[K]);
    obj[name] = wrapper;
    this.register(() => {
      if (obj[name] !== wrapper) return;
      if (own) obj[name] = fn;
      else Reflect.deleteProperty(obj, name);
    });
  }

  /**
   * Attachments of a room's note go into the room. Hooked on the vault: Obsidian's paste and drop, its FileManager
   * method and Kanban's card paste all ask it for the path (the FileManager method alone is asked by none of them).
   */
  hookAttachments(): void {
    type Attachments = { getAvailablePathForAttachments?: (name: string, extension: string, file: TFile | null) => Promise<string> };
    const vault = this.app.vault as unknown as Attachments;
    if (typeof vault.getAvailablePathForAttachments !== "function") return;
    this.patch(vault, "getAvailablePathForAttachments", (original) => async (name: string, extension: string, file: TFile | null) => {
      const path = await original!(name, extension, file);
      const note = file?.path ?? this.app.workspace.getActiveFile()?.path;
      return note ? this.attachmentInRoom(path, extension ? `${name}.${extension}` : name, note) : path;
    });
  }

  /**
   * Where an attachment of `note` goes: `path` (Obsidian's choice) if that is in the note's room (or, for a note in no
   * room, in no room either), else next to the note: a note's picture never goes to a room it isn't in.
   */
  attachmentInRoom(path: string, filename: string, note: string): string {
    if (this.roomAt(path) === this.roomAt(note)) return path;
    const dir = note.includes("/") ? note.slice(0, note.lastIndexOf("/")) : "";
    const dot = filename.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [filename.slice(0, dot), filename.slice(dot)] : [filename, ""];
    const folder = dir ? this.app.vault.getAbstractFileByPath(dir) : this.app.vault.getRoot();
    const taken = new Set(folder instanceof TFolder ? folder.children.map((child) => pathKey(child.path)) : []);
    for (let i = 1; ; i++) {
      const candidate = `${dir ? `${dir}/` : ""}${stem}${i > 1 ? ` ${i}` : ""}${ext}`;
      if (!taken.has(pathKey(candidate)) && !this.app.vault.getAbstractFileByPath(candidate)) return candidate;
    }
  }

  /**
   * Where a note made by opening `linktext`, a link of `note` that leads nowhere yet, goes when Obsidian's choice
   * (`parent`) is outside the room `note` is in: next to `note`. Null (Obsidian's choice stays) for a note in no room or
   * in a room you may only read, and for a new note none of the note's links asked for.
   */
  linkedNoteFolder(parent: TFolder, note: string, linktext?: string): TFolder | null {
    if (!note || !linktext) return null;
    const target = getLinkpath(linktext);
    if (this.app.metadataCache.unresolvedLinks[note]?.[target] === undefined) return null;
    return this.folderInRoom(parent, note, target);
  }

  /**
   * Where Kanban's "New note from card" puts the note when the board is in a room you can edit and Obsidian's choice
   * (`parent`) is outside it: next to the board, as for a note made from a room note's link. Kanban asks with the board's
   * path alone, as Obsidian's own New note does with the open note, so the call is told apart by who asks: the first frame
   * of the stack outside vault-rooms (Obsidian names each plugin's code `plugin:<id>`). Only the immediate caller counts:
   * Kanban wraps Obsidian's command runner, so it shows up deeper in every command, New note included. A board you start
   * yourself (Kanban's new board) stays where Obsidian puts it. `stack` is for tests; the trace is taken only for a board.
   * shortcut: relies on Obsidian's plugin:<id> stack names and Kanban's id; if either changes, Obsidian's choice stays (the safe side)
   */
  cardNoteFolder(parent: TFolder, board: string, newFilePath?: string, stack?: string): TFolder | null {
    if (newFilePath || !board || this.app.metadataCache.getCache(board)?.frontmatter?.["kanban-plugin"] === undefined) return null;
    const caller = (stack ?? new Error().stack ?? "").split("\n").slice(1).find((frame) => !frame.includes("plugin:vault-rooms")) ?? "";
    if (!caller.includes("plugin:obsidian-kanban") || caller.includes("newKanban")) return null;
    return this.folderInRoom(parent, board);
  }

  /** `note`'s folder, when `note` is in a room you can edit and `parent` (Obsidian's choice for a new note called `name`) is outside that room. */
  private folderInRoom(parent: TFolder, note: string, name = "Untitled"): TFolder | null {
    const roomId = this.roomAt(note);
    if (!roomId || this.canWrite(note) === false) return null;
    if (this.roomAt(normalizePath(`${parent.path}/${name}.md`)) === roomId) return null;
    const folder = this.app.vault.getAbstractFileByPath(note.slice(0, note.lastIndexOf("/")));
    return folder instanceof TFolder ? folder : null;
  }

  /** Why a folder can't be (or become) a room's folder (see folderProblem), rooms shown here counted, but `exceptRoomIds`. */
  folderProblem(path: string, exceptRoomIds: string[] = []): string | null {
    return folderProblem(
      path,
      this.roomFolders()
        .filter(([roomId]) => !exceptRoomIds.includes(roomId))
        .map(([, folder]) => folder)
    );
  }

  /** A folder for a room shared with you: under the mount root, named after the room, clashing with nothing (or null). */
  private freeFolder(name: string): string | null {
    const root = this.mountRoot();
    if (!root) return null;
    const segment = folderName(name);
    const taken = new Map(this.app.vault.getAllLoadedFiles().map((file) => [pathKey(file.path), file]));
    for (let i = 1; i <= 200; i++) {
      const candidate = `${root}/${i === 1 ? segment : `${segment} ${i}`}`;
      const existing = taken.get(pathKey(candidate));
      if (existing && !(existing instanceof TFolder && existing.children.length === 0)) continue;
      if (this.folderProblem(candidate) === null) return candidate;
    }
    return null;
  }

  /** Rooms that found no usable folder: tried again when the folder for shared rooms changes. */
  private unplaced = new Set<string>();

  /** Try again to show rooms that couldn't get a folder (after the folder for shared rooms changed). */
  retryUnplaced(): void {
    const svc = this.service;
    for (const roomId of [...this.unplaced]) {
      this.unplaced.delete(roomId);
      const replica = svc?.replica(roomId);
      if (replica) void this.onReplica(roomId, replica);
    }
  }

  /**
   * For other plugins (e.g. a task board writing frontmatter): may this computer change the file at `path`? `false` inside a room you can
   * only read (a change there would be put back, your version kept as a local copy), `true` inside a room you can edit, `null` outside
   * rooms or while the room isn't loaded. Listen to `onChange` to hear when a role changes.
   */
  canWrite(path: string): boolean | null {
    const roomId = this.roomAt(path);
    const replica = roomId ? this.service?.replica(roomId) : null;
    return replica ? replica.canWrite() : null;
  }

  folderOf(roomId: string): string | null {
    const room = this.settings.mesh.workspace?.rooms[roomId];
    return room && !room.hidden ? room.folder : null;
  }

  /** Rooms of yours that aren't shown in this vault (their folder was deleted here). */
  hiddenRooms(): string[] {
    return Object.entries(this.settings.mesh.workspace?.rooms ?? {})
      .filter(([, room]) => room.hidden)
      .map(([roomId]) => roomId);
  }

  /** Show a hidden room again, in a fresh folder if its old one is gone or taken. */
  async showRoom(roomId: string): Promise<void> {
    const ws = this.settings.mesh.workspace;
    const room = ws?.rooms[roomId];
    const replica = this.service?.replica(roomId);
    if (!ws || !room || !replica) return;
    delete room.hidden;
    // Its folder back (restored from the trash, say): shown there again, matched with what it last synced. Taken by
    // something else, or no longer allowed: a fresh folder.
    const existing = this.app.vault.getAbstractFileByPath(room.folder);
    if (this.folderProblem(room.folder, [roomId]) !== null || (existing && !(existing instanceof TFolder))) delete ws.rooms[roomId];
    else if (!existing) await this.app.vault.createFolder(room.folder).catch(() => {});
    await this.persist();
    await this.onReplica(roomId, replica);
  }

  /** Share an existing folder as a new room. The folder is assigned before the room exists, so its files are shared from there. */
  async createRoom(folder: string, name: string, members: Record<string, Role> = {}): Promise<string> {
    const svc = this.service;
    const ws = this.settings.mesh.workspace;
    if (!svc || !ws) throw new Error("No workspace.");
    const path = normalizePath(folder);
    for (const [id, stopped] of this.stopping) {
      const previous = ws.rooms[id]?.folder;
      if (previous && (isWithin(path, previous) || isWithin(previous, path))) await stopped;
    }
    if (this.service !== svc || this.settings.mesh.workspace !== ws) throw new Error("No workspace.");
    const problem = this.folderProblem(path);
    if (problem) throw new Error(problem);
    const roomId = randomId("r");
    ws.rooms[roomId] = { folder: path };
    try {
      await this.saveSettings();
      return await svc.createRoom(cleanName(name), members, roomId);
    } catch (error) {
      delete ws.rooms[roomId];
      await this.persist();
      throw error;
    }
  }

  /** Rooms whose new folder is being made (see onReplica). */
  private placing = new Set<string>();
  /** The room folders are stopping (see stopFolders): no folder is shown until the service starts again. */
  private closing = false;

  private async onReplica(roomId: string, replica: RoomReplica | null): Promise<void> {
    const svc = this.service;
    const ws = this.settings.mesh.workspace;
    if (!svc || !ws) return;
    if (!replica) {
      // Access ended (or the room was deleted): stop syncing; the files stay on this computer.
      await this.unmount(roomId);
      // Back meanwhile (a room re-made after a race): show it again, nothing to tell.
      const again = svc.replica(roomId);
      if (again) return this.onReplica(roomId, again);
      // Keep the folder assignment: if access comes back, the room returns to the same folder.
      const folder = ws.rooms[roomId]?.folder;
      // Nothing to tell of a room left from here; a deleted room is said to be deleted, not taken away.
      const by = svc.membershipEndedBy(roomId);
      const why = svc.state.rooms[roomId]?.deleted
        ? `The room in "${folder}" was deleted.`
        : by !== undefined && svc.state.devices[by]?.user === svc.me.userId
          ? `You left the room in "${folder}" from another computer of yours.`
          : `You no longer have access to the room in "${folder}".`;
      if (folder && !ws.rooms[roomId]?.hidden && by !== svc.me.deviceId) new Notice(`${why} Its files stay on this computer but no longer sync.`, 10000);
      // A deleted room never comes back: its folder is free to be shared again.
      if (svc.state.rooms[roomId]?.deleted && ws.rooms[roomId]) {
        delete ws.rooms[roomId];
        await this.persist();
      }
      this.changed();
      return;
    }
    // The room's old folder, if it is still stopping, saves its state before the new one reads it.
    await this.stopping.get(roomId);
    // Being placed by another call: that call shows it, once its place is saved.
    if (this.folders.has(roomId) || this.placing.has(roomId) || ws.rooms[roomId]?.hidden) return;
    const assigned = !ws.rooms[roomId];
    if (assigned) {
      // Name the folder after the room, which needs the room key: wait for it rather than invent a name.
      const name = svc.roomName(roomId);
      if (!name) {
        this.pendingMounts.add(roomId);
        return;
      }
      this.pendingMounts.delete(roomId);
      const free = this.freeFolder(name);
      if (!free) {
        if (!this.unplaced.has(roomId)) new Notice(`"${name}" can't be shown: no usable folder for it was found. Choose another folder for rooms shared with you in the Vault Rooms settings.`, 12000);
        this.unplaced.add(roomId);
        return;
      }
      ws.rooms[roomId] = { folder: free };
      // Another call meanwhile mustn't show it before its place is saved, nor take its folder (made below) for one that
      // went (see folderGone).
      this.placing.add(roomId);
      try {
        await this.saveSettings();
      } catch (error) {
        // Not placed after all (the settings file in use a moment, say): placed again with the room's next news.
        delete ws.rooms[roomId];
        this.placing.delete(roomId);
        this.pendingMounts.add(roomId);
        console.debug(`Vault Rooms: settings: ${(error as Error).message}`);
        return;
      }
    }
    let folderPath = ws.rooms[roomId]!.folder;
    const problem = this.folderProblem(folderPath, [roomId]);
    if (problem) {
      this.placing.delete(roomId);
      new Notice(`A room can't be shown here: ${problem}`, 10000);
      return;
    }
    if (!(this.app.vault.getAbstractFileByPath(folderPath) instanceof TFolder)) {
      // Renamed outside Obsidian by case only (Windows): followed. Otherwise a folder the room had is gone (deleted, or
      // renamed outside Obsidian): the room isn't shown, rather than downloaded again next to the renamed copy.
      const spelled = assigned ? undefined : this.app.vault.getAllLoadedFiles().find((file) => file instanceof TFolder && pathKey(file.path) === pathKey(folderPath));
      if (spelled) {
        folderPath = ws.rooms[roomId]!.folder = spelled.path;
        await this.persist();
      } else if (!assigned) return this.folderGone(roomId);
      else await this.app.vault.createFolder(folderPath).catch(() => {});
    }
    this.placing.delete(roomId);
    // Shown meanwhile (by another call), or the folders are stopping (the service with them).
    if (this.folders.has(roomId) || this.closing) return;
    // This replica was let go of meanwhile: the room's new one, kept out while this call placed the room, is shown (by the
    // service running now, which a Try again meanwhile has replaced).
    const current = this.service?.replica(roomId) ?? null;
    if (current !== replica) return current ? this.onReplica(roomId, current) : undefined;
    const presence = new RoomPresence({
      workspaceId: ws.id,
      roomId,
      replica,
      me: svc.secrets.sign,
      publish: (env) => void svc.node.publish(env),
      userOf: (deviceId) => {
        const device = svc.state.devices[deviceId];
        const user = device ? svc.state.users[device.user] : undefined;
        return device && user ? { id: device.user, name: user.name } : null;
      }
    });
    this.presences.set(roomId, presence);
    const folder = new RoomFolder({
      folder: folderPath,
      replica,
      vault: new ObsidianVault(this.app),
      deviceName: svc.state.devices[svc.me.deviceId]?.name ?? this.defaultDeviceName(),
      isBound: (fileId) => this.editors.isBound(roomId, fileId),
      saveViews: async (path) => {
        const saves: Promise<void>[] = [];
        this.app.workspace.iterateAllLeaves((leaf) => {
          if (leaf.view instanceof TextFileView && leaf.view.file?.path === path) saves.push(leaf.view.save().catch(() => {}));
        });
        await Promise.all(saves);
      },
      inOtherRoom: (path) => this.roomAt(path) !== roomId,
      folderGone: () => void this.folderGone(roomId),
      heldBackChanged: () => {
        this.syncEditorsSoon();
        this.changed();
      },
      passed: () => {
        if (this.editorsWaiting) this.syncEditorsSoon();
      },
      healthChanged: () => this.changed(),
      loadState: () => svc.disk.loadRoomState<RoomFolderState>(roomId),
      saveState: (state) => svc.disk.saveRoomState(roomId, state),
      saveStateChanges: (changes) => svc.disk.appendRoomChanges(roomId, changes),
      confirmDeletions: (count) =>
        confirmAction(
          this.app,
          "Delete files for everyone?",
          `${count} files were deleted from "${folderPath}" on this computer.\n\nIf you meant to delete them, they are deleted for everyone in the room (on the other computers they go to the trash). If not (moving or deleting the whole folder outside Obsidian, say), choose Cancel: they come back here, and nothing changes for anyone.`,
          "Delete for everyone"
        ),
      loadSaves: () => svc.disk.loadRoomState(roomId, ".saves"),
      saveSaves: (saves) => svc.disk.saveRoomState(roomId, saves, ".saves"),
      notify: (message) => new Notice(message, 8000),
      log: (message) => console.debug(`Vault Rooms: ${message}`)
    });
    this.folders.set(roomId, folder);
    await folder.start();
    this.syncEditors();
    this.changed();
  }

  /** How a room's folder is syncing here (see RoomFolder.health), or null when it isn't shown here. */
  roomHealth(roomId: string): RoomHealth | null {
    return this.folders.get(roomId)?.health() ?? null;
  }

  /** Try a room's folder again now: what failed, or (if it doesn't sync at all) the whole folder, shown anew. */
  async retryRoom(roomId: string): Promise<void> {
    const folder = this.folders.get(roomId);
    if (!folder?.health().stopped) return folder?.retryNow();
    await this.unmount(roomId);
    const replica = this.service?.replica(roomId);
    if (replica) await this.onReplica(roomId, replica);
  }

  /** Room folders still stopping: a room shown again waits for its old folder to finish (see onReplica). */
  private stopping = new Map<string, Promise<void>>();

  private async unmount(roomId: string): Promise<void> {
    this.editors.unbindRoom(roomId);
    const folder = this.folders.get(roomId);
    this.folders.delete(roomId);
    this.presences.get(roomId)?.destroy();
    this.presences.delete(roomId);
    if (!folder) return;
    const stopped = folder.stop();
    this.stopping.set(roomId, stopped);
    await stopped;
    if (this.stopping.get(roomId) === stopped) this.stopping.delete(roomId);
  }

  /** The room's folder was deleted on this computer: that hides the room here; nothing is deleted for anyone else. */
  private async folderGone(roomId: string): Promise<void> {
    const room = this.settings.mesh.workspace?.rooms[roomId];
    if (!room || room.hidden) return;
    await this.unmount(roomId);
    room.hidden = true;
    await this.persist();
    const name = this.service?.roomName(roomId) ?? room.folder;
    new Notice(`The folder of "${name}" is gone from this vault (deleted, or renamed outside Obsidian). The room stays shared with the others; it just isn't shown in this vault any more. You can show it again from the Vault Rooms panel.`, 12000);
    this.changed();
  }

  /** A room this device created didn't survive a conflict: free its folder. */
  private async forgetFolder(roomId: string): Promise<void> {
    const ws = this.settings.mesh.workspace;
    if (!ws?.rooms[roomId] || this.service?.state.rooms[roomId]) return;
    await this.unmount(roomId);
    delete ws.rooms[roomId];
    await this.persist();
    this.changed();
  }

  private retryPendingMounts(): void {
    const svc = this.service;
    for (const roomId of [...this.pendingMounts]) {
      const replica = svc?.replica(roomId);
      if (!replica) this.pendingMounts.delete(roomId);
      else if (svc!.roomName(roomId)) void this.onReplica(roomId, replica);
    }
  }

  private folderFor(path: string): { roomId: string; folder: RoomFolder } | null {
    const roomId = this.roomAt(path);
    const folder = roomId ? this.folders.get(roomId) : undefined;
    return roomId && folder && !this.pausedFolders.has(roomId) ? { roomId, folder } : null;
  }

  private onVaultWrite(file: TAbstractFile): void {
    if (file instanceof TFile) void this.folderFor(file.path)?.folder.onLocalWrite(file.path);
  }

  private onVaultDelete(file: TAbstractFile): void {
    if (file instanceof TFile) return void this.folderFor(file.path)?.folder.onLocalDelete(file.path);
    for (const [roomId, folder] of this.roomFolders()) if (isWithin(folder, file.path)) void this.folderGone(roomId);
  }

  private onVaultRename(file: TAbstractFile, oldPath: string): void {
    if (file instanceof TFolder) return void this.onFolderRename(file.path, oldPath);
    // Part of a whole room folder being moved (its folder isn't where it was): the folder's own event decides.
    const fromRoom = this.roomAt(oldPath);
    if (fromRoom && !(this.app.vault.getAbstractFileByPath(this.folderOf(fromRoom)!) instanceof TFolder)) return;
    const from = this.folderFor(oldPath);
    const to = this.folderFor(file.path);
    if (from && to && from.roomId === to.roomId) return void from.folder.onLocalRename(oldPath, file.path);
    // Between rooms, or in or out of one: a deletion in one and a new file in the other.
    if (from) void from.folder.onLocalDelete(oldPath);
    if (to) void to.folder.onLocalWrite(file.path);
    this.syncEditors();
  }

  /**
   * A folder was renamed or moved. A room's folder (or one holding room folders) is followed, ignoring the per-file
   * events the move produces; a move that would put one room inside another, or a room's folder somewhere it can't
   * be shared, is undone.
   */
  private async onFolderRename(newPath: string, oldPath: string): Promise<void> {
    const ws = this.settings.mesh.workspace;
    if (!ws) return;
    const moved = Object.entries(ws.rooms).filter(([, room]) => !room.hidden && isWithin(room.folder, oldPath));
    if (moved.length === 0) return;
    const problem = moved.map(([, room]) => this.folderProblem(newPath + room.folder.slice(oldPath.length), moved.map(([id]) => id))).find((p) => p !== null);
    if (problem) {
      new Notice(`That move was undone: ${problem}`, 10000);
      const folder = this.app.vault.getAbstractFileByPath(newPath);
      if (folder) await this.app.fileManager.renameFile(folder, oldPath).catch(() => {});
      return;
    }
    // Followed at once, before stopping (which can take seconds): a second move meanwhile then finds the room.
    for (const [roomId, room] of moved) {
      this.pausedFolders.add(roomId);
      this.folders.get(roomId)?.folderMoved();
      room.folder = newPath + room.folder.slice(oldPath.length);
    }
    // Held a moment by another program: the move still goes on (the settings here have it), saved again until saved.
    await this.persist();
    for (const [roomId] of moved) {
      const replica = this.service?.replica(roomId);
      await this.unmount(roomId);
      // Let the file events of the move pass before watching again.
      window.setTimeout(() => {
        this.pausedFolders.delete(roomId);
        if (replica) void this.onReplica(roomId, replica);
      }, 800);
    }
  }

  /**
   * An editor's change couldn't be shared. In a room you may only read, the note goes back to the shared version.
   * Otherwise (too large, the room's storage full) the editor keeps its text and stops co-editing: the note's file is
   * then handled like any change that can't be shared (kept, never overwritten).
   */
  private onLocalRefused(roomId: string, docId: string, code: string): void {
    // Called from inside the editor's own update: act once it is over.
    window.setTimeout(() => this.handleRefused(roomId, docId, code), 0);
  }

  private handleRefused(roomId: string, docId: string, code: string): void {
    const replica = this.service?.replica(roomId);
    if (!replica) return;
    if (code === "read_only") {
      replica.reload(docId);
      this.folders.get(roomId)?.remoteChanged(docId);
      return this.syncEditorsSoon();
    }
    // The file list isn't a note to hold back: reloaded, entries that waited for the key are taken in again by a pass.
    if (docId !== INDEX_DOC) this.folders.get(roomId)?.holdBackNote(docId);
    this.editors.unbindNote(roomId, docId);
    replica.reload(docId);
    this.syncEditorsSoon();
    new Notice("That change couldn't be shared (the note may be too large, or the room's storage is full). The note stays as it is on this computer.", 10000);
  }

  // ---- editors ----

  private bindTarget(path: string): BindTarget | null {
    const hit = this.folderFor(path);
    const replica = hit ? this.service?.replica(hit.roomId) : null;
    const presence = hit ? this.presences.get(hit.roomId) : null;
    if (!hit || !replica || !presence) return null;
    const fileId = hit.folder.noteIdAt(path);
    if (!fileId) return null;
    return {
      roomId: hit.roomId,
      fileId,
      ytext: replica.noteDoc(fileId).getText("content"),
      presence,
      readOnly: !replica.canWrite(),
      fromShared: (hash) => hit.folder.fromShared(fileId, hash),
      complete: replica.isComplete(fileId)
    };
  }

  private syncTimer: number | null = null;

  /** Coalesce sync requests (editors get new states in bursts while Obsidian opens files). */
  syncEditorsSoon(delayMs = 30): void {
    if (this.syncTimer !== null) return;
    this.syncTimer = window.setTimeout(() => {
      this.syncTimer = null;
      this.syncEditors();
    }, delayMs);
  }

  private syncing = false;
  /** An editor showing a room's note isn't bound yet: try again after the room folder's next pass. */
  private editorsWaiting = false;

  /** Bind every open editor of a room's note; an editor not bound yet is compared with its file's text first. */
  syncEditors(): void {
    if (this.syncing) return this.syncEditorsSoon();
    this.syncing = true;
    void this.collectEditors()
      .then((open) => {
        this.editors.sync(open);
        this.editorsWaiting = open.some(({ path, view }) => this.folderFor(path) !== null && this.editors.needsBinding(view));
      })
      .finally(() => (this.syncing = false));
  }

  private async collectEditors(): Promise<Array<{ path: string; view: EditorView; disk: string | null }>> {
    const open: Array<{ path: string; view: EditorView; disk: string | null }> = [];
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file) continue;
      // Only a tab in editing view: in reading view Obsidian doesn't load a change on disk (a box ticked there, another plugin's
      // write) into the editor behind it, so that editor can't stand for the note. The file is the note then, as for a closed
      // one, and the editor is bound again when the tab goes back to editing (a layout change).
      if (view.getMode() !== "source") continue;
      const cm = (view.editor as unknown as { cm?: EditorView }).cm;
      if (!cm) continue;
      const needsDisk = this.editors.needsBinding(cm) && this.folderFor(view.file.path) !== null;
      const disk = needsDisk ? await this.app.vault.cachedRead(view.file).then(normalizeNote, () => null) : null;
      open.push({ path: view.file.path, view: cm, disk });
    }
    return open;
  }
}
