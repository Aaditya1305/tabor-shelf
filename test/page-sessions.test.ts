// His shelf page's sessions in the store (spec part 7): a session survives a new server on the same database, a
// revoked owner key ends its sessions, sign-out deletes the row, an expired session is refused and swept, the database
// never holds the raw session id or the CSRF token, last_seen_at moves at most hourly, and shutdown commits every
// review still in its undo window. All data is synthetic.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPage, COOKIE } from "../src/server/page/index.ts";
import { SEEN_EVERY_MS, SESSION_MS } from "../src/server/page/sessions.ts";
import { Shelf } from "../src/store/store.ts";
import { fakeEmbedder } from "./helpers.ts";

const BASE = "http://localhost";

function tempDb(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "tabor-sessions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "shelf.db");
}

/** A page over a shelf at `path`: a fresh store and page each call, as after a redeploy. */
function boot(path: string, clock: { t: number }) {
  const shelf = new Shelf({ path, embedder: fakeEmbedder() });
  const app = createPage({ shelf, now: () => clock.t, timers: false, log: () => {} });
  const req = (p: string, init: RequestInit & { cookie?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    return app.request(`${BASE}${p}`, { ...init, headers });
  };
  const signIn = async (key: string) => {
    const g = await req("/signin");
    const pre = /name="pre" value="([^"]+)"/.exec(await g.text())![1]!;
    const preCookie = g.headers.getSetCookie().find((c) => c.startsWith("tabor_pre="))!.split(";")[0]!;
    const res = await req("/signin", {
      method: "POST", cookie: preCookie,
      headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
      body: new URLSearchParams({ pre, key }).toString(),
    });
    assert.equal(res.status, 303);
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`))!.split(";")[0]!;
    const page = await req("/", { cookie });
    assert.equal(page.status, 200);
    const csrf = /<meta name="csrf" content="([^"]+)"/.exec(await page.text())![1]!;
    return { cookie, csrf, id: cookie.slice(COOKIE.length + 1) };
  };
  const post = (p: string, s: { cookie: string; csrf: string }, body: unknown) =>
    req(p, { method: "POST", cookie: s.cookie, headers: { "content-type": "application/json", origin: BASE, "x-csrf-token": s.csrf }, body: JSON.stringify(body) });
  const rows = () => shelf.db.prepare("SELECT * FROM page_sessions").all() as Array<Record<string, unknown>>;
  return { shelf, app, req, signIn, post, rows };
}

const ownerKey = (shelf: Shelf) => shelf.mintKey({ name: "owner", handle: "owner", scopes: ["shelf:read", "shelf:write", "shelf:owner"] });

test("a session survives a new server on the same database, and its CSRF token still works", async (t) => {
  const path = tempDb(t);
  const clock = { t: Date.parse("2026-11-30T12:00:00Z") };
  const a = boot(path, clock);
  const key = ownerKey(a.shelf);
  const researcher = a.shelf.mintKey({ name: "researcher", handle: "researcher", scopes: ["shelf:read", "shelf:write"] });
  const id = a.shelf.save({ actor: a.shelf.authenticate(researcher)!, url: "https://example.com/synthetic/redeploy" }).item!.id;
  const s = await a.signIn(key);
  a.shelf.close();

  clock.t += 60_000;
  const b = boot(path, clock);
  t.after(() => b.shelf.close());
  const page = await b.req("/", { cookie: s.cookie });
  assert.equal(page.status, 200, "still signed in after the restart");
  assert.match(await page.text(), new RegExp(`<meta name="csrf" content="${s.csrf}"`), "the same CSRF token");
  const r = await b.post("/review", s, { ids: [id], action: "keep" });
  assert.equal(r.status, 200);
  b.app.pending.flushAll();
  assert.equal(b.shelf.get({ actor: b.shelf.authenticate(key)!, id })!.state, "kept");
});

test("the database never holds the session id, the CSRF token or the key", async (t) => {
  const path = tempDb(t);
  const clock = { t: Date.parse("2026-11-30T12:00:00Z") };
  const h = boot(path, clock);
  t.after(() => h.shelf.close());
  const key = ownerKey(h.shelf);
  const s = await h.signIn(key);
  const rows = h.rows();
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!).sort(), ["created_at", "expires_at", "id_hash", "key_name", "last_seen_at"]);
  assert.equal(rows[0]!.key_name, "owner");
  assert.match(String(rows[0]!.id_hash), /^[0-9a-f]{64}$/);
  assert.equal(rows[0]!.expires_at, clock.t + SESSION_MS);
  h.shelf.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const bytes = readFileSync(path).toString("latin1");
  for (const [what, v] of [["session id", s.id], ["csrf token", s.csrf], ["key", key]] as const) assert.ok(!bytes.includes(v), `no ${what} in the db file`);
});

test("revoking the owner key ends its sessions at once and deletes their rows", async (t) => {
  const h = boot(tempDb(t), { t: Date.parse("2026-11-30T12:00:00Z") });
  t.after(() => h.shelf.close());
  const key = ownerKey(h.shelf);
  const s1 = await h.signIn(key);
  const s2 = await h.signIn(key);
  assert.equal(h.rows().length, 2);
  h.shelf.revokeKey("owner");
  assert.equal(h.rows().length, 0, "revocation deletes the key's sessions");
  for (const s of [s1, s2]) {
    assert.equal((await h.req("/", { cookie: s.cookie })).headers.get("location"), "/signin");
    assert.equal((await h.post("/review", s, { ids: ["01JZZZZZZZZZZZZZZZZZZZZZZZ"], action: "keep" })).status, 401);
  }
  // A row left behind (say, written before the revoke by another process) still makes no actor, and is deleted.
  const s3 = h.shelf.mintKey({ name: "owner-2", handle: "owner", scopes: ["shelf:owner", "shelf:read"] });
  const live = await h.signIn(s3);
  h.shelf.db.prepare("UPDATE keys SET revoked_at = '2026-11-30T12:00:00Z' WHERE name = 'owner-2'").run();
  assert.equal((await h.req("/", { cookie: live.cookie })).headers.get("location"), "/signin");
  assert.equal(h.rows().length, 0);
  assert.equal(h.shelf.ownerActorFor("owner-2"), null);
});

test("ownerActorFor answers only a live owner key's name", (t) => {
  const h = boot(tempDb(t), { t: 0 });
  t.after(() => h.shelf.close());
  ownerKey(h.shelf);
  h.shelf.mintKey({ name: "owner-read", handle: "owner", scopes: ["shelf:read"] });
  h.shelf.mintKey({ name: "researcher", handle: "researcher", scopes: ["shelf:read", "shelf:write"] });
  assert.equal(h.shelf.ownerActorFor("owner")?.keyName, "owner");
  assert.equal(h.shelf.ownerActorFor("owner-read"), null, "a owner key without shelf:owner");
  assert.equal(h.shelf.ownerActorFor("researcher"), null);
  assert.equal(h.shelf.ownerActorFor("nobody"), null);
  assert.equal(h.shelf.ownerActorFor("' OR 1=1 --"), null);
});

test("sign-out deletes the row", async (t) => {
  const h = boot(tempDb(t), { t: Date.parse("2026-11-30T12:00:00Z") });
  t.after(() => h.shelf.close());
  const s = await h.signIn(ownerKey(h.shelf));
  assert.equal(h.rows().length, 1);
  const out = await h.req("/signout", { method: "POST", cookie: s.cookie, headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: s.csrf }).toString() });
  assert.equal(out.status, 303);
  assert.equal(h.rows().length, 0);
  assert.equal((await h.req("/", { cookie: s.cookie })).headers.get("location"), "/signin");
});

test("an expired session is refused and deleted; expired rows are swept at start; last_seen moves at most hourly", async (t) => {
  const path = tempDb(t);
  const clock = { t: Date.parse("2026-11-30T12:00:00Z") };
  const h = boot(path, clock);
  const key = ownerKey(h.shelf);
  const s = await h.signIn(key);
  const start = clock.t;

  clock.t += SEEN_EVERY_MS - 1;
  await h.req("/", { cookie: s.cookie });
  assert.equal(h.rows()[0]!.last_seen_at, start, "not within the hour");
  clock.t += 1;
  await h.req("/", { cookie: s.cookie });
  assert.equal(h.rows()[0]!.last_seen_at, clock.t, "refreshed after an hour");
  assert.equal(h.rows()[0]!.expires_at, start + SESSION_MS, "the 30 days don't slide");

  clock.t = start + SESSION_MS;
  assert.equal((await h.req("/", { cookie: s.cookie })).headers.get("location"), "/signin");
  assert.equal(h.rows().length, 0, "the expired row is deleted");

  // A row that expired while the server was down is swept when the next one starts.
  const s2 = await h.signIn(key);
  assert.ok(s2);
  h.shelf.close();
  clock.t += SESSION_MS + 1;
  const b = boot(path, clock);
  t.after(() => b.shelf.close());
  assert.equal(b.rows().length, 0);
});

test("shutdown commits every review still in its undo window, for every session; later reviews commit at once", async (t) => {
  const h = boot(tempDb(t), { t: Date.parse("2026-11-30T12:00:00Z") });
  t.after(() => h.shelf.close());
  const key = ownerKey(h.shelf);
  const researcher = h.shelf.authenticate(h.shelf.mintKey({ name: "researcher", handle: "researcher", scopes: ["shelf:read", "shelf:write"] }))!;
  const ids = Array.from({ length: 4 }, (_, i) => h.shelf.save({ actor: researcher, url: `https://example.com/synthetic/flush-${i}` }).item!.id);
  const owner = h.shelf.authenticate(key)!;
  const state = (id: string) => h.shelf.get({ actor: owner, id })!.state;
  const phone = await h.signIn(key);
  const laptop = await h.signIn(key);
  assert.equal((await h.post("/review", phone, { ids: [ids[0]], action: "keep" })).status, 200);
  assert.equal((await h.post("/review", laptop, { ids: [ids[1]], action: "toss" })).status, 200);
  assert.equal(state(ids[0]!), "suggested", "still in the undo window");
  assert.equal(h.app.shutdown(), 2);
  assert.equal(state(ids[0]!), "kept");
  assert.equal(state(ids[1]!), "tossed");
  const late = await h.post("/review", phone, { ids: [ids[2]], action: "keep" });
  const { token } = (await late.json()) as { token: string };
  assert.equal(state(ids[2]!), "kept", "after shutdown a review commits at once");
  assert.equal((await h.post("/review/undo", phone, { token })).status, 409);
  assert.equal(state(ids[3]!), "suggested");
});
