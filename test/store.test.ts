// The store: migrations, save and dedupe, states, imports and rollback, review, visibility, tags, enrichment hooks,
// keys and audit. Every item the store hands back is checked against the contract.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrate, MIGRATIONS } from "../src/store/migrations.ts";
import { Shelf, ShelfError } from "../src/store/store.ts";
import { normalizeUrl, urlKeyOf } from "../src/store/normalize.ts";
import { assertContractItem, makeShelf, xVariants } from "./helpers.ts";

const code = (c: string) => (e: unknown) => e instanceof ShelfError && e.code === c;
const POST = "https://x.com/sampleuser/status/1000000000000000042";

test("migrations: from an empty db every table exists, and a second run is a no-op", () => {
  const db = new DatabaseSync(":memory:");
  assert.deepEqual(migrate(db), MIGRATIONS.map((m) => m.version));
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table')").all() as Array<{ name: string }>).map((r) => r.name);
  for (const t of ["items", "savers", "tags", "keys", "access", "audit", "import_runs", "items_fts", "vectors", "schema_migrations"]) assert.ok(names.includes(t), t);
  assert.deepEqual(migrate(db), []);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get() as { n: number }).n, MIGRATIONS.length);
  db.close();
});

test("a file db opens in WAL mode and survives reopening", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { homedir } = await import("node:os");
  const dir = mkdtempSync(join(process.env.TABOR_TEST_CACHE ?? join(homedir(), ".cache"), "tabor-test-"));
  try {
    const path = join(dir, "shelf.db");
    const a = new Shelf({ path });
    assert.equal((a.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
    a.mintKey({ name: "researcher", handle: "researcher", scopes: ["shelf:read"] });
    a.close();
    const b = new Shelf({ path });
    assert.equal(b.listKeys().length, 1);
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("property: 36 raw variants of one post from three savers make one item with three savers", () => {
  const { shelf, researcher, writer, owner } = makeShelf();
  const outcomes: Record<string, number> = {};
  const variants = xVariants("1000000000000000042");
  variants.forEach((url, i) => {
    const actor = [researcher, writer, owner][i % 3]!;
    const r = shelf.save({ actor, url });
    outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
  });
  assert.deepEqual(outcomes, { created: 1, "added-saver": 2, "already-saved": 33 });
  const n = shelf.db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number };
  assert.equal(n.n, 1);
  const item = shelf.get({ actor: owner, id: (shelf.db.prepare("SELECT id FROM items").get() as { id: string }).id });
  assertContractItem(item);
  assert.deepEqual(item.savers.map((s) => s.by), ["researcher", "writer", "owner"]);
  assert.equal(item.urlKey, urlKeyOf("x:status:1000000000000000042"));
  assert.equal(item.url, normalizeUrl(variants[0]!).url);
});

test("save: created, added-saver, already-saved; an idea is always new; enrichment starts pending", () => {
  const { shelf, researcher, writer } = makeShelf();
  const a = shelf.save({ actor: researcher, url: POST, note: "Springy easing notes.", for: ["writer"], tags: ["kit-lead"] });
  assert.equal(a.outcome, "created");
  assertContractItem(a.item);
  assert.equal(a.item.state, "suggested");
  assert.equal(a.item.enrichment.state, "pending");
  assert.deepEqual(a.item.tags.map((t) => t.handle), ["kit-lead"]);
  assert.equal(shelf.save({ actor: writer, url: POST.replace("x.com", "twitter.com") + "?s=20" }).outcome, "added-saver");
  const again = shelf.save({ actor: researcher, url: POST, note: "a different note" });
  assert.equal(again.outcome, "already-saved");
  assert.equal(again.item!.savers[0]!.note, "Springy easing notes.", "already-saved changes nothing");
  const i1 = shelf.save({ actor: researcher, text: "A shelf that agents share." });
  const i2 = shelf.save({ actor: researcher, text: "A shelf that agents share." });
  assert.equal(i1.outcome, "created");
  assert.equal(i2.outcome, "created");
  assert.notEqual(i1.item!.id, i2.item!.id);
  assertContractItem(i1.item);
});

test("save refuses: both or neither of url and text, bad handles, duplicates, bad urls, short links, denied hosts", () => {
  const { shelf, researcher } = makeShelf();
  assert.throws(() => shelf.save({ actor: researcher, url: POST, text: "x" }), code("invalid"));
  assert.throws(() => shelf.save({ actor: researcher }), code("invalid"));
  assert.throws(() => shelf.save({ actor: researcher, url: POST, for: ["Not A Handle"] }), code("invalid"));
  assert.throws(() => shelf.save({ actor: researcher, url: POST, for: ["writer", "writer"] }), code("invalid"));
  assert.throws(() => shelf.save({ actor: researcher, url: "javascript:alert(1)" }), code("invalid-url"));
  assert.throws(() => shelf.save({ actor: researcher, url: "https://vm.tiktok.com/ZMsample1/" }), code("needs-resolve"));
  assert.throws(() => shelf.save({ actor: researcher, url: "https://denied.example.com/page" }), code("denied-host"));
  assert.throws(() => shelf.save({ actor: researcher, url: "https://sub.denied.example.com/page" }), code("denied-host"));
  assert.throws(() => shelf.save({ actor: researcher, url: POST, via: "writer" }), code("invalid"));
  assert.equal((shelf.db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n, 0);
});

test("state: the owner's save is kept, an agent's suggested, or kept with TABOR_AGENT_SAVES=direct", () => {
  const f = makeShelf();
  assert.equal(f.shelf.save({ actor: f.owner, url: "https://example.com/a" }).item!.state, "kept");
  const s = f.shelf.save({ actor: f.researcher, url: "https://example.com/b" }).item!;
  assert.equal(s.state, "suggested");
  // The owner saving an agent's suggestion keeps it, as a keep in review would.
  const kept = f.shelf.save({ actor: f.owner, url: "https://example.com/b" }).item!;
  assert.equal(kept.state, "kept");
  assertContractItem(kept);
  const direct = makeShelf({ agentSaves: "direct" });
  assert.equal(direct.shelf.save({ actor: direct.researcher, url: "https://example.com/a" }).item!.state, "kept");
  const prev = process.env.TABOR_AGENT_SAVES;
  process.env.TABOR_AGENT_SAVES = "direct";
  try {
    const env = makeShelf();
    assert.equal(env.shelf.save({ actor: env.researcher, text: "an idea" }).item!.state, "kept");
  } finally {
    if (prev === undefined) delete process.env.TABOR_AGENT_SAVES;
    else process.env.TABOR_AGENT_SAVES = prev;
  }
});

test("scopes: a read-only key can't save, tag, review or change visibility; an agent can't review", () => {
  const { shelf, reader, researcher } = makeShelf();
  const id = shelf.save({ actor: researcher, url: "https://example.com/a" }).item!.id;
  assert.throws(() => shelf.save({ actor: reader, url: "https://example.com/b" }), code("forbidden"));
  assert.throws(() => shelf.tag({ actor: reader, id, handles: ["writer"] }), code("forbidden"));
  assert.throws(() => shelf.review({ actor: researcher, ids: [id], action: "keep" }), code("forbidden"));
  assert.throws(() => shelf.setVisibility({ actor: researcher, id, visibility: "private" }), code("forbidden"));
  assert.throws(() => shelf.save({ actor: { keyName: "owner", handle: "owner", scopes: ["shelf:owner"] }, url: "https://example.com/c" }), code("forbidden"), "a hand-made actor is refused");
});

test("a revoked key's actor stops working at once", () => {
  const { shelf, researcher, keys } = makeShelf();
  assert.ok(shelf.revokeKey("researcher"));
  assert.throws(() => shelf.save({ actor: researcher, url: "https://example.com/a" }), code("forbidden"));
  assert.equal(shelf.authenticate(keys.researcher!), null);
});

test("authenticate: wrong, malformed or near-miss keys give null", () => {
  const { shelf, keys } = makeShelf();
  const k = keys.researcher!;
  for (const bad of ["", "tsk_", k.slice(0, -1), `${k.slice(0, -1)}${k.endsWith("A") ? "B" : "A"}`, k.toUpperCase(), ` ${k}`, "sk-something"]) {
    assert.equal(shelf.authenticate(bad), null, "near-miss key");
  }
  assert.match(k, /^tsk_[A-Za-z0-9_-]{43}$/);
  const stored = shelf.db.prepare("SELECT hash FROM keys WHERE name = 'researcher'").get() as { hash: string };
  assert.match(stored.hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(shelf.db.prepare("SELECT * FROM keys").all()).includes(k), "the raw key is not stored");
});

test("import scope: on the owner's behalf with shelf:import:<source>, refused without it, rolled back by run", () => {
  const { shelf, importer, researcher, writer, owner } = makeShelf();
  const run = shelf.startImport({ actor: importer, source: "x-bookmarks" });
  // An item writer already saved: the import adds the owner as a saver; writer's saver stays after rollback.
  const shared = shelf.save({ actor: writer, url: "https://example.com/shared", note: "writer's own note" }).item!;
  const a = shelf.save({ actor: importer, url: "https://example.com/imported", onBehalfOf: "owner", source: "x-bookmarks", importRun: run });
  assert.equal(a.outcome, "created");
  assertContractItem(a.item);
  assert.equal(a.item.state, "kept");
  assert.deepEqual(a.item.savers[0], { by: "owner", at: a.item.savers[0]!.at, for: [], via: "researcher", source: "x-bookmarks" });
  assert.equal(shelf.save({ actor: importer, url: "https://example.com/shared", onBehalfOf: "owner", source: "x-bookmarks", importRun: run }).outcome, "added-saver");

  // Without the scope, for another source, for someone else, or without a run: refused.
  const grokRun = shelf.startImport({ actor: researcher, source: "x-bookmarks" });
  assert.throws(() => shelf.save({ actor: researcher, url: "https://example.com/z", onBehalfOf: "owner", source: "x-bookmarks", importRun: grokRun }), code("forbidden"));
  assert.throws(() => shelf.save({ actor: importer, url: "https://example.com/z", onBehalfOf: "owner", source: "ig-saved", importRun: run }), code("forbidden"));
  assert.throws(() => shelf.save({ actor: importer, url: "https://example.com/z", onBehalfOf: "writer", source: "x-bookmarks", importRun: run }), code("forbidden"));
  assert.throws(() => shelf.save({ actor: importer, url: "https://example.com/z", onBehalfOf: "owner", source: "x-bookmarks" }), code("invalid"));
  assert.throws(() => shelf.save({ actor: importer, url: "https://example.com/z", importRun: grokRun }), code("invalid"), "another key's run");

  // Rollback by another agent is refused; by the importer it removes only what the run added.
  assert.throws(() => shelf.rollbackImport({ actor: writer, runId: run }), code("forbidden"));
  assert.deepEqual(shelf.rollbackImport({ actor: importer, runId: run }), { removedItems: 1, removedSavers: 2 });
  assert.equal(shelf.get({ actor: owner, id: a.item.id }), null);
  const left = shelf.get({ actor: owner, id: shared.id });
  assertContractItem(left);
  assert.deepEqual(left.savers.map((s) => [s.by, s.note]), [["writer", "writer's own note"]]);
  assert.throws(() => shelf.save({ actor: importer, url: "https://example.com/again", onBehalfOf: "owner", source: "x-bookmarks", importRun: run }), code("invalid"), "a rolled-back run is closed");
});

test("saveMany: up to 100 in one transaction, each with its own outcome", () => {
  const { shelf, researcher } = makeShelf();
  const res = shelf.saveMany({
    actor: researcher,
    items: [
      { url: "https://example.com/1" },
      { url: "https://www.example.com/1?utm_source=x" },
      { url: "not a url at all" },
      { text: "an idea" },
      { url: "https://example.com/2", for: ["Bad Handle"] },
    ],
  });
  assert.deepEqual(res.map((r) => (r.ok ? r.outcome : r.error.code)), ["created", "already-saved", "invalid-url", "created", "invalid"]);
  assert.equal((shelf.db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n, 2);
  assert.throws(() => shelf.saveMany({ actor: researcher, items: Array.from({ length: 101 }, (_, i) => ({ text: `idea ${i}` })) }), code("invalid"));
  assert.equal(shelf.saveMany({ actor: researcher, items: Array.from({ length: 100 }, (_, i) => ({ url: `https://example.com/many/${i}` })) }).filter((r) => r.ok).length, 100);
});

test("review: owner only, per-id results, keep recovers a tossed item, review stamped", () => {
  const { shelf, owner, researcher } = makeShelf();
  const a = shelf.save({ actor: researcher, url: "https://example.com/a" }).item!.id;
  const b = shelf.save({ actor: researcher, url: "https://example.com/b" }).item!.id;
  const missing = "01JZ0000000000000000000099";
  const toss = shelf.review({ actor: owner, ids: [a, b, missing], action: "toss" });
  assert.deepEqual(toss, { updated: [{ id: a, state: "tossed" }, { id: b, state: "tossed" }], skipped: [{ id: missing, reason: "not-found" }] });
  const tossed = shelf.get({ actor: owner, id: a });
  assertContractItem(tossed);
  assert.equal(tossed.review!.by, "owner");
  assert.deepEqual(shelf.review({ actor: owner, ids: [a], action: "toss" }).skipped, [{ id: a, reason: "already-tossed" }]);
  assert.deepEqual(shelf.review({ actor: owner, ids: [a], action: "keep" }).updated, [{ id: a, state: "kept" }]);
  assertContractItem(shelf.get({ actor: owner, id: a }));
  assert.throws(() => shelf.review({ actor: owner, ids: [], action: "keep" }), code("invalid"));
  assert.throws(() => shelf.review({ actor: owner, ids: Array.from({ length: 101 }, () => a), action: "keep" }), code("invalid"));
});

test("visibility: owner only; changed says whether anything moved", () => {
  const { shelf, owner, researcher } = makeShelf();
  const id = shelf.save({ actor: researcher, url: "https://example.com/a" }).item!.id;
  const r = shelf.setVisibility({ actor: owner, id, visibility: "private" });
  assert.equal(r.changed, true);
  assertContractItem(r.item);
  assert.equal(shelf.setVisibility({ actor: owner, id, visibility: "private" }).changed, false);
  assert.throws(() => shelf.setVisibility({ actor: owner, id: "01JZ0000000000000000000099", visibility: "shared" }), code("not-found"));
});

test("tags: one per handle per item, held by the store", () => {
  const { shelf, researcher, writer } = makeShelf();
  const id = shelf.save({ actor: researcher, url: "https://example.com/a", tags: ["kit-lead"] }).item!.id;
  const r = shelf.tag({ actor: writer, id, handles: ["kit-lead", "researcher"], note: "For the shelf design." });
  assert.deepEqual(r.added, ["researcher"]);
  assertContractItem(r.item);
  assert.deepEqual(r.item.tags.map((t) => [t.handle, t.by]), [["kit-lead", "researcher"], ["researcher", "writer"]]);
  assert.throws(() => shelf.tag({ actor: writer, id, handles: [] }), code("invalid"));
  assert.throws(() => shelf.db.prepare("INSERT INTO tags (item_seq, handle, by, at) SELECT seq, 'researcher', 'x', 'x' FROM items").run(), /UNIQUE/);
  assert.throws(() => shelf.db.prepare("INSERT INTO savers (item_seq, by, at) SELECT seq, 'researcher', 'x' FROM items").run(), /UNIQUE/);
});

test("enrichment hooks: pending queue, setEnrichment validates and never touches saver notes, setVector", () => {
  const { shelf, researcher, owner } = makeShelf();
  const a = shelf.save({ actor: researcher, url: "https://example.com/a", note: "my own words" }).item!;
  const b = shelf.save({ actor: researcher, text: "an idea" }).item!;
  assert.deepEqual(shelf.pendingEnrichment(10).map((i) => i.id), [a.id, b.id]);
  assert.throws(() => shelf.setEnrichment(a.id, { state: "done" }), code("invalid"), "done needs description and classifiers");
  assert.throws(() => shelf.setEnrichment(a.id, { state: "failed" }), code("invalid"), "failed needs a reason code");
  assert.throws(() => shelf.setEnrichment(a.id, { state: "failed", error: "Error: stack\n at x" }), code("invalid"));
  assert.throws(() => shelf.setEnrichment(a.id, { state: "done", description: "d", classifiers: { type: "post", topics: ["not-a-topic" as "design"], source: "example.com", why: "w" } }), code("invalid"));
  const done = shelf.setEnrichment(a.id, {
    state: "done", title: "A sample page", description: "A generated paragraph.", model: "sample-model-1",
    classifiers: { type: "article", topics: ["design", "motion"], source: "example.com", why: "Saved for easing." },
  });
  assertContractItem(done);
  assert.equal(done.savers[0]!.note, "my own words");
  assert.deepEqual(Object.keys(done.savers[0]!).sort(), ["at", "by", "for", "note"]);
  const failed = shelf.setEnrichment(b.id, { state: "failed", error: "fetch-timeout" });
  assertContractItem(failed);
  assert.deepEqual(shelf.pendingEnrichment(10), []);
  shelf.setVector(a.id, "m", new Float32Array([1, 0, 0]));
  shelf.setVector(a.id, "m", new Float32Array([0, 1, 0]));
  assert.equal((shelf.db.prepare("SELECT COUNT(*) AS n FROM vectors").get() as { n: number }).n, 1);
  assert.throws(() => shelf.setVector(a.id, "m", new Float32Array([Number.NaN])), code("invalid"));
  assertContractItem(shelf.get({ actor: owner, id: a.id }));
});

test("audit: one row per call with op, key name, item id and time; never arguments or content", async () => {
  const { shelf, researcher, owner, reader } = makeShelf();
  const before = (shelf.db.prepare("SELECT COUNT(*) AS n FROM audit").get() as { n: number }).n;
  const secretNote = "SECRET-NOTE-TEXT-123";
  const id = shelf.save({ actor: researcher, url: "https://example.com/audited-path", note: secretNote }).item!.id;
  shelf.get({ actor: owner, id });
  await shelf.search({ actor: researcher, q: "audited", mode: "word" });
  assert.throws(() => shelf.save({ actor: reader, text: secretNote }));
  const rows = shelf.db.prepare("SELECT * FROM audit WHERE seq > ? ORDER BY seq").all(before) as Array<Record<string, unknown>>;
  assert.deepEqual(rows.map((r) => [r.op, r.key_name, r.item_id, r.ok]), [
    ["save", "researcher", id, 1],
    ["get", "owner", id, 1],
    ["search", "researcher", null, 1],
    ["save", "reader", null, 0],
  ]);
  assert.deepEqual(Object.keys(rows[0]!).sort(), ["at", "item_id", "key_name", "ok", "op", "seq"]);
  const all = JSON.stringify(shelf.db.prepare("SELECT * FROM audit").all());
  for (const s of [secretNote, "audited", "example.com"]) assert.ok(!all.includes(s), `audit holds ${s}`);
});

test("access table: once a scope lists principals, only they read; write needs a write grant", () => {
  const { shelf, owner, researcher, writer, reader } = makeShelf();
  shelf.save({ actor: owner, url: "https://example.com/a" });
  assert.equal(shelf.accessLevel(writer), "write");
  assert.equal(shelf.accessLevel(reader), "read");
  shelf.setAccess(owner, "shelf", "handle:researcher", "read");
  assert.equal(shelf.accessLevel(researcher), "read");
  assert.equal(shelf.accessLevel(writer), "none");
  assert.throws(() => shelf.recent({ actor: writer }), code("forbidden"));
  assert.throws(() => shelf.save({ actor: researcher, url: "https://example.com/b" }), code("forbidden"));
  assert.equal(shelf.recent({ actor: researcher }).items.length, 1);
  shelf.setAccess(owner, "shelf", "key:writer", "write");
  assert.equal(shelf.accessLevel(writer), "write");
  assert.throws(() => shelf.setAccess(researcher, "shelf", "key:researcher", "write"), code("forbidden"));
  shelf.setAccess(owner, "shelf", "handle:researcher", null);
  shelf.setAccess(owner, "shelf", "key:writer", null);
  assert.equal(shelf.accessLevel(researcher), "write", "no rows: open again");
});

test("metadata-only enrichment finishes without a generated description and still validates the item", () => {
  const { shelf, owner } = makeShelf();
  const item = shelf.save({ actor: owner, url: "https://example.com/design" }).item!;
  const classifiers = { type: "article" as const, topics: ["design"] as ["design"], source: "example.com", why: "Page metadata." };
  assert.throws(() => shelf.setEnrichment(item.id, { state: "done", classifiers, model: "a-model" }), code("invalid"));
  const result = shelf.setEnrichment(item.id, { state: "done", title: "Design", classifiers, model: "metadata" });
  assertContractItem(result);
  assert.equal(result.description, undefined);
  assert.equal(result.enrichment.state, "done");
  assert.equal(result.classifiers!.source, "example.com");
  assert.deepEqual(shelf.pendingEnrichment(), []);
  shelf.close();
});
