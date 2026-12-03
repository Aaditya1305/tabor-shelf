// A private or tossed item never reaches a non-owner key: not through get, recent, word, meaning or hybrid search,
// any filter or state filter, a snippet, a count, a save of the same link, or a tag. The owner sees everything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ShelfError, type Actor, type Filters } from "../src/store/store.ts";
import { fakeEmbedder, makeShelf } from "./helpers.ts";
import type { ItemState } from "../src/generated/types.ts";

const embedder = fakeEmbedder();
const f = makeShelf({ embedder });
const { shelf, owner, researcher, writer, reader, importer } = f;

interface Seeded { id: string; secret: string; hidden: boolean; url: string }
const seeded: Seeded[] = [];

// Every combination of visibility and state, each saved by researcher with a note, for writer, tagged to writer, enriched,
// embedded, with a word ("secret") unique to it so a snippet that leaks it is caught.
for (const visibility of ["shared", "private"] as const) {
  for (const state of ["suggested", "kept", "tossed"] as const) {
    const secret = `zz${visibility}${state}word`;
    const url = `https://example.com/${visibility}/${state}`;
    const id = shelf.save({ actor: researcher, url, note: `agent memory note ${secret}`, for: ["writer"], tags: ["writer"], source: "x-bookmarks" }).item!.id;
    shelf.setEnrichment(id, {
      state: "done", title: `Agent memory shelf ${secret}`, description: `About agents and memory. ${secret}`, model: "m",
      classifiers: { type: "article", topics: ["agents"], source: "example.com", why: `why ${secret}` },
    });
    shelf.setVector(id, embedder.model, (await embedder.embed(["agent memory shelf"]))[0]!);
    if (state === "kept") shelf.review({ actor: owner, ids: [id], action: "keep" });
    if (state === "tossed") shelf.review({ actor: owner, ids: [id], action: "toss" });
    if (visibility === "private") shelf.setVisibility({ actor: owner, id, visibility: "private" });
    seeded.push({ id, secret, url, hidden: visibility === "private" || state === "tossed" });
  }
}
// An idea saved privately by the owner, too.
const privateIdea = shelf.save({ actor: owner, text: "agent memory idea zzownerprivateidea" }).item!.id;
shelf.setVisibility({ actor: owner, id: privateIdea, visibility: "private" });
seeded.push({ id: privateIdea, secret: "zzownerprivateidea", url: "", hidden: true });

const hidden = seeded.filter((s) => s.hidden);
const visible = seeded.filter((s) => !s.hidden);
const nonOwners: Array<[string, Actor]> = [["researcher", researcher], ["writer", writer], ["reader", reader], ["importer", importer]];
const STATE_FILTERS: Array<ItemState[] | undefined> = [undefined, ["tossed"], ["suggested", "kept", "tossed"], ["kept"], ["suggested"]];
const FILTERS: Filters[] = [
  {}, { kind: "link" }, { kind: "idea" }, { type: "article" }, { topic: "agents" }, { source: "example.com" }, { source: "x-bookmarks" },
  { savedBy: "researcher" }, { savedBy: "owner" }, { notSavedBy: "writer" }, { for: "writer" }, { taggedTo: "writer" },
  { since: "2000-01-01" }, { until: "2999-12-31" },
];
const QUERIES = ["agent memory shelf", ...seeded.map((s) => s.secret), "zz", "why", "example"];

function assertNoLeak(label: string, text: string, ids: string[]) {
  for (const h of hidden) {
    assert.ok(!ids.includes(h.id), `${label}: hidden item ${h.secret} returned`);
    assert.ok(!text.includes(h.secret), `${label}: hidden text ${h.secret} leaked`);
  }
}

test("seed: 7 items, 5 hidden from agents (3 private, 1 shared but tossed, the owner's private idea)", () => {
  assert.equal(seeded.length, 7);
  assert.equal(hidden.length, 5);
});

test("get: a non-owner gets null for every hidden item; the owner gets each", () => {
  for (const [name, a] of nonOwners) {
    for (const h of hidden) assert.equal(shelf.get({ actor: a, id: h.id }), null, `${name} got ${h.secret}`);
    for (const v of visible) assert.ok(shelf.get({ actor: a, id: v.id }), `${name} can't see ${v.secret}`);
  }
  for (const s of seeded) assert.ok(shelf.get({ actor: owner, id: s.id }));
});

test("recent: no filter or state filter shows a hidden item to a non-owner, and total counts only visible ones", () => {
  let checks = 0;
  for (const [name, a] of nonOwners) {
    for (const filters of FILTERS) {
      for (const state of STATE_FILTERS) {
        const r = shelf.recent({ actor: a, ...filters, ...(state ? { state } : {}), limit: 50 });
        assertNoLeak(`${name} recent ${JSON.stringify({ filters, state })}`, JSON.stringify(r), r.items.map((i) => i.id));
        assert.equal(r.total, r.items.length);
        assert.ok(r.total <= visible.length);
        checks++;
      }
    }
  }
  assert.ok(checks >= 200, `${checks} checks`);
  // The owner, asking for every state, sees all seven.
  assert.equal(shelf.recent({ actor: owner, state: ["suggested", "kept", "tossed"], limit: 50 }).total, 7);
  assert.equal(shelf.recent({ actor: researcher, state: ["suggested", "kept", "tossed"] }).total, visible.length);
});

test("search: word, meaning and hybrid, with every filter and state filter, never return or quote a hidden item", async () => {
  let checks = 0;
  for (const [name, a] of nonOwners) {
    for (const mode of ["word", "meaning", "hybrid"] as const) {
      for (const q of QUERIES) {
        for (const filters of [...FILTERS, { state: ["tossed"] as ItemState[] }, { state: ["suggested", "kept", "tossed"] as ItemState[] }]) {
          const r = await shelf.search({ actor: a, q, mode, ...filters, limit: 50 });
          assertNoLeak(`${name} ${mode} "${q}" ${JSON.stringify(filters)}`, JSON.stringify(r), r.hits.map((h) => h.item.id));
          assert.ok(r.total <= visible.length, `${name} ${mode} "${q}": total ${r.total} counts hidden items`);
          checks++;
        }
      }
    }
  }
  assert.ok(checks >= 1000, `${checks} checks`);
  // Not vacuous: each mode finds exactly the visible items for an agent.
  for (const mode of ["word", "meaning", "hybrid"] as const) {
    const r = await shelf.search({ actor: researcher, q: "agent memory shelf", mode });
    assert.deepEqual(r.hits.map((h) => h.item.id).sort(), visible.map((v) => v.id).sort(), mode);
    assert.equal(r.total, visible.length);
  }
  // The owner finds a hidden one by its own word.
  const own = await shelf.search({ actor: owner, q: hidden[0]!.secret, mode: "word", state: ["suggested", "kept", "tossed"] });
  assert.equal(own.hits[0]?.item.id, hidden[0]!.id);
});

test("save of a hidden link by a non-owner: the saver is recorded, the item is not returned", () => {
  for (const h of hidden.filter((x) => x.url)) {
    const r = shelf.save({ actor: writer, url: h.url });
    assert.equal(r.outcome, "added-saver");
    assert.equal(r.item, undefined);
    assert.equal(r.hidden, true);
    assertNoLeak("save", JSON.stringify(r), []);
    const again = shelf.save({ actor: writer, url: h.url });
    assert.equal(again.outcome, "already-saved");
    assert.equal(again.item, undefined);
  }
  // The owner still sees it tossed or private, now with writer as a saver.
  const one = shelf.get({ actor: owner, id: hidden[0]!.id })!;
  assert.ok(one.savers.some((s) => s.by === "writer"));
});

test("tag and saveMany: a hidden item can't be reached by id or link", () => {
  for (const h of hidden) {
    assert.throws(() => shelf.tag({ actor: researcher, id: h.id, handles: ["kit-lead"] }), (e) => e instanceof ShelfError && e.code === "not-found");
  }
  const many = shelf.saveMany({ actor: researcher, items: hidden.filter((x) => x.url).map((x) => ({ url: x.url })) });
  assertNoLeak("saveMany", JSON.stringify(many), many.flatMap((m) => (m.ok && m.item ? [m.item.id] : [])));
});

test("a tossed item comes back to agents when the owner keeps it; a private one when he shares it", () => {
  const t = seeded.find((s) => s.secret === "zzsharedtossedword")!;
  const p = seeded.find((s) => s.secret === "zzprivatekeptword")!;
  shelf.review({ actor: owner, ids: [t.id], action: "keep" });
  shelf.setVisibility({ actor: owner, id: p.id, visibility: "shared" });
  assert.ok(shelf.get({ actor: researcher, id: t.id }));
  assert.ok(shelf.get({ actor: researcher, id: p.id }));
});
