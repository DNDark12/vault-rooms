import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { changedMiddle, mergeLines, reconcileYTextByLines } from "./crdtReconcile.js";

describe("reconcileYTextByLines", () => {
  /** Reconcile `from` to `to`; returns the result and the update it made. */
  function byLines(from: string, to: string): { result: string; update: ReturnType<typeof Y.decodeUpdate> } {
    const doc = new Y.Doc();
    const text = doc.getText("content");
    text.insert(0, from);
    let update: ReturnType<typeof Y.decodeUpdate> | null = null;
    doc.once("update", (bytes: Uint8Array) => (update = Y.decodeUpdate(bytes)));
    reconcileYTextByLines(text, to, null);
    return { result: text.toString(), update: update! };
  }

  it("turns a note into another", () => {
    const cases = [["", "a\n"], ["a\n", ""], ["a", ""], ["", "a"], ["a\nb\nc\n", "a\nB\nc\n"], ["a\nb", "a\nb\nc"], ["a\nb\nc\n", "x\nb\ny\nz\n"], ["a\nb\nc\nd\n", "a\nd\n"], ["a\nb\nc", "a"], ["a\nb\nc", "c"], ["😃 a\n", "😃 b\n"], ["\n\n", "\n"], ["x", "\n\nx\n\n"]];
    for (const [from, to] of cases) expect(byLines(from!, to!).result, JSON.stringify([from, to])).toBe(to);
    // And any edit of lines, at random (fixed seed).
    let seed = 7;
    const random = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
    const words = ["", "a", "bb", "start: 2030-01-09", "end", "😃"];
    for (let round = 0; round < 300; round++) {
      const note = () => Array.from({ length: random(6) }, () => words[random(words.length)]).join("\n");
      const [from, to] = [note(), note()];
      expect(byLines(from, to).result, JSON.stringify([from, to])).toBe(to);
    }
  });

  it("only adds when lines are added at either end, with or without a final line break", () => {
    for (const [from, to] of [["a\nb", "a\nb\nc"], ["a\nb\n", "a\nb\nc\n"], ["a\nb", "x\na\nb"], ["a\nb", "a\nb\n"]]) {
      expect(byLines(from!, to!).update.ds.clients.size, JSON.stringify([from, to])).toBe(0);
    }
  });

  it("puts each new line in front of the line it replaced", () => {
    const { update } = byLines("---\nstart: 2030-01-09\nend: 2030-01-20\n---\n", "---\nstart: 2030-01-12\nend: 2030-01-23\n---\n");
    const runs = update.structs.map((struct) => ({ text: ((struct as Y.Item).content as Y.ContentString).str, right: (struct as Y.Item).rightOrigin!.clock }));
    // Positions in the original text: "start..." begins at 4, "end..." at 22.
    expect(runs).toEqual([
      { text: "start: 2030-01-12\n", right: 4 },
      { text: "end: 2030-01-23\n", right: 22 }
    ]);
  });

  it("replaces a changed line whole, so two computers changing it take out the same text", () => {
    const base = new Y.Doc();
    base.getText("content").insert(0, "---\nstart: 2030-01-09\n---\n");
    const deletedBy = (to: string) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(base));
      let deleted: unknown;
      doc.once("update", (update: Uint8Array) => (deleted = Y.decodeUpdate(update).ds));
      reconcileYTextByLines(doc.getText("content"), to, null);
      return deleted;
    };
    expect(deletedBy("---\nstart: 2030-01-12\n---\n")).toEqual(deletedBy("---\nstart: 2030-02-03\n---\n"));
  });
});

describe("changedMiddle", () => {
  const apply = (a: string, { from, to, insert }: ReturnType<typeof changedMiddle>) => a.slice(0, from) + insert + a.slice(to);

  it("replaces only what differs", () => {
    expect(changedMiddle("a\nb\nc\n", "a\nb!\nc\n")).toEqual({ from: 3, to: 3, insert: "!" });
    expect(changedMiddle("same", "same")).toEqual({ from: 4, to: 4, insert: "" });
    expect(changedMiddle("", "new")).toEqual({ from: 0, to: 0, insert: "new" });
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

  it("never splits an emoji, so what another computer receives is intact", () => {
    for (const [before, after] of [
      ["😀", "😃"],
      ["a😀b", "a😃b"],
      ["x\u{1F600}", "y\u{1F600}"],
      ["\u{1F600}\u{1F601}", "\u{1F600}\u{1F602}"],
      ["תכנית 👍", "תכנית 👎"]
    ] as const) {
      const change = changedMiddle(before, after);
      expect(apply(before, change)).toBe(after);
      // Neither end falls between the two halves of a pair.
      for (const at of [change.from, change.to]) expect(/[\uDC00-\uDFFF]/.test(before[at] ?? "") && /[\uD800-\uDBFF]/.test(before[at - 1] ?? "")).toBe(false);
    }
  });

  const FIXED_SEED = 424242;

  it(`turns one text into the other across randomized edits (fixed seed ${FIXED_SEED})`, () => {
    const rand = mulberry32(FIXED_SEED);
    try {
      let current = randomText(rand, 20);
      for (let iteration = 0; iteration < 200; iteration++) {
        const next = mutate(rand, current);
        expect(apply(current, changedMiddle(current, next))).toBe(next);
        current = next;
      }
    } catch (error) {
      console.error(`crdtReconcile fuzz test failed with seed ${FIXED_SEED}`);
      throw error;
    }
  });
});

describe("mergeLines", () => {
  const board = (todo: string[], done: string[], head = "---\nkanban-plugin: board\n---\n") => `${head}\n## To do\n\n${todo.join("\n")}\n\n\n## Done\n\n**Complete**\n${done.join("\n")}\n`;

  it("keeps the changes of both to different lines, next to each other too", () => {
    expect(mergeLines("a\nb\nc\n", "a2\nb\nc\n", "a\nb\nc2\n")).toBe("a2\nb\nc2\n");
    expect(mergeLines("a\nb\nc\n", "a\nb2\nc\n", "a\nb\nc2\n")).toBe("a\nb2\nc2\n");
  });

  it("is a clash when both changed the same line otherwise, or one changed a line the other took out", () => {
    expect(mergeLines("a\nb\n", "a ours\nb\n", "a theirs\nb\n")).toBeNull();
    expect(mergeLines("a\nb\nc\n", "a\nc\n", "a\nb2\nc\n")).toBeNull();
  });

  it("takes a change both made once, and either side whole when the other changed nothing", () => {
    expect(mergeLines("a\nb\n", "a2\nb\n", "a2\nb\n")).toBe("a2\nb\n");
    expect(mergeLines("a\nb\n", "a\nb\n", "a\nb2\n")).toBe("a\nb2\n");
    expect(mergeLines("a\nb\n", "a2\nb\n", "a\nb\n")).toBe("a2\nb\n");
  });

  it("keeps lines both put in at the same place, theirs first, and those of one already among the other's once", () => {
    expect(mergeLines("a\n", "a\nours\n", "a\ntheirs\n")).toBe("a\ntheirs\nours\n");
    expect(mergeLines("a\n", "a\nours\n", "a\ntheirs\nours\n")).toBe("a\ntheirs\nours\n");
    expect(mergeLines("a", "a\nours", "a\ntheirs")).toBe("a\ntheirs\nours");
  });

  it("merges a card moved on one computer with another card edited on the other", () => {
    const base = board(["- [ ] task a", "- [ ] task b"], ["- [x] task d"]);
    const moved = board(["- [ ] task a"], ["- [x] task b", "- [x] task d"]);
    const edited = board(["- [ ] task a - Ben", "- [ ] task b"], ["- [x] task d"]);
    expect(mergeLines(base, moved, edited)).toBe(board(["- [ ] task a - Ben"], ["- [x] task b", "- [x] task d"]));
    // The same card moved here and edited there is a clash.
    expect(mergeLines(base, moved, board(["- [ ] task a", "- [ ] task b - Ben"], ["- [x] task d"]))).toBeNull();
  });

  it("takes a board's header written over the same way by both once (Kanban saving a header a plugin wrote)", () => {
    const plugin = "---\nkanban-plugin: board\nstatus: doing\n---\n";
    const kanban = "---\n\nkanban-plugin: board\nstatus: doing\n\n---\n";
    const base = board(["- [ ] task a", "- [ ] task c"], [], plugin);
    const dana = board(["- [ ] task a", "- [ ] task c - Dana"], [], kanban);
    const ben = board(["- [ ] task a - Ben", "- [ ] task c"], [], kanban);
    expect(mergeLines(base, dana, ben)).toBe(board(["- [ ] task a - Ben", "- [ ] task c - Dana"], [], kanban));
  });
});
