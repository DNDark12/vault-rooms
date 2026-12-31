import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import { MOUNT, settle, setupCrdtRoomWithTwoDevices, waitFor, withoutFileIdentities, withoutRenameChecks, type Device } from "./crdtTwoClientWorld.js";

/* What the tests about several notes on two devices share. */

export type Message = { type: string; relativePath?: string; oldRelativePath?: string };
export const depsOf = (device: Device) => (device.crdt as unknown as { deps: { send: (message: Message) => boolean | void } }).deps;

/** Calls `before` ahead of the first message that matches, and sends the message when it is done. Later messages wait
 *  too, so the order stays. */
export function beforeSending(device: Device, matches: (message: Message) => boolean, before: () => Promise<unknown>): () => boolean {
  const deps = depsOf(device);
  const send = deps.send;
  let waiting: Promise<unknown> | undefined;
  deps.send = (message) => {
    if (!waiting && matches(message)) waiting = before();
    if (!waiting) return send(message);
    waiting = waiting.then(() => { send(message); });
    return true;
  };
  return () => waiting !== undefined;
}

/** Loses the connection right after the first message that matches, so the relay's answer never arrives. */
export function loseAnswerTo(device: Device, matches: (message: Message) => boolean): () => boolean {
  const deps = depsOf(device);
  const send = deps.send;
  let lost = false;
  deps.send = (message) => {
    const sent = send(message);
    if (!lost && matches(message)) {
      lost = true;
      device.socket.disconnect();
    }
    return sent;
  };
  return () => lost;
}

/** Calls `before` right when the plugin starts to move the first file, once it has decided to. */
export function beforeMoving(device: Device, before: () => Promise<unknown>): () => boolean {
  const { deps } = device.crdt as unknown as { deps: { renameDiskFile: (...args: unknown[]) => Promise<boolean> } };
  const move = deps.renameDiskFile;
  let started = false;
  deps.renameDiskFile = async (...args) => {
    deps.renameDiskFile = move;
    started = true;
    await before();
    return move(...args);
  };
  return () => started;
}

export const filesOf = (device: Device) =>
  Object.fromEntries([...device.vault.files].map(([path, text]) => [path.slice(MOUNT.length + 1), text]));

/** Both devices hold these notes, all closed, and nothing waits to be saved. */
export async function withNotes(notes: Record<string, string>): Promise<{ a: Device; b: Device }> {
  const { a, b } = await setupCrdtRoomWithTwoDevices();
  for (const [path, text] of Object.entries(notes)) await a.createNote(path, text);
  await waitFor(() => JSON.stringify(filesOf(b)) === JSON.stringify(notes), "B to have every note");
  await settle(2_500);
  return { a, b };
}

/** A rename that has reached the relay by the time this resolves. */
export async function renameOnline(device: Device, oldPath: string, path: string): Promise<void> {
  await device.recordOfflineRename(oldPath, path);
  await waitFor(() => device.pendingOperationIds().length === 0, `the rename to ${path}`);
}

export async function edit(device: Device, path: string, text: string): Promise<void> {
  device.vault.files.set(`${MOUNT}/${path}`, text);
  await device.crdt.ensureSession(device.room.roomId, path);
}

/** Keeps the first text of a new note on its way until it is released. */
export function holdText(device: Device, path: string): { isHeld: () => boolean; release: () => void } {
  const deps = (device.crdt as unknown as { deps: { send: (message: { type: string; relativePath?: string }) => boolean | void } }).deps;
  const send = deps.send;
  const underWay: (() => void)[] = [];
  deps.send = (message) => {
    if (message.type !== "crdt_sync_step2" || message.relativePath !== path) return send(message);
    underWay.push(() => send(message));
    return true;
  };
  return { isHeld: () => underWay.length > 0, release: () => { deps.send = send; for (const arrive of underWay) arrive(); } };
}

export async function goOffline(device: Device): Promise<void> {
  device.socket.disconnect();
  await settle(100);
}

/** Runs `before` just ahead of the device's rename. One that waits for the identity of its note is not sent by itself, so
 *  `before` runs while it waits. */
export async function renameAfter(device: Device, oldPath: string, path: string, before: () => Promise<unknown>): Promise<void> {
  const delayed = beforeSending(device, (message) => message.type === "crdt_rename", before);
  await device.recordOfflineRename(oldPath, path);
  await waitFor(() => delayed() || device.heldRenames.length > 0, "the rename to be sent or to wait");
  if (!delayed()) await before();
}

/** The relay and both devices hold exactly these notes, and nothing is left to send. */
export async function expectEverywhere(a: Device, b: Device, notes: Record<string, string>): Promise<void> {
  await waitFor(() => [a, b].every((device) => device.pendingOperationIds().length === 0), "the queues to empty");
  const everything = async () => {
    const relay: Record<string, string> = {};
    // A note can leave its name between the two requests.
    for (const path of await a.serverPaths()) relay[path] = await a.serverTextAt(path).catch(() => "gone");
    return { relay, a: filesOf(a), b: filesOf(b) };
  };
  const expected = { relay: notes, a: notes, b: notes };
  await waitFor(async () => isDeepStrictEqual(await everything(), expected), "every place to hold the notes").catch(() => undefined);
  await settle(1_000);
  expect(await everything()).toEqual(expected);
  expect([a.room.pendingCrdtTextPaths ?? [], b.room.pendingCrdtTextPaths ?? []]).toEqual([[], []]);
}

/** Makes the relay behave like an older version until the result is called. */
export function withRelay(relay: string): () => void {
  return relay === "relay 0.3.0" ? withoutRenameChecks() : relay === "relay 0.2.9" ? withoutFileIdentities() : () => undefined;
}
