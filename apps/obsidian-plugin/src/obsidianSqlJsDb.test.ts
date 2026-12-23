import { portablePathKey } from "@vault-rooms/protocol";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { DataAdapter } from "obsidian";
import initSqlJs, { type SqlJsStatic } from "sql.js/dist/sql-wasm-browser.js";
import * as Y from "yjs";
import { runMigrations } from "../../relay-server/src/db/migrations.js";
import { LEGACY_V01_SCHEMA, RELEASED_V01_SCHEMA } from "../../relay-server/test/fixtures/legacyV01.js";
import { EventEmitter } from "node:events";
import {
  createCrdtMaterializedHandler,
  createCrdtRepositoryPort,
  createRelayCore,
  CrdtDocManager,
  handleSyncSocket,
  reclaimDatabaseSpace,
  scheduleStorageBackfill,
  blobKeyForBytes,
  type BlobStore,
  type RelayDb,
  type StorageMaintenanceTimerHost
} from "vault-rooms-relay/embedded-core";
import { openObsidianSqlJsDb, restoreObsidianLegacyV01Backup } from "./obsidianSqlJsDb.js";
import { createAppWithDb } from "../../relay-server/src/appCore.js";
import { injectBootstrap } from "../../relay-server/test/bootstrapHelper.js";

// obsidianSqlJsDb.ts calls window.setTimeout/clearTimeout directly (it only ever runs embedded,
// inside Obsidian, so it has no need for the timerHost fallback the shared standalone/embedded
// sync code uses) - vitest's "node" test environment has no window global otherwise. Same shim as
// pushCoordinator.test.ts/syncWsClient.test.ts.
(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;

type AdapterMethod = "exists" | "readBinary" | "writeBinary" | "mkdir" | "remove" | "rename";

/** Minimal in-memory stand-in for Obsidian's DataAdapter - implements only what
 *  openObsidianSqlJsDb/archiveLegacyDbIfNeeded actually call. */
class FakeDataAdapter implements Pick<DataAdapter, AdapterMethod> {
  readonly store = new Map<string, ArrayBuffer>();
  readonly folders = new Set<string>();
  readBinaryCalls = 0;
  /** Per-call artificial delay (ms) for writeBinary, consumed FIFO - lets a test make one write
   *  slower than another to deterministically reproduce/verify flush ordering. */
  writeDelaysMs: number[] = [];
  writeFailures = 0;
  writeBinaryCalls = 0;
  readonly failingWriteCalls = new Set<number>();
  rejectRenameOverwrite = false;

  async exists(path: string): Promise<boolean> {
    return this.store.has(path) || this.folders.has(path);
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    this.readBinaryCalls += 1;
    const data = this.store.get(path);
    if (!data) {
      throw new Error(`Missing file: ${path}`);
    }
    return data.slice(0);
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.writeBinaryCalls += 1;
    const delay = this.writeDelaysMs.shift() ?? 0;
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    if (this.writeFailures > 0 || this.failingWriteCalls.has(this.writeBinaryCalls)) {
      this.writeFailures = Math.max(0, this.writeFailures - 1);
      throw new Error("simulated durable write failure");
    }
    this.store.set(path, data.slice(0));
  }

  async mkdir(path: string): Promise<void> {
    this.folders.add(path);
  }

  async remove(path: string): Promise<void> {
    this.store.delete(path);
    this.folders.delete(path);
  }

  async rename(normalizedPath: string, normalizedNewPath: string): Promise<void> {
    const data = this.store.get(normalizedPath);
    if (!data) {
      throw new Error(`Missing file: ${normalizedPath}`);
    }
    if (this.rejectRenameOverwrite && this.store.has(normalizedNewPath)) {
      throw new Error("Destination file already exists!");
    }
    this.store.set(normalizedNewPath, data);
    this.store.delete(normalizedPath);
  }
}

/** Just enough of a WebSocket for handleSyncSocket: records what the relay sends. */
class MessageSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Array<{ type: string }> = [];

  send(payload: string): void {
    this.sent.push(JSON.parse(payload) as { type: string });
  }

  close(): void {
    this.readyState = 3;
  }

  ping(): void {}

  receive(message: unknown): void {
    this.emit("message", { toString: () => JSON.stringify(message) });
  }
}

function asDataAdapter(adapter: FakeDataAdapter): DataAdapter {
  return adapter as unknown as DataAdapter;
}

let sqlJsPromise: Promise<{ SQL: SqlJsStatic; wasmBinary: ArrayBuffer }> | null = null;

/** Loads the same sql.js build (sql-wasm-browser) that obsidianSqlJsDb.ts itself imports, so the
 *  Statement/Database behavior under test matches production exactly. */
async function loadSqlJs(): Promise<{ SQL: SqlJsStatic; wasmBinary: ArrayBuffer }> {
  if (!sqlJsPromise) {
    sqlJsPromise = (async () => {
      const distDir = dirname(createRequire(import.meta.url).resolve("sql.js/dist/sql-wasm-browser.js"));
      const bytes = readFileSync(join(distDir, "sql-wasm-browser.wasm"));
      const wasmBinary = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const SQL = await initSqlJs({ wasmBinary });
      return { SQL, wasmBinary };
    })();
  }
  return sqlJsPromise;
}

/** Builds raw DB bytes with an arbitrary schema, without going through openObsidianSqlJsDb - used
 *  to plant a pre-existing "legacy" file on the fake adapter before opening it. */
function bytesFromSchema(SQL: SqlJsStatic, sql: string): ArrayBuffer {
  const db = new SQL.Database();
  try {
    db.exec(sql);
    const bytes = db.export();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  } finally {
    db.close();
  }
}

describe("openObsidianSqlJsDb - legacy archive detection (A1)", () => {
  it("does not archive a current-schema database when reopening it, and preserves its data", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";

    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    db.exec("create table devices (id integer primary key, name text not null)");
    db.prepare("insert into devices (id, name) values (1, ?)").run("device-a");
    await db.close();
    expect(adapter.store.has(`${dbPath}.bak-v1`)).toBe(false);

    // Reopening previously always mis-detected every existing DB as "legacy" (the buggy
    // Statement#get() with no step() call always returned a truthy []), archiving it and starting
    // fresh - i.e. reopening the plugin destroyed all data. Assert that no longer happens.
    const reopened = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    try {
      expect(adapter.store.has(`${dbPath}.bak-v1`)).toBe(false);
      expect(reopened.prepare("select name from devices where id = 1").get()).toEqual({ name: "device-a" });
    } finally {
      await reopened.close();
    }
  });

  it("reuses the startup probe bytes instead of reading a current database twice", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";

    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    db.exec("create table devices (id integer primary key, name text not null)");
    db.prepare("insert into devices (id, name) values (1, ?)").run("device-a");
    await db.close();

    adapter.readBinaryCalls = 0;
    const reopened = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    try {
      expect(adapter.readBinaryCalls).toBe(1);
      expect(reopened.prepare("select name from devices where id = 1").get()).toEqual({ name: "device-a" });
    } finally {
      await reopened.close();
    }
  });

  it("backs up a legacy database without moving it and preserves its data through migration", async () => {
    const { SQL, wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const legacyBytes = bytesFromSchema(
      SQL,
      `${LEGACY_V01_SCHEMA}
       insert into users values ('usr_owner', 'Owner', '2026-01-01', '2026-01-01');
       insert into teams values ('team_a', 'alpha', 'Alpha', 'usr_owner', '2026-01-01', '2026-01-01');
       insert into team_members values ('team_a', 'usr_owner', 'owner', null, '2026-01-01');
       insert into devices values ('dev_owner', 'team_a', 'usr_owner', 'Mac', 'token-hash', null, null, '2026-01-01');`
    );
    await adapter.writeBinary(dbPath, legacyBytes);

    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    try {
      runMigrations(db);
      expect(adapter.store.has(`${dbPath}.bak-v1`)).toBe(true);
      expect(new Uint8Array(adapter.store.get(`${dbPath}.bak-v1`)!)).toEqual(new Uint8Array(legacyBytes));
      expect(db.prepare("select token_hash from devices where id = 'dev_owner'").get()).toEqual({ token_hash: "token-hash" });
    } finally {
      await db.close();
    }
    expect(new Uint8Array(adapter.store.get(dbPath)!)).not.toEqual(new Uint8Array(legacyBytes));
  });

  it("backs up the exact released v0.1 schema before its additive migration", async () => {
    const { SQL, wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const releasedBytes = bytesFromSchema(
      SQL,
      `${RELEASED_V01_SCHEMA}
       insert into users values ('usr_owner', 'Owner', null, '2026-01-01', '2026-01-01');
       insert into server_meta values ('owner_user_id', 'usr_owner');
       insert into devices values ('dev_owner', 'usr_owner', 'Mac', 'release-token-hash', null, null, '2026-01-01');`
    );
    await adapter.writeBinary(dbPath, releasedBytes);

    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    try {
      runMigrations(db);
      expect(adapter.store.has(`${dbPath}.bak-v1`)).toBe(true);
      expect(new Uint8Array(adapter.store.get(`${dbPath}.bak-v1`)!)).toEqual(new Uint8Array(releasedBytes));
      expect(db.prepare("select value from server_meta where key = 'legacy_v01_migrated'").get()).toEqual({ value: "1" });
    } finally {
      await db.close();
    }
  });

  it("quarantines a different valid v0.1 backup before archiving the active legacy bytes", async () => {
    const { SQL, wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const activeBytes = bytesFromSchema(SQL, `${LEGACY_V01_SCHEMA}
      insert into users values ('usr_owner', 'Owner', '2026-01-01', '2026-01-01');
      insert into teams values ('team_a', 'alpha', 'Alpha', 'usr_owner', '2026-01-01', '2026-01-01');
      insert into devices values ('dev_owner', 'team_a', 'usr_owner', 'Mac', 'active-hash', null, null, '2026-01-01');
    `);
    const foreignBytes = bytesFromSchema(SQL, RELEASED_V01_SCHEMA);
    await adapter.writeBinary(dbPath, activeBytes);
    await adapter.writeBinary(`${dbPath}.bak-v1`, foreignBytes);

    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    await db.close();

    expect(new Uint8Array(adapter.store.get(`${dbPath}.bak-v1`)!)).toEqual(new Uint8Array(activeBytes));
    expect(new Uint8Array(adapter.store.get(`${dbPath}.bak-v1.invalid`)!)).toEqual(new Uint8Array(foreignBytes));
  });

  it("quarantines an unparsable canonical backup and continues from valid active legacy bytes", async () => {
    const { SQL, wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const activeBytes = bytesFromSchema(SQL, LEGACY_V01_SCHEMA);
    const corruptBytes = new TextEncoder().encode("not a sqlite database").buffer;
    await adapter.writeBinary(dbPath, activeBytes);
    await adapter.writeBinary(`${dbPath}.bak-v1`, corruptBytes);

    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    await db.close();

    expect(new Uint8Array(adapter.store.get(`${dbPath}.bak-v1`)!)).toEqual(new Uint8Array(activeBytes));
    expect(new Uint8Array(adapter.store.get(`${dbPath}.bak-v1.invalid`)!)).toEqual(new Uint8Array(corruptBytes));
  });

  it("recovers an already-archived v0.1 database when the active replacement is empty", async () => {
    const { SQL, wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";

    const empty = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    runMigrations(empty);
    await empty.close();

    const legacyBytes = bytesFromSchema(
      SQL,
      `${LEGACY_V01_SCHEMA}
       insert into users values ('usr_owner', 'Owner', '2026-01-01', '2026-01-01');
       insert into teams values ('team_a', 'alpha', 'Alpha', 'usr_owner', '2026-01-01', '2026-01-01');
       insert into team_members values ('team_a', 'usr_owner', 'owner', null, '2026-01-01');
       insert into devices values ('dev_owner', 'team_a', 'usr_owner', 'Mac', 'token-hash', null, null, '2026-01-01');`
    );
    await adapter.writeBinary(`${dbPath}.bak-v1`, legacyBytes);

    const recovered = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    try {
      runMigrations(recovered);
      expect(recovered.prepare("select token_hash from devices where id = 'dev_owner'").get()).toEqual({ token_hash: "token-hash" });
    } finally {
      await recovered.close();
    }
    expect(new Uint8Array(adapter.store.get(`${dbPath}.bak-v1`)!)).toEqual(new Uint8Array(legacyBytes));
  });

  it("restores a legacy backup explicitly while retaining the current database separately", { timeout: 15_000 }, async () => {
    const { SQL, wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const active = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    runMigrations(active);
    active.prepare("insert into users(id, display_name, revoked_at, created_at, updated_at) values ('usr_new', 'New', null, 'now', 'now')").run();
    active.prepare("insert into server_meta(key, value) values ('owner_user_id', 'usr_new')").run();
    await active.close();
    const activeBytes = adapter.store.get(dbPath)!;
    const legacyBytes = bytesFromSchema(SQL, LEGACY_V01_SCHEMA);
    await adapter.writeBinary(`${dbPath}.bak-v1`, legacyBytes);

    const result = await restoreObsidianLegacyV01Backup(asDataAdapter(adapter), dbPath, { wasmBinary });

    expect(result.previousDatabaseBackupPath).toBe(`${dbPath}.pre-v01-restore`);
    expect(new Uint8Array(adapter.store.get(`${dbPath}.pre-v01-restore`)!)).toEqual(new Uint8Array(activeBytes));
    expect(new Uint8Array(adapter.store.get(dbPath)!)).toEqual(new Uint8Array(legacyBytes));
    expect(new Uint8Array(adapter.store.get(`${dbPath}.bak-v1`)!)).toEqual(new Uint8Array(legacyBytes));
  });

  it("accepts an exact released v0.1 database for explicit restoration", async () => {
    const { SQL, wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const activeBytes = bytesFromSchema(SQL, "create table current_data(id text); insert into current_data values ('keep');");
    const releasedBytes = bytesFromSchema(SQL, RELEASED_V01_SCHEMA);
    await adapter.writeBinary(dbPath, activeBytes);
    await adapter.writeBinary(`${dbPath}.bak-v1`, releasedBytes);

    await restoreObsidianLegacyV01Backup(asDataAdapter(adapter), dbPath, { wasmBinary });

    expect(new Uint8Array(adapter.store.get(dbPath)!)).toEqual(new Uint8Array(releasedBytes));
    expect(new Uint8Array(adapter.store.get(`${dbPath}.bak-v1`)!)).toEqual(new Uint8Array(releasedBytes));
  });

  it("leaves both databases intact when explicit legacy restoration cannot promote its copy", async () => {
    const { SQL, wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const activeBytes = bytesFromSchema(SQL, "create table current_data(id text); insert into current_data values ('keep');");
    const legacyBytes = bytesFromSchema(SQL, LEGACY_V01_SCHEMA);
    await adapter.writeBinary(dbPath, activeBytes);
    await adapter.writeBinary(`${dbPath}.bak-v1`, legacyBytes);
    adapter.failingWriteCalls.add(adapter.writeBinaryCalls + 2);

    await expect(restoreObsidianLegacyV01Backup(asDataAdapter(adapter), dbPath, { wasmBinary })).rejects.toThrow("simulated durable write failure");

    expect(new Uint8Array(adapter.store.get(dbPath)!)).toEqual(new Uint8Array(activeBytes));
    expect(new Uint8Array(adapter.store.get(`${dbPath}.bak-v1`)!)).toEqual(new Uint8Array(legacyBytes));
    expect(new Uint8Array(adapter.store.get(`${dbPath}.pre-v01-restore`)!)).toEqual(new Uint8Array(activeBytes));
  });
});

describe("openObsidianSqlJsDb - sql.js initialization", () => {
  it("retries after an initialization promise rejects", async () => {
    const { SQL, wasmBinary } = await loadSqlJs();
    vi.resetModules();
    const initSqlJsMock = vi.fn()
      .mockRejectedValueOnce(new Error("simulated initialization failure"))
      .mockResolvedValue(SQL);
    vi.doMock("sql.js/dist/sql-wasm-browser.js", () => ({ default: initSqlJsMock }));
    const module = await import("./obsidianSqlJsDb.js");
    const adapter = new FakeDataAdapter();

    await expect(
      module.openObsidianSqlJsDb(asDataAdapter(adapter), "vault-rooms/relay.sqlite", { wasmBinary })
    ).rejects.toThrow("simulated initialization failure");

    try {
      const db = await module.openObsidianSqlJsDb(asDataAdapter(adapter), "vault-rooms/relay.sqlite", { wasmBinary });
      db.exec("create table retry_ok(id integer primary key)");
      await db.close();
    } finally {
      vi.doUnmock("sql.js/dist/sql-wasm-browser.js");
    }
  });
});

/** A raw sql.js Statement#getAsObject() with no prior step() call never executes the query (same
 *  underlying pitfall as A1's Statement#get()) - step() first, as the codebase's own raw-sql.js
 *  usages already do. */
function selectValue(db: InstanceType<SqlJsStatic["Database"]>): { value: string } {
  const stmt = db.prepare("select value from kv where id = 1");
  try {
    stmt.step();
    return stmt.getAsObject() as { value: string };
  } finally {
    stmt.free();
  }
}

describe("openObsidianSqlJsDb - flush serialization (A2)", () => {
  it("replaces an existing database when DataAdapter rename refuses to overwrite its destination", async () => {
    const { wasmBinary, SQL } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    adapter.rejectRenameOverwrite = true;
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    db.exec("create table kv (id integer primary key, value text not null)");
    db.prepare("insert into kv (id, value) values (1, ?)").run("before");
    await db.flush();

    await expect(
      db.durable(() => db.prepare("update kv set value = ? where id = 1").run("after"))
    ).resolves.toEqual({ changes: 1 });

    const persisted = new SQL.Database(new Uint8Array(adapter.store.get(dbPath)!));
    try {
      expect(selectValue(persisted)).toEqual({ value: "after" });
    } finally {
      persisted.close();
      await db.close();
    }
  });

  it("serializes overlapping flushes so the last write's bytes are what ends up persisted", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    db.exec("create table kv (id integer primary key, value text not null)");
    db.prepare("insert into kv (id, value) values (1, ?)").run("first");

    // Make the FIRST flush's underlying write slow and the second one fast, so that without
    // serialization the fast (second) write would land on disk before the slow (first) write's
    // stale snapshot arrives and clobbers it.
    adapter.writeDelaysMs = [40, 0];
    const firstFlush = db.flush();
    db.prepare("update kv set value = ? where id = 1").run("second");
    const secondFlush = db.flush();
    await Promise.all([firstFlush, secondFlush]);

    const persisted = new Uint8Array(adapter.store.get(dbPath)!);
    const { SQL } = await loadSqlJs();
    const check = new SQL.Database(persisted);
    try {
      expect(selectValue(check)).toEqual({ value: "second" });
    } finally {
      check.close();
    }

    await db.close();
  });

  it("close() drains the fully-chained flush queue, not just its own flush call", async () => {
    const { wasmBinary, SQL } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    db.exec("create table kv (id integer primary key, value text not null)");
    db.prepare("insert into kv (id, value) values (1, ?)").run("first");

    adapter.writeDelaysMs = [40];
    const inFlight = db.flush();
    db.prepare("update kv set value = ? where id = 1").run("last");
    // close() itself triggers another flush chained after the slow one above; it must not resolve
    // until every chained write (including this in-flight one) has actually completed.
    await db.close();
    await inFlight;

    const persisted = new Uint8Array(adapter.store.get(dbPath)!);
    const check = new SQL.Database(persisted);
    try {
      expect(selectValue(check)).toEqual({ value: "last" });
    } finally {
      check.close();
    }
  });

  it("exports queued flush bytes at write time, after earlier flushes finish", async () => {
    const { wasmBinary, SQL } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    db.pragma("user_version = 1");

    adapter.writeDelaysMs = [40, 0];
    const firstFlush = db.flush();
    const secondFlush = db.flush();
    db.pragma("user_version = 2");
    await Promise.all([firstFlush, secondFlush]);

    const persisted = new Uint8Array(adapter.store.get(dbPath)!);
    const check = new SQL.Database(persisted);
    try {
      expect(check.exec("pragma user_version")[0]?.values[0]?.[0]).toBe(2);
    } finally {
      check.close();
      await db.close();
    }
  });

  it("rolls a durable mutation back in memory and leaves the previous database file intact when persistence fails", async () => {
    const { wasmBinary, SQL } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    db.exec("create table kv (id integer primary key, value text not null)");
    db.prepare("insert into kv (id, value) values (1, ?)").run("stable");
    await db.flush();

    const durable = (db as unknown as { durable?: <T>(operation: () => T) => Promise<T> }).durable;
    expect(durable).toBeTypeOf("function");
    adapter.writeFailures = 1;

    await expect(
      durable!.call(db, () => db.prepare("update kv set value = ? where id = 1").run("uncommitted"))
    ).rejects.toThrow("simulated durable write failure");

    expect(db.prepare("select value from kv where id = 1").get()).toEqual({ value: "stable" });
    expect(adapter.store.has(`${dbPath}.tmp`)).toBe(false);
    const persisted = new SQL.Database(new Uint8Array(adapter.store.get(dbPath)!));
    try {
      expect(selectValue(persisted)).toEqual({ value: "stable" });
    } finally {
      persisted.close();
      await db.close();
    }
  });

  it("blocks unrelated writers while a rollback-capable durable image is in flight", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    db.exec("create table kv (id integer primary key, value text not null)");
    db.prepare("insert into kv (id, value) values (1, ?)").run("stable");
    await db.flush();

    adapter.writeDelaysMs = [0, 250];
    adapter.failingWriteCalls.add(adapter.writeBinaryCalls + 2);
    let durableError: unknown;
    const durable = db
      .durable(() => db.prepare("update kv set value = ? where id = 1").run("security-new"))
      .catch((error: unknown) => {
        durableError = error;
      });
    await vi.waitFor(() => expect(db.prepare("select value from kv where id = 1").get()).toEqual({ value: "security-new" }));

    expect(() => db.prepare("update kv set value = ? where id = 1").run("unrelated-write")).toThrow(
      "durable persistence"
    );
    await durable;
    expect(durableError).toMatchObject({ message: "simulated durable write failure" });
    expect(db.prepare("select value from kv where id = 1").get()).toEqual({ value: "stable" });
    await db.close();
  });

  it("queues a relay request behind durable persistence instead of rejecting its write", async () => {
    const { wasmBinary, SQL } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    db.exec("create table kv (id integer primary key, value text not null)");
    db.prepare("insert into kv (id, value) values (1, ?)").run("stable");
    await db.flush();

    adapter.writeDelaysMs = [0, 100];
    const durable = db.durable(() => db.prepare("update kv set value = ? where id = 1").run("security-new"));
    await vi.waitFor(() => expect(db.prepare("select value from kv where id = 1").get()).toEqual({ value: "security-new" }));

    const queuedWrite = db.withExclusiveAccess(() =>
      db.prepare("update kv set value = ? where id = 1").run("later-request")
    );
    await expect(Promise.all([durable, queuedWrite])).resolves.toEqual([{ changes: 1 }, { changes: 1 }]);
    await db.flush();

    expect(db.prepare("select value from kv where id = 1").get()).toEqual({ value: "later-request" });
    const persisted = new SQL.Database(new Uint8Array(adapter.store.get(dbPath)!));
    try {
      expect(selectValue(persisted)).toEqual({ value: "later-request" });
    } finally {
      persisted.close();
      await db.close();
    }
  });
});

describe("openObsidianSqlJsDb - background save failures", () => {
  async function persistedValues(adapter: FakeDataAdapter, dbPath: string): Promise<string[]> {
    const { SQL } = await loadSqlJs();
    const bytes = adapter.store.get(dbPath);
    if (!bytes) return [];
    const image = new SQL.Database(new Uint8Array(bytes));
    try {
      const statement = image.prepare("select value from kv order by id");
      const values: string[] = [];
      while (statement.step()) values.push(String(statement.get()[0]));
      statement.free();
      return values;
    } finally {
      image.close();
    }
  }

  it("retries a failed background save until the adapter recovers, reporting each failure", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const failures: Array<{ attempt: number; willRetry: boolean }> = [];
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary }, {
      retryDelaysMs: [5, 5, 5],
      onPersistenceError: (_error, retry) => failures.push(retry)
    });
    db.exec("create table kv (id integer primary key, value text not null)");
    await db.flush();

    adapter.writeFailures = 2;
    db.prepare("insert into kv (value) values (?)").run("kept in memory, then saved");

    await vi.waitFor(async () => expect(await persistedValues(adapter, dbPath)).toEqual(["kept in memory, then saved"]));
    expect(failures).toEqual([
      { attempt: 1, willRetry: true },
      { attempt: 2, willRetry: true }
    ]);
    await db.close();
  });

  it("stops after its retry limit, then saves again with the next change", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const failures: Array<{ attempt: number; willRetry: boolean }> = [];
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary }, {
      retryDelaysMs: [5, 5],
      onPersistenceError: (_error, retry) => failures.push(retry)
    });
    db.exec("create table kv (id integer primary key, value text not null)");
    await db.flush();

    adapter.writeFailures = 100;
    db.prepare("insert into kv (value) values (?)").run("first");
    await vi.waitFor(() => expect(failures.at(-1)).toEqual({ attempt: 3, willRetry: false }));
    const callsAtLimit = adapter.writeBinaryCalls;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(adapter.writeBinaryCalls).toBe(callsAtLimit);

    adapter.writeFailures = 0;
    db.prepare("insert into kv (value) values (?)").run("second");
    await vi.waitFor(async () => expect(await persistedValues(adapter, dbPath)).toEqual(["first", "second"]));
    await db.close();
  });
});

describe("openObsidianSqlJsDb - withExclusiveAccess", () => {
  it("never runs a queued write into a durable image that started while it waited its turn", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), "vault-rooms/relay.sqlite", { wasmBinary });
    db.exec("create table kv (id integer primary key, value text not null)");
    await db.flush();

    // A route calls durable() directly; depending on where its awaits land, that can begin at any
    // microtask while a queued write is between taking its turn and starting.
    const outcomes: string[] = [];
    for (let offset = 0; offset < 8; offset += 1) {
      const queuedWrite = db.withExclusiveAccess(() => db.prepare("insert into kv (value) values (?)").run(`queued-${offset}`));
      for (let tick = 0; tick < offset; tick += 1) {
        await Promise.resolve();
      }
      const durable = db.durable(() => db.prepare("insert into kv (value) values (?)").run(`durable-${offset}`));
      const [queued] = await Promise.allSettled([queuedWrite, durable]);
      outcomes.push(queued.status === "fulfilled" ? "landed" : String((queued as PromiseRejectedResult).reason));
    }

    expect(outcomes).toEqual(Array.from({ length: 8 }, () => "landed"));
    expect(db.prepare("select count(*) as count from kv").get()).toEqual({ count: 16 });
    await db.close();
  });

  it("starts a sync message inside its queue turn, so a durable image beginning meanwhile cannot fail its writes", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), "vault-rooms/relay.sqlite", { wasmBinary });
    const core = createRelayCore(db);
    const owner = await core.repo.durable(() =>
      core.repo.bootstrapServer({ displayName: "Owner", deviceName: "Owner laptop", tokenSecurity: "plain" })
    );
    const timers = {
      setInterval: () => 0,
      clearInterval: () => undefined,
      setTimeout: () => 0,
      clearTimeout: () => undefined
    };
    const withDbAccess = <T>(operation: () => T | Promise<T>) => core.repo.withExclusiveAccess(operation);
    const crdtDocManager = new CrdtDocManager(
      createCrdtRepositoryPort(core.repo, core.contentWriteService),
      timers,
      createCrdtMaterializedHandler(core.repo, core.connectionRegistry),
      Date.now,
      withDbAccess
    );

    // `hello` writes (device transport, audit row) before its first await.
    const replies: string[] = [];
    for (let offset = 0; offset < 8; offset += 1) {
      const socket = new MessageSocket();
      handleSyncSocket(socket, core.repo, core.connectionRegistry, {
        maxFileBytes: 1024 * 1024,
        maxConnections: 100,
        transport: "http",
        timerHost: timers,
        crdtDocManager,
        presenceService: core.presenceService,
        contentWriteService: core.contentWriteService,
        withDbAccess
      });
      socket.receive({ type: "hello", requestId: "h", token: owner.deviceToken, client: { kind: "test" } });
      for (let tick = 0; tick < offset; tick += 1) {
        await Promise.resolve();
      }
      await core.repo.durable(() => core.repo.getOrCreateServerId());
      await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));
      replies.push(socket.sent[0]!.type);
    }

    expect(replies).toEqual(Array.from({ length: 8 }, () => "hello_ok"));
    crdtDocManager.dispose();
    await db.close();
  });

  it("does not mistake a concurrent call for a nested call", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), "vault-rooms/relay.sqlite", { wasmBinary });
    const order: string[] = [];
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const first = db.withExclusiveAccess(async () => {
      order.push("first-start");
      firstStarted();
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("first-end");
    });
    await started;
    const second = db.withExclusiveAccess(() => {
      order.push("second");
    });
    await Promise.all([first, second]);

    expect(order).toEqual(["first-start", "first-end", "second"]);
    await db.close();
  });

  it("still serializes two independent (non-nested) withExclusiveAccess calls in submission order", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), "vault-rooms/relay.sqlite", { wasmBinary });
    const order: string[] = [];

    const first = db.withExclusiveAccess(async () => {
      order.push("first-start");
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("first-end");
    });
    const second = db.withExclusiveAccess(async () => {
      order.push("second-start");
      order.push("second-end");
    });
    await Promise.all([first, second]);

    expect(order).toEqual(["first-start", "first-end", "second-start", "second-end"]);
    await db.close();
  });
});

describe("openObsidianSqlJsDb - reclaimDatabaseSpace under exclusive access (Phase A Task 5)", () => {
  it("queues reclaimDatabaseSpace's VACUUM behind an in-flight durable write instead of throwing, and still lets a write queued right after it land", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    const core = createRelayCore(db);
    const room = core.repo.createRoom({
      name: "Room",
      type: "folder",
      sourcePath: "/vault/room",
      mountName: "room",
      ownerUserId: "usr_owner",
      capabilities: []
    });
    core.repo.writeFile({ roomId: room.id, relativePath: "a.md", baseVersion: 0, content: "before reclaim", actorUserId: "usr_owner" });
    await db.flush();

    // A durable() write (e.g. bootstrap/identity rotation) is in flight when reclaim is
    // triggered. reclaimDatabaseSpace's VACUUM goes through withExclusiveAccess, which awaits
    // durableTail before running its operation - so it must wait behind the durable write and
    // then run cleanly, never hitting the raw "blocked until durable persistence completes"
    // guard a write bypassing withExclusiveAccess would.
    adapter.writeDelaysMs = [0, 100];
    const durable = core.repo.durable(() => core.repo.getOrCreateServerId());

    const reclaim = reclaimDatabaseSpace(core.repo, db);
    // A normal write queued right behind reclaim (mirroring a sync message arriving mid-reclaim,
    // which also goes through repo.withExclusiveAccess) must be serialized after it, not rejected.
    const queuedWrite = core.repo.withExclusiveAccess(() =>
      core.repo.writeFile({ roomId: room.id, relativePath: "a.md", baseVersion: 1, content: "after reclaim", actorUserId: "usr_owner" })
    );

    await expect(Promise.all([durable, reclaim, queuedWrite])).resolves.toBeDefined();
    expect(core.repo.readFileContent(room.id, "a.md").content).toBe("after reclaim");
    await db.close();
  });
});

describe("Phase B migration under exclusive access", () => {
  it("keeps blob I/O outside the DB queue and queues a content write behind migration", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), "vault-rooms/relay.sqlite", { wasmBinary });
    const blobs = new Map<string, Uint8Array>();
    let releaseFirstPut!: () => void;
    let markFirstPutStarted!: () => void;
    const firstPutStarted = new Promise<void>((resolve) => {
      markFirstPutStarted = resolve;
    });
    const firstPutGate = new Promise<void>((resolve) => {
      releaseFirstPut = resolve;
    });
    let firstPut = true;
    const store: BlobStore = {
      async put(bytes) {
        if (firstPut) {
          firstPut = false;
          markFirstPutStarted();
          await firstPutGate;
        }
        const key = blobKeyForBytes(bytes);
        blobs.set(key, Uint8Array.from(bytes));
        return key;
      },
      async get(key) {
        return blobs.get(key);
      },
      async has(key) {
        return blobs.has(key);
      },
      async delete(key) {
        blobs.delete(key);
      },
      async list() {
        return [...blobs.keys()];
      }
    };
    const core = createRelayCore(db, { blobStore: store });
    const room = core.repo.createRoom({
      name: "Room",
      type: "folder",
      sourcePath: "Room",
      mountName: "Room",
      ownerUserId: "usr_owner",
      capabilities: []
    });
    core.repo.writeFile({ roomId: room.id, relativePath: "legacy.md", baseVersion: 0, content: "legacy", actorUserId: "usr_owner" });

    const migration = core.contentWriteService.migrateLegacyContentBatch(10);
    await firstPutStarted;
    await expect(db.withExclusiveAccess(() => "DB remained available")).resolves.toBe("DB remained available");
    const queuedWrite = core.contentWriteService.writeFile({
      roomId: room.id,
      relativePath: "new.bin",
      baseVersion: 0,
      content: "AQID",
      actorUserId: "usr_owner"
    });
    expect(core.repo.getFile(room.id, "new.bin")).toBeNull();

    releaseFirstPut();
    await expect(Promise.all([migration, queuedWrite])).resolves.toHaveLength(2);
    expect(core.repo.getFile(room.id, "new.bin")).not.toBeNull();
    await db.close();
  });
});

describe("embedded content writes - crash consistency", () => {
  it("keeps a superseded blob until the DataAdapter image stops referencing it", async () => {
    const { SQL, wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    const blobs = new Map<string, Uint8Array>();
    const blobStore: BlobStore = {
      async put(bytes) {
        const key = blobKeyForBytes(bytes);
        blobs.set(key, Uint8Array.from(bytes));
        return key;
      },
      async get(key) {
        return blobs.get(key);
      },
      async has(key) {
        return blobs.has(key);
      },
      async delete(key) {
        blobs.delete(key);
      },
      async list() {
        return [...blobs.keys()];
      }
    };
    const core = createRelayCore(db, { blobStore });
    const room = core.repo.createRoom({
      name: "Room",
      type: "folder",
      sourcePath: "Room",
      mountName: "Room",
      ownerUserId: "usr_owner",
      capabilities: []
    });
    const first = await core.contentWriteService.writeFile({
      roomId: room.id,
      relativePath: "note.md",
      baseVersion: 0,
      content: "v1",
      actorUserId: "usr_owner"
    });
    await db.flush();

    await core.contentWriteService.writeFile({
      roomId: room.id,
      relativePath: "note.md",
      baseVersion: first.version,
      content: "v2",
      actorUserId: "usr_owner"
    });

    // The image a crash at this instant would reopen is the one the DataAdapter holds.
    const image = new SQL.Database(new Uint8Array(adapter.store.get(dbPath)!));
    try {
      const statement = image.prepare(
        "select fv.blob_key from file_versions fv join files f on f.id = fv.file_id where f.relative_path = 'note.md' and fv.blob_key is not null"
      );
      const referenced: string[] = [];
      while (statement.step()) {
        referenced.push(String(statement.get()[0]));
      }
      statement.free();
      expect(referenced).not.toHaveLength(0);
      for (const key of referenced) {
        expect(blobs.has(key)).toBe(true);
      }
    } finally {
      image.close();
    }
    await db.close();
  });
});

describe("embedded external storage amplification", () => {
  it("keeps DataAdapter SQLite flushes flat across 100 near-limit replacements", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    const blobs = new Map<string, Uint8Array>();
    const blobStore: BlobStore = {
      async put(bytes) {
        const key = blobKeyForBytes(bytes);
        blobs.set(key, Uint8Array.from(bytes));
        return key;
      },
      async get(key) {
        return blobs.get(key);
      },
      async has(key) {
        return blobs.has(key);
      },
      async delete(key) {
        blobs.delete(key);
      },
      async list() {
        return [...blobs.keys()];
      }
    };
    const core = createRelayCore(db, { blobStore, maxFileBytes: 5 * 1024 * 1024 });
    const room = core.repo.createRoom({
      name: "Soak",
      type: "folder",
      sourcePath: "Soak",
      mountName: "Soak",
      ownerUserId: "usr_owner",
      capabilities: []
    });
    const payload = Buffer.alloc(Math.floor(4.9 * 1024 * 1024), 0x5a);
    const sizes: number[] = [];
    let version = 0;

    for (let index = 0; index < 100; index += 1) {
      payload.writeUInt32BE(index, 0);
      const result = await core.contentWriteService.writeFile({
        roomId: room.id,
        relativePath: "large.bin",
        baseVersion: version,
        content: payload.toString("base64"),
        actorUserId: "usr_owner"
      });
      version = result.version;
      await db.flush();
      sizes.push(adapter.store.get(dbPath)?.byteLength ?? 0);
    }

    expect(Math.max(...sizes)).toBeLessThan(1024 * 1024);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThan(256 * 1024);
    await db.durable(() => core.repo.getOrCreateServerId());
    expect(adapter.store.get(dbPath)?.byteLength ?? Infinity).toBeLessThan(1024 * 1024);
    await db.close();
  }, 30_000);
});

/** Seeds a files/file_versions/content_blobs row directly via SQL, bypassing repo.writeFile (which
 *  always populates raw_size_bytes) - reproduces a pre-Phase-A-Task-1 row exactly like
 *  storage-retention.test.ts's seedLegacyFileHistory, so scheduleStorageBackfill has real work to do. */
function seedLegacyFileForBackfill(db: RelayDb, roomId: string, relativePath: string, content: string): void {
  const now = new Date().toISOString();
  const sha = createHash("sha256").update(content).digest("hex");
  const storageKey = `sha256:${sha}`;
  const fileId = `fil_test_${relativePath.replace(/[^a-z0-9]/gi, "_")}`;
  const versionId = `${fileId}_v1`;
  db.prepare(
    "insert into files(id, room_id, relative_path, kind, content_type, version, sha256, size_bytes, raw_size_bytes, deleted_at, updated_by_user_id, updated_at, created_at, path_key) values (?, ?, ?, 'file', 'markdown', 1, ?, ?, null, null, 'usr_owner', ?, ?, ?)"
  ).run(fileId, roomId, relativePath, sha, Buffer.byteLength(content, "utf8"), now, now, portablePathKey(relativePath));
  db.prepare("insert or ignore into content_blobs(storage_key, content, created_at) values (?, ?, ?)").run(storageKey, content, now);
  db.prepare(
    "insert into file_versions(id, file_id, version, sha256, size_bytes, raw_size_bytes, content_storage_key, created_by_user_id, created_at) values (?, ?, 1, ?, ?, null, ?, 'usr_owner', ?)"
  ).run(versionId, fileId, sha, Buffer.byteLength(content, "utf8"), storageKey, now);
}

function realTimerHost(): StorageMaintenanceTimerHost<number> {
  return {
    setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
    clearTimeout: (handle) => window.clearTimeout(handle)
  };
}

describe("embedded portable path recovery", () => {
  it("migrates legacy collisions in place and queues owner repair behind an active durable flush", async () => {
    const {wasmBinary} = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/portable.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter),dbPath,{wasmBinary});
    const app = await createAppWithDb(db);
    const owner = (await injectBootstrap(app,{displayName:"Owner",deviceName:"Laptop",teamName:"Team"})).json();
    const headers = {authorization:`Bearer ${owner.deviceToken}`};
    const room = (await app.inject({method:"POST",url:"/api/rooms",headers,payload:{name:"Room",type:"folder",sourcePath:"Room",mountName:"Room",crdtEnabled:false,capabilities:[]}})).json().room;
    const core = createRelayCore(db);
    core.repo.writeFile({roomId:room.id,relativePath:"Note.csv",baseVersion:0,content:"first",actorUserId:owner.user.id});
    core.repo.writeFile({roomId:room.id,relativePath:"Other.csv",baseVersion:0,content:"second",actorUserId:owner.user.id});
    const first = core.repo.getFile(room.id,"Note.csv")!;
    const second = core.repo.getFile(room.id,"Other.csv")!;
    core.repo.setRoomCrdtEnabled({roomId:room.id,actorUserId:owner.user.id,enabled:true});
    const live = core.repo.createCrdtFile({roomId:room.id,relativePath:"Live.md",actorUserId:owner.user.id});
    db.exec(`alter table files rename to files_fixture;
      create table files as select id,room_id,relative_path,kind,content_type,version,sha256,size_bytes,deleted_at,updated_by_user_id,updated_at,created_at,crdt_epoch,raw_size_bytes from files_fixture;
      drop table files_fixture;`);
    db.prepare("update files set relative_path = 'note.CSV' where id = ?").run(second.id);
    db.prepare("delete from server_meta where key = 'portable_paths_v1'").run();
    runMigrations(db);
    expect(core.repo.listPathCollisions(room.id)[0]?.files).toHaveLength(2);
    const timers = {setInterval:()=>0,clearInterval:()=>undefined,setTimeout:()=>0,clearTimeout:()=>undefined};
    const withDbAccess = <T>(operation:()=>T|Promise<T>)=>core.repo.withExclusiveAccess(operation);
    const manager = new CrdtDocManager(createCrdtRepositoryPort(core.repo,core.contentWriteService),timers,createCrdtMaterializedHandler(core.repo,core.connectionRegistry),Date.now,withDbAccess);
    const socket = new MessageSocket();
    handleSyncSocket(socket,core.repo,core.connectionRegistry,{maxFileBytes:1024*1024,maxConnections:100,transport:"http",timerHost:timers,crdtDocManager:manager,presenceService:core.presenceService,contentWriteService:core.contentWriteService,withDbAccess});
    socket.receive({type:"hello",requestId:"h",token:owner.deviceToken,client:{kind:"obsidian-plugin"},capabilities:{crdt:true,portablePaths:true}});
    await vi.waitFor(()=>expect(socket.sent.some(message=>message.type==="hello_ok")).toBe(true));
    socket.receive({type:"subscribe_room",requestId:"s",roomId:room.id});
    await vi.waitFor(()=>expect(socket.sent.some(message=>message.type==="room_snapshot")).toBe(true));
    await db.flush();
    adapter.writeDelaysMs = [0,150,0,150];
    const durable = core.repo.durable(()=>core.repo.getOrCreateServerId());
    const response = app.inject({method:"POST",url:`/api/rooms/${room.id}/files/rename`,headers,payload:{fileId:first.id,relativePath:"Recovered.csv"}});
    await durable;
    await vi.waitFor(()=>expect(core.repo.getFileById(first.id)?.relative_path).toBe("Recovered.csv"));
    const clientDoc = new Y.Doc();
    clientDoc.getText("content").insert(0,"edited during owner recovery");
    const update = Buffer.from(Y.encodeStateAsUpdate(clientDoc)).toString("base64");
    clientDoc.destroy();
    socket.receive({type:"crdt_update",requestId:"u",roomId:room.id,relativePath:"Live.md",epoch:live.epoch,update});
    expect((await response).statusCode).toBe(200);
    await vi.waitFor(()=>expect(core.repo.listCrdtUpdatesSince(live.fileId,live.epoch,0)).toHaveLength(1));
    expect(socket.sent.some(message=>message.type==="crdt_rejected")).toBe(false);
    expect(core.repo.getFile(room.id,"NOTE.csv")?.id).toBe(second.id);
    expect(core.repo.latestFileVersion(first.id)?.content).toBe("first");
    expect(core.repo.latestFileVersion(second.id)?.content).toBe("second");
    manager.dispose();
    await app.close();
    const reopened = await openObsidianSqlJsDb(asDataAdapter(adapter),dbPath,{wasmBinary});
    try {
      runMigrations(reopened);
      const restored = createRelayCore(reopened);
      expect(restored.repo.getFile(room.id,"Recovered.csv")?.id).toBe(first.id);
      expect(restored.repo.getFile(room.id,"note.CSV")?.id).toBe(second.id);
      expect(restored.repo.listPathCollisions(room.id)).toEqual([]);
      expect(reopened.prepare("select count(*) as n from portable_path_migration_backup").get()).toEqual({n:3});
      const restoredDoc = new Y.Doc();
      for (const row of restored.repo.listCrdtUpdatesSince(live.fileId,live.epoch,0)) Y.applyUpdate(restoredDoc,Buffer.from(row.update,"base64"));
      expect(restoredDoc.getText("content").toString()).toBe("edited during owner recovery");
      restoredDoc.destroy();
    } finally {await reopened.close();}
  });
});

describe("scheduleStorageBackfill - timer lifecycle and exclusive access (Phase A review fix)", () => {
  it("never runs a batch once cancelled before its first timer fires, and close() does not throw", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    const core = createRelayCore(db);
    const batchSpy = vi.spyOn(core.repo, "backfillStorageBatch");

    const handle = scheduleStorageBackfill(core.repo, realTimerHost());
    // Cancel in the same tick the scheduler was created in - before its first (50ms) timer can
    // fire - mirroring stop() racing start() in serverManager.ts. Idempotent: calling it twice
    // must not throw.
    handle.cancel();
    handle.cancel();

    // Longer than the internal batch delay: if cancellation didn't actually clear the timer, this
    // would be enough time for a batch to run.
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(batchSpy).not.toHaveBeenCalled();
    await expect(db.close()).resolves.toBeUndefined();
  });

  it("queues a scheduled batch behind an in-flight durable write instead of throwing 'blocked until durable persistence completes'", async () => {
    const { wasmBinary } = await loadSqlJs();
    const adapter = new FakeDataAdapter();
    const dbPath = "vault-rooms/relay.sqlite";
    const db = await openObsidianSqlJsDb(asDataAdapter(adapter), dbPath, { wasmBinary });
    const core = createRelayCore(db);
    const room = core.repo.createRoom({
      name: "Room",
      type: "folder",
      sourcePath: "/vault/room",
      mountName: "room",
      ownerUserId: "usr_owner",
      capabilities: []
    });
    seedLegacyFileForBackfill(db, room.id, "legacy.md", "legacy content predating Phase A Task 1");
    await db.flush();

    // Make the durable write's own two flushes slow enough that the backfill scheduler's first
    // (50ms) timer fires while the durable operation is still in flight. Before this fix,
    // backfillStorageBatch ran outside withExclusiveAccess and would hit assertWritable's "blocked
    // until durable persistence completes" guard here instead of waiting for it.
    adapter.writeDelaysMs = [0, 150];
    const durable = core.repo.durable(() => core.repo.getOrCreateServerId());

    const handle = scheduleStorageBackfill(core.repo, realTimerHost());
    try {
      await durable;
      await vi.waitFor(() => {
        expect(core.repo.getFile(room.id, "legacy.md")?.raw_size_bytes).not.toBeNull();
      });
    } finally {
      handle.cancel();
    }

    await db.close();
  });
});
