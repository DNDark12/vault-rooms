import { canonicalBase64Sha256, type ListFilesResponse } from "@vault-rooms/protocol";
import { RawVersionConflictError, type RawRevisionRead } from "../src/apiClient.js";
import { RawBinaryCapability } from "../src/rawBinaryCapability.js";
import type { RelayFileApi, RemoteFileContent } from "../src/syncClient.js";

type WriteAck = { ok: true; relativePath: string; version: number; sha256: string };

function relayError(code: string, details: Record<string, unknown> = {}): Error & { code: string } {
  return Object.assign(new Error(code), { code, ...details });
}

/**
 * One set of binary files served over both HTTP encodings, so a test can compare their outcomes against
 * the same server state. With `phaseC` off it answers like a 0.3.0 relay: no list capability, a raw GET
 * without the digest header, and the same raw PUT.
 */
export class FakeBinaryRelay implements RelayFileApi {
  readonly capability = new RawBinaryCapability("server_1");
  readonly files = new Map<string, { version: number; bytes: Uint8Array; deleted?: boolean }>();
  /** Every request in order, such as `PUT raw photo.png@1`. */
  readonly calls: string[] = [];
  phaseC = true;
  canRead = true;
  /** Runs while a request is in flight, before the relay answers it. */
  onRequest: (call: string) => void | Promise<void> = () => undefined;

  readonly rawBinary = {
    capability: this.capability,
    readFileRawRevision: (_roomId: string, relativePath: string, ifVersion: number) => this.readRaw(relativePath, ifVersion),
    writeFileRawBytes: (_roomId: string, relativePath: string, baseVersion: number, bytes: Uint8Array) =>
      this.write("raw", relativePath, baseVersion, bytes),
    listFiles: () => this.listFiles()
  };

  put(relativePath: string, version: number, bytes: Uint8Array): void {
    this.files.set(relativePath, { version, bytes });
  }

  /** Turns raw HTTP on the way a file list from a Phase C relay does. */
  enableRaw(): number {
    const generation = this.capability.generation();
    this.capability.setFromList(generation, { files: [], capabilities: { rawBinarySyncV1: true } });
    return generation;
  }

  entry(relativePath: string): { relativePath: string; version: number; sha256: string } {
    const file = this.files.get(relativePath)!;
    return { relativePath, version: file.version, sha256: canonicalBase64Sha256(file.bytes) };
  }

  async listFiles(): Promise<ListFilesResponse> {
    const generation = this.capability.generation();
    const response: ListFilesResponse = {
      ...(this.phaseC ? { capabilities: { rawBinarySyncV1: true } } : {}),
      files: [...this.files].map(([path, file]) => ({ ...this.entry(path), deleted: Boolean(file.deleted) }))
    };
    await this.request("LIST");
    this.capability.setFromList(generation, response);
    return response;
  }

  async readFile(_roomId: string, relativePath: string): Promise<RemoteFileContent> {
    await this.request(`GET base64 ${relativePath}`);
    const file = this.readable(relativePath);
    return { ...this.entry(relativePath), content: Buffer.from(file.bytes).toString("base64"), contentEncoding: "base64" };
  }

  async writeFile(_roomId: string, relativePath: string, baseVersion: number, content: string): Promise<WriteAck> {
    return this.write("base64", relativePath, baseVersion, Buffer.from(content, "base64"));
  }

  async deleteFile(): Promise<{ ok: true; relativePath: string; version: number }> {
    throw new Error("not used in these tests");
  }

  private async request(call: string): Promise<void> {
    this.calls.push(call);
    await this.onRequest(call);
  }

  private readable(relativePath: string): { version: number; bytes: Uint8Array } {
    if (!this.canRead) throw relayError("PERMISSION_DENIED");
    const file = this.files.get(relativePath);
    if (!file) throw relayError("NOT_FOUND");
    if (file.deleted) throw relayError("FILE_DELETED");
    return file;
  }

  private async readRaw(relativePath: string, ifVersion: number): Promise<RawRevisionRead> {
    await this.request(`GET raw ${relativePath}@${ifVersion}`);
    const file = this.readable(relativePath);
    if (!this.phaseC) return { kind: "not_phase_c" };
    const { sha256 } = this.entry(relativePath);
    if (file.version !== ifVersion) return { kind: "conflict", serverVersion: file.version, serverSha256: sha256 };
    return { kind: "ok", bytes: file.bytes, version: file.version, sha256, rawSha256: "unused" };
  }

  private async write(encoding: "raw" | "base64", relativePath: string, baseVersion: number, bytes: Uint8Array): Promise<WriteAck> {
    await this.request(`PUT ${encoding} ${relativePath}@${baseVersion}`);
    const file = this.files.get(relativePath);
    if (file?.deleted && baseVersion !== 0) throw relayError("FILE_DELETED");
    if (file && !file.deleted && baseVersion === 0) throw relayError("FILE_EXISTS", { serverVersion: file.version });
    if (file && !file.deleted && file.version !== baseVersion) {
      const { sha256 } = this.entry(relativePath);
      if (encoding === "raw") {
        throw new RawVersionConflictError("conflict", this.canRead ? file.version : null, this.canRead ? sha256 : null);
      }
      throw relayError("VERSION_CONFLICT", {
        serverVersion: file.version,
        ...(this.canRead ? { serverSha256: sha256, serverContent: Buffer.from(file.bytes).toString("base64") } : {})
      });
    }
    this.put(relativePath, (file?.version ?? 0) + 1, Uint8Array.from(bytes));
    return { ok: true, ...this.entry(relativePath) };
  }
}
