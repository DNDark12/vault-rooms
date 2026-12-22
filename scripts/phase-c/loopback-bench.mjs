// Runs the full loopback matrix. The benchmark itself is in apps/relay-server/test/phase-c/, where it can
// import the relay's TypeScript sources.
// Usage: node scripts/phase-c/loopback-bench.mjs [--runs 5] [--out <results.csv outside the repository>]

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({ options: { runs: { type: "string" }, out: { type: "string" } } });

const result = spawnSync(
  process.execPath,
  [resolve(root, "node_modules/vitest/vitest.mjs"), "run", "apps/relay-server/test/phase-c-loopback-bench.test.ts", "--disableConsoleIntercept"],
  {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      PHASE_C_BENCH: "full",
      ...(values.runs ? { PHASE_C_RUNS: values.runs } : {}),
      ...(values.out ? { PHASE_C_OUT: resolve(values.out) } : {})
    }
  }
);
process.exitCode = result.status ?? 1;
