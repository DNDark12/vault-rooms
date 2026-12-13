// Scans the built main.js. Strict-zero tokens and modules must never appear (no file access of its own, no eval, no
// environment). Timers, globals and fetch may appear only as often as reviewed: a changed count needs a look at the
// source first, then the new count here with why. Required markers are security settings that must never silently
// disappear: TLS 1.3 as the minimum version, and the channel-binding label that ties peer authentication to TLS.
// "os" is allowed: os.hostname() names this computer by default, os.networkInterfaces() lists its LAN addresses.
//
// Baselines are the counts of 0.3.9's bundle: lowered to what the code uses, so any new use is looked at.
// - setTimeout( 26 -> 27: a swap's rename held a moment by another program is tried again after a pause (diskStore.ts, held).
// - setTimeout( 27 -> 30, clearTimeout( 25 -> 27: deletions counted from the last one (roomFolder.ts, waitForDeletions), a
//   catch-up passed on by one comparison (mesh.ts, compareOthersSoon), a join's peer given up on when quiet (mesh.ts,
//   JoinHandshake). window.setTimeout 5 -> 6: settings saved again when a save failed (plugin.ts, saveSettingsLater).
// - clearTimeout( 27 -> 28: the comparison after a catch-up waits for it to be quiet (mesh.ts, compareOthersSoon).
// - setTimeout( 30 -> 10, setInterval( 5 -> 3, clearTimeout( 28 -> 5, clearInterval( 5 -> 1: the network and sync timers
//   go through timers.ts (Node's timers in Obsidian: a hidden window's own run about once a minute).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TIER2_STRICT_ZERO = ["fastify", "Fastify", "ajv", "new Function", "eval(", "process.env", "node:fs", "console.log(", "console.info(", "console.trace("];

const TIER3_APPROVED_BASELINE = {
  "setTimeout(": 10,
  "setInterval(": 3,
  "clearTimeout(": 5,
  "clearInterval(": 1,
  "globalThis": 6,
  "fetch(": 0,
  "window.setTimeout": 6
};

const REQUIRED_PRESENT = ["TLSv1.3", "EXPORTER-vault-rooms-peer-auth"];

// Modules matched as a require/import specifier, not a substring.
const STRICT_ZERO_MODULES = ["child_process", "fs"];

const moduleReferences = (bundle, name) =>
  bundle.match(new RegExp(`(?:require\\(\\s*|from\\s*)["'](?:node:)?${name}["']`, "g"))?.length ?? 0;

const countOf = (bundle, token) => {
  let count = 0;
  let index = bundle.indexOf(token);
  while (index !== -1) {
    count += 1;
    index = bundle.indexOf(token, index + token.length);
  }
  return count;
};

/**
 * @param {string} bundle
 * @returns {{ failed: boolean, lines: string[] }}
 */
function scanBundle(bundle) {
  let failed = false;
  const lines = [];

  for (const token of TIER2_STRICT_ZERO) {
    const count = countOf(bundle, token);
    if (count !== 0) {
      failed = true;
      lines.push(`FAIL [tier2 strict-zero] "${token}" found ${count} time(s) in main.js - must be 0.`);
    }
  }

  for (const name of STRICT_ZERO_MODULES) {
    const count = moduleReferences(bundle, name);
    if (count !== 0) {
      failed = true;
      lines.push(`FAIL [tier2 strict-zero] module "${name}" is required ${count} time(s) in main.js - must be 0.`);
    }
  }

  for (const [token, approved] of Object.entries(TIER3_APPROVED_BASELINE)) {
    const count = countOf(bundle, token);
    if (count > approved) {
      failed = true;
      lines.push(`FAIL [tier3/4 regression] "${token}" appears ${count} time(s), approved baseline is ${approved}. A new dependency likely introduced this - read the source, then either fix it at the source (like lib0-environment.js/lib0-logging.js) or raise the approved baseline here with a written justification, same as the existing history in this file's header comment.`);
    } else {
      lines.push(`ok   [tier3/4] "${token}": ${count} (approved baseline ${approved})`);
    }
  }

  for (const token of REQUIRED_PRESENT) {
    const count = countOf(bundle, token);
    if (count === 0) {
      failed = true;
      lines.push(`FAIL [required-present] "${token}" not found in main.js - expected present (e.g. ws's noServer/maxPayload).`);
    } else {
      lines.push(`ok   [required-present] "${token}": ${count}`);
    }
  }

  lines.push(`main.js size: ${bundle.length} bytes`);
  return { failed, lines };
}

// Run as a script by build:plugin (nothing imports it).
const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const bundle = readFileSync(resolve(root, "main.js"), "utf8");
const { failed, lines } = scanBundle(bundle);

// The scan report is command output, not diagnostic logging.
process.stdout.write(lines.join("\n") + "\n");

if (failed) {
  process.stderr.write("\nBundle scan FAILED - see FAIL lines above.\n");
  process.exitCode = 1;
}
