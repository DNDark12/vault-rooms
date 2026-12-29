import { Compartment, EditorState, Prec, Text, Transaction, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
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
  resolveCrdtTarget: (vaultPath: string) => CrdtEditorTarget | undefined;
  getViewPath?: (view: EditorView) => string | undefined;
  onDraftPreserved?: (relativePath: string) => void;
};

/** One currently open Markdown editor view. */
export type OpenCrdtEditorView = { vaultPath: string; view: EditorView };

type ViewBinding = {
  target: CrdtEditorTarget;
  /** This view's own presence facade, retained so unbinding can destroy exactly the right one. N panes
   *  share a session but each gets its own facade, mirroring the per-pane Y.UndoManager. */
  presence?: CrdtPresenceAdapter;
  /** What the view has shown while attached, before each change. */
  shown?: Text[];
  /** Resolves once this exact binding attempt has either applied (compartment reconfigured with a
   *  live session) or been superseded (view closed / reconciled onto a different target before the
   *  session finished opening). Lets a concurrent syncOpenViews call see "this view is already bound
   *  or binding to this exact target" via the map entry alone, without needing to await anything -
   *  the entry is written synchronously before the async session-open work starts (see bindView). */
  ready: Promise<void>;
};

type UnblockEditorDraft = {
  session: CrdtSession;
  target: CrdtEditorTarget;
  current?: Text;
  pendingCopies: Set<string>;
};

/** What a view has shown since it was last attached to a document, before each change, and what it shows now. */
type DetachedEdits = { earlier: Text[]; current: Text };

/** Obsidian saves a note two seconds after an edit, so the text that the document has is among the last ones. */
const MAX_EARLIER_TEXTS = 200;

/** The compartment's content while its view is not attached to a document. */
const DETACHED: Extension = [];

function sameTarget(a: CrdtEditorTarget | undefined, b: CrdtEditorTarget | undefined): boolean {
  return a !== undefined && b !== undefined && a.roomId === b.roomId && a.relativePath === b.relativePath;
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
  private readonly bound = new Map<EditorView, ViewBinding>();
  private readonly unblockDrafts = new WeakMap<EditorView, UnblockEditorDraft>();
  private readonly detachedEdits = new WeakMap<EditorView, DetachedEdits>();

  constructor(private readonly deps: CrdtEditorControllerDeps) {}

  /** The extension to pass to `Plugin#registerEditorExtension` - starts empty in every CM6
   *  instance; reconfigured per-view by `syncOpenViews`. */
  extension(): Extension {
    return [this.compartment.of(DETACHED), EditorView.updateListener.of((update) => {
      const binding = update.docChanged ? this.bound.get(update.view) : undefined;
      if (binding?.presence) {
        (binding.shown ??= []).push(update.startState.doc);
        if (binding.shown.length > MAX_EARLIER_TEXTS) binding.shown.shift();
      }
      if (update.docChanged && this.compartment.get(update.state) === DETACHED) {
        const edits = this.detachedEdits.get(update.view);
        // A view can also get another text, or another note, without a document update.
        const earlier = edits?.current === update.startState.doc ? edits.earlier : [];
        earlier.push(update.startState.doc);
        if (earlier.length > MAX_EARLIER_TEXTS) earlier.shift();
        this.detachedEdits.set(update.view, { earlier, current: update.state.doc });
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

  /** Whether this view is currently bound to a CRDT session - i.e. whether its keystrokes go straight
   *  into the shared document. Used by main.ts's live-editing diagnostics command to attribute a
   *  "changes take seconds to appear" report to a specific broken link rather than guessing. */
  isBound(view: EditorView): boolean {
    return this.bound.has(view);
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
    for (const { vaultPath, view } of openViews) {
      // Only resolve against a live session manager - with none available, every view is treated as
      // "not a CRDT target right now" so the loop below unbinds anything currently bound (matching
      // the prior single-view behavior's null-handling when no server/session manager is active).
      targetsByView.set(view, sessionManager ? this.deps.resolveCrdtTarget(vaultPath) : undefined);
    }

    for (const [view, binding] of [...this.bound.entries()]) {
      const target = targetsByView.get(view);
      if (!targetsByView.has(view) || !sameTarget(target, binding.target)) {
        this.unbindView(view);
      }
    }

    if (!sessionManager) {
      return;
    }

    const pending: Array<Promise<void>> = [];
    for (const [view, target] of targetsByView) {
      if (!target) {
        continue;
      }
      const existing = this.bound.get(view);
      if (existing && sameTarget(existing.target, target)) {
        // Already correctly bound or binding - never rebuild/reset undo history, but preserve the
        // await contract for callers that need the editor live before they proceed.
        pending.push(existing.ready);
        continue;
      }
      pending.push(this.bindView(view, target, sessionManager));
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
    this.bound.set(view, { target, ready });
    try {
      await ready;
    } catch (error) {
      // A rejected attempt must not remain the authoritative entry forever: otherwise every later
      // reconcile for this same view+target only awaits the already-rejected promise and can never
      // retry. Guard by the exact promise so an older failure cannot delete a newer replacement bind.
      if (this.bound.get(view)?.ready === ready) {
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
    if (!this.isCurrentTarget(view, target)) return;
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
    if (!session) {
      if (this.bound.get(view)?.target === target) {
        this.bound.delete(view);
      }
      return;
    }
    await sessionManager.useEditorLineBreaks(session);
    if (!draft) await this.takeTypedText(view, target, sessionManager, session);
    const current = this.bound.get(view);
    // Superseded while awaiting: the view was closed, or a later syncOpenViews call already
    // unbound/rebound it onto a different target. Reference equality against the exact target this
    // call started with (not sameTarget's value equality) - only the bindView call that actually owns
    // the current map entry should be allowed to apply its result.
    if (!current || !this.isCurrentTarget(view, target)) {
      return;
    }
    sessionManager.bindToEditor(target.roomId, target.relativePath);
    const undoManager = new Y.UndoManager(session.ytext);
    const presence = session.presence.attachView(view);
    current.presence = presence;
    try {
      // Only what differs, so that the cursor stays where the user is typing.
      const changes = textEdits(view.state.doc.toString(), session.ytext.toJSON());
      view.dispatch({
        changes: changes.map(({ from, to, insert }) => ({ from, to, insert: Text.of(insert.split("\n")) })),
        annotations: Transaction.addToHistory.of(false),
        effects: this.compartment.reconfigure(buildCrdtEditorExtension(session.ytext, undoManager, presence))
      });
      this.detachedEdits.delete(view);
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
      if (edits?.current !== view.state.doc) return;
      const text = edits.current.toString();
      if (!sessionManager.takeTypedText(session, text, edits.earlier)) {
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

  private isCurrentTarget(view: EditorView, target: CrdtEditorTarget): boolean {
    if (this.bound.get(view)?.target !== target) return false;
    if (!this.deps.getViewPath) return true;
    const path = this.deps.getViewPath(view);
    return path !== undefined && sameTarget(this.deps.resolveCrdtTarget(path), target);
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
    this.unblockDrafts.delete(view);
    if (existing) {
      // Destroy before releasing: the facade's own teardown decides whether this was the last pane for
      // the session and therefore whether to retract presence.
      existing.presence?.destroy();
      this.releaseEditorBinding(view, existing.target, undefined, existing.shown);
    }
    view.dispatch({ effects: this.compartment.reconfigure(DETACHED) });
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
