import type { FileRow } from "../db/schema.js";
import { AppError, canonicalBase64Length, canonicalBase64Sha256, contentTypeForPath, rawSha256, type ContentType } from "@vault-rooms/protocol";
import type { BinaryFileWriteResult, FileDeleteResult, FileWriteResult, RelayRepository } from "../db/repositories/relayRepository.js";
import type { BlobStore } from "./blobStore.js";

/** Decodes transport content to raw stored bytes. */
export function decodeTransportContent(content: string, contentType: ContentType): Buffer {
  return contentType === "binary" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
}

/** Re-encodes raw bytes in the canonical wire format. */
export function encodeRawBytesAsTransportContent(bytes: Uint8Array, contentType: ContentType): string {
  return Buffer.from(bytes).toString(contentType === "binary" ? "base64" : "utf8");
}

export type ContentWriteService = {
  writeFile(input: {
    roomId: string;
    relativePath: string;
    baseVersion: number;
    content: string;
    actorUserId: string;
    /** Whether the caller may read this file: only then does a conflict carry the server's copy. */
    revealServerContent?: boolean;
    /** A whole-file-lane write, rechecked against the room's live-editing mode as it commits. */
    wholeFileLane?: boolean;
  }): Promise<FileWriteResult>;
  /** Writes a binary file from its original bytes. Metadata-only result and conflicts. */
  writeFileBytes(input: {
    roomId: string;
    relativePath: string;
    baseVersion: number;
    bytes: Uint8Array;
    actorUserId: string;
    revealServerContent?: boolean;
    wholeFileLane?: boolean;
  }): Promise<BinaryFileWriteResult & { rawSha256: string }>;
  /** Reads one exact revision as bytes; a stale `ifVersion` is a VERSION_CONFLICT. */
  readFileBytes(input: {
    roomId: string;
    relativePath: string;
    ifVersion?: number;
  }): Promise<{ file: FileRow; bytes: Uint8Array; rawSha256: string }>;
  materializeCrdtContent(input: {
    fileId: string;
    epoch: number;
    content: string;
    actorUserId: string;
  }): Promise<{ version: number; sha256: string } | null>;
  readFileContent(input: { roomId: string; relativePath: string }): Promise<{ file: FileRow; content: string }>;
  deleteFile(input: Parameters<RelayRepository["deleteFile"]>[0] & { revealServerContent?: boolean }): Promise<FileDeleteResult>;
  collectOrphanedBlobKeys(keys: string[]): Promise<void>;
  migrateLegacyContentBatch(batchSize: number): Promise<{ processedCount: number; done: boolean }>;
  sweepOrphanedBlobStoreBatch(batchSize: number): Promise<{ processedCount: number; done: boolean }>;
};

/** Coordinates blob I/O with synchronous metadata transactions. */
export function createContentWriteService(repo: RelayRepository, blobStore: BlobStore): ContentWriteService {
  let accessTail = Promise.resolve();

  const withBlobAccess = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = accessTail;
    let release!: () => void;
    accessTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };

  const collect = async (keys: string[] | undefined, bestEffort = false): Promise<void> => {
    const unreferenced = [...new Set(keys ?? [])].filter((key) => !repo.isBlobKeyReferenced(key));
    if (unreferenced.length === 0) {
      return;
    }
    // The in-memory image already dropped these references, but the on-disk one is written on a
    // delay and may still hold them. Persist it first: deleting before that lets a crash reopen
    // metadata that points at a blob which no longer exists. A failed flush keeps the blobs; the
    // orphan sweep reclaims them later.
    try {
      await repo.flush();
    } catch (error) {
      if (!bestEffort) throw error;
      return;
    }
    for (const key of unreferenced) {
      if (!repo.isBlobKeyReferenced(key)) {
        try {
          await blobStore.delete(key);
        } catch (error) {
          if (!bestEffort) throw error;
        }
      }
    }
  };

  /** The content and its fingerprint belong to callers who may read the file. */
  const withoutContent = (error: AppError): AppError =>
    new AppError(error.code, error.message, error.statusCode, { serverVersion: (error.details as { serverVersion?: number } | undefined)?.serverVersion });

  const enrichConflict = async (error: unknown, revealServerContent: boolean): Promise<never> => {
    if (!(error instanceof AppError) || error.code !== "VERSION_CONFLICT") {
      throw error;
    }
    if (!revealServerContent) throw withoutContent(error);
    const details = error.details as
      | { serverBlobKey?: string; serverContentType?: ContentType; serverVersion?: number; serverSha256?: string | null }
      | undefined;
    if (!details?.serverBlobKey || !details.serverContentType) {
      throw error;
    }
    const bytes = await blobStore.get(details.serverBlobKey);
    if (!bytes) {
      throw new Error(`Missing referenced blob: ${details.serverBlobKey}`);
    }
    throw new AppError(error.code, error.message, error.statusCode, {
      serverVersion: details.serverVersion,
      serverSha256: details.serverSha256,
      serverContent: encodeRawBytesAsTransportContent(bytes, details.serverContentType)
    });
  };

  const bytesConflict = (file: FileRow): AppError =>
    new AppError("VERSION_CONFLICT", "The file changed on the server before it could be read.", 409, {
      serverVersion: file.version,
      serverSha256: file.sha256
    });

  return {
    async writeFile(input) {
      return withBlobAccess(async () => {
        const { revealServerContent = false, ...write } = input;
        const bytes = decodeTransportContent(write.content, contentTypeForPath(write.relativePath));
        const blobKey = await blobStore.put(bytes);
        try {
          const result = await repo.withExclusiveAccess(() => repo.writeFile({ ...write, blobKey }));
          await collect(result.orphanedBlobKeys, true);
          const { orphanedBlobKeys: _ignored, ...publicResult } = result;
          return publicResult;
        } catch (error) {
          if (!repo.isBlobKeyReferenced(blobKey)) {
            await collect([blobKey], true);
          }
          return enrichConflict(error, revealServerContent);
        }
      });
    },
    async writeFileBytes(input) {
      if (contentTypeForPath(input.relativePath) !== "binary") {
        throw new AppError("VALIDATION_ERROR", "Raw byte writes are only valid for binary files.", 400);
      }
      return withBlobAccess(async () => {
        const { revealServerContent = false, bytes, ...write } = input;
        const blobKey = await blobStore.put(bytes);
        try {
          const result = await repo.withExclusiveAccess(() =>
            repo.writeFile({
              ...write,
              blobKey,
              binary: {
                syncSha256: canonicalBase64Sha256(bytes),
                encodedLength: canonicalBase64Length(bytes.byteLength),
                rawSizeBytes: bytes.byteLength
              }
            })
          );
          await collect(result.orphanedBlobKeys, true);
          const { orphanedBlobKeys: _ignored, ...publicResult } = result;
          return { ...publicResult, rawSha256: blobKey };
        } catch (error) {
          if (!repo.isBlobKeyReferenced(blobKey)) {
            await collect([blobKey], true);
          }
          if (error instanceof AppError && error.code === "VERSION_CONFLICT") {
            // Metadata only: the bytes are fetched through the read route, which re-checks access.
            const details = error.details as { serverVersion?: number; serverSha256?: string | null } | undefined;
            throw new AppError(
              error.code,
              error.message,
              error.statusCode,
              revealServerContent ? { serverVersion: details?.serverVersion, serverSha256: details?.serverSha256 } : undefined
            );
          }
          throw error;
        }
      });
    },
    async readFileBytes(input) {
      return withBlobAccess(async () => {
        const { file, content, blobKey } = repo.readFileContent(input.roomId, input.relativePath);
        if (input.ifVersion !== undefined && file.version !== input.ifVersion) {
          throw bytesConflict(file);
        }
        if (blobKey) {
          const bytes = await blobStore.get(blobKey);
          if (!bytes) {
            // The row may have been superseded (and its blob collected) after it was read.
            // Re-read by id: a path lookup could land on a different file after a delete or rename.
            const current = repo.getFileById(file.id);
            if (!current) {
              throw new AppError("NOT_FOUND", "File not found.", 404);
            }
            if (current.deleted_at) {
              throw new AppError("FILE_DELETED", "The file has been deleted.", 404);
            }
            if (current.version !== file.version || current.path_key !== file.path_key) {
              throw bytesConflict(current);
            }
            throw new Error(`Missing referenced blob: ${blobKey}`);
          }
          return { file, bytes, rawSha256: blobKey };
        }
        if (content === null) {
          throw new Error("Missing legacy file content");
        }
        const bytes = decodeTransportContent(content, contentTypeForPath(file.relative_path));
        return { file, bytes, rawSha256: rawSha256(bytes) };
      });
    },
    async materializeCrdtContent(input) {
      return withBlobAccess(async () => {
        const blobKey = await blobStore.put(Buffer.from(input.content, "utf8"));
        const result = await repo.withExclusiveAccess(() => repo.materializeCrdtContent({ ...input, blobKey }));
        if (!result) {
          if (!repo.isBlobKeyReferenced(blobKey)) {
            await collect([blobKey], true);
          }
          return null;
        }
        await collect(result.orphanedBlobKeys, true);
        return { version: result.version, sha256: result.sha256 };
      });
    },
    async readFileContent(input) {
      return withBlobAccess(async () => {
        const { file, content, blobKey } = repo.readFileContent(input.roomId, input.relativePath);
        if (blobKey) {
          const bytes = await blobStore.get(blobKey);
          if (!bytes) {
            throw new Error(`Missing referenced blob: ${blobKey}`);
          }
          return { file, content: encodeRawBytesAsTransportContent(bytes, contentTypeForPath(file.relative_path)) };
        }
        if (content === null) {
          throw new Error("Missing legacy file content");
        }
        return { file, content };
      });
    },
    async deleteFile(input) {
      return withBlobAccess(async () => {
        const { revealServerContent = false, ...target } = input;
        const result = await repo.withExclusiveAccess(() => repo.deleteFile(target)).catch((error: unknown) => {
          throw !revealServerContent && error instanceof AppError && error.code === "VERSION_CONFLICT" ? withoutContent(error) : error;
        });
        await collect(result.orphanedBlobKeys, true);
        const { orphanedBlobKeys: _ignored, ...publicResult } = result;
        return publicResult;
      });
    },
    async collectOrphanedBlobKeys(keys) {
      await withBlobAccess(() => collect(keys, true));
    },
    async migrateLegacyContentBatch(batchSize) {
      return withBlobAccess(async () => {
        const references = await repo.withExclusiveAccess(() => repo.listLegacyContentReferences(batchSize));
        let processedCount = 0;
        for (const reference of references) {
          const bytes = decodeTransportContent(reference.content, reference.contentType);
          const blobKey = await blobStore.put(bytes);
          const migrated = await repo.withExclusiveAccess(() =>
            repo.migrateLegacyContentReference({
              ...reference,
              blobKey,
              rawSizeBytes: bytes.byteLength
            })
          );
          if (migrated) {
            processedCount += 1;
          } else if (!repo.isBlobKeyReferenced(blobKey)) {
            await collect([blobKey], true);
          }
        }
        const done = await repo.withExclusiveAccess(() => !repo.hasLegacyContentReferences());
        return { processedCount, done };
      });
    },
    async sweepOrphanedBlobStoreBatch(batchSize) {
      return withBlobAccess(async () => {
        const orphanKeys = (await blobStore.list()).filter((key) => !repo.isBlobKeyReferenced(key));
        const batch = orphanKeys.slice(0, batchSize);
        await collect(batch);
        return { processedCount: batch.length, done: batch.length === orphanKeys.length };
      });
    }
  };
}
