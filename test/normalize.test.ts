// URL normalization (spec part 6): APP-17's fixture table and this package's synthetic table, idempotence, and a
// property-style check that many raw variants of one post collapse to one key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { xVariants } from "./helpers.ts";
import { normalizeUrl, resolveAndNormalize, urlKeyOf, UrlError, type ShortLinkResolver } from "../src/store/normalize.ts";

interface Row { raw: string; url: string; key: string; note: string; needsResolve?: boolean }
const load = (rel: string) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as Row[];
const privateFixture = "../experiments/fixtures/normalize.json";
const privateRows = existsSync(new URL(privateFixture, import.meta.url)) ? load(privateFixture) : undefined;
const tables: Array<[string, Row[]]> = [
  ...(privateRows ? [["private research table", privateRows] as [string, Row[]]] : []),
  ["synthetic table", load("./fixtures/normalize-synthetic.json")],
];

for (const [name, rows] of tables) {
  test(`${name}: every row gives its url, key and needsResolve`, async (t) => {
    assert.ok(rows.length >= 20, `${name} has ${rows.length} rows`);
    for (const r of rows) {
      await t.test(`${r.note}: ${r.raw}`, () => {
        const n = normalizeUrl(r.raw);
        assert.equal(n.url, r.url, "url");
        assert.equal(n.key, r.key, "key");
        assert.equal(Boolean(n.needsResolve), Boolean(r.needsResolve), "needsResolve");
      });
    }
  });
  test(`${name}: normalizing the canonical url gives the same key`, () => {
    for (const r of rows) assert.equal(normalizeUrl(normalizeUrl(r.raw).url).key, normalizeUrl(r.raw).key, r.raw);
  });
}

test("the private research X rows collapse to 15 keys", { skip: !privateRows }, () => {
  const rows = privateRows!;
  assert.equal(new Set(rows.filter((r) => r.key.startsWith("x:status:")).map((r) => r.key)).size, 15);
});

test("non-web schemes and garbage are refused with UrlError", () => {
  for (const bad of ["javascript:alert(1)", "ftp://example.com/x", "mailto:someone", "", "http://"]) {
    assert.throws(() => normalizeUrl(bad), UrlError, bad);
  }
});

test("property: 36 raw variants of one X post give one urlKey", () => {
  const variants = xVariants("1000000000000000042");
  assert.equal(variants.length, 36);
  const keys = new Set(variants.map((v) => urlKeyOf(normalizeUrl(v).key)));
  assert.equal(keys.size, 1);
  assert.match([...keys][0]!, /^[0-9a-f]{64}$/);
});

test("property: generic URLs ignore param order, tracking params, host case, www and fragment", () => {
  const base = { a: "1", b: "two", c: "3" };
  const keys = new Set<string>();
  const orders = [["a", "b", "c"], ["c", "b", "a"], ["b", "a", "c"]] as const;
  for (const host of ["https://example.com", "https://WWW.Example.com", "http://m.example.com", "https://example.com:443"]) {
    for (const order of orders) {
      for (const extra of ["", "&utm_medium=x", "&fbclid=1&gclid=2"]) {
        const q = order.map((k) => `${k}=${base[k]}`).join("&");
        keys.add(normalizeUrl(`${host}/page?${q}${extra}#frag`).key);
      }
    }
  }
  assert.deepEqual([...keys], ["https://example.com/page?a=1&b=two&c=3"]);
});

test("a short link is expanded by the resolver, which the store never calls itself", async () => {
  const calls: string[] = [];
  const resolver: ShortLinkResolver = {
    resolve: async (url) => {
      calls.push(url);
      return "https://www.tiktok.com/@sampleuser/video/7000000000000000009?_r=1";
    },
  };
  const n = await resolveAndNormalize(" https://vm.tiktok.com/ZMsample9/ ", resolver);
  assert.equal(n.key, "tiktok:post:7000000000000000009");
  assert.deepEqual(calls, ["https://vm.tiktok.com/ZMsample9/"]);
  assert.equal((await resolveAndNormalize("https://example.com/a", resolver)).key, "https://example.com/a");
  assert.equal(calls.length, 1, "a normal link isn't resolved");
  assert.equal((await resolveAndNormalize("https://t.co/Sample1")).needsResolve, true, "without a resolver it stays needsResolve");
});
