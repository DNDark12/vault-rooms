import { Compartment, EditorState, Prec, Text, Transaction, type Extension } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin } from "@codemirror/view";
import * as Y from "yjs";
import { yCollab } from "y-codemirror.next";
import type { CrdtSession, CrdtSessionManager } from "./crdtSession.js";
import type { CrdtPresenceAdapter } from "./crdtPresence.js";
import { textEdits } from "./crdtReconcile.js";

/**
 * Productionized form of the Phase 0.2 spike (crdtEditorBindingSpike.test.ts): binds a Y.Text to a
 * real CM6 `EditorView` via y-codemirror.next's `yCollab`, with a `Y.UndoManager` scoped to the
 * local peer's own edits (yCollab wires `undoManager.addTrackedOrigin(its own sync config)`
 * automatically on mount - see the spike's Step 2 finding - so remote-applied edits are never eaten
 * by a local undo).
 *
 * `presence` is the per-view Awareness-shaped facade from crdtPresence.ts, which turns on
 * y-codemirror.next's remote caret/selection rendering. Passing `null` (the previous behaviour) leaves
 * both the theme and the selection ViewPlugin out entirely. Note yCollab captures `ytext` and the
 * adapter *together* into one immutable facet, which is why the adapter must belong to the same
 * session/Y.Doc as `ytext` and the whole extension is rebuilt when that doc is replaced.
 *
 * Positions in the editor and in `ytext` have to match, so a carriage return stays a character of its own here.
 */
export function buildCrdtEditorExtension(
  ytext: Y.Text,
  undoManager: Y.UndoManager,
  presence: CrdtPresenceAdapter
): Extension {
  const undo = () => { undoManager.undo(); return true; };
  const redo = () => { undoManager.redo(); return true; };
  // Consume the key even with an empty Yjs history. The host history may contain remote edits.
  return [EditorState.lineSeparator.of("\n"), yCollab(ytext, presence, { undoManager }), Prec.highest(keymap.of([
    { key: "Mod-z", run: undo, preventDefault: true },
    { key: "Mod-y", run: redo, preventDefault: true },
    { key: "Mod-Shift-z", run: redo, preventDefault: true }
  ]))];
}

export type CrdtEditorTarget = { roomId: string; relativePath: string };

export type CrdtEditorControllerDeps = {
  /** Returns the current session manager, if connected. */
  getSessionManager: () => CrdtSessionManager | undefined;
  /** Resolves a vault path to its mounted CRDT room target. */
  resolveCrdtTarget: (vaultPath: string, includePendingText?: boolean) => CrdtEditorTarget | undefined;
  getViewPath?: (view: EditorView) => string | undefined;
  /** A vault file survives a rename, while reusing a pane for another note changes this identity. */
  getViewFile?: (view: EditorView) => object | undefined;
  onDraftPreserved?: (relativePath: string) => void;
};

/** One currently open Markdown editor view. */
export type OpenCrdtEditorView = { vaultPath: string; view: EditorView };

type ViewBinding = {
  target: CrdtEditorTarget;
  /** This view's own presence facade, retained so unbinding can destroy exactly the right one. N panes
   *  share a session but each gets its own facade, mirroring the per-pane Y.UndoManager. */
  presence?: CrdtPresenceAdapter;
  undo?: Y.UndoManager;
  /** What the view has shown while attached, before each change. */
  shown?: Text[];
  /** Resolves once this exact binding attempt has either applied (compartment reconfigured with a
   *  live session) or been superseded (view closed / reconciled onto a different target before the
   *  session finished opening). Lets a concurrent syncOpenViews call see "this view is already bound
   *  or binding to this exact target" via the map entry alone, without needing to await anything -
   *  the entry is written synchronously before the async session-open work starts (see bindView). */
  ready?: Promise<void>;
};

type UnblockEditorDraft = {
  session: CrdtSession;
  target: CrdtEditorTarget;
  current?: Text;
  pendingCopies: Set<string>;
};

/** What a view has shown since it was last attached to a document, before each change, and what it shows now. */
type DetachedEdits = {
  earlier: Text[];
  current: Text;
  file?: object;
  typing?: { target: CrdtEditorTarget; snapshots: Text[] };
};

type PaneFileSwitch = {
  start: Text;
  loaded: boolean;
  openingText?: string;
  draft?: DetachedEdits;
  wake?: () => void;
};

/** Obsidian saves a note two seconds after an edit, so the text that the document has is among the last ones. */
const MAX_EARLIER_TEXTS = 200;

/** The compartment's content while its view is not attached to a document. */
const DETACHED: Extension = [];

function sameTarget(a: CrdtEditorTarget | undefined, b: CrdtEditorTarget | undefined): boolean {
  return a !== undefined && b !== undefined && a.roomId === b.roomId && a.relativePath === b.relativePath;
}

function isEditorEdit(transaction: Transaction): boolean {
  return transaction.isUserEvent("input") || transaction.isUserEvent("delete") ||
    transaction.isUserEvent("undo") || transaction.isUserEvent("redo");
}

/**
 * Reconciles a shared `Compartment` (registered once, globally, via `Plugin#registerEditorExtension`)
 * across *every currently-open* CRDT-eligible markdown editor view, not just the focused one - so
 * every open pane showing a live CRDT note stays bound to its yCollab session and reflects remote
 * edits immediately, regardless of which pane currently has focus. A `Compartment` slices a
 * *specific* `EditorView`'s own configuration - reconfiguring it for one view's dispatch does not
 * affect any other view sharing the same `Compartment` instance, which is what makes tracking many
 * views against one shared `Compartment` correct and cheap (no per-view Compartment needed).
 */
export class CrdtEditorController {
  readonly compartment = new Compartment();
  private readonly recoveryLock = new Compartment();
  private readonly bound = new Map<EditorView, ViewBinding>();
  private readonly unblockDrafts = new WeakMap<EditorView, UnblockEditorDraft>();
  private readonly detachedEdits = new WeakMap<EditorView, DetachedEdits>();
  private readonly paneFiles = new WeakMap<EditorView, object>();
  private readonly paneSwitches = new WeakMap<EditorView, PaneFileSwitch>();

  constructor(private readonly deps: CrdtEditorControllerDeps) {}

  /** The extension to pass to `Plugin#registerEditorExtension` - starts empty in every CM6
   *  instance; reconfigured per-view by `syncOpenViews`. */
  extension(): Extension {
    const detectStateReplacement = ViewPlugin.define(view => {
      // Replacing the state rebuilds view plugins without producing a document update.
      const switching = this.paneSwitches.get(view);
      if (switching && !switching.loaded && switching.start !== view.state.doc && switching.draft?.current !== view.state.doc) {
        this.markPaneLoaded(view, switching, view.state.doc);
      }
      const binding = this.bound.get(view);
      if (binding?.presence) queueMicrotask(() => { void this.reattachResetView(view, binding); });
      return {};
    });
    return [this.compartment.of(DETACHED), this.recoveryLock.of([]), detectStateReplacement, EditorView.updateListener.of((update) => {
      const binding = update.docChanged ? this.bound.get(update.view) : undefined;
      if (binding?.presence) {
        (binding.shown ??= []).push(update.startState.doc);
        if (binding.shown.length > MAX_EARLIER_TEXTS) binding.shown.shift();
      }
      if (update.docChanged && this.compartment.get(update.state) === DETACHED) {
        const { view } = update;
        const file = this.trackPaneFile(view, update.startState.doc);
        const switching = this.paneSwitches.get(view);
        const userEdit = update.transactions.every((transaction) =>
          !transaction.docChanged || isEditorEdit(transaction));
        if (switching && !switching.loaded && !userEdit) {
          // The host has replaced the previous buffer. Its load is a baseline, never an edit.
          this.markPaneLoaded(view, switching, update.state.doc);
        } else {
          const waiting = switching && !switching.loaded ? switching : undefined;
          const edits = waiting ? waiting.draft : this.detachedEdits.get(view);
          const prior = edits?.current === update.startState.doc && edits.file === file ? edits : undefined;
          const earlier = prior?.earlier ?? [];
          earlier.push(update.startState.doc);
          if (earlier.length > MAX_EARLIER_TEXTS) earlier.splice(1, 1);
          let typing: DetachedEdits["typing"];
          if (binding && userEdit && this.isCurrentTarget(view, binding.target, true)) {
            const snapshots = prior?.typing?.target === binding.target ? prior.typing.snapshots : [update.startState.doc];
            snapshots.push(update.state.doc);
            // Keep the text the typing started from, even if the user typed for a long time.
            if (snapshots.length > MAX_EARLIER_TEXTS) snapshots.splice(1, 1);
            typing = { target: binding.target, snapshots };
          }
          const next = { earlier, current: update.state.doc, file, typing };
          if (waiting) waiting.draft = next;
          else this.detachedEdits.set(view, next);
        }
      }
      const draft = this.unblockDrafts.get(update.view);
      if (!draft || !update.docChanged) return;
      const text = update.state.doc.toString();
      const reloaded = text === draft.session.diskText || text === draft.session.ytext.toJSON();
      // Keep the previous draft before a reload replaces it. A view can also reset
      // its state without a document update, so check where the next edit started.
      if (draft.current && (reloaded || draft.current !== update.startState.doc)) {
        draft.pendingCopies.add(draft.current.toString());
      }
      draft.current = reloaded ? undefined : update.state.doc;
    })];
  }

  private markPaneLoaded(view: EditorView, switching: PaneFileSwitch, text: Text): void {
    switching.loaded = true;
    switching.openingText = text.toString();
    switching.draft = undefined;
    this.detachedEdits.delete(view);
    switching.wake?.();
    delete switching.wake;
  }

  private async reattachResetView(view: EditorView, binding: ViewBinding): Promise<void> {
    const { target } = binding;
    const manager = this.deps.getSessionManager();
    if (!manager || this.bound.get(view) !== binding || !this.isCurrentTarget(view, target) ||
        this.compartment.get(view.state) !== DETACHED) return;
    binding.presence?.destroy();
    delete binding.presence;
    try {
      await this.bindView(view, target, manager);
    } catch (error) {
      console.error("Vault Rooms: failed to reattach a reset editor view", error);
    } finally {
      if (!this.bound.has(view)) this.releaseEditorBinding(view, target, manager, binding.shown);
    }
  }

  private trackPaneFile(view: EditorView, start = view.state.doc): object | undefined {
    const file = this.deps.getViewFile?.(view);
    if (!file) return undefined;
    const previous = this.paneFiles.get(view);
    if (previous && previous !== file) {
      this.paneSwitches.get(view)?.wake?.();
      this.paneSwitches.set(view, { start, loaded: false });
      this.detachedEdits.delete(view);
    }
    this.paneFiles.set(view, file);
    return file;
  }

  private confirmEqualPaneText(view: EditorView, switching: PaneFileSwitch, base: string | undefined): void {
    if (switching.loaded || base === undefined || switching.start.toString() !== base) return;
    // Loading another file with equal text can leave the editor document in place.
    switching.loaded = true;
    switching.openingText = base;
    if (switching.draft?.current === view.state.doc) this.detachedEdits.set(view, switching.draft);
    switching.wake?.();
  }

  /** Whether this view is currently bound to a CRDT session - i.e. whether its keystrokes go straight
   *  into the shared document. Used by main.ts's live-editing diagnostics command to attribute a
   *  "changes take seconds to appear" report to a specific broken link rather than guessing. */
  isBound(view: EditorView): boolean {
    return this.bound.has(view);
  }

  /** Whether what is typed in this view goes into the document. While its document still opens, it is only in the view. */
  isAttached(view: EditorView): boolean {
    return this.bound.get(view)?.presence !== undefined;
  }

  lockForRecovery(view: EditorView): () => void {
    if (this.recoveryLock.get(view.state) === undefined) return () => undefined;
    view.dispatch({ effects: this.recoveryLock.reconfigure(Prec.highest([
      EditorState.readOnly.of(true), EditorView.editable.of(false)
    ])) });
    return () => view.dispatch({ effects: this.recoveryLock.reconfigure([]) });
  }

  /**
   * Reconciles the current binding set against `openViews` - every markdown editor view currently
   * open (main.ts resolves this via Obsidian's `Workspace#getLeavesOfType("markdown")`, re-run on
   * `active-leaf-change`/`file-open`/`layout-change` so pane splits, closes, and file switches in
   * *any* pane are all picked up, not just the focused one):
   *  - Binds any view whose file resolves to a CRDT target and isn't already correctly bound.
   *  - Unbinds any previously-bound view that's no longer present in `openViews`, or whose file has
   *    changed away from its previously-bound target.
   *  - Leaves an already-correctly-bound view completely alone: no needless compartment
   *    reconfigure, no new `Y.UndoManager` - so a live editor's undo history and yCollab binding
   *    survive repeated reconcile calls (e.g. a `layout-change` firing for an unrelated pane split).
   *
   * Safe to call repeatedly/concurrently - a bind already in flight for a given view+target is not
   * duplicated (see bindView's synchronous map write before the async session-open work starts).
   */
  async syncOpenViews(openViews: OpenCrdtEditorView[]): Promise<void> {
    const sessionManager = this.deps.getSessionManager();
    const targetsByView = new Map<EditorView, CrdtEditorTarget | undefined>();
    const waitingForSave = new Set<EditorView>();
    for (const { vaultPath, view } of openViews) {
      // Only resolve against a live session manager - with none available, every view is treated as
      // "not a CRDT target right now" so the loop below unbinds anything currently bound (matching
      // the prior single-view behavior's null-handling when no server/session manager is active).
      const target = sessionManager ? this.deps.resolveCrdtTarget(vaultPath) : undefined;
      targetsByView.set(view, target);
      const binding = this.bound.get(view);
      if (sessionManager && !target && binding && !binding.presence && sameTarget(binding.target, this.deps.resolveCrdtTarget(vaultPath, true))) {
        // A cold autosave marks the file pending while opening its session. Keep the attaching
        // pane's undo owner until the file settles. It still cannot attach while pending.
        waitingForSave.add(view);
      }
    }

    for (const [view, binding] of [...this.bound.entries()]) {
      const target = targetsByView.get(view);
      if (!waitingForSave.has(view) && !sameTarget(target, binding.target)) {
        this.unbindView(view);
      }
    }

    if (!sessionManager) {
      return;
    }

    const pending: Array<Promise<void>> = [];
    for (const [view, target] of targetsByView) {
      this.trackPaneFile(view);
      if (!target) {
        continue;
      }
      const existing = this.bound.get(view);
      if (existing?.ready) {
        // Already correctly bound or binding - never rebuild/reset undo history, but preserve the
        // await contract for callers that need the editor live before they proceed.
        pending.push(existing.ready);
        continue;
      }
      pending.push(this.bindView(view, existing?.target ?? target, sessionManager));
    }
    await Promise.all(pending);
  }

  /** Call on plugin unload / whenever the session manager is about to be torn down (e.g.
   *  connectSyncSocket() switching servers), so no view keeps a live binding to a session that's
   *  about to disappear. Tears down every currently-tracked view, not just one. */
  unbindAll(): void {
    for (const view of [...this.bound.keys()]) {
      this.unbindView(view);
    }
  }

  /** Retires every editor binding owned by one room while leaving other mounted rooms live. */
  unbindRoom(roomId: string): void {
    for (const [view, binding] of [...this.bound.entries()]) {
      if (binding.target.roomId === roomId) {
        this.unbindView(view);
      }
    }
  }

  /** Retires every view attached to one document before its Y.Doc is destroyed/replaced. */
  unbindTarget(roomId: string, relativePath: string): void {
    for (const [view, binding] of [...this.bound.entries()]) {
      if (binding.target.roomId === roomId && binding.target.relativePath === relativePath) {
        this.unbindView(view);
      }
    }
  }

  private async bindView(view: EditorView, target: CrdtEditorTarget, sessionManager: CrdtSessionManager): Promise<void> {
    let draft = this.unblockDrafts.get(view);
    if (!sameTarget(draft?.target, target)) {
      const session = sessionManager.getUnblockingSession(target.roomId, target.relativePath);
      draft = session ? { session, target, pendingCopies: new Set() } : undefined;
      if (draft) this.unblockDrafts.set(view, draft);
      else this.unblockDrafts.delete(view);
    }
    const ready = this.openSessionAndBind(view, target, sessionManager, draft);
    // Written synchronously (before the await inside openSessionAndBind's own call to ensureSession
    // yields control) so a concurrent syncOpenViews call sees this view as already
    // bound/binding-to-this-target and doesn't start a second, redundant bind for it.
    const binding = this.bound.get(view) ?? { target };
    binding.ready = ready;
    this.bound.set(view, binding);
    try {
      await ready;
    } catch (error) {
      // A rejected attempt must not remain the authoritative entry forever: otherwise every later
      // reconcile for this same view+target only awaits the already-rejected promise and can never
      // retry. Guard by the exact promise so an older failure cannot delete a newer replacement bind.
      const binding = this.bound.get(view);
      if (binding?.ready === ready) {
        binding.undo?.destroy();
        this.bound.delete(view);
      }
      throw error;
    }
  }

  private async openSessionAndBind(
    view: EditorView, target: CrdtEditorTarget, sessionManager: CrdtSessionManager, draft: UnblockEditorDraft | undefined
  ): Promise<void> {
    // Attach only - never allocate. Binding must not create a document, because Obsidian moves the open
    // editor's file during a rename and can deliver that workspace event before the vault rename event,
    // so a creating bind pass raced the rename to its own destination path and the rename then collided
    // with the document this same device had just made (see ensureSessionIfKnown). When the document
    // isn't established yet, leave the view unbound and let the next reconcile pass pick it up.
    const session = await sessionManager.ensureSessionIfKnown(target.roomId, target.relativePath);
    if (!this.isCurrentTarget(view, target)) return this.giveUpBinding(view, target);
    if (draft) {
      let preserved = false;
      while (draft.current || draft.pendingCopies.size > 0) {
        if (draft.current) {
          draft.pendingCopies.add(draft.current.toString());
          draft.current = undefined;
        }
        for (const text of draft.pendingCopies) {
          if (text !== session?.ytext.toJSON()) {
            await sessionManager.preserveUnblockEditorDraft(target.roomId, target.relativePath, text);
            preserved = true;
          }
          // Keep failed copies queued for the next bind attempt.
          draft.pendingCopies.delete(text);
        }
      }
      if (this.unblockDrafts.get(view) === draft) this.unblockDrafts.delete(view);
      if (preserved) this.deps.onDraftPreserved?.(target.relativePath);
    }
    if (!session) return this.giveUpBinding(view, target);
    const switching = this.paneSwitches.get(view);
    const openingRevisions = new Set<string>();
    if (switching) {
      const diskText = (session.diskText ?? session.baseText)?.replace(/\r\n?/g, "\n");
      this.confirmEqualPaneText(view, switching, diskText);
      if (!switching.loaded) {
        // file-open identifies the destination before the host necessarily loads its buffer.
        // The host's later load must finish before yCollab can turn editor changes into edits.
        await new Promise<void>(resolve => { switching.wake = resolve; });
        if (!switching.loaded || !this.isCurrentTarget(view, target)) return this.giveUpBinding(view, target);
      }
      if (diskText !== undefined) openingRevisions.add(diskText);
      if (switching.openingText !== undefined) openingRevisions.add(switching.openingText);
    }
    await sessionManager.useEditorLineBreaks(session);
    if (!draft) await this.takeTypedText(view, target, sessionManager, session);
    const current = this.bound.get(view);
    // Superseded while awaiting: the view was closed, or a later syncOpenViews call already
    // unbound/rebound it onto a different target. Reference equality against the exact target this
    // call started with (not sameTarget's value equality) - only the bindView call that actually owns
    // the current map entry should be allowed to apply its result.
    if (!current || !this.isCurrentTarget(view, target)) return this.giveUpBinding(view, target);
    sessionManager.bindToEditor(target.roomId, target.relativePath);
    const undoManager = this.undoFor(current, session);
    undoManager.stopCapturing();
    const presence = session.presence.attachView(view);
    current.presence = presence;
    try {
      const live = buildCrdtEditorExtension(session.ytext, undoManager, presence);
      const guardLateLoad = !openingRevisions.size ? [] : EditorState.transactionFilter.of(transaction => {
        // A fresh vault reload can reach the pane before its earlier open finishes. A Yjs update
        // already changed ytext when it reaches the editor, so a genuine shared revert still applies.
        if (openingRevisions.size && transaction.docChanged && !isEditorEdit(transaction) &&
            [...openingRevisions].some(text => text.length === transaction.newDoc.length)) {
          const loaded = transaction.newDoc.toString();
          if (openingRevisions.has(loaded) && session.ytext.toJSON() !== loaded) {
            openingRevisions.delete(loaded);
            return [];
          }
        }
        return transaction;
      });
      // Only what differs, so that the cursor stays where the user is typing.
      const changes = textEdits(view.state.doc.toString(), session.ytext.toJSON());
      view.dispatch({
        changes: changes.map(({ from, to, insert }) => ({ from, to, insert: Text.of(insert.split("\n")) })),
        annotations: Transaction.addToHistory.of(false),
        effects: this.compartment.reconfigure([live, guardLateLoad])
      });
      this.detachedEdits.delete(view);
      this.paneSwitches.delete(view);
    } catch (error) {
      // `boundToEditor` is what tells the rest of the engine "an editor owns this document, never
      // reconcile the (older) disk copy into it". A dispatch that throws - e.g. onto a view Obsidian
      // destroyed while the session was opening - would otherwise leave that flag set for a view that
      // never received the extension, and no later unbindView can clear it because a destroyed view
      // never appears in another reconcile pass. Disk reconciliation for that path would then be
      // suppressed for the rest of the session.
      // Symmetric with the boundToEditor release below: a facade left attached for a view that never
      // received the extension would keep that pane in the session's per-view map forever, so the
      // "last pane closed" retraction would never fire.
      presence.destroy();
      current.presence = undefined;
      this.releaseEditorBinding(view, target, sessionManager);
      throw error;
    }
  }

  /** The document's text is about to replace the editor's. Hands over what was typed before, or keeps it as a copy when
   *  it is not known which text it was typed in. */
  private async takeTypedText(view: EditorView, target: CrdtEditorTarget, sessionManager: CrdtSessionManager, session: CrdtSession): Promise<void> {
    while (this.isCurrentTarget(view, target)) {
      const edits = this.detachedEdits.get(view);
      if (edits?.current !== view.state.doc || edits.file !== this.deps.getViewFile?.(view)) return;
      const text = edits.current.toString();
      const undo = this.undoFor(this.bound.get(view)!, session);
      if (!sessionManager.takeTypedText(session, text, edits.earlier, undo)) {
        await sessionManager.preserveUnblockEditorDraft(target.roomId, target.relativePath, text);
        this.deps.onDraftPreserved?.(target.relativePath);
        // More can have been typed meanwhile.
        if (this.detachedEdits.get(view) !== edits) continue;
      }
      // Taken in twice, it would be in the document twice.
      this.detachedEdits.delete(view);
      return;
    }
  }

  private undoFor(binding: ViewBinding, session: CrdtSession): Y.UndoManager {
    if (binding.undo?.doc === session.doc) return binding.undo;
    binding.undo?.destroy();
    // Yjs tracks the manager itself. Use it as the origin of only this pane's
    // pre-bind edits. yCollab adds the pane's live origin when it attaches.
    const undo = new Y.UndoManager(session.ytext, { trackedOrigins: new Set() });
    binding.undo = undo;
    return undo;
  }

  /** An autosave can reach sync before an editor attaches. Track it in that pane only when the
   * disk text is a snapshot of its typing from the same base the document is using. */
  undoForDetachedSave(session: CrdtSession, base: string, saved: string): Y.UndoManager | undefined {
    let owner: ViewBinding | undefined;
    for (const [view, binding] of this.bound) {
      if (binding.presence || !sameTarget(binding.target, session) || !this.isCurrentTarget(view, binding.target, true)) continue;
      const switching = this.paneSwitches.get(view);
      if (switching) this.confirmEqualPaneText(view, switching, base);
      const edits = this.detachedEdits.get(view);
      if (!edits || edits.current !== view.state.doc || edits.file !== this.deps.getViewFile?.(view) || edits.typing?.target !== binding.target) continue;
      let fromBase = false;
      const matches = edits.typing.snapshots.some((text) => {
        if (fromBase && text.length === saved.length && text.toString() === saved) return true;
        fromBase ||= text.length === base.length && text.toString() === base;
        return false;
      });
      if (!matches) continue;
      // A file save does not identify its pane when two editors independently match it.
      if (owner) return undefined;
      owner = binding;
    }
    return owner && this.undoFor(owner, session);
  }

  /** The view shows something else for now. Left in place, the entry would pass for a live binding once it shows the note again. */
  private giveUpBinding(view: EditorView, target: CrdtEditorTarget): void {
    const binding = this.bound.get(view);
    if (binding?.target === target) {
      if (!this.isCurrentTarget(view, target) && this.isCurrentTarget(view, target, true)) {
        delete binding.ready;
        return;
      }
      binding.undo?.destroy();
      this.bound.delete(view);
    }
  }

  private isCurrentTarget(view: EditorView, target: CrdtEditorTarget, includePendingText = false): boolean {
    if (this.bound.get(view)?.target !== target) return false;
    if (!this.deps.getViewPath) return true;
    const path = this.deps.getViewPath(view);
    return path !== undefined && sameTarget(this.deps.resolveCrdtTarget(path, includePendingText), target);
  }

  async capturePendingTyping(session: CrdtSession): Promise<boolean> {
    const manager = this.deps.getSessionManager();
    if (!manager) return false;
    let waiting = false;
    for (const [view, binding] of this.bound) {
      if (binding.presence || !sameTarget(binding.target, session) || !this.isCurrentTarget(view, binding.target)) continue;
      await this.takeTypedText(view, binding.target, manager, session);
      waiting ||= this.isCurrentTarget(view, binding.target);
    }
    return waiting;
  }

  private unbindView(view: EditorView): void {
    const existing = this.bound.get(view);
    this.bound.delete(view);
    this.paneSwitches.get(view)?.wake?.();
    this.unblockDrafts.delete(view);
    if (existing) {
      // Destroy before releasing: the facade's own teardown decides whether this was the last pane for
      // the session and therefore whether to retract presence.
      existing.presence?.destroy();
      this.releaseEditorBinding(view, existing.target, undefined, existing.shown);
    }
    try {
      view.dispatch({ effects: this.compartment.reconfigure(DETACHED) });
    } finally {
      existing?.undo?.destroy();
    }
  }

  /**
   * Clears a session's `boundToEditor` flag - but only once no *other* tracked view is still bound to
   * the same (room, path). The flag is one boolean per session while Obsidian happily shows the same
   * note in two panes, so clearing it unconditionally when one of them goes away would tell the engine
   * the surviving pane's editor is no longer authoritative and let a stale on-disk copy reconcile over
   * its unsaved text - which is exactly the delete-propagating failure invariant #1 exists to prevent.
   */
  private releaseEditorBinding(
    view: EditorView,
    target: CrdtEditorTarget,
    sessionManager = this.deps.getSessionManager(),
    shown?: Text[]
  ): void {
    for (const [other, binding] of this.bound) {
      if (other !== view && sameTarget(binding.target, target)) {
        return;
      }
    }
    sessionManager?.unbindFromEditor(target.roomId, target.relativePath, shown);
  }
}
