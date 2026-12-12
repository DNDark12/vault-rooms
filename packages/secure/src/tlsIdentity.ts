import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { b64u, concatBytes, utf8 } from "./bytes.js";

/**
 * A device's TLS identity: an ECDSA P-256 key and a self-signed certificate. Trust doesn't come from the certificate
 * (no CA): the workspace record lists each device's certificate fingerprint, and peers pin exactly that.
 */
export interface TlsIdentity {
  keyPem: string;
  certPem: string;
  /** SHA-256 of the certificate DER, base64url: the value stored as DeviceRecord.tls. */
  fingerprint: string;
}

export function certificateFingerprint(der: Uint8Array): string {
  return b64u(new Uint8Array(createHash("sha256").update(der).digest()));
}

/** One DER element: its tag, its length, then its contents. */
function der(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const body = concatBytes(...parts);
  const n = body.length;
  if (n > 0xffff) throw new Error("certificate part too long");
  return concatBytes(Uint8Array.from(n < 0x80 ? [tag, n] : n < 0x100 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 0xff]), body);
}

const hex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const ECDSA_SHA256 = der(0x30, hex("06082a8648ce3d040302"));

/** RFC 5280: UTCTime through 2049, GeneralizedTime from 2050. */
function time(date: Date): Uint8Array {
  const text = date.toISOString().replace(/[-:T]|\.\d+/g, "");
  return date.getUTCFullYear() < 2050 ? der(0x17, utf8(text.slice(2))) : der(0x18, utf8(text));
}

/** The certificate names no one: anybody on the network can see it during the TLS handshake. */
export async function createTlsIdentity(now = new Date()): Promise<TlsIdentity> {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const notAfter = new Date(now);
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 30);
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) || 1; // a positive INTEGER, in its shortest form
  const name = der(0x30, der(0x31, der(0x30, hex("0603550403"), der(0x13, utf8("vault-rooms")))));
  const tbs = der(
    0x30,
    hex("a003020102"), // version 3
    der(0x02, serial),
    ECDSA_SHA256,
    name,
    // A day of slack for peers whose clocks run behind.
    der(0x30, time(new Date(now.getTime() - 86_400_000)), time(notAfter)),
    name,
    new Uint8Array(publicKey.export({ type: "spki", format: "der" })),
    der(
      0xa3,
      der(
        0x30,
        der(0x30, hex("0603551d0f0101ff"), der(0x04, hex("03020780"))), // key usage, critical: digital signature
        der(0x30, hex("0603551d25"), der(0x04, der(0x30, hex("06082b06010505070301"), hex("06082b06010505070302")))) // TLS server and client
      )
    )
  );
  const cert = new X509Certificate(der(0x30, tbs, ECDSA_SHA256, der(0x03, Uint8Array.of(0), new Uint8Array(sign("sha256", tbs, privateKey)))));
  return {
    keyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    certPem: cert.toString(),
    fingerprint: certificateFingerprint(new Uint8Array(cert.raw))
  };
}

export function fingerprintOfPem(certPem: string): string {
  return certificateFingerprint(new Uint8Array(new X509Certificate(certPem).raw));
}
