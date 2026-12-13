import { afterEach, describe, expect, it, vi } from "vitest";
import { cancel, every, later } from "./timers.js";

const proc = process as { type?: string };

afterEach(() => {
  vi.useRealTimers();
  delete proc.type;
});

describe("timers", () => {
  it("are the global ones outside Obsidian, so tests can fake them", () => {
    vi.useFakeTimers();
    let once = 0;
    let repeated = 0;
    later(() => once++, 100);
    const tick = every(() => repeated++, 30);
    vi.advanceTimersByTime(100);
    cancel(tick);
    vi.advanceTimersByTime(100);
    expect([once, repeated]).toEqual([1, 3]);
  });

  it("are Node's in Obsidian, whose own timers Chromium runs about once a minute while the window is hidden", async () => {
    proc.type = "renderer";
    // The window's timers stand still here (faked): what runs is Node's.
    vi.useFakeTimers();
    const fired = await new Promise<boolean>((resolve) => {
      later(() => resolve(true), 5);
      cancel(later(() => resolve(false), 1));
    });
    expect(fired).toBe(true);
    let ticks = 0;
    const tick = every(() => ticks++, 5);
    await new Promise<void>((resolve) => later(() => resolve(), 40));
    cancel(tick);
    const seen = ticks;
    await new Promise<void>((resolve) => later(() => resolve(), 30));
    expect(seen).toBeGreaterThan(2);
    expect(ticks).toBe(seen);
  });
});
