// Paste into the developer console of the measured vault. Stop with: phaseCSampler.stop()
// Writes one JSON line every 10 ms to <vault>/.obsidian/phase-c-renderer-<pid>.jsonl. No network calls.
(() => {
  if (process.type !== "renderer") throw new Error(`Not a renderer process: ${process.type}`);
  globalThis.phaseCSampler?.stop();
  const fs = require("fs");
  const path = require("path");
  const file = path.join(app.vault.adapter.getBasePath(), app.vault.configDir, `phase-c-renderer-${process.pid}.jsonl`);
  const out = fs.createWriteStream(file, { flags: "a" });
  let last = Date.now();
  let samples = 0;
  let maxGapMs = 0;
  const sample = () => {
    const t = Date.now();
    maxGapMs = Math.max(maxGapMs, t - last);
    last = t;
    samples += 1;
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
    out.write(`${JSON.stringify({ t, pid: process.pid, rss, heapUsed, external, arrayBuffers })}\n`);
  };
  sample();
  const timer = setInterval(sample, 10);
  globalThis.phaseCSampler = {
    stop() {
      clearInterval(timer);
      out.end();
      delete globalThis.phaseCSampler;
      console.log(`phase-c sampler stopped: pid ${process.pid}, ${samples} samples, largest gap ${maxGapMs} ms, ${file}`);
    }
  };
  console.log(`phase-c sampler started: pid ${process.pid} (${process.type}), writing ${file}`);
})();
