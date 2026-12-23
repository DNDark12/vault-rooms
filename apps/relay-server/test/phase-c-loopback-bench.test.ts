import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureBytes } from "../../../scripts/phase-c/fixtures.mjs";
import { CSV_COLUMNS, median, MEMORY_NOTE, openCsv, runBurst, runFanout, runFullMatrix, runRejectOverLimit, runSingle, toCsv } from "./phase-c/scenarios.js";
import { openWorld } from "./phase-c/world.js";

// A short run by default. It asserts byte counts and outcomes only: timings and memory are
// measurements, not promises. PHASE_C_BENCH=full runs the matrix and writes the CSV instead.
const full = process.env.PHASE_C_BENCH === "full";
const FIVE_MIB = 5_242_880;
const FIVE_MIB_BASE64 = 6_990_508;

describe.skipIf(full)("phase C loopback benchmark", () => {
  it("counts 5 MiB upload, live and cold-mount application bytes on both encodings", async () => {
    const bytes = fixtureBytes(FIVE_MIB);
    const raw = await runSingle({ bytes, fixture: "5MiB", mix: "raw", run: 1 });
    const base64 = await runSingle({ bytes, fixture: "5MiB", mix: "base64", run: 1 });

    for (const phase of ["upload", "live", "cold"] as const) {
      expect(raw[phase].payload, `raw ${phase}`).toBe(FIVE_MIB + raw[phase].framing);
      expect(base64[phase].payload, `base64 ${phase}`).toBe(FIVE_MIB_BASE64 + base64[phase].framing);
      expect(base64[phase].framing, `base64 ${phase}`).toBeGreaterThan(0);
      expect(base64[phase].framing, `base64 ${phase}`).toBeLessThan(1024);
      expect(raw[phase].payload, `${phase} saving`).toBeLessThanOrEqual(base64[phase].payload * 0.8);
    }
    // HTTP carries the bytes bare; the WebSocket frame adds a length prefix and its metadata.
    expect(raw.upload.framing).toBe(0);
    expect(raw.cold.framing).toBe(0);
    expect(raw.live.framing).toBeGreaterThan(4);
    expect(raw.live.framing).toBeLessThan(1024);
    expect(raw.warmBytes).toBe(0);
    expect(base64.warmBytes).toBe(0);
    expect(Object.keys(raw.rows[0]!)).toEqual(CSV_COLUMNS);
    expect(toCsv(raw.rows).split("\n")[0]).toBe(
      "workload,fixture,bytes,receivers,mix,relay_kind,transport,role,app_payload_bytes,peak_rss_above_idle,heap_used_peak,external_peak,array_buffers_peak,transfer_ms,converge_ms,md_p95_ms,run"
    );
  }, 60_000);

  it("rejects one byte over the limit on both upload paths without storing a revision", async () => {
    const result = await runRejectOverLimit(FIVE_MIB);
    const refusal = { code: "FILE_TOO_LARGE", message: "This file is larger than this server accepts (limit 5 MB)." };
    expect(result).toEqual({ rawStatus: 413, base64Status: 413, rawError: refusal, base64Error: refusal, filesStored: 0 });
  }, 60_000);

  it("gives each mixed fanout receiver its encoding and an unauthorized subscriber no file bytes", async () => {
    const size = 65_536;
    const result = await runFanout({ bytes: fixtureBytes(size), fixture: "64KiB", receivers: 2, mix: "mixed", run: 1 });
    const payload = Object.fromEntries(result.rows.map((row) => [row.role, row.app_payload_bytes]));
    expect(payload["receiver-raw-1"]).toBeGreaterThan(size);
    expect(payload["receiver-raw-1"]).toBeLessThan(size + 1024);
    expect(payload["receiver-base64-1"]).toBeGreaterThan(Math.ceil(size / 3) * 4);
    expect(payload["unauthorized"]).toBe(0);
  }, 60_000);

  it.each(["raw", "base64", "mixed"] as const)("keeps the slow receiver connected and behind, then reconnects it during the burst (%s)", async (mix) => {
    const result = await runBurst({ byteLength: 262_144, fixture: "256KiB", receivers: 2, mix, revisions: 4, markdownEdits: 30, run: 1 });
    // Two revisions were sent to it, it was still connected, and it had read neither.
    expect(result.slow).toEqual({ connectedWhileBehind: true, unreadRevisions: 2, pulledVersions: [3], undelivered: 0 });
    expect(result.converged).toBe(true);
    expect(result.stale).toBe(0);
    expect(result.corrupt).toBe(0);
    expect(result.reconnects).toBe(1);
    expect(result.retransfers).toBe(0);
    expect(result.markdownSamples).toBe(60);
    expect(result.unauthorizedBytes).toBe(0);
    // Every receiver is sent each revision once, the slow one as two live, one pull and one live.
    const receivers = result.rows.filter((row) => String(row.role).startsWith("receiver-"));
    expect(receivers).toHaveLength(2);
    for (const row of receivers) {
      const perRevision = row.transport === "ws-raw-frame" ? 262_144 : Math.ceil(262_144 / 3) * 4;
      expect(row.app_payload_bytes).toBeGreaterThanOrEqual(4 * perRevision);
      expect(row.app_payload_bytes).toBeLessThan(4 * (perRevision + 1024));
    }
    expect(new Set(result.rows.filter((row) => row.role !== "unauthorized").map((row) => row.converge_ms)).size).toBe(1);
  }, 60_000);

  it("fails at once, and says so, when a receiver is disconnected before it got what it waits for", async () => {
    const world = await openWorld({ maxFileBytes: FIVE_MIB });
    try {
      const receiver = await world.peer(await world.addReader("receiver"), "raw");
      receiver.hold();
      const waiting = receiver.reached(1);
      receiver.drop();
      await expect(waiting).rejects.toThrow("receiver was disconnected early, while waiting for version 1");
      // A new connection does not hide that something was missed on the old one.
      await receiver.connect();
      const held = receiver.connection();
      receiver.drop();
      await receiver.connect();
      await expect(receiver.wait("an edit", () => undefined, held)).rejects.toThrow("disconnected early");
    } finally {
      await world.close();
    }
  }, 5_000);

  it("takes the mean of the two middle values as the median of an even number of values", () => {
    expect(median([40, 10, 30, 20])).toBe(25);
    expect(median([30, 10, 20])).toBe(20);
  });

  describe("results file", () => {
    let directory: string;
    beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "vault-rooms-phase-c-out-")); });
    afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

    it("refuses an unusable path before running anything", async () => {
      const existing = join(directory, "earlier.csv");
      writeFileSync(existing, "earlier rows\n");
      for (const [out, reason] of [
        [join(directory, "missing", "results.csv"), "does not exist"],
        [directory, "is a directory"],
        [existing, "already exists"]
      ] as const) {
        await expect(runFullMatrix({ runs: 1, out }), out).rejects.toThrow(reason);
      }
      expect(readFileSync(existing, "utf8")).toBe("earlier rows\n");
    }, 5_000);

    // Windows does not enforce POSIX directory mode bits.
    it.skipIf(process.platform === "win32")("refuses a non-writable directory before running anything", async () => {
      const readOnly = mkdtempSync(join(directory, "read-only-"));
      chmodSync(readOnly, 0o500);
      await expect(runFullMatrix({ runs: 1, out: join(readOnly, "results.csv") })).rejects.toThrow("Cannot write");
    }, 5_000);

    it("holds the header at once and every row as soon as it is added", async () => {
      const path = join(directory, "results.csv");
      const csv = openCsv(path);
      expect(csv.path).toBe(path);
      expect(readFileSync(path, "utf8")).toBe(toCsv([]));
      const { rows } = await runSingle({ bytes: fixtureBytes(1024), fixture: "1KiB", mix: "raw", run: 1 });
      csv.add(rows.slice(0, 1));
      expect(readFileSync(path, "utf8")).toBe(toCsv(rows.slice(0, 1)));
      csv.add(rows.slice(1));
      expect(readFileSync(path, "utf8")).toBe(toCsv(rows));
    }, 5_000);
  });
});

describe.runIf(full)("phase C loopback benchmark, full matrix", () => {
  it("writes the CSV", async () => {
    const { rows, notes, csvPath } = await runFullMatrix({
      runs: Number(process.env.PHASE_C_RUNS ?? 5),
      ...(process.env.PHASE_C_OUT ? { out: process.env.PHASE_C_OUT } : {})
    });
    process.stdout.write(`${notes.join("\n")}\n${rows} rows written to ${csvPath}\n${MEMORY_NOTE}\n`);
  }, 1_800_000);
});
