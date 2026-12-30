import type { DataAdapter } from "obsidian";

function replacementBackupPath(targetPath: string): string {
  return `${targetPath}.replace-backup`;
}

/** Restore the last complete file if a previous replacement stopped after moving it aside. */
export async function recoverDataAdapterFileReplacement(adapter: DataAdapter, targetPath: string): Promise<void> {
  const backupPath = replacementBackupPath(targetPath);
  if (await adapter.exists(targetPath)) {
    // The replacement reached its commit point; stale-backup cleanup is best effort and must not
    // stop startup from reading the valid target.
    if (await adapter.exists(backupPath)) {
      await adapter.remove(backupPath).catch(() => {});
    }
    return;
  }
  if (await adapter.exists(backupPath)) {
    await adapter.rename(backupPath, targetPath);
  }
}

/**
 * Replace a DataAdapter file without depending on rename-overwrite behavior. Obsidian's desktop
 * adapter rejects rename(source, target) when target already exists, so move the last complete
 * target aside first and restore it if promoting the temporary file fails.
 */
export async function replaceDataAdapterFile(
  adapter: DataAdapter,
  targetPath: string,
  writeTemporaryFile: (temporaryPath: string) => Promise<void>
): Promise<void> {
  const temporaryPath = `${targetPath}.tmp`;
  const backupPath = replacementBackupPath(targetPath);
  await recoverDataAdapterFileReplacement(adapter, targetPath);
  if (await adapter.exists(temporaryPath)) {
    await adapter.remove(temporaryPath);
  }

  let movedExistingTarget = false;
  try {
    await writeTemporaryFile(temporaryPath);
    if (await adapter.exists(targetPath)) {
      if (await adapter.exists(backupPath)) {
        await adapter.remove(backupPath);
      }
      await adapter.rename(targetPath, backupPath);
      movedExistingTarget = true;
    }
    await adapter.rename(temporaryPath, targetPath);
  } catch (error) {
    await adapter.remove(temporaryPath).catch(() => {});
    if (movedExistingTarget && !(await adapter.exists(targetPath)) && (await adapter.exists(backupPath))) {
      await adapter.rename(backupPath, targetPath).catch(() => {});
    }
    throw error;
  }

  if (movedExistingTarget) {
    // The target is already committed. A cleanup failure may leave an extra backup but must not
    // make callers roll their in-memory state back while the new image is durable on disk.
    await adapter.remove(backupPath).catch(() => {});
  }
}

/** Create a new file through a complete sibling temporary without moving or deleting a destination. */
export async function createDataAdapterFile(
  adapter: DataAdapter,
  targetPath: string,
  writeTemporaryFile: (temporaryPath: string) => Promise<void>
): Promise<boolean> {
  if (await adapter.exists(targetPath)) return false;
  const temporaryPath = `${targetPath}.create-tmp`;
  if (await adapter.exists(temporaryPath)) await adapter.remove(temporaryPath);
  try {
    await writeTemporaryFile(temporaryPath);
    if (await adapter.exists(targetPath)) {
      await adapter.remove(temporaryPath).catch(() => {});
      return false;
    }
    await adapter.rename(temporaryPath, targetPath);
    return true;
  } catch (error) {
    await adapter.remove(temporaryPath).catch(() => {});
    if (await adapter.exists(targetPath)) return false;
    throw error;
  }
}

/** An antivirus or a backup program can hold a file for a moment. Tries again for about five seconds in all. */
export async function retryWhileHeld<T>(run: () => Promise<T>): Promise<T> {
  for (const delayMs of [200, 600, 1_500, 3_000]) {
    try {
      return await run();
    } catch (error) {
      if (!["EBUSY", "EPERM", "EACCES"].includes(String((error as { code?: unknown } | null)?.code))) throw error;
      await new Promise<void>((resolve) => { window.setTimeout(resolve, delayMs); });
    }
  }
  return run();
}
