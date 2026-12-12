import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTlsIdentity, fingerprintOfPem } from "./tlsIdentity.js";

// Made by an earlier version, which used a certificate library: devices keep such certificates for life.
const EARLIER = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBXTCCAQOgAwIBAgIQBHxlP9MJEkfFdlUQcDfQmzAKBggqhkjOPQQDAjAWMRQw",
  "EgYDVQQDEwt2YXVsdC1yb29tczAgFw0yNjEyMTEyMDE2NDZaGA8yMDU2MTIxMjIw",
  "MTY0NlowFjEUMBIGA1UEAxMLdmF1bHQtcm9vbXMwWTATBgcqhkjOPQIBBggqhkjO",
  "PQMBBwNCAATV3ksDInRtRnE9czc5fnU8TSMWU24F170rzV2d2VFh25DYW8XdJThl",
  "/BVyNT2V5S/AIFFHushcOaO3ITOEaRGeozEwLzAOBgNVHQ8BAf8EBAMCB4AwHQYD",
  "VR0lBBYwFAYIKwYBBQUHAwEGCCsGAQUFBwMCMAoGCCqGSM49BAMCA0gAMEUCIH8G",
  "q6I9gqyUWqNYGFG4AJAKvcDisqKaoeQwatLrKPutAiEA+HMQJO/HYpCshfPFhugd",
  "Ku/sQuPEcJ4LxEXXXHKa7xs=",
  "-----END CERTIFICATE-----"
].join("\n");

const sha256 = (der: Uint8Array) => createHash("sha256").update(der).digest("base64url");

describe("TLS identity", () => {
  it("makes a self-signed certificate for its own key, valid from a day back for thirty years", async () => {
    for (const now of [new Date("2026-12-12T10:20:30Z"), new Date("2010-06-01T00:00:00Z")]) {
      const id = await createTlsIdentity(now);
      const cert = new X509Certificate(id.certPem);
      expect(cert.verify(cert.publicKey)).toBe(true);
      expect(cert.checkPrivateKey(createPrivateKey(id.keyPem))).toBe(true);
      expect(cert.subject).toBe("CN=vault-rooms");
      expect(cert.issuer).toBe("CN=vault-rooms");
      expect(new Date(cert.validFrom).getTime()).toBe(now.getTime() - 86_400_000);
      expect(new Date(cert.validTo).getUTCFullYear()).toBe(now.getUTCFullYear() + 30);
      expect(cert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1", "1.3.6.1.5.5.7.3.2"]);
      expect(cert.ca).toBe(false);
      expect(cert.publicKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
      expect(cert.serialNumber).toMatch(/^[0-7][0-9A-F]{31}$/);
      expect(id.fingerprint).toBe(sha256(cert.raw));
      expect(fingerprintOfPem(id.certPem)).toBe(id.fingerprint);
    }
  });

  it("keeps the fingerprint of a certificate an earlier version made", () => {
    const der = Buffer.from(EARLIER.split("\n").slice(1, -1).join(""), "base64");
    expect(fingerprintOfPem(EARLIER)).toBe(sha256(der));
    expect(fingerprintOfPem(EARLIER.replaceAll("\n", "\r\n"))).toBe(sha256(der));
  });

  it("refuses text that isn't a certificate", () => {
    expect(() => fingerprintOfPem("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----")).toThrow();
  });
});
