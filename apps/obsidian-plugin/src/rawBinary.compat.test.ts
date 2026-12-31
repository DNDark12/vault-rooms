import { requestUrl, type RequestUrlParam } from "obsidian";
import { canonicalBase64Sha256 } from "@vault-rooms/protocol";
import { describe, expect, it, vi } from "vitest";
import { NONCANONICAL_BINARY } from "../../relay-server/test/fixtures/noncanonical-binary.js";
import { startRelay030 } from "../test/fakeRelay030.js";
import {
  Device, MOUNT, Peer030, WatchedVault, quiet, sha256Text030, startRelay, type JoinResponse, type ListedFile, type Relay
} from "../test/mixedVersionWorld.js";
import { deviceTokenSecretId } from "./deviceTokenStorage.js";
import { migrateVaultRoomsSettings, type PersistedVaultRoomsSettings, type VaultRoomsSettings } from "./settings.js";
import type { MountedFileState } from "./syncClient.js";

vi.mock("sql.js/dist/sql-wasm-browser.wasm", () => ({ default: new Uint8Array() }));

/*
 * 0.3.0's comparison logic, copied from 07a8b00 so that a change to the current engine cannot move the
 * baseline: apps/obsidian-plugin/src/syncClient.ts (sha256, readContent, arrayBufferToBase64,
 * reconcileLocalEdits, pushLocalChange), the skip in RoomMountController.mountRoom and the pull condition in
 * RoomSyncSocket.reconcileSnapshot.
 */
const readContent030 = (bytes: Uint8Array, relativePath: string) => Buffer.from(bytes).toString(relativePath.endsWith(".md") ? "utf8" : "base64");
const isDirty030 = (tracked: MountedFileState, content: string) => sha256Text030(content) !== tracked.localSha256;
const mountSkips030 = (tracked: MountedFileState | undefined, file: ListedFile) => Boolean(tracked && !tracked.dirty && tracked.serverVersion === file.version);
const snapshotPulls030 = (local: MountedFileState | undefined, file: ListedFile) =>
  !local || local.serverVersion !== file.version || local.serverSha256 !== file.sha256;
const pushIsNoop030 = (current: MountedFileState | undefined, content: string) => current?.serverSha256 === sha256Text030(content);

/** Everything 0.3.0 would do on its next start and mount with this tracking, disk and relay state. */
function actionsOf030(files: Record<string, MountedFileState>, disk: Record<string, number[]>, listed: ListedFile[]): string[] {
  const actions: string[] = [];
  for (const file of listed) {
    const tracked = files[file.relativePath];
    if (file.deleted) {
      if (tracked && tracked.serverSha256 !== null) actions.push(`delete ${file.relativePath}`);
      continue;
    }
    if (snapshotPulls030(tracked, file)) actions.push(`pull ${file.relativePath} from the snapshot`);
    if (!tracked) continue;
    const content = readContent030(Uint8Array.from(disk[file.relativePath]!), file.relativePath);
    if (tracked.dirty || isDirty030(tracked, content)) actions.push(`mark ${file.relativePath} as edited`);
    if (!mountSkips030(tracked, file)) actions.push(`pull ${file.relativePath} while mounting`);
    if (!pushIsNoop030(tracked, content)) actions.push(`push ${file.relativePath}`);
  }
  for (const path of Object.keys(disk)) {
    if (!listed.some((file) => file.relativePath === path)) actions.push(`upload ${path} as a new file`);
  }
  return actions;
}

const bytes = (...values: number[]) => Uint8Array.from(values);

/**
 * The data.json that 0.3.0 saved after `playHistory`, from running 07a8b00's own plugin and relay classes on
 * that history: canonical binary entries that were pulled, received live, uploaded and edited. With
 * SecretStorage the file holds no device token.
 */
const DATA_JSON_030 = {
  servers: [
    {
      id: "dev_sKsSPMwUiYEAoBc5",
      baseUrl: "http://127.0.0.1:54911",
      userId: "usr_tsaYojVn-ZyaLOxx",
      userDisplayName: "Device",
      deviceId: "dev_sKsSPMwUiYEAoBc5",
      deviceName: "Device laptop",
      deviceToken: "",
      isServerOwner: false,
      status: "active",
      securityMode: "plain",
      appliedRotationIds: [],
      deviceTokenInSecretStorage: true,
      deviceTokenGeneration: "663baefd4be5fc7549bd3703f132dfe7"
    }
  ],
  unrecognizedServers: [],
  mountRoot: "Vault Rooms",
  debounceMs: 300,
  mountedRooms: {
    room_cCd1WilmczFGC5eR: {
      roomId: "room_cCd1WilmczFGC5eR",
      serverId: "dev_sKsSPMwUiYEAoBc5",
      mountPath: "Vault Rooms/Room",
      files: {
        LICENSE: {
          serverVersion: 1,
          serverSha256: "7626dd24f1b1407333cb4d7381c3bd8a0b336a477d41caae62eed4bd902c88d5",
          localSha256: "7626dd24f1b1407333cb4d7381c3bd8a0b336a477d41caae62eed4bd902c88d5",
          dirty: false
        },
        "docs/report.pdf": {
          serverVersion: 1,
          serverSha256: "dbfa18bd58967cef3b6ee76cf09a5d839f9fbf298489c56215a4aac64d47884e",
          localSha256: "dbfa18bd58967cef3b6ee76cf09a5d839f9fbf298489c56215a4aac64d47884e",
          dirty: false
        },
        "empty.bin": {
          serverVersion: 1,
          serverSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          localSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          dirty: false
        },
        "notes.md": {
          serverVersion: 1,
          serverSha256: "365d0b84ae63c2afc293dedd2b00bdf0dc8d6ef70c9297d90f9e5682ab0d72ee",
          localSha256: "365d0b84ae63c2afc293dedd2b00bdf0dc8d6ef70c9297d90f9e5682ab0d72ee",
          dirty: false
        },
        "photo.png": {
          serverVersion: 2,
          serverSha256: "55760aca27d65f28203899b66fd811c40a2ce1f2bbeb1b7f78efa78238358f35",
          localSha256: "55760aca27d65f28203899b66fd811c40a2ce1f2bbeb1b7f78efa78238358f35",
          dirty: false, localDeleted: false
        },
        "local.png": {
          serverVersion: 2,
          serverSha256: "b70035bb783a47bf61ac3ff70b005308e167ee984365690e638c1481b8ca2936",
          localSha256: "b70035bb783a47bf61ac3ff70b005308e167ee984365690e638c1481b8ca2936",
          dirty: false
        }
      },
      unmounted: false,
      canPushLocalEdits: true,
      crdtEnabled: false,
      blockExecutables: true,
      blockedFileExtensions: [
        "action", "app", "appimage", "applescript", "application", "appref-ms", "appx", "appxbundle", "bash", "bat", "chm",
        "cmd", "com", "command", "cpl", "csh", "deb", "desktop", "dll", "dmg", "doc", "docm", "dot", "dotm", "drv", "exe",
        "fish", "gadget", "hta", "htm", "html", "img", "inf", "iso", "jar", "jnlp", "js", "jse", "ksh", "library-ms", "lnk",
        "mht", "mhtml", "mpkg", "msc", "msi", "msix", "msixbundle", "msp", "mst", "ocx", "php", "pif", "pkg", "pl", "pot",
        "potm", "ppam", "pps", "ppsm", "ppt", "pptm", "ps1", "ps1xml", "psc1", "psd1", "psm1", "py", "pyw", "pyz", "rb",
        "reg", "rpm", "run", "scf", "scpt", "scptd", "scr", "sct", "settingcontent-ms", "sh", "shtml", "sldm", "svgz", "sys",
        "terminal", "tool", "url", "vb", "vbe", "vbs", "vhd", "vhdx", "workflow", "ws", "wsc", "wsf", "wsh", "xht", "xhtml",
        "xla", "xlam", "xls", "xlsb", "xlsm", "xlt", "xltm", "zsh"
      ],
      pathLocalCollisionKeys: [],
      pathCollisionPaths: [],
      pathCollisionKeys: [],
      pathRecoveryKeys: []
    }
  },
  roomMountPaths: {},
  server: {
    maxFileBytes: 5242880,
    maxStoredContentBytes: 268435456,
    autoStart: false
  },
  activeServerId: "dev_sKsSPMwUiYEAoBc5"
};
const ROOM_030 = DATA_JSON_030.mountedRooms["room_cCd1WilmczFGC5eR"];
const FILES_030: Record<string, MountedFileState> = ROOM_030.files;

/** Text from the fixture as it would be for this relay's room and device; only the identities differ. */
function rekey(json: string, relay: Relay, joined: JoinResponse): string {
  const [server] = DATA_JSON_030.servers;
  return json
    .replaceAll(ROOM_030.roomId, relay.roomId)
    .replaceAll(server!.baseUrl, relay.baseUrl)
    .replaceAll(server!.userId, joined.user.id)
    .replaceAll(server!.deviceId, joined.device.id);
}

async function uploadFirstFiles(peer: Peer030): Promise<void> {
  await peer.upload("photo.png", bytes(0xff, 0x00, 0x80));
  await peer.upload("docs/report.pdf", bytes(0x25, 0x50, 0x44, 0x46, 0xe2));
  await peer.upload("empty.bin", bytes());
  await peer.upload("LICENSE", bytes(0x4d, 0x49, 0x54, 0x0a));
  await peer.upload("notes.md", { text: "# Notes\n" });
  await peer.upload("gone.png", bytes(9, 9));
}

/** The room's life before the version change. `device` receives, uploads and edits; `peer` is on 0.3.0. */
async function playHistory(device: Device, peer: Peer030): Promise<void> {
  await uploadFirstFiles(peer);
  device.vault.files.set(`${MOUNT}/local.png`, bytes(1, 2));
  await device.start();
  await device.mount();
  await peer.upload("photo.png", bytes(0xfe, 0x01, 0x81, 0x7f));
  await peer.remove("gone.png");
  await quiet();
  await device.edit("local.png", bytes(1, 2, 3));
}

/** The same revisions with every upload from `peer`, for a device that already has them. */
async function uploadHistory(peer: Peer030): Promise<void> {
  await uploadFirstFiles(peer);
  await peer.upload("local.png", bytes(1, 2));
  await peer.upload("photo.png", bytes(0xfe, 0x01, 0x81, 0x7f));
  await peer.remove("gone.png");
  await peer.upload("local.png", bytes(1, 2, 3));
}

const EDITS = {
  photo1: bytes(0xff, 0x00, 0x80), photo2: bytes(0xfe, 0x01), photo3: bytes(0xfd, 0x02),
  theirs: bytes(0xfc, 0x03), mine: bytes(0xfb, 0x04), away: bytes(0xfa, 0x05)
};

describe("a Phase C client with a relay of either version", () => {
  it.each([
    ["0.3.0", "base64", "remote_file_change"],
    // The control: only the relay differs, so the same steps have to use the raw forms here.
    ["Phase C", "raw", "binary frame"]
  ])("mounts, syncs both ways, resolves a conflict and reconnects on a %s relay with %s transfers", async (version, kind, live) => {
    const relay = await (version === "0.3.0" ? startRelay030() : startRelay());
    const pinned = (expected: number) => (kind === "raw" ? `@${expected}` : "");
    const peer = await Peer030.join(relay, "Peer");
    const device = await Device.joined(relay, "Device");
    await peer.upload("photo.png", EDITS.photo1);
    const take = () => {
      const seen = { transfers: [...device.transfers], live: device.received.filter((type) => !/^(hello_ok|room_snapshot)$/.test(type)) };
      device.forgetTraffic();
      return seen;
    };

    await device.start();
    await device.mount();
    expect(take()).toEqual({ transfers: [`GET ${kind} photo.png${pinned(1)}`], live: [] });

    await device.edit("photo.png", EDITS.photo2);
    expect(take()).toEqual({ transfers: [`PUT ${kind} photo.png@1`], live: [] });
    expect(peer.tracked["photo.png"]).toMatchObject({ serverVersion: 2, serverSha256: canonicalBase64Sha256(EDITS.photo2) });
    expect([...peer.disk.get("photo.png")!]).toEqual([...EDITS.photo2]);

    await peer.upload("photo.png", EDITS.photo3);
    await quiet();
    expect(take()).toEqual({ transfers: [], live: [live] });
    expect(device.disk()).toEqual({ "photo.png": [...EDITS.photo3] });

    // The live message is missed, so the upload is based on a version that is no longer current.
    device.goOffline();
    await peer.upload("photo.png", EDITS.theirs);
    await device.edit("photo.png", EDITS.mine);
    const [copy, ...more] = device.conflictCopies();
    expect(more).toEqual([]);
    expect(device.disk()).toEqual({ "photo.png": [...EDITS.theirs], [copy!]: [...EDITS.mine] });
    // Base64 on both relays: what a relay supports is forgotten with the connection. The refusal carries the
    // server's copy, and that copy is written without a second upload.
    expect(take().transfers).toEqual(["PUT base64 photo.png@3"]);

    await peer.upload("photo.png", EDITS.away);
    await device.goOnline();
    expect(take()).toEqual({ transfers: [`GET ${kind} photo.png${pinned(5)}`], live: [] });
    expect(device.disk()["photo.png"]).toEqual([...EDITS.away]);
    const phaseCUrls = vi.mocked(requestUrl).mock.calls.map(([request]) => (request as RequestUrlParam).url).filter((url) => /[?&]ifVersion=|\/files\/raw/.test(url));
    expect(phaseCUrls.length > 0).toBe(kind === "raw");
  }, 20_000);
});

describe("a room with both client kinds", () => {
  it("leaves the same bytes and hash on every disk and on the relay, whoever uploaded", async () => {
    const relay = await startRelay();
    const [oldWriter, oldReader] = [await Peer030.join(relay, "Old writer"), await Peer030.join(relay, "Old reader")];
    const [rawWriter, rawReader] = [await Device.joined(relay, "Raw writer"), await Device.joined(relay, "Raw reader")];
    for (const device of [rawWriter, rawReader]) {
      await device.start();
      await device.mount();
    }
    await rawWriter.edit("from-raw.png", EDITS.photo1);
    await oldWriter.upload("from-old.png", EDITS.photo2);
    await quiet();

    const disk = { "from-raw.png": [...EDITS.photo1], "from-old.png": [...EDITS.photo2] };
    const hashes = { "from-raw.png": canonicalBase64Sha256(EDITS.photo1), "from-old.png": canonicalBase64Sha256(EDITS.photo2) };
    for (const device of [rawWriter, rawReader]) {
      expect(device.disk()).toEqual(disk);
      expect(device.received.filter((type) => type.startsWith("remote_file"))).toEqual([]);
      for (const [path, sha256] of Object.entries(hashes)) {
        expect(device.room.files[path]).toMatchObject({ serverVersion: 1, serverSha256: sha256, localSha256: sha256, dirty: false });
      }
    }
    expect(rawWriter.transfers).toEqual(["PUT raw from-raw.png@0"]);
    expect(rawWriter.received.filter((type) => type === "binary frame")).toHaveLength(1);
    expect(rawReader.transfers).toEqual([]);
    expect(rawReader.received.filter((type) => type === "binary frame")).toHaveLength(2);
    for (const peer of [oldWriter, oldReader]) {
      expect(Object.fromEntries([...peer.disk].map(([path, content]) => [path, [...content]]))).toEqual(disk);
      expect(peer.received).not.toContain("binary frame");
      expect(peer.received).not.toContain("remote_file_available");
    }
    expect(Object.fromEntries((await oldReader.list()).map(({ relativePath, sha256 }) => [relativePath, sha256]))).toEqual(hashes);
  }, 20_000);
});

describe("upgrading an unchanged 0.3.0 vault", () => {
  it("transfers nothing at startup, after a remount or when a synced file is only touched", async () => {
    const relay = await startRelay();
    const peer = await Peer030.join(relay, "Peer");
    await uploadHistory(peer);
    const listed = await peer.list();
    const live = listed.filter((file) => !file.deleted);
    // The fixture and this relay describe the same revisions; otherwise "no transfer" would prove nothing.
    expect(Object.fromEntries(live.map(({ relativePath, version, sha256 }) => [relativePath, [version, sha256]]))).toEqual(
      Object.fromEntries(Object.entries(FILES_030).map(([path, file]) => [path, [file.serverVersion, file.serverSha256]]))
    );
    const joined = await relay.join("Device");
    const dataJson = rekey(JSON.stringify(DATA_JSON_030), relay, joined);
    const vault = new WatchedVault();
    for (const { relativePath } of live) vault.files.set(`${MOUNT}/${relativePath}`, Uint8Array.from(peer.disk.get(relativePath)!));
    const [server] = DATA_JSON_030.servers;
    const device = Device.restarted(vault, dataJson, new Map([[deviceTokenSecretId(joined.device.id, server!.deviceTokenGeneration), joined.deviceToken]]));
    const before = device.disk();
    const unchanged = async (settings: unknown = JSON.parse(dataJson)) => {
      expect(device.transfers).toEqual([]);
      expect(device.received.filter((type) => !/^(hello_ok|room_snapshot)$/.test(type))).toEqual([]);
      expect(device.disk()).toEqual(before);
      expect(device.conflictCopies()).toEqual([]);
      expect(await peer.list()).toEqual(listed);
      expect(JSON.parse(device.dataJson)).toEqual(settings);
    };

    await device.start();
    await unchanged();

    await device.unmount();
    await device.mount();
    expect(device.requests).toContain("GET /files");
    await unchanged();

    for (const path of vault.files.keys()) vault.emit({ type: "modify", path });
    await quiet();
    // 0.3.0 also notes that a touched file is present; everything else about it stays.
    const touched = JSON.parse(dataJson) as VaultRoomsSettings;
    for (const file of Object.values(touched.mountedRooms[relay.roomId]!.files)) file.localDeleted = false;
    await unchanged(touched);
  }, 20_000);
});

describe("downgrading to 0.3.0", () => {
  it("keeps live tracking compatible and gives 0.3.0 no work for an acknowledged deletion", async () => {
    const relay = await startRelay();
    const peer = await Peer030.join(relay, "Peer");
    const device = await Device.joined(relay, "Device");
    await playHistory(device, peer);
    // The history did go over the Phase C lanes.
    expect(device.transfers.filter((entry) => entry.includes("photo.png") || entry.includes("local.png"))).toEqual(
      ["GET raw photo.png@1", "PUT raw local.png@0", "PUT raw local.png@1"]
    );
    expect(device.received).toContain("binary frame");

    const saved = JSON.parse(device.dataJson) as VaultRoomsSettings;
    const room = saved.mountedRooms[relay.roomId]!;
    expect(Object.keys(saved)).toEqual(Object.keys(DATA_JSON_030));
    expect(Object.keys(saved.servers[0]!)).toEqual(Object.keys(DATA_JSON_030.servers[0]!));
    expect(Object.keys(room)).toEqual(Object.keys(ROOM_030));
    const { "gone.png": tombstone, ...liveFiles } = room.files;
    expect(Object.keys(liveFiles).sort()).toEqual(Object.keys(FILES_030).sort());
    for (const [path, entry] of Object.entries(FILES_030)) expect(Object.keys(liveFiles[path]!)).toEqual(Object.keys(entry));
    expect(liveFiles).toEqual(FILES_030);
    // The older client recognizes a tombstone by its null server hash and ignores the added hash.
    expect(tombstone).toEqual({ serverVersion: 2, serverSha256: null, localSha256: null, dirty: false,
      deletedSha256: canonicalBase64Sha256(bytes(9, 9)) });

    // This is the current settings.ts. When the test was written (2026-12-22), `git diff 07a8b00` on that file was
    // empty, so 0.3.0 reads these settings the same way; a later change to it needs that check again.
    const sanitized = migrateVaultRoomsSettings(JSON.parse(device.dataJson) as PersistedVaultRoomsSettings);
    expect(sanitized.migratedLegacy).toBe(false);
    expect(sanitized.settings).toEqual(saved);

    const listed = await peer.list();
    expect(actionsOf030(room.files, device.disk(), listed)).toEqual([]);
    // The rules are not simply blind: one changed byte and one newer version are both noticed.
    expect(actionsOf030(room.files, { ...device.disk(), "photo.png": [0] }, listed)).toEqual(["mark photo.png as edited", "push photo.png"]);
    expect(actionsOf030(room.files, device.disk(), listed.map((file) => file.relativePath === "local.png" ? { ...file, version: 3 } : file)))
      .toEqual(["pull local.png from the snapshot", "pull local.png while mounting"]);
  }, 20_000);
});

describe("a version whose recorded hash belongs to noncanonical base64", () => {
  // What 07a8b00 does in the same steps, measured by running it: one read, then nothing.
  it("is read once by a mount that receives it, and a restart or remount neither reads nor pushes it again", async () => {
    const relay = await startRelay();
    const peer = await Peer030.join(relay, "Peer");
    await peer.upload("scan.png", { base64: NONCANONICAL_BINARY.base64 });
    const listed = await peer.list();
    expect(listed).toEqual([expect.objectContaining({ relativePath: "scan.png", version: 1, sha256: NONCANONICAL_BINARY.sha256 })]);
    const first = await Device.joined(relay, "Device");
    await first.start();
    await first.mount();
    expect(first.transfers).toEqual(["GET raw scan.png@1"]);

    const device = first.restart();
    await device.start();
    await device.unmount();
    await device.mount();
    expect(device.transfers).toEqual(["GET raw scan.png@1"]);
    expect(device.disk()).toEqual({ "scan.png": [...NONCANONICAL_BINARY.bytes] });
    expect(device.room.files["scan.png"]).toEqual(
      { serverVersion: 1, serverSha256: NONCANONICAL_BINARY.sha256, localSha256: NONCANONICAL_BINARY.canonicalSha256, dirty: false }
    );
    expect(await peer.list()).toEqual(listed);
  }, 20_000);

  // Inherited, and the same count as running 07a8b00: 0.3.0 kept the hash of the received text as the local one when
  // the change came in live. If Obsidian quit before the watcher acted, every later mount takes the file for an edit.
  it("is read again by every remount when 0.3.0 tracked it from a live change, but never pushed or copied", async () => {
    const relay = await startRelay();
    const peer = await Peer030.join(relay, "Peer");
    await peer.upload("scan.png", { base64: NONCANONICAL_BINARY.base64 });
    const listed = await peer.list();
    const first = await Device.joined(relay, "Device");
    await first.start();
    await first.mount();
    first.room.files["scan.png"] = { ...first.room.files["scan.png"]!, localSha256: NONCANONICAL_BINARY.sha256 };
    first.dataJson = JSON.stringify({ ...JSON.parse(first.dataJson), mountedRooms: first.settings.mountedRooms });
    first.forgetTraffic();

    const device = first.restart();
    await device.start();
    expect(device.transfers).toEqual([]);
    for (const _remount of [1, 2]) {
      device.forgetTraffic();
      await device.unmount();
      await device.mount();
      expect(device.transfers).toEqual(["GET raw scan.png@1"]);
      expect(device.room.files["scan.png"]).toEqual(
        { serverVersion: 1, serverSha256: NONCANONICAL_BINARY.sha256, localSha256: NONCANONICAL_BINARY.canonicalSha256, dirty: true }
      );
      expect(device.disk()).toEqual({ "scan.png": [...NONCANONICAL_BINARY.bytes] });
      expect(await peer.list()).toEqual(listed);
    }
  }, 20_000);

  // 0.3.0 also answers its own write with one upload: the recorded hash is not the one of the file on disk.
  it("costs an editor the one canonical revision 0.3.0 made of a live change, and no read", async () => {
    const relay = await startRelay();
    const peer = await Peer030.join(relay, "Peer");
    const first = await Device.joined(relay, "Device");
    await first.start();
    await first.mount();
    await peer.upload("scan.png", { base64: NONCANONICAL_BINARY.base64 });
    await quiet();
    expect(first.received).toContain("binary frame");
    expect(first.transfers).toEqual(["PUT raw scan.png@1"]);

    const device = first.restart();
    await device.start();
    await device.unmount();
    await device.mount();
    expect(device.transfers).toEqual(["PUT raw scan.png@1"]);
    expect(device.conflictCopies()).toEqual([]);
    expect(await peer.list()).toEqual([expect.objectContaining({ relativePath: "scan.png", version: 2, sha256: NONCANONICAL_BINARY.canonicalSha256 })]);
    expect([...peer.disk.get("scan.png")!]).toEqual([...NONCANONICAL_BINARY.bytes]);
  }, 20_000);
});
