import { describe, expect, it, vi } from "vitest";
import { deviceTokenSecretId } from "./deviceTokenStorage.js";
import VaultRoomsPlugin from "./main.js";
import { DEFAULT_SETTINGS, type PersistedVaultRoomsSettings, type ServerConnection, type VaultRoomsSettings } from "./settings.js";

vi.mock("obsidian", async (importOriginal) => ({
  ...await importOriginal<typeof import("obsidian")>(),
  Plugin: class Plugin {},
  ItemView: class ItemView {},
  Modal: class Modal {},
  PluginSettingTab: class PluginSettingTab {},
  SuggestModal: class SuggestModal {}
}));
vi.mock("./controllers/ServerConnectionManager.js", () => ({ ServerConnectionManager: class ServerConnectionManager {} }));

function connection(id: string, deviceToken: string): ServerConnection {
  return {
    id, deviceId: id, baseUrl: "http://127.0.0.1:8787", userId: "owner", userDisplayName: "Owner",
    deviceName: "Mac", deviceToken, isServerOwner: true, status: "active", securityMode: "plain",
    appliedRotationIds: []
  };
}

async function loadedPlugin() {
  const oldId = deviceTokenSecretId("old");
  const otherVaultId = deviceTokenSecretId("other-vault");
  const secrets = new Map([
    [oldId, "old-token"], [otherVaultId, "other-vault-token"], ["other-plugin-key", "other-plugin-token"]
  ]);
  let readable = false;
  const secretStorage = {
    getSecret(id: string) {
      if (!readable) throw new Error("storage temporarily unavailable");
      return secrets.get(id) ?? null;
    },
    setSecret: (id: string, value: string) => { secrets.set(id, value); }
  };
  const plugin = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
  let data: PersistedVaultRoomsSettings = {
    ...structuredClone(DEFAULT_SETTINGS),
    activeServerId: "old",
    servers: [{ ...connection("old", ""), deviceTokenInSecretStorage: true }]
  };
  const saveData = vi.fn(async (settings: VaultRoomsSettings) => {
    data = structuredClone(settings);
  });
  Object.assign(plugin, { app: { secretStorage }, loadData: async () => structuredClone(data), saveData });
  await plugin.loadSettings();
  readable = true;
  return { plugin, saveData, secrets, oldId, otherVaultId };
}

describe("saveSettings device token persistence", () => {
  it("never resolves a staged TLS credential through the old HTTP settings during a crash", async () => {
    const { plugin, saveData, secrets, oldId } = await loadedPlugin();
    await plugin.loadSettings();
    const write = saveData.getMockImplementation()!;
    saveData.mockImplementationOnce(async (next) => {
      // Restart before saveData commits. Only the old JSON is durable at this point.
      expect([...secrets.values()]).toContain("tls-token");
      const restarted = Object.create(VaultRoomsPlugin.prototype) as VaultRoomsPlugin;
      Object.assign(restarted, { app: plugin.app, loadData: plugin.loadData });
      await restarted.loadSettings();
      expect(restarted.settings.servers[0]).toMatchObject({ securityMode: "plain", deviceToken: "old-token" });
      await write(next);
    });
    plugin.settings.servers = [{ ...connection("old", "tls-token"), baseUrl: "https://localhost:8788", securityMode: "pinned-tls" }];
    await plugin.saveSettings();
    expect(secrets.get(oldId)).toBe("");
    await plugin.loadSettings();
    expect(plugin.settings.servers[0]).toMatchObject({ securityMode: "pinned-tls", deviceToken: "tls-token" });
    await plugin.saveSettings();
    await plugin.loadSettings();
    expect(plugin.settings.servers[0]?.deviceToken).toBe("tls-token");
  });

  it("preserves the old login and rolls back the replacement token when data.json cannot be written", async () => {
    const { plugin, saveData, secrets, oldId, otherVaultId } = await loadedPlugin();
    expect(plugin.settings.servers[0]?.credentialsMissing).toBe(true);
    plugin.settings.servers = [connection("new", "replacement-token")];
    saveData.mockRejectedValueOnce(new Error("disk full"));

    await expect(plugin.saveSettings()).rejects.toThrow("disk full");

    expect(secrets.get(oldId)).toBe("old-token");
    expect([...secrets.values()]).not.toContain("replacement-token");
    expect(secrets.get(otherVaultId)).toBe("other-vault-token");
    await plugin.loadSettings();
    expect(plugin.settings.servers[0]?.deviceToken).toBe("old-token");
  });

  it("clears the removed login after data.json is saved and keeps another vault's login", async () => {
    const { plugin, saveData, secrets, oldId, otherVaultId } = await loadedPlugin();
    plugin.settings.servers = [connection("new", "replacement-token")];
    saveData.mockImplementationOnce(async (settings) => {
      expect(secrets.get(oldId)).toBe("old-token");
      expect(settings.servers[0]).toMatchObject({ deviceToken: "", deviceTokenInSecretStorage: true });
    });

    await plugin.saveSettings();

    expect(secrets.get(oldId)).toBe("");
    expect([...secrets.values()]).toContain("replacement-token");
    expect(secrets.get(otherVaultId)).toBe("other-vault-token");
    expect(secrets.get("other-plugin-key")).toBe("other-plugin-token");
  });

  it("restores the previous token when saving a changed token under the same ID fails", async () => {
    const { plugin, saveData, secrets, oldId } = await loadedPlugin();
    plugin.settings.servers = [connection("old", "replacement-token")];
    saveData.mockRejectedValueOnce(new Error("disk full"));

    await expect(plugin.saveSettings()).rejects.toThrow("disk full");

    expect(secrets.get(oldId)).toBe("old-token");
  });

  it("finishes rollback before writing newer settings with the same token ID", async () => {
    const { plugin, saveData, secrets, oldId } = await loadedPlugin();
    let startWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => { startWrite = resolve; });
    let rejectWrite!: (error: Error) => void;
    const stalledWrite = new Promise<void>((_, reject) => { rejectWrite = reject; });
    saveData.mockImplementationOnce(() => {
      startWrite();
      return stalledWrite;
    });
    plugin.settings.servers = [connection("old", "first-replacement-token")];
    const failure = expect(plugin.saveSettings()).rejects.toThrow("disk full");
    await writeStarted;
    plugin.settings.servers = [connection("old", "second-replacement-token")];
    saveData.mockImplementationOnce(async () => {
      expect(secrets.get(oldId)).toBe("old-token");
      expect([...secrets.values()]).not.toContain("first-replacement-token");
      expect([...secrets.values()]).toContain("second-replacement-token");
    });
    const laterSave = plugin.saveSettings();
    const tokenWhileFirstWriteIsPending = secrets.get(oldId);

    rejectWrite(new Error("disk full"));
    await failure;
    await laterSave;

    expect(tokenWhileFirstWriteIsPending).toBe("old-token");
    expect(secrets.get(oldId)).toBe("");
    expect([...secrets.values()]).toContain("second-replacement-token");
  });
});
