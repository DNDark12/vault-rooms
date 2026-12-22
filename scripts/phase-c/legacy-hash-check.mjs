// Read-only check of the recorded hashes of every live binary file against the bytes actually stored.
// Usage: node scripts/phase-c/legacy-hash-check.mjs --db <relay.sqlite> --blobs <blob root>
// Prints counts only: no file names or contents. Neither the database, its directory nor the blobs are written.

import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// sql.js is a dependency of the relay, not of the repository root.
const initSqlJs = createRequire(new URL("../../apps/relay-server/package.json", import.meta.url))("sql.js");

// A missing version stays in the result, so that it counts as unreadable instead of disappearing.
const QUERY = `
SELECT f.sha256 AS file_sha256, v.sha256 AS version_sha256,
       v.blob_key, c.content AS inline_base64
FROM files AS f
LEFT JOIN file_versions AS v ON v.file_id = f.id AND v.version = f.version
LEFT JOIN content_blobs AS c ON c.storage_key = v.content_storage_key
WHERE f.content_type = 'binary' AND f.deleted_at IS NULL;
`;

/** The stored bytes of one row, or null when they cannot be read. */
function storedBytes(row, blobRoot) {
  if (row.version_sha256 === null) return null;
  if (row.blob_key !== null) {
    if (!/^[0-9a-f]{64}$/.test(row.blob_key)) return null;
    try {
      return readFileSync(join(blobRoot, row.blob_key.slice(0, 2), row.blob_key.slice(2, 4), row.blob_key));
    } catch {
      return null;
    }
  }
  return row.inline_base64 === null ? null : Buffer.from(row.inline_base64, "base64");
}

/**
 * @param {{ dbPath: string, blobRoot: string }} paths
 * @returns {Promise<{ live: number, compared: number, mismatched: number, unreadable: number }>}
 */
export async function checkLegacyHashes({ dbPath, blobRoot }) {
  // Read first: a wrong path must fail here rather than open an empty database.
  const image = readFileSync(dbPath);
  const SQL = await initSqlJs();
  // An in-memory copy of the file. It is never exported, so the database on disk cannot change.
  const db = new SQL.Database(image);
  const counts = { live: 0, compared: 0, mismatched: 0, unreadable: 0 };
  try {
    const statement = db.prepare(QUERY);
    while (statement.step()) {
      const row = statement.getAsObject();
      counts.live += 1;
      const bytes = storedBytes(row, blobRoot);
      if (!bytes) {
        counts.unreadable += 1;
        continue;
      }
      counts.compared += 1;
      const canonical = createHash("sha256").update(bytes.toString("base64")).digest("hex");
      if (row.file_sha256 !== canonical || row.version_sha256 !== canonical) counts.mismatched += 1;
    }
    statement.free();
  } finally {
    db.close();
  }
  return counts;
}

// Node resolves symlinks for import.meta.url but leaves argv as typed.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const { values } = parseArgs({ options: { db: { type: "string" }, blobs: { type: "string" } } });
  if (!values.db || !values.blobs) {
    process.stderr.write("Usage: node scripts/phase-c/legacy-hash-check.mjs --db <relay.sqlite> --blobs <blob root>\n");
    process.exitCode = 2;
  } else {
    const counts = await checkLegacyHashes({ dbPath: values.db, blobRoot: values.blobs });
    process.stdout.write(`${JSON.stringify(counts)}\n`);
  }
}
