# Phase C sync review and recovery

The review of `4bdc021` reports 11 merge blockers (R1–R11), 18 further release issues (R12–R29), and additional findings. R1a and R2 reproduced against a loopback relay with a simulated Obsidian. R1a copied old note text into a new note under the same path on both simulated devices and the relay. R2 split 35 typed characters into 35 conflict copies and notices.

## Product decisions

- Respect the room’s conflict policy. `owner_wins` accepts the owner’s version. Other policies retain their configured behavior.
- Keep existing behavior if the room folder is moved in Finder or Explorer while Obsidian is running. Warn when the vault reports that the mounted root has gone away.
- Discover a file placed at a previously deleted path while Obsidian was closed. Treat different content as a new local file and sync when permissions allow.

## Implementation and verification

- Keep persisted CRDT state attached to its file identity. Review offline closes, rename replay, room rejoin and mode changes for safe recovery before touching a replacement.
- Reconcile unsent files and queued actions when room permissions or mount paths change. Check concurrent deletions and renames against the relay’s current metadata.
- Bound retries and large transfers, and index snapshot lookups. Use two-client tests for data integrity and mixed-version tests for existing relays.
- Run the supplied scenarios against the baseline and the change. Record runtime coverage in the handoff, including any cases that require real Obsidian or another platform.

## Recovery rules

- A cached document carries the relay’s file ID alongside its epoch. The previous plugin can still open the saved Yjs update. The current plugin checks shared history when the file ID is missing.
- A new note can recover its assigned name after a crash when the snapshot confirms the file identity and the file on disk matches the recorded hash.
- A delete queued behind a create or rename records the shared hashes known on that device. If the relay holds a later edit, the shared note survives and is downloaded again.
- A change to whole-file sync can advance a pending edit to the relay’s latest version when the relay’s hash matches a known shared hash. Uncertain local text is preserved as a conflict copy.
- When two devices move the same folder concurrently, the relay resolves the destination for each file ID. Both devices follow the relay per file, so one folder move can resolve across multiple destinations.

## Review fixtures

- The `owner_wins` case checks that all peers receive the owner’s version. The external folder removal case checks the warning.
- The R19 fixture uses the existing relay file reader. The R25 revocation fixture calls the registered revocation endpoint. R16 disconnects the competing editor before its later edit to exercise a conflict between stale copies.
- The supplied suite runs the plugin and relay with simulated Obsidian. The desktop checks below exercise the three editor scenarios in the real app.

## Local verification

- The final source passed all 75 scenarios in the supplied review suite and two additional regressions for a crash after an assigned rename and offline editing during a room mode change. The fixture adjustments above were made in the temporary test copy.
- The two R28 snapshot measurements on this machine were 175 and 152 ms for 1,000 files, 296 and 270 ms for 2,000 files, and 445 and 413 ms for 3,000 files. The benchmark records elapsed time without a pass/fail threshold.
- The whole-repo run recorded 2,651 passing tests, one skip, and one failure in the `refreshRooms` mock. The follow-up run passed all 235 tests across that file and the CRDT cache, sync engine, and push coordinator test files. The mock now also asserts that granting write access rescans and resumes the pending work.
- The plugin build, bundle scan, TypeScript build, and `git diff --check` passed. The root `main.js` matches the plugin build output. Local test runtime was Node 26.

## Real Obsidian verification

GPT-6.1 Terra drove two isolated vaults on macOS 27.3.1 (26C91), with the Phase C plugin and a loopback relay. Both vaults used the root `main.js` with SHA-256 `03c95db036d10dac2a0ff8b167ec5f3c3210a65bbf1118c4f29c3684b13617a1`.

| Scenario | Obsidian | Result |
| --- | --- | --- |
| R8. Reconnect before an offline edit reaches disk | 1.15.1 | Passed twice. B's editor merged at 341 ms and 1,541 ms after its edit while the file on disk still held the original text. Each of A's three lines appeared once, B's edit survived, and both vaults and the relay converged under the original file ID. |
| Switch from a shared note to a private note in the same tab during a relay reply | 1.16.2 | Passed with the same workspace leaf. The `file-open` event named the private note while the editor still displayed the shared note. The proxy released the held CRDT reply 6 ms after that event. The private editor and file retained their original content and the private file's SHA-256 matched its baseline. The shared note kept its file ID and received the teammate's edit in both vaults and the relay. |
| Cmd+Z after receiving a teammate's edit | 1.16.2 | Passed. Cmd+Z removed B's local text and kept A's text in both vaults and the relay. Two additional Cmd+Z presses left the converged text intact. A separate note with only A's edit also retained that edit after Cmd+Z in B. |

The R8 harness controlled when the connection returned and advanced the pending reconnect timer. The plugin still ran its normal handshake and merge. The same-tab timing comes from the calibrated repeat. The first attempt released its reply after the editor had moved on to a third note. Windows file locks, LAN behavior, and GitHub CI were outside this desktop run.

## Follow-up review fixes

- A delete carries the text hashes known by the device at the time of the delete. For a live note the relay compares them with the authoritative CRDT text inside the delete transaction, before it clears the epoch. This covers the first update even when the file revision has not materialized. A rejected delete restores the shared note.
- When a relay without guarded renames loses a rename reply, a later delete uses the original receipt if the snapshot identifies the note at the requested destination. This also protects a replacement at the old path. Unproven operations wait and report why.
- An unidentified cache is reported as unsent while it waits for the normal history proof. With a verified saved base, distinct checklist lines inserted independently can merge. Ambiguous or partial edits still use the existing recovery path.
- A room's journal can retry a failed save even with an empty structure queue. Once the journal settles, a later failure gets a fresh retry budget.
- The view's own undo manager records its detached typing as the plugin hands it over to the CRDT document. Remote edits stay outside that undo history.

The two-client regression covers an unseen first edit before and after relay materialization, including an update reported while the delete intent is being recorded. Controls cover deleting text the same device typed before reconnect, and undoing a draft that crossed the editor attachment boundary. Tests against the actual `0.3.0` relay cover a lost rename reply with and without reuse of the old name, preservation of an empty cached note during plugin upgrade, and a pending empty-note delete when content checks are unavailable. These follow-up runs use simulated Obsidian. Real Obsidian, Windows, LAN, and GitHub CI remain outside their scope.

The final local suite passed 2,753 tests across 139 files, with one test skipped. All four separate checks against the actual `0.3.0` relay passed. TypeScript, the plugin build, the bundle scan, and `git diff --check` passed. The root `main.js` matches the plugin build output.

### Second review of the follow-up fixes

- A rename that is sent again after a lost connection can get through only then. The last snapshot still has the note under its first name, which looked like a teammate's rename, so the user's next rename was dropped. A rename that starts at such a name now waits for the next snapshot.
- A delete also carries the text that a tab showed when it closed without saving.
- A note that is renamed and deleted before the relay confirms the rename is still known under its old name. The delete now carries the texts known there. Before, the relay refused it and the note came back with a notice about a teammate's change.
- The retry for a note tracked without an identity carries the text hashes too. The relay checks both the history and the text. Before, such a note could not be deleted once live edits had moved its version on.
- On a relay without guarded renames, a rename followed by a delete is dropped when the snapshot identifies every note and the renamed one is gone. A relay that sends no identities still holds it, as the README says.
- What was typed in a tab that still waits for its document is saved and kept as a conflict copy when a teammate deletes the note.
- A refused delete gives the content hash only to callers with `file:read`.

Tests with the complete plugin on a simulated Obsidian cover the renames, the closed tab, the delete right after a rename, the missing identity and the waiting tab. Each failed before its fix. Relay tests cover the hash check with a loaded and an unloaded document, live editing turned off, the retry by history, malformed requests, and the refusal without read permission on both lanes.

### Undo after an editor autosaves before attaching

Obsidian saved the detached editor's draft before the editor completed CRDT attachment. Disk reconciliation sent that text as a generic local write, so the pane had no undo entry for it. With no session yet open, the watcher also marked the save pending and a new attachment attempt could replace the pane's undo owner.

Disk reconciliation now uses the pane's undo history when the saved text matches that pane's recorded typing from the same document text. A pending save keeps the same pane's attachment attempt and undo history until sync settles. The editor still waits for the usual attachment checks, and unrelated disk changes follow the ordinary reconciliation path.

The two-client test reproduced the missing undo before the fix. It exercises attachment before autosave, autosave opening a cold session, and autosave with a session already open. In the Obsidian 1.16.2 macOS retest, GPT‑6.1 Terra drove the isolated QA editor through local Electron input. The relay and both vaults had B's draft while the tab was still waiting to attach. The wait was released 17.3 seconds after typing. After the teammate's edit appeared, a trusted Cmd+Z removed only B's draft. The same file ID and epoch and the teammate's text remained on the relay and both vaults. The two vaults used the built plugin with SHA-256 `258a50f90189e5d6d9efb3f667e0cadf8ae60d12722abddd79a6c65a5436aeff`.

All 217 tests in the editor binding, CRDT session, and rename/open-tab suites passed on the final source. TypeScript, the plugin build, the bundle scan, and `git diff --check` passed. The whole-repository run started on the earlier revision and was stopped after the final focused suites completed.

### Six fixes from the third review

- Detached typing retains the originating vault file identity. Opening another file in the same pane cannot apply that draft to the replacement.
- A delete follows its own rename sequence. It takes content evidence from the tracked source and from other names only when they identify the same note. The delete waits for the room to resynchronize when there is no reliable content evidence.
- Before discarding a moved temporary file, the plugin briefly suspends typing in its tabs, saves them to the moved file, and checks the content again. Typing during the move stays in the conflict copy.
- Legacy rename/delete replay requires an identified tombstone to conclude that the note was deleted. A snapshot filtered by read permissions can leave the operation pending.
- After a live note is deleted, the startup scan compares replacements with the most recent shared revision seen by this device. A temporarily unreadable candidate leaves the scan eligible for retry while other candidates proceed.
- A rejected save during path recovery is reported as an `Error` even if the adapter rejects with a string. The message and original cause are preserved, and unrelated queued changes survive rollback.

Seven two-client regressions cover the six findings, including both directions of the deleted-content comparison. They reproduced before the fixes. In the real Obsidian 1.16.2 macOS retest, GPT‑6.1 Terra used trusted Electron input in two isolated vaults with a loopback relay. Test fixtures controlled the timing of the note switch, move, delayed updates, and reconnection. The tested plugin bundle SHA-256 was `125eff64cf14b3a67865be17440c48f3cd29e53064b40d9df1b41774fcbbdfe6`.

| Scenario | Observed result |
| --- | --- |
| Same pane, private note to shared note | The early file-open event still showed the private draft. The draft stayed in the private file. The shared editor, both shared files, and the relay kept only the shared text. |
| Typing while applying a teammate's delete | At 122 ms after trusted input, the file still had its old content. Moving it preserved the new text in the conflict copy. The original remained deleted on the relay. |
| Delete after reusing a name | The relay held newer text while the deleting device still showed the old text. The relay refused the delete with HTTP 409. The original identity and current text survived in both vaults. |
| Lost rename reply and read permission removed | With guarded rename capability disabled in the test client, the queued delete survived the filtered snapshot. The relay kept the original note at its renamed path. |
| Recreate files while Obsidian is closed | After restarting B, the file matching the last shared text stayed local. A different, empty replacement synced to A and the relay. |
| File temporarily held during startup | An injected `EBUSY` held one replacement while a neighboring new file synced. The held file synced after release on an automatic retry. |

The final focused run passed all 786 tests across 15 files. TypeScript, the plugin build, the bundle scan, and `git diff --check` also passed.

## Independent review follow-up

| Reproduced behavior | Fix and regression coverage |
| --- | --- |
| A reused pane with the same text in both notes lost destination typing. | A matching destination baseline proves that the unchanged buffer can belong to the destination. The tests cover immediate attachment and an autosave before attachment followed by Undo. |
| A late vault load put an earlier disk revision back into a live document. | The pane waits for the destination buffer. After attachment, a delayed load of the opening revision cannot overwrite a newer shared edit. Undo and remote edits still flow through the CRDT. |
| An unwatched replacement was compared with the last revision a device saw, and deleting from the same device could lose the comparison altogether. | The relay records the hash of the deleted revision in the deletion transaction and sends it to authorized readers. Snapshot processing and successful local and journal deletes preserve the hash across restart. Tests cover a missed edit, byte-identical recreation, a delete that followed a queued rename and a repeated request. |
| Path recovery replaced a queue that changed during its backup. | Recovery retires the archived operations from the current queue. Rollback restores only operations that recovery itself retired. |
| A legacy rename and delete stayed queued after another note took the name. | The snapshot carries readable deleted identities separately from the file list. A confirmed deletion releases the old operation, while a snapshot filtered by read permission still leaves it pending. |
| The `eeafbda` relay only checks the content guard in its original request format. | The plugin uses the history fallback only when the relay advertises support for that check. On `eeafbda` a delete that needs the fallback waits for an upgrade, while exact version and identity deletes still use the existing guard. |

The new editor checks use real CodeMirror and a local relay with controlled host timing. Obsidian desktop retesting is pending for this bundle. An isolated run of the current plugin against the relay source at `eeafbda` kept the stale delete queued and preserved the latest text. The same run completed a delete with a verified file identity. The relay upgrade tests also cover existing database schemas.

The Phase C regression group passed 1,010 tests across 22 files. The compatibility selection passed 29 tests. After guarding repeated deletes, the final selection passed 30 related tests. TypeScript, plugin build, bundle scan and `git diff --check` passed.

## Second review follow-up

| Reproduced behavior | Fix |
| --- | --- |
| A reused tab stayed detached when the host replaced the editor state. A state reset could also remove the live binding of an already attached tab. | The editor extension handles state replacement in its lifecycle. It can complete a pending attach or reconnect an already attached tab to its current document. |
| Deleting an identical local-only copy removed the saved hash of the relay's deletion. | A local removal cancels the pending push and keeps the clean tombstone. |
| A replacement created before the device received the delete became a conflict copy. | On startup the plugin compares the file's creation time with the last tracked one. A confirmed replacement stays at the original name and is compared with the hash of the deleted revision. The original file and its in-place edits continue through deletion and conflict handling. A missing timestamp or an older relay without a deleted hash keeps the conservative conflict behavior. |
| A failed final settings save left an exact rename applied. A failed journal abandonment could restore stale tracking. | The paths are paused until the rename state is saved. A failed save restores the exact file where possible and rolls back the tracking it changed. If the rollback cannot safely move the file, the new path stays paused. Journal rollback keeps tracking written in the meantime. |

The follow-up tests cover an editor state reset before and after attachment, local Undo after reset, the same-name file policy with live editing on and off, and rollback when the original name has since been taken. The final affected suites passed 485 tests, and the strengthened Undo test passed separately. The full run recorded 2,809 passes, one skip and three failed checks. Those checks used an outdated downgrade fixture, a positional SQL insert and a harness that omitted the negotiated history-delete capability. All three passed in the final reruns. The downgrade and portable uniqueness suites passed 24 tests, and the legacy rename and name-reuse selection passed 31. TypeScript, plugin build, bundle scan and `git diff --check` passed. The current bundle has yet to run on Obsidian desktop.
