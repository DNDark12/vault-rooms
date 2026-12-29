// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { TFolder, type TAbstractFile } from "./obsidian.js";
import { settle, shared, until, type Dev } from "./world.js";


const START = { "one.md": "one\n", "sub/two.md": "two\n", "b.canvas": "{}" };
const move = (dev: Dev, from: string, to: string) => dev.vault.rename(dev.vault.getAbstractFileByPath(from)!, to);
const under = (dev: Dev, folder: string) => Object.fromEntries(Object.entries(dev.vault.texts()).filter(([path]) => path.startsWith(`${folder}/`)).map(([path, text]) => [path.slice(folder.length + 1), text]));

for (const [who, how] of [["B", "renames it"], ["B", "moves its parent folder"], ["A", "renames it"], ["B", "renames it offline"], ["B", "renames it while Obsidian is closed"]] as const) {
  it(`${who} ${how}: nobody loses a file and edits still arrive`, { timeout: 90_000 }, async () => {
    const { w, a, b } = await shared(START);
    const dev = who === "A" ? a : b, other = who === "A" ? b : a;
    let folder = who === "A" ? "Moved" : "Shared/Moved";
    if (how === "renames it offline") { dev.offline(); await settle(300); }
    if (how.includes("closed")) {
      await dev.stop(); await move(dev, dev.mount, folder); await dev.start();
    } else if (how.includes("parent")) { await move(dev, "Shared", "Elsewhere"); folder = "Elsewhere/Room"; }
    else await move(dev, dev.mount, folder);
    await settle(3_000);
    if (how === "renames it offline") { dev.online(); await settle(4_000); }
    const relay = await w.relayTexts();
    expect(relay).toEqual(START); expect(other.texts()).toEqual(START); expect(under(dev, folder)).toEqual(START);
    if (how.includes("closed")) return;
    other.writeNow("one.md", "one\nafter the move\n"); await settle(4_000);
    expect(under(dev, folder)["one.md"]).toBe("one\nafter the move\n");
  });
}

it("the same if Obsidian reported the files before their folder", { timeout: 60_000 }, async () => {
  const { w, b } = await shared(START);
  const trigger = b.vault.trigger.bind(b.vault); const held: [string, ...unknown[]][] = [];
  b.vault.trigger = (event: string, ...args: unknown[]) => { if (event === "rename" && args[0] instanceof TFolder && (args[0] as TAbstractFile).path === "Shared/Moved") { held.push([event, ...args]); return; } trigger(event, ...args); };
  await move(b, b.mount, "Shared/Moved"); for (const [event, ...args] of held) trigger(event, ...args);
  b.vault.trigger = trigger; await settle(4_000);
  const relay = await w.relayTexts();
  expect(relay).toEqual(START);
});

it("both create a file with the same name while one is offline", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  b.offline(); await settle(300);
  await b.write("logo.canvas", '{"b":1}'); await settle(800);
  await a.write("logo.canvas", '{"a":1}'); await settle(2_000);
  b.online(); await settle(6_000);
  expect(Object.values(b.texts())).toEqual(expect.arrayContaining(['{"a":1}', '{"b":1}']));
  expect((await w.relayTexts())["logo.canvas"]).toBe(b.texts()["logo.canvas"]);
});

it("a file that is locked for a moment gets the new version later", { timeout: 60_000 }, async () => {
  const { a, b } = await shared({ "b.canvas": "{}" });
  b.vault.failWrites.add(b.path("b.canvas"));
  a.writeNow("b.canvas", '{"a":1}'); await settle(2_500);
  b.vault.failWrites.clear(); await until(() => b.texts()["b.canvas"] === '{"a":1}', "the new version", 20_000);
});
