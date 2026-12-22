import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkLegacyHashes } from "../../../scripts/phase-c/legacy-hash-check.mjs";
import { createApp } from "../src/app.js";
import { openRelayDb } from "../src/db/db.js";
import { createFsBlobStore } from "../src/storage/fsBlobStore.js";
import { injectBootstrap } from "./bootstrapHelper.js";
import { NONCANONICAL_BINARY } from "./fixtures/noncanonical-binary.js";

const script = fileURLToPath(new URL("../../../scripts/phase-c/legacy-hash-check.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "vault-rooms-hash-check-"));
const dbPath = join(root, "relay.sqlite");
const blobRoot = join(root, "blobs");
const bytesOf = (label: string) => Buffer.from(`binary content of ${label}`);

type Put = (path: string, content: string) => Promise<void>;

/** Opens the temporary relay, runs `write` against one room, and closes it so the database is on disk. */
async function withRelay(state: { token?: string; roomId?: string }, write: (put: Put, remove: (path: string) => Promise<void>) => Promise<void>) {
  const app = await createApp({ dbPath, publicUrl: "http://127.0.0.1:8787", blobStore: createFsBlobStore(blobRoot) });
  try {
    if (!state.token) {
      state.token = (await injectBootstrap(app, { displayName: "A", deviceName: "A laptop", teamName: "Demo" })).json().deviceToken;
      state.roomId = (await app.inject({ method: "POST", url: "/api/rooms", headers: { authorization: `Bearer ${state.token}` }, payload: { name: "R", type: "folder", sourcePath: "R", mountName: "R", capabilities: [], crdtEnabled: false } })).json().room.id;
    }
    const headers = { authorization: `Bearer ${state.token}` };
    await write(
      async (relativePath, content) => {
        const response = await app.inject({ method: "PUT", url: `/api/rooms/${state.roomId}/files/content`, headers, payload: { relativePath, baseVersion: 0, content } });
        expect(response.statusCode).toBe(200);
      },
      async (relativePath) => {
        const response = await app.inject({ method: "POST", url: `/api/rooms/${state.roomId}/files/delete`, headers, payload: { relativePath, baseVersion: 1 } });
        expect(response.statusCode).toBe(200);
      }
    );
  } finally {
    await app.close();
  }
}

/** Rewrites one current version to the shape it had before blob storage: base64 inline, no blob key. */
async function keepInline(relativePath: string, bytes: Buffer): Promise<void> {
  const db = await openRelayDb(dbPath);
  const row = db.prepare("select v.id, v.content_storage_key from files f join file_versions v on v.file_id = f.id and v.version = f.version where f.relative_path = ?").get(relativePath) as { id: string; content_storage_key: string };
  db.prepare("insert or replace into content_blobs(storage_key, content, created_at) values (?, ?, ?)").run(row.content_storage_key, bytes.toString("base64"), new Date().toISOString());
  db.prepare("update file_versions set blob_key = null where id = ?").run(row.id);
  await db.close();
  const key = createHash("sha256").update(bytes).digest("hex");
  rmSync(join(blobRoot, key.slice(0, 2), key.slice(2, 4), key));
}

/** Every file and directory under `root` with its mtime and, for files, a digest. */
function snapshot(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    const mtime = statSync(path).mtimeMs;
    if (entry.isDirectory()) return [`${path} ${mtime}`, ...snapshot(path)];
    return [`${path} ${mtime} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`];
  }).concat(`${directory} ${statSync(directory).mtimeMs}`).sort();
}

beforeAll(async () => {
  const state: { token?: string; roomId?: string } = {};
  await withRelay(state, async (put, remove) => {
    await put("inline.png", bytesOf("inline").toString("base64"));
    await put("canonical.png", bytesOf("canonical").toString("base64"));
    await put("noncanonical.png", NONCANONICAL_BINARY.base64);
    await put("missing.png", bytesOf("missing").toString("base64"));
    // Neither a text file nor a deleted binary is a live binary row.
    await put("note.md", "# text");
    await put("gone.png", bytesOf("gone").toString("base64"));
    await remove("gone.png");
  });
  await keepInline("inline.png", bytesOf("inline"));
  const key = createHash("sha256").update(bytesOf("missing")).digest("hex");
  rmSync(join(blobRoot, key.slice(0, 2), key.slice(2, 4), key));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("legacy hash check", () => {
  const expected = { live: 4, compared: 3, mismatched: 1, unreadable: 1 };

  it("counts live, compared, mismatched and unreadable rows without writing anything", async () => {
    const before = snapshot(root);
    await expect(checkLegacyHashes({ dbPath, blobRoot })).resolves.toEqual(expected);
    expect(snapshot(root)).toEqual(before);
  });

  it("prints the counts as JSON and nothing else", () => {
    const before = snapshot(root);
    const output = execFileSync(process.execPath, [script, "--db", dbPath, "--blobs", blobRoot], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(output).toBe(`${JSON.stringify(expected)}\n`);
    expect(snapshot(root)).toEqual(before);
  });

  it("still prints the counts when called through a symlinked directory", () => {
    const linked = mkdtempSync(join(tmpdir(), "vault-rooms-hash-check-link-"));
    try {
      symlinkSync(dirname(script), join(linked, "scripts"), "junction");
      const output = execFileSync(process.execPath, [join(linked, "scripts", "legacy-hash-check.mjs"), "--db", dbPath, "--blobs", blobRoot], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(output).toBe(`${JSON.stringify(expected)}\n`);
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it("fails without creating a database when the path does not exist", () => {
    const before = snapshot(root);
    expect(() => execFileSync(process.execPath, [script, "--db", join(root, "absent.sqlite"), "--blobs", blobRoot], { stdio: "pipe" })).toThrow();
    expect(snapshot(root)).toEqual(before);
  });
});
