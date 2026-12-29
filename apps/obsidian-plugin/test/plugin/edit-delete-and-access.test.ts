// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
vi.mock("obsidian", () => import("./obsidian.js"));
vi.mock("../../src/serverManager.js", () => ({ EmbeddedRelayServer: class { getStatus() { return { running: false }; } async stop() {} } }));
import { notices } from "./obsidian.js";
import { liveText, post, settle, shared, until } from "./world.js";


it("a note that a teammate went on writing in is not lost when somebody deletes it offline", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "plan.md": "line one\n" });
  b.offline(); await settle(300);
  await b.remove("plan.md"); await settle(800);
  a.writeNow("plan.md", "line one\nA wrote this later\n");
  await until(async () => (await w.relayTexts())["plan.md"]?.includes("later") === true, "the relay to have A's text"); await settle(1_500);
  b.online(); await settle(6_000);
  const all = [await w.relayTexts(), a.texts(), b.texts()];
  expect(JSON.stringify(all)).toContain("A wrote this later");
});

it("text written offline is kept when live editing is switched off meanwhile", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  await b.write("plan.md", "line one\n"); await until(() => a.texts()["plan.md"] === "line one\n", "the note on A"); await settle(2_500);
  b.offline(); await settle(300);
  b.writeNow("plan.md", "line one\nB wrote this offline\n"); await settle(1_500);
  await post(w, "PATCH", `/api/rooms/${w.roomId}`, { name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", crdtEnabled: false }); await settle(1_000);
  b.online(); await settle(6_000);
  expect(JSON.stringify(b.texts())).toContain("B wrote this offline");
});

it("what an editor wrote offline is kept when they became a viewer meanwhile", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "board.canvas": "{}" });
  b.offline(); await settle(300);
  b.writeNow("board.canvas", '{"b":"mine"}'); await settle(800);
  await post(w, "POST", `/api/rooms/${w.roomId}/acl`, { subjectType: "user", subjectId: w.members[0].user.id, effect: "deny", permissions: ["file:write", "file:create", "file:delete", "sync:push"], pathPattern: "**/*" });
  a.writeNow("board.canvas", '{"a":1}'); await settle(2_500);
  b.online(); await settle(5_000);
  await b.stop(); await b.start(); await settle(3_000);
  a.writeNow("board.canvas", '{"a":2}'); await settle(4_000);
  expect(JSON.stringify(b.texts())).toContain("mine");
});

it("two people who replace the same line both keep a readable line", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "todo.md": "# Todo\n- call Tom about the invoice\n- water plants\n" });
  a.offline(); b.offline(); await settle(300);
  a.writeNow("todo.md", "# Todo\n- send the contract to Bob\n- water plants\n");
  b.writeNow("todo.md", "# Todo\n- lunch with Ann at noon\n- water plants\n"); await settle(1_500);
  a.online(); await settle(3_000); b.online(); await settle(6_000);
  const all = [await w.relayTexts(), a.texts(), b.texts()];
  expect.soft(JSON.stringify(all)).toContain("send the contract to Bob");
  expect.soft(JSON.stringify(all)).toContain("lunch with Ann at noon");
});

it("a line that another program adds above a similar one stays whole when a teammate deletes the next line", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "list.md": "# List\n- [ ] Buy bread\n- [ ] Call Lan\nend\n" });
  b.offline(); await settle(300);
  b.writeNow("list.md", "# List\n- [ ] Buy milk\n- [ ] Buy bread\n- [ ] Call Lan\nend\n"); await settle(1_500);
  a.writeNow("list.md", "# List\n- [ ] Call Lan\nend\n"); await settle(2_500);
  b.online(); await settle(6_000);
  const relay = await w.relayTexts();
  expect.soft(relay["list.md"]).toContain("- [ ] Buy milk\n"); expect.soft(relay["list.md"]).toContain("- [ ] Call Lan\n");
});

it("a picture that one deletes offline while the other changes it ends the same for both", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "pic.canvas": "{}" });
  b.offline(); await settle(300);
  await b.remove("pic.canvas"); await settle(800);
  a.writeNow("pic.canvas", '{"a":1}'); await settle(2_500);
  notices.length = 0;
  b.online(); await settle(5_000);
  await b.stop(); await b.start(); await settle(4_000);
  expect(b.texts()["pic.canvas"]).toBe(a.texts()["pic.canvas"]);
});

it("an offline change of a file that the other deletes is shared or kept as a copy", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "pic.canvas": "{}" });
  b.offline(); await settle(300);
  b.writeNow("pic.canvas", '{"b":1}'); await settle(800);
  await a.remove("pic.canvas"); await settle(2_500);
  notices.length = 0;
  b.online(); await settle(5_000);
  await b.stop(); await b.start(); await settle(4_000);
  const relay = await w.relayTexts();
  expect(Boolean(relay["pic.canvas"]) || Object.keys(b.texts()).some((path) => path.includes("conflict"))).toBe(true);
});

it("what was written offline is shared when live editing is switched on meanwhile", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "plan.md": "line one\n" }, { crdtEnabled: false });
  b.offline(); await settle(300);
  b.writeNow("plan.md", "line one\nB wrote this offline\n"); await b.write("new.md", "B's new note\n"); await settle(1_500);
  await post(w, "PATCH", `/api/rooms/${w.roomId}`, { name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", crdtEnabled: true }); await settle(1_000);
  notices.length = 0;
  b.online(); await settle(6_000);
  await b.stop(); await b.start(); await settle(4_000);
  const relay = await w.relayTexts();
  expect(relay["plan.md"]).toContain("B wrote this offline"); expect(relay["new.md"]).toBe("B's new note\n");
});

it("shares my version of a live note that I keep from a conflict copy", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  const copy = "k (conflict B 2026-12-28T010101).md";
  await b.write(copy, "mine\n");
  await b.plugin.resolveRoomConflict(w.roomId, "k.md", copy, "mine");
  await until(() => a.texts()["k.md"] === "mine\n", "my version on the other computer");
  // The relay writes the file of a live note a moment after its text.
  await until(async () => (await w.relayTexts())["k.md"] === "mine\n", "the file on the relay");
  expect([a.texts(), b.texts()]).toEqual(Array(2).fill({ "k.md": "mine\n" }));
});

it("shares a note that another program deletes and writes again in one go", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  await b.vault.delete(b.vault.getAbstractFileByPath(b.path("k.md"))!);
  await b.vault.create(b.path("k.md"), "written again\n");
  await until(() => a.texts()["k.md"] === "written again\n", "the new version on the other computer");
  // The relay writes the file of a live note a moment after its text.
  await until(async () => (await w.relayTexts())["k.md"] === "written again\n", "the file on the relay");
  expect([a.texts(), b.texts()]).toEqual(Array(2).fill({ "k.md": "written again\n" }));
});

it("goes on with a room when access is lost while offline and given back later", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  b.offline();
  await settle(300);
  const { aclRule } = await post(w, "POST", `/api/rooms/${w.roomId}/acl`, { subjectType: "user", subjectId: w.members[0].user.id, effect: "deny", permissions: ["room:read", "file:read", "sync:subscribe"], pathPattern: "**/*" });
  b.online();
  await until(() => b.plugin.visibleRooms.length === 0, "the room to leave the list");
  await post(w, "DELETE", `/api/rooms/${w.roomId}/acl/${aclRule.id}`, undefined);
  a.writeNow("k.md", "k\nwritten meanwhile\n");
  await b.plugin.refreshRooms({ notify: false });
  await until(() => b.texts()["k.md"] === "k\nwritten meanwhile\n", "the text written meanwhile");
});

for (const how of ["", " and renamed", " and saved again just before the connection was lost"]) {
  it(`deletes a note for everyone that was edited${how} offline first`, { timeout: 60_000 }, async () => {
    const { w, a, b } = await shared({ "k.md": "k\n", "plan.md": "the plan\n" });
    // Opened as a live document, as in any session in which the note was edited.
    b.writeNow("plan.md", "the plan\nshared\n");
    await until(() => a.texts()["plan.md"] === "the plan\nshared\n", "the edit on the other computer");
    if (how.includes("saved again")) b.writeNow("plan.md", "the plan\nshared\nshared too\n");
    await until(() => liveText(b, w, "plan.md") === b.texts()["plan.md"], "the document to have the edit");
    b.offline();
    await settle(1_500);
    b.writeNow("plan.md", `${b.texts()["plan.md"]}offline\n`);
    await settle(1_500);
    if (how.includes("renamed")) await b.rename("plan.md", "old plan.md");
    await b.remove(how.includes("renamed") ? "old plan.md" : "plan.md");
    await settle(500);
    notices.length = 0;
    b.online();
    await until(async () => Object.keys(await w.relayTexts()).length === 1, "the note to leave the relay");
    await settle(1_500);
    expect([a.texts(), b.texts()]).toEqual(Array(2).fill({ "k.md": "k\n" }));
    expect(notices.filter((notice) => notice.includes("is back"))).toEqual([]);
  });
}

it("keeps two new notes apart that both made after deleting the same one offline", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "Untitled.md": "old words\n" });
  a.offline();
  b.offline();
  await settle(300);
  for (const [dev, text] of [[a, "from Ann\n"], [b, "from Bob\n"]] as const) {
    await dev.remove("Untitled.md");
    await settle(300);
    // Obsidian makes an empty file first.
    await dev.write("Untitled.md", "");
    await settle(500);
    await dev.write("Untitled.md", text);
  }
  await settle(1_000);
  a.online();
  await settle(2_000);
  b.online();
  await until(async () => Object.values(await w.relayTexts()).sort().join() === "from Ann\n,from Bob\n", "both notes on the relay");
  await settle(1_500);
  expect(Object.values(a.texts()).sort()).toEqual(["from Ann\n", "from Bob\n"]);
  expect(b.texts()).toEqual(a.texts());
});

for (const anew of [false, true]) {
  it(`deletes a note whose connection was lost right after it was typed${anew ? ", and keeps the next one of that name apart" : ""}`, { timeout: 60_000 }, async () => {
    const { w, a, b } = await shared({ "k.md": "k\n" });
    await b.write("Untitled.md", "");
    await until(() => a.texts()["Untitled.md"] === "", "the new note on the other computer");
    await b.write("Untitled.md", "typed\n");
    await until(() => liveText(a, w, "Untitled.md") === "typed\n", "the text on the other computer");
    // Sooner than the relay writes the note's file, whose hash would be known here.
    b.offline();
    await settle(100);
    await b.remove("Untitled.md");
    await settle(300);
    if (anew) {
      await b.write("Untitled.md", "");
      await settle(500);
      await b.write("Untitled.md", "another\n");
    }
    await settle(3_000);
    b.online();
    const wanted = anew ? ["another\n", "k\n"] : ["k\n"];
    await until(async () => Object.values(await w.relayTexts()).sort().join() === wanted.join(), "only the notes that are left");
    await settle(1_500);
    expect([a.texts(), b.texts()].map((texts) => Object.values(texts).sort())).toEqual([wanted, wanted]);
  });
}

it("deletes a note whose connection was lost right after it was typed and deleted", { timeout: 60_000 }, async () => {
  const { w, a, b } = await shared({ "k.md": "k\n" });
  await b.write("Untitled.md", "");
  await until(() => a.texts()["Untitled.md"] === "", "the new note on the other computer");
  await b.write("Untitled.md", "typed\n");
  await until(() => liveText(a, w, "Untitled.md") === "typed\n", "the text on the other computer");
  await b.remove("Untitled.md");
  // Before the delete is sent.
  await settle(50);
  b.offline();
  await settle(3_000);
  expect(await w.relayTexts()).toHaveProperty(["Untitled.md"], "typed\n");
  b.online();
  await until(async () => Object.keys(await w.relayTexts()).length === 1, "the note to leave the relay");
  await settle(1_500);
  expect([a.texts(), b.texts()]).toEqual(Array(2).fill({ "k.md": "k\n" }));
});
