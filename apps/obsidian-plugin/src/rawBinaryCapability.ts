import type { ListFilesResponse } from "@vault-rooms/protocol";

/**
 * Largest file body this client accepts in one raw frame, advertised in `hello` so the relay never
 * sends a frame this build would drop. ws 8.23.4 gives clients `maxPayload` 104,857,600 bytes
 * (100 MiB) by default (node_modules/ws/lib/websocket.js); 64 KiB is held back for the frame
 * envelope (4-byte length prefix plus up to 16 KiB metadata) and transport headroom.
 */
export const RAW_WS_MAX_PAYLOAD_BYTES = 104_857_600 - 65_536;

/**
 * What one saved server has said about raw binary sync (`rawBinarySyncV1`), in memory only.
 *
 * HTTP raw transfer is learned from a file list response; WebSocket raw frames only from `hello_ok`,
 * because the relay decides per connection. Every write carries the generation it was started under:
 * `invalidate()` bumps it, so an answer that was in flight across a reconnect, server switch or
 * credential replacement is ignored instead of enabling a path the new connection never negotiated.
 */
export class RawBinaryCapability {
  private currentGeneration = 0;
  private http = false;
  private ws = false;
  private maxFileBytes: number | undefined;

  constructor(readonly serverKey: string) {}

  generation(): number {
    return this.currentGeneration;
  }

  setFromHello(generation: number, ok: { rawBinarySyncV1?: boolean; maxFileBytes?: number }): void {
    if (generation !== this.currentGeneration) return;
    const enabled = ok.rawBinarySyncV1 === true;
    this.ws = enabled;
    if (enabled) {
      // A relay that streams raw frames also serves raw HTTP.
      this.http = true;
      this.recordMaxFileBytes(ok.maxFileBytes);
    }
  }

  setFromList(generation: number, response: ListFilesResponse): void {
    if (generation !== this.currentGeneration) return;
    if (response.capabilities?.rawBinarySyncV1 === true) {
      this.http = true;
    }
  }

  httpEnabled(generation: number): boolean {
    return generation === this.currentGeneration && this.http;
  }

  wsEnabled(generation: number): boolean {
    return generation === this.currentGeneration && this.ws;
  }

  relayMaxFileBytes(): number | undefined {
    return this.maxFileBytes;
  }

  /** Forgets everything learned so far and returns the generation new answers must carry. */
  invalidate(): number {
    this.currentGeneration += 1;
    this.http = false;
    this.ws = false;
    this.maxFileBytes = undefined;
    return this.currentGeneration;
  }

  private recordMaxFileBytes(value: number | undefined): void {
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      this.maxFileBytes = value;
    }
  }
}
