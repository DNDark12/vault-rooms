export declare function checkLegacyHashes(paths: { dbPath: string; blobRoot: string }): Promise<{
  live: number;
  compared: number;
  mismatched: number;
  unreadable: number;
}>;
