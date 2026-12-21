import { afterEach, describe, expect, it } from "vitest";
import { runMigrations } from "../src/db/migrations.js";
import { RelayRepository } from "../src/db/repositories/relayRepository.js";
import { openSqlJsDb, type RelayDb } from "../src/db/sqlJsAdapter.js";

const databases: RelayDb[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.close();
});

/** A teammate renamed "X.md" on a relay before 0.2.9, which moved the row in place: no tombstone stayed at
 * the old name and the audit names only the new one. Then someone created a different note at "X.md". */
async function reusedAfterOldRename() {
  const db = await openSqlJsDb(":memory:");
  databases.push(db);
  runMigrations(db);
  const repo = new RelayRepository(db);
  const room = repo.createRoom({ name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", ownerUserId: "owner", capabilities: [], crdtEnabled: false });
  const actor = { roomId: room.id, actorUserId: "owner" };
  repo.writeFile({ ...actor, relativePath: "X.md", baseVersion: 0, content: "original" });
  repo.writeFile({ ...actor, relativePath: "Kept.md", baseVersion: 0, content: "never renamed" });
  const moved = repo.getFile(room.id, "X.md")!;
  db.prepare("update files set relative_path = 'Y.md', path_key = 'y.md' where id = ?").run(moved.id);
  db.prepare(`insert into audit_events(id, team_id, actor_type, actor_id, action, resource_type, resource_id, metadata_json, ip_address, created_at)
    values ('aud_old_rename', null, 'user', 'owner', 'file.renamed', 'file', ?, ?, null, ?)`)
    .run(moved.id, JSON.stringify({ roomId: room.id, relativePath: "Y.md", version: 1 }), new Date().toISOString());
  const replacement = repo.writeFile({ ...actor, relativePath: "X.md", baseVersion: 0, content: "teammate's new note" });
  repo.setRoomCrdtEnabled({ ...actor, enabled: true });
  return { repo, room, actor, replacement };
}

describe("a name freed by a rename on a relay before 0.2.9", () => {
  it.each([true, false])("keeps the new note from a stale delete without an identity (legacy request: %s)", async (legacyDelete) => {
    const { repo, room, actor, replacement } = await reusedAfterOldRename();
    // The stale device tracked the original note at version 1, the version the new note also has.
    expect(replacement.version).toBe(1);
    for (const relativePath of ["X.md", "x.md"]) {
      expect(() => repo.deleteFile({ ...actor, relativePath, baseVersion: 1, ...(legacyDelete ? { legacyDelete: true } : {}) }))
        .toThrow(expect.objectContaining({ code: "VERSION_CONFLICT" }));
    }
    expect(repo.getFile(room.id, "X.md")).toMatchObject({ deleted_at: null });
  });

  it("still deletes the new note for a request that names it, and other notes as before", async () => {
    const { repo, room, actor } = await reusedAfterOldRename();
    const current = repo.getFile(room.id, "X.md")!;
    expect(repo.deleteFile({ ...actor, relativePath: "Kept.md", baseVersion: 1, legacyDelete: true }).version).toBe(2);
    expect(repo.deleteFile({ ...actor, relativePath: "X.md", baseVersion: 1, identity: { fileId: current.id, epoch: current.crdt_epoch } }).version).toBe(2);
  });

  it("lets a device tracking the new note delete it once its version is past the old note's", async () => {
    const { repo, room, actor } = await reusedAfterOldRename();
    const epoch = repo.bumpFileCrdtEpoch(repo.getFile(room.id, "X.md")!.id);
    const edited = repo.materializeCrdtContent({ ...actor, fileId: repo.getFile(room.id, "X.md")!.id, epoch, content: "edited" })!;
    expect(repo.deleteFile({ ...actor, relativePath: "X.md", baseVersion: edited.version }).version).toBe(edited.version + 1);
  });

  it("leaves names freed by today's renames to their tombstones", async () => {
    const db = await openSqlJsDb(":memory:");
    databases.push(db);
    runMigrations(db);
    const repo = new RelayRepository(db);
    const room = repo.createRoom({ name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", ownerUserId: "owner", capabilities: [], crdtEnabled: false });
    const actor = { roomId: room.id, actorUserId: "owner" };
    repo.writeFile({ ...actor, relativePath: "X.md", baseVersion: 0, content: "original" });
    repo.renameFile({ ...actor, oldRelativePath: "X.md", relativePath: "Y.md" });
    const replacement = repo.writeFile({ ...actor, relativePath: "X.md", baseVersion: 0, content: "new note" });
    expect(() => repo.deleteFile({ ...actor, relativePath: "X.md", baseVersion: 1 })).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT" }));
    expect(repo.deleteFile({ ...actor, relativePath: "X.md", baseVersion: replacement.version }).version).toBe(replacement.version + 1);
  });
});
