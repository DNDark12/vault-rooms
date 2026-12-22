/**
 * A binary file whose accepted base64 is not the canonical text of its bytes: the last character carries
 * unused bits (`QR==` where an encoder writes `QQ==`). 0.3.0 hashed the text it received, so the relay's
 * recorded `sha256` differs from the one computed from the bytes. The hashes are literals on purpose: a
 * test must not derive the expected value with the code it checks.
 */
export const NONCANONICAL_BINARY = {
  /** The text a client sent, or an inline row from before blob storage still holds. */
  base64: "/wCAQR==",
  bytes: Uint8Array.from([0xff, 0x00, 0x80, 0x41]),
  /** What any encoder makes of `bytes`. */
  canonicalBase64: "/wCAQQ==",
  /** SHA-256 of `base64`: the version's recorded hash, which has to survive. */
  sha256: "36a843a9102a1c49e1707d91c037657e96583cd51546dbb6763e90a7d9090275",
  /** SHA-256 of `canonicalBase64`: what a device computes from the file on its disk. */
  canonicalSha256: "60d751cd36fa5bca3c6d62dd6c893587d5d5b7310ee3ed95d019bef368f5b482",
  /** SHA-256 of `bytes`: the blob key. */
  rawSha256: "b600fe4ff8c3ad2b50a235b441ddac056313063262356f1a008f4757b1d5f638"
} as const;
