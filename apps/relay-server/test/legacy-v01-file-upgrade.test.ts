import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openRelayDb } from "../src/db/db.js";
import { RelayRepository } from "../src/db/repositories/relayRepository.js";
import { openSqlJsDb } from "../src/db/sqlJsAdapter.js";
import { LEGACY_V01_SCHEMA, RELEASED_V01_SCHEMA, seedLegacyV01Data } from "./fixtures/legacyV01.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDbPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "vault-rooms-v01-"));
  temporaryDirectories.push(directory);
  return join(directory, "relay.sqlite");
}

async function writeLegacyDb(path: string): Promise<void> {
  const db = await openSqlJsDb(path);
  db.exec(LEGACY_V01_SCHEMA);
  seedLegacyV01Data(db);
  await db.close();
}

async function writeReleasedV01Db(path: string): Promise<void> {
  const db = await openSqlJsDb(path);
  db.exec(`${RELEASED_V01_SCHEMA}
    insert into users values ('usr_owner', 'Owner', null, '2026-01-01', '2026-01-01');
    insert into server_meta values ('owner_user_id', 'usr_owner');
    insert into devices values ('dev_owner', 'usr_owner', 'Mac', 'release-token-hash', null, null, '2026-01-01');
  `);
  await db.close();
}

describe("standalone v0.1 file upgrade", () => {
  it("uses the v0.1 backup to allow a legacy delete of the edited original while protecting a reused name", async () => {
    const dbPath = temporaryDbPath();
    await writeLegacyDb(dbPath);
    const source = await openSqlJsDb(dbPath);
    source.exec(`
      insert into files values ('file_b', 'room_a', 'reused.md', 'file', 'markdown', 1, 'sha-b', 5, null, 'usr_owner', '2026-01-12', '2026-01-12');
      insert into files values ('file_c', 'room_a', 'revived.md', 'file', 'markdown', 1, 'sha-c', 5, null, 'usr_owner', '2026-01-12', '2026-01-12');
      insert into file_versions values ('ver_b', 'file_b', 1, 'sha-b', 5, 'blob_a', 'usr_owner', '2026-01-12');
      insert into file_versions values ('ver_c', 'file_c', 1, 'sha-c', 5, 'blob_a', 'usr_owner', '2026-01-12');
    `);
    await source.close();
    const originalBackup = readFileSync(dbPath);
    const oldRelay = await openRelayDb(dbPath);
    const actor = { roomId: "room_a", actorUserId: "usr_owner" };
    const oldRepo = new RelayRepository(oldRelay);
    // Simulate an upgrade before baselines existed, followed by normal whole-file writes.
    oldRelay.exec("delete from audit_events where action = 'file.legacy_delete_baseline'");
    const edited = oldRepo.writeFile({ ...actor, relativePath: "note.md", baseVersion: 1, content: "edited under 0.2" });
    oldRepo.renameFile({ ...actor, oldRelativePath: "reused.md", relativePath: "moved.md" });
    const replacement = oldRepo.writeFile({ ...actor, relativePath: "reused.md", baseVersion: 0, content: "replacement" });
    const replacementId = oldRepo.getFile(actor.roomId, "reused.md")!.id;
    oldRepo.deleteFile({ ...actor, relativePath: "revived.md", baseVersion: 1 });
    const revived = oldRepo.writeFile({ ...actor, relativePath: "revived.md", baseVersion: 0, content: "revived replacement" });
    oldRepo.setRoomCrdtEnabled({ ...actor, enabled: true });
    const epoch = oldRepo.bumpFileCrdtEpoch("file_a");
    expect(oldRepo.materializeCrdtContent({ ...actor, fileId: "file_a", epoch, content: "later live edit" })?.version)
      .toBe(edited.version + 1);
    await oldRelay.close();

    const db = await openRelayDb(dbPath);
    try {
      const repo = new RelayRepository(db);
      expect(() => repo.deleteFile({ ...actor, relativePath: "reused.md", baseVersion: replacement.version, legacyDelete: true }))
        .toThrow(expect.objectContaining({ code: "VERSION_CONFLICT" }));
      expect(repo.getFile(actor.roomId, "reused.md")).toMatchObject({ id: replacementId, deleted_at: null });
      expect(() => repo.deleteFile({ ...actor, relativePath: "revived.md", baseVersion: revived.version, legacyDelete: true }))
        .toThrow(expect.objectContaining({ code: "VERSION_CONFLICT" }));
      expect(repo.getFile(actor.roomId, "revived.md")).toMatchObject({ id: "file_c", deleted_at: null });
      expect(repo.deleteFile({ ...actor, relativePath: "note.md", baseVersion: edited.version, legacyDelete: true }).version)
        .toBe(edited.version + 2);
    } finally {
      await db.close();
    }
    expect(readFileSync(`${dbPath}.bak-v1`)).toEqual(originalBackup);
  });

  it.each(["missing", "corrupt", "foreign"] as const)("keeps an edited legacy note when its backup is %s", async (backup) => {
    const dbPath = temporaryDbPath();
    await writeLegacyDb(dbPath);
    const db = await openRelayDb(dbPath);
    db.exec("delete from audit_events where action = 'file.legacy_delete_baseline'");
    const actor = { roomId: "room_a", actorUserId: "usr_owner" };
    const relativePath = "note.md";
    const edited = new RelayRepository(db).writeFile({ ...actor, relativePath, baseVersion: 1, content: "edited under 0.2" });
    await db.close();

    if (backup === "missing") rmSync(`${dbPath}.bak-v1`);
    if (backup === "corrupt") writeFileSync(`${dbPath}.bak-v1`, "not a database");
    if (backup === "foreign") {
      const foreign = await openSqlJsDb(`${dbPath}.bak-v1`);
      foreign.exec("update teams set owner_user_id = 'usr_member'");
      await foreign.close();
    }

    const reopened = await openRelayDb(dbPath);
    try {
      const repo = new RelayRepository(reopened);
      expect(() => repo.deleteFile({ ...actor, relativePath, baseVersion: edited.version, legacyDelete: true }))
        .toThrow(expect.objectContaining({ code: "VERSION_CONFLICT" }));
      expect(repo.getFile(actor.roomId, relativePath)).toMatchObject({ id: "file_a", deleted_at: null });
    } finally {
      await reopened.close();
    }
  });

  it("backs up and marks the exact released v0.1 schema before additive security migration", async () => {
    const dbPath = temporaryDbPath();
    await writeReleasedV01Db(dbPath);
    const originalBytes = readFileSync(dbPath);

    const migrated = await openRelayDb(dbPath);
    expect(migrated.prepare("select token_hash, token_security from devices where id = 'dev_owner'").get()).toEqual({
      token_hash: "release-token-hash",
      token_security: "plain"
    });
    expect(migrated.prepare("select value from server_meta where key = 'legacy_v01_migrated'").get()).toEqual({ value: "1" });
    await migrated.close();

    expect(readFileSync(`${dbPath}.bak-v1`)).toEqual(originalBytes);
  });

  it("keeps the active file, writes a one-time byte backup, and migrates the original data", async () => {
    const dbPath = temporaryDbPath();
    await writeLegacyDb(dbPath);
    const originalBytes = readFileSync(dbPath);

    const migrated = await openRelayDb(dbPath);
    expect(migrated.prepare("select token_hash from devices where id = 'dev_owner'").get()).toEqual({ token_hash: "owner-token-hash" });
    expect(migrated.prepare("select value from server_meta where key = 'owner_user_id'").get()).toEqual({ value: "usr_owner" });
    await migrated.close();

    expect(readFileSync(`${dbPath}.bak-v1`)).toEqual(originalBytes);
    const backup = await openSqlJsDb(`${dbPath}.bak-v1`);
    expect(backup.prepare("select team_id from devices where id = 'dev_owner'").get()).toEqual({ team_id: "team_a" });
    await backup.close();

    const reopened = await openRelayDb(dbPath);
    expect(reopened.prepare("select count(*) as count from rooms").get()).toEqual({ count: 1 });
    await reopened.close();
    expect(readFileSync(`${dbPath}.bak-v1`)).toEqual(originalBytes);
  });

  it("recovers an already-archived legacy database when the replacement database is empty", async () => {
    const dbPath = temporaryDbPath();
    const empty = await openRelayDb(dbPath);
    await empty.close();
    await writeLegacyDb(`${dbPath}.bak-v1`);
    const fixedBackupTime = new Date("2000-01-01T00:00:00.000Z");
    utimesSync(`${dbPath}.bak-v1`, fixedBackupTime, fixedBackupTime);
    const backupMtimeBefore = statSync(`${dbPath}.bak-v1`).mtimeMs;

    const recovered = await openRelayDb(dbPath);
    expect(recovered.prepare("select token_hash from devices where id = 'dev_owner'").get()).toEqual({ token_hash: "owner-token-hash" });
    expect(recovered.prepare("select count(*) as count from files").get()).toEqual({ count: 1 });
    await recovered.close();
    expect(statSync(`${dbPath}.bak-v1`).mtimeMs).toBe(backupMtimeBefore);
  });

  it("quarantines a different valid v0.1 backup and creates the byte-identical active backup", async () => {
    const dbPath = temporaryDbPath();
    await writeLegacyDb(dbPath);
    const activeBytes = readFileSync(dbPath);
    await writeReleasedV01Db(`${dbPath}.bak-v1`);
    const foreignBackupBytes = readFileSync(`${dbPath}.bak-v1`);

    const migrated = await openRelayDb(dbPath);
    await migrated.close();

    expect(readFileSync(`${dbPath}.bak-v1`)).toEqual(activeBytes);
    expect(readFileSync(`${dbPath}.bak-v1.invalid`)).toEqual(foreignBackupBytes);
  });

  it("quarantines an unparsable canonical backup and continues upgrading the valid active database", async () => {
    const dbPath = temporaryDbPath();
    await writeLegacyDb(dbPath);
    const activeBytes = readFileSync(dbPath);
    const corruptBackup = Buffer.from("not a sqlite database");
    writeFileSync(`${dbPath}.bak-v1`, corruptBackup);

    const migrated = await openRelayDb(dbPath);
    expect(migrated.prepare("select token_hash from devices where id = 'dev_owner'").get()).toEqual({ token_hash: "owner-token-hash" });
    await migrated.close();

    expect(readFileSync(`${dbPath}.bak-v1`)).toEqual(activeBytes);
    expect(readFileSync(`${dbPath}.bak-v1.invalid`)).toEqual(corruptBackup);
  });
});
