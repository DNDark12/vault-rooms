# Vault Rooms

![Status: Beta](https://img.shields.io/badge/status-beta-orange) ![Platform: Desktop only](https://img.shields.io/badge/platform-desktop--only-blue) ![Network: Trusted LAN only](https://img.shields.io/badge/network-trusted%20LAN%20only-critical)

## What it is

Vault Rooms shares selected folders of your Obsidian vault ("rooms") with trusted people on the same local
network. One device hosts a small relay server; everyone else joins it from the plugin.

Create a room, invite members, grant per-path permissions, and collaborate on Markdown-backed workflows like
Kanban boards and Tasks. It is LAN-first, deny-by-default, and never exposes your whole vault.

Identity is per-server: each device gets one token for the server it joined. **Teams** are named permission
groups you can grant to a room at once; **rooms** are the shared folder boundary and are owned independently of
any team. A room's access list grants or denies a user or a team, per path pattern.

## What it is not

Not cloud sync, not NAT traversal, not mobile, and not a sandbox for other Obsidian plugins. It syncs every
regular file in a shared folder - text as text, everything else as binary - except dotfiles and dotfolders, and,
in rooms that block them, programs and scripts (see "Known limitations"). Character-level co-editing applies only to Markdown notes (see "CRDT sync"); it starts on
for new rooms and can be changed per room.

## Quick start

**On the hosting device:**

1. Panel → **Set up and share**. The wizard shows four steps: **Connection**, **About you**, **Shared folder**,
   **Invite**.
2. *Connection* - enter this computer's stable LAN hostname (for example `My-Vault.local`) when available, or its
   current LAN IP, then **Check connection**. A `.local` hostname survives ordinary DHCP address changes. The
   wizard does not advance on its own; press **Continue** once the check passes.
3. *About you* - enter the name teammates will see, then **Create my account**.
4. *Shared folder* - **Choose folder**, adjust **Room name** if you want, then **Create room**.
5. *Invite* - pick **View and edit** or **View only**, then **Create invite link**. **Copy message** gives you a
   sendable message with the link in it; **Copy link only** gives the bare link. The link works once, expires in
   60 minutes, and needs Vault Rooms installed on your teammate's computer. **Create another link** if it
   expires; **I'll invite someone later** finishes without creating one.

The plugin does not create hostnames or discover an address automatically. Use an existing hostname or current
IP during setup. After the entered address passes the host-side check, automatic server startup is enabled. The
guided flow applies the current room defaults without asking for technical settings, including Live editing for
Markdown notes.

**On the teammate's device:** install Vault Rooms, click the link, add a display name, join, then choose
**Add to this computer** for the room under **Rooms**.

**LAN share: reachable from this device** only proves the host can reach its own address. It cannot prove the
teammate's firewall or Wi-Fi client isolation will allow the connection - if they can't connect, use **Test connection**
and see "Troubleshooting".

## Architecture

One device runs the relay; every other device is a client that only makes outbound connections to it. **Your vault
content never leaves your local network:** there is no cloud service, no relay outside your LAN, and no analytics
or telemetry of any kind.

There is exactly one exception to "no Internet traffic at all", and it carries no vault data: on load, the plugin
makes a single anonymous `GET` to the public GitHub Releases API to see whether a newer version exists, and shows
a notice if so. It sends no vault content, no room or file names, and no identifier of you or your server - only
what any HTTPS request reveals to GitHub (your IP address and the fact that a request was made). It fails
silently, so being offline costs nothing. See [SECURITY.md](SECURITY.md#outbound-update-check).

The relay can run two ways, speaking the same protocol either way:

- **Embedded** (recommended) - the plugin runs it in-process. Click **Start sharing**; no terminal, no config
  file.
- **Standalone** - a separate process, for development or for hosting on an always-on machine or NAS instead of
  someone's laptop.

The relay owns all permission enforcement. SQLite stores metadata and CRDT state; current whole-file content is
kept as immutable, content-addressed blobs outside SQLite. Clients hold a working copy of the rooms they mount.

## Security model

See [SECURITY.md](SECURITY.md) for the threat model, token handling, and revocation limits. In short:

- **The relay enforces every permission**, per path, on both its request and live-sync channels. The plugin UI is
  convenience only. A member never receives content - or even filenames - for paths they cannot read.
- **New servers use pinned TLS.** The server has a persistent identity whose fingerprint travels in every invite,
  and clients pin it before sending any credential. This authenticates the server and encrypts LAN traffic; it is
  **not** end-to-end encryption - the relay handles plaintext.
- **Creating the first owner is the only unauthenticated privileged action**, and it is gated twice so a
  malicious web page cannot claim your server. It closes permanently once an owner exists.
- **Built for a LAN you already trust.** Don't port-forward it or expose it to the Internet, and don't rely on it
  to keep data from people you've already invited.
- A server created before pinned TLS stays on plaintext until its owner runs the migration in Settings.
- Vault Rooms cannot sandbox other Obsidian plugins: a local plugin that can read a synced file can read it.

## The panel

One status chip answers a single question - is your work syncing - using six states: **Syncing**,
**Connecting**, **Reconnecting**, **Not syncing**, **No access**, **Not set up**. Hosting is a separate line
below it, and appears only when this computer hosts, needs recovery, or has a hosting error; the two can
disagree, which is exactly what happens when you work on a teammate's server while your own keeps running for
others.

Below that are three tabs:

- **Rooms** - the working list. Each row says where the room is on this computer and offers **Open**,
  **Add to this computer**, **Remove from this computer**, or **Switch**, plus **Manage**.
  A paused-name count and **Review paused files** appear when server names overlap, local aliases collide,
  or saved work still needs recovery. Other files in that room continue syncing.
- **People** - grouped by what someone can actually reach (**Can edit**/**Can view** and whether it comes
  through a team), not by Friends versus Teams. Teams are listed below with their own **Manage**.
- **Activity** - the audit log. It is **not shown at all** unless you can read it: the server owner and team
  managers can, an ordinary member cannot.

A tab with something needing attention shows a count next to its name. Technical detail - the server address,
raw permissions, plugin suggestions, the folder overrides - lives behind **Connection details**, **Manage**, or
**Advanced** rather than on the default screen. Destructive actions sit inside those surfaces and confirm first.
Tabs are keyboard-navigable with arrow keys.

## Rooms, mounting, and access

The room's source is the folder in the *owner's* vault that it shares - the one real copy everyone else
reconciles against. In the room's **Manage** surface the owner sees it as **In your vault at …**, and everyone
else as **Shared from the owner's vault at …**. Each device then keeps its own working copy: the owner shares in
place (no second copy), while everyone else downloads the room into a folder under their root. Both the folder
name teammates see and the folder used on this computer can be changed under **Manage → Advanced**.

You can also rename or move a room's folder, or a folder it is in, inside Obsidian. The room follows it on this
computer, with a notice, and nothing changes for your teammates. Move it in Obsidian, not in Finder or Explorer:
to the plugin, a folder moved by another program looks like deleted files, and the deletion is shared. If Obsidian reports
that the room folder itself was removed, the plugin shows a warning.

A room needs a folder of its own. One that is mounted on the whole vault is paused at the next start, with a notice.

Keep the folders of two rooms apart. When a move in Obsidian makes room folders overlap, the plugin pauses the
affected rooms before syncing the moved files. Move the folders apart, then mount the rooms again. You can mount
overlapping folders when you own both rooms and intentionally share both folders in place.

When you forget a room or server, delete a room, or lose access to a room, its files stay on your computer.
If a teammate's room would mount over files that another room left behind, it gets a separate folder such as `Room 2`.
When you give a room another folder, files that were never shared stay in the old one, with a notice.
Mounting the same room again can reuse its remembered folder. Folder history starts with this update. If you
forgot a room or server in an older version, move its leftover folder before mounting a different room there.
When you mount a forgotten room in its old folder again, files that the room deleted meanwhile stay on your computer
only, with a notice. Edit such a file to share it again.

Access can be withdrawn at four granularities, all enforced by the relay:

- **One rule in one room** - the person keeps whatever else they were granted.
- **A team membership** - they keep access granted directly or via another team.
- **A whole user** - revokes their account and all their device tokens, closing their live sessions.
- **A single device** - for a lost or compromised machine, without touching that person's other devices.

**Blocked** denies every data permission for the selected path scope, including reading, writing, creating,
deleting and renaming. On upgrade, old deny rules containing exactly the former View-only permission set are
widened to this full block. Custom partial deny rules keep their explicit permissions.

Deleting a **room** removes it and its history from the server; files already downloaded to someone's vault stay
on their disk, only the sync tracking is dropped. Deleting a **team** removes its memberships and grants, not the
rooms themselves.

Revocation stops future access. It cannot delete copies that were already synced to someone's device.

**Rejoining** creates a fresh identity, and the relay's file list is always the source of truth: files it has
newer versions of are downloaded, files it has deleted are removed locally, files already in sync are left alone,
and local edits you never pushed are preserved as a timestamped conflict copy rather than discarded. The same
reconciliation runs on first mount, re-mount, and reconnect.

## How edits sync

By default, concurrent edits to the same file are **first save wins**: the device that saves second keeps its
version as a **local-only conflict copy** rather than losing it. The Rooms panel marks the room
**Needs a choice** and offers **Keep mine** / **Keep teammate's version**. The copy has the file's name with a label
behind it. A name that would become too long for the file system is shortened, with "…" and a
short code before the label. The code tells which file the copy belongs to.

Two things soften that for files which autosave constantly (a drawing plugin can save on every stroke): rapid
edits to one file are coalesced into a single push, and a room can be set to **Owner's version always wins**
instead of keeping both. The owner's edit then also wins over a teammate's version that arrives while it is being sent,
and that version is not kept as a copy anywhere.

**Deleting while offline.** If a teammate changed the file after you lost the connection, your delete is dropped: the
file comes back with their text, with a notice. If you edited a file that a teammate deleted, your version stays as a
conflict copy.

When both the plugin and relay support this check, deleting a live note checks for edits the relay accepted before
your device saw them. The note stays shared if its current text is new to your device. Upgrade an older relay before
deleting an empty live note for everyone.
If an older relay cannot verify a delete against both the note's history and live text, the delete stays queued
until the relay is upgraded.

If you renamed a live note, lost the connection before the relay answered and then deleted the note, a relay up to
version 0.3.0 may be unable to prove which note the delete is for. The delete waits, with a notice, until the relay can
confirm the note or report its deletion by identity. While it waits, a teammate's new note with the same name can stay
out of this device's vault.

**While Obsidian is closed.** Files that you put into a room's folder are shared at the next start. Files that you
delete are downloaded again, with a notice. A file with different content can reuse a name that the room already
deleted. When supported by the relay, the comparison uses the revision deleted on the relay even if this device
missed the last edit. To delete a file for everyone, delete it in Obsidian.

**When you may only view a room, or a folder in it, from now on**, edits that were not shared yet are kept as conflict
copies, and the files take the room's text. After a rename that you are not allowed to make, for example because you may
not delete files, the shared file downloads again under its old name, and your renamed one counts as a new file.
Moving a file between a folder you may edit and one you may only view leaves the shared file where it was, and it
downloads again. Your moved copy is shared as a new file only where you may edit.

Typing in a shared note you can only view stays local. Your local text is kept as a conflict copy
when a teammate's version takes its place.

**When the server is restored from an older backup**, a file goes back to the restored version the next time somebody
changes it. The newer text that a computer still has is kept there as a conflict copy.

An edit that could not be sent because the network failed or another program held the file is tried again by itself for
about five minutes, and then with the next connection.

If another program holds a live note when you unmount its room, text that was not shared yet is also kept as a conflict
copy, with a notice.

A new version of a file that another program keeps locked is tried again after 1, 2, 4 seconds and so on, up to every
17 minutes. A download that takes longer than ten seconds goes on by itself while the other files sync.

Latency: after you stop typing your edit is pushed within a fraction of a second, and the relay broadcasts it to
every mounted device immediately - there is no polling. A device that was offline reconnects on its own,
re-subscribes, and reconciles; you never need to add the room again. The panel's status chip tells you whether
you're actually live.

## CRDT sync (live editing for Markdown notes)

New rooms start with **Manage → Live editing** on, giving their Markdown notes real-time, character-level
merging. Existing rooms keep their previously saved value, and a manager can turn the setting on or off per
room. Two people typing in the same note merge deterministically instead of one edit becoming a conflict copy.

- **Markdown notes only, and not `.excalidraw.md`.** Every other file type in the room - including
  `*.excalidraw.md`, which stores a drawing as structured JSON inside a Markdown file - keeps using normal
  whole-file sync. Merging that JSON character by character could produce a drawing that no longer loads.
- **Turning it on or off is non-destructive.** Existing notes are seeded from their current content; disabling
  just returns to whole-file sync. Text written offline before the switch is sent in the new way.
- **Renames move the note**, keeping its content and history - even with the note open on both devices.
- **When two people rename the same note**, it keeps the name that reaches the relay first. If the other person also
  edited it offline, that text is shared as a note of its own under the name they chose.
- **Live documents have a 4 MiB encoded size limit.** Oversized updates stay local and show a notice. Other notes keep
  syncing, and a note that is over the limit already can still be made shorter. To share a longer text, split the note or
  turn live editing off for the room.
- **Creating or renaming a note while disconnected is not lost.** The intent is written to disk, survives an
  Obsidian restart, and is replayed once the connection is back - the note keeps its identity and history, and a
  dropped acknowledgement can never produce a duplicate. Replay needs the relay to be on 0.2.6 or newer; against
  an older relay the pending change stays queued and you get one notice saying the server must be upgraded.
  Relays up to 0.3.0 cannot check which note a rename means, so a rename made offline can wait there as well.
  If you delete a note while its rename is unanswered, the plugin can finish the delete when the server list identifies
  the note at the requested destination and the relay confirms the original rename receipt. If the note cannot be
  identified, the delete waits for a later snapshot or a relay upgrade.
- **A note deleted and made again under the same name is a new note**, unless its text is the same as before.
- **Two people creating a note at once get two notes.** Every new Obsidian note starts with the same default
  name, so the first to reach the relay keeps it and the other is filed under a name including its creator, with
  a notice explaining why. Their text is never merged together.
- **A name you type is never rewritten.** Renaming onto a name a teammate already used is refused with a notice
  so you can choose another.
- **One change that cannot go through does not hold up the others.** A note created in a folder you may not write to,
  for example, waits and is tried again on the next connection. You are told once per connection.
- **One change to a live note can be as large as the note itself.** Only the 4 MiB limit above applies.
- **Windows line breaks become plain ones** (`CRLF` to `LF`) in a live note when someone who may write opens it in the
  editor. Obsidian's editor counts a line break as one character, so typing would otherwise land in the wrong place.
- **Per-keystroke merging needs the note open in your editor.** A device with the room merely mounted still
  receives every change, a moment after the typing stops, or about every four seconds while somebody types on. The same
  goes for people who may only view the note.
- **Open notes show live cursors.** When authorized teammates have the same CRDT Markdown note open, each sees
  the other's caret and selection with their authenticated display name and a relay-assigned color, unique
  among live users in that room session and tuned to your theme.
  Presence disappears when the editor or session closes; it is note-scoped, not a room-wide online status.
  V1 deliberately has no participant bar.
- **Older plugin versions can read but not write** a note in this mode; they get a clear rejection rather than a
  silent conflict.
  Update every computer of the team. With 0.3.0 on one of them, a rename made there right after somebody else typed can
  still lose that text.
- **No new network surface** - it rides the same authenticated connection.

This is the newest part of the plugin. Keep backups for important content while it continues its soak period. See
[SECURITY.md](SECURITY.md) for its durability characteristics.

## Plugin capability model

A room can *recommend* companion plugins (Kanban, Tasks); the room's **Manage** surface shows whether they're
enabled locally.
Vault Rooms never grants permission to run someone else's plugin code.

## Known limitations

- No end-to-end encryption and no encrypted-at-rest database. The relay and authorized clients see plaintext.
- No cloud relay, NAT traversal, or mobile support. Desktop, one LAN.
- **Programs and scripts.** New rooms start with **Manage → Block programs and scripts** on: files that can run
  code when opened - programs and installers (`.exe`, `.msi`, `.pkg`, `.app` bundles, ...), scripts (`.bat`,
  `.ps1`, `.sh`, `.js`, `.py`, ...), shortcuts (`.lnk`, `.url`), disk images (`.iso`, `.dmg`), web pages (`.html`)
  and Office documents that can carry macros (`.docm`, `.xlsm`, legacy `.doc`/`.xls`/`.ppt`) - are not shared.
  They stay on the computer they were created on, with a notice; the relay refuses them for everyone, including
  the room owner. The built-in list is `EXECUTABLE_FILE_EXTENSIONS` in `packages/protocol/src/paths.ts`; a room
  manager can edit it per room under **Blocked file types** (add or remove extensions, or restore the built-in list).
  An edited list is the room's own and does not pick up extensions added to the built-in list later. Rooms created
  before this setting existed keep sharing every file type until a manager turns it on; turning it on hides such files
  already in the room (they stay stored on the relay) and turning it off shares them again. Once the plugin sees
  that sharing has resumed, it retries edits and deletes for previously shared files. Markdown inside an app bundle
  uses live editing when enabled. If the plugin lacks the cached document needed to merge a held edit, it saves
  the changed text as a conflict copy. In writable rooms, files created while blocked are picked up at the next
  mount. If a different file arrives at the same path first, the plugin keeps the local file as a conflict copy.
- Synced file types: every regular file in a room's folder, with one exception (below). Markdown, `.txt`,
  `.canvas`, `.json`, `.csv`, and `.excalidraw` sync as UTF-8 text; every other extension (images, PDFs, audio,
  video, Office documents, anything unlisted) syncs as binary. File and storage limits count real bytes. The bytes
  travel as they are when both the plugin and the relay support that, and as base64, which adds about 33% in
  transit, with an older one. A device predating this widening never sees a file outside the old whitelist at all.
- A file added while Obsidian was closed can be shared on startup under a name the room deleted if its content differs
  from the deleted revision. When the delete first arrives at startup, the plugin uses the file creation time to recognize
  a replacement and the relay's deleted revision hash to compare it. Edits to the original file, or changes without
  enough information to identify a replacement, may be kept in a local conflict copy.
- A new version of a binary file is written over the old one, after a check that nothing changed it. A save by another
  program in the instant between that check and the write is overwritten; Obsidian offers no way to rule it out.
- File identity uses Unicode NFC and case-insensitive keys on every platform; original spelling is retained.
  New names reject Windows device names, reserved punctuation, and trailing spaces/dots in any segment.
  Legacy names remain readable and can be repaired by the room owner. Multiple live legacy aliases are
  paused together until the owner renames one by stable file ID in room settings; no content is merged or chosen.
  Current plugins keep local copies and skip these paths. Older plugins cannot subscribe/list a room with
  visible collisions until repaired. Unicode folding follows JavaScript lowercase, which can differ from rare
  filesystem-specific equivalences; real Windows/macOS vault validation is still required before release.
  Ambiguous local tracking and pending offline CRDT structural operations remain paused after server repair;
  their local files and quarantined caches are retained, including across unmount, without blind replay.
  **Review paused files** explains which side needs repair: an owner repairs server names in **Manage**, while
  each device can rename an exact local file or folder to a distinct name. Ambiguous pending operations require
  explicit preservation and reload; their original intent is kept in recovery history. Do not delete recovery
  copies until you have checked their contents.
- A file classified as text must contain valid UTF-8. Other encodings are rejected with a visible sync error
  and retained locally, rather than decoded with damaged characters. Convert such files to UTF-8 before syncing.
- Plugin reload retains pending CRDT saves within the same Obsidian process and refuses recovery if those saves
  fail. Forced process termination can still lose edits that have not reached disk. After a relay restart,
  durable CRDT updates are materialized when a device subscribes; until then the whole-file copy may be older.
- Whole-file retention is latest-only. Superseded and deleted content is reference-checked and collected; a
  default 256 MiB stored-content ceiling prevents unbounded growth. Lowering the ceiling never blocks reads,
  deletes, cleanup, or a replacement that reduces usage. The physical SQLite file only returns freed pages to
  the filesystem after **Vault Rooms: Reclaim relay database space**; this is explicit because compaction briefly
  pauses writes and needs additional memory.
- Dotfiles and dotfolders (any path segment starting with `.`, e.g. `.env`, `.secrets/`) never sync, deliberately -
  sharing a room's folder shouldn't risk shipping a teammate's local secrets file. This is the same rule that
  already excludes the vault's own config folder and `.git`/`node_modules`.
- Revoking access, or deleting a room or team, cannot delete copies already synced to someone's device.
- Character-level co-editing and cursor presence only exist when a room has Live editing enabled, and only for
  Markdown notes other than `*.excalidraw.md`.
  Cursor presence is ephemeral: it appears only for authorized teammates who currently have the same note open,
  is not persisted, and does not provide a room-wide participant or online list.
- CRDT caveats: per-keystroke merging applies only to a note open in your editor; renaming a note that's open on
  another device makes that device lose editor focus, which Obsidian controls; and disabling CRDT for a room stops
  using its history without deleting it.
- Renames are a real move only for CRDT-enabled Markdown notes. Every other file type - including
  `*.excalidraw.md` - re-uploads on rename.
- Offline create/rename replay covers CRDT Markdown notes only. Other file types still reconcile the ordinary way
  on reconnect, which for a rename means a re-upload under the new name.
- Device tokens are kept in Obsidian's secret storage where available (Obsidian 1.11.4 and later), outside the
  vault folder but not encrypted by Vault Rooms. Without it they stay in the plugin's `data.json`. A lost device
  can be revoked on its own.
- Single-host topology: whoever hosts must stay running. If their machine sleeps, sync stops for everyone.
- No clustering, and not built for load-balancing - one process, one database. Fine for a small team editing
  occasionally, not for a write-heavy workload.
- If a host uses a raw IP and DHCP changes it, old invite links and saved endpoints go stale. Prefer a stable
  `.local` hostname that already resolves. Current pinned-TLS clients can press **Find server on LAN**; legacy
  HTTP or older clients must use **Update address** or a fresh invite. Recovery preserves the server identity,
  login, rooms, mounts, teams, friendships, and access.

## Troubleshooting

Start with **Connection details → Test connection** in the panel (or **Test** in Settings → Vault Rooms → Servers). It
checks the address, whether anything answers, whether it's a Vault Rooms server with the expected identity, and
whether this device's login still works - then names the step that failed.

- **A teammate can't reach the server:** on the host, open **Connection details** and confirm the line reads
  **LAN share: reachable from this device**. If it says **not a LAN address**, the address can't work for anyone else no matter what your own machine says - a loopback
  address like `127.0.0.1` always means "the computer that's asking", so it sends every teammate back to their
  own machine. Use this device's LAN address instead. A browser can't validate a pinned server, so it isn't a
  useful check either.
- **The host's IP changed:** do not recreate the server, rooms, teams, or friendships. Set the host's **Public URL
  override** to an existing stable `.local` hostname if possible and restart sharing. Existing IP and hostname
  settings are never rewritten automatically. On a current pinned-TLS client still trying the old IP, open
  **Connection details → Find server on LAN**; the three-second multicast/broadcast search runs only when pressed
  and saves an address only after the pinned server, user, and device identities match. Use **Update address** for legacy HTTP. Older
  plugin versions cannot rediscover a DHCP-changed IP and need the new address or a fresh invite. A fresh 0.2.7
  invite also matches the existing connection by `serverId` instead of creating another identity.
- **The invite link does nothing:** the plugin must already be installed and enabled on that device - the link
  can't install it.
- **Live editing isn't merging, or changes take seconds:** open the note and run **"Vault Rooms: Diagnose live
  editing (CRDT) for the active note"**. It names the missing content-sync link and also reports whether cursor
  transport is ready, whether this device published its cursor, and which remote names are visible. Most often
  Live editing is simply off for that room. Existing rooms keep their saved value; check **Manage → Live editing**
  and save the room settings.
- **A teammate's cursor isn't visible:** both devices need Vault Rooms 0.2.4 or newer, the same CRDT Markdown note
  open, the room mounted with live editing enabled, a live connection, and `file:read` access to that exact path.
  Cursor presence is intentionally absent when a note is only synced in the background.
- **A teammate's edits aren't showing up:** confirm both devices show **In your vault at …**, not
  **Not on this computer**. Only rooms added to the computer hold a live subscription.
- **"This server must be upgraded before offline Markdown creates or renames can replay safely":** you created or
  renamed a note while disconnected, and the relay is older than 0.2.6, so it cannot confirm the change exactly
  once. Nothing is lost - the pending change stays on disk and replays as soon as the host updates. Update the
  hosting device's plugin, or undo the rename and redo it while connected.
- **A teammate never sees a file I added (`.docx`, `.mp4`, a file with no extension):** they're on a build older
  than 0.2.6, which only understood a fixed list of file types. Rather than hand them content they'd write to disk
  incorrectly, the relay hides those paths from them entirely. Both devices need 0.2.6 or newer. Also check the
  file isn't a dotfile and isn't over the server's size limit.
- **Server identity mismatch:** the peer presented a different identity, so Vault Rooms stopped before sending
  credentials. Confirm the address; after a reinstall, get a fresh invite and verify its fingerprint with the
  owner through a channel you trust. There is deliberately no trust-anyway override.
- **"Invalid or expired credentials" on one server only:** that server's data was reset after your token was
  issued. Forget the stale entry in Settings → Vault Rooms → Servers, then join again.
- **Writes are denied:** check the access rules for that user or team and path pattern.
- **A room reports paused file names:** open **Rooms → Review paused files**. Server collisions require the
  room owner to rename the server files; local collisions can be repaired on this computer. Failed recovery
  stays paused and offers **Retry recovery**, preserving local work.

## Running the standalone relay in Docker

Use the standalone relay on a NAS or another always-on machine on your LAN. In
`docker-compose.yml`, set `PUBLIC_URL` to the HTTPS address clients will use to reach the host.
The default Compose configuration publishes port 8787 and uses a persistent, self-managed TLS identity.

```bash
docker compose up -d --build
docker compose ps vault-rooms-relay
docker compose logs vault-rooms-relay
```

The logs contain the one-time Bootstrap PIN. For a fresh relay, provision the first owner through
`POST /api/bootstrap` from a trusted administrative client that verifies the relay's TLS identity.
The request takes `displayName`, `deviceName` and the current `pin`. The Obsidian **Set up server**
action provisions its own embedded relay. Standalone bootstrap is a separate step.

Keep `ALLOW_REMOTE_BOOTSTRAP` at `false` for normal operation. If the initial bootstrap has to come
from another LAN machine, enable it only for that setup, then set it back to `false` and run
`docker compose up -d` to apply the change.

The named volume `vault-rooms-data` holds both SQLite and the TLS identity. Stop the relay before
taking a volume backup and keep that backup private. To upgrade, back up the volume, update the
checkout and run `docker compose up -d --build` again with the same volume.

## Installing the Obsidian plugin manually

Build with `pnpm build:plugin`, then copy root `manifest.json`, `main.js` and `styles.css` into
`<vault>/.obsidian/plugins/vault-rooms/` and reload Obsidian. Keep the three files from the same build.

## Release checklist

1. Update both manifests, every workspace package version and `versions.json` together. The version in preparation
   is **0.3.0**. See [owner recovery and blocked files](docs/superpowers/specs/2026-12-17-owner-recovery-and-blocked-files.md)
   for the changes and deploy notes.
2. Run `pnpm typecheck`, `pnpm test`, `pnpm build:plugin` and `pnpm audit --prod`. The build includes the bundle
   scan. Commit the regenerated root assets and verify that a rebuild leaves them unchanged.
3. Push `develop` and check its CI, then integrate into `main` and check that CI too. Branch CI validates
   metadata, typechecks, runs the full test suite and verifies the rebuilt assets on Ubuntu, macOS and
   Windows. Release publishing is handled by the tag workflow.
4. Complete Windows/macOS filesystem checks and two-device Obsidian smoke for sync/CRDT changes. Two vaults on
   one Mac are a useful local smoke, but do not prove the two-machine LAN or Windows behavior.
5. Only after the release gates pass, push an annotated tag matching the manifest version exactly, without a
   `v` prefix. `.github/workflows/release.yml` builds that tag and creates a **draft** GitHub release containing
   `main.js`, `manifest.json` and `styles.css`. Review the notes and assets before publishing.

## License

MIT - see [LICENSE](./LICENSE).
