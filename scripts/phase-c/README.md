# Phase C measurements

Tooling for the measurement section of `docs/superpowers/specs/2026-12-21-phase-c-raw-binary-sync.md`.
Nothing here is bundled into `main.js`. Run the commands from the repository root. Use disposable rooms and
vaults, and keep fixtures, samples and results outside the repository.

| File | Use |
| --- | --- |
| `legacy-hash-check.mjs` | Read-only comparison of recorded binary hashes with the stored bytes |
| `fixtures.mjs` | Deterministic 256 KiB, 1 MiB, 5 MiB and 20 MiB files; hashes QA's image and PDF |
| `loopback-bench.mjs` | Full loopback matrix, written as CSV |
| `relay-sampler.cjs` | 10 ms memory samples of a standalone relay |
| `renderer-sampler.js` | 10 ms memory samples of an Obsidian renderer |
| `windows-peak.ps1` | Peak working set per PID on Windows |

## Read-only legacy hash check

Run it on an authorized snapshot: a copy of the database together with its matching blob directory, taken
while the relay is stopped.

```sh
node scripts/phase-c/legacy-hash-check.mjs --db <snapshot>/relay.sqlite --blobs <blob root>
```

The blob root is `<database directory>/blobs` for the embedded relay (the plugin's `server-data/blobs`) and
`data/blobs`, relative to the relay's working directory, for the standalone relay.

It prints only `{"live":…,"compared":…,"mismatched":…,"unreadable":…}`: no file names or contents. It reads an
in-memory copy of the database and writes nothing. An unreadable row (missing version or blob) is no evidence of
parity, so investigate any before drawing a conclusion. A wrong blob root shows up as `unreadable`, not as an error.

## Loopback benchmark

```sh
node scripts/phase-c/loopback-bench.mjs --runs 5 --out <directory outside the repository>/results.csv
```

Without `--out` the CSV goes to a new directory under the OS temp directory. The path is printed at the start, and
rows are written as they are produced, so an interrupted run keeps the ones it finished. `--out` must name a new
file in an existing directory: an existing file is refused, never overwritten or appended to. Set
`PHASE_C_IMAGE` and `PHASE_C_PDF` to QA's files to add them to the single-transfer workload. The default
`vitest run` executes a short byte-count and convergence check only.

The relay and every simulated device run in one process over plain HTTP and WebSocket on 127.0.0.1. The
devices are not the plugin: they do no vault writes. So:

- Byte counts are exact application payload (HTTP bodies and WebSocket messages), without headers or TLS.
- Times compare the two encodings on one machine. They are not LAN or plugin times.
- The memory columns describe the whole benchmark process. They are not relay or renderer figures and must not be
  used for the acceptance budget. They must not be compared between encodings either: memory kept from earlier
  workloads raises the idle baseline, so a row's figure depends on what ran before it.

In a burst, the first receiver is slow, on a schedule counted in revisions so that both encodings get the same
one. It reads nothing while all but the last two revisions and the 30 Markdown edits are sent to it, then reads
them, stopping for 150 ms after each revision. It is then disconnected, misses one revision, reconnects and pulls
it, and receives the last one live. The uploader waits while the slow receiver reads and reconnects, so nothing is
sent to a closing connection. 5 MiB bursts have five revisions and 20 MiB bursts four.

Columns: `bytes` is the file size; `app_payload_bytes` is what that role sent or received for the file in that
row (in a burst, all revisions, including the pull after reconnecting).

| Row | `transfer_ms` | `converge_ms` |
| --- | --- | --- |
| Single upload | the upload request | empty |
| Fanout writer | the upload request | the last receiver having it |
| Single live, fanout receiver | upload start to the receiver having the file | the last receiver having it |
| Single cold mount | the pull | the pull |
| Single warm sync | empty | the reconnect |
| Burst writer | the upload requests added up, without the waits | first upload start to the last receiver having the final revision, waits included |
| Burst receiver | median of upload start to delivery over its revisions; empty for the slow receiver | the same value as the writer row |

A burst's `converge_ms` includes the slow receiver's schedule (its 150 ms stops and the reconnect), so a
percentage difference between encodings understates the transport's: do not apply the acceptance budget to it.
`md_p95_ms` is the p95 delay of the 30 Markdown edits on that receiver. The slow receiver's edits queue with the revisions
it has not read, so its value includes the time it was not reading.

## Physical-machine run

Use two machines on one LAN (macOS and Windows), the same link, settings and fixtures for `0.3.0` and Phase C.
Record OS, Obsidian and plugin versions, relay type, CPU, RAM, link, fixture size, receiver count and the
transport that actually ran.

1. Create fixtures: `node scripts/phase-c/fixtures.mjs --out <directory> [<image> <pdf>]`. Compare the printed
   hashes on both machines.
2. Do **five paired runs per workload** (`0.3.0` and Phase C, alternating which goes first), with cold-mount and
   warm-sync results kept apart. Start each from fresh processes.
3. Record an **idle-only control**: the same processes and sampling duration with no transfer.
4. Start the samplers, sample idle, run the workload, stop the samplers.
5. Report peak RSS above the idle median per role, transfer and convergence medians and ranges, Markdown p95 from
   at least 30 edits, and the largest sampling gap.

**Standalone relay.** Measure the relay PID and each renderer PID. Preload the sampler into the relay process
itself, not into a `pnpm` or `tsx` launcher. The relay keeps `data/` under its working directory, so start it in
an empty directory (`$REPO` is the absolute repository path):

```sh
PHASE_C_SAMPLES=$PWD/relay.jsonl node \
  --require "$REPO/scripts/phase-c/relay-sampler.cjs" \
  --import "$REPO/apps/relay-server/node_modules/tsx/dist/esm/index.mjs" \
  "$REPO/apps/relay-server/src/index.ts"
```

**Renderers.** Open each measured vault's developer console and paste `renderer-sampler.js`. It prints the PID and
writes `<vault>/.obsidian/phase-c-renderer-<pid>.jsonl`; stop it with `phaseCSampler.stop()`. Paste it again after
a reload and record the new PID. Keep the window visible: a background window throttles timers, which shows as a
large sampling gap. Delete the sample files from the vault afterwards.

**Embedded relay.** The host renderer is **one process** holding both the plugin and the relay: report it once.
Never substitute or add the Electron main process.

**Windows peak.** Before the recorded processes exit, at a PowerShell prompt in the repository, call the script
once per PID:

```powershell
foreach ($id in 1234, 5678) { powershell -File scripts/phase-c/windows-peak.ps1 -Id $id }
```

(`powershell -File` passes `1234,5678` as one string, so several PIDs cannot go into one `-Id` there.) If the
execution policy does not allow scripts, type the command the script runs instead:
`Get-Process -Id 1234,5678 | Select-Object Id, PeakWorkingSet64`. **Neither form has been run on Windows yet**:
try them before the recorded run.

**macOS peak.** `/usr/bin/time -l` only for a directly launched standalone relay (put it in front of the `node`
command above). For Obsidian use the renderer samples: a launcher's or parent's high-water mark is not a renderer
peak.

**Wire bytes.** Capture on **one side** of the isolated link, so nothing is counted twice, and report them apart
from application bytes, with the negotiated transport, retries and transfer counts.

**Unchanged upgrade** (seed with `0.3.0`, reopen with Phase C: zero downloads, reuploads, revisions and conflict
copies) is a manual check; this tooling does not automate it.

## Two questions to answer on real hardware

**Does a 20 MiB pull fit the 10 s limit on pinned TLS?** `pinnedRequestBytes`
(`apps/obsidian-plugin/src/pinnedTransport.ts`) aborts 10 s after the request starts, however much has arrived, so
a 20 MiB pull needs at least 2 MiB/s (about 17 Mbit/s) sustained, more with several receivers sharing the link.
To answer it: configure 20 MiB on a pinned relay, cold mount the 20 MiB fixture over the measured link, five times
each with 1 and 8 receivers, and record the duration and any `Request timed out.` (`ETIMEDOUT`). The loopback
benchmark cannot answer this.

**What does that transport cost in memory?** `withLazyJson` in the same file decodes a body to text only when a
caller reads `text` or `json`, which a raw download never does. It still copies the bytes into `arrayBuffer`, so for
a while the chunks, the joined buffer and the copy coexist. To measure it: with `renderer-sampler.js` running, pull
the 5 MiB and 20 MiB fixtures over pinned TLS and compare peak RSS, `heapUsed` and `external` above idle with the
same pulls over unpinned HTTP (which uses another client path). A repeatable difference is the cost of this transport.
