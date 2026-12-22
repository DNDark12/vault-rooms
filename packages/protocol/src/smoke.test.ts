import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AppError,
  createInviteAcceptanceProof,
  createId,
  PRODUCT_NAME,
  PRODUCT_VERSION,
  type IdentityRotationRecord,
  type ListFilesResponse,
  type RawFileFrameMetadata,
  type SyncClientMessage,
  type SyncServerMessage,
  type SecurityUpgradeInfo,
  verifyInviteAcceptanceProof
} from "./index.js";

describe("protocol metadata", () => {
  it("reports the product name and the version of this package", () => {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(PRODUCT_NAME).toBe("vault-rooms");
    expect(PRODUCT_VERSION).toBe(version);
  });

  it("exposes the TLS security protocol contract", () => {
    const upgradeInfo: SecurityUpgradeInfo = {
      httpsUrl: "https://127.0.0.1:8788",
      wssUrl: "wss://127.0.0.1:8788/sync",
      serverId: "srv_test",
      tlsName: "srv-test.vault-rooms.internal",
      identitySpkiSha256: "identity-pin",
      identityCertificateDer: "identity-cert",
      migrationMode: "non_strict"
    };
    const rotation: IdentityRotationRecord = {
      rotationId: "rot_test",
      serverId: upgradeInfo.serverId,
      oldIdentitySpkiSha256: "old-pin",
      newIdentitySpkiSha256: "new-pin",
      newIdentityCertificateDer: "new-cert",
      createdAt: "2026-07-13T00:00:00.000Z",
      notBefore: "2026-07-13T00:00:00.000Z",
      notAfter: "2026-07-14T00:00:00.000Z",
      signatureAlgorithm: "ecdsa-p256-sha256",
      canonicalPayload: "{}",
      signatureByOldIdentity: "signature"
    };

    expect(upgradeInfo.migrationMode).toBe("non_strict");
    expect(rotation.rotationId).toBe("rot_test");
    expect(createId("srv")).toMatch(/^srv_/);
    expect(new AppError("TLS_REQUIRED", "x", 426).code).toBe("TLS_REQUIRED");
  });

  it("binds strict invite acceptance proof to the exact invite and pinned identity", () => {
    const binding = {
      deviceId: "dev_1",
      serverId: "srv_1",
      inviteToken: "tr_inv_one",
      identitySpkiSha256: "sha256:identity-one"
    };
    const proof = createInviteAcceptanceProof("tr_dev_secret", binding);

    expect(verifyInviteAcceptanceProof("tr_dev_secret", proof, binding)).toBe(true);
    expect(verifyInviteAcceptanceProof("tr_dev_secret", proof, { ...binding, inviteToken: "tr_inv_other" })).toBe(false);
    expect(verifyInviteAcceptanceProof("tr_dev_secret", proof, { ...binding, identitySpkiSha256: "sha256:attacker" })).toBe(false);
  });

  it("types the Phase C negotiation and notice", () => {
    const hello: SyncClientMessage = {
      type: "hello",
      requestId: "req_1",
      token: "tok",
      client: { kind: "obsidian-plugin", version: "0.4.0", deviceName: "test" },
      capabilities: { rawBinarySyncV1: true },
      rawBinaryMaxPayloadBytes: 1
    };
    const helloOk: SyncServerMessage = {
      type: "hello_ok",
      requestId: "req_1",
      userId: "usr_1",
      deviceId: "dev_1",
      capabilities: { rawBinarySyncV1: true, maxFileBytes: 5_242_880 }
    };
    const metadata: RawFileFrameMetadata = {
      type: "remote_file_change",
      roomId: "room_1",
      relativePath: "a.png",
      version: 2,
      sha256: "a".repeat(64),
      rawSha256: "b".repeat(64),
      byteLength: 10,
      updatedBy: { userId: "usr_1", displayName: "User" },
      updatedAt: "2026-12-21T00:00:00.000Z"
    };
    const { type: _type, ...rest } = metadata;
    const available: SyncServerMessage = { ...rest, type: "remote_file_available" };
    const listing: ListFilesResponse = { files: [{ relativePath: "a.png", version: 2, sha256: "a".repeat(64), deleted: false }], capabilities: { rawBinarySyncV1: true } };
    for (const value of [hello, helloOk, available, listing]) {
      expect(JSON.parse(JSON.stringify(value))).toEqual(value);
    }
  });
});
