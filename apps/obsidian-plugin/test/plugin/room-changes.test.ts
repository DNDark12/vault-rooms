// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { httpHooks } from "./obsidian.js";
import { addRule, everywhere, NO_WRITE, openLive, post, setLive, settle, shared, until } from "./world.js";

const T = { timeout: 90_000 };
for (const rounds of [1, 2]) it(`shares an edit of a closed note after live editing was switched off and on (${rounds} times)`, T, async () => {
  const { w, a, b } = await shared({ "n.md": "one\n" });
  for (let i = 0; i < rounds; i++) { await setLive(w, false); await settle(2_000); await setLive(w, true); await settle(2_000); }
  b.writeNow("n.md", "one\nB\n"); await settle(4_000);
  expect([(await w.relayTexts())["n.md"], a.texts()["n.md"]]).toEqual(["one\nB\n", "one\nB\n"]);
});

it("moves a note that was renamed offline while live editing was switched off and on", T, async () => {
  const { w, b } = await shared({ "n.md": "one\n", "k.md": "k\n" });
  b.offline(); await settle(300); await b.rename("n.md", "x.md"); await settle(500);
  await setLive(w, false); await settle(1_000); await setLive(w, true); await settle(1_000);
  b.online(); await settle(6_000);
  const want = { "x.md": "one\n", "k.md": "k\n" };
  expect(await everywhere(w)).toEqual([want, want, want]);
});

for (const [name, live] of [["n.canvas", true], ["n.md", false]] as const) it(`goes on with ${name} after the relay is restored from an older backup`, T, async () => {
  // The second file keeps the older content on the relay, which removes what no file uses.
  const { w, a, b } = await shared({ [name]: "v1\n", "same.canvas": "v1\n" }, { crdtEnabled: live });
  const db = (w.relay.testRepo as any).db;
  const row = db.prepare("select id, version, sha256, updated_at from files where relative_path = ?").get(name);
  const version = db.prepare("select * from file_versions where file_id = ?").get(row.id);
  for (const text of ["v2\n", "v3\n"]) { a.writeNow(name, text); await until(() => b.texts()[name] === text, text); await settle(800); }
  a.offline(); b.offline(); await settle(300);
  db.prepare("update files set version = ?, sha256 = ?, updated_at = ? where id = ?").run(row.version, row.sha256, row.updated_at, row.id);
  db.prepare("delete from file_versions where file_id = ?").run(row.id);
  db.prepare(`insert into file_versions(${Object.keys(version).join(", ")}) values (${Object.keys(version).map(() => "?").join(", ")})`).run(...Object.values(version));
  a.online(); b.online(); await settle(4_000);
  b.writeNow(name, "B after\n"); await settle(4_000);
  expect((await everywhere(w)).map((texts) => texts[name])).toEqual(["B after\n", "B after\n", "B after\n"]);
  expect(Object.values(a.texts())).toContain("v3\n");
  a.writeNow(name, "A later\n"); await settle(4_000);
  expect((await everywhere(w)).map((texts) => texts[name])).toEqual(["A later\n", "A later\n", "A later\n"]);
});

it("does not take write access away when an older room list arrives last", T, async () => {
  const { w, b } = await shared({ "n.canvas": "{}" });
  const answers: (() => void)[] = []; let hold = true;
  httpHooks.after = async (request) => { if (hold && /\/api\/rooms$/.test(request.url) && (request.method ?? "GET") === "GET") await new Promise<void>((resolve) => answers.push(resolve)); };
  try {
    const { aclRule } = await addRule(w, NO_WRITE); void b.plugin.refreshRooms({ notify: false }); await until(() => answers.length > 0, "the first list");
    const first = answers.length;
    await post(w, "DELETE", `/api/rooms/${w.roomId}/acl/${aclRule.id}`, undefined); void b.plugin.refreshRooms({ notify: false });
    await until(() => answers.length > first, "the second list"); await settle(300); hold = false;
    for (const answer of answers.slice(first)) answer();
    await settle(800);
    for (const answer of answers.slice(0, first)) answer();
    await settle(1_500);
  } finally { httpHooks.after = undefined; }
  b.writeNow("n.canvas", '{"b":1}'); await settle(3_000);
  expect((await w.relayTexts())["n.canvas"]).toBe('{"b":1}');
});

it("shows a viewer a teammate's text while it is still being typed", T, async () => {
  const { a, b } = await shared({ "n.md": "one\n" }, { preset: "reader" });
  const tab = await openLive(a, "n.md"); let seen = false;
  for (let i = 0; i < 50 && !seen; i++) { a.type(tab, tab.text().length, "x"); await settle(150); seen = b.texts()["n.md"]!.includes("x"); }
  expect(seen).toBe(true);
});
