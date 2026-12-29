# Preserve room folders after forgetting a room

Forgetting a room, forgetting its relay, or deleting it from this device clears mount tracking while leaving the files
on disk. A member mounting a different room into the same folder could then share the previous room's files. The
existing mount check used the tracking that these actions removed.

Before dropping mount tracking, save the room ID and its actual vault-relative folder in the same local settings.
Keep entries for distinct folders previously used by the same room. A new saved relay connection can use a different
local connection ID, so reuse the old folder by room ID when there is no explicit mount choice. Check exact, ancestor,
and descendant paths using the existing portable folder comparison. With files in the way, mount a member's room
outside the remembered folder and show the chosen path. If the vault root or another shared folder prevents safe
automatic placement, leave the room unmounted and ask the member to choose a folder. Owners share their source
folder in place as before.

The settings change is additive. Existing data loads without a folder history, and earlier forget operations
cannot be inferred from files on disk. The relay and wire protocol require no changes.

Integration coverage uses the real plugin mount flow and a local in-memory relay. The cases cover all three ways to
clear tracking, persisted history across restart, nested folders, and remounting the same room with a different
saved connection ID.
