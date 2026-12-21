import { createId, isCrdtEligiblePath, portablePathKey } from "@vault-rooms/protocol";
import { isV01Schema } from "./migrations.js";
import type { RelayDb, RelayDbReader } from "./sqlJsAdapter.js";

type Origin = {
  id: string;
  room_id: string;
  relative_path: string;
  version: number;
  created_at: string;
};

type LegacyArchive = {
  ownerId: string;
  files: Map<string, (Origin & { deleted_at: string | null }) | null>;
};

/** Records that a v0.1 note held a name it later left. A relay before 0.2.9 renamed it in place and audited
 * only the new name, so this archive record is the only trace of the old one. */
export const LEGACY_NAME_HELD = "file.legacy_name_held";

/** Recover provenance for v0.1 notes whose later whole-file edits were audited but whose creation was not,
 * and the names v0.1 notes held before an in-place rename. */
export async function recordLegacyDeleteOrigins(
  db: RelayDb,
  inspectBackup: (inspect: (backup: RelayDbReader) => LegacyArchive | undefined) => Promise<LegacyArchive | undefined>
): Promise<void> {
  const migration = "legacy_delete_origins_from_v01_backup";
  if (!db.prepare("select 1 from server_meta where key = 'legacy_v01_migrated' and value = '1'").get() ||
      db.prepare("select 1 from server_meta where key = ?").get(migration)) return;
  const owner = db.prepare("select value from server_meta where key = 'owner_user_id'").get() as { value: string } | undefined;
  if (!owner) return;

  // Ordinary edits and live materialization preserve the row's identity. A tombstone, a move,
  // or another structural audit event leaves the existing delete checks in place.
  const files = (db.prepare(`
    select f.id, f.room_id, f.relative_path, f.path_key, f.version, f.created_at
    from files f
    where f.kind = 'file' and f.deleted_at is null and f.path_collision = 0
      and not exists (select 1 from files other where other.room_id = f.room_id and other.path_key = f.path_key and other.id <> f.id)
      and exists (
        select 1 from audit_events e where e.resource_type = 'file' and e.resource_id = f.id
          and e.action <> 'file.crdt_materialized' and e.action = 'file.updated'
      )
      and not exists (
        select 1 from audit_events e where e.resource_type = 'file' and e.resource_id = f.id
          and e.action <> 'file.crdt_materialized' and e.action <> 'file.updated'
      )
  `).all() as Array<Origin & { path_key: string }>).filter(file => isCrdtEligiblePath(file.relative_path));
  // A note whose first audit is a rename came from v0.1 and left a name only the archive records.
  const renamedFromV01 = db.prepare(`
    select 1 from audit_events r where r.resource_type = 'file' and r.action = 'file.renamed'
      and not exists (
        select 1 from audit_events c where c.resource_type = 'file' and c.resource_id = r.resource_id
          and c.action in ('file.created', 'file.crdt_created')
      )
    limit 1
  `).get();
  // The audit-only baseline migration has already covered v0.1 notes without edits, so later startups can
  // only add revived tombstones, which no archive matches, and today's renames leave tombstones.
  const settle = () => db.prepare("insert into server_meta(key, value) values (?, ?)").run(migration, new Date().toISOString());
  if (!files.length && !renamedFromV01) {
    settle();
    return;
  }

  let backup: LegacyArchive | undefined;
  try {
    backup = await inspectBackup(readLegacyArchive);
  } catch {
    backup = undefined;
  }
  // Without the right archive nothing is recorded, and the next start looks again: an operator may put it back.
  if (!backup || backup.ownerId !== owner.value) return;
  const archive = backup;

  db.transaction(() => {
    const insert = db.prepare(`
      insert into audit_events(id, team_id, actor_type, actor_id, action, resource_type, resource_id, metadata_json, ip_address, created_at)
      values (?, null, 'system', 'relay', 'file.legacy_delete_baseline', 'file', ?, ?, null, ?)
    `);
    const now = new Date().toISOString();
    for (const file of files) {
      const archived = archive.files.get(JSON.stringify([file.room_id, file.path_key]));
      if (!archived || archived.deleted_at !== null || archived.id !== file.id ||
          archived.relative_path !== file.relative_path || archived.created_at !== file.created_at ||
          !Number.isSafeInteger(archived.version) || archived.version < 1 || archived.version > file.version) continue;
      insert.run(createId("aud"), file.id, JSON.stringify({
        roomId: file.room_id, relativePath: file.relative_path, version: archived.version
      }), now);
    }
    const heldName = db.prepare(`
      insert into audit_events(id, team_id, actor_type, actor_id, action, resource_type, resource_id, metadata_json, ip_address, created_at)
      values (?, null, 'system', 'relay', '${LEGACY_NAME_HELD}', 'file', ?, ?, null, ?)
    `);
    const current = new Map((db.prepare("select id, room_id, path_key from files").all() as Array<{ id: string; room_id: string; path_key: string }>)
      .map(row => [row.id, JSON.stringify([row.room_id, row.path_key])]));
    for (const [key, archived] of archive.files) {
      if (!archived || current.get(archived.id) === key || !Number.isSafeInteger(archived.version)) continue;
      heldName.run(createId("aud"), archived.id, JSON.stringify({
        roomId: (JSON.parse(key) as [string, string])[0], relativePath: archived.relative_path, version: archived.version
      }), now);
    }
    settle();
  })();
}

function readLegacyArchive(db: RelayDbReader): LegacyArchive | undefined {
  // The legacy security schema alone does not attest that this image predates the CRDT journal.
  if (!isV01Schema(db) || db.prepare("select 1 from pragma_table_info('files') where name = 'crdt_epoch'").get()) return;
  const hasMeta = db.prepare("select 1 from sqlite_master where type = 'table' and name = 'server_meta'").get();
  const saved = hasMeta
    ? db.prepare("select value from server_meta where key = 'owner_user_id'").get() as { value: string } | undefined
    : undefined;
  const team = saved ? undefined : db.prepare("select owner_user_id from teams order by created_at asc, id asc limit 1")
    .get() as { owner_user_id: string } | undefined;
  const ownerId = saved?.value ?? team?.owner_user_id;
  if (!ownerId) return;

  const hasShareId = db.prepare("select 1 from pragma_table_info('files') where name = 'share_id'").get();
  const roomColumn = hasShareId ? "share_id" : "room_id";
  const files: LegacyArchive["files"] = new Map();
  for (const file of db.prepare(`
    select id, ${roomColumn} as room_id, relative_path, version, created_at, deleted_at from files where kind = 'file'
  `).all() as Array<Origin & { deleted_at: string | null }>) {
    if (!isCrdtEligiblePath(file.relative_path)) continue;
    const key = JSON.stringify([file.room_id, portablePathKey(file.relative_path)]);
    files.set(key, files.has(key) ? null : file);
  }
  return { ownerId, files };
}
