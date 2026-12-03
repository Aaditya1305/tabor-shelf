// Shared package documentation.
// maps https://<host>/shelf to http://127.0.0.1:8798/shelf with the prefix kept. The key server and page flows run
// twice, at the root and under /shelf: MCP, /v1/save, /v1/health, sign-in (cookie Path, redirect target), the page's
// links and forms, review by JSON and by form, assets, and 404 outside the path. Then the clients that join a base
// URL with a path: the Helium extension and the remote enrichment store. All data is synthetic.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkHealth, postSave, type FetchLike } from "../clients/helium-extension/lib/api.js";
import { normalizeBase, originPattern } from "../clients/helium-extension/lib/settings.js";
import { RemoteEnrichmentStore, type RemoteFetch } from "../src/enrich/remote-store.ts";
import { checkBasePath, COOKIE } from "../src/server/page/index.ts";
import { harness } from "./server-harness.ts";

const ORIGIN = "http://localhost";

for (const base of ["", "/shelf"]) {
  const label = base || "(root)";
  const at = (p: string) => `${base}${p}`;

  const setup = () => {
    const h = harness({ deps: { basePath: base, commit: "abc1234" } });
    const req = (path: string, init: RequestInit & { cookie?: string } = {}) => {
      const headers = new Headers(init.headers);
      if (init.cookie) headers.set("cookie", init.cookie);
      return h.app.request(`${ORIGIN}${path}`, { ...init, headers });
    };
    const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? null;
    const signIn = async () => {
      const g = await req(at("/signin"));
      assert.equal(g.status, 200);
      const pre = /name="pre" value="([^"]+)"/.exec(await g.text())![1]!;
      const preSet = cookieOf(g, "tabor_pre")!;
      const res = await req(at("/signin"), {
        method: "POST",
        cookie: preSet.split(";")[0]!,
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
        body: new URLSearchParams({ pre, key: h.keys.owner! }).toString(),
      });
      const set = cookieOf(res, COOKIE);
      return { res, preSet, set, cookie: set!.split(";")[0]! };
    };
    return { ...h, req, signIn };
  };

  test(`${label}: MCP, /v1/save and /v1/health answer under the base path`, async () => {
    const h = setup();
    const r = await h.call("researcher", "shelf_save", { url: "https://example.com/base/mcp" });
    assert.equal(r.isError, false);
    assert.equal(r.out.outcome, "created");

    const saved = await h.post(at("/v1/save"), h.keys.owner!, { url: "https://example.com/base/rest" });
    assert.equal(saved.status, 200);
    assert.equal(((await saved.json()) as { state: string }).state, "kept");

    const health = await h.app.request(at("/v1/health"));
    assert.deepEqual(await health.json(), { ok: true, version: "9.9.9-test", commit: "abc1234" });

    const pending = await h.app.request(at("/v1/enrich/pending"), { headers: { authorization: `Bearer ${h.keys.enrich}` } });
    assert.equal(pending.status, 200);
  });

  test(`${label}: sign-in sets the cookie on the base path and sends him to the page under it`, async () => {
    const h = setup();
    const unsigned = await h.req(at("/"));
    assert.equal(unsigned.status, 303);
    assert.equal(unsigned.headers.get("location"), at("/signin"));

    const s = await h.signIn();
    assert.match(s.preSet, new RegExp(`Path=${at("/signin").replace(/\//g, "\\/")}(;|$)`));
    assert.equal(s.res.status, 303);
    assert.equal(s.res.headers.get("location"), at("/"));
    assert.match(s.set!, new RegExp(`Path=${(base || "/").replace(/\//g, "\\/")}(;|$)`));

    const page = await h.req(at("/"), { cookie: s.cookie });
    assert.equal(page.status, 200);
    const html = await page.text();
    // Every link, form and asset on the page sits under the base path; nothing points at the bare root.
    const urls = [...html.matchAll(/\b(?:href|action|src)="([^"]*)"/g)].map((m) => m[1]!).filter((u) => u.startsWith("/"));
    assert.ok(urls.length >= 8, `found ${urls.length} local urls`);
    for (const u of urls) assert.ok(u.startsWith(`${base}/`), `${u} is outside ${label}`);
    assert.ok(html.includes(`<meta name="base" content="${base}">`));
    assert.ok(html.includes(`action="${at("/signout")}"`));
    assert.ok(html.includes(`href="${at("/assets/shelf.css")}?v=`));

    const out = await h.req(at("/signout"), { method: "POST", cookie: s.cookie, headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: `csrf=${encodeURIComponent(/<meta name="csrf" content="([^"]+)"/.exec(html)![1]!)}` });
    assert.equal(out.status, 303);
    assert.equal(out.headers.get("location"), at("/signin"));
    assert.match(out.headers.getSetCookie().join("\n"), new RegExp(`${COOKIE}=;.*Path=${(base || "/").replace(/\//g, "\\/")}`));
  });

  test(`${label}: review by JSON and by form; the form comes back to the page under the base path`, async () => {
    const h = setup();
    const ids = [0, 1].map((i) => h.shelf.save({ actor: h.researcher, url: `https://example.com/base/review-${i}` }).item!.id);
    const s = await h.signIn();
    const html = await (await h.req(at("/"), { cookie: s.cookie })).text();
    const csrf = /<meta name="csrf" content="([^"]+)"/.exec(html)![1]!;

    const json = await h.req(at("/review"), { method: "POST", cookie: s.cookie, headers: { "content-type": "application/json", origin: ORIGIN, "x-csrf-token": csrf }, body: JSON.stringify({ ids: [ids[0]], action: "keep" }) });
    assert.equal(json.status, 200);
    assert.equal(((await json.json()) as { action: string }).action, "keep");

    const form = await h.req(at("/review"), {
      method: "POST",
      cookie: s.cookie,
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
      body: new URLSearchParams([["csrf", csrf], ["action", "toss"], ["ids", ids[1]!], ["back", at("/?tab=shelf")]]).toString(),
    });
    assert.equal(form.status, 303);
    assert.equal(form.headers.get("location"), at("/?tab=shelf"));
    assert.equal(h.shelf.get({ actor: h.owner, id: ids[1]! })!.state, "tossed");

    // A back path outside the base comes home instead.
    if (base) {
      const off = await h.req(at("/visibility"), {
        method: "POST",
        cookie: s.cookie,
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
        body: new URLSearchParams({ csrf, id: ids[0]!, visibility: "private", back: "/elsewhere" }).toString(),
      });
      assert.equal(off.status, 303);
      assert.equal(off.headers.get("location"), at("/"));
    }

    const cross = await h.req(at("/review"), { method: "POST", cookie: s.cookie, headers: { "content-type": "application/json", origin: "https://evil.example", "x-csrf-token": csrf }, body: JSON.stringify({ ids: [ids[0]], action: "toss" }) });
    assert.equal(cross.status, 403);
  });

  test(`${label}: assets load under the base path, and the script fetches through it`, async () => {
    const h = setup();
    const css = await h.app.request(at("/assets/shelf.css"));
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type")!, /text\/css/);
    const js = await h.app.request(at("/assets/shelf.js"));
    assert.equal(js.status, 200);
    const src = await js.text();
    assert.match(src, /meta\[name="base"\]/);
    assert.match(src, /fetch\(base \+ path/);
    assert.doesNotMatch(src, /fetch\("\//);
    assert.doesNotMatch(src, /location(\.href)?\s*=\s*"\//);
  });

  if (base) {
    test(`${label}: nothing answers outside the base path; the bare base opens the page`, async () => {
      const h = setup();
      for (const p of ["/", "/mcp", "/v1/health", "/v1/save", "/signin", "/assets/shelf.css", "/shelfx/v1/health", "/other/shelf/v1/health"]) {
        const get = await h.app.request(p);
        assert.equal(get.status, 404, `GET ${p}`);
      }
      const mcp = await h.post("/mcp", h.keys.researcher!, { jsonrpc: "2.0", id: 1, method: "tools/list" });
      assert.equal(mcp.status, 404);
      const save = await h.post("/v1/save", h.keys.owner!, { url: "https://example.com/base/outside" });
      assert.equal(save.status, 404);
      assert.equal(h.shelf.recent({ actor: h.owner, limit: 10 }).total, 0, "nothing saved outside the path");

      const bare = await h.app.request(`${base}?tab=shelf`);
      assert.equal(bare.status, 308);
      assert.equal(bare.headers.get("location"), `${base}/?tab=shelf`);
    });
  }
}

test("TABOR_BASE_PATH: empty is the root; otherwise a leading slash, no trailing one, plain segments", () => {
  assert.equal(checkBasePath(undefined), "");
  assert.equal(checkBasePath(""), "");
  assert.equal(checkBasePath("/shelf"), "/shelf");
  assert.equal(checkBasePath("/a/b-c_d.e"), "/a/b-c_d.e");
  for (const bad of ["/", "shelf", "/shelf/", "//shelf", "/sh elf", "/shelf?x", "/shelf#x", "/../shelf", "/a/./b", "/%2e"]) {
    assert.throws(() => checkBasePath(bad), /TABOR_BASE_PATH/, bad);
  }
});

test("bin/serve validates TABOR_BASE_PATH at start and serves under it", async () => {
  const { build } = await import("../bin/serve.ts");
  const dir = mkdtempSync(join(tmpdir(), "tabor-base-"));
  try {
    assert.throws(() => build({ TABOR_DB: join(dir, "bad.db"), TABOR_BASE_PATH: "/shelf/" }), /TABOR_BASE_PATH/);
    const { app, shelf, worker, commit } = build({ TABOR_DB: join(dir, "shelf.db"), TABOR_BASE_PATH: "/shelf", TABOR_COMMIT: "feedbee" });
    worker.stop();
    assert.equal(commit, "feedbee");
    assert.deepEqual(await (await app.request("/shelf/v1/health")).json(), { ok: true, version: "0.0.0", commit: "feedbee" });
    assert.equal((await app.request("/v1/health")).status, 404);
    shelf.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Helium extension: a base URL with a path posts and checks health under it; permission asks for the origin only", async () => {
  const base = normalizeBase("https://shelf.example.com/shelf/")!;
  assert.equal(base, "https://shelf.example.com/shelf");
  assert.equal(originPattern(base), "https://shelf.example.com/*");
  const seen: string[] = [];
  const fake: FetchLike = async (url) => {
    seen.push(String(url));
    return { status: 200, ok: true, json: async () => (String(url).endsWith("/health") ? { ok: true, version: "0.0.0" } : { outcome: "created", id: "01J", state: "kept" }) };
  };
  assert.equal((await postSave({ base, key: "k" }, { url: "https://example.com/a" }, fake)).kind, "saved");
  assert.equal((await checkHealth(base, fake)).ok, true);
  assert.deepEqual(seen, ["https://shelf.example.com/shelf/v1/save", "https://shelf.example.com/shelf/v1/health"]);
});

test("the remote enrichment store keeps the base URL's path", async () => {
  const h = harness({ deps: { basePath: "/shelf" } });
  const item = (await h.call("researcher", "shelf_save", { url: "https://example.com/base/enrich" })).out.item;
  const dir = mkdtempSync(join(tmpdir(), "tabor-base-remote-"));
  const keyFile = join(dir, "key");
  writeFileSync(keyFile, `${h.keys.enrich}\n`);
  const urls: string[] = [];
  const fetch: RemoteFetch = async (url, init) => {
    urls.push(url);
    const u = new URL(url);
    const res = await h.app.request(u.pathname + u.search, init);
    return { status: res.status, json: () => res.json() };
  };
  try {
    for (const url of ["https://shelf.example.com/shelf", "https://shelf.example.com/shelf/"]) {
      const store = new RemoteEnrichmentStore({ url, keyFile, fetch });
      const pending = await store.pendingEnrichment(5);
      assert.deepEqual(pending.map((p) => p.id), [item.id]);
    }
    assert.ok(urls.every((u) => u.startsWith("https://shelf.example.com/shelf/v1/enrich/")), urls.join(" "));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
