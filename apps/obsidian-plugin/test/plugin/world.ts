/** Runs the whole plugin on two computers, with a simulated Obsidian, against a real relay in memory. */
import "./realm.js";
import { createApp } from "vault-rooms-relay/app";
import { afterEach } from "vitest";
import WsWebSocket from "ws";
import type { EditorView } from "@codemirror/view";
import { portablePathKey } from "@vault-rooms/protocol";
import * as obs from "./obsidian.js";
import VaultRoomsPlugin from "../../src/main.js";
import { RoomSyncSocket } from "../../src/syncWsClient.js";
import type { MountedRoomState } from "../../src/syncClient.js";

(globalThis as any).WebSocket = WsWebSocket;
Object.defineProperty(globalThis.document, "hasFocus", { value: () => true, configurable: true });
const heartbeat = setInterval(() => undefined, 20); void heartbeat;

export const MOUNT_A = "Room";
export const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export async function until(check: () => boolean | Promise<boolean>, what: string, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!await check()) { if (Date.now() > end) throw new Error(`Timed out: ${what}`); await settle(20); }
}

const blockedTokens = new Set<string>();
for (const Socket of [RoomSyncSocket]) {
const proto = Socket.prototype as any;
const realOpen = proto.open;
proto.open = async function (this: any) {
  if (blockedTokens.has(this.server.deviceToken)) { this.reconnectDelayMs = 100; this.scheduleReconnect(); return; }
  return realOpen.call(this);
};
}
export type Internals = any;
export class Dev {
  vault = new obs.Vault();
  app!: obs.App;
  plugin!: VaultRoomsPlugin & Internals;
  running = false;
  constructor(readonly name: string, readonly baseUrl: string, readonly login: any, readonly roomId: string, readonly mount: string) {}
  get room(): MountedRoomState { return this.plugin.settings.mountedRooms[this.roomId]; }
  path(rel: string): string { return `${this.mount}/${rel}`; }
  seed(): void {
    const data = {
      servers: [{ id: this.login.device.id, baseUrl: this.baseUrl, userId: this.login.user.id, userDisplayName: this.name, deviceId: this.login.device.id,
        deviceName: this.name, deviceToken: this.login.deviceToken, isServerOwner: false, status: "active", securityMode: "plain" }],
      activeServerId: this.login.device.id, mountRoot: "Shared", debounceMs: 300, mountedRooms: {}, roomMountPaths: {}, server: { maxFileBytes: 5242880, autoStart: false }
    };
    this.vault.adapter.store.set("data.json", new TextEncoder().encode(JSON.stringify(data)).slice().buffer as ArrayBuffer);
  }
  async start(connect = true): Promise<void> {
    const app = this.app = new obs.App(this.vault);
    // Obsidian closes the tabs of a deleted file.
    this.vault.on("delete", (file) => {
      const gone = app.workspace.views.filter((view) => view.file === file);
      if (!gone.length) return;
      app.workspace.views = app.workspace.views.filter((view) => view.file !== file);
      for (const view of gone) { view.dirty = false; view.closed = true; }
      setImmediate(() => { app.workspace.trigger("layout-change"); app.workspace.trigger("active-leaf-change"); });
    });
    this.plugin = new (VaultRoomsPlugin as any)(this.app, { id: "vault-rooms", dir: ".obsidian/plugins/vault-rooms", version: "0.4.0" });
    this.running = true;
    this.blocked = !connect;
    this.gate();
    await this.plugin.onload();
    await settle(0);
    if (connect) await until(() => this.plugin.syncState === "connected", `${this.name} to connect`);
  }
  get blocked(): boolean { return blockedTokens.has(this.login.deviceToken); }
  set blocked(value: boolean) { if (value) blockedTokens.add(this.login.deviceToken); else blockedTokens.delete(this.login.deviceToken); }
  /** While blocked, the relay cannot be reached. */
  private gate(): void {
    const dev = this;
    const api = this.plugin.serverConnectionManager;
    const apiFor = api.apiFor.bind(api);
    api.apiFor = (server: any) => {
      const client = apiFor(server);
      for (const name of ["request", "rawRequest"]) {
        const real = client[name].bind(client);
        client[name] = async (...args: any[]) => {
          if (dev.blocked) throw Object.assign(new Error("net::ERR_CONNECTION_REFUSED"), { code: "ECONNREFUSED" });
          return real(...args);
        };
      }
      return client;
    };
  }
  offline(): void {
    this.blocked = true;
    const socket = this.plugin.syncSocket as any;
    if (socket) {
      socket.reconnectDelayMs = 100;
      socket.socket?.terminate?.();
    }
  }
  online(): void { this.blocked = false; const socket = this.plugin.syncSocket as any; if (socket) socket.reconnectDelayMs = 100; }
  async mountRoom(): Promise<void> {
    await this.plugin.refreshRooms({ notify: false });
    const room = this.plugin.visibleRooms.find((candidate: any) => candidate.id === this.roomId);
    await this.plugin.mountRoom(room);
  }
  view(rel: string): obs.MarkdownView | undefined { return this.app.workspace.views.find((view) => view.file.path === this.path(rel)); }
  open(rel: string): obs.MarkdownView {
    const file = this.vault.getAbstractFileByPath(this.path(rel)) as obs.TFile;
    if (!file) throw new Error(`no ${rel} on ${this.name}`);
    const view = new obs.MarkdownView(this.app, file, new TextDecoder().decode(file.data));
    this.app.workspace.views.push(view);
    this.app.workspace.trigger("file-open", file);
    this.app.workspace.trigger("layout-change");
    return view;
  }
  async close(view: obs.MarkdownView): Promise<void> {
    const saving = view.close();
    this.app.workspace.views = this.app.workspace.views.filter((candidate) => candidate !== view);
    this.app.workspace.trigger("layout-change");
    this.app.workspace.trigger("active-leaf-change");
    await saving;
    view.editor.cm.destroy();
  }
  isBound(view: obs.MarkdownView): boolean { return this.plugin.crdtEditorController.isBound(view.editor.cm as EditorView); }
  type(view: obs.MarkdownView, at: number, text: string, remove = 0): void {
    view.editor.cm.dispatch({ changes: { from: at, to: at + remove, insert: text } });
  }
  async write(rel: string, text: string): Promise<void> {
    const file = this.vault.getAbstractFileByPath(this.path(rel));
    if (file instanceof obs.TFile) await this.vault.modify(file, text);
    else {
      const folder = this.path(rel).slice(0, this.path(rel).lastIndexOf("/"));
      if (!this.vault.getAbstractFileByPath(folder)) await this.vault.createFolder(folder);
      await this.vault.create(this.path(rel), text);
    }
  }
  /** Another program that reads the file and writes it back in one go. */
  writeNow(rel: string, text: string): void {
    const file = this.vault.getAbstractFileByPath(this.path(rel)) as obs.TFile;
    file.data = new TextEncoder().encode(text);
    this.vault.log.push(`outside ${file.path}`);
    this.vault.trigger("modify", file);
  }
  async rename(from: string, to: string): Promise<void> { await this.vault.rename(this.vault.getAbstractFileByPath(this.path(from))!, this.path(to)); }
  async remove(rel: string): Promise<void> {
    const file = this.vault.getAbstractFileByPath(this.path(rel))!;
    for (const view of this.app.workspace.views.filter((candidate) => candidate.file === file)) {
      view.dirty = false;
      await this.close(view);
    }
    await this.vault.delete(file);
  }
  /** Quits normally: tabs save, then the plugin unloads. `reload` keeps nothing open either way. */
  async stop(): Promise<void> {
    for (const view of [...this.app.workspace.views]) await this.close(view);
    this.plugin.onunload();
    this.plugin.detachEvents();
    await settle(50);
    this.running = false;
  }
  /** The process ends now. What is on the disk stays. */
  crash(): void {
    const survivor = this.vault.clone();
    for (const view of this.app.workspace.views) { view.closed = true; (view as any).dirty = false; }
    this.app.workspace.views = [];
    this.vault.dead = true;
    this.vault.adapter.dead = true;
    this.plugin.syncSocket?.disconnect();
    const manager = this.plugin.crdtSessionManager; if (manager) manager.disposed = true;
    this.plugin.detachEvents();
    this.vault.listeners = [];
    this.vault = survivor;
    this.running = false;
  }
  texts(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.vault.texts()).filter(([path]) => path.startsWith(`${this.mount}/`)).map(([path, text]) => [path.slice(this.mount.length + 1), text]));
  }
}

export type World = { relay: any; baseUrl: string; roomId: string; devs: Dev[]; relayTexts: () => Promise<Record<string, string>>; close: () => Promise<void>; owner: any; members: any[] };

export async function makeWorld(options: { crdtEnabled?: boolean; members?: number; conflictPolicy?: string; preset?: string; mounts?: string[] } = {}): Promise<World> {
  let relay: any, baseUrl: string;
    relay = await createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:0" });
    await relay.listen({ host: "127.0.0.1", port: 0 });
    baseUrl = `http://127.0.0.1:${relay.server.address().port}`;
  const post = async (url: string, payload: unknown, token?: string, method = "POST") => {
    const response = await relay.inject({ method, url, payload, remoteAddress: "127.0.0.1", headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (response.statusCode >= 300) throw new Error(`${url}: ${response.statusCode} ${response.body}`);
    return response.json();
  };
  const owner = await post("/api/bootstrap", { displayName: "A", deviceName: "A", teamName: "Demo", pin: relay.bootstrapPin });
  const { room } = await post("/api/rooms", { name: "Room", type: "folder", sourcePath: MOUNT_A, mountName: "Room", capabilities: [] }, owner.deviceToken);
  await post(`/api/rooms/${room.id}`, { name: room.name, type: room.type, sourcePath: room.sourcePath, mountName: room.mountName, crdtEnabled: options.crdtEnabled ?? true,
    ...(options.conflictPolicy ? { conflictPolicy: options.conflictPolicy } : {}) }, owner.deviceToken, "PATCH");
  const members: any[] = [];
  for (let index = 0; index < (options.members ?? 1); index++) {
    const invite = await post(`/api/teams/${owner.team.id}/invites`, { role: "member", expiresInMinutes: 60, maxUses: 1 }, owner.deviceToken);
    const name = String.fromCharCode(66 + index);
    const member = await post("/api/join", { inviteToken: invite.inviteToken, displayName: name, deviceName: name });
    await post(`/api/rooms/${room.id}/acl`, { subjectType: "user", subjectId: member.user.id, effect: "allow", preset: options.preset ?? "editor", pathPattern: "**/*" }, owner.deviceToken);
    members.push(member);
  }
  const devs = [new Dev("A", baseUrl, owner, room.id, MOUNT_A), ...members.map((member, index) => new Dev(String.fromCharCode(66 + index), baseUrl, member, room.id, "Shared/Room"))];
  for (const dev of devs) dev.seed();
  const relayTexts = async () => {
    const list = await (await fetch(`${baseUrl}/api/rooms/${room.id}/files`, { headers: { authorization: `Bearer ${owner.deviceToken}` } })).json() as any;
    const texts: Record<string, string> = {};
    for (const file of list.files) {
      if (file.deleted) continue;
      const response = await fetch(`${baseUrl}/api/rooms/${room.id}/files/content?path=${encodeURIComponent(file.relativePath)}`, { headers: { authorization: `Bearer ${owner.deviceToken}` } });
      const body = await response.json() as any;
      texts[file.relativePath] = body.content;
    }
    return texts;
  };
  return { relay, baseUrl, roomId: room.id, devs, relayTexts, owner, members, close: async () => {
    for (const dev of devs) if (dev.running) { try { await dev.stop(); } catch { /* */ } }
    await relay.close();
  } };
}

const worlds: World[] = [];
afterEach(async () => { for (const world of worlds.splice(0)) await world.close(); });
export async function shared(files: Record<string, string>, options = {}) {
  const w = await makeWorld(options); worlds.push(w);
  const [a, b] = w.devs as [Dev, Dev];
  await a.start(); await b.start();
  await a.vault.createFolder("Room");
  for (const [path, text] of Object.entries(files)) await a.write(path, text);
  await a.mountRoom(); await b.mountRoom();
  for (const [path, text] of Object.entries(files)) await until(() => b.texts()[path] === text, `${path} on B`);
  await settle(2_500);
  return { w, a, b };
}
export const times = (text: string | undefined, part: string) => (text ?? "").split(part).length - 1;
/** The note's text in B's live document. The relay has it by then, and A has not saved its own document yet. */
export const liveText = (dev: Dev, w: World, path: string): string => dev.plugin.crdtSessionManager.sessions.get(`${w.roomId}\0${portablePathKey(path)}`)?.ytext.toJSON() ?? "";
export const post = async (w: World, method: string, url: string, payload: unknown) => {
  const r = await w.relay.inject({ method, url, payload, remoteAddress: "127.0.0.1", headers: { authorization: `Bearer ${w.owner.deviceToken}` } });
  if (r.statusCode >= 300) throw new Error(`${url} ${r.statusCode} ${r.body}`);
  return r.json();
};

/** Adds an access rule for B. */
export const addRule = (w: World, body: object) => post(w, "POST", `/api/rooms/${w.roomId}/acl`, { subjectType: "user", subjectId: w.members[0].user.id, pathPattern: "**/*", ...body });
export const NO_WRITE = { effect: "deny", permissions: ["file:write", "file:create", "file:delete", "sync:push"] };
export const setLive = (w: World, crdtEnabled: boolean) => post(w, "PATCH", `/api/rooms/${w.roomId}`, { name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", crdtEnabled });
/** What a program that holds a file makes of an attempt to use it. */
export const heldFile = () => Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
export const everywhere = async (w: World) => [await w.relayTexts(), ...w.devs.map((dev) => dev.texts())];
export const openLive = async (dev: Dev, path: string) => {
  const tab = dev.open(path);
  await until(() => dev.isBound(tab), `the tab of ${path} to go live`); await settle(500);
  return tab;
};
