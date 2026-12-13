import { Notice, PluginSettingTab, Setting, type App } from "obsidian";
import { cleanName, parseAddress } from "@vault-rooms/secure";
import { NotHandedOver, PORT_SPAN, type MeshService } from "../mesh/meshService.js";
import type VaultRoomsPlugin from "../plugin.js";
import { confirmAction, CreateWorkspaceModal, JoinModal } from "./modals.js";
import { pendingAction } from "./actions.js";

/**
 * What leaving means: on a computer whose workspace couldn't be opened, or that is out of it already, only its data
 * here goes. With a warning when this is the only computer of the only admin, or of a room's managers, or it made
 * invites not used yet.
 */
export function leaveWarning(svc: MeshService | null): string {
  if (!svc) return "This deletes the workspace data and this computer's keys from this vault. Your files stay. You can join again with a new invite.\n\nIf this vault is also opened on another computer (a network share, or a synced folder), don't: the data is the other computer's, and Vault Rooms would stop working there. Use a vault of this computer's own instead.";
  if (!svc.isMember()) return "This deletes the workspace data and this computer's keys from this vault. Your files stay.";
  const base = "Leave on this computer? Once your latest changes have reached the others, so they stay in the rooms, this computer is taken out of the workspace and its workspace data and keys are deleted here. Your files stay but no longer sync.";
  const warnings: string[] = [];
  if (svc.isLastAdminDevice()) warnings.push("You are the workspace's only admin, and this is your only computer in it, so it stays listed: after you leave, nobody can invite people, remove anyone or change the workspace's settings. Make someone else an admin first.");
  const orphaned = svc.roomsLeftUnmanaged(svc.me.deviceId).map((roomId) => `"${svc.roomName(roomId) ?? roomId}"`);
  if (orphaned.length) warnings.push(`This is the last computer of the managers of ${orphaned.join(", ")}: after you leave, no one can change their members any more (an admin could only delete them). Make someone else a manager there first.`);
  // Revoking a computer withdraws the invites it made: one for this person's next computer among them.
  if (Object.values(svc.node.chain.state.invites).some((invite) => invite.dev === svc.me.deviceId && invite.used === undefined)) warnings.push("Invites made on this computer that haven't been used yet stop working when it leaves. If one is for another computer of yours, join with that computer first.");
  return [base, ...warnings].join("\n\n");
}

export class RoomsSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: VaultRoomsPlugin
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const svc = this.plugin.service;
    const ws = this.plugin.settings.mesh.workspace;
    // Whatever stopped the workspace, or sharing, from starting: shown until it starts.
    const notSyncing = () => {
      if (this.plugin.serviceError)
        new Setting(containerEl)
          .setName("Not syncing")
          .setDesc(this.plugin.serviceError)
          .addButton((button) =>
            button.setButtonText("Try again").onClick(async () => {
              button.setDisabled(true);
              await this.plugin.restartService();
              this.display();
            })
          );
    };
    if (!ws) {
      // Settings that can't be read may well name a workspace: nothing is offered that would be saved over them.
      if (this.plugin.settingsUnreadable) return notSyncing();
      new Setting(containerEl)
        .setName("Workspace")
        .setDesc("This vault doesn't belong to a workspace yet.")
        .addButton((button) => button.setButtonText("Create").onClick(() => new CreateWorkspaceModal(this.plugin).open()))
        .addButton((button) => button.setButtonText("Join with an invite link").onClick(() => new JoinModal(this.plugin).open()));
      return;
    }
    const state = svc?.state;
    new Setting(containerEl).setName("Workspace").setDesc(state ? `${state.name} · you are ${state.users[ws.userId]?.name ?? "?"} on ${state.devices[ws.deviceId]?.name ?? "this computer"}` : "Not running.");
    notSyncing();

    if (svc && svc.isMember()) {
      new Setting(containerEl).setName("Your name").addText((text) => {
        text.setValue(state!.users[ws.userId]?.name ?? "");
        text.inputEl.addEventListener("change", () => {
          const name = cleanName(text.getValue());
          if (name) void this.apply(() => svc.renameUser(ws.userId, name));
        });
      });
      if (svc.isAdmin()) {
        new Setting(containerEl)
          .setName("Who may share folders as rooms")
          .addDropdown((dropdown) =>
            dropdown
              .addOptions({ admins: "Admins only", members: "Everyone in the workspace" })
              .setValue(state!.roomCreation)
              .onChange((value) => void this.apply(() => svc.setRoomCreation(value as "admins" | "members")))
          );
      }
    }

    new Setting(containerEl)
      .setName("Folder for rooms shared with you")
      .setDesc("New rooms you're added to appear here, each in its own folder. You can move a room's folder later.")
      .addText((text) => {
        text.setValue(this.plugin.settings.mountRoot);
        text.inputEl.addEventListener("change", async () => {
          const value = text.getValue().trim() || "Rooms";
          const problem = this.plugin.mountRootProblem(value);
          if (problem) {
            new Notice(problem, 8000);
            text.setValue(this.plugin.settings.mountRoot);
            return;
          }
          this.plugin.settings.mountRoot = value;
          await this.plugin.persist();
          this.plugin.retryUnplaced();
        });
      });

    new Setting(containerEl)
      .setName("Port")
      .setDesc(`The first port other computers connect to: the first free one of it and the next ${PORT_SPAN - 1} is used${svc?.listeningPort ? ` (now ${svc.listeningPort})` : ""}, never another. Every computer needs an inbound firewall rule for Obsidian on these ports (local network only). Takes effect after restarting Obsidian.`)
      .addText((text) => {
        const valid = (value: string) => {
          const port = Number(value.trim());
          return Number.isInteger(port) && port >= 1024 && port <= 65535 - PORT_SPAN + 1 ? port : null;
        };
        // Saved as typed (settings can close without the field losing focus); said only once the field is left.
        text.setValue(String(ws.port)).onChange(async (value) => {
          const port = valid(value);
          if (port === null || port === ws.port) return;
          ws.port = port;
          delete ws.boundPort;
          await this.plugin.persist();
        });
        text.inputEl.addEventListener("change", () => {
          if (valid(text.getValue()) !== null) return;
          new Notice(`A port is a whole number from 1024 to ${65535 - PORT_SPAN + 1}. Kept ${ws.port}.`, 8000);
          text.setValue(String(ws.port));
        });
      });

    new Setting(containerEl)
      .setName("Computers to connect to by address")
      .setDesc("Only needed where automatic discovery doesn't reach (multicast blocked): one host:port per line.")
      .addTextArea((text) => {
        const lines = (value: string) => value.split(/\s+/).filter(Boolean);
        // Saved as typed, addresses only; what isn't one is said once the field is left.
        text.setValue(ws.peers.join("\n")).onChange(async (value) => {
          ws.peers = lines(value).filter((line) => parseAddress(line) !== null);
          await this.plugin.persist();
        });
        text.inputEl.addEventListener("change", () => {
          const wrong = lines(text.getValue()).filter((line) => parseAddress(line) === null);
          if (wrong.length > 0) new Notice(`Not an address (host:port), left out: ${wrong.join(", ")}`, 8000);
        });
      });

    new Setting(containerEl)
      .setName("Leave the workspace on this computer")
      .setDesc("Takes this computer out of the workspace once your latest changes have reached the others, and deletes its workspace data and keys from this vault. Your files stay but no longer sync. To join again you need a new invite.")
      .addButton((button) =>
        button
          .setButtonText("Leave")
          .setWarning()
          .onClick(async () => {
            if (!(await confirmAction(this.app, "Leave the workspace", leaveWarning(svc), "Leave"))) return;
            const leave = async () => {
              const progress = new Notice("Leaving: making sure the others have your latest changes…", 0);
              let problem: NotHandedOver | null = null;
              try {
                await this.plugin.leaveWorkspace();
              } catch (error) {
                if (!(error instanceof NotHandedOver)) throw error;
                problem = error;
              } finally {
                progress.hide();
              }
              // Leaving now would lose work, or leave this computer listed: said, and done only if still wanted.
              if (problem && (await confirmAction(this.app, "Leave anyway?", problem.message, "Leave anyway"))) await this.plugin.leaveWorkspace(true);
            };
            await pendingAction(leave, button, () => this.display());
          })
      );
  }

  private async apply(action: () => Promise<void>): Promise<void> {
    await pendingAction(action, undefined, () => { new Notice("Saved."); });
  }
}
