// bin/shelf.ts, the leads' CLI: each command builds the right tools/call, --json passes the answer through, the key
// never shows in output or errors, a missing key file is a clear error, and the third-party banner leads text output.
// Two fetches: one that records the request and answers a canned result, and one that routes to the real app.
import assert from "node:assert/strict";
import test from "node:test";
import { BANNER, DEFAULT_URL, run, type Io } from "../bin/shelf.ts";
import { THIRD_PARTY_RULE } from "../src/tools/third-party.ts";
import { harness } from "./server-harness.ts";

const KEY = "tsk_SyntheticLeadKeyForTestsOnly0123456789abcdefgh"; // Synthetic key fixture
const ITEM = "01JZ0000000000000000000001";
const ITEM2 = "01JZ0000000000000000000002";

interface Sent { url: string; auth: string | null; body: any }

function fakeIo(opts: { env?: Record<string, string>; answer?: unknown; isError?: boolean; files?: Record<string, string>; status?: number; fetch?: typeof fetch } = {}) {
  const sent: Sent[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const files = opts.files ?? { "/keys/lead.key": `${KEY}\n` };
  const io: Io = {
    env: opts.env ?? { TABOR_SHELF_KEY_FILE: "/keys/lead.key" },
    home: "/home/sample",
    readFile: (p) => {
      if (!(p in files)) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
      return files[p]!;
    },
    fetch: opts.fetch ?? (async (url, init) => {
      const headers = new Headers(init?.headers);
      sent.push({ url: String(url), auth: headers.get("authorization"), body: JSON.parse(String(init?.body)) });
      if (opts.status) return new Response(`refused ${headers.get("authorization")}`, { status: opts.status });
      const text = JSON.stringify(opts.answer ?? {});
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], ...(opts.isError ? { isError: true } : {}) } });
    }) as typeof fetch,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  };
  return { io, sent, out: () => out.join(""), err: () => err.join("") };
}

const tp = (fields = ["title", "description", "classifiers.why"]) => ({ fields, rule: THIRD_PARTY_RULE });
const item = (over: Record<string, unknown> = {}) => ({
  id: ITEM, kind: "link", state: "kept", visibility: "shared", url: "https://example.com/a", title: "Springs in UI",
  savers: [{ by: "owner", at: "2026-11-01T00:00:00.000Z", for: [], note: "for the card flip" }], tags: [], enrichment: { state: "done" },
  classifiers: { type: "article", topics: ["motion"], source: "example.com", why: "A motion reference." }, ...over,
});

test("each command builds the right tools/call", async () => {
  const cases: Array<[string[], string, Record<string, unknown>]> = [
    [["search", "spring", "curves", "--mode", "word", "--type", "article", "--topic", "motion", "--saved-by", "researcher", "--since", "2026-11-01", "--limit", "5"], "shelf_search",
      { q: "spring curves", mode: "word", type: "article", topic: "motion", savedBy: "researcher", since: "2026-11-01", limit: 5 }],
    [["context", "--topic", "motion", "--q", "card flip", "--for", "kit-lead", "--limit", "12"], "shelf_context", { topic: "motion", q: "card flip", for: "kit-lead", limit: 12 }],
    [["context"], "shelf_context", {}],
    [["get", ITEM], "shelf_get", { id: ITEM }],
    [["recent", "--limit", "3", "--not-saved-by", "owner"], "shelf_recent", { limit: 3, notSavedBy: "owner" }],
    [["boards"], "shelf_boards", {}],
    [["boards", "--include-archived"], "shelf_boards", { includeArchived: true }],
    [["board-items", "Ideas and research", "--state", "kept,suggested", "--limit", "3"], "shelf_board_items", { board: "Ideas and research", state: ["kept", "suggested"], limit: 3 }],
    [["save", "https://example.com/a?x=1", "--note", "nice easing", "--for", "writer,researcher", "--tag", "kit-lead"], "shelf_save",
      { url: "https://example.com/a?x=1", note: "nice easing", for: ["writer", "researcher"], tags: ["kit-lead"] }],
    [["save", "cards", "should", "flip", "on", "a", "spring"], "shelf_save", { text: "cards should flip on a spring" }],
    [["tag", ITEM, "writer, researcher", "--note", "look"], "shelf_tag", { id: ITEM, handles: ["writer", "researcher"], note: "look" }],
    [["cite", "--ticket", "APP-12", ITEM, ITEM2, "--note", "drew on these"], "shelf_cite", { work: { ticket: "APP-12" }, itemIds: [ITEM, ITEM2], note: "drew on these" }],
    [["cite", "--url", "https://example.com/page", ITEM], "shelf_cite", { work: { url: "https://example.com/page" }, itemIds: [ITEM] }],
    [["vocab"], "shelf_vocabulary", {}],
    [["keys"], "shelf_keys", {}],
  ];
  for (const [argv, tool, args] of cases) {
    const f = fakeIo({ answer: {} });
    await run([...argv, "--json"], f.io);
    assert.equal(f.sent.length, 1, argv.join(" "));
    const s = f.sent[0]!;
    assert.equal(s.url, `${DEFAULT_URL}/mcp`);
    assert.equal(s.auth, `Bearer ${KEY}`);
    assert.equal(s.body.method, "tools/call");
    assert.equal(s.body.params.name, tool, argv.join(" "));
    assert.deepEqual(s.body.params.arguments, args, argv.join(" "));
  }
});

test("board commands label saved text and preserve the raw response with --json", async () => {
  const board = { id: ITEM2, name: "Research notes", intention: "Keep references together", itemCount: 1 };
  const listing = fakeIo({ answer: { boards: [board] } });
  assert.equal(await run(["boards"], listing.io), 0);
  assert.ok(listing.out().startsWith(BANNER));
  assert.match(listing.out(), /Research notes/);

  const answer = { board, items: [item()], total: 1, thirdParty: tp() };
  const contents = fakeIo({ answer });
  assert.equal(await run(["board-items", ITEM2], contents.io), 0);
  assert.ok(contents.out().startsWith(BANNER));
  assert.match(contents.out(), /Springs in UI/);

  const json = fakeIo({ answer });
  assert.equal(await run(["board-items", ITEM2, "--json"], json.io), 0);
  assert.deepEqual(JSON.parse(json.out()), answer);
});

test("the base URL comes from TABOR_SHELF_URL; the key from ~/.config/tabor-shelf/keys/$TABOR_SHELF_AS", async () => {
  const f = fakeIo({ env: { TABOR_SHELF_URL: "https://shelf.example.test/shelf/", TABOR_SHELF_AS: "kit-lead" }, files: { "/home/sample/.config/tabor-shelf/keys/kit-lead": KEY }, answer: {} });
  assert.equal(await run(["vocab", "--json"], f.io), 0);
  assert.equal(f.sent[0]!.url, "https://shelf.example.test/shelf/mcp");
  assert.equal(f.sent[0]!.auth, `Bearer ${KEY}`);
});

test("a missing key is a clear error naming the expected path, and nothing is sent", async () => {
  const none = fakeIo({ env: {} });
  assert.equal(await run(["recent"], none.io), 1);
  assert.match(none.err(), /TABOR_SHELF_KEY_FILE/);
  assert.match(none.err(), /\/home\/sample\/\.config\/tabor-shelf\/keys\/<name>/);
  const missing = fakeIo({ env: { TABOR_SHELF_AS: "ghost" }, files: {} });
  assert.equal(await run(["recent"], missing.io), 1);
  assert.match(missing.err(), /can't read the key file \/home\/sample\/\.config\/tabor-shelf\/keys\/ghost/);
  assert.equal(none.sent.length + missing.sent.length, 0);
  const keys = fakeIo({ env: { TABOR_SHELF_AS: "kit-lead" }, files: { "/home/sample/.config/tabor-shelf/keys/kit-lead": KEY } });
  assert.equal(await run(["keys"], keys.io), 1);
  assert.match(keys.err(), /owner key: set TABOR_SHELF_KEY_FILE/);
  assert.equal(keys.sent.length, 0);
});

test("the key never appears in output or errors", async () => {
  // A server that echoes the key back in every place it could land.
  const echo = fakeIo({ answer: { error: { code: "invalid", message: `bad ${KEY}` } }, isError: true });
  await run(["get", ITEM], echo.io);
  const echoJson = fakeIo({ answer: { error: { code: "invalid", message: `bad ${KEY}` } }, isError: true });
  await run(["get", ITEM, "--json"], echoJson.io);
  const refused = fakeIo({ status: 401 });
  await run(["recent"], refused.io);
  const down = fakeIo({ fetch: (async () => { throw new Error(`connect failed ${KEY}`); }) as typeof fetch });
  await run(["recent"], down.io);
  const bad = fakeIo({ files: { "/keys/lead.key": `${KEY} extra` } });
  await run(["recent"], bad.io);
  for (const f of [echo, echoJson, refused, down, bad]) {
    const all = f.out() + f.err();
    assert.ok(all.length > 0);
    assert.ok(!all.includes(KEY), all);
    assert.ok(!all.includes(KEY.slice(4, 20)), all);
  }
  assert.match(refused.err(), /refused this key \(401\)/);
});

test("--json passes the tool's answer through as sent", async () => {
  const answer = { items: [item()], total: 1, thirdParty: tp() };
  const f = fakeIo({ answer });
  assert.equal(await run(["recent", "--json"], f.io), 0);
  assert.equal(f.out(), `${JSON.stringify(answer)}\n`);
  assert.ok(!f.out().includes(BANNER));
});

test("text output: the third-party banner once at the top when saved words are present, and none without", async () => {
  const f = fakeIo({ answer: { mode: "hybrid", hits: [{ item: item(), score: 0.5, snippet: "springy \u001b[31mred\u001b[0m" }, { item: item({ id: ITEM2 }), score: 0.4 }], total: 7, thirdParty: tp([...tp().fields, "snippet"]) } });
  assert.equal(await run(["search", "springs"], f.io), 0);
  const out = f.out();
  assert.ok(out.startsWith(`${BANNER}\n`), out);
  assert.equal(out.split(BANNER).length, 2, "banner printed once");
  assert.match(out, /2 of 7 hits \(hybrid\)/);
  assert.match(out, /Springs in UI/);
  assert.match(out, /owner: for the card flip/);
  assert.ok(!out.includes("\u001b"), "control characters from saved text are dropped");
  const empty = fakeIo({ answer: { items: [], total: 0, thirdParty: tp() } });
  await run(["recent"], empty.io);
  assert.ok(!empty.out().includes(BANNER));
  const vocab = fakeIo({ answer: { types: [{ slug: "article", meaning: "An article." }], topics: [{ slug: "motion", meaning: "Motion." }] } });
  await run(["vocab"], vocab.io);
  assert.ok(!vocab.out().includes(BANNER));
  assert.match(vocab.out(), /article {2}An article\./);
});

test("shelf keys shows each key's cited works in the last 7 days as a column, and ? from a shelf without the field", async () => {
  const row = { name: "sample-lead", handle: "sample-lead", scopes: ["shelf:read", "shelf:write"], createdAt: "2030-01-01T00:00:00.000Z", revoked: false, lastUsedAt: null, callsLast7d: 4 };
  const f = fakeIo({ answer: { keys: [{ ...row, citedWorkLast7d: 2 }, { ...row, name: "older-shelf" }] } });
  assert.equal(await run(["keys"], f.io), 0);
  const [one, two] = f.out().trim().split("\n");
  assert.match(one!, /^sample-lead .*4 calls\/7d {2}2 works cited\/7d$/);
  assert.match(two!, /^older-shelf .*4 calls\/7d {2}\? works cited\/7d$/);
});

test("a refused call is an error with its code; --help is short", async () => {
  const f = fakeIo({ answer: { error: { code: "forbidden", message: "this key can't write to the shelf" } }, isError: true });
  assert.equal(await run(["save", "https://example.com/x"], f.io), 1);
  assert.match(f.err(), /forbidden: this key can't write/);
  const h = fakeIo();
  assert.equal(await run(["--help"], h.io), 0);
  assert.ok(h.out().split("\n").length < 25);
  assert.equal(h.sent.length, 0);
  const u = fakeIo();
  assert.equal(await run(["search", "x", "--bogus"], u.io), 1);
  assert.equal(u.sent.length, 0);
  const c = fakeIo();
  assert.equal(await run(["cite", ITEM], c.io), 1);
  assert.match(c.err(), /--ticket KEY or --url URL/);
});

test("against the real server: save, context, cite and keys end to end; a non-owner's keys call says it needs the owner key", async () => {
  const h = harness();
  const viaApp = (who: string) => fakeIo({
    env: { TABOR_SHELF_KEY_FILE: `/keys/${who}`, TABOR_SHELF_URL: "http://shelf.test" },
    files: { [`/keys/${who}`]: h.keys[who]! },
    fetch: (async (url: string, init: RequestInit) => h.app.request(new URL(url).pathname, init)) as unknown as typeof fetch,
  });
  const save = viaApp("owner");
  assert.equal(await run(["save", "https://example.com/motion/springs", "--note", "use for the card flip"], save.io), 0, save.err());
  assert.match(save.out(), /^Saved text below/);
  assert.match(save.out(), /created: \S+ \(kept\)/);
  const id = /created: (\S+)/.exec(save.out())![1]!;
  const ctx = viaApp("researcher");
  assert.equal(await run(["context"], ctx.io), 0, ctx.err());
  assert.match(ctx.out(), /owner: use for the card flip/);
  const cite = viaApp("researcher");
  assert.equal(await run(["cite", "--ticket", "APP-12", id], cite.io), 0, cite.err());
  assert.match(cite.out(), /recorded 1/);
  const keys = viaApp("owner");
  assert.equal(await run(["keys"], keys.io), 0, keys.err());
  assert.match(keys.out(), /^owner {2}owner {2}shelf:read,shelf:write,shelf:owner {2}live/m);
  assert.match(keys.out(), /^researcher {2}researcher .* [1-9]\d* calls\/7d/m);
  for (const k of Object.values(h.keys)) assert.ok(!keys.out().includes(k));
  const notOwner = viaApp("researcher");
  assert.equal(await run(["keys"], notOwner.io), 1);
  assert.match(notOwner.err(), /needs the owner key/);
});
