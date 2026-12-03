// Search: a word query and a meaning query each find a seeded item the other misses, hybrid (RRF, k = 60) finds
// both, and every filter narrows. Uses the deterministic fake embedder; the real MiniLM runs only with TABOR_REAL_EMBED=1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RRF_K, ShelfError } from "../src/store/store.ts";
import { assertContractItem, fakeEmbedder, makeShelf } from "./helpers.ts";

async function seed() {
  const embedder = fakeEmbedder();
  const f = makeShelf({ embedder });
  const { shelf, researcher, writer, owner } = f;
  const embed = async (id: string, text: string) => shelf.setVector(id, embedder.model, (await embedder.embed([text]))[0]!);
  // Meaning only: about cars, but never says "car".
  const automobile = shelf.save({ actor: researcher, text: "Automobile maintenance checklist for the weekend", for: ["writer"] }).item!;
  await embed(automobile.id, automobile.text!);
  // Words only: a made-up token the embedder has no meaning for.
  const token = shelf.save({ actor: writer, url: "https://example.com/zxqv-protocol", note: "the zxqv protocol notes" }).item!;
  await embed(token.id, "the zxqv protocol notes");
  // Neither.
  const bread = shelf.save({ actor: owner, url: "https://example.org/bread", note: "sourdough baking" }).item!;
  await embed(bread.id, "sourdough baking");
  shelf.setEnrichment(bread.id, { state: "done", description: "A bread recipe.", classifiers: { type: "article", topics: ["learning"], source: "example.org", why: "Baking." } });
  shelf.tag({ actor: owner, id: token.id, handles: ["kit-lead"] });
  return { ...f, embedder, automobile, token, bread };
}

test("word finds the token item but not the car item; meaning the reverse; hybrid finds both", async () => {
  const { shelf, researcher, automobile, token, bread } = await seed();
  const q = "car zxqv";
  const word = await shelf.search({ actor: researcher, q, mode: "word" });
  const meaning = await shelf.search({ actor: researcher, q, mode: "meaning" });
  const hybrid = await shelf.search({ actor: researcher, q });
  assert.deepEqual(word.hits.map((h) => h.item.id), [token.id]);
  assert.deepEqual(meaning.hits.map((h) => h.item.id), [automobile.id]);
  assert.equal(hybrid.mode, "hybrid");
  assert.deepEqual(hybrid.hits.map((h) => h.item.id).sort(), [automobile.id, token.id].sort());
  assert.ok(!hybrid.hits.some((h) => h.item.id === bread.id));
  // Each is first in its own list, so each fuses to 1 / (60 + 1).
  for (const h of hybrid.hits) assert.equal(h.score, 1 / (RRF_K + 1));
  assert.match(word.hits[0]!.snippet!, /\[zxqv\]/);
  for (const h of hybrid.hits) assertContractItem(h.item);
});

test("hybrid ranks an item found by both lists above one found by one", async () => {
  const { shelf, researcher, automobile, embedder } = await seed();
  const both = shelf.save({ actor: researcher, text: "car engine tuning guide" }).item!;
  shelf.setVector(both.id, embedder.model, (await embedder.embed([both.text!]))[0]!);
  const r = await shelf.search({ actor: researcher, q: "car" });
  assert.equal(r.hits[0]!.item.id, both.id);
  assert.ok(r.hits.some((h) => h.item.id === automobile.id));
  assert.ok(r.hits[0]!.score > r.hits[1]!.score);
});

test("filters: kind, type, topic, source, savedBy, notSavedBy, for, taggedTo, state, since, until, limit", async () => {
  const { shelf, researcher, owner, automobile, token, bread } = await seed();
  const ids = async (extra: Record<string, unknown>, q = "car zxqv sourdough baking automobile") =>
    (await shelf.search({ actor: owner, q, ...extra })).hits.map((h) => h.item.id).sort();
  const all = [automobile.id, token.id, bread.id].sort();
  assert.deepEqual(await ids({}), all);
  assert.deepEqual(await ids({ kind: "idea" }), [automobile.id]);
  assert.deepEqual(await ids({ type: "article" }), [bread.id]);
  assert.deepEqual(await ids({ topic: "learning" }), [bread.id]);
  assert.deepEqual(await ids({ source: "example.org" }), [bread.id]);
  assert.deepEqual(await ids({ source: "www.example.com" }), [token.id], "host filter ignores www.");
  assert.deepEqual(await ids({ savedBy: "writer" }), [token.id]);
  assert.deepEqual(await ids({ notSavedBy: "owner" }), [automobile.id, token.id].sort(), "what others saved");
  assert.deepEqual(await ids({ for: "writer" }), [automobile.id]);
  assert.deepEqual(await ids({ taggedTo: "kit-lead" }), [token.id]);
  assert.deepEqual(await ids({ state: ["kept"] }), [bread.id]);
  assert.deepEqual(await ids({ since: "2999-01-01" }), []);
  assert.deepEqual(await ids({ until: "2000-01-01" }), []);
  const today = new Date().toISOString().slice(0, 10);
  assert.deepEqual(await ids({ since: today, until: today }), all, "a bare date covers the whole UTC day");
  assert.equal((await shelf.search({ actor: owner, q: "car zxqv sourdough", limit: 1 })).hits.length, 1);
  assert.equal((await shelf.search({ actor: owner, q: "car zxqv sourdough", limit: 1 })).total, 3);
  // Recent shares the filters.
  assert.deepEqual(shelf.recent({ actor: researcher, savedBy: "writer" }).items.map((i) => i.id), [token.id]);
  assert.deepEqual(shelf.recent({ actor: researcher }).items.map((i) => i.id), [bread.id, token.id, automobile.id], "newest first");
  for (const bad of [{ limit: 0 }, { limit: 51 }, { type: "nope" }, { topic: "nope" }, { savedBy: "Bad Handle" }, { since: "yesterday" }, { state: [] }, { mode: "fuzzy" }]) {
    await assert.rejects(shelf.search({ actor: owner, q: "car", ...(bad as object) }), (e) => e instanceof ShelfError && e.code === "invalid", JSON.stringify(bad));
  }
});

test("word search treats the query as words, not FTS syntax", async () => {
  const { shelf, researcher } = await seed();
  for (const q of ['"unclosed', "zxqv OR", "NEAR(a b)", "col:zxqv", "*", "-zxqv", "zxqv^"]) {
    const r = await shelf.search({ actor: researcher, q, mode: "word" });
    assert.ok(Array.isArray(r.hits), q);
  }
  assert.equal((await shelf.search({ actor: researcher, q: "col:zxqv", mode: "word" })).hits.length, 1);
});

test("without an embedder: meaning search is refused, hybrid falls back to words and says so", async () => {
  const { shelf, researcher } = makeShelf();
  shelf.save({ actor: researcher, text: "zxqv idea" });
  await assert.rejects(shelf.search({ actor: researcher, q: "zxqv", mode: "meaning" }), (e) => e instanceof ShelfError && e.code === "no-embedder");
  const r = await shelf.search({ actor: researcher, q: "zxqv" });
  assert.equal(r.hits.length, 1);
  assert.equal(r.meaningUnavailable, true);
});

test("vectors load from the table at start: a new Shelf on the same db finds by meaning", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { homedir } = await import("node:os");
  const { Shelf } = await import("../src/store/store.ts");
  const dir = mkdtempSync(join(process.env.TABOR_TEST_CACHE ?? join(homedir(), ".cache"), "tabor-test-"));
  try {
    const path = join(dir, "shelf.db");
    const embedder = fakeEmbedder();
    const a = new Shelf({ path, embedder });
    const key = a.mintKey({ name: "researcher", handle: "researcher", scopes: ["shelf:read", "shelf:write"] });
    const actor = a.authenticate(key)!;
    const id = a.save({ actor, text: "automobile notes" }).item!.id;
    a.setVector(id, embedder.model, (await embedder.embed(["automobile notes"]))[0]!);
    a.close();
    const b = new Shelf({ path, embedder });
    const r = await b.search({ actor: b.authenticate(key)!, q: "car", mode: "meaning" });
    assert.deepEqual(r.hits.map((h) => h.item.id), [id]);
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real MiniLM embedder (opt-in: TABOR_REAL_EMBED=1)", { skip: process.env.TABOR_REAL_EMBED !== "1" }, async () => {
  const { miniLmEmbedder } = await import("../src/store/embed-minilm.ts");
  const e = miniLmEmbedder();
  const [a, b, c] = await e.embed(["a car engine repair guide", "fixing an automobile motor", "a sourdough bread recipe"]);
  assert.equal(a!.length, 384);
  const { cosine } = await import("../src/store/embedder.ts");
  assert.ok(cosine(a!, b!) > cosine(a!, c!));
});
