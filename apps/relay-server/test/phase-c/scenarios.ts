/**
 * The Phase C loopback workloads and their CSV rows. One process holds the relay and every simulated
 * device, so the memory columns describe that whole process, not a relay or a renderer on its own.
 */
import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";
import { FIXTURE_SIZES, fixtureBytes } from "../../../../scripts/phase-c/fixtures.mjs";
import { CRDT_TEXT_KEY } from "../../src/sync/crdtDocManager.js";
import { NOTE_PATH, openWorld, type Encoding, type Peer, type World } from "./world.js";

export const CSV_COLUMNS = ["workload", "fixture", "bytes", "receivers", "mix", "relay_kind", "transport", "role", "app_payload_bytes", "peak_rss_above_idle", "heap_used_peak", "external_peak", "array_buffers_peak", "transfer_ms", "converge_ms", "md_p95_ms", "run"] as const;

export type Row = Record<(typeof CSV_COLUMNS)[number], string | number>;
export type Mix = "raw" | "base64" | "mixed";

const DEFAULT_LIMIT = 5_242_880;
const SLOW_PAUSE_MS = 150;
const IDLE_MS = 100;
export const MEMORY_NOTE = "Memory columns cover the whole loopback process and carry over between rows: do not compare them between encodings.";

const csvLines = (rows: Row[]) => rows.map((row) => `${CSV_COLUMNS.map((column) => row[column]).join(",")}\n`).join("");

export function toCsv(rows: Row[]): string {
  return `${CSV_COLUMNS.join(",")}\n${csvLines(rows)}`;
}

/** The middle value, or the mean of the two middle ones. */
export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return (sorted[Math.ceil(middle) - 1]! + sorted[Math.floor(middle)]!) / 2;
}

type Memory = Pick<Row, "peak_rss_above_idle" | "heap_used_peak" | "external_peak" | "array_buffers_peak"> & { maxGapMs: number };

/** Idle median first, then 10 ms samples until `stop`. A busy event loop delays samples: see maxGapMs. */
async function startSampler(): Promise<{ stop(): Memory }> {
  const idle: number[] = [];
  for (const until = performance.now() + IDLE_MS; performance.now() < until;) {
    idle.push(process.memoryUsage().rss);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const baseline = Math.round(median(idle));
  const peak = { rss: baseline, heapUsed: 0, external: 0, arrayBuffers: 0 };
  let last = performance.now();
  let maxGapMs = 0;
  const sample = () => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
    const usage = process.memoryUsage();
    for (const key of ["rss", "heapUsed", "external", "arrayBuffers"] as const) peak[key] = Math.max(peak[key], usage[key]);
  };
  const timer = setInterval(sample, 10);
  return {
    stop() {
      sample();
      clearInterval(timer);
      return {
        peak_rss_above_idle: peak.rss - baseline,
        heap_used_peak: peak.heapUsed,
        external_peak: peak.external,
        array_buffers_peak: peak.arrayBuffers,
        maxGapMs: Math.round(maxGapMs)
      };
    }
  };
}

type Base = Pick<Row, "fixture" | "bytes" | "receivers" | "mix" | "run">;

function row(base: Base, memory: Memory, values: Pick<Row, "workload" | "transport" | "role" | "app_payload_bytes"> & Partial<Pick<Row, "transfer_ms" | "converge_ms" | "md_p95_ms">>): Row {
  const filled: Row = { transfer_ms: "", converge_ms: "", md_p95_ms: "", relay_kind: "standalone-inprocess", ...base, ...memory, ...values };
  return Object.fromEntries(CSV_COLUMNS.map((column) => [column, filled[column]])) as Row;
}

const round = (ms: number) => Math.round(ms * 10) / 10;
const httpTransport = (encoding: Encoding) => (encoding === "raw" ? "http-raw" : "http-base64-json");
const liveTransport = (encoding: Encoding) => (encoding === "raw" ? "ws-raw-frame" : "ws-base64-json");
/** The uploader is raw unless the whole room is on 0.3.0. */
const uploaderEncoding = (mix: Mix): Encoding => (mix === "base64" ? "base64" : "raw");

function receiverEncodings(mix: Mix, receivers: number): Array<{ role: string; encoding: Encoding }> {
  const count = { raw: 0, base64: 0 };
  return Array.from({ length: receivers }, (_, index) => {
    const encoding: Encoding = mix === "mixed" ? (index % 2 === 0 ? "raw" : "base64") : mix;
    return { role: `receiver-${encoding}-${++count[encoding]}`, encoding };
  });
}

const bytesTo = (world: World, role: string) => world.sent.filter((entry) => entry.role === role).reduce((sum, entry) => sum + entry.bytes, 0);

const limitFor = (byteLength: number) => Math.max(DEFAULT_LIMIT, byteLength);

/** Upload with live delivery, then a cold mount, then a warm reconnect of an already current device. */
export async function runSingle(input: { bytes: Buffer; fixture: string; mix: Encoding; run: number }) {
  const { bytes, mix } = input;
  const world = await openWorld({ maxFileBytes: limitFor(bytes.byteLength) });
  try {
    const base: Base = { fixture: input.fixture, bytes: bytes.byteLength, receivers: 1, mix, run: input.run };
    const receiver = await world.peer(await world.addReader(`receiver-${mix}-1`), mix);
    const cold = await world.addReader("cold-reader");

    let sampler = await startSampler();
    const upload = await world.upload(mix, bytes, 0);
    const delivered = await receiver.reached(1);
    let memory = sampler.stop();
    const liveBytes = bytesTo(world, receiver.device.role);
    const live = { payload: liveBytes, framing: delivered.framing, ms: delivered.at - upload.started };
    const rows = [
      row(base, memory, { workload: "single_upload", transport: httpTransport(mix), role: "writer", app_payload_bytes: upload.payload, transfer_ms: round(upload.ms) }),
      row(base, memory, { workload: "single_live", transport: liveTransport(mix), role: receiver.device.role, app_payload_bytes: live.payload, transfer_ms: round(live.ms), converge_ms: round(live.ms) })
    ];
    const gaps = [memory.maxGapMs];

    sampler = await startSampler();
    const pulled = await world.pull(cold, mix, 1);
    memory = sampler.stop();
    gaps.push(memory.maxGapMs);
    rows.push(row(base, memory, { workload: "single_cold_mount", transport: httpTransport(mix), role: "cold-reader", app_payload_bytes: pulled.payload, transfer_ms: round(pulled.ms), converge_ms: round(pulled.ms) }));

    receiver.drop();
    sampler = await startSampler();
    const reconnectStarted = performance.now();
    await receiver.connect();
    const reconnectMs = performance.now() - reconnectStarted;
    memory = sampler.stop();
    gaps.push(memory.maxGapMs);
    const warmBytes = bytesTo(world, receiver.device.role) - liveBytes;
    rows.push(row(base, memory, { workload: "single_warm_sync", transport: "ws-subscribe", role: receiver.device.role, app_payload_bytes: warmBytes, converge_ms: round(reconnectMs) }));

    return { rows, upload, live, cold: { payload: pulled.payload, framing: pulled.framing, ms: pulled.ms }, warmBytes, maxGapMs: Math.max(...gaps) };
  } finally {
    await world.close();
  }
}

/** One revision to several authorized receivers, with one subscriber that may not read it. */
export async function runFanout(input: { bytes: Buffer; fixture: string; receivers: number; mix: Mix; run: number }) {
  const { bytes, mix } = input;
  const world = await openWorld({ maxFileBytes: limitFor(bytes.byteLength) });
  try {
    const base: Base = { fixture: input.fixture, bytes: bytes.byteLength, receivers: input.receivers, mix, run: input.run };
    const peers: Peer[] = [];
    for (const { role, encoding } of receiverEncodings(mix, input.receivers)) peers.push(await world.peer(await world.addReader(role), encoding));
    const stranger = await world.peer(await world.addUnauthorized("unauthorized"), "raw");

    const sampler = await startSampler();
    const upload = await world.upload(uploaderEncoding(mix), bytes, 0);
    const started = upload.started;
    const delivered = await Promise.all(peers.map((peer) => peer.reached(1)));
    const memory = sampler.stop();
    // A round trip on the unauthorized socket: anything meant for it has been sent by now.
    const visible = await stranger.subscribe();
    const unauthorizedBytes = bytesTo(world, "unauthorized");
    if (unauthorizedBytes !== 0 || visible.length !== 0) throw new Error("The unauthorized subscriber was shown the file.");

    const converge = round(Math.max(...delivered.map((entry) => entry.at)) - started);
    const rows = [
      row(base, memory, { workload: "fanout", transport: httpTransport(uploaderEncoding(mix)), role: "writer", app_payload_bytes: upload.payload, transfer_ms: round(upload.ms), converge_ms: converge }),
      ...peers.map((peer, index) => row(base, memory, { workload: "fanout", transport: liveTransport(peer.encoding), role: peer.device.role, app_payload_bytes: bytesTo(world, peer.device.role), transfer_ms: round(delivered[index]!.at - started), converge_ms: converge })),
      row(base, memory, { workload: "fanout", transport: "ws", role: "unauthorized", app_payload_bytes: unauthorizedBytes })
    ];
    return { rows, maxGapMs: memory.maxGapMs };
  } finally {
    await world.close();
  }
}

/**
 * Consecutive revisions with Markdown edits on the same connections, on a schedule counted in revisions so
 * that it is the same for both encodings. The first receiver is slow:
 *  1. it reads nothing while all but the last two revisions and the edits are sent to it;
 *  2. it then reads them, pausing after each revision;
 *  3. it is disconnected, misses one revision, and reconnects (pulling that revision);
 *  4. it receives the last one live, still slow.
 * The uploader waits during 2 and 3, so nothing is ever sent to a connection that is closing.
 */
export async function runBurst(input: { byteLength: number; fixture: string; receivers: number; mix: Mix; revisions: number; markdownEdits: number; run: number }) {
  const { mix, revisions } = input;
  if (revisions < 3) throw new Error("A burst needs at least three revisions.");
  const world = await openWorld({ maxFileBytes: limitFor(input.byteLength), crdtEnabled: true });
  try {
    const base: Base = { fixture: input.fixture, bytes: input.byteLength, receivers: input.receivers, mix, run: input.run };
    const writer = await world.peer(world.writer, uploaderEncoding(mix));
    const peers: Peer[] = [];
    for (const { role, encoding } of receiverEncodings(mix, input.receivers)) peers.push(await world.peer(await world.addReader(role), encoding));
    const stranger = await world.peer(await world.addUnauthorized("unauthorized"), "raw");
    writer.send({ type: "crdt_create", requestId: "create", roomId: world.roomId, relativePath: NOTE_PATH });
    const epoch = (await writer.next("crdt_created")).epoch as number;
    const files = Array.from({ length: revisions }, (_, index) => fixtureBytes(input.byteLength, index + 1));
    const slow = peers[0]!;
    const behind = revisions - 2;

    const doc = new Y.Doc();
    const editedAt = new Map<string, number>();
    doc.on("update", (update: Uint8Array) => {
      const encoded = Buffer.from(update).toString("base64");
      editedAt.set(encoded, performance.now());
      writer.send({ type: "crdt_update", requestId: `edit-${editedAt.size}`, roomId: world.roomId, relativePath: NOTE_PATH, epoch, update: encoded });
    });

    let payload = 0;
    let requestMs = 0;
    const uploadStarted = new Map<number, number>();
    const upload = async (first: number, end: number) => {
      for (let index = first; index < end; index++) {
        const result = await world.upload(uploaderEncoding(mix), files[index]!, index);
        payload += result.payload;
        requestMs += result.ms;
        uploadStarted.set(index + 1, result.started);
      }
    };
    const edits = async () => {
      for (let index = 0; index < input.markdownEdits; index++) {
        doc.getText(CRDT_TEXT_KEY).insert(0, `edit ${index}\n`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };

    slow.slowMs = SLOW_PAUSE_MS;
    slow.hold();
    const heldConnection = slow.connection();
    const connections = world.connections();
    const sampler = await startSampler();
    await Promise.all([upload(0, behind), edits()]);
    const unreadRevisions = world.unread(slow);
    const connectedWhileBehind = world.connections() === connections;
    slow.release();
    // On the connection it was held on: a receiver that lost it never gets the edits it missed.
    await slow.wait("what it was sent while it was not reading", () => (slow.version === behind && slow.updates.size >= input.markdownEdits ? true : undefined), heldConnection);
    await world.disconnect(slow);
    await upload(behind, behind + 1);
    await slow.connect();
    await upload(behind + 1, revisions);
    const finals = await Promise.all(peers.map((peer) => peer.reached(revisions)));
    await Promise.all(peers.map((peer) => peer.wait("all edits", () => (peer.updates.size >= input.markdownEdits ? true : undefined))));
    const memory = sampler.stop();
    await stranger.subscribe();
    const unauthorizedBytes = bytesTo(world, "unauthorized");

    const p95 = (values: number[]) => (values.length === 0 ? "" : round(values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!));
    const started = uploadStarted.get(1)!;
    const converge = round(Math.max(...finals.map((entry) => entry.at)) - started);
    const entriesFor = (peer: Peer) => world.sent.filter((entry) => entry.role === peer.device.role);
    let retransfers = 0;
    const rows = [
      row(base, memory, { workload: "burst", transport: httpTransport(uploaderEncoding(mix)), role: "writer", app_payload_bytes: payload, transfer_ms: round(requestMs), converge_ms: converge }),
      ...peers.map((peer) => {
        const versions = entriesFor(peer).map((entry) => entry.version);
        retransfers += versions.length - new Set(versions).size;
        return row(base, memory, {
          workload: "burst",
          transport: liveTransport(peer.encoding),
          role: peer === slow ? `${peer.device.role}-slow` : peer.device.role,
          app_payload_bytes: bytesTo(world, peer.device.role),
          // Not for the slow receiver: its delivery times are the schedule above, not the transport.
          transfer_ms: peer === slow ? "" : round(median([...peer.applied].map(([version, entry]) => entry.at - uploadStarted.get(version)!))),
          converge_ms: converge,
          md_p95_ms: p95([...peer.updates].map(([update, at]) => at - editedAt.get(update)!))
        });
      }),
      row(base, memory, { workload: "burst", transport: "ws", role: "unauthorized", app_payload_bytes: unauthorizedBytes })
    ];
    return {
      rows,
      slow: {
        connectedWhileBehind,
        unreadRevisions,
        pulledVersions: entriesFor(slow).filter((entry) => entry.channel === "pull").map((entry) => entry.version),
        undelivered: world.unread(slow)
      },
      converged: peers.every((peer) => peer.version === revisions),
      stale: peers.reduce((sum, peer) => sum + peer.stale, 0),
      corrupt: peers.reduce((sum, peer) => sum + peer.corrupt, 0),
      retransfers,
      reconnects: 1,
      markdownSamples: peers.reduce((sum, peer) => sum + peer.updates.size, 0),
      unauthorizedBytes,
      maxGapMs: memory.maxGapMs
    };
  } finally {
    await world.close();
  }
}

/** One byte over the limit must be refused by both upload paths before anything is stored. */
export async function runRejectOverLimit(limit: number) {
  const world = await openWorld({ maxFileBytes: limit });
  try {
    const bytes = fixtureBytes(limit + 1);
    const url = `/api/rooms/${world.roomId}/files`;
    const raw = await world.app.inject({ method: "PUT", url: `${url}/raw?path=fixture.png&baseVersion=0`, headers: { ...world.auth, "content-type": "application/octet-stream" }, payload: bytes });
    const base64 = await world.app.inject({ method: "PUT", url: `${url}/content`, headers: world.auth, payload: { relativePath: "fixture.png", baseVersion: 0, content: bytes.toString("base64") } });
    const listed = await world.app.inject({ method: "GET", url: `${url}?capabilities=extendedBinarySync`, headers: world.auth });
    return { rawStatus: raw.statusCode, base64Status: base64.statusCode, rawError: raw.json().error as unknown, base64Error: base64.json().error as unknown, filesStored: (listed.json().files as unknown[]).length };
  } finally {
    await world.close();
  }
}

async function idleControl(run: number): Promise<Row> {
  const sampler = await startSampler();
  await new Promise((resolve) => setTimeout(resolve, 500));
  return row({ fixture: "none", bytes: 0, receivers: 0, mix: "none", run }, sampler.stop(), { workload: "idle", transport: "none", role: "process", app_payload_bytes: 0 });
}

function csvPathFor(out: string | undefined): string {
  if (!out) return join(mkdtempSync(join(tmpdir(), "vault-rooms-phase-c-results-")), "results.csv");
  const path = resolve(out);
  const fromRepo = relative(fileURLToPath(new URL("../../../../", import.meta.url)), path);
  if (!fromRepo.startsWith("..") && !isAbsolute(fromRepo)) throw new Error("Write benchmark results outside the repository.");
  return path;
}

/**
 * Creates the results file, so that a path that cannot be used is found before the first workload. Each `add`
 * is on disk when it returns, so an interrupted run keeps its rows. An existing file is never replaced: it
 * may hold the rows of an earlier run.
 */
export function openCsv(out: string | undefined): { path: string; add(rows: Row[]): void } {
  const path = csvPathFor(out);
  try {
    writeFileSync(path, toCsv([]), { flag: "wx" });
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") throw new Error(`The output directory ${dirname(path)} does not exist.`);
    if (code === "EEXIST") throw new Error(statSync(path).isDirectory() ? `${path} is a directory: name a file in it.` : `${path} already exists: name a new file.`);
    throw new Error(`Cannot write ${path}: ${message}`);
  }
  return { path, add: (rows) => appendFileSync(path, csvLines(rows)) };
}

export async function runFullMatrix(options: { runs: number; out?: string }) {
  if (!Number.isSafeInteger(options.runs) || options.runs < 1) throw new Error("PHASE_C_RUNS must be a positive integer.");
  const csv = openCsv(options.out);
  process.stdout.write(`writing rows to ${csv.path}\n`);
  let rows = 0;
  const add = (produced: Row[]) => {
    csv.add(produced);
    rows += produced.length;
  };
  const notes: string[] = [];
  let maxGapMs = 0;
  const collect = <T extends { rows: Row[]; maxGapMs: number }>(result: T): T => {
    add(result.rows);
    maxGapMs = Math.max(maxGapMs, result.maxGapMs);
    return result;
  };

  const singles: Array<{ fixture: string; bytes: Buffer }> = (["256KiB", "1MiB", "5MiB", "20MiB"] as const).map((fixture) => ({ fixture, bytes: fixtureBytes(FIXTURE_SIZES[fixture]) }));
  // Optional QA fixtures: only the label reaches the CSV, never the file name.
  for (const [variable, fixture] of [["PHASE_C_IMAGE", "image"], ["PHASE_C_PDF", "pdf"]] as const) {
    const path = process.env[variable];
    if (path) singles.push({ fixture, bytes: readFileSync(path) });
    else notes.push(`${variable} not set: no ${fixture} fixture.`);
  }

  for (const limit of [DEFAULT_LIMIT, FIXTURE_SIZES["20MiB"]]) {
    const rejected = await runRejectOverLimit(limit);
    if (rejected.rawStatus !== 413 || rejected.base64Status !== 413 || rejected.filesStored !== 0) throw new Error(`Limit ${limit} was not enforced.`);
    notes.push(`limit ${limit}: ${limit + 1} bytes rejected, raw ${rejected.rawStatus}, base64 ${rejected.base64Status}, nothing stored.`);
  }

  for (let run = 1; run <= options.runs; run++) {
    // Paired runs: alternate which encoding goes first so that neither always inherits the other's heap.
    const pair: Encoding[] = run % 2 === 1 ? ["raw", "base64"] : ["base64", "raw"];
    const mixes = (receivers: number): Mix[] => (receivers === 1 ? pair : [...pair, "mixed"]);
    add([await idleControl(run)]);
    for (const { fixture, bytes } of singles) {
      for (const mix of pair) collect(await runSingle({ bytes, fixture, mix, run }));
    }
    for (const { fixture, receiverCounts, burstReceivers, revisions } of [
      { fixture: "5MiB" as const, receiverCounts: [1, 4, 8], burstReceivers: 4, revisions: 5 },
      { fixture: "20MiB" as const, receiverCounts: [1, 8], burstReceivers: 8, revisions: 4 }
    ]) {
      const byteLength = FIXTURE_SIZES[fixture];
      for (const receivers of receiverCounts) {
        for (const mix of mixes(receivers)) collect(await runFanout({ bytes: fixtureBytes(byteLength), fixture, receivers, mix, run }));
      }
      for (const mix of mixes(burstReceivers)) {
        const burst = collect(await runBurst({ byteLength, fixture, receivers: burstReceivers, mix, revisions, markdownEdits: 30, run }));
        const slowWasBehind = burst.slow.connectedWhileBehind && burst.slow.unreadRevisions === revisions - 2 && burst.slow.undelivered === 0;
        if (!burst.converged || !slowWasBehind || burst.stale > 0 || burst.corrupt > 0 || burst.unauthorizedBytes > 0) throw new Error(`Burst ${fixture} ${mix} run ${run} did not converge cleanly.`);
        notes.push(`burst ${fixture} ${mix} run ${run}: converged, slow receiver connected with ${burst.slow.unreadRevisions} revisions unread, stale 0, corrupt 0, retransfers ${burst.retransfers}, reconnects ${burst.reconnects}, markdown samples ${burst.markdownSamples}.`);
      }
    }
    process.stdout.write(`run ${run}/${options.runs} done\n`);
  }
  notes.push(`largest gap between memory samples: ${maxGapMs} ms.`);
  notes.push(MEMORY_NOTE);
  return { rows, notes, csvPath: csv.path };
}
