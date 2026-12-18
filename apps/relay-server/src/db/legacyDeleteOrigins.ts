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

/** Recover provenance for v0.1 notes whose later whole-file edits were audited but whose creation was not. */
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
  if (!files.length) return;

  let backup: LegacyArchive | undefined;
  try {
    backup = await inspectBackup(readLegacyArchive);
  } catch {
    // An unreadable archive cannot establish a file's origin.
    return;
  }
  if (!backup || backup.ownerId !== owner.value) return;

  db.transaction(() => {
    const insert = db.prepare(`
      insert into audit_events(id, team_id, actor_type, actor_id, action, resource_type, resource_id, metadata_json, ip_address, created_at)
      values (?, null, 'system', 'relay', 'file.legacy_delete_baseline', 'file', ?, ?, null, ?)
    `);
    const now = new Date().toISOString();
    for (const file of files) {
      const archived = backup.files.get(JSON.stringify([file.room_id, file.path_key]));
      if (!archived || archived.deleted_at !== null || archived.id !== file.id ||
          archived.relative_path !== file.relative_path || archived.created_at !== file.created_at ||
          !Number.isSafeInteger(archived.version) || archived.version < 1 || archived.version > file.version) continue;
      insert.run(createId("aud"), file.id, JSON.stringify({
        roomId: file.room_id, relativePath: file.relative_path, version: archived.version
      }), now);
    }
    db.prepare("insert into server_meta(key, value) values (?, ?)").run(migration, now);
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
