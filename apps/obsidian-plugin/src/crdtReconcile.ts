import * as Y from "yjs";

/**
 * Text reconciliation (contract 1.12, blocker 2). Productionizes the Phase 0.3 spike
 * (crdtPersistenceReconcileSpike.test.ts), whose own comment flagged its diff as "sufficient to
 * prove the approach for the single-edit-region case" and recommended a real diff algorithm for
 * multi-region edits in production. This upgrades it: common-prefix/suffix trimming (unchanged from
 * the spike - it's the cheap, common case) followed by a proper LCS-based diff of the remaining
 * middle region, so two or more separately-edited regions in the same reconcile are each captured
 * as their own minimal insert/delete instead of being collapsed into one delete-everything-then-
 * insert-everything replacement of the whole middle span.
 *
 * Deliberately hand-rolled rather than adding a diff-match-patch-style dependency: this repo already
 * grew its bundle-scan surface once for yjs/y-codemirror.next (Phase 0.1), and a classic LCS diff
 * bounded by a cell-count cap (see MAX_DIFF_CELLS) is simple enough to verify correct by direct unit
 * test (including a fixed-seed fuzz test - see crdtReconcile.test.ts) without pulling in another
 * dependency to scan.
 */

export type DiffOp = { op: "equal" | "delete" | "insert"; text: string };

/** Replaces what is between `from` and `to` in the old text. */
export type TextEdit = { from: number; to: number; insert: string };

/** Above this many (old.length * new.length) cells, the O(N*M) table below would cost too much time and memory. The
 *  text is then compared by lines and words first, and only what differs is compared more closely. */
const MAX_DIFF_CELLS = 1_000_000;

/** What all comparisons for one text may cost together, in cells of that table. A long text can be made so that every
 *  part of it takes long, and Obsidian would hang meanwhile. What is left when this is used up counts as replaced. */
const MAX_DIFF_WORK = 64_000_000;

/** With more lines or words than this added and removed, the text counts as replaced. */
const MAX_PIECE_CHANGES = 2_000;

/** How to cut a long text into pieces, coarsest first. */
const PIECES = [/[^\n]*\n|[^\n]+/g, /\s+|\S+/g];

function lcsDiff(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = new Array<Uint32Array>(n + 1);
  for (let i = 0; i <= n; i++) {
    dp[i] = new Uint32Array(m + 1);
  }
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? nextRow[j + 1]! + 1 : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ op: "equal", text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ op: "delete", text: a[i]! });
      i++;
    } else {
      ops.push({ op: "insert", text: b[j]! });
      j++;
    }
  }
  while (i < n) {
    ops.push({ op: "delete", text: a[i]! });
    i++;
  }
  while (j < m) {
    ops.push({ op: "insert", text: b[j]! });
    j++;
  }

  return coalesce(ops);
}

function coalesce(ops: DiffOp[]): DiffOp[] {
  const coalesced: DiffOp[] = [];
  for (const op of ops) {
    const last = coalesced[coalesced.length - 1];
    if (last && last.op === op.op) {
      last.text += op.text;
    } else {
      coalesced.push({ ...op });
    }
  }
  return coalesced;
}

/** Myers' algorithm, which is fast when little differs. Undefined when there are more than MAX_PIECE_CHANGES, or when
 *  `work` is used up. */
function diffPieces(a: string[], b: string[], work: { left: number }): DiffOp[] | undefined {
  const offset = MAX_PIECE_CHANGES + 1;
  const reach = new Int32Array(2 * offset + 1);
  const trace: Int32Array[] = [];
  const isInsert = (at: (k: number) => number, k: number, changes: number) => k === -changes || (k !== changes && at(k - 1) < at(k + 1));
  for (let changes = 0; changes <= MAX_PIECE_CHANGES; changes++) {
    trace.push(reach.slice(offset - changes - 1, offset + changes + 2));
    const at = (k: number) => reach[offset + k]!;
    for (let k = -changes; k <= changes; k += 2) {
      let i = isInsert(at, k, changes) ? at(k + 1) : at(k - 1) + 1;
      const start = i;
      while (i < a.length && i - k < b.length && a[i] === b[i - k]) i++;
      reach[offset + k] = i;
      work.left -= i - start + 4;
      if (i >= a.length && i - k >= b.length) return pathOf(changes);
      if (work.left < 0) return undefined;
    }
  }
  return undefined;

  function pathOf(last: number): DiffOp[] {
    const ops: DiffOp[] = [];
    let i = a.length;
    let j = b.length;
    for (let changes = last; changes >= 0; changes--) {
      const at = (k: number) => trace[changes]![k + changes + 1]!;
      const k = isInsert(at, i - j, changes) ? i - j + 1 : i - j - 1;
      const [fromI, fromJ] = [at(k), at(k) - k];
      while (i > fromI && j > fromJ) {
        ops.push({ op: "equal", text: a[--i]! });
        j--;
      }
      if (changes === 0) break;
      ops.push(i > fromI ? { op: "delete", text: a[--i]! } : { op: "insert", text: b[--j]! });
    }
    return coalesce(ops.reverse());
  }
}

/** Computes an edit script turning `a` into `b`: a minimal one, or for a long text one that leaves alone what is the same
 *  in both. Deleting and inserting all of it would double the text when two people edited it. Exported standalone so it
 *  can be unit-tested independent of Yjs/Y.Text. */
export function computeTextDiff(a: string, b: string): DiffOp[] {
  return coalesce(diffText(a, b, PIECES, { left: MAX_DIFF_WORK }));
}

/** Trims the common start and end first: the cheap, common case of a single edited region. */
function diffText(a: string, b: string, pieces: RegExp[], work: { left: number }): DiffOp[] {
  let prefix = 0;
  const shorter = Math.min(a.length, b.length);
  while (prefix < shorter && a[prefix] === b[prefix]) prefix++;
  // Half of an emoji cannot be stored on its own.
  if (prefix < Math.max(a.length, b.length) && isHighSurrogate(a, prefix - 1)) prefix--;
  let suffix = 0;
  while (suffix < shorter - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  if (isHighSurrogate(a, a.length - suffix - 1) || isHighSurrogate(b, b.length - suffix - 1)) suffix = Math.max(0, suffix - 1);
  const ops: DiffOp[] = [
    { op: "equal", text: a.slice(0, prefix) },
    ...diffMiddle(a.slice(prefix, a.length - suffix), b.slice(prefix, b.length - suffix), pieces, work),
    { op: "equal", text: a.slice(a.length - suffix) }
  ];
  return ops.filter(({ text }) => text !== "");
}

function diffMiddle(a: string, b: string, pieces: RegExp[], work: { left: number }): DiffOp[] {
  const replaced: DiffOp[] = [{ op: "delete", text: a }, { op: "insert", text: b }];
  if (!a || !b) return replaced;
  const cells = a.length * b.length;
  if (cells <= Math.min(MAX_DIFF_CELLS, work.left)) {
    work.left -= cells;
    return lcsDiff(Array.from(a), Array.from(b));
  }
  const [piece, ...finer] = pieces;
  const ops = piece && diffPieces(a.match(piece)!, b.match(piece)!, work);
  if (!ops) return replaced;
  const result: DiffOp[] = [];
  for (let index = 0; index < ops.length; index++) {
    if (ops[index]!.op === "equal") {
      result.push(ops[index]!);
      continue;
    }
    const changed = { delete: "", insert: "" };
    for (; index < ops.length && ops[index]!.op !== "equal"; index++) changed[ops[index]!.op as "delete" | "insert"] += ops[index]!.text;
    index--;
    for (const op of diffText(changed.delete, changed.insert, finer, work)) result.push(op);
  }
  return result;
}

/** The edits that turn `oldText` into `newText`, in order, without touching what is the same in both. */
export function textEdits(oldText: string, newText: string): TextEdit[] {
  const edits: TextEdit[] = [];
  let at = 0;
  let current: TextEdit | undefined;
  for (const { op, text } of computeTextDiff(oldText, newText)) {
    if (op === "equal") {
      at += text.length;
      current = undefined;
      continue;
    }
    if (!current) edits.push(current = { from: at, to: at, insert: "" });
    if (op === "insert") current.insert += text;
    else current.to = at += text.length;
  }
  for (let index = 0; index < edits.length; index++) {
    edits[index] = alignEdit(oldText, edits[index]!, edits[index - 1]?.to ?? 0, edits[index + 1]?.from ?? oldText.length);
  }
  return joinRewritten(oldText, edits);
}

/** Joins edits of one line with only a few letters between them that are the same by chance. Kept apart, two people who
 *  both write a line anew would get a mix of their letters. */
function joinRewritten(oldText: string, edits: TextEdit[]): TextEdit[] {
  const size = ({ from, to, insert }: TextEdit) => Math.max(to - from, insert.length);
  const joined: TextEdit[] = [];
  for (let edit of edits) {
    for (let last = joined.at(-1); last; last = joined.at(-1)) {
      const between = oldText.slice(last.to, edit.from);
      const isRewritten = last.to > last.from || edit.to > edit.from;
      if (!isRewritten || between.length > Math.min(size(last), size(edit)) || between.includes("\n")) break;
      edit = { from: last.from, to: edit.to, insert: last.insert + between + edit.insert };
      joined.pop();
    }
    joined.push(edit);
  }
  return joined;
}

/** Text that was only added or only deleted can often be found at several places, as with a line above one that starts the
 *  same. Takes the place where a line starts, or else a word, so that a line belongs to one edit as a whole, and the same
 *  change is the same edit in every text. `min` and `max` are the ends of the edits next to it. */
function alignEdit(oldText: string, edit: TextEdit, min: number, max: number): TextEdit {
  const length = edit.to - edit.from;
  if (length > 0 && edit.insert !== "") return edit;
  const changed = edit.insert || oldText.slice(edit.from, edit.to);
  // The text from `min` to `max` in the version that has the changed piece.
  const text = oldText.slice(min, edit.from) + changed + oldText.slice(edit.to, max);
  let first = edit.from - min;
  while (first > 0 && text[first - 1] === text[first + changed.length - 1]) first--;
  let best = edit.from - min;
  let bestRank = -1;
  for (let at = first; at + changed.length <= text.length; at++) {
    if (at > first && text[at - 1] !== text[at + changed.length - 1]) break;
    const before = at > 0 ? text[at - 1]! : min > 0 ? oldText[min - 1]! : "\n";
    const next = text[at]!;
    // Half of an emoji cannot be stored on its own.
    const rank = /[\ud800-\udbff]/.test(before) ? -1 : before === "\n" ? 2 : /\s/.test(before) && !/\s/.test(next) ? 1 : 0;
    if (rank > bestRank) [best, bestRank] = [at, rank];
  }
  const from = min + best;
  return { from, to: from + length, insert: edit.insert && text.slice(best, best + changed.length) };
}

/** True when the character at `index` is the first half of an emoji or the like. */
function isHighSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
}

/** Applies edits of the text that `ytext` has now, in one transaction. */
export function applyTextEdits(ytext: Y.Text, edits: TextEdit[], origin: unknown): void {
  const apply = (): void => {
    for (const { from, to, insert } of [...edits].reverse()) {
      if (to > from) ytext.delete(from, to - from);
      if (insert) ytext.insert(from, insert);
    }
  };
  // Not attached to a doc yet (e.g. a bare Y.Text in a unit test) - apply directly, matching how
  // Y.Text's own mutators behave when called outside a transaction.
  if (ytext.doc) ytext.doc.transact(apply, origin);
  else apply();
}

/**
 * Reconciles a Y.Text's content with independently-obtained `diskText` by computing a diff and
 * applying it as Yjs operations tagged with `origin`, inside a single transaction, so multiple
 * separately-edited regions are each captured as their own minimal insert/delete rather than being
 * flattened into one big replacement.
 *
 * Returns `false` (and applies nothing) when `diskText` already matches the Y.Text's current
 * content - the "restart with unchanged disk is a no-op" property the Phase 0.3 spike verified must
 * hold, otherwise every reconcile would spuriously grow the update log with a delete+reinsert of
 * content that never actually changed.
 */
export function reconcileYTextWithDiskText(ytext: Y.Text, diskText: string, origin: unknown): boolean {
  const oldText = ytext.toJSON();
  if (oldText === diskText) {
    return false;
  }
  applyTextEdits(ytext, textEdits(oldText, diskText), origin);
  return true;
}

/** Joins two texts that were both edited from `base`. What either of them added stays, and what either deleted is gone.
 *  A change that is in both of them is made once: Obsidian can have put the text of one into the other. */
export function mergeTexts(base: string, one: string, other: string): string {
  if (one === base) return other;
  const edits = textEdits(base, one);
  const isShared = (edit: TextEdit) => edits.some(({ from, to, insert }) => from === edit.from && to === edit.to && insert === edit.insert);
  const merged = new Y.Doc();
  merged.getText("text").insert(0, base);
  const start = Y.encodeStateAsUpdate(merged);
  for (const changes of [edits, textEdits(base, other).filter((edit) => !isShared(edit))]) {
    const edited = new Y.Doc();
    Y.applyUpdate(edited, start);
    applyTextEdits(edited.getText("text"), changes, undefined);
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(edited));
    edited.destroy();
  }
  const result = merged.getText("text").toJSON();
  merged.destroy();
  return result;
}

/** For every character of a text, 1 when this device typed it. */
export type OwnTyping = Uint8Array;

/** Which characters of the text were typed as one of `clients`. */
export function typedBy(ytext: Y.Text, clients: ReadonlySet<number>): OwnTyping {
  const own = new Uint8Array(ytext.length);
  let at = 0;
  const parts = ytext.toDelta(Y.snapshot(ytext.doc!), Y.emptySnapshot, (_type: "added" | "removed", id: Y.ID) => clients.has(id.client)) as
    { insert: string; attributes?: { ychange?: boolean } }[];
  for (const { insert, attributes } of parts) own.fill(attributes?.ychange ? 1 : 0, at, at += insert.length);
  return own;
}

/**
 * True when `text` has nothing `newer` lacks: every line of it is in `newer`, in order. A line that lacks one piece, as in
 * a file saved in the middle of a line, counts as there only when both lines come from the same typing on this device.
 * Otherwise they can be of two people. `typed` tells which they are: "both" texts were typed here, or `newer` or `text`
 * with what was typed here in it. With `base`, the text both started from, it is false as well when `text` dropped a
 * line of `base`, or a piece of one, that `newer` still has: that was a deletion.
 */
export function addsNothingTo(newer: string, text: string, { base, typed }: { base?: string; typed?: "both" | { newer: OwnTyping } | { text: OwnTyping } } = {}): boolean {
  if (text === "" && !base) return true;
  const newerLines = newer.split("\n");
  const textLines = text.split("\n");
  const baseLines = base?.split("\n") ?? [];
  const unchanged = matchLines(baseLines, textLines, (line, other) => line === other);
  if (!unchanged) return false;
  const changed = baseLines.filter((_line, index) => !unchanged.indexes.has(index));
  // `line` has what `other` lacks the way a line of `base` did, so the file lost that piece and `newer` did not.
  const lostPiece = (line: string, other: string) => changed.some((from) => {
    const start = missingPieceAt(from, other);
    return start !== undefined && from[start] === line[start];
  });
  const isTextTyped = typeof typed === "object" && "text" in typed;
  const own = typeof typed !== "object" ? undefined : "text" in typed ? typedInLines(textLines, typed.text) : typedInLines(newerLines, typed.newer);
  const isSameTyping = (line: string, lineIndex: number, other: string, otherIndex: number) => {
    if (!typed || other === "") return false;
    const ownPart = own?.[isTextTyped ? otherIndex : lineIndex];
    if (own && !ownPart) return false;
    const start = missingPieceAt(line, other);
    if (start === undefined || lostPiece(line, other)) return false;
    if (!ownPart) return true;
    if (isTextTyped) return !ownPart.includes(0);
    // The longer line is this device's when it typed the piece that is missing, or all that the piece was added to.
    const end = start + line.length - other.length;
    return !ownPart.subarray(start, end).includes(0) || !(ownPart.subarray(0, start).includes(0) || ownPart.subarray(end).includes(0));
  };
  const kept = matchLines(newerLines, textLines, (line, other, lineIndex, otherIndex) => line === other || isSameTyping(line, lineIndex, other, otherIndex));
  if (!kept || kept.matched !== kept.total) return false;
  if (base === undefined) return true;
  const fromBase = matchLines(newerLines, baseLines, (line, other) => line === other);
  return fromBase !== undefined && [...fromBase.indexes].every((index) => kept.indexes.has(index));
}

/** `own` cut into the lines of its text. Undefined for a line in which this device typed nothing. */
function typedInLines(lines: string[], own: OwnTyping): (OwnTyping | undefined)[] {
  let at = 0;
  return lines.map((line) => {
    const part = own.subarray(at, at + line.length);
    at += line.length + 1;
    return part.includes(1) ? part : undefined;
  });
}

/** Where `line` has the one piece that `part` lacks. Undefined when that is not the only difference. */
function missingPieceAt(line: string, part: string): number | undefined {
  if (part.length >= line.length) return undefined;
  let start = 0;
  while (start < part.length && part[start] === line[start]) start++;
  return line.endsWith(part.slice(start)) ? start : undefined;
}

/** The longest run of lines of `b` found in `a` in order, as indexes into `a`. Undefined when the texts are too large to compare. */
function matchLines(a: string[], b: string[], same: (a: string, b: string, aIndex: number, bIndex: number) => boolean): { indexes: Set<number>; matched: number; total: number } | undefined {
  const indexes = new Set<number>();
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) indexes.add(start++);
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) indexes.add(a.length - 1 - end++);
  const n = a.length - start - end;
  const m = b.length - start - end;
  if (n * m > MAX_DIFF_CELLS) return undefined;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const skip = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      dp[i]![j] = same(a[start + i]!, b[start + j]!, start + i, start + j) ? Math.max(skip, dp[i + 1]![j + 1]! + 1) : skip;
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (same(a[start + i]!, b[start + j]!, start + i, start + j) && dp[i]![j] === dp[i + 1]![j + 1]! + 1) {
      indexes.add(start + i++);
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return { indexes, matched: indexes.size, total: b.length };
}
