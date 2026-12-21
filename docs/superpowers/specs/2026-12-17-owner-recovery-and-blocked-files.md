# Owner recovery and blocked file sync

This refactor covers the seven follow-up findings on chore/security-hardening. A lost acknowledgement leaves the durable journal uncertain about which document was created or renamed. Retrying by name can delete a different note. A room policy change also leaves some edits outside normal conflict protection or queues them on the wrong sync path.

## Invariants and implementation

1. During embedded owner recovery, use the previous device, room, operation ID and original payload to verify the receipt. Copy only matching receipts for the same owner to fresh operation IDs for the new device inside the recovery transaction. Keep original receipts and the device checks on ordinary network requests. An operation without a receipt follows the original create or rename semantics. Never infer identity from the existence of a path.
2. Keep the operation payload stable across reloads, including the create flag used by earlier recovery builds. Test a disambiguated create followed by a delete, a committed rename followed by an independent create, and a second lost acknowledgement.
3. Protect a writable vault's untracked local files when sharing resumes. Preserve a differing copy before applying remote bytes or deletion. Do not push never-shared files just because a setting changed.
4. Reconcile held Markdown through live editing when enabled. Keep rejected changes pending during a policy block and retry after a refresh allows them. Preserve unrelated terminal errors.
5. Retain previous secrets until settings are durable. Roll back staged writes on failure and serialize saves so an older failure cannot erase a newer login.

## Verification and scope

Use focused failing tests before each change, in-memory relay and vault fixtures, then typecheck, the full suite, plugin build, bundle scan and diff checks. No new network endpoint, database migration for recovery, dependency, or release. Real Obsidian with two vaults remains a separate check.

## Independent review follow-up

This change covers the three P1 findings. Preserve ambiguous CRDT operations during policy changes, including their IDs, payloads and dependent paths. Independent edits can still replay. A blocked rename with a lost acknowledgement must never turn into a delete at a reused source path or a new create at the destination. A delete following an acknowledged operation must match the document recorded in its receipt.

Keep the previous secret readable only via its original connection settings during credential rotation. Stage a new generation in SecretStorage and commit the generation reference together with the transport settings. Keep support for old boolean markers. A crash before the settings commit may orphan a staged secret but must not expose it to the old HTTP connection.

Coalesce concurrent setup submissions through the whole recovery, including persistence, reconnect and rollback. Release the guard on both success and failure. Check lost acknowledgements in both room modes, name reuse on SQLite, interrupted token rotation, same-device retries, duplicate submissions and recovery after failure.

## Live file policy and per-room blocked lists

A saved change to **Block programs and scripts** or to the room's blocked file types reaches connected members at once. After a successful save the relay broadcasts `room_file_policy_changed` with `roomId`, `blockExecutables` and `blockedFileExtensions`. The plugin applies the policy and reuses the existing sync path: files hidden by the old policy download, and held changes retry. Older plugins ignore the unknown message and pick up the policy on their next room refresh. The relay still checks permission and policy on every request.

A room manager edits the room's whole list under **Manage → Sharing → Blocked file types**. The list starts from `EXECUTABLE_FILE_EXTENSIONS`. Rules:

- The relay stores the list in `rooms.blocked_file_extensions` as JSON. `NULL` means the built-in list. Saving exactly the built-in list stores `NULL`, so such rooms keep following later defaults. An edited list does not pick up extensions added to the built-in list later.
- Extensions are normalized the same way on both sides: lowercase, leading dot removed, duplicates removed, sorted. Each is at most 32 characters of letters, digits, `-`, `_` or `+`, with at most 300 per room. Invalid input returns `422 VALIDATION_ERROR` and changes nothing.
- The `.app` bundle-folder rule applies only while `app` is on the list.
- The switch and the list are saved in one durable write, then broadcast. A failed save leaves both unchanged and sends no event.
- Plugins that predate per-room lists keep matching the built-in list locally. They may try to send a type the room added (the relay refuses it) or not download a type the room removed.

### Review findings fixed before merge

1. A file with no server baseline is never overwritten or deleted by a remote change, whatever its type. It moves to a conflict copy first, so removing an extension from the list cannot destroy unsynced local work.
2. **Manage** compares drafts with the policy it loaded, not with the room object a pushed change updates in place. Saving only a new name no longer resends an older switch or list.
3. When the relay refuses a type the device does not yet know is blocked, the journal keeps the operation ID, payload and `attemptedAt`, refreshes the room list, and replays once the policy is known.
4. A pushed policy wins over a room list request that was already in flight. A list from a server this device has since left is ignored.
5. The relay saves the switch and the list atomically.
6. Recover access applies, saves and rolls back its settings change in one turn of the settings save queue, so no other save can persist the replacement device before it commits or after it is revoked.

### Follow-up to the review of 8c383ba

- Preserve a pending uncached Markdown edit before the first CRDT handshake applies shared text. The pending record still protects the edit after its extension has left the blocked list.
- Skip journal-controlled paths during mount reconciliation and initial upload. A remount must leave a held delete's assigned name absent until the journal verifies and settles it.
- Ordinary Markdown deletes carry the applied file ID and CRDT epoch, or the tracked version when older settings lack an identity. For the legacy REST and WebSocket formats, the relay can accept a stale version after live edits. Inside the delete transaction, it checks the file's recorded create, rename and other version changes against the submitted version and the path's tombstones. This lets a queued legacy delete complete for the original note and preserves a replacement, including when a revived note has the same file ID. The current plugin clears a refused delete and requests a snapshot when the target changes. Relays before 0.2.9 renamed in place without a tombstone, so the relay also reads its audit log once for names another file held. There, a delete without identity needs a version past the previous holder's, and the legacy request is refused.
- Resuming a note after its type is unblocked compares the disk text with the text the plugin last wrote or read there. A teammate's edit that arrived just before the block was never written to disk, so only the document moved and the plugin writes it out. Only a disk change enters the document. When both moved, the note keeps the shared text and the disk edit is saved as a conflict copy; if the room blocks the type again while that copy is saved, the note's file is left as it is, and a save that lands meanwhile is copied too before the file is replaced. Closing a note's editor reads the file again for the known disk text; Obsidian's save may land after that, and it then matches the document.
- This spec is included in Git's visible files. The README documents the standalone Docker relay.

### Follow-up to the review of 4adff41

- Legacy Markdown delete requests require a recorded origin and no path reuse. The relay applies this check inside the delete transaction even when the version matches. Old journal replay can read a replacement's current version. A different ID at the old name and revival of the same ID both require a guarded delete.
- Ordinary Markdown deletes wait for `guardedMarkdownDeletes` from the connected relay in every room. An older relay can switch to deleting by name after the plugin last read the room mode. The plugin keeps the original intent and retries it after the relay upgrade. The existing `guardedJournalDeletes` capability still applies to receipt-checked journal deletes.
- A one-time migration records the current version for live Markdown notes without a structural audit event. The baseline supports legacy deletes after subsequent live edits. It supplies no evidence for versions before the migration, and a reused path still requires a guard.

### Follow-up to the review of c90b7e6

- The audit-only baseline migration stays limited to Markdown notes with no structural audit event. For a v0.1 note whose history starts with a later edit, both relay runtimes can read the original `.bak-v1` image during startup. The backup must belong to the same relay owner and show the same live file ID, room, exact path and creation timestamp. Reused paths, tombstones, ambiguous aliases and files with structural changes are excluded. The baseline records the archived version. A missing, unreadable or mismatched backup leaves the existing legacy-delete checks in place.
- The archive check settles once there is nothing left for it to prove, or after it has read the right archive. A missing, unreadable or foreign archive is looked for again on the next start, so an operator who puts the original `.bak-v1` back gets the legacy delete back too.
- The archive also records the name each v0.1 note held, because a relay before 0.2.9 renamed in place and audited only the new name. Without the archive, a note that arrived at its name after such a rename (ordered by the audit log's write order, not the relay's clock), whether created there or renamed there, may sit at the old name, so the relay treats it the same way until the note's version passes the renamed note's. The renamed note itself is not affected.
- Relaxing a room's blocked types re-runs the CRDT handshake for its open notes. Edits typed while a note was blocked stay in its document unsent, and the relay could not apply later updates that depend on them, so the note stayed stale until the next reconnect. Two-device QA confirmed both edits now reach the relay over the same connection. A note not open in an editor first reads its disk text back into the document, with live updates for it held off until then, so a missed remote edit arriving through the handshake merges with a disk edit made while blocked instead of overwriting it. A shared note deleted while its type is blocked has its live document retired at once, as any other local delete does. Until a local delete reaches the relay, a teammate's live edit no longer reopens the note (the whole-file lane already ignored remote changes to it), so neither the unblock handshake nor a live update can write it back and turn the delete into a restore. A delete the relay refuses drops tracking, and the note comes back as before.
- A live note tracked before the plugin saved document identities is first deleted with a guard at its tracked version. If live edits moved the version on, the plugin retries with the legacy request and the relay checks the tracked version against the note's own history. A refusal brings the shared note back with a notice instead of deleting a note the relay cannot identify.
- If a room unblocks Markdown before the disk read from closing an editor completes, the session waits for that read before comparing the file with its CRDT document. A snapshot that opens the same note waits for the same reconciliation. If the disk baseline is unavailable and the texts differ, keep the disk text as a conflict copy before writing the shared text. This prevents a lagging save from deleting an edit on the relay.
- If the file changes during every attempt to preserve it on unblock, the session waits before retrying the disk check. Its handshake and CRDT disk writes stay paused until the disk reconciliation finishes, so a missed peer update cannot overwrite the latest save before it is copied.
- If a note is reopened while that disk check is pending, the plugin keeps edits typed before the editor attaches to CRDT in a local conflict copy. If Obsidian reloads the note and the user types again, the plugin saves the drafts from before and after the reload in separate copies. It reports where the drafts were kept before attaching the editor to the shared text.

## Deploy and upgrade notes

- The relay adds the nullable `blocked_file_extensions` column on start. Existing rooms read `NULL` and keep the built-in list. The earlier `block_executables` column defaults existing rooms to `0`, so they keep sharing every type until a manager turns blocking on. No manual migration step is needed. Back up the database before upgrading, as for every release, and do not downgrade a migrated database in place.
- Update the host relay first, then clients. A teammate who updates first can keep working while ordinary Markdown deletes wait for the host upgrade. A new plugin against an older relay hides the blocked-types editor and the Block programs and scripts switch where the relay does not report them.
- Rebuild and restart the standalone relay with the same data volume. The upgrade needs no new environment variable or port. The relay builds an index over file audit events and records missing baselines on startup. Older clients need to upgrade to delete Markdown at a reused path or when the relay lacks enough history to confirm a stale delete.
- Rebuild the root `main.js` and `styles.css` with `pnpm build:plugin` and commit them; CI compares them with a fresh build.

## Verification

- Full suite **1,473 tests / 107 files**, typecheck, plugin build with bundle scan, and whitespace checks pass.
- Each review fix has a regression test that failed before the fix. Removing each fix again (mutation check) makes a test fail: relay list enforcement in both write paths, plugin matching, loosened-policy detection, save payload, built-in list stored as `NULL`, atomic save, local-only protection, modal snapshot, journal ID retention, stale REST list, server switch, journal resume, and both recovery save orderings.
- Legacy database: a copy of the QA database with both policy columns removed opens twice on the new relay. One room, 25 file records, 21 versions and 28 receipts are unchanged; the new columns read `0` and `NULL`.
- Automated standalone and embedded upgrades use a real v0.1 SQLite archive to delete an edited original. Tests preserve a replacement at a reused name, a revival with the same file ID, and notes with missing, corrupt or foreign backups.
- Real Obsidian with two vaults: removing `.sh` from the list downloads the relay copy into the original name on the peer, keeps the local file as a conflict copy, and needs no Refresh. Renaming a room in an already open **Manage** while the other vault turned blocking on and added `.qaconcurrent` keeps the switch and the list.
- Two Obsidian 1.15.1 QA vaults on one Mac used a temporary test runner to delay the peer's disk read after its editor closed. The host removed `.md` from the room policy while that read was still pending. Both vault files and the embedded relay retained the peer edit after the read finished.
- The same QA vaults exercised five consecutive saves while the peer was writing conflict copies. The retry kept the sixth distinct disk version before starting the handshake. The original file received the missed peer edit, and the last local save remained in its conflict copy.
- Reopening the note on the peer during that same retry preserved text typed before Obsidian saved it in a separate local conflict copy. Both vaults and the embedded relay converged on the shared note, and the final external save also remained available in its own copy.
- The same two Obsidian QA vaults exercised a disk reload between two sets of edits while the retry was pending. The peer kept both drafts in separate local conflict copies. The editor, both vault files and the embedded relay held the same shared text, including the peer edit caught up by the handshake.
- Mixed Obsidian 1.15.1 and 1.12.7 on one Mac: plugin 0.2.9 replayed a journal delete with the replacement's current version, and the new relay kept that note. With a 0.2.9 relay, the new plugin held an offline Markdown delete despite a cached non-live room mode. After upgrading the host, it cleared the refused delete and downloaded the replacement.
- The recommended production-source rules from `eslint-plugin-obsidianmd` 0.6.0 pass on TypeScript and JavaScript. Yjs `Y.Text.toJSON()` has a typed string result and delegates to the same text conversion. The temporary lint configuration applies the TypeScript project only to TypeScript paths, so both JavaScript vendor shims are parsed and checked.
- Windows filesystem behavior and two physical machines on a real LAN remain release gates.
