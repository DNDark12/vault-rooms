import * as node from "node:timers";

/**
 * Timers that keep time while Obsidian's window is minimized or covered. There the global timers are the window's, and
 * Chromium runs a hidden window's repeating timers about once a minute: heartbeats lapsed, so every link dropped and
 * came back about once a minute, and work set for later (a new room key handed out, an edit written to disk) waited
 * as long. Node's timers aren't held back. Elsewhere (Node itself, and tests, which fake the global timers) the global
 * ones.
 */
const inWindow = (): boolean => (globalThis as { process?: { type?: string } }).process?.type === "renderer";

export type Timer = ReturnType<typeof setTimeout>;

export function later(fn: () => void, ms: number): Timer {
  return inWindow() ? node.setTimeout(fn, ms) : setTimeout(fn, ms);
}

export function every(fn: () => void, ms: number): Timer {
  return inWindow() ? node.setInterval(fn, ms) : setInterval(fn, ms);
}

/** Stops a timer made by later or every (either kind). */
export function cancel(timer: Timer | null | undefined): void {
  if (!timer) return;
  if (inWindow()) node.clearTimeout(timer);
  else clearTimeout(timer);
}
