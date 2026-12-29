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
