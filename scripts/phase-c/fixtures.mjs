// Deterministic benchmark fixtures. The same size and seed give the same bytes on every machine.
// Usage: node scripts/phase-c/fixtures.mjs --out <directory outside the repository> [image or PDF to hash ...]
// The image and PDF fixtures are supplied by QA; this script only hashes them.

import { createCipheriv, createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const FIXTURE_SIZES = {
  "256KiB": 262_144,
  "1MiB": 1_048_576,
  "5MiB": 5_242_880,
  "20MiB": 20_971_520
};

/** Incompressible bytes: an AES-CTR keystream under a key derived from the size and seed. */
export function fixtureBytes(byteLength, seed = 0) {
  const key = createHash("sha256").update(`vault-rooms-phase-c:${byteLength}:${seed}`).digest();
  return createCipheriv("aes-256-ctr", key, Buffer.alloc(16)).update(Buffer.alloc(byteLength));
}

const describeBytes = (label, bytes) => `${label} ${bytes.byteLength} ${createHash("sha256").update(bytes).digest("hex")}\n`;

// Node resolves symlinks for import.meta.url but leaves argv as typed.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const { values, positionals } = parseArgs({ options: { out: { type: "string" } }, allowPositionals: true });
  if (!values.out && positionals.length === 0) {
    process.stderr.write("Usage: node scripts/phase-c/fixtures.mjs --out <directory> [file to hash ...]\n");
    process.exit(2);
  }
  if (values.out) {
    const out = resolve(values.out);
    const fromRepo = relative(fileURLToPath(new URL("../../", import.meta.url)), out);
    if (!fromRepo.startsWith("..") && !isAbsolute(fromRepo)) {
      throw new Error("Write fixtures outside the repository.");
    }
    mkdirSync(out, { recursive: true });
    for (const [label, size] of Object.entries(FIXTURE_SIZES)) {
      const bytes = fixtureBytes(size);
      // A binary extension, so the relay and the plugin treat the file as binary.
      const path = join(out, `phase-c-${label}.png`);
      writeFileSync(path, bytes);
      process.stdout.write(describeBytes(path, bytes));
    }
  }
  for (const path of positionals) process.stdout.write(describeBytes(path, readFileSync(path)));
}
