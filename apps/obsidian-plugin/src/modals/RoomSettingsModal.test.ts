// @vitest-environment jsdom

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Notice } from "obsidian";
import type { AclRuleSummary, PathCollisionGroup, RoomSummary } from "../apiClient.js";
import { EDITOR_PERMISSION_SET } from "../accessPresentation.js";
import { RoomSettingsModal } from "./RoomSettingsModal.js";
import { confirmModal } from "./ConfirmModal.js";

vi.mock("obsidian", () => {
  class ButtonComponent {
    readonly buttonEl = document.createElement("button");
    // The real component appends itself when constructed with a container; Setting.addButton
    // constructs it without one and appends buttonEl itself.
    constructor(container?: HTMLElement) { container?.append(this.buttonEl); }
    setButtonText(text: string): this { this.buttonEl.textContent = text; return this; }
    setIcon(icon: string): this { this.buttonEl.dataset.icon = icon; return this; }
    setTooltip(text: string): this { this.buttonEl.title = text; return this; }
    setCta(): this { this.buttonEl.classList.add("mod-cta"); return this; }
    setDisabled(disabled: boolean): this { this.buttonEl.disabled = disabled; return this; }
    onClick(callback: () => unknown): this {
      this.buttonEl.addEventListener("click", () => void callback());
      return this;
    }
  }
  class TextComponent {
    readonly inputEl = document.createElement("input");
    setValue(value: string): this { this.inputEl.value = value; return this; }
    setPlaceholder(value: string): this { this.inputEl.placeholder = value; return this; }
    onChange(callback: (value: string) => unknown): this {
      this.inputEl.addEventListener("input", () => void callback(this.inputEl.value));
      return this;
    }
  }
  class DropdownComponent {
    readonly selectEl = document.createElement("select");
    addOption(value: string, label: string): this {
      this.selectEl.append(new Option(label, value));
      return this;
    }
    setValue(value: string): this { this.selectEl.value = value; return this; }
    onChange(callback: (value: string) => unknown): this {
      this.selectEl.addEventListener("change", () => void callback(this.selectEl.value));
      return this;
    }
  }
  class ToggleComponent {
    readonly toggleEl = document.createElement("input");
    constructor() { this.toggleEl.type = "checkbox"; }
    setValue(value: boolean): this { this.toggleEl.checked = value; return this; }
    onChange(callback: (value: boolean) => unknown): this {
      this.toggleEl.addEventListener("change", () => void callback(this.toggleEl.checked));
      return this;
    }
  }
  class Setting {
    readonly settingEl = document.createElement("div");
    private readonly infoEl = document.createElement("div");
    private readonly controlsEl = document.createElement("div");
    constructor(container: HTMLElement) {
      this.settingEl.className = "setting-item";
      this.settingEl.append(this.infoEl, this.controlsEl);
      container.append(this.settingEl);
    }
    setName(text: string): this {
      const name = document.createElement("div");
      name.className = "setting-item-name";
      name.textContent = text;
      this.infoEl.append(name);
      return this;
    }
    setDesc(text: string): this {
      const desc = document.createElement("div");
      desc.textContent = text;
      this.infoEl.append(desc);
      return this;
    }
    setHeading(): this { return this; }
    addButton(callback: (button: ButtonComponent) => unknown): this {
      const component = new ButtonComponent();
      this.controlsEl.append(component.buttonEl);
      callback(component);
      return this;
    }
    addText(callback: (text: TextComponent) => unknown): this {
      const component = new TextComponent();
      this.controlsEl.append(component.inputEl);
      callback(component);
      return this;
    }
    addDropdown(callback: (dropdown: DropdownComponent) => unknown): this {
      const component = new DropdownComponent();
      this.controlsEl.append(component.selectEl);
      callback(component);
      return this;
    }
    addToggle(callback: (toggle: ToggleComponent) => unknown): this {
      const component = new ToggleComponent();
      this.controlsEl.append(component.toggleEl);
      callback(component);
      return this;
    }
  }
  class Modal {
    readonly contentEl = document.createElement("div");
    readonly app: unknown;
    title = "";
    closed = false;
    constructor(app: unknown) { this.app = app; }
    setTitle(title: string): void { this.title = title; }
    close(): void { this.closed = true; }
  }
  return {
    ButtonComponent,
    Modal,
    Notice: vi.fn(),
    Setting
  };
});

vi.mock("./ConfirmModal.js", () => ({
  confirmModal: vi.fn(async () => true)
}));
vi.mock("./pickers.js", () => ({
  pluginOptions: vi.fn(() => []),
  VaultPathSuggestModal: class VaultPathSuggestModal { open(): void {} }
}));

beforeAll(() => {
  HTMLElement.prototype.empty = function empty(): void { this.replaceChildren(); };
  HTMLElement.prototype.addClass = function addClass(...classes: string[]): void {
    this.classList.add(...classes);
  };
  HTMLElement.prototype.onClickEvent = function onClickEvent(listener: (event: MouseEvent) => unknown): void {
    this.addEventListener("click", listener as EventListener);
  };
  HTMLElement.prototype.createDiv = function createDiv(
    options: { cls?: string; text?: string } = {}
  ): HTMLDivElement {
    const element = document.createElement("div");
    if (options.cls) element.className = options.cls;
    if (options.text !== undefined) element.textContent = options.text;
    this.append(element);
    return element;
  };
  HTMLElement.prototype.createSpan = function createSpan(
    options: { cls?: string; text?: string } = {}
  ): HTMLSpanElement {
    const element = document.createElement("span");
    if (options.cls) element.className = options.cls;
    if (options.text !== undefined) element.textContent = options.text;
    this.append(element);
    return element;
  };
  HTMLElement.prototype.createEl = function createEl<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    options: { cls?: string; text?: string; type?: string } = {}
  ): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag);
    if (options.cls) element.className = options.cls;
    if (options.text !== undefined) element.textContent = options.text;
    if (options.type && element instanceof HTMLInputElement) element.type = options.type;
    this.append(element);
    return element;
  };
});

beforeEach(() => {
  vi.clearAllMocks();
});

const room = (overrides: Partial<RoomSummary> = {}): RoomSummary => ({
  id: "daily",
  name: "Daily Report",
  type: "folder",
  sourcePath: "Daily Report",
  mountName: "Daily Report",
  ownerUserId: "owner",
  conflictPolicy: "keep_both",
  permissions: ["room:read", "room:write", "room:delete"],
  capabilities: [],
  crdtEnabled: true,
  storedBytes: 0,
  ...overrides
});

const acl = (overrides: Partial<AclRuleSummary> = {}): AclRuleSummary => ({
  id: "acl_1",
  roomId: "daily",
  subjectType: "team",
  subjectId: "ekyo",
  effect: "allow",
  permissions: [...EDITOR_PERMISSION_SET],
  pathPattern: "**/*",
  createdAt: "2026-07-30T00:00:00.000Z",
  ...overrides
});

function harness(
  rules: AclRuleSummary[] = [acl()],
  roomOverrides: Partial<RoomSummary> = {}
) {
  const targetRoom = room(roomOverrides);
  const updateRoomSettings = vi.fn(async () => undefined);
  const grantRoomAccess = vi.fn(async () => undefined);
  const removeRoomAccess = vi.fn(async () => undefined);
  const plugin = {
    app: {},
    settings: { roomMountPaths: {} },
    visibleRooms: [targetRoom],
    teamDirectory: [{ id: "ekyo", name: "ekyo" }],
    friends: [{ id: "hung", displayName: "hung", revokedAt: null, teams: [] }],
    refreshTeams: vi.fn(async () => undefined),
    listRoomAcl: vi.fn(async () => rules),
    listRoomPathCollisions: vi.fn(async (): Promise<PathCollisionGroup[]> => []),
    renameRoomFile: vi.fn(async (): Promise<void> => undefined),
    roomMountPathFor: vi.fn(() => "Vault Rooms/Daily Report"),
    getActiveServer: vi.fn(() => ({ userId: "owner" })),
    canManageRoom: vi.fn(() => true),
    isRoomMounted: vi.fn(() => true),
    updateRoomSettings,
    grantRoomAccess,
    removeRoomAccess,
    deleteRoom: vi.fn(async () => undefined)
  };
  const modal = new RoomSettingsModal(plugin as never, targetRoom);
  return { modal, plugin, updateRoomSettings, grantRoomAccess, removeRoomAccess };
}

async function open(modal: RoomSettingsModal): Promise<void> {
  modal.onOpen();
  await Promise.resolve();
  await Promise.resolve();
}

function button(parent: HTMLElement, label: string): HTMLButtonElement {
  const match = Array.from(parent.querySelectorAll("button"))
    .find((candidate) => candidate.textContent === label);
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

describe("RoomSettingsModal low-tech access contract", () => {
  it("keeps the room-settings save action visible outside the scroll area", async () => {
    const { modal } = harness();
    await open(modal);

    const scroll = modal.contentEl.querySelector(".vault-rooms-settings-scroll");
    const save = Array.from(modal.contentEl.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === "Save room settings"
    );

    expect(scroll).not.toBeNull();
    expect(save).toBeDefined();
    expect(scroll?.contains(save ?? null)).toBe(false);
    expect(save?.closest(".vault-rooms-settings-actions")?.parentElement).toBe(modal.contentEl);
  });

  it("uses the exact editor preset label and keeps destructive access removal behind Manage", async () => {
    const { modal } = harness();
    await open(modal);

    expect(modal.contentEl.querySelector(":scope > .vault-rooms-settings-scroll")).not.toBeNull();
    expect(button(modal.contentEl, "Delete room").classList.contains("mod-warning")).toBe(true);
    expect(modal.contentEl.textContent).toContain("Can edit · everything here");
    expect(modal.contentEl.textContent).not.toContain("room:read");
    expect(modal.contentEl.textContent).not.toContain("**/*");
    expect(modal.contentEl.textContent).not.toContain("Remove access");

    button(modal.contentEl, "Manage").click();
    expect(modal.contentEl.textContent).toContain("Remove access");
    expect(modal.contentEl.textContent).not.toContain("room:read");
  });

  it("uses inset wrappers for the Advanced disclosure and every expanded settings card", async () => {
    const { modal } = harness();
    await open(modal);

    button(modal.contentEl, "Show").click();

    expect(modal.contentEl.querySelector(".vault-rooms-settings-disclosure")).not.toBeNull();
    expect(modal.contentEl.querySelector(".vault-rooms-advanced-settings.vault-rooms-settings-card")).not.toBeNull();
    expect(modal.contentEl.querySelector(".vault-rooms-room-danger-zone")).not.toBeNull();
  });

  it("renders plugin suggestions as responsive rows instead of one overflowing control strip", async () => {
    const { modal } = harness([acl()], {
      capabilities: [
        { pluginId: "obsidian-tasks-plugin", displayName: "Tasks", mode: "recommended", installed: true },
        { pluginId: "obsidian-kanban", displayName: "Kanban", mode: "recommended", installed: true }
      ]
    });
    await open(modal);

    button(modal.contentEl, "Show").click();

    const rows = Array.from(modal.contentEl.querySelectorAll(".vault-rooms-capability-row"));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.querySelectorAll("select")).toHaveLength(1);
      expect(row.querySelector("input")).toBeNull();
      expect(row.querySelector<HTMLButtonElement>("button")?.dataset.icon).toBe("trash-2");
      expect(row.querySelector<HTMLButtonElement>("button")?.title).toMatch(/^Remove /);
      expect(row.querySelector<HTMLButtonElement>("button")?.getAttribute("aria-label")).toMatch(/^Remove /);
    }
    expect(modal.contentEl.textContent).not.toContain("Recommended");
    expect(modal.contentEl.textContent).not.toContain("Optional");
  });

  it("shows raw permissions after disclosure when a rule is custom", async () => {
    const custom = acl({ permissions: EDITOR_PERMISSION_SET.slice(0, -1) });
    const { modal } = harness([custom]);
    await open(modal);

    expect(modal.contentEl.textContent).toContain("Custom · everything here");
    expect(modal.contentEl.textContent).not.toContain("room:read");
    button(modal.contentEl, "Manage").click();
    expect(modal.contentEl.textContent).toContain("Permissions: room:read");
    expect(modal.contentEl.textContent).toContain("Path: **/*");
  });

  it("saves live editing with the room form instead of applying the toggle immediately", async () => {
    const { modal, updateRoomSettings } = harness();
    await open(modal);
    const liveToggle = modal.contentEl.querySelector<HTMLInputElement>("input[type=checkbox]");
    expect(liveToggle?.checked).toBe(true);

    if (!liveToggle) throw new Error("Missing Live editing toggle");
    liveToggle.checked = false;
    liveToggle.dispatchEvent(new Event("change", { bubbles: true }));
    expect(updateRoomSettings).not.toHaveBeenCalled();

    button(modal.contentEl, "Save room settings").click();
    await Promise.resolve();
    expect(updateRoomSettings).toHaveBeenCalledWith(
      "daily",
      expect.objectContaining({ crdtEnabled: false }),
      "Vault Rooms/Daily Report"
    );
  });

  it("sends Block programs and scripts only when it was changed here, so a stale modal can't undo it", async () => {
    const { modal, updateRoomSettings } = harness([acl()], { blockExecutables: false });
    await open(modal);
    const toggles = modal.contentEl.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    expect(toggles).toHaveLength(2);

    // Another manager turned blocking on meanwhile; this modal still shows it off and saves another setting.
    button(modal.contentEl, "Save room settings").click();
    await Promise.resolve();
    expect(updateRoomSettings).toHaveBeenCalledTimes(1);
    expect((updateRoomSettings.mock.calls[0] as unknown[] | undefined)?.[1]).not.toHaveProperty("blockExecutables");

    const blockToggle = modal.contentEl.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1]!;
    blockToggle.checked = true;
    blockToggle.dispatchEvent(new Event("change", { bubbles: true }));
    button(modal.contentEl, "Save room settings").click();
    await Promise.resolve();
    expect(updateRoomSettings).toHaveBeenLastCalledWith("daily", expect.objectContaining({ blockExecutables: true }), "Vault Rooms/Daily Report");
  });

  it("edits the blocked file types and sends the list only when it changed", async () => {
    const { modal, updateRoomSettings } = harness([acl()], { blockExecutables: true, blockedFileExtensions: ["exe", "sh"] });
    await open(modal);
    expect(modal.contentEl.querySelector(".vault-rooms-blocked-types")?.textContent).toContain(".sh");

    button(modal.contentEl, "Save room settings").click();
    await Promise.resolve();
    expect((updateRoomSettings.mock.calls[0] as unknown[] | undefined)?.[1]).not.toHaveProperty("blockedFileExtensions");

    const input = modal.contentEl.querySelector<HTMLInputElement>("input[placeholder='exe, .sh']")!;
    input.value = ".XYZ, bad/type";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    button(modal.contentEl, "Block").click();
    // Nothing is added while one entry is not an extension.
    expect(modal.contentEl.querySelector(".vault-rooms-blocked-types")?.textContent).not.toContain(".xyz");

    const retry = modal.contentEl.querySelector<HTMLInputElement>("input[placeholder='exe, .sh']")!;
    retry.value = ".XYZ";
    retry.dispatchEvent(new Event("input", { bubbles: true }));
    button(modal.contentEl, "Block").click();
    modal.contentEl.querySelector<HTMLButtonElement>("button[aria-label='Stop blocking .exe']")!.click();
    button(modal.contentEl, "Save room settings").click();
    await Promise.resolve();
    expect(updateRoomSettings).toHaveBeenLastCalledWith("daily", expect.objectContaining({ blockedFileExtensions: ["sh", "xyz"] }), "Vault Rooms/Daily Report");
  });

  it("sends the built-in list as null so the room keeps following it", async () => {
    const { modal, updateRoomSettings } = harness([acl()], { blockExecutables: true, blockedFileExtensions: ["sh"] });
    await open(modal);
    button(modal.contentEl, "Restore built-in list").click();
    button(modal.contentEl, "Save room settings").click();
    await Promise.resolve();
    expect(updateRoomSettings).toHaveBeenLastCalledWith("daily", expect.objectContaining({ blockedFileExtensions: null }), "Vault Rooms/Daily Report");
  });

  it("hides Block programs and scripts and never sends it to a relay that predates the setting", async () => {
    const { modal, updateRoomSettings } = harness();
    await open(modal);
    expect(modal.contentEl.querySelectorAll("input[type=checkbox]")).toHaveLength(1);
    button(modal.contentEl, "Save room settings").click();
    await Promise.resolve();
    expect((updateRoomSettings.mock.calls[0] as unknown[] | undefined)?.[1]).not.toHaveProperty("blockExecutables");
  });

  it("gives exact editor access to everything through one confirmed action", async () => {
    const { modal, grantRoomAccess } = harness([]);
    await open(modal);
    button(modal.contentEl, "Give someone access").click();

    expect(modal.contentEl.textContent).toContain("Who");
    expect(modal.contentEl.textContent).toContain("They can");
    expect(modal.contentEl.textContent).toContain("Where");
    expect(modal.contentEl.textContent).not.toContain("**/*");
    button(modal.contentEl, "Give access").click();
    await Promise.resolve();
    await Promise.resolve();

    expect(confirmModal).toHaveBeenCalledOnce();
    expect(grantRoomAccess).toHaveBeenCalledWith("daily", {
      subjectType: "team",
      subjectId: "ekyo",
      effect: "allow",
      pathPattern: "**/*",
      preset: "editor"
    });
  });

  it("sends Blocked as the shared blocked preset rather than a reader deny", async () => {
    const { modal, grantRoomAccess } = harness([]);
    await open(modal);
    button(modal.contentEl, "Give someone access").click();
    const choice = Array.from(modal.contentEl.querySelectorAll("select")).find((select) =>
      Array.from(select.options).some((option) => option.value === "deny")
    )!;
    choice.value = "deny";
    choice.dispatchEvent(new Event("change"));

    button(modal.contentEl, "Give access").click();
    await Promise.resolve();
    await Promise.resolve();

    expect(grantRoomAccess).toHaveBeenCalledWith("daily", {
      subjectType: "team",
      subjectId: "ekyo",
      effect: "deny",
      pathPattern: "**/*",
      preset: "blocked"
    });
  });
});

const collisions: PathCollisionGroup[] = [
  { pathKey: "notes/café.md", files: [
    { fileId: "file_1", relativePath: "Notes/Café.md", version: 3, crdtEpoch: 2 },
    { fileId: "file_2", relativePath: "notes/Cafe\u0301.md", version: 5, crdtEpoch: 1 }
  ] },
  { pathKey: "image.png", files: [
    { fileId: "file_3", relativePath: "IMAGE.png", version: 1, crdtEpoch: 1 },
    { fileId: "file_4", relativePath: "image.png", version: 2, crdtEpoch: 1 }
  ] }
];

function collisionRow(modal: RoomSettingsModal, fileId: string): HTMLElement {
  const row = modal.contentEl.querySelector<HTMLElement>(`[data-file-id="${fileId}"]`);
  if (!row) throw new Error(`Missing collision file: ${fileId}`);
  return row;
}

describe("RoomSettingsModal owner path recovery", () => {
  it("shows separate collision groups with explicit rename actions and original path spelling", async () => {
    const { modal, plugin } = harness();
    plugin.listRoomPathCollisions.mockResolvedValue(collisions);
    await open(modal);

    expect(plugin.listRoomPathCollisions).toHaveBeenCalledWith("daily");
    expect(modal.contentEl.querySelectorAll(".vault-rooms-path-collision-group")).toHaveLength(2);
    for (const group of collisions) {
      for (const file of group.files) {
        const row = collisionRow(modal, file.fileId);
        expect(row.textContent).toContain(file.relativePath);
        expect(row.querySelector<HTMLInputElement>("input")?.value).toBe(file.relativePath);
        expect(button(row, "Rename file")).toBeDefined();
      }
    }
    expect(plugin.renameRoomFile).not.toHaveBeenCalled();
  });

  it("does not offer or request collision recovery for a server manager who does not own the room", async () => {
    const { modal, plugin } = harness();
    plugin.getActiveServer.mockReturnValue({ userId: "server-owner" });
    plugin.listRoomPathCollisions.mockResolvedValue(collisions);
    await open(modal);

    expect(plugin.canManageRoom()).toBe(true);
    expect(plugin.listRoomPathCollisions).not.toHaveBeenCalled();
    expect(modal.contentEl.querySelector(".vault-rooms-path-collisions")).toBeNull();
    expect(button(modal.contentEl, "Save room settings")).toBeDefined();
  });

  it("uses the stable file ID and preserves a chosen Unicode spelling, then refreshes the groups", async () => {
    const { modal, plugin } = harness();
    plugin.listRoomPathCollisions.mockResolvedValueOnce(collisions).mockResolvedValueOnce([]);
    await open(modal);
    const row = collisionRow(modal, "file_2");
    const input = row.querySelector<HTMLInputElement>("input")!;
    input.value = "Notes/Cafe\u0301 Recovery.md";
    input.dispatchEvent(new Event("input"));

    button(row, "Rename file").click();
    await vi.waitFor(() => expect(plugin.listRoomPathCollisions).toHaveBeenCalledTimes(2));

    expect(plugin.renameRoomFile).toHaveBeenCalledExactlyOnceWith("daily", {
      fileId: "file_2", relativePath: "Notes/Cafe\u0301 Recovery.md"
    });
    expect(modal.contentEl.querySelector(".vault-rooms-path-collision-group")).toBeNull();
    expect(Notice).toHaveBeenCalledWith("File renamed. Its content and history are preserved.");
  });

  it.each(["CON.md", "Notes/note.md ", "Notes/name?.md", "../note.md"])(
    "rejects the invalid portable path %s before sending a rename",
    async (relativePath) => {
      const { modal, plugin } = harness();
      plugin.listRoomPathCollisions.mockResolvedValue(collisions);
      await open(modal);
      const row = collisionRow(modal, "file_2");
      const input = row.querySelector<HTMLInputElement>("input")!;
      input.value = relativePath;
      input.dispatchEvent(new Event("input"));

      button(row, "Rename file").click();
      await Promise.resolve();

      expect(plugin.renameRoomFile).not.toHaveBeenCalled();
      expect(Notice).toHaveBeenCalledWith(expect.any(String));
      expect(input.value).toBe(relativePath);
    }
  );

  it("keeps an entered path after a rejected rename so the owner can correct it", async () => {
    const { modal, plugin } = harness();
    plugin.listRoomPathCollisions.mockResolvedValue(collisions);
    plugin.renameRoomFile.mockRejectedValue(new Error("A file with that name already exists in this room."));
    await open(modal);
    const input = collisionRow(modal, "file_2").querySelector<HTMLInputElement>("input")!;
    input.value = "Notes/Other.md";
    input.dispatchEvent(new Event("input"));

    button(collisionRow(modal, "file_2"), "Rename file").click();
    await vi.waitFor(() => expect(Notice).toHaveBeenCalledWith("A file with that name already exists in this room."));

    expect(collisionRow(modal, "file_2").querySelector<HTMLInputElement>("input")?.value).toBe("Notes/Other.md");
    expect(button(collisionRow(modal, "file_2"), "Rename file").disabled).toBe(false);
    expect(plugin.listRoomPathCollisions).toHaveBeenCalledTimes(1);
  });

  it("disables recovery inputs while the rename is pending", async () => {
    const { modal, plugin } = harness();
    plugin.listRoomPathCollisions.mockResolvedValue(collisions);
    let finishRename!: () => void;
    plugin.renameRoomFile.mockImplementation(() => new Promise<void>((resolve) => { finishRename = resolve; }));
    await open(modal);
    const input = collisionRow(modal, "file_2").querySelector<HTMLInputElement>("input")!;
    input.value = "Notes/Recovered.md";
    input.dispatchEvent(new Event("input"));

    button(collisionRow(modal, "file_2"), "Rename file").click();

    const rows = Array.from(modal.contentEl.querySelectorAll<HTMLElement>("[data-file-id]"));
    for (const row of rows) {
      expect(row.querySelector<HTMLInputElement>("input")?.disabled).toBe(true);
      expect(row.querySelector<HTMLButtonElement>("button")?.disabled).toBe(true);
    }
    button(collisionRow(modal, "file_1"), "Rename file").click();
    expect(plugin.renameRoomFile).toHaveBeenCalledTimes(1);
    finishRename();
    await vi.waitFor(() => expect(plugin.listRoomPathCollisions).toHaveBeenCalledTimes(2));
  });

  it("keeps ordinary room settings usable when an old server cannot list collisions", async () => {
    const { modal, plugin } = harness();
    plugin.listRoomPathCollisions.mockRejectedValue(Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" }));
    await open(modal);

    expect(button(modal.contentEl, "Save room settings")).toBeDefined();
    expect(modal.contentEl.textContent).toContain("Can edit · everything here");
    expect(modal.contentEl.textContent).toContain("File name recovery is unavailable. Try again, or ask whoever hosts this server to update it.");
    expect(Notice).not.toHaveBeenCalled();
  });

  it("lets the owner retry a failed collision load", async () => {
    const { modal, plugin } = harness();
    plugin.listRoomPathCollisions.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(collisions);
    await open(modal);

    button(modal.contentEl, "Try again").click();
    await vi.waitFor(() => expect(modal.contentEl.querySelectorAll(".vault-rooms-path-collision-group")).toHaveLength(2));

    expect(plugin.listRoomPathCollisions).toHaveBeenCalledTimes(2);
    expect(modal.contentEl.textContent).not.toContain("File name recovery is unavailable.");
  });

  it("does not refill a closed modal when a pending rename succeeds", async () => {
    const { modal, plugin } = harness();
    plugin.listRoomPathCollisions.mockResolvedValue(collisions);
    let finishRename!: () => void;
    plugin.renameRoomFile.mockImplementation(() => new Promise<void>((resolve) => { finishRename = resolve; }));
    await open(modal);
    const input = collisionRow(modal, "file_2").querySelector<HTMLInputElement>("input")!;
    input.value = "Notes/Recovered.md";
    input.dispatchEvent(new Event("input"));
    button(collisionRow(modal, "file_2"), "Rename file").click();
    modal.onClose();

    finishRename();
    await vi.waitFor(() => expect(Notice).toHaveBeenCalledWith("File renamed. Its content and history are preserved."));

    expect(modal.contentEl.childElementCount).toBe(0);
    expect(plugin.listRoomPathCollisions).toHaveBeenCalledTimes(1);
  });

  it("keeps a policy pushed while Manage is open when saving an unrelated change", async () => {
    const { modal, plugin, updateRoomSettings } = harness([acl()], { blockExecutables: false, blockedFileExtensions: ["exe"] });
    await open(modal);
    // applyRoomFilePolicy updates this same room object in place.
    plugin.visibleRooms[0]!.blockExecutables = true;
    plugin.visibleRooms[0]!.blockedFileExtensions = ["exe", "sh"];
    const name = modal.contentEl.querySelector<HTMLInputElement>("input")!;
    name.value = "Renamed room";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    button(modal.contentEl, "Save room settings").click();
    await Promise.resolve();
    expect(updateRoomSettings).toHaveBeenCalledOnce();
    const sent = (updateRoomSettings.mock.calls as unknown as Array<[string, Record<string, unknown>]>)[0]![1];
    expect(sent).not.toHaveProperty("blockExecutables");
    expect(sent).not.toHaveProperty("blockedFileExtensions");
  });
});
