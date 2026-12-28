import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addsNothingTo, computeTextDiff, mergeTexts, reconcileYTextWithDiskText, textEdits } from "./crdtReconcile.js";

/** Reconstructs the target text from a diff's ops, so tests can assert correctness without
 *  depending on any particular (equally-valid) minimal edit script - only that applying the script
 *  actually reproduces the target text. */
function applyDiff(ops: ReturnType<typeof computeTextDiff>): string {
  let result = "";
  for (const op of ops) {
    if (op.op !== "delete") {
      result += op.text;
    }
  }
  return result;
}

describe("computeTextDiff", () => {
  it("returns no ops for identical strings (except a single equal op for non-empty text)", () => {
    expect(computeTextDiff("", "")).toEqual([]);
    expect(computeTextDiff("same", "same")).toEqual([{ op: "equal", text: "same" }]);
  });

  it("captures a pure insertion", () => {
    const ops = computeTextDiff("hello", "hello world");
    expect(applyDiff(ops)).toBe("hello world");
  });

  it("captures a pure deletion", () => {
    const ops = computeTextDiff("hello world", "hello");
    expect(applyDiff(ops)).toBe("hello");
  });

  it("captures a replacement in the middle", () => {
    const ops = computeTextDiff("the cat sat", "the dog sat");
    expect(applyDiff(ops)).toBe("the dog sat");
  });

  it("captures two separately-edited regions without collapsing them into one big replacement", () => {
    const oldText = "AAAA middle BBBB";
    const newText = "XXXX middle YYYY";
    const ops = computeTextDiff(oldText, newText);
    expect(applyDiff(ops)).toBe(newText);
    // A real multi-region diff keeps "middle" as a shared equal op distinct from the two edited
    // regions - a naive whole-span replacement would instead emit one delete + one insert covering
    // everything including "middle".
    expect(ops.some((op) => op.op === "equal" && op.text.includes("middle"))).toBe(true);
  });

  it("falls back to a coarse (but still correct) delete+insert for a pathologically large differing region", () => {
    const oldText = "a".repeat(2000);
    const newText = "b".repeat(2000);
    const ops = computeTextDiff(oldText, newText);
    expect(applyDiff(ops)).toBe(newText);
  });
});

describe("reconcileYTextWithDiskText", () => {
  function docWithText(initial: string): { doc: Y.Doc; text: Y.Text } {
    const doc = new Y.Doc();
    const text = doc.getText("content");
    if (initial) text.insert(0, initial);
    return { doc, text };
  }

  it("is a no-op when disk text already matches - does not grow the update log", () => {
    const { doc, text } = docWithText("hello world");
    const before = Y.encodeStateAsUpdate(doc);

    const changed = reconcileYTextWithDiskText(text, "hello world", null);

    expect(changed).toBe(false);
    expect(text.toString()).toBe("hello world");
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  });

  it("applies a disk-side edit made while no doc was bound", () => {
    const { text } = docWithText("hello world");

    const changed = reconcileYTextWithDiskText(text, "hello CRDT world", null);

    expect(changed).toBe(true);
    expect(text.toString()).toBe("hello CRDT world");
  });

  it("preserves a concurrent remote edit made on another peer while reconciling a local disk change", () => {
    const { doc: docA, text: textA } = docWithText("shared start");
    const docB = new Y.Doc();
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
    const textB = docB.getText("content");

    // Peer A reconciles a local disk edit (offline) ...
    reconcileYTextWithDiskText(textA, "shared start + offline edit", null);
    // ... while peer B makes its own remote edit concurrently.
    textB.insert(textB.length, " + remote edit");

    // Reconnect: relay each side's full state to the other (mirrors the Phase 0.3 spike).
    const RELAY_ORIGIN = Symbol("relay");
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), RELAY_ORIGIN);
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), RELAY_ORIGIN);

    expect(textA.toString()).toBe(textB.toString());
    expect(textA.toString()).toContain("offline edit");
    expect(textA.toString()).toContain("remote edit");
  });

  it("applies origin tagging so the caller can distinguish reconcile-driven updates from other origins", () => {
    const { doc, text } = docWithText("hello");
    const origins: unknown[] = [];
    doc.on("update", (_update: Uint8Array, origin: unknown) => origins.push(origin));

    const LOCAL_ORIGIN = Symbol("local-reconcile");
    reconcileYTextWithDiskText(text, "hello world", LOCAL_ORIGIN);

    expect(origins).toEqual([LOCAL_ORIGIN]);
  });

  // Deterministic PRNG (mulberry32) so a failure is reproducible - the seed is printed on failure
  // rather than depending on Math.random(), per the plan's "fixed seed, prints the seed on failure"
  // requirement for this reconciliation property test.
  function mulberry32(seed: number): () => number {
    let a = seed;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const ALPHABET = "abcde \n";

  function randomText(rand: () => number, length: number): string {
    let out = "";
    for (let i = 0; i < length; i++) {
      out += ALPHABET[Math.floor(rand() * ALPHABET.length)];
    }
    return out;
  }

  function mutate(rand: () => number, text: string): string {
    if (!text) return randomText(rand, 5);
    const start = Math.floor(rand() * text.length);
    const deleteLen = Math.floor(rand() * Math.min(5, text.length - start));
    const insertLen = Math.floor(rand() * 6);
    return text.slice(0, start) + randomText(rand, insertLen) + text.slice(start + deleteLen);
  }

  const FIXED_SEED = 424242;

  it(`converges to the exact target text across randomized reconciles (fixed seed ${FIXED_SEED})`, () => {
    const rand = mulberry32(FIXED_SEED);
    try {
      let current = randomText(rand, 20);
      const { text } = docWithText(current);
      for (let iteration = 0; iteration < 200; iteration++) {
        const next = mutate(rand, current);
        reconcileYTextWithDiskText(text, next, null);
        expect(text.toString()).toBe(next);
        current = next;
      }
    } catch (error) {
      console.error(`crdtReconcile fuzz test failed with seed ${FIXED_SEED}`);
      throw error;
    }
  });
});

describe("a long text", () => {
  const lines = Array.from({ length: 400 }, (_, index) => `line ${index}: ${"some words ".repeat(5)}`);
  const long = lines.join("\n");
  const paragraph = Array.from({ length: 3_000 }, (_, index) => `word${index}`).join(" ");

  it.each([["lines", long], ["one paragraph", paragraph]])("keeps what neither side changed when both edited its start and end (%s)", (_kind, base) => {
    const merged = mergeTexts(base, `A ${base} A`, `B ${base} B`);
    expect(merged.split(base)).toHaveLength(2);
    expect([...merged].filter((letter) => letter === "A" || letter === "B").sort().join("")).toBe("AABB");
  });

  it("finds edits far apart as separate small ones", () => {
    const edited = long.replace("line 3:", "row 3:").replace("line 200:", "line 200 and more:").replace(`${lines[390]!}\n`, "");
    const edits = textEdits(long, edited);
    expect(edits.reduce((total, { from, to, insert }) => total + (to - from) + insert.length, 0)).toBeLessThan(100);
    let result = long;
    for (const { from, to, insert } of [...edits].reverse()) result = result.slice(0, from) + insert + result.slice(to);
    expect(result).toBe(edited);
  });

  it("is still replaced correctly when nothing is the same", () => {
    const other = Array.from({ length: 3_000 }, (_, index) => `x${index}`).join("\n");
    expect(applyDiff(computeTextDiff(long, other))).toBe(other);
  });
});

it("never cuts an emoji in half", () => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, "a \u{1F600} b \u{1F600}");
  reconcileYTextWithDiskText(text, "a \u{1F601} b \u{1FA00}!", null);
  expect(text.toJSON()).toBe("a \u{1F601} b \u{1FA00}!");
  reconcileYTextWithDiskText(text, "\u{1F601}", null);
  expect(text.toJSON()).toBe("\u{1F601}");
  for (const [from, to] of [["\u{1F600}", "\u{1FA00}"], ["\u{1F600}", "\u{1F601}"]] as const) {
    expect(textEdits(from, to)).toEqual([{ from: 0, to: 2, insert: to }]);
  }
});

describe("mergeTexts", () => {
  it("makes a change that both texts have once", () => {
    expect(mergeTexts("one\n", "A's\none\n", "A's\none\ntyped\n")).toBe("A's\none\ntyped\n");
  });

  it("keeps what each of them added at the same place", () => {
    const merged = mergeTexts("- one\n- two\n", "- one\n- An\n- two\n", "- one\n- Anh\n- two\n");
    expect(merged.split("\n").sort()).toEqual(["", "- An", "- Anh", "- one", "- two"].sort());
  });
});

describe("addsNothingTo", () => {
  it.each([
    ["the same text", "a\nb", "a\nb", "a\nb", true],
    ["a new line cut short", "a\nhello world", "a\nhello", "a", true],
    ["a base line that the file and the newer text both go on with", "a and more", "a and", "a", true],
    ["a base line whose end both replaced", "one three four", "one three", "one two", true],
    ["a base line that is gone from both", "b", "b", "a\nb", true],
    ["the end of a base line", "a b\nc", "a\nc", "a b\nc", false],
    ["the end of a base line that the newer text goes on with", "a b c", "a", "a b", false],
    ["the end of a base line that the newer text has only in part", "a bc", "a", "a bcd", false],
    ["the end of a base line next to a line that starts the same", "ab\nab c", "ab\nab", "ab\nab c", false],
    ["a whole base line", "a\nb", "a", "a\nb", false],
    ["one of two blank lines", "a\n\n\nb", "a\n\nb", "a\n\n\nb", false],
    ["a new line that lacks a piece in the middle", "a\nshared XY baseline", "a\nshared X baseline", "a", true],
    ["a base line that goes on in the middle", "shared XY baseline", "shared X baseline", "shared baseline", true],
    ["a piece in the middle of a base line", "a b c", "a c", "a b c", false],
    ["a line that lacks two pieces", "a\n1x2y3", "a\n123", "a", false],
    ["text the newer one lacks", "a", "a\nb", "a", false]
  ])("%s", (_case, newer, text, base, expected) => {
    expect(addsNothingTo(newer, text, { base, sameTyping: true })).toBe(expected);
  });

  it("takes a shorter line as cut short when the text both started from is unknown", () => {
    expect(addsNothingTo("a b", "a", { sameTyping: true })).toBe(true);
    expect(addsNothingTo("a", "a b", { sameTyping: true })).toBe(false);
  });

  it("does not take the line of somebody else as a longer version of this one", () => {
    expect(addsNothingTo("- one\n- Anh\n- two", "- one\n- An\n- two", { base: "- one\n- two", sameTyping: false })).toBe(false);
    expect(addsNothingTo("- one\n- Anh\n- An", "- one\n- An", { base: "- one", sameTyping: false })).toBe(true);
  });

  it("finds nothing in an empty text, unless the text both started from was deleted", () => {
    expect(addsNothingTo("a", "", { sameTyping: false })).toBe(true);
    expect(addsNothingTo("a", "", { base: "", sameTyping: false })).toBe(true);
    expect(addsNothingTo("a", "", { base: "a", sameTyping: false })).toBe(false);
    expect(addsNothingTo("", "a", { sameTyping: false })).toBe(false);
  });
});
