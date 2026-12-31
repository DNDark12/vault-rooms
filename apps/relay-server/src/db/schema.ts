import { EXECUTABLE_FILE_EXTENSIONS, normalizeBlockedFileExtensions, type ContentType, type TeamRole } from "@vault-rooms/protocol";

export type TeamRow = {
  id: string;
  slug: string;
  name: string;
  owner_user_id: string;
  created_at: string;
  updated_at: string;
};

export type UserRow = {
  id: string;
  display_name: string;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
};

export type DeviceRow = {
  id: string;
  user_id: string;
  display_name: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  last_transport: "http" | "https" | null;
  token_security: "plain" | "tls";
  created_at: string;
};

export type DevicePrincipalRow = {
  device_id: string;
  device_display_name: string;
  device_revoked_at: string | null;
  user_id: string;
  user_display_name: string;
  user_revoked_at: string | null;
  server_owner_id: string | null;
  token_security: "plain" | "tls";
};

export type InviteRow = {
  id: string;
  team_id: string | null;
  room_id: string | null;
  permission_preset: "reader" | "editor" | null;
  created_by_user_id: string;
  token_hash: string;
  role: "member" | "admin" | null;
  expires_at: string;
  max_uses: number;
  use_count: number;
  revoked_at: string | null;
  created_at: string;
};

export type MemberRow = {
  user_id: string;
  display_name: string;
  role: TeamRole;
  revoked_at: string | null;
};

export type RoomRow = {
  id: string;
  name: string;
  type: "file" | "folder";
  source_path: string;
  mount_name: string;
  owner_user_id: string;
  conflict_policy: "keep_both" | "owner_wins";
  created_at: string;
  updated_at: string;
  /** SQLite CRDT opt-in flag; only eligible Markdown files use it. */
  crdt_enabled: 0 | 1;
  /** Refuse programs, scripts and other files that can run code (isExecutableFileType). New rooms start at 1;
   *  rooms created before this column existed keep sharing every file type (0). */
  block_executables: 0 | 1;
  /** JSON list of the extensions this room blocks while block_executables is on. Null: EXECUTABLE_FILE_EXTENSIONS. */
  blocked_file_extensions: string | null;
};

const blockedTypeCache = new Map<string, { list: readonly string[]; set: ReadonlySet<string> }>();
// Sorted like a saved list, so clients can compare the two directly.
const DEFAULT_BLOCKED_TYPES = { list: [...EXECUTABLE_FILE_EXTENSIONS].sort(), set: new Set(EXECUTABLE_FILE_EXTENSIONS) };

/** The extensions a room blocks while blocking is on. A stored list that no longer parses falls back to the default. */
export function roomBlockedFileTypes(room: Pick<RoomRow, "blocked_file_extensions">): { list: readonly string[]; set: ReadonlySet<string> } {
  const stored = room.blocked_file_extensions;
  if (stored === null) return DEFAULT_BLOCKED_TYPES;
  const cached = blockedTypeCache.get(stored);
  if (cached) return cached;
  let list: string[] | null = null;
  try {
    list = normalizeBlockedFileExtensions(JSON.parse(stored));
  } catch {
    list = null;
  }
  const parsed = list ? { list, set: new Set(list) } : DEFAULT_BLOCKED_TYPES;
  // Few distinct lists exist at once; dropping them all keeps this bounded without bookkeeping.
  if (blockedTypeCache.size >= 64) blockedTypeCache.clear();
  blockedTypeCache.set(stored, parsed);
  return parsed;
}

export type RoomCapabilityRow = {
  id: string;
  room_id: string;
  plugin_id: string;
  display_name: string;
  mode: "required" | "recommended" | "optional";
  min_version: string | null;
};

export type AclRuleRow = {
  id: string;
  room_id: string;
  subject_type: "user" | "team";
  subject_id: string;
  effect: "allow" | "deny";
  permissions_json: string;
  path_pattern: string;
  created_at: string;
};

export type FileRow = {
  id: string;
  room_id: string;
  relative_path: string;
  kind: "file" | "folder";
  content_type: ContentType;
  version: number;
  sha256: string | null;
  deleted_sha256?: string | null;
  size_bytes: number | null;
  deleted_at: string | null;
  updated_by_user_id: string | null;
  updated_at: string;
  created_at: string;
  /** Current CRDT epoch; bumped on delete or recreate to isolate stale state. */
  crdt_epoch: number;
  /** Real decoded size; null until legacy backfill completes. */
  raw_size_bytes: number | null;
  path_key: string;
  path_collision: 0 | 1;
};

export type CrdtUpdateRow = {
  id: string;
  file_id: string;
  epoch: number;
  seq: number;
  update_blob: string;
  created_at: string;
};

export type CrdtSnapshotRow = {
  id: string;
  file_id: string;
  epoch: number;
  state_vector: string;
  snapshot_blob: string;
  up_to_seq: number;
  created_at: string;
};

export type CrdtOperationReceiptRow = {
  room_id: string;
  operation_id: string;
  device_id: string;
  operation_kind: "create" | "rename";
  payload_hash: string;
  result_json: string;
  created_at: string;
};

export type FileVersionWithContentRow = {
  id: string;
  file_id: string;
  version: number;
  sha256: string;
  size_bytes: number;
  content_storage_key: string;
  created_by_user_id: string;
  created_at: string;
  content: string | null;
  /** Real decoded size; null until legacy backfill completes. */
  raw_size_bytes: number | null;
  /** Raw-byte address in the external blob store. */
  blob_key: string | null;
};

/** Exact stored-content usage, maintained transactionally and recomputed at startup. */
export type StorageUsageRow = {
  id: 1;
  blob_bytes: number;
  recomputed_at: string;
};

export type AuditEventRow = {
  id: string;
  team_id: string | null;
  actor_type: "user" | "device" | "system";
  actor_id: string;
  action: string;
  resource_type: string;
  resource_id: string;
  metadata_json: string;
  ip_address: string | null;
  created_at: string;
};
