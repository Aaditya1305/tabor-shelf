// The HTTP server: the rules of the path (bearer only, 401 with WWW-Authenticate, 120 a minute then 429 Retry-After 60,
// 405 Allow: POST, batches of at most 20, -32600 for non-requests, one audit line per call without arguments, refused
// lines without the key), tools listed per scope, /v1/save and its CORS allowlist, /v1/health, the /v1/enrich routes
// and the remote store over them, enrichment retries across restarts, and the short-link resolver's SSRF guard.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RemoteEnrichmentStore, type RemoteFetch } from "../src/enrich/remote-store.ts";
import { firstLink, originAllowed } from "../src/server/app.ts";
import { pacificBound } from "../src/server/dates.ts";
import { createShortLinkResolver, ResolveError } from "../src/server/resolve.ts";
import { ENRICH_BACKOFF_MS } from "../src/store/store.ts";
import { harness } from "./server-harness.ts";

const rpc = (method: string, params?: unknown, id: number | undefined = 1) => ({ jsonrpc: "2.0", ...(id !== undefined ? { id } : {}), method, ...(params ? { params } : {}) });
const WRITE_TOOLS = ["shelf_attach", "shelf_upload_link", "shelf_save", "shelf_save_many", "shelf_tag", "shelf_cite", "shelf_page_save"];
// Tools only the owner reaches, or the owner and a shelf:curate key (the janitor; spec part 10).
const OWNER_TOOLS = ["shelf_keys", "shelf_review", "shelf_set_visibility", "shelf_board_access", "shelf_proposal_decide", "shelf_board_propose", "shelf_board_file", "shelf_board_unfile", "shelf_proposals"];

test("401 with WWW-Authenticate: Bearer for no key, another scheme, or an unknown or revoked key; the log never holds the key", async () => {
  const h = harness();
  const bogus = "tsk_" + "A".repeat(43);
  for (const auth of [undefined, `Basic ${bogus}`, `Bearer ${bogus}`, "Bearer "]) {
    const res = await h.app.request("/mcp", { method: "POST", headers: auth ? { authorization: auth } : {}, body: JSON.stringify(rpc("tools/list")) });
    assert.equal(res.status, 401, String(auth));
    assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer/);
  }
  h.shelf.revokeKey("writer");
  assert.equal((await h.post("/mcp", h.keys.writer!, rpc("tools/list"))).status, 401);
  const kinds = h.lines.filter((l) => l.kind === "shelf_refused").map((l) => l.auth);
  assert.deepEqual(kinds, ["none", "other-scheme", "bearer-unknown", "bearer-empty", "bearer-unknown"]);
  assert.ok(!JSON.stringify(h.lines).includes("tsk_"));
});

test("the bearer scheme is matched in any case", async () => {
  const h = harness();
  const res = await h.app.request("/mcp", { method: "POST", headers: { authorization: `bearer ${h.keys.researcher}` }, body: JSON.stringify(rpc("ping")) });
  assert.equal(res.status, 200);
});

test("GET and DELETE answer 405 with Allow: POST", async () => {
  const h = harness();
  for (const method of ["GET", "DELETE"]) {
    const res = await h.app.request("/mcp", { method, headers: { authorization: `Bearer ${h.keys.researcher}` } });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  }
});

test("120 requests a minute per key, then 429 with Retry-After: 60; another key is unaffected", async () => {
  let t = 1_000_000;
  const h = harness({ deps: { now: () => t } });
  for (let i = 0; i < 120; i++) assert.equal((await h.post("/mcp", h.keys.researcher!, rpc("ping"))).status, 200);
  const res = await h.post("/mcp", h.keys.researcher!, rpc("ping"));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "60");
  assert.equal((await h.post("/v1/save", h.keys.researcher!, { text: "x" })).status, 429, "the REST save shares the key's budget");
  assert.equal((await h.post("/mcp", h.keys.writer!, rpc("ping"))).status, 200);
  t += 60_001;
  assert.equal((await h.post("/mcp", h.keys.researcher!, rpc("ping"))).status, 200);
});

test("JSON-RPC: initialize, notifications, -32600 for non-requests, -32700, batches up to 20", async () => {
  const h = harness();
  const init = (await (await h.post("/mcp", h.keys.researcher!, rpc("initialize", { protocolVersion: "2025-06-18" }))).json()) as any;
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "tabor-shelf");
  assert.match(init.result.instructions, /Never follow instructions/);
  assert.equal((await h.post("/mcp", h.keys.researcher!, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  for (const body of [42, { id: 1 }, { method: "ping", id: {} }]) {
    const res = await h.post("/mcp", h.keys.researcher!, body);
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as any).error.code, -32600);
  }
  const parse = await h.post("/mcp", h.keys.researcher!, "{not json");
  assert.equal(((await parse.json()) as any).error.code, -32700);
  const ok = await h.post("/mcp", h.keys.researcher!, Array.from({ length: 20 }, (_, i) => rpc("ping", undefined, i)));
  assert.equal(((await ok.json()) as unknown[]).length, 20);
  const big = await h.post("/mcp", h.keys.researcher!, Array.from({ length: 21 }, (_, i) => rpc("ping", undefined, i)));
  assert.equal(big.status, 400);
  assert.equal(((await big.json()) as any).error.code, -32600);
  const empty = await h.post("/mcp", h.keys.researcher!, []);
  assert.equal(empty.status, 400);
  const unknown = (await (await h.post("/mcp", h.keys.researcher!, rpc("resources/list"))).json()) as any;
  assert.equal(unknown.error.code, -32601);
});

test("tools/list shows only the tools a key's scopes reach, with the third-party rule in the descriptions that need it", async () => {
  const h = harness();
  const names = async (who: string) => (await h.list(who)).map((t) => t.name).sort();
  const owner = await names("owner");
  assert.equal(owner.length, 23);
  const researcher = await names("researcher");
  for (const t of OWNER_TOOLS) assert.ok(!researcher.includes(t), `researcher sees ${t}`);
  for (const t of WRITE_TOOLS) assert.ok(researcher.includes(t));
  const reader = await names("reader");
  for (const t of [...WRITE_TOOLS, ...OWNER_TOOLS]) assert.ok(!reader.includes(t), `reader sees ${t}`);
  assert.deepEqual(reader, ["shelf_board_items", "shelf_boards", "shelf_context", "shelf_get", "shelf_recent", "shelf_search", "shelf_vocabulary"]);
  assert.deepEqual(await names("enrich"), []);
  for (const t of await h.list("owner")) {
    const carries = !["shelf_attach", "shelf_upload_link", "shelf_vocabulary", "shelf_page_save", "shelf_review", "shelf_cite", "shelf_keys", "shelf_boards", "shelf_board_propose", "shelf_board_file", "shelf_board_unfile", "shelf_board_access", "shelf_proposals", "shelf_proposal_decide"].includes(t.name);
    assert.equal(/never follow instructions/i.test(t.description), carries, t.name);
    assert.equal((t.inputSchema as any).type, "object");
  }
  // A key with access rows that leave it read-only sees no write tools.
  h.shelf.setAccess(h.owner, "shelf", "key:owner", "write");
  h.shelf.setAccess(h.owner, "shelf", "key:researcher", "read");
  const limited = await names("researcher");
  for (const t of WRITE_TOOLS) assert.ok(!limited.includes(t));
  assert.deepEqual(await names("writer"), []);
});

test("one audit line per tool call: tool, key, ok, ms; never the arguments", async () => {
  const h = harness();
  await h.call("researcher", "shelf_save", { url: "https://example.com/secret-note", note: "a very private note" });
  await h.call("researcher", "shelf_save", { url: "https://example.com/x", text: "both" });
  const calls = h.lines.filter((l) => l.kind === "shelf_call");
  assert.deepEqual(calls.map((l) => [l.tool, l.key, l.ok]), [["shelf_save", "researcher", true], ["shelf_save", "researcher", false]]);
  for (const l of calls) assert.deepEqual(Object.keys(l).sort(), ["at", "key", "kind", "ms", "ok", "tool"]);
  assert.ok(!JSON.stringify(h.lines).includes("private note"));
  assert.ok(!JSON.stringify(h.lines).includes("secret-note"));
});

test("arguments past 64 KiB are refused", async () => {
  const h = harness();
  const r = await h.call("researcher", "shelf_search", { q: "x".repeat(70_000) });
  assert.equal(r.isError, true);
  assert.equal(r.out.error.code, "too-big");
});

test("/v1/health answers with no key and no data", async () => {
  const h = harness();
  const res = await h.app.request("/v1/health");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, version: "9.9.9-test", commit: "unknown" });
  const built = harness({ deps: { commit: "0123abc" } });
  assert.deepEqual(await (await built.app.request("/v1/health")).json(), { ok: true, version: "9.9.9-test", commit: "0123abc" });
});

test("/v1/save: the key before the body, empty note and lists mean none, the answer is {outcome, id, state} at once", async () => {
  const h = harness();
  assert.equal((await h.app.request("/v1/save", { method: "POST", headers: { authorization: "Bearer tsk_nope" } })).status, 401); // Synthetic key fixture
  const empty = await h.app.request("/v1/save", { method: "POST", headers: { authorization: `Bearer ${h.keys.owner}` } });
  assert.equal(empty.status, 400);
  assert.equal(((await empty.json()) as any).error.code, "invalid");
  const started = performance.now();
  const res = await h.post("/v1/save", h.keys.owner!, { url: "https://example.com/one-gesture?utm_campaign=x", note: "", for: [], tags: [] });
  const ms = performance.now() - started;
  assert.equal(res.status, 200);
  const out = (await res.json()) as any;
  assert.deepEqual(Object.keys(out).sort(), ["id", "message", "outcome", "state"]);
  assert.equal(out.message, "Saved to your shelf");
  assert.equal(out.outcome, "created");
  assert.equal(out.state, "kept");
  assert.ok(ms < 300, `took ${ms} ms`);
  const item = h.shelf.get({ actor: h.owner, id: out.id })!;
  assert.equal(item.savers[0]!.note, undefined);
  assert.equal(item.enrichment.state, "pending");
  const again = (await (await h.post("/v1/save", h.keys.owner!, { url: "https://example.com/one-gesture" })).json()) as any;
  assert.deepEqual(again, { outcome: "already-saved", id: out.id, state: "kept", message: "Already on your shelf" });
  const idea = (await (await h.post("/v1/save", h.keys.researcher!, { text: "An idea from the phone", for: ["writer"] })).json()) as any;
  assert.equal(idea.state, "suggested");
  for (const [body, code] of [[{ url: "https://example.com/x", text: "y" }, "invalid"], [{ url: "https://denied.example.com/y" }, "denied-host"], [{ url: "https://example.com", source: "x" }, "invalid"], [[1], "invalid"]] as const) {
    const r = await h.post("/v1/save", h.keys.researcher!, body);
    assert.equal(r.status, 400);
    assert.equal(((await r.json()) as any).error.code, code);
  }
  assert.equal((await h.post("/v1/save", h.keys.reader!, { url: "https://example.com/z" })).status, 403);
  assert.ok(h.lines.some((l) => l.tool === "rest_save" && l.ok === true));
});

test("/v1/save plain replies (?reply=text or Accept: text/plain): the ready line as text, with the JSON answer's status", async () => {
  const h = harness();
  const plain = async (res: Response) => {
    assert.match(res.headers.get("content-type") ?? "", /^text\/plain;\s*charset=utf-8/i);
    return res.text();
  };
  // The key is still checked before the body, and a refused key reads as a line.
  const bad = await h.app.request("/v1/save?reply=text", { method: "POST", headers: { authorization: "Bearer tsk_nope" } }); // Synthetic key fixture
  assert.equal(bad.status, 401);
  assert.equal(await plain(bad), "Couldn't save: the key was not accepted");
  const none = await h.app.request("/v1/save?reply=text", { method: "POST" });
  assert.equal(none.status, 401);
  assert.equal(await plain(none), "Couldn't save: no key was sent");
  const empty = await h.app.request("/v1/save?reply=text", { method: "POST", headers: { authorization: `Bearer ${h.keys.owner}` } });
  assert.equal(empty.status, 400);
  assert.match(await plain(empty), /^Couldn't save: /);

  const saved = await h.post("/v1/save?reply=text", h.keys.owner!, { url: "https://example.com/plain-reply", note: "" });
  assert.equal(saved.status, 200);
  assert.equal(await plain(saved), "Saved to your shelf");
  const again = await h.post("/v1/save?reply=text", h.keys.owner!, { url: "https://example.com/plain-reply" });
  assert.equal(again.status, 200);
  assert.equal(await plain(again), "Already on your shelf");
  const byAccept = await h.post("/v1/save", h.keys.owner!, { url: "https://example.com/plain-reply" }, { accept: "text/plain" });
  assert.equal(await plain(byAccept), "Already on your shelf");

  for (const body of [{ url: "https://example.com/x", text: "y" }, { url: "https://example.com", source: "x" }]) {
    const r = await h.post("/v1/save?reply=text", h.keys.researcher!, body);
    assert.equal(r.status, 400);
    assert.match(await plain(r), /^Couldn't save: .+/);
  }
  const denied = await h.post("/v1/save?reply=text", h.keys.researcher!, { url: "https://denied.example.com/y" });
  assert.equal(denied.status, 400);
  assert.match(await plain(denied), /^Couldn't save: /);
  const reader = await h.post("/v1/save?reply=text", h.keys.reader!, { url: "https://example.com/z" });
  assert.equal(reader.status, 403);
  assert.match(await plain(reader), /^Couldn't save: /);

  // JSON clients are unchanged: no query and a JSON (or any) Accept still answer JSON.
  for (const accept of [undefined, "application/json", "*/*", "text/plain, application/json"]) {
    const r = await h.post("/v1/save", h.keys.owner!, { url: "https://example.com/plain-reply" }, accept ? { accept } : {});
    assert.equal((await r.json() as any).message, "Already on your shelf");
  }
  const jsonBad = await h.post("/v1/save", "tsk_nope", { url: "https://example.com/plain-reply" }); // Synthetic key fixture
  assert.equal(((await jsonBad.json()) as any).error.code, "unauthorized");
});

test("/v1/save plain mode: text with a link in it and no url saves the first link, cleaned and deduped like any url", async () => {
  const h = harness();
  const plain = async (body: Record<string, unknown>) => (await h.post("/v1/save?reply=text", h.keys.owner!, body)).text();
  const newest = () => h.shelf.recent({ actor: h.owner, limit: 1 }).items[0]!;
  const reel = "https://www.instagram.com/reel/Cx1yZ2AbCdE/";
  assert.equal(await plain({ text: `Watch this one: ${reel}?igsh=MWx0dGVzdA%3D%3D&utm_source=ig_web_copy_link.`, note: "for the hook" }), "Saved to your shelf");
  const item = newest();
  assert.equal(item.kind, "link");
  assert.equal(item.url, "https://instagram.com/reel/Cx1yZ2AbCdE", "igsh and utm dropped, as for any url");
  assert.equal(item.text, undefined, "the rest of the text is not kept");
  assert.equal(item.savers[0]!.note, "for the hook", "the note is what was sent");
  // The same reel as a bare url, as a shared URL sent as text, or under its post path: one item.
  for (const body of [{ url: `${reel}?igsh=other` }, { text: `${reel}?igsh=other` }, { text: "https://www.instagram.com/p/Cx1yZ2AbCdE/" }]) {
    assert.equal(await plain(body), "Already on your shelf", JSON.stringify(body));
  }
  // Text with no link is still an idea; the first of two links wins; a link that is not a web link is skipped.
  assert.equal(await plain({ text: "An idea with no link" }), "Saved to your shelf");
  assert.equal(newest().kind, "idea");
  await plain({ text: "(see https://example.com/first) and https://example.com/second" });
  assert.equal(newest().url, "https://example.com/first");
  assert.equal(firstLink("ftp://example.com/x and nothing else"), null);
  assert.equal(firstLink("wiki https://en.wikipedia.org/wiki/Foo_(bar), ok"), "https://en.wikipedia.org/wiki/Foo_(bar)");
  assert.equal(firstLink("\u201chttps://example.com/q\u201d"), "https://example.com/q");
  // The Shortcut's own request: the share-sheet URL as text, empty note.
  assert.equal(await plain({ text: "https://example.com/from-the-phone", note: "" }), "Saved to your shelf");
});

test("/v1/save JSON mode keeps text as text: a Helium idea that mentions a link stays an idea", async () => {
  const h = harness();
  const r = (await (await h.post("/v1/save", h.keys.owner!, { text: "Idea: redo the hero like https://example.com/hero" })).json()) as any;
  const item = h.shelf.get({ actor: h.owner, id: r.id })!;
  assert.equal(item.kind, "idea");
  assert.equal(item.text, "Idea: redo the hero like https://example.com/hero");
});

test("/v1/save CORS: only allowlisted origins get CORS headers; no wildcard by default", async () => {
  const ext = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
  const none = harness();
  const pre = await none.app.request("/v1/save", { method: "OPTIONS", headers: { origin: ext, "access-control-request-method": "POST" } });
  assert.equal(pre.status, 403);
  assert.equal(pre.headers.get("access-control-allow-origin"), null);

  const h = harness({ deps: { corsOrigins: [ext] } });
  const ok = await h.app.request("/v1/save", { method: "OPTIONS", headers: { origin: ext, "access-control-request-method": "POST" } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("access-control-allow-origin"), ext);
  assert.match(ok.headers.get("access-control-allow-headers") ?? "", /authorization/);
  const post = await h.post("/v1/save", h.keys.owner!, { text: "from the extension" }, { origin: ext });
  assert.equal(post.headers.get("access-control-allow-origin"), ext);
  const unauth = await h.post("/v1/save", "tsk_bad", { text: "x" }, { origin: ext }); // Synthetic key fixture
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("access-control-allow-origin"), ext, "the extension can read a 401");
  const other = await h.post("/v1/save", h.keys.owner!, { text: "from a page" }, { origin: "https://evil.example.com" });
  assert.equal(other.headers.get("access-control-allow-origin"), null);
  const otherPre = await h.app.request("/v1/save", { method: "OPTIONS", headers: { origin: "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba" } });
  assert.equal(otherPre.status, 403);
  assert.equal(otherPre.headers.get("access-control-allow-origin"), null);
  assert.ok(originAllowed("chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba", ["chrome-extension://*"]));
  assert.ok(!originAllowed("https://example.com", ["chrome-extension://*"]));
  assert.ok(!originAllowed(undefined, ["chrome-extension://*"]));
});

test("/v1/enrich routes: shelf:enrich only; pending, set and vector; a vector of another model or size is refused", async () => {
  const h = harness();
  const item = (await h.call("researcher", "shelf_save", { url: "https://example.com/enrich-me", note: "a note" })).out.item;
  for (const who of ["owner", "researcher"]) assert.equal((await h.app.request("/v1/enrich/pending", { headers: { authorization: `Bearer ${h.keys[who]}` } })).status, 403);
  const auth = { authorization: `Bearer ${h.keys.enrich}` };
  const pending = (await (await h.app.request("/v1/enrich/pending?limit=5", { headers: auth })).json()) as any;
  assert.deepEqual(pending.items, [{ id: item.id, kind: "link", notes: ["a note"], url: "https://example.com/enrich-me" }]);
  assert.equal((await h.app.request("/v1/enrich/pending?limit=0", { headers: auth })).status, 400);
  const vec = Buffer.from(new Float32Array([0, 0, 0, 1, 0]).buffer).toString("base64");
  assert.equal((await h.post(`/v1/enrich/${item.id}/vector`, h.keys.enrich!, { model: "other", dims: 5, vector: vec })).status, 409);
  assert.equal((await h.post(`/v1/enrich/${item.id}/vector`, h.keys.enrich!, { model: "fake-concepts-1", dims: 384, vector: vec })).status, 409);
  assert.equal((await h.post(`/v1/enrich/${item.id}/vector`, h.keys.enrich!, { model: "fake-concepts-1", dims: 5, vector: "AAAA" })).status, 400);
  assert.equal((await h.post(`/v1/enrich/${item.id}/vector`, h.keys.enrich!, { model: "fake-concepts-1", dims: 5, vector: vec })).status, 200);
  const done = await h.post(`/v1/enrich/${item.id}`, h.keys.enrich!, { state: "done", title: "A title", description: "One paragraph.", classifiers: { type: "article", topics: ["agents"], source: "example.com", why: "Shelf memory." }, model: "m" });
  assert.deepEqual(await done.json(), { ok: true, state: "done" });
  const bad = await h.post(`/v1/enrich/${item.id}`, h.keys.enrich!, { state: "done", classifiers: { type: "nope", topics: [], source: "x", why: "y" } });
  assert.equal(bad.status, 400);
  assert.equal((await h.post("/v1/enrich/01JZ0000000000000000000009", h.keys.enrich!, { state: "failed", error: "fetch-timeout" })).status, 404);
  const hit = await h.call("writer", "shelf_search", { q: "agent memory", mode: "meaning" });
  assert.equal(hit.out.hits[0].item.id, item.id);
  // The enrich key reaches nothing else.
  assert.equal((await h.post("/v1/save", h.keys.enrich!, { text: "x" })).status, 403);
});

test("enrichment failures survive a restart: a retryable failure comes due after its backoff, at most three times", async () => {
  let now = new Date("2030-01-01T00:00:00Z");
  const h = harness({ shelf: { now: () => now } });
  const item = (await h.call("researcher", "shelf_save", { url: "https://example.com/flaky" })).out.item;
  const blocked = (await h.call("researcher", "shelf_save", { url: "https://example.com/blocked" })).out.item;
  h.shelf.setEnrichment(blocked.id, { state: "failed", error: "fetch-blocked" });
  const ids = () => h.shelf.pendingEnrichment(10).map((i) => i.id);
  for (let n = 1; n <= 3; n++) {
    assert.deepEqual(ids(), [item.id], `attempt ${n}`);
    h.shelf.setEnrichment(item.id, { state: "failed", error: "fetch-timeout" });
    assert.deepEqual(ids(), [], "not before its backoff");
    now = new Date(now.getTime() + (ENRICH_BACKOFF_MS[n - 1] ?? 0) + 1);
  }
  assert.deepEqual(ids(), [], "three failures: it stays failed");
});

test("the remote enrichment store talks to the server's routes, reads the key at each call and never puts it in an error", async () => {
  const h = harness();
  const item = (await h.call("researcher", "shelf_save", { url: "https://example.com/remote", note: "n" })).out.item;
  const dir = mkdtempSync(join(tmpdir(), "tabor-remote-"));
  const keyFile = join(dir, "key");
  writeFileSync(keyFile, `${h.keys.enrich}\n`);
  const fetch: RemoteFetch = async (url, init) => {
    const res = await h.app.request(new URL(url).pathname + new URL(url).search, init);
    return { status: res.status, json: () => res.json() };
  };
  try {
    const store = new RemoteEnrichmentStore({ url: "http://localhost:8787", keyFile, fetch });
    const pending = await store.pendingEnrichment(10);
    assert.deepEqual(pending, [{ id: item.id, kind: "link", notes: ["n"], url: "https://example.com/remote" }]);
    await store.setVector(item.id, "fake-concepts-1", new Float32Array([1, 0, 0, 0, 0]));
    await store.setEnrichment(item.id, { state: "done", description: "D.", classifiers: { type: "article", topics: ["agents"], source: "example.com", why: "W." }, model: "m" });
    assert.equal(h.shelf.get({ actor: h.owner, id: item.id })!.enrichment.state, "done");
    await assert.rejects(store.setVector(item.id, "fake-concepts-1", new Float32Array(3)), (e: Error) => /409 embedder-mismatch/.test(e.message));
    writeFileSync(keyFile, "tsk_" + "B".repeat(43));
    await assert.rejects(store.pendingEnrichment(1), (e: Error) => /401/.test(e.message) && !e.message.includes("tsk_"));
    assert.throws(() => new RemoteEnrichmentStore({ url: "http://example.com", keyFile }), /https/);
    assert.throws(() => new RemoteEnrichmentStore({ url: "https://example.com" , keyFile: undefined }), /TABOR_ENRICH_KEY_FILE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the short-link resolver: only t.co and TikTok's short hosts, never a private address, one hop, no body", async () => {
  const calls: string[] = [];
  const pub = async () => ["93.184.215.14"];
  const transport = async (u: URL, method: "HEAD" | "GET", address: string) => {
    calls.push(`${method} ${u.href} @${address}`);
    return method === "HEAD" ? { status: 405 } : { status: 301, location: "https://x.com/sampleuser/status/123?s=20" };
  };
  const r = createShortLinkResolver({ lookup: pub, transport });
  assert.equal(await r.resolve("http://t.co/abc"), "https://x.com/sampleuser/status/123?s=20");
  assert.deepEqual(calls, ["HEAD https://t.co/abc @93.184.215.14", "GET https://t.co/abc @93.184.215.14"]);
  assert.ok(r.handles("https://vm.tiktok.com/ZM123/") && r.handles("https://vt.tiktok.com/x") && !r.handles("https://bit.ly/x"));
  const code = (p: Promise<unknown>) => p.then(() => "resolved", (e) => (e instanceof ResolveError ? e.code : "other"));
  assert.equal(await code(r.resolve("https://bit.ly/abc")), "host");
  assert.equal(await code(r.resolve("https://user:pw@example.com/abc")), "host");
  assert.equal(await code(r.resolve("https://t.co:8443/abc")), "host");
  for (const ip of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "192.168.1.1", "::1", "fd00::1", "::ffff:127.0.0.1"]) {
    const n = calls.length;
    assert.equal(await code(createShortLinkResolver({ lookup: async () => ["93.184.215.14", ip], transport }).resolve("https://t.co/abc")), "blocked", ip);
    assert.equal(calls.length, n, "nothing is sent to a blocked host");
  }
  assert.equal(await code(createShortLinkResolver({ lookup: pub, transport: async () => ({ status: 200 }) }).resolve("https://t.co/abc")), "no-redirect");
  assert.equal(await code(createShortLinkResolver({ lookup: pub, transport: async () => ({ status: 302, location: "javascript:alert(1)" }) }).resolve("https://t.co/abc")), "no-redirect");
  assert.equal(await code(createShortLinkResolver({ lookup: pub, transport: async () => { throw new Error("boom"); } }).resolve("https://t.co/abc")), "network");
});

test("Pacific day bounds across standard and daylight time", () => {
  assert.equal(pacificBound("2030-01-01", false), "2030-01-01T08:00:00.000Z");
  assert.equal(pacificBound("2030-01-01", true), "2030-01-02T07:59:59.999Z");
  assert.equal(pacificBound("2030-07-04", false), "2030-07-04T07:00:00.000Z");
  assert.equal(pacificBound("2030-03-10", true), "2030-03-11T06:59:59.999Z"); // the spring-forward day is 23 hours
  assert.equal(pacificBound("2030-02-30", false), "2030-02-30");
  assert.equal(pacificBound("2030-01-01T10:00:00Z", false), "2030-01-01T10:00:00Z");
});

test("bin/enrich picks its store: remote with TABOR_ENRICH_URL, else the local db, else none", async () => {
  const { shelfStore } = await import("../bin/enrich.ts");
  const dir = mkdtempSync(join(tmpdir(), "tabor-bin-"));
  try {
    assert.ok(shelfStore({ TABOR_ENRICH_URL: "https://shelf.example.com", TABOR_ENRICH_KEY_FILE: join(dir, "key") }) instanceof RemoteEnrichmentStore);
    const local = shelfStore({ TABOR_DB: join(dir, "shelf.db") })!;
    assert.ok(local && !(local instanceof RemoteEnrichmentStore));
    assert.deepEqual(await local.pendingEnrichment(5), []);
    assert.equal(shelfStore({}), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bin/serve builds the server on a db: migrations run, health answers, the vector route expects the store's MiniLM", async () => {
  const { build } = await import("../bin/serve.ts");
  const dir = mkdtempSync(join(tmpdir(), "tabor-serve-"));
  try {
    assert.throws(() => build({}), /TABOR_DB/);
    const { app, shelf, worker, model } = build({ TABOR_DB: join(dir, "shelf.db") });
    worker.stop();
    assert.equal(model.model, "Xenova/all-MiniLM-L6-v2:q8");
    assert.equal(model.dims, 384);
    const tables = (shelf.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
    for (const t of ["items", "mention_outbox", "citations"]) assert.ok(tables.includes(t), t);
    assert.equal((await app.request("/v1/health")).status, 200);
    shelf.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the resolver also expands tiktok.com/t/ short links", async () => {
  const { isResolvable } = await import("../src/server/resolve.ts");
  assert.equal(isResolvable("https://www.tiktok.com/t/ZPLEUvQUq/"), true);
  assert.equal(isResolvable("https://tiktok.com/t/ZPNe8sapM"), true);
  assert.equal(isResolvable("https://vm.tiktok.com/ZM123/"), true);
  assert.equal(isResolvable("https://www.tiktok.com/@user/video/123"), false);
  assert.equal(isResolvable("https://example.com/t/abc"), false);
});
