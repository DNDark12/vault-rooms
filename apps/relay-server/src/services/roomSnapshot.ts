import { AppError, isCrdtEligiblePath, isLegacyEligiblePath, type SyncServerMessage } from "@vault-rooms/protocol";
import type { DevicePrincipal, RelayRepository } from "../db/repositories/relayRepository.js";
import type { FileRow, RoomRow } from "../db/schema.js";
import { hasRoomPermission } from "./policyService.js";

type RoomFileCapabilities = {
  extendedBinarySync?: boolean;
  portablePaths?: boolean;
};

function readableRoomFiles(repo: RelayRepository, principal: DevicePrincipal, room: RoomRow, capabilities: RoomFileCapabilities): FileRow[] {
  const aclRules = repo.listAclRulesForRoom(room.id);
  const files = repo.listFiles(room.id).filter(file => hasRoomPermission({ repo, principal, room, permission: "file:read", relativePath: file.relative_path, aclRules }) &&
    (capabilities.extendedBinarySync || isLegacyEligiblePath(file.relative_path)));
  if (!capabilities.portablePaths && files.some(file => file.path_collision && !file.deleted_at)) {
    throw new AppError("PATH_COLLISION", "Update the plugin and ask the room owner to rename the overlapping files before syncing.", 409);
  }
  return files;
}

function filterShadowedTombstones(files: FileRow[]): FileRow[] {
  // A tombstone must never cause a client to delete a live alias at the same portable key.
  const liveKeys = new Set(files.filter(file => !file.deleted_at).map(file => file.path_key));
  const newestDeleted = new Map<string, number>();
  for (const file of files)
    if (file.deleted_at)
      newestDeleted.set(file.path_key, Math.max(newestDeleted.get(file.path_key) ?? 0, file.version));
  const seenDeleted = new Set<string>();
  return files.filter(file => {
    if (!file.deleted_at)
      return true;
    if (liveKeys.has(file.path_key) || file.version !== newestDeleted.get(file.path_key) || seenDeleted.has(file.path_key))
      return false;
    seenDeleted.add(file.path_key);
    return true;
  });
}

export function visibleRoomFiles(repo: RelayRepository, principal: DevicePrincipal, room: RoomRow, capabilities: RoomFileCapabilities): FileRow[] {
  return filterShadowedTombstones(readableRoomFiles(repo, principal, room, capabilities));
}

export function roomSnapshot(repo: RelayRepository, principal: DevicePrincipal, room: RoomRow, capabilities: RoomFileCapabilities, requestId: string): Extract<SyncServerMessage, {
  type: "room_snapshot";
}> {
  const readable = readableRoomFiles(repo, principal, room, capabilities);
  const visible = filterShadowedTombstones(readable);
  const listed = new Set(visible.map(file => file.id));
  const deletedFileIdentities = room.crdt_enabled ? readable.flatMap(file =>
    file.deleted_at && file.crdt_epoch > 0 && !listed.has(file.id) && isCrdtEligiblePath(file.relative_path)
      ? [{ fileId: file.id, epoch: file.crdt_epoch }] : []) : [];
  return {
    type: "room_snapshot", requestId, roomId: room.id, crdtEnabled: Boolean(room.crdt_enabled),
    ...(deletedFileIdentities.length && { deletedFileIdentities }),
    files: visible.map(file => ({
      relativePath: file.relative_path, version: file.version, sha256: file.sha256, deleted: Boolean(file.deleted_at),
      ...(file.deleted_at && file.deleted_sha256 && { deletedSha256: file.deleted_sha256 }),
      ...(file.path_collision ? { pathCollision: true, fileId: file.id } : {}),
      ...(room.crdt_enabled && isCrdtEligiblePath(file.relative_path)
        ? { crdtEpoch: file.crdt_epoch, fileIdentity: { fileId: file.id, epoch: file.crdt_epoch } }
        : {})
    }))
  };
}
