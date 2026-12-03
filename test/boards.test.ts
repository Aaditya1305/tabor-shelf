// Boards and the janitor, the data side (spec part 10, APP-26): immutable proposals, the owner's one approval, supersede,
// archived generations, idempotent filing, per-board access, and the one read filter applied to boards. Store, MCP tools
// and his page. All data is synthetic (example.com URLs, made-up titles and handles).
import assert from "node:assert/strict";
import test from "node:test";
import { createPage, COOKIE } from "../src/server/page/index.ts";
import { ShelfError, type Actor } from "../src/store/index.ts";
import { fakeEmbedder, makeShelf, assertContractItem } from "./helpers.ts";
import { assertResult, harness } from "./server-harness.ts";

function withJanitor<T extends ReturnType<typeof makeShelf>>(fx: T) {
  fx.keys.janitor = fx.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
  fx.keys.hiringLead = fx.shelf.mintKey({ name: "alpha-lead", handle: "alpha-lead", scopes: ["shelf:read", "shelf:write"] });
  const janitor = fx.shelf.authenticate(fx.keys.janitor)!;
  const hiringLead = fx.shelf.authenticate(fx.keys.hiringLead)!;
  return { ...fx, janitor, hiringLead };
}

function setup() {
  const fx = withJanitor(makeShelf({ embedder: fakeEmbedder() }));
  const save = (who: Actor, url: string, title?: string) => {
    const id = fx.shelf.save({ actor: who, url }).item!.id;
    if (title) fx.shelf.setEnrichment(id, { state: "done", title, description: `About ${title}.`, classifiers: { type: "article", topics: ["design"], source: "example.com", why: "Synthetic." } });
    return id;
  };
  const ids = {
    easing: save(fx.owner, "https://example.com/motion/easing-curves", "Easing curves for cards"),
    timing: save(fx.researcher, "https://example.com/motion/timing-study", "A timing study"),
    hiring: save(fx.writer, "https://example.org/hiring/loop-notes", "Hiring loop notes"),
    priv: save(fx.owner, "https://example.com/private/motion-diary", "Private motion diary"),
    tossed: save(fx.researcher, "https://example.com/motion/tossed-reel", "A tossed reel"),
  };
  // keep the agents' saves so the boards have kept items; then make one private and toss one
  fx.shelf.review({ actor: fx.owner, ids: [ids.timing, ids.hiring], action: "keep" });
  fx.shelf.review({ actor: fx.owner, ids: [ids.tossed], action: "toss" });
  fx.shelf.setVisibility({ actor: fx.owner, id: ids.priv, visibility: "private" });
  const set = (extra: string[] = []) => [
    { name: "Motion references", intention: "Easing curves, transitions and timing studies for animating cards.", itemIds: [ids.easing, ids.timing, ids.priv, ...extra] },
    { name: "Hiring research", intention: "Notes on hiring loops and job search.", itemIds: [ids.hiring] },
  ];
  return { ...fx, ids, set };
}

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof ShelfError ? e.code : `not a ShelfError: ${String(e)}`;
  }
  return "no error";
};

// ---------------------------------------------------------------- store

test("a proposal is an immutable version: no edit, no second decision, no delete; reading it again gives what was proposed", () => {
  const h = setup();
  // The janitor can't see the private or tossed items, so it proposes without them.
  const p = h.shelf.proposeBoardSet({ actor: h.janitor, boards: [{ ...h.set()[0]!, itemIds: [h.ids.easing, h.ids.timing] }, h.set()[1]!], note: "First set." }).proposal;
  assert.equal(p.state, "pending");
  assert.equal(p.version, 1);
  assert.equal(p.createdBy, "janitor");
  const db = h.shelf.db;
  assert.throws(() => db.prepare("UPDATE proposal_boards SET name = 'Edited'").run(), /immutable/);
  assert.throws(() => db.prepare("UPDATE proposals SET note = 'Edited'").run(), /immutable/);
  assert.throws(() => db.prepare("DELETE FROM proposal_boards").run(), /immutable/);
  assert.throws(() => db.prepare("DELETE FROM proposals").run(), /never deleted/);
  h.shelf.rejectProposal({ actor: h.owner, id: p.id });
  assert.throws(() => db.prepare("UPDATE proposals SET state = 'approved' WHERE id = ?").run(p.id), /final/);
  assert.equal(code(() => h.shelf.approveProposal({ actor: h.owner, id: p.id })), "conflict");
  const again = h.shelf.getProposal({ actor: h.owner, id: p.id })!;
  assert.deepEqual(again.boards, p.boards);
  assert.equal(again.note, "First set.");
  assert.equal(again.state, "rejected");
  assert.deepEqual(again.decided?.by, "owner");
});

test("approve makes the boards and files their items (by the proposer); items carry board chips; counts follow the read filter", () => {
  const h = setup();
  const p = h.shelf.proposeBoardSet({ actor: h.owner, boards: h.set() }).proposal;
  const r = h.shelf.approveProposal({ actor: h.owner, id: p.id });
  assert.equal(r.proposal.state, "approved");
  assert.equal(r.archived, 0);
  assert.equal(r.missingItems, 0);
  assert.deepEqual(r.boards.map((b) => [b.name, b.itemCount, b.createdBy, b.generation]), [["Motion references", 3, "owner", 1], ["Hiring research", 1, "owner", 1]]);
  const motion = r.boards[0]!;
  // The owner sees 3 (the private one too); researcher sees 2.
  const forGrok = h.shelf.listBoards({ actor: h.researcher });
  assert.deepEqual(forGrok.map((b) => [b.name, b.itemCount]), [["Motion references", 2], ["Hiring research", 1]]);
  const item = h.shelf.get({ actor: h.researcher, id: h.ids.easing })!;
  assertContractItem(item);
  assert.deepEqual(item.boards, [{ id: motion.id, name: "Motion references" }]);
  assert.equal(h.shelf.get({ actor: h.researcher, id: h.ids.tossed })!, null);
  const rows = h.shelf.db.prepare("SELECT filed_by FROM board_items").all() as Array<{ filed_by: string }>;
  assert.ok(rows.every((x) => x.filed_by === "owner"));
});

test("a new proposal supersedes an older pending one; approving the old one is a conflict; approving supersedes the rest", () => {
  const h = setup();
  const pub = h.set().map((b) => ({ ...b, itemIds: b.itemIds.filter((id) => id !== h.ids.priv) }));
  const v1 = h.shelf.proposeBoardSet({ actor: h.janitor, boards: pub }).proposal;
  const second = h.shelf.proposeBoardSet({ actor: h.janitor, boards: pub.slice(0, 1), note: "Fewer boards." });
  assert.deepEqual(second.superseded, [v1.id]);
  assert.equal(second.proposal.version, 2);
  const old = h.shelf.getProposal({ actor: h.owner, id: v1.id })!;
  assert.equal(old.state, "superseded");
  assert.deepEqual(old.decided?.by, "janitor");
  assert.equal(code(() => h.shelf.approveProposal({ actor: h.owner, id: v1.id })), "conflict");
  // Two pending at once (written straight into the db, as a race would) still end with one approved.
  h.shelf.db.prepare("INSERT INTO proposals (id, version, created_at, created_by, key_name) VALUES ('01JZ00000000000000000P0099', 99, '2030-01-01T00:00:00Z', 'janitor', 'janitor')").run();
  h.shelf.approveProposal({ actor: h.owner, id: second.proposal.id });
  const states = h.shelf.listProposals({ actor: h.owner }).map((p) => [p.version, p.state]);
  assert.deepEqual(states, [[99, "superseded"], [2, "approved"], [1, "superseded"]]);
  assert.deepEqual(h.shelf.listProposals({ actor: h.janitor, state: ["pending"] }), []);
});

test("only the owner approves or rejects: not an agent, not the janitor's curate key", () => {
  const h = setup();
  const p = h.shelf.proposeBoardSet({ actor: h.janitor, boards: [h.set()[1]!] }).proposal;
  for (const who of [h.researcher, h.janitor, h.reader, h.importer]) {
    assert.equal(code(() => h.shelf.approveProposal({ actor: who, id: p.id })), "forbidden");
    assert.equal(code(() => h.shelf.rejectProposal({ actor: who, id: p.id })), "forbidden");
    assert.equal(code(() => h.shelf.setBoardAccess({ actor: who, board: "Hiring research", mode: "open" })), "forbidden");
  }
  // And no one but the owner and a curate key proposes, lists proposals or files.
  for (const who of [h.researcher, h.reader]) {
    assert.equal(code(() => h.shelf.proposeBoardSet({ actor: who, boards: [h.set()[1]!] })), "forbidden");
    assert.equal(code(() => h.shelf.listProposals({ actor: who })), "forbidden");
    assert.equal(code(() => h.shelf.fileItems({ actor: who, board: "x", itemIds: [h.ids.easing] })), "forbidden");
  }
  assert.equal(h.shelf.getProposal({ actor: h.owner, id: p.id })!.state, "pending");
});

test("proposing checks the set: 1 to 20 boards, unique names, 2000 refs in all, and only items the proposer can see", () => {
  const h = setup();
  const b = (name: string, itemIds: string[] = []) => ({ name, intention: "A synthetic board.", itemIds });
  assert.equal(code(() => h.shelf.proposeBoardSet({ actor: h.janitor, boards: [] })), "invalid");
  assert.equal(code(() => h.shelf.proposeBoardSet({ actor: h.janitor, boards: Array.from({ length: 21 }, (_, i) => b(`Board ${i}`)) })), "invalid");
  assert.equal(code(() => h.shelf.proposeBoardSet({ actor: h.janitor, boards: [b("Same"), b("same")] })), "invalid");
  assert.equal(code(() => h.shelf.proposeBoardSet({ actor: h.janitor, boards: [b("Line\nbreak")] })), "invalid");
  const many = Array.from({ length: 2001 }, (_, i) => `01JZ${String(i).padStart(22, "0")}`);
  assert.equal(code(() => h.shelf.proposeBoardSet({ actor: h.janitor, boards: [b("Big", many.slice(0, 1000)), b("Bigger", many.slice(1000))] })), "invalid");
  // A private or tossed item, or one that doesn't exist, isn't the janitor's to propose.
  for (const id of [h.ids.priv, h.ids.tossed, "01JZ0000000000000000000ZZZ"]) {
    assert.equal(code(() => h.shelf.proposeBoardSet({ actor: h.janitor, boards: [b("Motion", [h.ids.easing, id])] })), "not-found");
  }
  assert.equal(h.shelf.listProposals({ actor: h.owner }).length, 0, "a refused proposal leaves nothing");
});

test("filing is idempotent and reversible, only into current boards, only items the curator can see", () => {
  const h = setup();
  const p = h.shelf.proposeBoardSet({ actor: h.owner, boards: h.set() }).proposal;
  h.shelf.approveProposal({ actor: h.owner, id: p.id });
  const fresh = h.shelf.save({ actor: h.writer, url: "https://example.com/motion/new-spring" }).item!.id;
  const f1 = h.shelf.fileItems({ actor: h.janitor, board: "motion references", itemIds: [fresh, h.ids.easing, h.ids.priv, h.ids.tossed] });
  assert.deepEqual(f1.changed, [fresh]);
  assert.deepEqual(f1.skipped, [{ id: h.ids.easing, reason: "already-filed" }, { id: h.ids.priv, reason: "not-found" }, { id: h.ids.tossed, reason: "not-found" }]);
  assert.equal(f1.board.name, "Motion references");
  assert.deepEqual(h.shelf.fileItems({ actor: h.janitor, board: "Motion references", itemIds: [fresh] }).skipped, [{ id: fresh, reason: "already-filed" }]);
  const u = h.shelf.unfileItems({ actor: h.janitor, board: "Motion references", itemIds: [fresh, h.ids.hiring] });
  assert.deepEqual(u.changed, [fresh]);
  assert.deepEqual(u.skipped, [{ id: h.ids.hiring, reason: "not-filed" }]);
  // The item itself is untouched by unfiling, and its saver's note and state stay.
  assert.equal(h.shelf.get({ actor: h.owner, id: fresh })!.state, "suggested");
  // Every janitor action is attributed and audited, by handle and key, never by arguments.
  const events = h.shelf.db.prepare("SELECT op, by, key_name, item_id FROM board_events WHERE op IN ('file', 'unfile') ORDER BY seq").all() as Array<Record<string, string>>;
  assert.deepEqual(events.map((e) => [e.op, e.by, e.key_name, e.item_id]), [["file", "janitor", "janitor", fresh], ["unfile", "janitor", "janitor", fresh]]);
  const audit = h.shelf.db.prepare("SELECT op, key_name, item_id, ok FROM audit WHERE op LIKE 'board.%file'").all() as Array<Record<string, unknown>>;
  assert.ok(audit.some((a) => a.op === "board.file" && a.key_name === "janitor" && a.item_id === fresh && a.ok === 1));
  // A board name that isn't one: not-found.
  assert.equal(code(() => h.shelf.fileItems({ actor: h.janitor, board: "No such board", itemIds: [fresh] })), "not-found");
});

test("a restricted board is invisible to keys it doesn't name: lists, items, search filter, item chips; a named handle sees it", async () => {
  const h = setup();
  const p = h.shelf.proposeBoardSet({ actor: h.owner, boards: h.set() }).proposal;
  const hiring = h.shelf.approveProposal({ actor: h.owner, id: p.id }).boards[1]!;
  const r = h.shelf.setBoardAccess({ actor: h.owner, board: hiring.id, mode: "restricted", handles: ["alpha-lead"] });
  assert.equal(r.changed, true);
  assert.deepEqual(r.board.access, { mode: "restricted", handles: ["alpha-lead"] });
  assert.equal(h.shelf.setBoardAccess({ actor: h.owner, board: hiring.id, mode: "restricted", handles: ["alpha-lead"] }).changed, false);
  for (const who of [h.researcher, h.writer, h.reader, h.janitor]) {
    assert.deepEqual(h.shelf.listBoards({ actor: who }).map((b) => b.name), ["Motion references"]);
    for (const sel of [hiring.id, "Hiring research"]) {
      assert.equal(code(() => h.shelf.boardItems({ actor: who, board: sel })), "not-found");
      assert.equal(code(() => h.shelf.recent({ actor: who, board: sel })), "not-found");
      await assert.rejects(h.shelf.search({ actor: who, q: "hiring", mode: "word", board: sel }), (e) => e instanceof ShelfError && e.code === "not-found");
    }
    // The item is still on the shelf for them, without the board's name.
    const item = h.shelf.get({ actor: who, id: h.ids.hiring })!;
    assert.equal(item.boards, undefined);
    assert.ok(!JSON.stringify(item).includes("Hiring research"));
  }
  // The janitor can't file into a board it can't see.
  assert.equal(code(() => h.shelf.fileItems({ actor: h.janitor, board: hiring.id, itemIds: [h.ids.easing] })), "not-found");
  // The named handle and the owner see it.
  assert.deepEqual(h.shelf.listBoards({ actor: h.hiringLead }).map((b) => b.name), ["Motion references", "Hiring research"]);
  assert.equal(h.shelf.boardItems({ actor: h.hiringLead, board: "hiring research" }).total, 1);
  assert.deepEqual(h.shelf.get({ actor: h.hiringLead, id: h.ids.hiring })!.boards, [{ id: hiring.id, name: "Hiring research" }]);
  assert.equal(h.shelf.boardItems({ actor: h.owner, board: hiring.id }).items.length, 1);
  // Restricted to no one: the owner's alone.
  h.shelf.setBoardAccess({ actor: h.owner, board: hiring.id, mode: "restricted", handles: [] });
  assert.deepEqual(h.shelf.listBoards({ actor: h.hiringLead }).map((b) => b.name), ["Motion references"]);
  assert.equal(code(() => h.shelf.setBoardAccess({ actor: h.owner, board: hiring.id, mode: "open", handles: ["researcher"] })), "invalid");
});

test("a board's items never leak a private or tossed item to a non-owner, through board items, counts or the board filter", async () => {
  const h = setup();
  const p = h.shelf.proposeBoardSet({ actor: h.owner, boards: [{ ...h.set()[0]!, itemIds: [h.ids.easing, h.ids.timing, h.ids.priv, h.ids.tossed] }] }).proposal;
  const motion = h.shelf.approveProposal({ actor: h.owner, id: p.id }).boards[0]!;
  for (const who of [h.researcher, h.reader, h.janitor]) {
    for (const state of [undefined, ["suggested", "kept", "tossed"] as const, ["tossed"] as const]) {
      const r = h.shelf.boardItems({ actor: who, board: motion.id, ...(state ? { state } : {}) });
      const ids = r.items.map((i) => i.id);
      assert.ok(!ids.includes(h.ids.priv) && !ids.includes(h.ids.tossed), `${who.keyName} ${state}`);
      assert.equal(r.total, ids.length);
      assert.equal(r.board.itemCount, 2);
    }
    const s = await h.shelf.search({ actor: who, q: "private diary tossed reel easing", mode: "word", board: motion.id, state: ["suggested", "kept", "tossed"] });
    assert.deepEqual(s.hits.map((x) => x.item.id).sort(), [h.ids.easing].sort());
    assert.ok(!JSON.stringify(s).includes("Private motion diary"));
  }
  const own = h.shelf.boardItems({ actor: h.owner, board: motion.id, state: ["suggested", "kept", "tossed"] });
  assert.equal(own.total, 4);
  // A curate key's view of the proposal leaves out ids it can't see; the owner's has them all.
  const forJanitor = h.shelf.getProposal({ actor: h.janitor, id: p.id })!;
  assert.deepEqual(forJanitor.boards[0]!.itemIds, [h.ids.easing, h.ids.timing]);
  assert.equal(h.shelf.getProposal({ actor: h.owner, id: p.id })!.boards[0]!.itemIds.length, 4);
});

test("the board filter on search and recent: by id or name, narrowing to the board's items", async () => {
  const h = setup();
  const p = h.shelf.proposeBoardSet({ actor: h.owner, boards: h.set() }).proposal;
  const [motion] = h.shelf.approveProposal({ actor: h.owner, id: p.id }).boards;
  const all = await h.shelf.search({ actor: h.researcher, q: "notes curves study", mode: "word" });
  assert.ok(all.hits.some((x) => x.item.id === h.ids.hiring));
  for (const sel of [motion!.id, "Motion references", "MOTION REFERENCES"]) {
    const s = await h.shelf.search({ actor: h.researcher, q: "notes curves study", mode: "word", board: sel });
    assert.deepEqual(s.hits.map((x) => x.item.id).sort(), [h.ids.easing, h.ids.timing].sort());
    assert.deepEqual(h.shelf.recent({ actor: h.researcher, board: sel }).items.map((i) => i.id).sort(), [h.ids.easing, h.ids.timing].sort());
  }
  const hybrid = await h.shelf.search({ actor: h.researcher, q: "design typography", board: "Hiring research" });
  assert.ok(hybrid.hits.every((x) => x.item.id === h.ids.hiring));
});

test("a later approval archives the earlier set with its filings, never deleting it; a restriction carries over by name", () => {
  const h = setup();
  const p1 = h.shelf.proposeBoardSet({ actor: h.owner, boards: h.set() }).proposal;
  const gen1 = h.shelf.approveProposal({ actor: h.owner, id: p1.id }).boards;
  h.shelf.setBoardAccess({ actor: h.owner, board: "Hiring research", mode: "restricted", handles: ["alpha-lead"] });
  const p2 = h.shelf.proposeBoardSet({ actor: h.janitor, boards: [
    { name: "Motion", intention: "Everything about movement.", itemIds: [h.ids.easing, h.ids.timing] },
    { name: "hiring research", intention: "Hiring, renamed case.", itemIds: [h.ids.hiring] },
  ] }).proposal;
  const r = h.shelf.approveProposal({ actor: h.owner, id: p2.id });
  assert.equal(r.archived, 2);
  assert.deepEqual(r.boards.map((b) => [b.name, b.generation, b.createdBy, b.access.mode]), [["Motion", 2, "janitor", "open"], ["hiring research", 2, "janitor", "restricted"]]);
  assert.deepEqual(r.boards[1]!.access.handles, ["alpha-lead"]);
  // Archived, kept, with filings; the owner sees it, agents don't.
  const archived = h.shelf.listBoards({ actor: h.owner, includeArchived: true }).filter((b) => b.archivedAt);
  assert.deepEqual(archived.map((b) => [b.name, b.itemCount, b.generation]), [["Motion references", 3, 1], ["Hiring research", 1, 1]]);
  assert.deepEqual(h.shelf.listBoards({ actor: h.researcher, includeArchived: true }).map((b) => b.name), ["Motion"]);
  assert.equal(h.shelf.boardItems({ actor: h.owner, board: gen1[0]!.id }).total, 3);
  assert.equal(code(() => h.shelf.boardItems({ actor: h.researcher, board: gen1[0]!.id })), "not-found");
  assert.equal(code(() => h.shelf.fileItems({ actor: h.owner, board: gen1[0]!.id, itemIds: [h.ids.hiring] })), "invalid");
  assert.equal(Number((h.shelf.db.prepare("SELECT COUNT(*) AS n FROM boards").get() as { n: number }).n), 4);
  assert.throws(() => h.shelf.db.prepare("DELETE FROM boards").run(), /never deleted/);
  // Items show only current boards.
  assert.deepEqual(h.shelf.get({ actor: h.owner, id: h.ids.easing })!.boards!.map((b) => b.name), ["Motion"]);
});

test("an item rolled back off the shelf is counted missing at approval and filed nowhere", () => {
  const h = setup();
  const run = h.shelf.startImport({ actor: h.importer, source: "x-bookmarks" });
  const gone = h.shelf.save({ actor: h.importer, url: "https://example.com/import/one", source: "x-bookmarks", onBehalfOf: "owner", importRun: run }).item!.id;
  const p = h.shelf.proposeBoardSet({ actor: h.janitor, boards: [{ name: "Imports", intention: "From the import.", itemIds: [gone, h.ids.easing] }] }).proposal;
  h.shelf.rollbackImport({ actor: h.owner, runId: run });
  const r = h.shelf.approveProposal({ actor: h.owner, id: p.id });
  assert.equal(r.missingItems, 1);
  assert.equal(r.boards[0]!.itemCount, 1);
});

// ---------------------------------------------------------------- MCP tools

test("tools: the janitor's key lists read and curate tools only; the whole flow answers in contract shape", async () => {
  const h = harness();
  h.keys.janitor = h.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
  const names = (await h.list("janitor")).map((t) => t.name).sort();
  assert.deepEqual(names, ["shelf_board_file", "shelf_board_items", "shelf_board_propose", "shelf_board_unfile", "shelf_boards", "shelf_context", "shelf_get", "shelf_proposals", "shelf_recent", "shelf_search", "shelf_vocabulary"]);
  const a = (await h.call("researcher", "shelf_save", { url: "https://example.com/motion/a" })).out.item.id;
  const b = (await h.call("owner", "shelf_save", { url: "https://example.com/motion/b" })).out.item.id;

  const prop = await h.call("janitor", "shelf_board_propose", { boards: [{ name: "Motion", intention: "Movement references.", itemIds: [a, b] }], note: "First set." });
  assert.equal(prop.isError, false, JSON.stringify(prop.out));
  assertResult("shelf_board_propose", prop.out);
  const list = await h.call("janitor", "shelf_proposals", { state: ["pending"] });
  assertResult("shelf_proposals", list.out);
  assert.equal(list.out.proposals.length, 1);

  // Not the janitor's to decide: the tool isn't even listed for it.
  const denied = await h.call("janitor", "shelf_proposal_decide", { id: prop.out.proposal.id, decision: "approve" });
  assert.match(denied.rpcError!.message, /unknown tool/);
  const grokDenied = await h.call("researcher", "shelf_board_propose", { boards: [{ name: "X", intention: "Y.", itemIds: [] }] });
  assert.match(grokDenied.rpcError!.message, /unknown tool/);

  const dec = await h.call("owner", "shelf_proposal_decide", { id: prop.out.proposal.id, decision: "approve" });
  assertResult("shelf_proposal_decide", dec.out);
  assert.equal(dec.out.proposal.state, "approved");
  const again = await h.call("owner", "shelf_proposal_decide", { id: prop.out.proposal.id, decision: "reject" });
  assert.equal(again.isError, true);
  assert.equal(again.out.error.code, "conflict");

  const boards = await h.call("reader", "shelf_boards", {});
  assertResult("shelf_boards", boards.out);
  assert.deepEqual(boards.out.boards.map((x: any) => [x.name, x.itemCount]), [["Motion", 2]]);
  const items = await h.call("reader", "shelf_board_items", { board: "motion" });
  assertResult("shelf_board_items", items.out);
  assert.ok(items.out.thirdParty);
  assert.equal(items.out.items[0].boards[0].name, "Motion");

  const c = (await h.call("writer", "shelf_save", { url: "https://example.com/motion/c" })).out.item.id;
  const filed = await h.call("janitor", "shelf_board_file", { board: "Motion", itemIds: [c, a] });
  assertResult("shelf_board_file", filed.out);
  assert.deepEqual(filed.out.changed, [c]);
  const unfiled = await h.call("janitor", "shelf_board_unfile", { board: "Motion", itemIds: [c] });
  assertResult("shelf_board_unfile", unfiled.out);

  const search = await h.call("researcher", "shelf_search", { q: "motion", mode: "word", board: "Motion" });
  assertResult("shelf_search", search.out);
  const recent = await h.call("researcher", "shelf_recent", { board: "Motion" });
  assertResult("shelf_recent", recent.out);
  assert.deepEqual(recent.out.items.map((i: any) => i.id).sort(), [a, b].sort());

  const access = await h.call("owner", "shelf_board_access", { board: "Motion", mode: "restricted", handles: ["writer"] });
  assertResult("shelf_board_access", access.out);
  const hidden = await h.call("researcher", "shelf_board_items", { board: "Motion" });
  assert.equal(hidden.out.error.code, "not-found");
  assert.deepEqual((await h.call("researcher", "shelf_boards", {})).out.boards, []);
  const archived = await h.call("owner", "shelf_boards", { includeArchived: true });
  assertResult("shelf_boards", archived.out);
  // One log line per call, never the arguments.
  assert.ok(!JSON.stringify(h.lines).includes("Movement references"));
});

// ---------------------------------------------------------------- his page

function pageSetup() {
  const fx = withJanitor(makeShelf({ embedder: fakeEmbedder() }));
  const lines: Array<Record<string, unknown>> = [];
  const app = createPage({ shelf: fx.shelf, now: () => Date.parse("2026-11-30T12:00:00Z"), timers: false, log: (l) => lines.push(l) });
  const origin = "http://localhost";
  const req = (path: string, init: RequestInit & { cookie?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    return app.request(`${origin}${path}`, { ...init, headers });
  };
  const session = async () => {
    const g = await req("/signin");
    const pre = /name="pre" value="([^"]+)"/.exec(await g.text())![1]!;
    const preCookie = g.headers.getSetCookie().find((c) => c.startsWith("tabor_pre="))!.split(";")[0]!;
    const res = await req("/signin", { method: "POST", cookie: preCookie, headers: { "content-type": "application/x-www-form-urlencoded", origin }, body: new URLSearchParams({ pre, key: fx.keys.owner! }).toString() });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`))!.split(";")[0]!;
    const page = await (await req("/", { cookie })).text();
    return { cookie, csrf: /<meta name="csrf" content="([^"]+)"/.exec(page)![1]! };
  };
  const form = (s: { cookie: string }, path: string, fields: Record<string, string>, headers: Record<string, string> = { origin }) =>
    req(path, { method: "POST", cookie: s.cookie, headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });
  return { ...fx, app, req, session, form, lines, origin };
}

test("page: a pending set shows as one card with names, intentions, counts and 3 escaped example titles; approve by form with CSRF", async () => {
  const h = pageSetup();
  const ids = Array.from({ length: 5 }, (_, i) => h.shelf.save({ actor: h.owner, url: `https://example.com/motion/page-${i}` }).item!.id);
  h.shelf.setEnrichment(ids[0]!, { state: "done", title: `<script>alert("x")</script> Springs`, description: "D.", classifiers: { type: "article", topics: ["motion"], source: "example.com", why: "W." } });
  const p = h.shelf.proposeBoardSet({ actor: h.janitor, boards: [
    { name: "Motion <b>refs</b>", intention: "Curves & timing.", itemIds: ids },
    { name: "Empty", intention: "Nothing yet.", itemIds: [] },
  ], note: "Proposed from 5 kept items." }).proposal;
  const s = await h.session();
  const html = await (await h.req("/", { cookie: s.cookie })).text();
  assert.match(html, /class="proposal"/);
  assert.match(html, /2 boards for the shelf, 5 items filed/);
  assert.match(html, /Motion &lt;b&gt;refs&lt;\/b&gt;/);
  assert.match(html, /Curves &amp; timing\./);
  assert.match(html, /5 items/);
  assert.ok(!html.includes("<script>alert"), "a hostile title is escaped");
  assert.match(html, /&lt;script&gt;alert/);
  const examples = /<ul class="pb-ex">(.*?)<\/ul>/s.exec(html)![1]!;
  assert.equal((examples.match(/<li>/g) ?? []).length, 3);
  assert.match(html, /Approve set/);
  assert.match(html, /Reject/);
  assert.match(html, /proposed by <span class="who">janitor<\/span>/);
  // The card shows on every tab.
  for (const tab of ["shelf", "tossed", "boards"]) assert.match(await (await h.req(`/?tab=${tab}`, { cookie: s.cookie })).text(), /class="proposal"/, tab);

  // No CSRF token, or another origin: refused, and nothing changes.
  assert.equal((await h.form(s, "/proposal", { id: p.id, decision: "approve" })).status, 403);
  assert.equal((await h.form(s, "/proposal", { id: p.id, decision: "approve", csrf: s.csrf }, { origin: "https://evil.example.com" })).status, 403);
  assert.equal((await h.form(s, "/proposal", { id: p.id, decision: "approve", csrf: s.csrf }, {})).status, 403, "no Origin");
  assert.equal(h.shelf.getProposal({ actor: h.owner, id: p.id })!.state, "pending");

  const ok = await h.form(s, "/proposal", { id: p.id, decision: "approve", csrf: s.csrf, back: "/?tab=boards" });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), "/?tab=boards");
  assert.equal(h.shelf.getProposal({ actor: h.owner, id: p.id })!.state, "approved");
  const boards = await (await h.req("/?tab=boards", { cookie: s.cookie })).text();
  assert.doesNotMatch(boards, /class="proposal"/);
  assert.match(boards, /Boards <span class="n" data-count="boards">2<\/span>/);
  assert.match(boards, /Motion &lt;b&gt;refs&lt;\/b&gt;<\/a><\/h3><span class="n">5 items/);
  // Rows carry their board chips, and the board filter narrows the shelf.
  const board = h.shelf.listBoards({ actor: h.owner })[0]!;
  const shelfTab = await (await h.req(`/?tab=shelf&board=${board.id}`, { cookie: s.cookie })).text();
  assert.match(shelfTab, /class="chip bchip"/);
  assert.equal((shelfTab.match(/class="row"/g) ?? []).length, 5);
  assert.ok(h.lines.some((l) => l.op === "proposal-approve" && l.ok === true));
  assert.ok(!JSON.stringify(h.lines).includes("Motion"), "the log never holds saved or proposed words");
});

test("page: a stale card (superseded before his tap) decides nothing and shows the newest; JSON reject; archived sets on the Boards tab", async () => {
  const h = pageSetup();
  const id = h.shelf.save({ actor: h.owner, url: "https://example.com/motion/one" }).item!.id;
  const v1 = h.shelf.proposeBoardSet({ actor: h.janitor, boards: [{ name: "First", intention: "One.", itemIds: [id] }] }).proposal;
  const s = await h.session();
  const v2 = h.shelf.proposeBoardSet({ actor: h.janitor, boards: [{ name: "Second", intention: "Two.", itemIds: [id] }] }).proposal;
  const stale = await h.form(s, "/proposal", { id: v1.id, decision: "approve", csrf: s.csrf, back: "/" });
  assert.equal(stale.status, 303);
  assert.equal(stale.headers.get("location"), "/?proposal=stale");
  assert.equal(h.shelf.listBoards({ actor: h.owner }).length, 0);
  const page = await (await h.req("/?proposal=stale", { cookie: s.cookie })).text();
  assert.match(page, /changed before your answer reached the shelf/);
  assert.match(page, /Board set v2/);

  const json = await h.req("/proposal", { method: "POST", cookie: s.cookie, headers: { "content-type": "application/json", origin: h.origin, "x-csrf-token": s.csrf }, body: JSON.stringify({ id: v2.id, decision: "approve" }) });
  assert.equal(json.status, 200);
  assert.deepEqual(await json.json(), { id: v2.id, state: "approved", boards: 1, archived: 0 });
  const v3 = h.shelf.proposeBoardSet({ actor: h.janitor, boards: [{ name: "Third", intention: "Three.", itemIds: [id] }] }).proposal;
  const conflict = await h.req("/proposal", { method: "POST", cookie: s.cookie, headers: { "content-type": "application/json", origin: h.origin, "x-csrf-token": s.csrf }, body: JSON.stringify({ id: v2.id, decision: "reject" }) });
  assert.equal(conflict.status, 409);
  const reject = await h.req("/proposal", { method: "POST", cookie: s.cookie, headers: { "content-type": "application/json", origin: h.origin, "x-csrf-token": s.csrf }, body: JSON.stringify({ id: v3.id, decision: "reject" }) });
  assert.deepEqual(await reject.json(), { id: v3.id, state: "rejected" });
  const v4 = h.shelf.proposeBoardSet({ actor: h.janitor, boards: [{ name: "Fourth", intention: "Four.", itemIds: [id] }] }).proposal;
  h.shelf.approveProposal({ actor: h.owner, id: v4.id });
  const arch = await (await h.req("/?tab=boards&archived=1", { cookie: s.cookie })).text();
  assert.match(arch, /Archived sets/);
  assert.match(arch, /Second/);
  assert.match(arch, /Fourth/);
  assert.doesNotMatch(await (await h.req("/?tab=boards", { cookie: s.cookie })).text(), /Second/);
});
