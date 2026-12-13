import { afterEach, describe, expect, it, vi } from "vitest";
import { doc, UiElement } from "../uiDom.js";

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

import { FuzzySuggestModal, TFolder } from "obsidian";
import { LinkModal, MembersModal, NewRoomModal } from "../../src/ui/modals.js";
import { RoomsView } from "../../src/ui/roomsView.js";
import { leaveWarning, RoomsSettingTab } from "../../src/ui/settingsTab.js";
import { errorText, pendingAction } from "../../src/ui/actions.js";
import { refusalText } from "../../src/mesh/meshService.js";
import { SecureError } from "@vault-rooms/secure";
import { membershipLabels, personLabel } from "../../src/ui/labels.js";
import VaultRoomsPlugin from "../../src/plugin.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); doc.activeElement = null; });

function fixture(size = 2) {
  const users = Object.fromEntries(Array.from({ length: size }, (_, i) => [`u${i}`, { name: `Person ${i}`, admin: i === 0 }]));
  const devices = Object.fromEntries(Array.from({ length: size }, (_, i) => [`d${i}`, { name: `PC ${i}`, user: `u${i}` }]));
  let room: any = { id: "r1", name: "Plans", role: "manage", managed: true, members: { u0: "manage", u1: "write" } };
  const state: any = { name: "Team", roomCreation: "admins", users, devices, rooms: { r1: room }, invites: {} };
  const svc: any = { state, me: { userId: "u0", deviceId: "d0" }, node: { chain: { state } }, rooms: () => room ? [room] : [], isMember: () => true, isAdmin: () => true, replica: () => null, connectedDevices: () => [], roomsOnlyManagedBy: () => [], addresses: () => [], createDeviceInvite: vi.fn() };
  const listeners = new Set<() => void>();
  const plugin: any = { app: {}, service: svc, onChange(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); }, hiddenRooms: () => [], folderOf: () => "Team", roomHealth: () => null };
  return { plugin, svc, state, listeners, updateRoom(value: any) { room = value; for (const listener of listeners) listener(); }, changed() { for (const listener of listeners) listener(); } };
}

describe("the panel and leaving", () => {
  it("says the workspace is opening while it starts, rather than offering to make or join one", () => {
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", globalThis);
    const f = fixture();
    f.plugin.service = null;
    f.plugin.serviceError = null;
    f.plugin.settings = { mesh: { workspace: { id: "ws", rooms: {} } } };
    const view = new RoomsView({} as any, f.plugin);
    const root = view.contentEl as unknown as UiElement;
    (view as any).render();
    expect(root.textContent).toContain("Opening the workspace…");
    expect(root.querySelectorAll("button").map((button) => button.textContent)).not.toContain("Create a workspace");
    f.plugin.settings.mesh.workspace = undefined;
    (view as any).render();
    expect(root.querySelectorAll("button").map((button) => button.textContent)).toContain("Create a workspace");
  });

  it("tells open invites apart by the rooms they grant, and counts one member as one person", () => {
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", globalThis);
    const f = fixture();
    f.svc.roomName = (roomId: string) => (roomId === "r1" ? "Plans" : null);
    const soon = Date.now() + 3 * 86_400_000;
    f.state.invites = {
      i1: { by: "u0", dev: "d0", key: "k", expires: soon, rooms: { r1: "write" } },
      i2: { by: "u0", dev: "d0", key: "k", expires: soon, rooms: { r1: "read", r9: "write" } },
      i3: { by: "u0", dev: "d0", key: "k", expires: soon, rooms: {} },
      i4: { by: "u0", dev: "d0", key: "k", expires: soon, rooms: {}, forUser: "u0" }
    };
    f.updateRoom({ id: "r1", name: "Plans", role: "manage", managed: true, members: { u0: "manage" } });
    const view = new RoomsView({} as any, f.plugin);
    const root = view.contentEl as unknown as UiElement;
    (view as any).render();
    const text = root.textContent;
    expect(text).toContain("You manage · 1 person · Team");
    expect(text).toContain("New person · Plans (can edit) · by Person 0");
    expect(text).toContain("New person · Plans (can read), a room you aren't in (can edit) · by Person 0");
    expect(text).toContain("New person · no rooms · by Person 0");
    expect(text).toContain("Another computer · by Person 0");
    expect(root.querySelectorAll("button").map((button) => button.getAttribute("aria-label"))).toContain("Withdraw the invite by Person 0: Plans (can edit)");
  });

  it("offers no new workspace while the settings can't be read, which would be saved over the one they name, and says why", () => {
    vi.stubGlobal("document", doc);
    const plugin: any = { service: null, serviceError: "Vault Rooms' settings (data.json in its plugin folder) are there but can't be read", settingsUnreadable: true, settings: { mesh: { workspace: null } } };
    const tab = new RoomsSettingTab({} as any, plugin);
    const root = new UiElement("div");
    (tab as any).containerEl = root;
    tab.display();
    expect(root.textContent).toContain("can't be read");
    expect(root.querySelectorAll("button").map((button) => button.textContent)).toEqual(["Try again"]);
  });

  it("makes a change of the members dialog once when its button is clicked twice", async () => {
    const f = fixture();
    let renamed!: () => void;
    f.svc.renameRoom = vi.fn(() => new Promise<void>((resolve) => (renamed = resolve)));
    const modal = new MembersModal(f.plugin, "r1");
    modal.onOpen();
    const root = modal.contentEl as unknown as UiElement;
    const name = root.querySelectorAll("input")[0]!;
    name.value = "Plans 2027";
    name.oninput?.();
    const rename = root.querySelectorAll("button").find((element) => element.textContent === "Rename")!;
    const clicks = [rename.click(), rename.click()];
    expect(f.svc.renameRoom).toHaveBeenCalledTimes(1);
    renamed();
    await Promise.all(clicks);
    expect(f.svc.renameRoom).toHaveBeenCalledWith("r1", "Plans 2027");
  });

  it("warns before leaving on the last computer of a room's managers, naming the rooms, or on one with open invites", () => {
    const invites = { i1: { dev: "d1" }, i2: { dev: "d0", used: "d9" } };
    const svc: any = { isMember: () => true, isLastAdminDevice: () => false, roomsLeftUnmanaged: (deviceId: string) => (deviceId === "d0" ? ["r1"] : []), roomName: (roomId: string) => (roomId === "r1" ? "Plans" : null), me: { deviceId: "d0" }, node: { chain: { state: { invites } } } };
    expect(leaveWarning(svc)).toContain('the last computer of the managers of "Plans"');
    expect(leaveWarning({ ...svc, roomsLeftUnmanaged: () => [] })).not.toContain("managers of");
    expect(leaveWarning(svc)).not.toContain("Invites made on this computer");
    // An invite this computer made that isn't used yet (its user's next computer, say) dies with it.
    const open = { ...svc, node: { chain: { state: { invites: { ...invites, i3: { dev: "d0" } } } } } };
    expect(leaveWarning(open)).toContain("Invites made on this computer that haven't been used yet stop working");
    // Not open here, or out already: only this computer's data goes, and nothing is said about the others.
    expect(leaveWarning(null)).toContain("network share");
    expect(leaveWarning({ ...open, isMember: () => false })).toBe("This deletes the workspace data and this computer's keys from this vault. Your files stay.");
  });
});

describe("reported UI and folder-lifecycle regressions", () => {
  it("refreshes an open members dialog, keeps its name draft/caret, and unsubscribes on disappearance", () => {
    const f = fixture();
    const modal = new MembersModal(f.plugin, "r1");
    modal.onOpen();
    const root = modal.contentEl as unknown as UiElement;
    const name = root.querySelectorAll("input")[0]!;
    name.value = "Unfinished name";
    name.oninput?.();
    name.focus();
    name.setSelectionRange(4, 9);
    f.updateRoom({ ...f.svc.rooms()[0], members: { u0: "manage", u1: "read" } });
    expect(doc.activeElement?.value).toBe("Unfinished name");
    expect([doc.activeElement?.selectionStart, doc.activeElement?.selectionEnd]).toEqual([4, 9]);
    expect(root.querySelectorAll("select").find((element) => element.dataset.focusKey === "member:u1")?.value).toBe("read");
    // Something else changed (a peer came online, a file retried): an open dropdown stays as it is.
    const select = root.querySelectorAll("select")[0]!;
    f.changed();
    expect(root.querySelectorAll("select")[0]).toBe(select);
    root.querySelectorAll("button").find((element) => element.textContent === "Rename")!.focus();
    f.updateRoom({ ...f.svc.rooms()[0], members: { u0: "manage", u1: "write" } });
    expect(doc.activeElement?.dataset.focusKey).toBe("rename");
    expect(doc.activeElement?.textContent).toBe("Rename");
    f.updateRoom({ ...f.svc.rooms()[0], role: "read" });
    expect(root.querySelectorAll("input")).toHaveLength(0);
    f.updateRoom({ ...f.svc.rooms()[0], role: undefined });
    expect((modal as any).closed).toBe(true);
    expect(f.listeners.size).toBe(0);
    f.updateRoom({ id: "r1", name: "Plans", role: "read", managed: true, members: { u0: "read" } });
    const deleted = new MembersModal(f.plugin, "r1");
    deleted.onOpen();
    f.updateRoom(null);
    expect((deleted as any).closed).toBe(true);
    expect(f.listeners.size).toBe(0);
  });

  it("keeps a focused panel action through health/peer updates and creates only changed rows", () => {
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", globalThis);
    const f = fixture(2000);
    const view = new RoomsView({} as any, f.plugin);
    const render = () => (view as any).render();
    const root = view.contentEl as unknown as UiElement;
    const started = performance.now();
    render();
    const built = doc.created;
    const button = root.querySelectorAll("button").find((element) => element.textContent === "Members")!;
    button.focus();
    f.svc.connectedDevices = () => ["d1"];
    f.plugin.roomHealth = () => ({ stopped: null, failing: ["locked.md"], heldBack: [] });
    render();
    expect(doc.activeElement).toBe(button);
    expect(root.querySelectorAll("button")).toContain(button);
    expect(doc.created - built).toBeLessThan(2100);
    for (const missingKey of [true, false]) {
      f.svc.replica = () => ({ epochsMissing: () => missingKey ? [2] : [] });
      render();
      expect(doc.activeElement).toBe(button);
      expect(root.querySelectorAll("button")).toContain(button);
    }
    expect(membershipLabels(f.state)).toBe(membershipLabels(f.state));
    expect(personLabel(f.state, "u1999")).toBe("Person 1999");
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("double-clicking the device invite action creates one invite and re-enables it after rejection", async () => {
    vi.stubGlobal("document", doc);
    const f = fixture();
    let reject!: (error: Error) => void;
    f.svc.createDeviceInvite.mockImplementation(() => new Promise((_, no) => { reject = no; }));
    const view = new RoomsView({} as any, f.plugin);
    (view as any).render();
    const root = view.contentEl as unknown as UiElement;
    const button = root.querySelectorAll("button").find((element) => element.textContent === "Add another computer of mine")!;
    const first = button.click();
    const second = button.click();
    expect(f.svc.createDeviceInvite).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    reject(new Error("forbidden:no access"));
    await Promise.all([first, second]);
    expect(button.disabled).toBe(false);
    // A refused change of the record says what was refused, in words, not its code.
    expect(errorText(new SecureError("forbidden", "no_manager:r1234"))).toBe("A room needs at least one manager: make someone else a manager first.");
    expect(errorText(new SecureError("forbidden", "device_keys:d1234"))).toBe("That change isn't allowed.");
    expect(refusalText("forbidden:invite_limit:i1234")).toMatch(/open invites/);
    expect(refusalText("fork")).toMatch(/at the same moment/);
    expect(refusalText("forbidden:time_backwards")).toMatch(/clock is behind/);
    expect(refusalText("forbidden:future")).toMatch(/clock is behind/);
    expect(refusalText("versions:incomplete")).toBe("The change wasn't applied (versions:incomplete).");
    let invited!: (link: string) => void;
    f.svc.createDeviceInvite.mockImplementation(() => new Promise((yes) => { invited = yes; }));
    const opened = vi.spyOn(LinkModal.prototype, "open");
    const success = button.click();
    const repeated = button.click();
    invited("obsidian://invite");
    await Promise.all([success, repeated]);
    expect(f.svc.createDeviceInvite).toHaveBeenCalledTimes(2); // One failed attempt and one successful attempt.
    expect(opened).toHaveBeenCalledTimes(1);
    let resolve!: () => void;
    const action = vi.fn(() => new Promise<void>((yes) => { resolve = yes; }));
    const component = { setDisabled: vi.fn() };
    const pending = pendingAction(action, component);
    await pendingAction(action, component);
    expect(action).toHaveBeenCalledTimes(1);
    resolve(); await pending;
    expect(component.setDisabled).toHaveBeenLastCalledWith(false);
  });

  it("finds the folder to share by searching, and names the room after it", async () => {
    let picker: any;
    vi.spyOn(FuzzySuggestModal.prototype, "open").mockImplementation(function (this: unknown) { picker = this; });
    const Folder = TFolder as unknown as new (path: string) => TFolder;
    const folders = ["Notes", "Projects/Alpha", ".hidden"].map((path) => new Folder(path));
    const plugin: any = { app: { vault: { getAllLoadedFiles: () => folders } }, folderProblem: (path: string) => (path.startsWith(".") ? "no" : null), createRoom: vi.fn(async () => "r1") };
    const modal = new NewRoomModal(plugin);
    modal.open();
    const button = (text: string) => (modal.contentEl as unknown as UiElement).querySelectorAll("button").find((element) => element.textContent === text)!;
    await button("Choose…").click();
    expect(picker.getItems()).toEqual(["Notes", "Projects/Alpha"]);
    picker.onChooseItem("Projects/Alpha");
    await button("Share folder").click();
    expect(plugin.createRoom).toHaveBeenCalledWith("Projects/Alpha", "Alpha");
  });

  it("keeps the folder of a room this computer lost access to from being shared into another room", () => {
    const plugin: any = new VaultRoomsPlugin({ vault: {} } as any, {} as any);
    plugin.settings = { mountRoot: "Rooms", mesh: { scope: "testscope", workspace: { id: "ws", rooms: { r1: { folder: "Team/HR" } } } } };
    plugin.service = { replica: () => null };
    // Its files stay on disk: a room around them would share them with its own members.
    expect(plugin.folderProblem("Team")).not.toBeNull();
    expect(plugin.folderProblem("Team/HR")).not.toBeNull();
  });
});
