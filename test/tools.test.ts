// The MCP tools through POST /mcp: every tool's happy path and main refusals, every real answer checked against its
// contract result schema, thirdParty wherever saved words travel, private and tossed items never reaching a non-owner
// (search, recent, get, context, cite, and the save echo), mentions on tag and on a save's for, imports, Pacific days.
import assert from "node:assert/strict";
import test from "node:test";
import { listRows } from "../src/mentions/index.ts";
import { THIRD_PARTY_RULE } from "../src/tools/third-party.ts";
import { makeShelf } from "./helpers.ts";
import { assertResult, harness } from "./server-harness.ts";

const URL_A = "https://example.com/posts/springy-easing?utm_source=feed";
const URL_B = "https://example.org/notes/kitchen-bread";

function hasThirdParty(out: any, fields: string[] = ["title", "description", "classifiers.why"]) {
  assert.ok(out.thirdParty, "no thirdParty");
  assert.equal(out.thirdParty.rule, THIRD_PARTY_RULE);
  for (const f of fields) assert.ok(out.thirdParty.fields.includes(f), `thirdParty lacks ${f}`);
}

test("shelf_save: created, added-saver, already-saved; the item comes back pending with thirdParty", async () => {
  const h = harness();
  const a = await h.call("researcher", "shelf_save", { url: URL_A, note: "Spring curves for cards." });
  assert.equal(a.isError, false);
  assertResult("shelf_save", a.out);
  assert.equal(a.out.outcome, "created");
  assert.equal(a.out.item.state, "suggested");
  assert.equal(a.out.item.enrichment.state, "pending");
  assert.equal(a.out.item.url, "https://example.com/posts/springy-easing");
  hasThirdParty(a.out);
  const b = await h.call("writer", "shelf_save", { url: URL_A });
  assertResult("shelf_save", b.out);
  assert.equal(b.out.outcome, "added-saver");
  const c = await h.call("writer", "shelf_save", { url: URL_A });
  assert.equal(c.out.outcome, "already-saved");
  const own = await h.call("owner", "shelf_save", { text: "A shelf of agent memory, sorted by taste." });
  assertResult("shelf_save", own.out);
  assert.equal(own.out.item.state, "kept");
});

test("shelf_save refusals: both url and text, neither, a denied host, an unknown argument, a read-only key", async () => {
  const h = harness();
  for (const args of [{ url: URL_A, text: "x" }, {}, { url: "https://denied.example.com/x" }]) {
    const r = await h.call("researcher", "shelf_save", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.ok(["invalid", "denied-host"].includes(r.out.error.code));
  }
  const extra = await h.call("researcher", "shelf_save", { url: URL_A, bogus: 1 });
  assert.equal(extra.isError, true);
  assert.equal(extra.out.error.code, "invalid");
  const ro = await h.call("reader", "shelf_save", { url: URL_A });
  assert.ok(ro.rpcError, "a read-only key isn't shown shelf_save");
  assert.match(ro.rpcError!.message, /unknown tool/);
});

test("a non-owner saving a private or tossed link gets an echo of its own save: no id, nothing of the hidden item", async () => {
  const h = harness();
  const priv = (await h.call("owner", "shelf_save", { url: URL_A, note: "Mine, private." })).out.item;
  await h.call("owner", "shelf_set_visibility", { id: priv.id, visibility: "private" });
  const tossed = (await h.call("researcher", "shelf_save", { url: URL_B })).out.item;
  await h.call("owner", "shelf_review", { ids: [tossed.id], action: "toss" });
  h.shelf.setEnrichment(priv.id, { state: "done", title: "Secret title", description: "Secret description.", classifiers: { type: "article", topics: ["motion"], source: "example.com", why: "Secret why." } });

  for (const url of [URL_A, URL_B]) {
    const r = await h.call("writer", "shelf_save", { url, note: "Found this.", for: ["researcher"] });
    assert.equal(r.isError, false);
    assertResult("shelf_save", r.out);
    assert.equal(r.out.outcome, "created");
    assert.equal(r.out.item, undefined);
    assert.deepEqual(r.out.echo, { kind: "link", url: url.split("?")[0], note: "Found this.", for: ["researcher"], tags: [], state: "suggested" });
    const text = JSON.stringify(r.out);
    for (const leak of [priv.id, tossed.id, "Secret", "Mine, private", "owner"]) assert.ok(!text.includes(leak), `echo leaks ${leak}`);
    assert.equal(r.out.mentions, undefined, "no mention names a hidden item");
  }
  // And through /v1/save: no id.
  const rest = await h.post("/v1/save", h.keys.writer!, { url: URL_A });
  assert.deepEqual(await rest.json(), { outcome: "created", state: "suggested", message: "Saved to your shelf" });
  assert.equal(listRows(h.shelf.db).length, 0);
});

test("private and tossed items never reach a non-owner through any read tool", async () => {
  const h = harness();
  const kept = (await h.call("owner", "shelf_save", { url: "https://example.com/design/grid-layout", note: "design grid" })).out.item;
  const priv = (await h.call("owner", "shelf_save", { url: "https://example.com/design/private-grid", note: "design grid private" })).out.item;
  await h.call("owner", "shelf_set_visibility", { id: priv.id, visibility: "private" });
  const tossed = (await h.call("researcher", "shelf_save", { url: "https://example.com/design/tossed-grid", note: "design grid tossed" })).out.item;
  await h.call("owner", "shelf_review", { ids: [tossed.id], action: "toss" });
  const hidden = [priv.id, tossed.id];
  const check = (out: unknown) => { for (const id of hidden) assert.ok(!JSON.stringify(out).includes(id), `leaked ${id}`); };
  for (const who of ["researcher", "reader"]) {
    for (const mode of ["word", "meaning", "hybrid"]) {
      for (const state of [undefined, ["tossed"], ["suggested", "kept", "tossed"]]) {
        const r = await h.call(who, "shelf_search", { q: "design grid", mode, ...(state ? { state } : {}) });
        assert.equal(r.isError, false);
        assertResult("shelf_search", r.out);
        check(r.out);
      }
    }
    const recent = await h.call(who, "shelf_recent", { state: ["suggested", "kept", "tossed"] });
    assertResult("shelf_recent", recent.out);
    check(recent.out);
    assert.ok(JSON.stringify(recent.out).includes(kept.id));
    for (const id of hidden) {
      const g = await h.call(who, "shelf_get", { id });
      assertResult("shelf_get", g.out);
      assert.deepEqual({ id: g.out.id, notFound: g.out.notFound }, { id, notFound: true });
    }
    const ctx = await h.call(who, "shelf_context", { q: "design grid" });
    assertResult("shelf_context", ctx.out);
    check(ctx.out);
  }
  // The owner sees them all.
  const all = await h.call("owner", "shelf_recent", { state: ["suggested", "kept", "tossed"] });
  for (const id of hidden) assert.ok(JSON.stringify(all.out).includes(id));
});

test("shelf_search and shelf_recent: hits with scores, snippets, totals, notSavedBy, and thirdParty", async () => {
  const h = harness();
  await h.call("researcher", "shelf_save", { url: "https://example.com/a", note: "bread recipe from the kitchen" });
  await h.call("writer", "shelf_save", { url: "https://example.com/b", note: "soup cooking notes" });
  const s = await h.call("writer", "shelf_search", { q: "bread", mode: "word" });
  assertResult("shelf_search", s.out);
  assert.equal(s.out.hits.length, 1);
  assert.ok(s.out.hits[0].snippet.includes("[bread]"));
  hasThirdParty(s.out, ["title", "description", "classifiers.why", "snippet"]);
  const m = await h.call("writer", "shelf_search", { q: "kitchen cooking", mode: "meaning" });
  assertResult("shelf_search", m.out);
  const r = await h.call("writer", "shelf_recent", { notSavedBy: "writer" });
  assertResult("shelf_recent", r.out);
  assert.equal(r.out.items.length, 1);
  assert.equal(r.out.items[0].savers[0].by, "researcher");
  assert.equal(r.out.total, 1);
  hasThirdParty(r.out);
  const bad = await h.call("writer", "shelf_search", { q: "" });
  assert.equal(bad.isError, true);
});

test("a bare date in since and until is an America/Los_Angeles day", async () => {
  let now = new Date("2030-01-02T07:30:00Z"); // 23:30 on Jan 1 in Los Angeles, already Jan 2 in UTC
  const h = harness({ shelf: { now: () => now } });
  const late = (await h.call("researcher", "shelf_save", { url: "https://example.com/late-night", note: "late night reading" })).out.item;
  now = new Date("2030-01-02T09:00:00Z"); // 01:00 on Jan 2 in Los Angeles
  const early = (await h.call("researcher", "shelf_save", { url: "https://example.com/early-morning" })).out.item;
  const day = async (d: string) => (await h.call("writer", "shelf_recent", { since: d, until: d })).out.items.map((i: any) => i.id);
  assert.deepEqual(await day("2030-01-01"), [late.id]);
  assert.deepEqual(await day("2030-01-02"), [early.id]);
  const s = await h.call("writer", "shelf_search", { q: "late night", mode: "word", until: "2030-01-01" });
  assert.equal(s.out.hits.length, 1);
  const iso = await h.call("writer", "shelf_recent", { since: "2030-01-02T08:00:00Z" });
  assert.deepEqual(iso.out.items.map((i: any) => i.id), [early.id]);
});

test("shelf_tag queues mentions for the newly tagged handles; unknown handles are reported, not sent", async () => {
  const h = harness();
  const item = (await h.call("researcher", "shelf_save", { url: URL_A })).out.item;
  const t = await h.call("researcher", "shelf_tag", { id: item.id, handles: ["writer", "zed"], note: "for the card flip" });
  assertResult("shelf_tag", t.out);
  assert.deepEqual(t.out.added, ["writer", "zed"]);
  assert.deepEqual(t.out.mentions, { queued: ["writer"], unknown: ["zed"] });
  hasThirdParty(t.out);
  const rows = listRows(h.shelf.db);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.handles, ["writer"]);
  assert.equal(rows[0]!.taggedBy, "researcher");
  assert.equal(h.kicks.n, 1);
  const again = await h.call("researcher", "shelf_tag", { id: item.id, handles: ["writer"] });
  assert.deepEqual(again.out.added, []);
  assert.deepEqual(again.out.mentions, { queued: [], unknown: [] });
  assert.equal(listRows(h.shelf.db).length, 1);
  const missing = await h.call("researcher", "shelf_tag", { id: "01JZ0000000000000000000009", handles: ["writer"] });
  assert.equal(missing.isError, true);
  assert.equal(missing.out.error.code, "not-found");
});

test("for and tags on a save queue one mention for the new handles", async () => {
  const h = harness();
  const r = await h.call("researcher", "shelf_save", { url: URL_A, note: "look", for: ["writer"], tags: ["owner", "nobody"] });
  assertResult("shelf_save", r.out);
  assert.deepEqual(r.out.mentions, { queued: ["writer", "owner"], unknown: ["nobody"] });
  assert.deepEqual(listRows(h.shelf.db).map((x) => x.handles), [["writer", "owner"]]);
  const again = await h.call("researcher", "shelf_save", { url: URL_A, for: ["writer"] });
  assert.equal(again.out.outcome, "already-saved");
  assert.deepEqual(again.out.mentions, { queued: [], unknown: [] });
  assert.equal(listRows(h.shelf.db).length, 1);
});

test("shelf_save_many: each entry its own outcome, echo or error", async () => {
  const h = harness();
  const priv = (await h.call("owner", "shelf_save", { url: URL_B })).out.item;
  await h.call("owner", "shelf_set_visibility", { id: priv.id, visibility: "private" });
  const r = await h.call("researcher", "shelf_save_many", { items: [{ url: URL_A, for: ["writer"] }, { url: URL_B }, { url: "https://denied.example.com/x" }, { text: "an idea" }, { url: URL_A }] });
  assert.equal(r.isError, false);
  assertResult("shelf_save_many", r.out);
  const res = r.out.results;
  assert.deepEqual(res.map((x: any) => [x.index, x.ok, x.outcome ?? x.error.code]), [[0, true, "created"], [1, true, "created"], [2, false, "denied-host"], [3, true, "created"], [4, true, "already-saved"]]);
  assert.ok(res[1].echo && !res[1].item);
  assert.ok(!JSON.stringify(r.out).includes(priv.id));
  assert.deepEqual(res[0].mentions, { queued: ["writer"], unknown: [] });
  hasThirdParty(r.out);
  const tooMany = await h.call("researcher", "shelf_save_many", { items: Array.from({ length: 101 }, (_, i) => ({ text: `idea ${i}` })) });
  assert.equal(tooMany.isError, true);
});

test("imports: onBehalfOf needs shelf:import:<source>; with it the server starts a run and the saves are the owner's", async () => {
  const h = harness();
  const refused = await h.call("researcher", "shelf_save", { url: URL_A, onBehalfOf: "owner", source: "x-bookmarks" });
  assert.equal(refused.isError, true);
  assert.equal(refused.out.error.code, "forbidden");
  const r = await h.call("importer", "shelf_save_many", { items: [{ url: URL_A }, { url: URL_B }], onBehalfOf: "owner", source: "x-bookmarks" });
  assertResult("shelf_save_many", r.out);
  assert.match(r.out.importRun, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  for (const x of r.out.results) {
    assert.equal(x.item.state, "kept");
    assert.deepEqual([x.item.savers[0].by, x.item.savers[0].via, x.item.savers[0].source], ["owner", "researcher", "x-bookmarks"]);
  }
  const next = await h.call("importer", "shelf_save", { url: "https://example.com/c", onBehalfOf: "owner", source: "x-bookmarks", importRun: r.out.importRun });
  assertResult("shelf_save", next.out);
  assert.equal(next.out.importRun, r.out.importRun);
  h.shelf.rollbackImport({ actor: h.importer, runId: r.out.importRun });
  assert.equal((await h.call("owner", "shelf_recent", {})).out.items.length, 0);
});

test("shelf_get, shelf_vocabulary, shelf_review and shelf_set_visibility", async () => {
  const h = harness();
  const item = (await h.call("researcher", "shelf_save", { url: URL_A })).out.item;
  const g = await h.call("writer", "shelf_get", { id: item.id });
  assertResult("shelf_get", g.out);
  assert.equal(g.out.item.id, item.id);
  hasThirdParty(g.out);
  const v = await h.call("reader", "shelf_vocabulary", {});
  assertResult("shelf_vocabulary", v.out);
  assert.ok(v.out.topics.length > 30);
  const rv = await h.call("owner", "shelf_review", { ids: [item.id, "01JZ0000000000000000000009"], action: "keep" });
  assertResult("shelf_review", rv.out);
  assert.deepEqual(rv.out.updated, [{ id: item.id, state: "kept" }]);
  assert.deepEqual(rv.out.skipped, [{ id: "01JZ0000000000000000000009", reason: "not-found" }]);
  const sv = await h.call("owner", "shelf_set_visibility", { id: item.id, visibility: "private" });
  assertResult("shelf_set_visibility", sv.out);
  assert.equal(sv.out.changed, true);
  hasThirdParty(sv.out);
  for (const tool of ["shelf_review", "shelf_set_visibility"]) {
    const r = await h.call("researcher", tool, tool === "shelf_review" ? { ids: [item.id], action: "toss" } : { id: item.id, visibility: "shared" });
    assert.ok(r.rpcError, `${tool} isn't shown to a non-owner key`);
  }
});

test("shelf_context: kept items only, compact, the owner's notes, for-handle items first, thirdParty", async () => {
  const h = harness();
  const kept = (await h.call("owner", "shelf_save", { url: "https://example.com/motion/springs", note: "use for the card flip" })).out.item;
  h.shelf.setEnrichment(kept.id, { state: "done", title: "Springs in UI", description: "On spring curves.", classifiers: { type: "article", topics: ["motion", "ui"], source: "example.com", why: "A motion reference." } });
  const forMuse = (await h.call("researcher", "shelf_save", { url: "https://example.com/motion/for-writer", for: ["writer"] })).out.item;
  await h.call("owner", "shelf_review", { ids: [forMuse.id], action: "keep" });
  await h.call("researcher", "shelf_save", { url: "https://example.com/motion/just-suggested" });
  const r = await h.call("writer", "shelf_context", { for: "writer" });
  assertResult("shelf_context", r.out);
  hasThirdParty(r.out, ["title", "description", "why"]);
  assert.deepEqual(r.out.items.map((i: any) => i.id), [forMuse.id, kept.id]);
  const k = r.out.items[1];
  assert.deepEqual(k, { id: kept.id, kind: "link", title: "Springs in UI", url: "https://example.com/motion/springs", description: "On spring curves.", type: "article", why: "A motion reference.", topics: ["motion", "ui"], savedBy: ["owner"], celloNotes: ["use for the card flip"] });
  const topic = await h.call("writer", "shelf_context", { topic: "motion", limit: 5 });
  assert.deepEqual(topic.out.items.map((i: any) => i.id), [kept.id]);
  const over = await h.call("writer", "shelf_context", { limit: 41 });
  assert.equal(over.isError, true);
});

test("shelf_cite records citations for visible items, once per item and work; read-only keys can't cite", async () => {
  const h = harness();
  const a = (await h.call("researcher", "shelf_save", { url: URL_A })).out.item;
  const priv = (await h.call("owner", "shelf_save", { url: URL_B })).out.item;
  await h.call("owner", "shelf_set_visibility", { id: priv.id, visibility: "private" });
  const r = await h.call("writer", "shelf_cite", { work: { ticket: "APP-20" }, itemIds: [a.id, priv.id], note: "drew the easing from it" });
  assertResult("shelf_cite", r.out);
  assert.deepEqual(r.out, { recorded: 1, skipped: [{ id: priv.id, reason: "not-found" }] });
  const again = await h.call("writer", "shelf_cite", { work: { ticket: "APP-20" }, itemIds: [a.id] });
  assert.deepEqual(again.out, { recorded: 0, skipped: [{ id: a.id, reason: "already-cited" }] });
  const url = await h.call("writer", "shelf_cite", { work: { url: "https://example.com/work/page" }, itemIds: [a.id] });
  assert.equal(url.out.recorded, 1);
  const none = await h.call("writer", "shelf_cite", { work: {}, itemIds: [a.id] });
  assert.equal(none.isError, true);
  const ro = await h.call("reader", "shelf_cite", { work: { ticket: "APP-20" }, itemIds: [a.id] });
  assert.ok(ro.rpcError);
  const rows = h.shelf.db.prepare("SELECT item_id, work_ticket, work_url, by, key_name FROM citations ORDER BY at").all();
  assert.equal(rows.length, 2);
});

test("a short link on the resolver's hosts is expanded before the save", async () => {
  const h = harness({ deps: { resolver: { handles: (u) => u.startsWith("https://t.co/"), resolve: async () => "https://x.com/sampleuser/status/1234567890" } } });
  const r = await h.call("researcher", "shelf_save", { url: "https://t.co/abc123" });
  assertResult("shelf_save", r.out);
  assert.equal(r.out.item.url, "https://x.com/sampleuser/status/1234567890");
  const failing = harness({ deps: { resolver: { handles: () => true, resolve: async () => { throw new Error("x"); } } } });
  const f = await failing.call("researcher", "shelf_save", { url: "https://t.co/abc123" });
  assert.equal(f.out.error.code, "needs-resolve");
  const other = await h.call("researcher", "shelf_save", { url: "https://bit.ly/abc" });
  assert.equal(other.out.error.code, "needs-resolve");
});

test("shelf_keys: the owner sees every key's use from the audit, never a key or hash; other keys aren't shown it", async () => {
  const h = harness();
  await h.call("researcher", "shelf_save", { url: URL_A });
  await h.call("researcher", "shelf_recent", {});
  h.shelf.revokeKey("writer");
  const r = await h.call("owner", "shelf_keys", {});
  assert.equal(r.isError, false);
  assertResult("shelf_keys", r.out);
  const byName = Object.fromEntries(r.out.keys.map((k: any) => [k.name, k]));
  assert.deepEqual(Object.keys(byName).sort(), ["enricher", "researcher", "researcher-import", "writer", "owner", "reader"].sort());
  assert.equal(byName.researcher.callsLast7d, 2);
  assert.equal(typeof byName.researcher.lastUsedAt, "string");
  assert.equal(byName.reader.lastUsedAt, null);
  assert.equal(byName.reader.callsLast7d, 0);
  assert.equal(byName.writer.revoked, true);
  assert.equal(byName.researcher.revoked, false);
  assert.deepEqual(byName.owner.scopes, ["shelf:read", "shelf:write", "shelf:owner"]);
  const text = JSON.stringify(r.out);
  for (const [, key] of Object.entries(h.keys)) assert.ok(!text.includes(key), "a key leaked");
  const hashes = (h.shelf.db.prepare("SELECT hash FROM keys").all() as Array<{ hash: string }>).map((x) => x.hash);
  for (const hash of hashes) assert.ok(!text.includes(hash), "a hash leaked");
  assert.ok(!/hash|tsk_/.test(text));
  for (const who of ["researcher", "reader", "importer"]) {
    assert.ok(!(await h.list(who)).some((t) => t.name === "shelf_keys"), `${who} lists shelf_keys`);
    const denied = await h.call(who, "shelf_keys", {});
    assert.match(denied.rpcError!.message, /unknown tool/);
  }
});

test("shelf_keys: citedWorkLast7d counts each key's distinct cited works in the last 7 days; the owner sees it, no other key does", async () => {
  let now = new Date("2026-11-01T00:00:00Z");
  const h = harness({ shelf: { now: () => now } });
  const a = (await h.call("owner", "shelf_save", { url: URL_A })).out.item.id;
  const b = (await h.call("owner", "shelf_save", { url: "https://example.org/synthetic/b" })).out.item.id;
  // An old citation, outside the window; the citations table stamps with its own clock, so it's written by hand.
  h.shelf.db.prepare(`INSERT INTO citations (id, item_id, work_ticket, work_url, work_key, note, by, key_name, at)
    VALUES ('01JOLDCITATION000000000001', ?, 'APP-9', NULL, 'APP-9|', NULL, 'researcher', 'researcher', '2026-10-01T00:00:00.000Z')`).run(a);
  now = new Date();
  await h.call("researcher", "shelf_cite", { work: { ticket: "APP-1" }, itemIds: [a, b] });
  await h.call("researcher", "shelf_cite", { work: { ticket: "APP-2" }, itemIds: [a] });
  await h.call("researcher", "shelf_cite", { work: { ticket: "APP-2", url: "https://example.org/synthetic/page" }, itemIds: [b] });
  await h.call("writer", "shelf_cite", { work: { url: "https://example.org/synthetic/page" }, itemIds: [b] });
  const r = await h.call("owner", "shelf_keys", {});
  assert.equal(r.isError, false);
  assertResult("shelf_keys", r.out);
  const byName = Object.fromEntries(r.out.keys.map((k: any) => [k.name, k]));
  assert.equal(byName.researcher.citedWorkLast7d, 3, "APP-1, APP-2 and APP-2 with a url; not the October one");
  assert.equal(byName.writer.citedWorkLast7d, 1);
  assert.equal(byName.owner.citedWorkLast7d, 0);
  assert.equal(byName.reader.citedWorkLast7d, 0);
  for (const who of ["researcher", "writer", "reader", "importer"]) {
    const denied = await h.call(who, "shelf_keys", {});
    assert.match(denied.rpcError!.message, /unknown tool/, who);
  }
  assert.throws(() => h.shelf.keyUsage(h.writer), /owner key only/);
});

test("keyUsage answers citedWorkLast7d 0 on a db with no citations table", () => {
  const fx = makeShelf();
  assert.ok(fx.shelf.keyUsage(fx.owner).every((k) => k.citedWorkLast7d === 0));
});

test("keyUsage refuses a non-owner in the store itself, and counts only the last 7 days", () => {
  let now = new Date("2026-11-01T00:00:00Z");
  const h = harness({ shelf: { now: () => now } });
  h.shelf.recent({ actor: h.researcher });
  now = new Date("2026-11-20T00:00:00Z");
  h.shelf.recent({ actor: h.researcher });
  const researcher = h.shelf.keyUsage(h.owner).find((k) => k.name === "researcher")!;
  assert.equal(researcher.callsLast7d, 1);
  assert.equal(researcher.lastUsedAt, "2026-11-20T00:00:00.000Z");
  assert.throws(() => h.shelf.keyUsage(h.researcher), /owner key only/);
});
