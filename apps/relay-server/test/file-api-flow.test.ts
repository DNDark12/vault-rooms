import { canonicalBase64Sha256, rawSha256 } from "@vault-rooms/protocol";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { RelayRepository } from "../src/db/repositories/relayRepository.js";
import { injectBootstrap } from "./bootstrapHelper.js";

async function setupFileFlow(maxFileBytes = 32) {
  const app = await createApp({
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    maxFileBytes
  });
  const owner = (await injectBootstrap(app, { displayName: "A", deviceName: "A laptop", teamName: "Demo" })).json();
  const invite = (
    await app.inject({
      method: "POST",
      url: `/api/teams/${owner.team.id}/invites`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { role: "member", expiresInMinutes: 60, maxUses: 1 }
    })
  ).json();
  const member = (
    await app.inject({
      method: "POST",
      url: "/api/join",
      payload: { inviteToken: invite.inviteToken, displayName: "B", deviceName: "B laptop" }
    })
  ).json();
  const room = (
    await app.inject({
      method: "POST",
      url: "/api/rooms",
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { name: "Projects Demo", type: "folder", sourcePath: "Projects/Demo", mountName: "Projects Demo", capabilities: [], crdtEnabled: false }
    })
  ).json().room;
  await app.inject({
    method: "POST",
    url: `/api/rooms/${room.id}/acl`,
    headers: { authorization: `Bearer ${owner.deviceToken}` },
    payload: { subjectType: "user", subjectId: member.user.id, effect: "allow", preset: "editor", pathPattern: "**/*" }
  });

  return { app, owner, member, room };
}

describe("file REST API", () => {
  it("applies the file-size limit to decoded binary bytes instead of base64 transport bytes", async () => {
    const { app, owner, room } = await setupFileFlow();
    const withinLimit = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "within-limit.bin", baseVersion: 0, content: Buffer.alloc(32, 1).toString("base64") }
    });
    expect(withinLimit.statusCode).toBe(200);

    const overLimit = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "over-limit.bin", baseVersion: 0, content: Buffer.alloc(33, 1).toString("base64") }
    });
    expect(overLimit.statusCode).toBe(413);
    expect(overLimit.json().error.code).toBe("FILE_TOO_LARGE");
    await app.close();
  });

  it("round-trips widened binary files only for clients that advertise support", async () => {
    const { app, owner, room } = await setupFileFlow();
    const created = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "attachment.docx", baseVersion: 0, content: "AQID" }
    });
    expect(created.statusCode).toBe(200);

    const legacyList = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files`,
      headers: { authorization: `Bearer ${owner.deviceToken}` }
    });
    expect(legacyList.json().files).not.toContainEqual(expect.objectContaining({ relativePath: "attachment.docx" }));

    const currentList = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files?capabilities=extendedBinarySync`,
      headers: { authorization: `Bearer ${owner.deviceToken}` }
    });
    expect(currentList.json().files).toContainEqual(expect.objectContaining({ relativePath: "attachment.docx" }));

    const legacyRead = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files/content?path=attachment.docx`,
      headers: { authorization: `Bearer ${owner.deviceToken}` }
    });
    expect(legacyRead.statusCode).toBe(404);

    const currentRead = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files/content?path=attachment.docx&capabilities=extendedBinarySync`,
      headers: { authorization: `Bearer ${owner.deviceToken}` }
    });
    expect(currentRead.json()).toMatchObject({ content: "AQID", contentEncoding: "base64" });

    const malformed = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "broken.docx", baseVersion: 0, content: "not base64!" }
    });
    expect(malformed.statusCode).toBe(422);
    expect(malformed.json().error.code).toBe("VALIDATION_ERROR");
    await app.close();
  });

  it("requires sync:push for REST writes and deletes in addition to file permissions", async () => {
    const { app, owner, member, room } = await setupFileFlow();
    const created = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "Board.md", baseVersion: 0, content: "original" }
    });
    expect(created.statusCode).toBe(200);
    const denied = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/acl`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: {
        subjectType: "user",
        subjectId: member.user.id,
        effect: "deny",
        permissions: ["sync:push"],
        pathPattern: "**/*"
      }
    });
    expect(denied.statusCode).toBe(200);

    const update = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${member.deviceToken}` },
      payload: { relativePath: "Board.md", baseVersion: 1, content: "forbidden update" }
    });
    expect(update.statusCode).toBe(403);
    expect(update.json().error.code).toBe("PERMISSION_DENIED");

    const remove = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/files/delete`,
      headers: { authorization: `Bearer ${member.deviceToken}` },
      payload: { relativePath: "Board.md", baseVersion: 1 }
    });
    expect(remove.statusCode).toBe(403);
    expect(remove.json().error.code).toBe("PERMISSION_DENIED");

    // The code stays the machine-readable signal; the message names the action, not the permission
    // identifier the policy engine evaluated.
    for (const denial of [update, remove]) {
      expect(denial.json().error.message).not.toMatch(/file:|room:|sync:/);
      expect(denial.json().error.message).toMatch(/don't have permission to \w/);
    }

    const readBack = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files/content?path=Board.md`,
      headers: { authorization: `Bearer ${owner.deviceToken}` }
    });
    expect(readBack.json()).toMatchObject({ version: 1, content: "original" });
    await app.close();
  });

  it("stores versions, detects conflicts, tombstones deletes, revives creates, and rejects unsafe writes", async () => {
    const { app, owner, member, room } = await setupFileFlow();

    const created = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "Board.md", baseVersion: 0, content: "# Board\n" }
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ ok: true, relativePath: "Board.md", version: 1 });

    const existing = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "Board.md", baseVersion: 0, content: "# Board again\n" }
    });
    expect(existing.statusCode).toBe(409);
    expect(existing.json().error).toMatchObject({ code: "FILE_EXISTS", details: { serverVersion: 1 } });

    const readByB = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files/content?path=Board.md`,
      headers: { authorization: `Bearer ${member.deviceToken}` }
    });
    expect(readByB.statusCode).toBe(200);
    expect(readByB.json()).toMatchObject({ relativePath: "Board.md", version: 1, content: "# Board\n" });

    const updatedByB = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${member.deviceToken}` },
      payload: { relativePath: "Board.md", baseVersion: 1, content: "# Board\n- Card\n" }
    });
    expect(updatedByB.statusCode).toBe(200);
    expect(updatedByB.json()).toMatchObject({ version: 2 });

    const stale = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${member.deviceToken}` },
      payload: { relativePath: "Board.md", baseVersion: 1, content: "# Stale\n" }
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({ code: "VERSION_CONFLICT", details: { serverVersion: 2, serverContent: "# Board\n- Card\n" } });

    const deleted = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/files/delete`,
      headers: { authorization: `Bearer ${member.deviceToken}` },
      payload: { relativePath: "Board.md", baseVersion: 2 }
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({ ok: true, version: 3 });

    const list = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files`,
      headers: { authorization: `Bearer ${member.deviceToken}` }
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().files).toEqual([expect.objectContaining({ relativePath: "Board.md", version: 3, deleted: true })]);

    const tombstoneRead = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files/content?path=Board.md`,
      headers: { authorization: `Bearer ${member.deviceToken}` }
    });
    expect(tombstoneRead.statusCode).toBe(404);
    expect(tombstoneRead.json().error.code).toBe("FILE_DELETED");

    const revived = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "Board.md", baseVersion: 0, content: "# Revived\n" }
    });
    expect(revived.statusCode).toBe(200);
    expect(revived.json()).toMatchObject({ version: 4 });

    const unsafe = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "../secret.md", baseVersion: 0, content: "no" }
    });
    expect(unsafe.statusCode).toBe(422);
    expect(unsafe.json().error.code).toBe("INVALID_PATH");

    const oversized = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "Big.md", baseVersion: 0, content: "x".repeat(33) }
    });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json().error.code).toBe("FILE_TOO_LARGE");
    // The message crosses the wire into an Obsidian Notice, so it states the actual limit rather than
    // naming the env var that configures it.
    expect(oversized.json().error.message).toContain("limit 32 bytes");
    expect(oversized.json().error.message).not.toContain("MAX_FILE_BYTES");
  });

  it("lets the owner's writes win on conflict when the room's conflictPolicy is owner_wins", async () => {
    const { app, owner, member, room } = await setupFileFlow();

    await app.inject({
      method: "PATCH",
      url: `/api/rooms/${room.id}`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { name: room.name, type: room.type, sourcePath: room.sourcePath, mountName: room.mountName, conflictPolicy: "owner_wins", capabilities: [] }
    });

    const created = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "Drawing.excalidraw", baseVersion: 0, content: "v1" }
    });
    expect(created.json()).toMatchObject({ version: 1 });

    // Member races ahead first (normal conflict rules still apply to non-owners).
    const memberWrite = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${member.deviceToken}` },
      payload: { relativePath: "Drawing.excalidraw", baseVersion: 1, content: "member edit" }
    });
    expect(memberWrite.json()).toMatchObject({ version: 2 });

    // Owner's push still thinks the base version is 1 (stale) - with keep_both this would 409.
    const ownerWrite = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "Drawing.excalidraw", baseVersion: 1, content: "owner edit" }
    });
    expect(ownerWrite.statusCode).toBe(200);
    expect(ownerWrite.json()).toMatchObject({ version: 3 });

    const readBack = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files/content?path=Drawing.excalidraw`,
      headers: { authorization: `Bearer ${owner.deviceToken}` }
    });
    expect(readBack.json()).toMatchObject({ version: 3, content: "owner edit" });

    // A stale non-owner write is still rejected even under owner_wins.
    const memberStale = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${member.deviceToken}` },
      payload: { relativePath: "Drawing.excalidraw", baseVersion: 2, content: "stale member edit" }
    });
    expect(memberStale.statusCode).toBe(409);
    expect(memberStale.json().error.code).toBe("VERSION_CONFLICT");
  });
});

describe("storage quota concurrency over the real standalone Fastify runtime (re-review fix)", () => {
  it("cannot be crossed by two real concurrent PUT requests dispatched through Fastify, not just two sequential repository calls", async () => {
    const app = await createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787", maxStoredContentBytes: 30 });
    const owner = (await injectBootstrap(app, { displayName: "A", deviceName: "A laptop", teamName: "Demo" })).json();
    const room = (
      await app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: { authorization: `Bearer ${owner.deviceToken}` },
        payload: { name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", capabilities: [], crdtEnabled: false }
      })
    ).json().room;

    // Both requests go through Fastify's actual async dispatch (routing, hooks, JSON parsing) before
    // either reaches the synchronous repository transaction - real concurrency at the HTTP layer, not
    // just two calls into the same synchronous function.
    const [responseA, responseB] = await Promise.all([
      app.inject({
        method: "PUT",
        url: `/api/rooms/${room.id}/files/content`,
        headers: { authorization: `Bearer ${owner.deviceToken}` },
        payload: { relativePath: "a.md", baseVersion: 0, content: "0".repeat(20) }
      }),
      app.inject({
        method: "PUT",
        url: `/api/rooms/${room.id}/files/content`,
        headers: { authorization: `Bearer ${owner.deviceToken}` },
        payload: { relativePath: "b.md", baseVersion: 0, content: "1".repeat(20) }
      })
    ]);

    expect([responseA.statusCode, responseB.statusCode].sort()).toEqual([200, 413]);
    const rejected = responseA.statusCode === 413 ? responseA : responseB;
    expect(rejected.json().error.code).toBe("STORAGE_QUOTA_EXCEEDED");

    const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;
    expect(repo.getStorageUsageBytes()).toBe(20); // the 30-byte ceiling was never crossed
    await app.close();
  });
});

describe("0.2.6 client compatibility over the real REST path (gate 10, re-review fix)", () => {
  it("serves identical hash/content/version after backfill and orphan sweep run, invisibly to a plain REST read", async () => {
    const app = await createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787" });
    const owner = (await injectBootstrap(app, { displayName: "A", deviceName: "A laptop", teamName: "Demo" })).json();
    const room = (
      await app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: { authorization: `Bearer ${owner.deviceToken}` },
        payload: { name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", capabilities: [], crdtEnabled: false }
      })
    ).json().room;

    const write = await app.inject({
      method: "PUT",
      url: `/api/rooms/${room.id}/files/content`,
      headers: { authorization: `Bearer ${owner.deviceToken}` },
      payload: { relativePath: "notes.md", baseVersion: 0, content: "hello from a 0.2.6 client" }
    });
    expect(write.statusCode).toBe(200);
    const { version: expectedVersion, sha256: expectedSha256 } = write.json();

    // A plain REST read, exactly what a 0.2.6 client (no extendedBinarySync, no knowledge that
    // retention/backfill/sweep even exist) does.
    const before = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files/content?path=notes.md`,
      headers: { authorization: `Bearer ${owner.deviceToken}` }
    });
    expect(before.json()).toMatchObject({ version: expectedVersion, sha256: expectedSha256, content: "hello from a 0.2.6 client" });

    // Run the same maintenance a real startup schedules (backfill to completion, then orphan sweep),
    // directly against the app's live repository - there is no HTTP surface for this on purpose.
    const repo = (app as unknown as { testRepo: RelayRepository }).testRepo;
    let done = false;
    while (!done) {
      done = repo.backfillStorageBatch(50).done;
    }
    repo.sweepOrphanedBlobsBatch(50);

    const after = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files/content?path=notes.md`,
      headers: { authorization: `Bearer ${owner.deviceToken}` }
    });
    expect(after.json()).toEqual(before.json());
    expect(after.json()).toMatchObject({ version: expectedVersion, sha256: expectedSha256, content: "hello from a 0.2.6 client" });

    // No conflict-copy-shaped extra file was fabricated as a side effect of maintenance.
    const list = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}/files`,
      headers: { authorization: `Bearer ${owner.deviceToken}` }
    });
    expect(list.json().files.map((file: { relativePath: string }) => file.relativePath)).toEqual(["notes.md"]);
    await app.close();
  });
});

describe("revision-bound raw binary HTTP", () => {
  const octet = { "content-type": "application/octet-stream" };
  const rawUrl = (roomId: string, path: string, query = "") => `/api/rooms/${roomId}/files/raw?path=${encodeURIComponent(path)}${query}`;

  it("advertises rawBinarySyncV1 on the file list", async () => {
    const { app, owner, room } = await setupFileFlow();
    const list = await app.inject({ method: "GET", url: `/api/rooms/${room.id}/files?capabilities=extendedBinarySync`, headers: { authorization: `Bearer ${owner.deviceToken}` } });
    expect(list.json().capabilities).toEqual({ rawBinarySyncV1: true });
    await app.close();
  });

  it("returns the exact revision with digest headers and refuses a stale ifVersion", async () => {
    const { app, owner, room } = await setupFileFlow();
    const headers = { authorization: `Bearer ${owner.deviceToken}` };
    const bytes = Buffer.from([0, 1, 2, 250, 255]);
    const put = await app.inject({ method: "PUT", url: rawUrl(room.id, "a.bin", "&baseVersion=0"), headers: { ...headers, ...octet }, payload: bytes });
    expect(put.statusCode).toBe(200);

    const list = await app.inject({ method: "GET", url: `/api/rooms/${room.id}/files?capabilities=extendedBinarySync`, headers });
    const listed = list.json().files.find((file: { relativePath: string }) => file.relativePath === "a.bin");
    const get = await app.inject({ method: "GET", url: rawUrl(room.id, "a.bin", "&ifVersion=1"), headers });
    expect(get.statusCode).toBe(200);
    expect(new Uint8Array(get.rawPayload)).toEqual(new Uint8Array(bytes));
    expect(get.headers["x-vault-rooms-version"]).toBe("1");
    expect(get.headers["x-vault-rooms-sha256"]).toBe(listed.sha256);
    expect(get.headers["x-vault-rooms-raw-sha256"]).toBe(rawSha256(new Uint8Array(bytes)));

    const stale = await app.inject({ method: "GET", url: rawUrl(room.id, "a.bin", "&ifVersion=7"), headers });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({ code: "VERSION_CONFLICT", details: { serverVersion: 1, serverSha256: listed.sha256 } });
    expect(stale.headers["x-vault-rooms-version"]).toBeUndefined();

    const unbound = await app.inject({ method: "GET", url: rawUrl(room.id, "a.bin"), headers });
    expect(unbound.statusCode).toBe(200);
    expect(unbound.headers["x-vault-rooms-raw-sha256"]).toBe(rawSha256(new Uint8Array(bytes)));
    await app.close();
  });

  it("answers a reader without file:read with the existing 403 and no bytes or headers", async () => {
    const { app, owner, room } = await setupFileFlow();
    const headers = { authorization: `Bearer ${owner.deviceToken}` };
    await app.inject({ method: "PUT", url: rawUrl(room.id, "a.bin", "&baseVersion=0"), headers: { ...headers, ...octet }, payload: Buffer.from([1]) });
    const invite = (await app.inject({ method: "POST", url: `/api/teams/${owner.team.id}/invites`, headers, payload: { role: "member", expiresInMinutes: 60, maxUses: 1 } })).json();
    const outsider = (await app.inject({ method: "POST", url: "/api/join", payload: { inviteToken: invite.inviteToken, displayName: "C", deviceName: "C laptop" } })).json();
    const denied = await app.inject({ method: "GET", url: rawUrl(room.id, "a.bin", "&ifVersion=1"), headers: { authorization: `Bearer ${outsider.deviceToken}` } });
    expect(denied.statusCode).toBe(403);
    expect(denied.headers["x-vault-rooms-version"]).toBeUndefined();
    expect(denied.headers["x-vault-rooms-raw-sha256"]).toBeUndefined();
    expect(denied.json().error.details).toBeUndefined();
    await app.close();
  });

  it("syncs an empty binary file over raw PUT", async () => {
    const { app, owner, room } = await setupFileFlow();
    const headers = { authorization: `Bearer ${owner.deviceToken}` };
    const put = await app.inject({ method: "PUT", url: rawUrl(room.id, "empty.bin", "&baseVersion=0"), headers: { ...headers, ...octet }, payload: Buffer.alloc(0) });
    expect(put.statusCode).toBe(200);
    expect(put.json().sha256).toBe(canonicalBase64Sha256(new Uint8Array()));
    const get = await app.inject({ method: "GET", url: rawUrl(room.id, "empty.bin", "&ifVersion=1"), headers });
    expect(get.statusCode).toBe(200);
    expect(get.rawPayload.byteLength).toBe(0);
    expect(get.headers["x-vault-rooms-sha256"]).toBe(canonicalBase64Sha256(new Uint8Array()));
    await app.close();
  });

  it("accepts a 5 MiB raw PUT and refuses one byte more with nothing stored", { timeout: 30_000 }, async () => {
    const { app, owner, room } = await setupFileFlow(5 * 1024 * 1024);
    const headers = { authorization: `Bearer ${owner.deviceToken}`, ...octet };
    const ok = await app.inject({ method: "PUT", url: rawUrl(room.id, "big.bin", "&baseVersion=0"), headers, payload: Buffer.alloc(5_242_880, 7) });
    expect(ok.statusCode).toBe(200);
    const tooBig = await app.inject({ method: "PUT", url: rawUrl(room.id, "bigger.bin", "&baseVersion=0"), headers, payload: Buffer.alloc(5_242_881, 7) });
    expect(tooBig.statusCode).toBe(413);
    expect(tooBig.json().error.code).toBe("FILE_TOO_LARGE");
    const list = await app.inject({ method: "GET", url: `/api/rooms/${room.id}/files?capabilities=extendedBinarySync`, headers: { authorization: `Bearer ${owner.deviceToken}` } });
    expect(list.json().files.map((file: { relativePath: string }) => file.relativePath)).toEqual(["big.bin"]);
    await app.close();
  });

  it("reports a stale raw PUT conflict with metadata only", async () => {
    const { app, owner, room } = await setupFileFlow();
    const headers = { authorization: `Bearer ${owner.deviceToken}`, ...octet };
    await app.inject({ method: "PUT", url: rawUrl(room.id, "c.bin", "&baseVersion=0"), headers, payload: Buffer.from([1, 2, 3]) });
    await app.inject({ method: "PUT", url: rawUrl(room.id, "c.bin", "&baseVersion=1"), headers, payload: Buffer.from([4, 5, 6]) });
    const stale = await app.inject({ method: "PUT", url: rawUrl(room.id, "c.bin", "&baseVersion=1"), headers, payload: Buffer.from([9]) });
    expect(stale.statusCode).toBe(409);
    const details = stale.json().error.details;
    expect(details).toMatchObject({ serverVersion: 2, serverSha256: canonicalBase64Sha256(new Uint8Array([4, 5, 6])) });
    expect(details.serverContent).toBeUndefined();
    await app.close();
  });

  it("stores the same version metadata for raw and JSON PUT of the same bytes", async () => {
    const { app, owner, room } = await setupFileFlow();
    const auth = { authorization: `Bearer ${owner.deviceToken}` };
    const bytes = Buffer.from([5, 4, 3, 2, 1, 0]);
    const raw = await app.inject({ method: "PUT", url: rawUrl(room.id, "r.bin", "&baseVersion=0"), headers: { ...auth, ...octet }, payload: bytes });
    const json = await app.inject({ method: "PUT", url: `/api/rooms/${room.id}/files/content`, headers: auth, payload: { relativePath: "j.bin", baseVersion: 0, content: bytes.toString("base64") } });
    expect(raw.statusCode).toBe(200);
    expect(json.statusCode).toBe(200);
    expect(raw.json()).toMatchObject({ ok: true, version: json.json().version, sha256: json.json().sha256 });
    await app.close();
  });

  it("gives raw and JSON PUT the same codes for blocked types, path collisions and denied roles", async () => {
    const { app, owner, room } = await setupFileFlow();
    const auth = { authorization: `Bearer ${owner.deviceToken}` };
    const bytes = Buffer.from([1, 2, 3]);
    const both = async (path: string, token = owner.deviceToken, baseVersion = 0) => {
      const headers = { authorization: `Bearer ${token}` };
      const raw = await app.inject({ method: "PUT", url: rawUrl(room.id, path, `&baseVersion=${baseVersion}`), headers: { ...headers, ...octet }, payload: bytes });
      const json = await app.inject({ method: "PUT", url: `/api/rooms/${room.id}/files/content`, headers, payload: { relativePath: path, baseVersion, content: bytes.toString("base64") } });
      return [raw.statusCode === 200 ? "ok" : raw.json().error.code, json.statusCode === 200 ? "ok" : json.json().error.code, raw.statusCode, json.statusCode];
    };
    const blocked = await both("run.exe");
    expect(blocked[0]).toBe(blocked[1]);
    expect(blocked[0]).not.toBe("ok");
    expect(blocked[2]).toBe(blocked[3]);

    await app.inject({ method: "PUT", url: rawUrl(room.id, "Case.bin", "&baseVersion=0"), headers: { ...auth, ...octet }, payload: bytes });
    const collision = await both("case.bin");
    expect(collision[0]).toBe(collision[1]);
    expect(collision[0]).not.toBe("ok");
    expect(collision[2]).toBe(collision[3]);

    const invite = (await app.inject({ method: "POST", url: `/api/rooms/${room.id}/invites`, headers: auth, payload: { preset: "reader" } })).json();
    const reader = (await app.inject({ method: "POST", url: "/api/join", payload: { inviteToken: invite.inviteToken, displayName: "R", deviceName: "R laptop" } })).json();
    const denied = await both("denied.bin", reader.deviceToken, 1);
    expect(denied[0]).toBe(denied[1]);
    expect(denied[2]).toBe(403);
    expect(denied[3]).toBe(403);
    await app.close();
  });

  it("denies raw GET to a member whose ACL removes file:read on the path, with no bytes or headers", async () => {
    const { app, owner, member, room } = await setupFileFlow();
    const ownerHeaders = { authorization: `Bearer ${owner.deviceToken}` };
    await app.inject({ method: "PUT", url: rawUrl(room.id, "secret/a.bin", "&baseVersion=0"), headers: { ...ownerHeaders, ...octet }, payload: Buffer.from([1, 2, 3]) });
    await app.inject({ method: "POST", url: `/api/rooms/${room.id}/acl`, headers: ownerHeaders, payload: { subjectType: "user", subjectId: member.user.id, effect: "deny", permissions: ["file:read"], pathPattern: "secret/**" } });
    const denied = await app.inject({ method: "GET", url: rawUrl(room.id, "secret/a.bin", "&ifVersion=1"), headers: { authorization: `Bearer ${member.deviceToken}` } });
    expect(denied.statusCode).toBe(403);
    expect(Object.keys(denied.headers).filter(name => name.startsWith("x-vault-rooms-"))).toEqual([]);
    expect(denied.json().error.details).toBeUndefined();
    expect(denied.headers["content-type"]).toContain("application/json");
    await app.close();
  });

  it("reveals no server metadata on a raw PUT conflict for a writer who cannot read the path", async () => {
    const { app, owner, member, room } = await setupFileFlow();
    const ownerHeaders = { authorization: `Bearer ${owner.deviceToken}`, ...octet };
    await app.inject({ method: "PUT", url: rawUrl(room.id, "secret/b.bin", "&baseVersion=0"), headers: ownerHeaders, payload: Buffer.from([1]) });
    await app.inject({ method: "PUT", url: rawUrl(room.id, "secret/b.bin", "&baseVersion=1"), headers: ownerHeaders, payload: Buffer.from([2]) });
    await app.inject({ method: "POST", url: `/api/rooms/${room.id}/acl`, headers: { authorization: `Bearer ${owner.deviceToken}` }, payload: { subjectType: "user", subjectId: member.user.id, effect: "deny", permissions: ["file:read"], pathPattern: "secret/**" } });
    const stale = await app.inject({ method: "PUT", url: rawUrl(room.id, "secret/b.bin", "&baseVersion=1"), headers: { authorization: `Bearer ${member.deviceToken}`, ...octet }, payload: Buffer.from([9]) });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("VERSION_CONFLICT");
    const details = stale.json().error.details ?? {};
    expect(details.serverVersion).toBeUndefined();
    expect(details.serverSha256).toBeUndefined();
    expect(details.serverContent).toBeUndefined();
    await app.close();
  });

  it.each(["-1", "1.5", "abc"])("rejects malformed ifVersion %s on raw GET with 422 VALIDATION_ERROR", async (value) => {
    const { app, owner, room } = await setupFileFlow();
    const headers = { authorization: `Bearer ${owner.deviceToken}` };
    await app.inject({ method: "PUT", url: rawUrl(room.id, "a.bin", "&baseVersion=0"), headers: { ...headers, ...octet }, payload: Buffer.from([1]) });
    const res = await app.inject({ method: "GET", url: rawUrl(room.id, "a.bin", `&ifVersion=${value}`), headers });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    await app.close();
  });
});
