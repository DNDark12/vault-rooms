import { createHash, randomBytes } from "node:crypto";
import type { ServerConnection, VaultRoomsSettings } from "./settings.js";

/**
 * Device tokens live in Obsidian's SecretStorage (since 1.11.4), not in `data.json`: SecretStorage is kept outside
 * the vault folder, so vault backups, Git and a synced `.obsidian` folder no longer carry a working login, and a
 * vault copied to another computer can't act as this device. `data.json` keeps the connection with an empty token
 * and a per-token generation. Legacy boolean markers use the original device-only key.
 *
 * When SecretStorage is unavailable or refuses a write, the token stays in `data.json` as before: losing the only
 * copy of a login is worse than keeping it in plaintext.
 */
export type SecretStore = {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
};

/** Persisted form of a connection; `credentialsMissing` and `revokedForMissingCredentials` are runtime-only. */
export type PersistedServerConnection = ServerConnection & { deviceTokenInSecretStorage?: true; deviceTokenGeneration?: string };

const SECRET_PREFIX = "vault-rooms-device-";

/** SecretStorage ids are lowercase letters, digits and dashes; a hash fits any device id into that. */
export function deviceTokenSecretId(serverConnectionId: string, generation = ""): string {
  const key = generation ? JSON.stringify([serverConnectionId, generation]) : serverConnectionId;
  return SECRET_PREFIX + createHash("sha256").update(key).digest("hex").slice(0, 32);
}

export function secretStoreFrom(app: unknown): SecretStore | undefined {
  const store = (app as { secretStorage?: Partial<SecretStore> } | undefined)?.secretStorage;
  return store &&
    typeof store.getSecret === "function" &&
    typeof store.setSecret === "function"
    ? (store as SecretStore)
    : undefined;
}

/**
 * Fills in tokens kept in SecretStorage after `data.json` was loaded. A connection whose token is gone (Obsidian's
 * app data cleared, or this `data.json` came from another computer) is flagged `credentialsMissing` so a later 401
 * can say why. Returns true when `data.json` still holds plaintext tokens that should be moved on the next save.
 */
export function restoreDeviceTokens(
  settings: VaultRoomsSettings,
  store: SecretStore | undefined,
  generations?: Map<string, string>
): boolean {
  let plaintextToMove = false;
  for (const server of settings.servers as PersistedServerConnection[]) {
    const inSecretStorage = server.deviceTokenInSecretStorage === true;
    delete server.deviceTokenInSecretStorage;
    if (!inSecretStorage) {
      if (store && server.deviceToken) plaintextToMove = true;
      continue;
    }
    const generation = server.deviceTokenGeneration ?? "";
    generations?.set(server.id, generation);
    const token = readSecret(store, deviceTokenSecretId(server.id, generation));
    if (token) {
      server.deviceToken = token;
      delete server.credentialsMissing;
    } else {
      server.deviceToken = "";
      server.credentialsMissing = true;
    }
  }
  return plaintextToMove;
}

/**
 * Keep the old URL, pin and credential paired until saveData commits their replacement.
 * A crash during a TLS upgrade must leave the old HTTP settings unable to read the TLS token.
 */
export async function persistSettingsWithDeviceTokens(
  settings: VaultRoomsSettings,
  store: SecretStore | undefined,
  saveData: (settings: VaultRoomsSettings) => Promise<void>,
  previous: ReadonlyMap<string, string> = new Map()
): Promise<Map<string, string>> {
  const next = new Map<string, string>();
  const staged = new Map<string, string>();
  const retired = new Map<string, string>();
  try {
    const servers = (settings.servers as PersistedServerConnection[]).map((server): PersistedServerConnection => {
      const { credentialsMissing, revokedForMissingCredentials, deviceTokenGeneration, ...persisted } = server;
      let generation = previous.get(server.id) ?? deviceTokenGeneration ?? "";
      if (credentialsMissing && !server.deviceToken) {
        // Storage may only be unavailable this session. Keep the exact reference for next startup.
        if (revokedForMissingCredentials) persisted.status = "active";
      } else {
        if (!store || !server.deviceToken) return persisted;
        if (readSecret(store, deviceTokenSecretId(server.id, generation)) !== server.deviceToken) {
          generation = randomBytes(16).toString("hex");
          const id = deviceTokenSecretId(server.id, generation);
          staged.set(id, server.deviceToken);
          try {
            store.setSecret(id, server.deviceToken);
            if (store.getSecret(id) !== server.deviceToken) {
              retired.set(id, server.deviceToken);
              return persisted;
            }
          } catch {
            retired.set(id, server.deviceToken);
            return persisted;
          }
        }
      }
      next.set(server.id, generation);
      return {
        ...persisted, deviceToken: "", deviceTokenInSecretStorage: true,
        ...(generation ? { deviceTokenGeneration: generation } : {})
      };
    });
    for (const [serverId, generation] of previous) {
      if (next.get(serverId) === generation) continue;
      const id = deviceTokenSecretId(serverId, generation);
      const token = readSecret(store, id);
      if (token) retired.set(id, token);
    }
    await saveData({ ...settings, servers });
  } catch (error) {
    if (store) for (const [id, token] of staged) clearSecretIfUnchanged(store, id, token);
    throw error;
  }
  if (store) for (const [id, token] of retired) clearSecretIfUnchanged(store, id, token);
  return next;
}

function readSecret(store: SecretStore | undefined, id: string): string | null {
  try {
    return store?.getSecret(id) || null;
  } catch {
    return null;
  }
}

/** SecretStorage has no delete, so use an empty value to clear a secret. */
function clearSecretIfUnchanged(store: SecretStore, id: string, expected: string): void {
  try {
    if (store.getSecret(id) === expected) store.setSecret(id, "");
  } catch {
    // SecretStorage can become unavailable during saveData. Preserve the settings write's result.
  }
}
