// A stand-in for Obsidian that follows its documented behaviour more closely than test/obsidianMock.ts: a tree of
// TFile/TFolder objects that keep their identity over a rename, events fired by every write (the plugin's too),
// rename and create that refuse an existing name, folder renames that report the folder and then each child.
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { mergeTexts } from "../../src/crdtReconcile.js";

type Listener = { event: string; callback: (...args: any[]) => unknown };
class Events {
  listeners: Listener[] = [];
  on(event: string, callback: (...args: any[]) => unknown): Listener {
    const ref = { event, callback };
    this.listeners.push(ref);
    return ref;
  }
  offref(ref: Listener): void {
    this.listeners = this.listeners.filter((candidate) => candidate !== ref);
  }
  trigger(event: string, ...args: unknown[]): void {
    for (const listener of [...this.listeners]) {
      if (listener.event !== event) continue;
      try { listener.callback(...args); } catch (error) { console.error("listener failed", error); }
    }
  }
}

export class TAbstractFile {
  parent: TFolder | null = null;
  constructor(public path: string) {}
  get name(): string { return this.path.slice(this.path.lastIndexOf("/") + 1); }
}
let previousFileCreation = 0;
export class TFile extends TAbstractFile {
  readonly stat = { ctime: previousFileCreation = Math.max(Date.now(), previousFileCreation + 1) };
  data: Uint8Array = new Uint8Array();
  get extension(): string { const n = this.name; return n.includes(".") ? n.split(".").pop()! : ""; }
}
export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
}
// `"extension" in file` has to be true for files only.
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
/** How long a read or write takes, in milliseconds. A real disk needs some; 0 answers at the next turn. */
export const disk = { ms: 0 };
const tick = () => new Promise<void>((resolve) => { if (disk.ms > 0) setTimeout(resolve, disk.ms); else setImmediate(resolve); });

export class Vault extends Events {
  configDir = ".obsidian";
  root = new TFolder("");
  caseInsensitive = false;
  /** Paths whose next writes fail. */
  failWrites = new Set<string>();
  dead = false;
  /** What the plugin has moved to the trash. */
  trash: string[] = [];
  adapter = new DataAdapterFake();
  trace: ((line: string) => void) | undefined;
  log = { push: (line: string) => { const path = line.slice(line.indexOf(' ') + 1); this.trace?.(`${line} = ${JSON.stringify(this.text(path) ?? null)}${line.includes('(conflict') ? `  <${(new Error().stack ?? '').split('\n').slice(3, 14).map((frame) => /at (?:async )?(?:Object\.|Function\.)?([\w.]+) /.exec(frame)?.[1] ?? '').filter((name) => name && !name.startsWith('Vault.') && !name.includes('Adapter')).join(' < ')}>` : ''}`); } };
  getRoot(): TFolder { return this.root; }
  all(folder: TFolder = this.root): TAbstractFile[] {
    return folder.children.flatMap((child) => child instanceof TFolder ? [child, ...this.all(child)] : [child]);
  }
  getAbstractFileByPath(path: string): TAbstractFile | null {
    if (path === "" || path === "/") return this.root;
    return this.all().find((file) => file.path === path) ?? null;
  }
  private taken(path: string, except?: TAbstractFile): boolean {
    const same = (a: string, b: string) => this.caseInsensitive ? a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase() : a === b;
    return this.all().some((file) => file !== except && same(file.path, path));
  }
  private parentOf(path: string): TFolder {
    const slash = path.lastIndexOf("/");
    const parent = slash < 0 ? this.root : this.getAbstractFileByPath(path.slice(0, slash));
    if (!(parent instanceof TFolder)) throw new Error(`ENOENT: no such folder for ${path}`);
    return parent;
  }
  private fail(path: string): Promise<void> | void {
    if (this.dead) return new Promise<void>(() => undefined);
    if (this.failWrites.has(path)) throw new Error(`EBUSY: ${path}`);
  }
  async createFolder(path: string): Promise<TFolder> {
    if (this.taken(path)) throw new Error("Folder already exists.");
    const folder = new TFolder(path);
    folder.parent = this.parentOf(path);
    folder.parent.children.push(folder);
    this.trigger("create", folder);
    return folder;
  }
  async create(path: string, text: string): Promise<TFile> { return this.createBinary(path, encode(text)); }
  async createBinary(path: string, data: ArrayBuffer | Uint8Array): Promise<TFile> {
    await tick();
    await this.fail(path);
    if (this.taken(path)) throw new Error("File already exists.");
    const file = new TFile(path);
    file.data = new Uint8Array(data).slice();
    file.parent = this.parentOf(path);
    file.parent.children.push(file);
    this.log.push(`create ${path}`);
    this.trigger("create", file);
    return file;
  }
  private assertThere(file: TAbstractFile): void {
    if (this.getAbstractFileByPath(file.path) !== file) throw new Error(`ENOENT: ${file.path}`);
  }
  async read(file: TFile): Promise<string> { await tick(); this.assertThere(file); return decode(file.data); }
  async cachedRead(file: TFile): Promise<string> { return this.read(file); }
  async readBinary(file: TFile): Promise<ArrayBuffer> { await tick(); this.assertThere(file); return file.data.slice().buffer as ArrayBuffer; }
  async modify(file: TFile, text: string): Promise<void> { return this.modifyBinary(file, encode(text)); }
  async modifyBinary(file: TFile, data: ArrayBuffer | Uint8Array): Promise<void> {
    await tick();
    await this.fail(file.path);
    this.assertThere(file);
    file.data = new Uint8Array(data).slice();
    this.log.push(`modify ${file.path}`);
    this.trigger("modify", file);
  }
  async process(file: TFile, change: (text: string) => string): Promise<string> {
    await tick();
    await this.fail(file.path);
    this.assertThere(file);
    const before = decode(file.data);
    const after = change(before);
    if (after !== before) {
      file.data = encode(after);
      this.log.push(`process ${file.path}`);
      this.trigger("modify", file);
    }
    return after;
  }
  async rename(file: TAbstractFile, newPath: string): Promise<void> {
    await tick();
    await this.fail(file.path);
    this.assertThere(file);
    if (this.taken(newPath, file)) throw new Error("Destination file already exists!");
    const oldPath = file.path;
    if (oldPath === newPath) return;
    const parent = this.parentOf(newPath);
    file.parent!.children = file.parent!.children.filter((child) => child !== file);
    file.path = newPath;
    file.parent = parent;
    parent.children.push(file);
    this.log.push(`rename ${oldPath} -> ${newPath}`);
    if (file instanceof TFolder) {
      const inside = this.all(file);
      this.trigger("rename", file, oldPath);
      for (const child of inside) {
        const before = child.path;
        child.path = `${newPath}${before.slice(oldPath.length)}`;
        this.trigger("rename", child, before);
      }
    } else this.trigger("rename", file, oldPath);
  }
  async delete(file: TAbstractFile): Promise<void> {
    await tick();
    if (this.dead) return new Promise<void>(() => undefined);
    this.assertThere(file);
    const inside = file instanceof TFolder ? this.all(file).reverse() : [];
    for (const child of [...inside, file]) {
      child.parent!.children = child.parent!.children.filter((candidate) => candidate !== child);
      this.log.push(`delete ${child.path}`);
      this.trigger("delete", child);
    }
  }
  text(path: string): string | undefined {
    const file = this.getAbstractFileByPath(path);
    return file instanceof TFile ? decode(file.data) : undefined;
  }
  texts(): Record<string, string> {
    return Object.fromEntries(this.all().flatMap((file) => file instanceof TFile ? [[file.path, decode(file.data)]] : []));
  }
  /** What is on the disk now, for a new run of the app. */
  clone(): Vault {
    const copy = new Vault();
    copy.caseInsensitive = this.caseInsensitive; copy.trace = this.trace; copy.trash = this.trash;
    const add = (from: TFolder, to: TFolder) => {
      for (const child of from.children) {
        const twin = child instanceof TFolder ? new TFolder(child.path) : new TFile(child.path);
        twin.parent = to;
        to.children.push(twin);
        if (child instanceof TFile) {
          (twin as TFile).data = child.data.slice();
          (twin as TFile).stat.ctime = child.stat.ctime;
        } else add(child as TFolder, twin as TFolder);
      }
    };
    add(this.root, copy.root);
    copy.adapter.store = new Map([...this.adapter.store].map(([path, data]) => [path, data.slice(0)]));
    return copy;
  }
}

/** Obsidian's adapter: rename refuses an existing target. */
export class DataAdapterFake {
  store = new Map<string, ArrayBuffer>();
  dead = false;
  private check(): Promise<void> | void { if (this.dead) return new Promise<void>(() => undefined); }
  async exists(path: string): Promise<boolean> { await tick(); return this.store.has(path) || [...this.store.keys()].some((key) => key.startsWith(`${path}/`)); }
  async readBinary(path: string): Promise<ArrayBuffer> { await tick(); const data = this.store.get(path); if (!data) throw new Error(`ENOENT ${path}`); return data.slice(0); }
  async writeBinary(path: string, data: ArrayBuffer): Promise<void> { await tick(); await this.check(); this.store.set(path, data.slice(0)); }
  async read(path: string): Promise<string> { return decode(new Uint8Array(await this.readBinary(path))); }
  async write(path: string, text: string): Promise<void> { return this.writeBinary(path, encode(text).slice().buffer as ArrayBuffer); }
  async mkdir(): Promise<void> {}
  async remove(path: string): Promise<void> { await tick(); await this.check(); if (!this.store.delete(path)) throw new Error(`ENOENT ${path}`); }
  async rename(from: string, to: string): Promise<void> {
    await tick(); await this.check();
    const data = this.store.get(from);
    if (!data) throw new Error(`ENOENT ${from}`);
    if (this.store.has(to)) throw new Error("Destination file already exists!");
    this.store.set(to, data); this.store.delete(from);
  }
  async rmdir(): Promise<void> {}
  async list(path: string): Promise<{ files: string[]; folders: string[] }> { await tick(); return { files: [...this.store.keys()].filter((key) => key.startsWith(`${path}/`)), folders: [] }; }
}

export class Component {
  registered: { source: Events; ref: Listener }[] = [];
  registerEvent(_ref: unknown): void {}
  register(): void {}
  registerInterval(): void {}
  registerDomEvent(): void {}
}

/** One tab with a note in the editor. Saves two seconds after an edit and when it closes, and takes in what other
 *  programs write, as TextFileView does. */
export class MarkdownView {
  editor: { cm: EditorView };
  dirty = false;
  lastSaved: string;
  closed = false;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private modified: Listener;
  constructor(readonly app: App, public file: TFile, text: string) {
    this.lastSaved = text;
    const state = EditorState.create({ doc: text, extensions: [
      app.editorExtensions as Extension[],
      EditorView.updateListener.of((update) => { if (update.docChanged && !this.loading) this.requestSave(); })
    ] });
    this.editor = { cm: new EditorView({ state, parent: document.body }) };
    this.modified = app.vault.on("modify", (file) => { if (file === this.file) void this.load(); });
  }
  private loading = false;
  private saving = false;
  text(): string { return this.editor.cm.state.doc.toString(); }
  private requestSave(): void {
    this.dirty = true;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save().catch(() => undefined), 2_000);
  }
  async save(): Promise<void> {
    clearTimeout(this.saveTimer);
    if (!this.dirty) return;
    const text = this.text();
    this.dirty = false;
    this.lastSaved = text;
    this.saving = true;
    try { await this.app.vault.modify(this.file, text); } finally { this.saving = false; }
  }
  private async load(): Promise<void> {
    if (this.closed || this.saving) return;
    const text = decode(this.file.data);
    if (text === this.lastSaved) return;
    const shown = this.text();
    // An editor with changes merges them in, line by line; one without shows the file.
    const next = this.dirty && shown !== text ? idealMerge(this.lastSaved, shown, text) : text;
    this.lastSaved = text;
    if (next !== shown) {
      let start = 0;
      while (start < Math.min(next.length, shown.length) && next[start] === shown[start]) start++;
      let end = 0;
      while (end < Math.min(next.length, shown.length) - start && next[next.length - 1 - end] === shown[shown.length - 1 - end]) end++;
      this.loading = !this.dirty;
      try { this.editor.cm.dispatch({ changes: { from: start, to: shown.length - end, insert: next.slice(start, next.length - end) } }); }
      finally { this.loading = false; }
    }
  }
  async close(): Promise<void> {
    if (this.closed) return;
    const saving = this.save().catch(() => undefined);
    this.closed = true;
    this.app.vault.offref(this.modified);
    await saving;
  }
}

/** Obsidian merges three ways. How it treats text that is on both sides already is not documented, so this never repeats it. */
function idealMerge(base: string, mine: string, theirs: string): string {
  const has = (all: string, some: string) => { let at = 0; for (const word of some.split(/(?<=\s)/)) { const found = all.indexOf(word, at); if (found < 0) return false; at = found + word.length; } return true; };
  if (has(mine, theirs)) return mine;
  if (has(theirs, mine) && has(mine, base)) return theirs;
  return mergeTexts(base, mine, theirs);
}

export class Workspace extends Events {
  views: MarkdownView[] = [];
  private ready: (() => void)[] = [];
  getLeavesOfType(type: string) { return type === "markdown" ? this.views.map((view) => ({ view })) : []; }
  onLayoutReady(callback: () => void): void { callback(); }
  getLeaf() { return { setViewState: async () => undefined }; }
  getActiveViewOfType() { return null; }
}

export class App {
  workspace = new Workspace();
  editorExtensions: unknown[] = [];
  fileManager = {
    renameFile: (file: TAbstractFile, path: string) => this.vault.rename(file, path),
    trashFile: (file: TAbstractFile) => { if (file instanceof TFile) this.vault.trash.push(decode(file.data)); return this.vault.delete(file); }
  };
  constructor(public vault: Vault) {}
}

export class Plugin extends Component {
  stored: string | undefined;
  constructor(public app: any, public manifest: any) { super(); }
  private refs: Listener[] = [];
  override registerEvent(ref: unknown): void { this.refs.push(ref as Listener); }
  detachEvents(): void { for (const ref of this.refs) { this.app.vault.offref(ref); this.app.workspace.offref(ref); } }
  async loadData(): Promise<unknown> { const text = this.app.vault.adapter.store.get("data.json"); return text ? JSON.parse(decode(new Uint8Array(text))) : null; }
  async saveData(data: unknown): Promise<void> { const text = JSON.stringify(data); await this.app.vault.adapter.write("data.json", text); }
  addSettingTab(): void {}
  registerView(): void {}
  addRibbonIcon(): void {}
  addCommand(): void {}
  registerEditorExtension(extension: unknown): void { this.app.editorExtensions.push(extension); }
  registerObsidianProtocolHandler(): void {}
}

export const notices: string[] = [];
export class Notice { constructor(readonly message?: string) { notices.push(String(message)); } setMessage() { return this; } hide() {} }
export class Modal { constructor(readonly app?: unknown) {} open() {} close() {} contentEl = {}; titleEl = {}; }
export class SuggestModal extends Modal {}
export class PluginSettingTab { constructor(readonly app?: unknown) {} }
export class ItemView { constructor(readonly leaf?: unknown) {} }
export class Setting {}
export class ButtonComponent {}
export class WorkspaceLeaf {}
export const Platform = { isDesktopApp: true, isMobile: false };
export function setIcon(): void {}
export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+/, "").replace(/\/+$/, "").normalize("NFC") || "/";
}
export const httpHooks: { before?: (request: any) => Promise<void> | void; after?: (request: any, response: any) => Promise<void> | void } = {};
export async function requestUrl(request: any): Promise<any> {
  const params = typeof request === "string" ? { url: request } : request;
  if (!/^http:\/\/127\.0\.0\.1:/.test(params.url)) throw new Error("no network in tests");
  await httpHooks.before?.(params);
  const response = await fetch(params.url, { method: params.method, headers: { ...(params.headers ?? {}), ...(params.contentType ? { "content-type": params.contentType } : {}) }, body: params.body && typeof params.body !== "string" ? Buffer.from(params.body) : params.body });
  const arrayBuffer = await response.arrayBuffer();
  const text = decode(new Uint8Array(arrayBuffer));
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => { headers[key] = value; });
  const result = { status: response.status, headers, text, arrayBuffer, get json() { return JSON.parse(text); } };
  await httpHooks.after?.(params, result);
  if (params.throw !== false && response.status >= 400) throw new Error(`Request failed, status ${response.status}`);
  return result;
}
