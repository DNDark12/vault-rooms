import { describe, expect, it } from "vitest";
import {
  deviceTokenSecretId,
  persistSettingsWithDeviceTokens,
  restoreDeviceTokens,
  secretStoreFrom,
  type SecretStore
} from "./deviceTokenStorage.js";
import { DEFAULT_SETTINGS, migrateVaultRoomsSettings, type ServerConnection, type VaultRoomsSettings } from "./settings.js";

const ID_PATTERN = /^[a-z0-9-]+$/;

function memoryStore(initial: Record<string, string> = {}): SecretStore {
  const secrets = new Map(Object.entries(initial));
  return {
    getSecret: (id) => secrets.get(id) ?? null,
    setSecret: (id, secret) => {
      if (!ID_PATTERN.test(id)) throw new Error(`invalid id ${id}`);
      secrets.set(id, secret);
    }
  };
}

function server(id: string, deviceToken: string): ServerConnection {
  return {
    id,
    baseUrl: "https://192.168.1.20:8788",
    userId: "user",
    userDisplayName: "Ana",
    deviceId: id,
    deviceName: "Laptop",
    deviceToken,
    isServerOwner: false,
    status: "active",
    securityMode: "pinned-tls",
    appliedRotationIds: []
  };
}

function settingsWith(...servers: ServerConnection[]): VaultRoomsSettings {
  return { ...DEFAULT_SETTINGS, servers, activeServerId: servers[0]?.id };
}

async function save(settings: VaultRoomsSettings, store: SecretStore | undefined, previous?: Map<string, string>) {
  let data!: VaultRoomsSettings;
  await persistSettingsWithDeviceTokens(settings, store, async (saved) => { data = saved; }, previous);
  return data;
}

/** What Obsidian would hand back from loadData() after saveData(): a JSON round trip. */
function roundTrip(settings: VaultRoomsSettings): VaultRoomsSettings {
  return migrateVaultRoomsSettings(JSON.parse(JSON.stringify(settings))).settings;
}

describe("device token storage", () => {
  it("derives SecretStorage ids Obsidian accepts from any device id", () => {
    for (const id of ["dev_Abc123", "Ünïcode device", "a".repeat(300)]) {
      expect(deviceTokenSecretId(id)).toMatch(ID_PATTERN);
    }
    expect(deviceTokenSecretId("dev_a")).not.toBe(deviceTokenSecretId("dev_b"));
  });

  it("keeps tokens out of data.json and restores them on load", async () => {
    const store = memoryStore();
    const live = settingsWith(server("dev_a", "tr_dev_secret_a"), server("dev_b", "tr_dev_secret_b"));

    const persisted = await save(live, store);

    expect(JSON.stringify(persisted)).not.toContain("tr_dev_secret");
    expect(live.servers[0]?.deviceToken).toBe("tr_dev_secret_a");
    const loaded = roundTrip(persisted);
    expect(restoreDeviceTokens(loaded, store)).toBe(false);
    expect(loaded.servers.map((entry) => entry.deviceToken)).toEqual(["tr_dev_secret_a", "tr_dev_secret_b"]);
    expect(loaded.servers.some((entry) => entry.credentialsMissing)).toBe(false);
    expect(JSON.stringify(loaded)).not.toContain("deviceTokenInSecretStorage");
  });

  it("clears a staged token if readback fails and the settings save falls back to plaintext", async () => {
    const store = memoryStore();
    let stagedId = "";
    let failReadback = true;
    const persisted = await save(settingsWith(server("dev_a", "new-token")), {
      setSecret(id, value) {
        stagedId = id;
        store.setSecret(id, value);
      },
      getSecret(id) {
        if (id === stagedId && failReadback) {
          failReadback = false;
          throw new Error("temporarily unavailable");
        }
        return store.getSecret(id);
      }
    });
    expect(persisted.servers[0]?.deviceToken).toBe("new-token");
    expect(store.getSecret(stagedId)).toBe("");
  });

  it("asks for an immediate save when data.json from 0.2.x still holds plaintext tokens", () => {
    const loaded = roundTrip(settingsWith(server("dev_a", "tr_dev_plain")));

    expect(restoreDeviceTokens(loaded, memoryStore())).toBe(true);
    expect(loaded.servers[0]?.deviceToken).toBe("tr_dev_plain");
  });

  it("flags a token that is gone from SecretStorage instead of inventing one", async () => {
    const persisted = await save(settingsWith(server("dev_a", "tr_dev_a")), memoryStore());
    const otherComputer = memoryStore();
    const loaded = roundTrip(persisted);

    restoreDeviceTokens(loaded, otherComputer);

    expect(loaded.servers[0]?.deviceToken).toBe("");
    expect(loaded.servers[0]?.credentialsMissing).toBe(true);
    const savedAgain = await save(loaded, otherComputer) as VaultRoomsSettings & {
      servers: Array<ServerConnection & { deviceTokenInSecretStorage?: true }>;
    };
    expect(savedAgain.servers[0]?.deviceTokenInSecretStorage).toBe(true);
    expect(savedAgain.servers[0]?.credentialsMissing).toBeUndefined();
  });

  it("finds the token again after a session in which SecretStorage couldn't be reached", async () => {
    const store = memoryStore();
    const firstSave = await save(settingsWith(server("dev_a", "tr_dev_a")), store);

    // A start where secret storage isn't available: the token can't be read, and settings are saved meanwhile.
    const unavailableSession = roundTrip(firstSave);
    restoreDeviceTokens(unavailableSession, undefined);
    expect(unavailableSession.servers[0]?.credentialsMissing).toBe(true);
    // The 401 for the empty token shows "No access" for this session only.
    unavailableSession.servers[0]!.status = "revoked";
    unavailableSession.servers[0]!.revokedForMissingCredentials = true;
    const savedWhileUnavailable = await save(unavailableSession, undefined);
    expect(savedWhileUnavailable.servers[0]).toMatchObject({ status: "active", deviceToken: "" });
    expect(savedWhileUnavailable.servers[0]).not.toHaveProperty("revokedForMissingCredentials");
    expect(JSON.stringify(savedWhileUnavailable)).not.toContain("tr_dev_a");

    const nextSession = roundTrip(savedWhileUnavailable);
    restoreDeviceTokens(nextSession, store);
    expect(nextSession.servers[0]?.deviceToken).toBe("tr_dev_a");
    expect(nextSession.servers[0]?.status).toBe("active");
    expect(nextSession.servers[0]?.credentialsMissing).toBeUndefined();
  });

  it("keeps the token in data.json when SecretStorage is unavailable or refuses it", async () => {
    const live = settingsWith(server("dev_a", "tr_dev_a"));
    const refusing: SecretStore = {
      getSecret: () => null,
      setSecret: () => {
        throw new Error("storage unavailable");
      }
    };

    expect((await save(live, undefined)).servers[0]?.deviceToken).toBe("tr_dev_a");
    expect((await save(live, refusing)).servers[0]?.deviceToken).toBe("tr_dev_a");
    expect(secretStoreFrom({})).toBeUndefined();
    expect(secretStoreFrom(undefined)).toBeUndefined();
  });

  it("blanks the token of a removed connection but leaves other plugins' secrets alone", async () => {
    const store = memoryStore({ "openai-api-key": "sk-other-plugin" });
    const generations = await persistSettingsWithDeviceTokens(
      settingsWith(server("dev_a", "tr_dev_a"), server("dev_b", "tr_dev_b")), store, async () => {}
    );

    await save(settingsWith(server("dev_a", "tr_dev_a")), store, generations);

    expect(store.getSecret(deviceTokenSecretId("dev_a", generations.get("dev_a")))).toBe("tr_dev_a");
    expect(store.getSecret(deviceTokenSecretId("dev_b", generations.get("dev_b")))).toBe("");
    expect(store.getSecret("openai-api-key")).toBe("sk-other-plugin");
  });
});
