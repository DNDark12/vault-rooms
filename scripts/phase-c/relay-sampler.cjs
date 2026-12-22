// Memory sampler preloaded into a standalone relay: node --require <this file> ...
// Writes one JSON line every 10 ms to PHASE_C_SAMPLES (default: <OS temp>/phase-c-relay-<pid>.jsonl).
"use strict";

const { openSync, writeSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { isMainThread } = require("node:worker_threads");

// Loader worker threads run preloads too; one sampler per process is enough.
if (isMainThread) {
  const path = process.env.PHASE_C_SAMPLES || join(tmpdir(), `phase-c-relay-${process.pid}.jsonl`);
  const file = openSync(path, "a");
  const sample = () => {
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
    // Written at once, so that stopping the relay with Ctrl+C loses nothing. `t` exposes sampling gaps.
    writeSync(file, `${JSON.stringify({ t: Date.now(), pid: process.pid, rss, heapUsed, external, arrayBuffers })}\n`);
  };
  sample();
  setInterval(sample, 10).unref();
  process.stderr.write(`phase-c sampler: pid ${process.pid}, writing ${path}\n`);
}
