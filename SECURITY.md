# Security

Vault Rooms is pre-1.0 software. This file is the authoritative description of its threat model, transport
security, and known limitations.

## Threat model

Vault Rooms is designed for **trusted people on a trusted local network** - a household, a small team's office LAN, a shared Wi-Fi you already trust everyone on. It is explicitly **not** designed for:

- Untrusted networks (coffee shop Wi-Fi, public networks, anything with a hostile party who can sniff or inject packets on the same LAN segment).
- Internet-facing use. Do not port-forward or expose any Vault Rooms listener directly to the Internet.
- Protecting data from other people who already have legitimate LAN access but aren't invited to a given room - the ACL model deny-by-defaults them from Vault Rooms' own rooms, but it cannot stop them from, say, port-scanning your machine.
- Protecting against a malicious or compromised member you've already invited and granted access to. Once someone has read access to a room, nothing prevents them from keeping a local copy of everything they could read before being revoked (see "Revocation limitations" below).

Within that scope, Vault Rooms enforces: per-path, deny-by-default access control (`file:read`/`file:write`/`file:create`/`file:delete`, individually grantable to a user or a whole team); per-server identity (a device only has power on the one server it registered with); and server-side enforcement of every permission check on both REST and WebSocket paths, so client-side UI state is never the actual gate. REST and WebSocket writes/deletes both require the shared `sync:push` permission as well as the file-specific permission.

## Transport security modes

- **Pinned TLS** - the default for new servers. The server holds a persistent identity, signs its own renewable
  certificate with it, and puts that identity's fingerprint in every invite. The client pins it *before* sending
  any token or data, and renewing the certificate doesn't change the pin.
- **OS-trusted TLS** - for a standalone relay where an operator supplies a certificate the client OS already
  trusts.
- **Plaintext legacy** - exists only so an older HTTP server can migrate. Tokens, file contents, filenames, and
  ACL rules are all readable and modifiable by anyone who can watch the LAN. Don't start a new deployment this
  way or leave a migration unfinished.

Pinned TLS is transport encryption and server authentication, **not** end-to-end encryption: the relay and every
authorized client see plaintext, and the database is not encrypted by this feature.

### Migrating a legacy server

The owner picks one of two ceremonies in Settings:

- **Normal** - a client already authenticated over HTTP can fetch the new identity, pin it, and finish over
  verified HTTPS, receiving a replacement token. Convenient, but it trusts that one plaintext response; an active
  LAN attacker could substitute the pin.
- **Strict** - pin material never travels over HTTP. Each member rejoins with a fresh fingerprint-carrying invite
  delivered through a channel you trust. Use this if the LAN may already be hostile.

Enforcing TLS afterwards closes the plaintext listener and every session still using a legacy token; those
devices must rejoin with a pinned invite. The owner can see how many devices are still on plaintext first.

Upgrading an older server's data is non-destructive: the relay keeps a one-time byte-identical backup, migrates
in place inside a transaction, and never silently overwrites a non-empty database. Saved credentials and
mounted-room state are preserved; tokens issued before pinned TLS are classified as plaintext, because that is
what they were.

### Pin mismatch and identity rotation

If certificate verification fails, pinned connections stop **before** sending credentials. A different identity
puts the connection into a blocking mismatch state with no authenticated retry and deliberately no
trust-anyway override. A planned rotation is accepted automatically only when the client can verify a signature
chain from the previously pinned identity; after a reinstall or a lost identity file, members need a fresh invite
whose fingerprint they verify with the owner out of band.

## CRDT sync (per room, on by default for new rooms)

Character-level live editing applies to a room's Markdown notes - excluding `*.excalidraw.md`, which holds
structured JSON and stays on the whole-file lane - and is a per-room setting (room **Manage** → "Live editing").
**New rooms start enabled**; existing rooms keep whatever value they already had and are never
silently migrated. It adds no new listener or transport: the messages ride the same authenticated sync
connection every room already uses, under whatever transport mode the server is in, and are gated by the same
per-path ACL checks.

- **Live cursor presence is authenticated, ephemeral state.** The client sends only document-relative caret and
  selection data; the relay supplies the display identity from the authenticated principal and requires
  `file:read` for the exact path. Presence stays in memory only, is not written to SQLite, and is removed through
  editor, document, room, permission, and connection lifecycle cleanup. It inherits the active transport mode
  and, like document content, is not end-to-end encrypted.
- **Bounded update loss on a crash, never corruption.** An accepted edit is applied in memory and appended to a
  durable log on the ordinary write path - the same accepted trade-off the normal sync lane already makes for its
  debounced push. A crash in the narrow window before that entry reaches disk can lose that one edit; it cannot
  corrupt the note or resurrect deleted content, and no edit is reported to other members until it has landed.
  Lifecycle changes (enabling CRDT, deleting or recreating a file) use the stronger durable commit path.
- **Older clients can read but not write.** A build without CRDT support keeps seeing current content, because the
  relay periodically writes the merged text back into normal whole-file storage. A direct write from such a client
  is refused with a clear error rather than silently losing an edit. One gap: a *rename* is only delivered as a
  CRDT message such a client ignores, so it keeps the old filename until its next reconnect reconciles it.
- **An open editor owns its note, not the file on disk.** Obsidian's autosave may lag behind what you typed, so
  for a note bound to an editor the plugin never reconciles the older on-disk copy back into the shared document -
  doing so would turn "not saved yet" into a real deletion for everyone. Notes with no editor open are still
  reconciled, which is what recovers offline or external edits.
- **A cached CRDT document belongs to a file identity.** Reusing a path does not reuse its cached document.
  Legacy caches without a file ID need shared history before the client can merge them into a note.
  Uncertain local text is preserved as a local conflict copy.
- **Unmounting a room is one atomic teardown**: inbound traffic gated, subscription dropped, that room's editors
  unbound, and its in-memory and persisted documents disposed before it returns.
- **Forgetting a room or server retains local folder history.** The plugin keeps the room ID and vault-relative
  folder after removing sync tracking. A different room joined as a member gets its own folder when the previous
  room's files are still in the way. The room owner can share an existing source folder in place.
- **Offline create/rename intent is durable, and replay is exactly-once.** A note created or renamed while
  disconnected is journaled to the client's `data.json` and replayed after reconnect. Each structural operation
  carries a stable ID; the relay records a receipt (`crdt_operation_receipts`, keyed per room and operation) in the
  same transaction as the mutation, so a retry after a lost acknowledgement returns the recorded result instead of
  mutating or broadcasting again. Replay re-runs the full ACL check every time, so access revoked while a device
  was offline rejects the pending change rather than honouring it. A receipt is only ever returned to the device
  that created it. If the file of a queued operation is gone, the operation is dropped, and the shared note is downloaded
  again. Replay requires the relay to advertise support; an older relay leaves the journal untouched
  rather than accepting an unsafe retry. A room policy that blocks a previously attempted operation pauses
  that operation and its dependent paths until the policy allows replay. Deletes following an acknowledgement
  require the same device, receipt, file ID, epoch, path and current version. When the relay cannot prove which
  document such a delete targets, the plugin never falls back to deleting by name or version: it holds that
  entry (saved, so it survives a restart), tells the user once that the note is still shared in the room, and
  keeps replaying independent changes. A relay that does not advertise guarded deletes holds it until the relay
  is upgraded; a rename receipt written before file IDs were recorded holds it until the remote file is gone or
  the note is recreated locally. While held, the note's name is not downloaded again, and a teammate's delete
  settles the entry at once. Moving a live note into a file type the room refuses, whether the move is queued
  offline or seen directly, completes on this computer only. The shared note stays in the room because the
  move has no receipt that identifies it. It downloads again and the user is told.
- **Ordinary Markdown deletes use the tracked document identity or version.** The plugin sends the ID and
  CRDT epoch it recorded before the local delete. The relay compares them inside the delete transaction,
  so a replacement at the old name stays shared. A legacy REST or WebSocket delete requires a recorded
  origin and a path the relay can verify has never been reused. Only live editing may have advanced the
  version since the client last saw it. A reused path requires a guard even if the request supplies the
  current version, because old journal replay can fetch the version of a different note by name.
  For a v0.1 note with only later edits in the audit log, the relay can establish origin from its matching
  `.bak-v1` archive. Missing or unverifiable archive evidence leaves the legacy delete refused.
  Guarded requests without an identity must match the tracked version. When that fails for a live note
  tracked before the plugin saved identities, the plugin retries with the legacy request, so the relay's
  history check decides. The audit log alone gives no baseline to a note whose history starts after its
  creation, because a note revived at a reused name has the same history; only the `.bak-v1` evidence
  above can. Relays before 0.2.9 moved a renamed note in place and left no tombstone at the old name, so a
  note created there later can have the version a stale device still tracks. The relay reads its audit log
  once to find names that another file held. At those names, it refuses a delete without an identity unless
  the current note's version is past the previous holder's, and it always refuses the legacy request there.
  A v0.1 note renamed that way has no audit at its old name; the `.bak-v1` archive supplies it. Without the
  archive, every note that arrived at its name after that rename, by creation or by rename, is treated as
  possibly at the old name. The order comes from the audit log's write order, not timestamps. A
  missing or foreign archive is looked for again on every start.
  The plugin sends ordinary Markdown
  deletes only after the relay's hello reports `guardedMarkdownDeletes`. Until then, deletes stay pending in
  every room because the saved live-editing mode may be stale. The plugin retries after a room snapshot.
  When the relay also reports `guardedCrdtContentDeletes`, a delete carries SHA-256 hashes of the texts this device
  knew. The relay compares them with the note's current live text in the same transaction and refuses any other text.
  This also covers the retry with the legacy request.
- **A refused delete does not describe a file to someone who may not read it.** The current hash is only in the answer
  to a caller with `file:read`. Others get the version number alone, over REST and WebSocket.
- **A journal entry names files, and is not encrypted at rest.** See "Token storage" below - the same `data.json`
  caveats apply to the pending paths it records.

This is the newest and least-proven surface in the sync engine, despite extended two-device testing on a real
LAN. Keep backups for important content; existing rooms retain their saved setting and new rooms can still turn
Live editing off from **Manage**.

## Token storage

- Invite tokens (`tr_inv_...`) and device tokens (`tr_dev_...`) are generated with a CSPRNG (`crypto.randomBytes`).
- The relay only ever stores a **SHA-256 hash** of each token, never the token itself - a stolen database dump cannot be used to reconstruct working tokens.
- On the **client**, the plugin keeps its device token in Obsidian's **secret storage** (Obsidian 1.11.4 and later), which Obsidian stores outside the vault folder, keyed to this vault. `data.json` under `.obsidian/plugins/vault-rooms/` keeps the rest of the connection with an empty token, so vault backups, Git repositories and a `.obsidian` folder synced to another computer no longer carry a working login. Tokens saved by 0.2.x in `data.json` are moved there the first time the new version loads. If secret storage is unavailable or refuses the write, the token stays in `data.json` as before rather than being lost.
- The plugin stages a rotated token under a separate key and saves its reference together with the relay URL and TLS pin. An interrupted upgrade leaves the old HTTP settings unable to load the new TLS token. The plugin clears removed or replaced tokens after the settings save succeeds. If saving fails, it tries to clear the staged token. A crash can leave an unreferenced secret, and a previous token already revoked by the relay will require a new login.
- Secret storage is not a sandbox: any plugin enabled in the same vault can read it, and anyone using the unlocked computer can too. A stolen or copied token still impersonates that device until it's revoked.
- If the token is gone from secret storage (Obsidian's app data was cleared, or the vault's settings were copied from another computer), the plugin says so instead of reporting a revoked login. If the login is lost, a teammate should back up unsynced edits, choose **Forget** for the old connection in Vault Rooms settings, join with a new invite link, then choose **Add to this computer** for each room. Forgetting a connection removes its local sync tracking and pending operations but keeps the files. The hosting computer uses **Recover access** in the panel. Downgrading the plugin to 0.2.x after this change has the same effect, because 0.2.x only reads `data.json`.
- During **Recover access**, the embedded relay checks pending create and rename requests against receipts for the same owner, device, room and request payload. It copies matching results to fresh operation IDs for the replacement device. This lets the plugin recover the assigned filename even if the original acknowledgement was lost. Network requests still require the device that owns each receipt.
- A leaked/stolen device should be revoked individually (see "Revocation limitations" below) - this invalidates the specific token immediately, without affecting the same user's other devices.
- The same `data.json` also holds mounted-room bookkeeping and, when a Markdown note was created or renamed while
  disconnected, the pending operation journal. Those entries contain **file and folder names** (old and new paths)
  in plaintext, though never file contents. They are removed once the operation is confirmed by the relay.

## Server identity-key storage

- Embedded hosting stores `identity.json` beside `relay.sqlite` under `.obsidian/plugins/vault-rooms/server-data/`. It contains the identity private key and active TLS leaf private key. Obsidian's `DataAdapter` does not expose a portable file-permission API, so Vault Rooms cannot enforce a Unix mode for this file.
- Embedded database and identity replacements do not depend on `DataAdapter.rename()` overwriting an existing path. The old complete file is moved to a sibling `.replace-backup`, restored if promotion fails, and recovered at startup if replacement was interrupted; users should not delete these recovery files while the relay is stopped after a failed write.
- Standalone hosting stores the same credential under `IDENTITY_DIR/identity.json`; atomic saves use a private temporary file and the final file is forced to mode `0600`.
- Do not share either file. Protect vault/plugin configuration backups and sync targets that include the embedded server-data directory. A stolen identity can impersonate the server; a lost identity cannot produce a valid signed continuity chain, so clients correctly block until they receive and independently verify a fresh invite.

## Revocation limitations

Revocation (removing a room-level ACL rule, removing someone from a team, revoking a user server-wide, or revoking a single device) reliably and immediately stops **future** access: the device's token stops authenticating on its next request, and any live WebSocket session for that device is closed at once.

What revocation does **not** do:

- **No guaranteed deletion of already-synced content.** If a device already downloaded a file before being revoked, that local copy is untouched - Vault Rooms has no remote-wipe capability. This applies uniformly to member revocation, team removal, and room/team deletion.
- **No retroactive protection against a copy already exfiltrated.** If a revoked member already copied files elsewhere (another disk, a screenshot, printed it) before revocation, nothing in this system can undo that - this is inherent to any access-control system without DRM, not specific to Vault Rooms.
- **No detection of a device that stays offline to avoid revocation taking effect.** Revocation is enforced on the device's *next request* to the relay - a device that never reconnects never "sees" the revocation, though it also can't push new changes or receive new content either.

Treat revocation as "stop this person's future access," not "erase what they already had."

## No plugin sandbox

Vault Rooms does not, and cannot, sandbox other Obsidian community plugins. If another locally-installed plugin (yours or a teammate's) can read a file in the vault, it can read a Vault Rooms-synced file exactly the same as any other vault file - Vault Rooms' ACLs govern what syncs *between devices*, not what other local software on a device that already has legitimate read access can do with the content once it's there. This is a fundamental Obsidian platform constraint, not something Vault Rooms could fix from a plugin sandbox.

### Plugins that run code written in notes

The same constraint applies in the other direction, and it matters more: some plugins execute code that is written
inside a note - for example Dataview JavaScript queries (`dataviewjs` blocks and inline JS), Templater user scripts
and `<% %>` commands, or any plugin that evaluates scripts stored in the vault. When such a plugin is enabled on your
device, **anyone who can write to a room you have mounted can run code on your computer** by putting it in a synced
note, with the same access as Obsidian itself. Vault Rooms syncs the note like any other text; it does not and
cannot tell code from content, and it cannot stop another plugin from running it.

- In vaults that mount rooms, turn off JavaScript execution in those plugins (Dataview: *Enable JavaScript
  queries* / *Enable inline JavaScript queries*; Templater: limit the template and user-script folders to folders
  outside every room folder, and do not enable *Trigger Templater on new file creation* for room folders).
- Only grant write access to a room to people you would also trust to run software on the computers that mount it.

## Bootstrap and other unauthenticated endpoints

The only endpoint that can provision privileged access with no pre-existing credential is the one-time server-owner **bootstrap**, and it is deliberately hardened: a per-process random PIN (never sent over the network unprompted - read in-process by the embedded plugin, printed to console for the standalone CLI) plus a `Host` header check, specifically to defend against a malicious web page attempting a DNS-rebinding attack against your loopback/LAN address. Once an owner exists, bootstrap is closed permanently. The other unauthenticated routes are `POST /api/join` (gated by a single-use invite token), `GET /health` (name/version only), and rate-limited `GET /api/identity/rotations` (public signed continuity records only). The rotation probe response contains no private key, device token, room data, or sync payload.

`POST /api/invites/accept` normally uses the same device bearer-token authentication as other REST and WebSocket traffic. The only alternate form is strict TLS migration: over the freshly pinned HTTPS connection, the client omits `Authorization` and sends an HMAC proof bound to the device ID, stable server ID, exact invite token, and presented identity SPKI. The relay verifies that proof against the stored hash of an active plaintext-era device token and immediately rotates the token on success. A copied public `serverId` or attacker-controlled invite therefore cannot make the client disclose a reusable bearer token, and the proof cannot be replayed against another invite or identity.

Every other REST route checks its device token before the relay reads any of the request body. Only the two file-upload routes accept file-sized bodies; every other body, including those of the unauthenticated routes above, is capped at 64 KiB. Cross-origin (CORS) access is granted only to Obsidian's own `app://obsidian.md` renderer origin, so a web page on any other origin gets no CORS grant.

## Outbound update check

Vault Rooms makes exactly one request that leaves your local network, and it carries no vault data.

- **What:** a single anonymous `GET https://api.github.com/repos/DNDark12/vault-rooms/releases/latest` when the
  plugin loads, using Obsidian's own `requestUrl`. If the published version is newer than the installed one, you
  get a notice; otherwise nothing happens.
- **What it sends:** no vault content, no room, folder, or file names, no device or server identifier, no account
  or token, and no analytics event. GitHub sees what it would see from any HTTPS client: your IP address, the
  standard request headers, and the fact that a request was made.
- **What it does not do:** it never uploads, never contacts anything other than GitHub's public API, and never
  reports usage. There is no analytics or telemetry pipeline in this project.
- **Failure is silent.** An offline machine, a blocked domain, a rate limit, or a malformed response is swallowed,
  so nothing about the plugin's behaviour depends on it.
- **Blocking it is safe and supported.** If your environment forbids outbound Internet traffic from the vault
  machine, block `api.github.com`; sync is unaffected. The check is a convenience only - Obsidian's own Community
  Plugins updater is the actual update mechanism.

If a request to a third party is unacceptable in your threat model, treat this as the one thing to block, and
note that it is a *notification* path only: it cannot install anything, and nothing in the sync engine consults it.

## Files never synced

Any path segment starting with `.` is excluded from sync on both sides - the client's watcher never queues it and
the relay rejects it. That covers the vault's own config folder, `.git/`, `node_modules/`, and ordinary dotfiles
such as `.env` or a `.secrets/` folder. Sharing a folder therefore does not risk shipping local credentials that
happen to sit inside it. This is a deliberate default, not a configurable filter: there is currently no way to
opt a dotfile back into sync.

Rooms with **Block programs and scripts** on (the default for new rooms) also refuse files that can run code when
opened: programs, installers, scripts, shortcuts, disk images, web pages and Office documents that can carry
macros (`EXECUTABLE_FILE_EXTENSIONS` in `packages/protocol/src/paths.ts`). A room manager can replace that list with
the room's own under **Blocked file types**; removing an extension shares that type with every member, and an edited
list does not gain extensions later added to the built-in one. The relay enforces the room's list ahead of the ACL,
for every member including the room owner: such files are not listed, read, written, renamed to or sent live, and
current plugins neither upload them nor write them to disk. It is matched by file extension, so it stops a writer
from planting an installer or a script on other members' computers; it does not inspect file contents, and it does
not cover plugins that run code written inside notes (see "Plugins that run code written in notes"). A saved
change reaches connected members at once (`room_file_policy_changed`); plugins too old to know that message pick it
up on their next room refresh, and the relay checks the current setting on every request either way. Plugins that
predate per-room lists keep matching the built-in list on their side: they may try to send a type the room added
(the relay refuses it) or not download a type the room removed.

## Reporting a vulnerability

Please **do not** open a public GitHub issue for a security vulnerability. Instead, use GitHub's private disclosure feature: open this repository's **Security** tab → **Report a vulnerability** (GitHub Security Advisories). This lets us discuss and fix the issue before it's publicly visible.

If you're unsure whether something qualifies (e.g. a "known limitation" documented above vs. a genuine bug), err on the side of reporting privately - worst case, we point you to the relevant section of this document.
