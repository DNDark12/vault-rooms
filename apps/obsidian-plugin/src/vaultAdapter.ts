import { normalizePath } from "obsidian";
import { isValidUtf8, portablePathKey } from "@vault-rooms/protocol";
import { bytesToArrayBuffer } from "./syncClient.js";
import type { Plugin, TAbstractFile, TFile, TFolder } from "obsidian";
import type { FileContent, VaultAdapter, VaultChangeEvent } from "./syncClient.js";
import { isFile, isFolder, listContents, listFiles } from "./vaultTraversal.js";

/** The paths that everything in a renamed folder had before, whether or not Obsidian has updated them yet. */
function contentsBefore(folder: TFolder, oldPath: string): string[] {
  return listContents(folder).map(({ path }) =>
    !path.startsWith(`${oldPath}/`) && path.startsWith(`${folder.path}/`) ? `${oldPath}${path.slice(folder.path.length)}` : path);
}

export class ObsidianVaultAdapter implements VaultAdapter {
  private readonly recoveryRenames = new WeakMap<TFile, { from: string; to: string }>();

  constructor(private readonly plugin: Plugin) {}

  private get app() {
    return this.plugin.app;
  }

  async read(path: string): Promise<string> {
    const file = this.getFile(normalizePath(path));
    return this.app.vault.read(file);
  }

  async write(path: string, content: string): Promise<void> {
    const normalized = normalizePath(path);
    const existing = this.resolvePath(normalized);
    if (existing && isFile(existing)) {
      // Vault.process() (not modify()) for writes that can land on a file the user currently has
      // open: process() reads the file fresh and applies the returned content atomically, so it
      // can't clobber an in-progress editor save the way a plain modify() with pre-read content
      // could. It still fires the same "modify" vault event modify() does, so this doesn't change
      // any of syncClient.ts's dirty/version bookkeeping - see applyRemoteChange()/
      // applyRemoteDelete(), which already update room.files synchronously right after this write
      // resolves, independent of when/whether the resulting "modify" event has fired yet.
      await this.app.vault.process(existing, () => content);
      return;
    }
    await this.app.vault.create(await this.ensureFolder(normalized), content);
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    return this.app.vault.readBinary(this.getFile(normalizePath(path)));
  }

  async writeTextIfUnchanged(path: string, expected: string, replacement: string): Promise<boolean> {
    const file = this.resolvePath(normalizePath(path));
    if (!file || !isFile(file)) return false;
    let applied = false;
    await this.app.vault.process(file, current => {
      applied = current === expected;
      return applied ? replacement : current;
    });
    return applied;
  }

  async writeBinaryIfUnchanged(path: string, expected: Uint8Array, replacement: Uint8Array): Promise<boolean> {
    const file = this.resolvePath(normalizePath(path));
    // Binary files have no process(), so this looks at the file right before it is written.
    if (!file || !isFile(file) || Buffer.compare(new Uint8Array(await this.app.vault.readBinary(file)), expected) !== 0) return false;
    await this.app.vault.modifyBinary(file, bytesToArrayBuffer(replacement));
    return true;
  }

  async trashRecoveredFile(path: string): Promise<void> {
    const file = this.resolvePath(normalizePath(path));
    if (file && isFile(file)) await this.app.fileManager.trashFile(file);
  }

  async readStrictUtf8(path: string): Promise<string> {
    const file = this.getFile(normalizePath(path));
    if (!isValidUtf8(new Uint8Array(await this.app.vault.readBinary(file)))) {
      throw Object.assign(new Error("This file isn't UTF-8 text, so syncing it would damage it."), { code: "VALIDATION_ERROR" });
    }
    return this.app.vault.read(file);
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    const normalized = normalizePath(path);
    const existing = this.resolvePath(normalized);
    if (existing && isFile(existing)) {
      await this.app.vault.modifyBinary(existing, data);
      return;
    }
    await this.app.vault.createBinary(await this.ensureFolder(normalized), data);
  }

  async rename(oldPath: string, newPath: string, isCurrent?: () => boolean): Promise<boolean> {
    const normalizedOld = normalizePath(oldPath);
    const normalizedNew = normalizePath(newPath);
    const existing = this.resolvePath(normalizedOld);
    if (!existing) {
      return false;
    }
    const startPath = existing.path;
    // Obsidian throws "Destination file already exists!" rather than reporting it, and that rejection
    // used to propagate all the way out of a remote-rename apply as an uncaught error. Treat an
    // already-occupied destination as nothing-to-do: the local vault, not this move, decides what
    // lives at that path, and the room's next reconciliation settles any real divergence.
    const destination = this.resolvePath(normalizedNew);
    if (destination && destination !== existing) {
      return false;
    }
    const destinationPath = await this.ensureFolder(normalizedNew);
    // The user can have renamed the file meanwhile, and another one can have its name.
    if (existing.path !== startPath || isCurrent?.() === false) return false;
    if (existing.path === destinationPath) return true;
    // FileManager.renameFile (not Vault#rename) so backlinks get updated the same way they would
    // for a user-driven rename in Obsidian's own UI - this is applying someone else's rename, not
    // a raw file-system move.
    await this.app.fileManager.renameFile(existing, destinationPath);
    return true;
  }

  async recoverFile(path: string, conflictCopyPath: string, replacement?: FileContent): Promise<void> {
    const normalized = normalizePath(path);
    const existing = this.resolvePath(normalized);
    const originalPath = existing?.path;
    if (existing) {
      if (!isFile(existing)) throw new Error(`Not a file: ${path}`);
      // Move the live TFile, including edits arriving after the initial copy, without rewriting
      // backlinks. Editors saving that TFile now save into the preserved local copy.
      await this.renameForRecovery(existing, await this.ensureFolder(normalizePath(conflictCopyPath)));
    }
    if (replacement) {
      try {
        const destination = await this.ensureFolder(normalized);
        // create() refuses an occupied path. Never modify a file recreated after the move.
        if ("bytes" in replacement) {
          await this.app.vault.createBinary(destination, bytesToArrayBuffer(replacement.bytes));
        } else {
          await this.app.vault.create(destination, replacement.text);
        }
      } catch (error) {
        // Without a replacement the move looks like a local delete, which would then be sent to the relay.
        if (existing && originalPath && !this.resolvePath(normalized)) {
          await this.renameForRecovery(existing, originalPath).catch((moveError: unknown) => {
            console.error(`Vault Rooms: could not move "${conflictCopyPath}" back to "${originalPath}"`, moveError);
          });
        }
        throw error;
      }
    } else if (this.resolvePath(normalized)) {
      throw new Error(`A local file was recreated during recovery: ${path}`);
    }
  }

  private async renameForRecovery(file: TFile, to: string): Promise<void> {
    const move = { from: file.path, to };
    this.recoveryRenames.set(file, move);
    try {
      await this.app.vault.rename(file, to);
    } finally {
      if (this.recoveryRenames.get(file) === move) this.recoveryRenames.delete(file);
    }
  }

  async renameExact(oldPath: string, newPath: string): Promise<() => Promise<void>> {
    const original = normalizePath(oldPath);
    const existing = this.app.vault.getAbstractFileByPath(original);
    if (!existing) throw new Error(`Exact local path not found: ${oldPath}`);
    if (this.resolvePath(normalizePath(newPath))) throw new Error(`Destination already exists: ${newPath}`);
    const destination = await this.ensureFolder(normalizePath(newPath));
    await this.app.fileManager.renameFile(existing, destination);
    return async () => {
      const vault = this.app.vault;
      if (vault.getAbstractFileByPath(destination) !== existing || vault.getAbstractFileByPath(original)) {
        throw new Error(`The local paths changed while restoring "${original}".`);
      }
      // Undoing a repair must allow the original exact spelling beside its alias.
      await this.app.fileManager.renameFile(existing, original);
    };
  }

  pathCollisions(prefix: string): Array<{ key: string; paths: string[] }> {
    const root = this.resolvePath(normalizePath(prefix));
    if (!root || !isFolder(root)) return [];
    const groups: Array<{ key: string; paths: string[] }> = [];
    const visit = (folder: typeof root): void => {
      const children = new Map<string, TAbstractFile[]>();
      for (const child of folder.children) {
        const name = child.path.slice(child.path.lastIndexOf("/") + 1);
        if (name.startsWith(".")) continue;
        const key = portablePathKey(name);
        const siblings = children.get(key) ?? [];
        siblings.push(child);
        children.set(key, siblings);
      }
      for (const siblings of children.values()) {
        if (siblings.length > 1) {
          const paths = siblings.map(child => child.path.slice(root.path ? root.path.length + 1 : 0));
          groups.push({ key: portablePathKey(paths[0]!), paths });
        } else if (siblings[0] && isFolder(siblings[0])) {
          visit(siblings[0]);
        }
      }
    };
    visit(root);
    return groups;
  }

  isFolderExact(path: string): boolean {
    const existing = this.app.vault.getAbstractFileByPath(normalizePath(path));
    return Boolean(existing && isFolder(existing));
  }

  async delete(path: string): Promise<void> {
    const existing = this.resolvePath(normalizePath(path));
    if (existing) {
      await this.app.fileManager.trashFile(existing);
    }
  }

  async exists(path: string): Promise<boolean> {
    return this.resolvePath(normalizePath(path)) !== null;
  }

  fileCreationTime(path: string): number | undefined {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
    const time = file && isFile(file) ? file.stat?.ctime : undefined;
    return time && Number.isFinite(time) && time > 0 ? time : undefined;
  }

  async list(prefix: string): Promise<string[]> {
    const normalizedPrefix = normalizePath(prefix).replace(/\/+$/, "");
    const root = this.resolvePath(normalizedPrefix);
    if (!root) {
      return [];
    }
    return listFiles(root).map((file) => file.path);
  }

  onChange(cb: (event: VaultChangeEvent) => void): () => void {
    const vault = this.app.vault;
    const refs = [
      // A new folder has nothing to share until there is a file in it.
      vault.on("create", (file) => { if (!isFolder(file)) cb({ type: "create", path: file.path }); }),
      vault.on("modify", (file) => cb({ type: "modify", path: file.path })),
      vault.on("delete", (file) => cb({ type: "delete", path: file.path })),
      // A renamed folder is reported first, then everything inside it, each with its own old and new path. The
      // contents still have their old paths when the folder is reported (Obsidian 1.15.1).
      vault.on("rename", (file, oldPath) => {
        const move = isFile(file) ? this.recoveryRenames.get(file) : undefined;
        if (move?.from === oldPath && move.to === file.path) return;
        cb({ type: "rename", path: file.path, oldPath, ...(isFolder(file) && { contents: contentsBefore(file, oldPath) }) });
      })
    ];
    // registerEvent() is still the safety net for plugin unload; offref() below additionally lets
    // a specific registration (e.g. one room's watcher) be torn down early, on unmount, instead
    // of only ever being cleaned up when the whole plugin unloads.
    for (const ref of refs) {
      this.plugin.registerEvent(ref);
    }
    return () => {
      for (const ref of refs) {
        vault.offref(ref);
      }
    };
  }

  private getFile(path: string): TFile {
    const file = this.resolvePath(path);
    if (!file || !isFile(file)) {
      throw new Error(`File not found: ${path}`);
    }
    return file;
  }

  /** Obsidian's path cache is exact even on insensitive filesystems. Walk only the requested
   * ancestors so aliases resolve without enumerating the vault or selecting an ambiguous child. */
  private resolvePath(path: string): TAbstractFile | null {
    let current: TAbstractFile = this.app.vault.getRoot();
    for (const segment of path.split("/").filter(Boolean)) {
      if (!isFolder(current)) return null;
      const children = current.children.filter((child) => portablePathKey(child.path.slice(child.path.lastIndexOf("/") + 1)) === portablePathKey(segment));
      if (children.length > 1) {
        throw Object.assign(new Error(`Local path has a collision: ${path}`), { code: "PATH_COLLISION" });
      }
      if (!children[0]) return null;
      current = children[0];
    }
    return current;
  }

  /** Returns the requested filename under the actual spelling of its parent folders. */
  private async ensureFolder(path: string): Promise<string> {
    const segments = path.split("/");
    const filename = segments.pop()!;
    let parent = "";
    for (const segment of segments) {
      const requested = parent ? `${parent}/${segment}` : segment;
      const folder = this.resolvePath(requested);
      if (folder) {
        if (!isFolder(folder)) throw new Error(`Not a folder: ${requested}`);
        parent = folder.path;
      } else {
        const created = await this.app.vault.createFolder(requested);
        parent = created.path;
      }
    }
    return parent ? `${parent}/${filename}` : filename;
  }
}
