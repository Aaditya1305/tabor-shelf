import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { migrate, MIGRATIONS } from '../src/store/migrations.ts';
import { PROTOTYPE_BYTES, PROTOTYPE_REQUEST_BYTES, pageDocError } from '../src/store/page-doc.ts';
import { FRAME_CSP } from '../src/server/page/typed.ts';
import { typedFixtures } from './fixtures/typed-pages.ts';
import { harness } from './server-harness.ts';

function setup() {
  let clock = new Date('2026-12-01T12:00:00Z');
  const h = harness({ shelf: { now: () => clock }, deps: { ratePerMinute: 1000, basePath: '/shelf', publicUrl: 'https://shelf.example.com/shelf', ticketUrl: 'https://hive.example.com/app/t/{key}' } });
  h.keys.worker = h.shelf.mintKey({ name: 'typed-builder', handle: 'builder', scopes: ['shelf:page'] });
  h.keys.other = h.shelf.mintKey({ name: 'other-builder', handle: 'builder', scopes: ['shelf:page'] });
  const cookie = `tabor_session=${h.app.page.sessions.open(h.owner).id}`;
  const request = (method: string, path: string, key: string | undefined, body?: unknown) => h.app.request(`/shelf${path}`, {
    method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const publish = (page: unknown, key = h.keys.worker) => request('POST', '/v1/pages', key, page);
  const get = (id: string, key = h.keys.reader) => request('GET', `/v1/pages/${id}`, key);
  return { ...h, cookie, request, publish, get, tick: () => { clock = new Date(clock.getTime() + 60_000); } };
}
const addFormats = addFormatsModule as unknown as (a: Ajv2020) => Ajv2020;
const ajv = addFormats(new Ajv2020({ strict: false }));
for (const n of ['../common', 'page', 'page-summary']) ajv.addSchema(JSON.parse(readFileSync(new URL(`../contracts/shelf/pages/${n}.schema.json`, import.meta.url), 'utf8')));
const pageFormat = JSON.parse(readFileSync(new URL('../contracts/shelf/pages/page.schema.json', import.meta.url), 'utf8')) as { $defs: { provider: { enum: string[] } } };
const summaryValid = ajv.getSchema('https://contracts.tabor-shelf.invalid/shelf/v1/pages/page-summary.schema.json')!;

for (const fixture of typedFixtures) {
  test(`typed page: ${fixture.type} accepted, stored, summarized and rendered`, async () => {
    const h = setup();
    for (const provider of pageFormat.$defs.provider.enum) assert.equal(pageDocError({ ...fixture, provider }), null, provider);
    const res = await h.publish(fixture);
    assert.equal(res.status, 201, await res.clone().text());
    const p = await res.json() as any;
    assert.ok(summaryValid(p), JSON.stringify(summaryValid.errors));
    assert.equal(p.version, 1);
    assert.equal(p.visibility, 'private');
    assert.equal(p.republishedAt, undefined);
    const got = await h.get(p.id);
    assert.equal(got.status, 200);
    assert.deepEqual(await got.json(), p);
    assert.match(p.url, new RegExp(`/shelf/p/${p.id}$`));
    const stored = h.shelf.db.prepare('SELECT * FROM pages WHERE id=?').get(p.id) as any;
    const doc = JSON.parse(stored.doc);
    assert.equal(stored.type, fixture.type);
    const expectedBody = structuredClone(fixture.body); Reflect.deleteProperty(expectedBody, "bundle");
    assert.deepEqual(doc, expectedBody);
    assert.equal(Reflect.get(doc, "bundle"), undefined);
    assert.equal(stored.body, fixture.answer);
    const html = await h.app.request(`/shelf/p/${p.id}`, { headers: { cookie: h.cookie } });
    assert.equal(html.status, 200);
    const text = await html.text();
    assert.ok(text.includes(fixture.title));
    assert.ok(text.includes(fixture.answer));
    assert.match(text, /v1/);
    assert.match(text, /Private · Share/);
    assert.match(text, /min read/);
    assert.match(text, /hive.example.com\/app\/t\/APP-291/);
    assert.match(html.headers.get("content-security-policy")!, /frame-src 'self'/);
    if (fixture.type === 'comparison') {
      assert.match(text, /class="comparison"/);
      assert.match(text, /comparison-stack/);
      assert.match(text, /winner-top/);
      assert.match(text, /Gemini · Codex/);
    }
    if (fixture.type === 'prototype') assert.match(text, /sandbox="allow-scripts"/);
    h.app.page.shutdown(); h.shelf.close();
  });
  const required: Record<string, string[]> = { research: ['findings', 'unknowns'], concept: ['figure'], comparison: ['options', 'verdict', 'decides'], prototype: ['tryThis', 'answers', 'bundle'] };
  for (const block of required[fixture.type]!) test(`${fixture.type}: missing ${block} names the failing block`, async () => {
    const h = setup(), page = structuredClone(fixture);
    Reflect.deleteProperty(page.body, block);
    const r = await h.publish(page);
    assert.equal(r.status, 400);
    assert.match((await r.json() as any).error.message, new RegExp(block));
    assert.equal((h.shelf.db.prepare('SELECT count(*) AS n FROM pages').get() as any).n, 0);
    h.app.page.shutdown(); h.shelf.close();
  });
}

test('typed pages: required envelope fields, mismatched body, extras and blank answer refused', async () => {
  const h = setup();
  for (const field of ['type', 'title', 'answer', 'provider', 'body']) {
    const p = structuredClone(typedFixtures[0]!); Reflect.deleteProperty(p, field);
    const r = await h.publish(p); assert.equal(r.status, 400);
    assert.match((await r.json() as any).error.message, new RegExp(field === 'type' ? 'body|type' : field));
  }
  for (const patch of [{ answer: '  ' }, { answer: 'One. Two! Three? Four.' }, { answer: 'a'.repeat(401) }, { type: 'walkthrough' }, { version: 10 }, { provider: 'unknown' }, { body: typedFixtures[1]!.body }]) {
    const r = await h.publish({ ...typedFixtures[0], ...patch }); assert.equal(r.status, 400, JSON.stringify(patch));
  }
  assert.equal((await h.publish({ ...typedFixtures[0], answer: 'One. Two! Three?' })).status, 201);
  h.app.page.shutdown(); h.shelf.close();
});

test('comparison: same criteria, existing winner, unique option names and order independence', async () => {
  const h = setup();
  const p = structuredClone(typedFixtures.find((f) => f.type === 'comparison')!);
  const opts = p.body.options;
  opts[1]!.rows = { Missing: 'a' };
  let r = await h.publish(p); assert.equal(r.status, 400); assert.match((await r.json() as any).error.message, /rows/);
  opts[1]!.rows = Object.fromEntries(Object.entries(opts[0]!.rows).reverse());
  p.body.verdict.winner = 'Does not exist';
  r = await h.publish(p); assert.equal(r.status, 400); assert.match((await r.json() as any).error.message, /winner/);
  p.body.verdict.winner = opts[1]!.name;
  assert.equal((await h.publish(p)).status, 201);
  opts[1]!.name = opts[0]!.name;
  r = await h.publish(p); assert.equal(r.status, 400); assert.match((await r.json() as any).error.message, /name/);
  h.app.page.shutdown(); h.shelf.close();
});

test('images: at most three, including prototype images; source indices exist', async () => {
  const h = setup();
  const p = structuredClone(typedFixtures.find((f) => f.type === 'research')!);
  p.body.figures = Array.from({ length: 3 }, (_, i) => ({ image: `https://images.example.com/${i}.png`, caption: 'Sample' }));
  assert.equal((await h.publish(p)).status, 201);
  p.body.figures.push({ image: 'https://images.example.com/4.png', caption: 'Fourth' });
  let r = await h.publish(p); assert.equal(r.status, 400); assert.match((await r.json() as any).error.message, /figures|images/);
  delete p.body.figures; p.body.findings[0]!.source = 29;
  r = await h.publish(p); assert.equal(r.status, 400); assert.match((await r.json() as any).error.message, /source/);
  const proto = structuredClone(typedFixtures.find((f) => f.type === 'prototype')!);
  proto.body.bundle = '<img src="data:,x">'.repeat(4);
  r = await h.publish(proto); assert.equal(r.status, 400); assert.match((await r.json() as any).error.message, /images/);
  proto.body.bundle = '<img src="data:,x">'.repeat(3);
  assert.equal((await h.publish(proto)).status, 201);
  h.app.page.shutdown(); h.shelf.close();
});

test('size caps: 2 MB UTF-8 bundle, 2.5 MB prototype request, other requests stay 512 KB', async () => {
  const h = setup();
  const p = structuredClone(typedFixtures.find((f) => f.type === 'prototype')!);
  p.body.bundle = 'a'.repeat(PROTOTYPE_BYTES);
  assert.equal((await h.publish(p)).status, 201);
  p.body.bundle += 'a';
  let r = await h.publish(p); assert.equal(r.status, 400); assert.match((await r.json() as any).error.message, /bundle/);
  p.body.bundle = '🙂'.repeat(PROTOTYPE_BYTES / 4 + 1);
  r = await h.publish(p); assert.equal(r.status, 400); assert.match((await r.json() as any).error.message, /bundle/);
  p.body.bundle = 'a'.repeat(PROTOTYPE_REQUEST_BYTES);
  assert.equal((await h.publish(p)).status, 413);
  const research = structuredClone(typedFixtures.find((f) => f.type === 'research')!);
  research.body.findings[0]!.evidence = 'a'.repeat(512 * 1024);
  assert.equal((await h.publish(research)).status, 413);
  h.app.page.shutdown(); h.shelf.close();
});

test('republish: same URL, version, time, index and bundle change atomically; another key and owner refused', async () => {
  const h = setup();
  const original = typedFixtures.find((f) => f.type === 'prototype')!;
  const p = await (await h.publish(original)).json() as any;
  h.tick();
  const updated = { ...original, title: 'Republished synthetic prototype', body: { ...original.body, bundle: '<h1>Changed bundle</h1>', answers: 'A revised question' } };
  for (const who of ['other', 'owner', 'reader']) assert.equal((await h.request('PUT', `/v1/pages/${p.id}`, h.keys[who], updated)).status, 403);
  const r = await h.request('PUT', `/v1/pages/${p.id}`, h.keys.worker, updated);
  assert.equal(r.status, 200);
  const next = await r.json() as any;
  assert.ok(summaryValid(next)); assert.equal(next.version, 2); assert.equal(next.url, p.url);
  assert.equal(next.publishedAt, p.publishedAt); assert.notEqual(next.updatedAt, p.updatedAt); assert.equal(next.republishedAt, next.updatedAt);
  const actor = h.shelf.authenticate(h.keys.worker!)!;
  assert.equal(h.shelf.pageBundle({ actor, id: p.id }), updated.body.bundle);
  const bad = { ...updated, answer: '' };
  assert.equal((await h.request('PUT', `/v1/pages/${p.id}`, h.keys.worker, bad)).status, 400);
  assert.equal(h.shelf.getPage({ actor, id: p.id })!.version, 2);
  assert.equal(h.shelf.pageBundle({ actor, id: p.id }), updated.body.bundle);
  // Replacing a prototype with another type removes its bundle and updates explicit page search.
  assert.equal((await h.request('PUT', `/v1/pages/${p.id}`, h.keys.worker, typedFixtures[0])).status, 200);
  assert.equal(h.shelf.pageBundle({ actor, id: p.id }), null);
  assert.equal((h.shelf.db.prepare('SELECT count(*) AS n FROM page_bundles').get() as any).n, 0);
  h.app.page.shutdown(); h.shelf.close();
});

test('summaries: ticket filter, no bodies, shelf:read all and shelf:page only its saving key', async () => {
  const h = setup();
  const mine = await (await h.publish(typedFixtures[0])).json() as any;
  const theirs = await (await h.publish(typedFixtures[1], h.keys.other)).json() as any;
  await h.publish({ ...typedFixtures[2], ticket: 'APP-999' });
  for (const who of ['reader', 'owner', 'worker', 'other']) {
    const r = await h.request('GET', '/v1/pages?ticket=APP-291', h.keys[who]); assert.equal(r.status, 200);
    const data = await r.json() as any;
    assert.equal(data.pages.length, who === 'reader' || who === 'owner' ? 2 : 1);
    for (const p of data.pages) { assert.ok(summaryValid(p)); assert.equal(p.body, undefined); assert.equal(p.doc, undefined); assert.equal(p.bundle, undefined); }
  }
  assert.equal((await h.get(theirs.id, h.keys.worker)).status, 404);
  assert.equal((await h.get(mine.id, h.keys.other)).status, 404);
  assert.equal((await h.get(mine.id, h.keys.enrich)).status, 403);
  assert.equal((await h.request('GET', '/v1/pages?ticket=APP-291', h.keys.enrich)).status, 403);
  assert.equal((await h.request('GET', '/v1/pages?ticket=invalid', h.keys.reader)).status, 400);
  assert.equal((await h.request('GET', '/v1/pages', h.keys.reader)).status, 400);
  assert.equal((await h.request('GET', `/v1/pages/${mine.id}`, undefined)).status, 401);
  assert.equal((await h.publish(typedFixtures[0], h.keys.reader)).status, 403);
  h.app.page.shutdown(); h.shelf.close();
});

test('shelf:pages:read (the Hive server key): every summary through the two routes, nothing else', async () => {
  const h = setup();
  const hive = h.shelf.mintKey({ name: 'hive', handle: 'hive', scopes: ['shelf:pages:read'] });
  const a = await (await h.publish(typedFixtures[0])).json() as any;
  const b = await (await h.publish(typedFixtures[1], h.keys.other)).json() as any;
  const proto = await (await h.publish(typedFixtures[3])).json() as any;
  const list = await h.request('GET', '/v1/pages?ticket=APP-291', hive); assert.equal(list.status, 200);
  const data = await list.json() as any;
  assert.ok(data.pages.length >= 2);
  for (const p of data.pages) { assert.ok(summaryValid(p)); assert.equal(p.body, undefined); assert.equal(p.doc, undefined); assert.equal(p.bundle, undefined); }
  for (const id of [a.id, b.id]) { const r = await h.get(id, hive); assert.equal(r.status, 200); const s = await r.json() as any; assert.equal(s.doc, undefined); assert.equal(s.body, undefined); }
  assert.equal((await h.publish(typedFixtures[0], hive)).status, 403);
  assert.equal((await h.request('PUT', `/v1/pages/${a.id}`, hive, typedFixtures[0])).status, 403);
  // shelf_get through the store: a summaries key reads no page body and no item.
  assert.throws(() => h.shelf.get({ actor: h.shelf.authenticate(hive)!, id: a.id }), /forbidden|can't read/);
  assert.equal(h.shelf.pageBundle === undefined, false);
  assert.throws(() => h.shelf.pageBundle({ actor: h.shelf.authenticate(hive)!, id: proto.id }), /forbidden|can't read/);
  assert.equal((await h.request('POST', '/v1/save', hive, { url: 'https://example.com/x' })).status, 403);
  assert.ok(proto.id);
  h.app.page.shutdown(); h.shelf.close();
});

test('summaries: a comparison lists its providers (page, then options, no repeats); other types leave providers out', async () => {
  const h = setup();
  const cmp = await (await h.publish(typedFixtures.find((f) => f.type === 'comparison')!)).json() as any;
  const res = await (await h.publish(typedFixtures.find((f) => f.type === 'research')!)).json() as any;
  const one = await (await h.get(cmp.id)).json() as any;
  assert.deepEqual(one.providers, ['codex', 'gemini']); assert.ok(summaryValid(one));
  const list = await (await h.request('GET', '/v1/pages?ticket=APP-291', h.keys.reader)).json() as any;
  const fromList = list.pages.find((p: any) => p.id === cmp.id); assert.deepEqual(fromList.providers, ['codex', 'gemini']); assert.equal(fromList.doc, undefined);
  const r = list.pages.find((p: any) => p.id === res.id); assert.equal(r.providers, undefined); assert.ok(summaryValid(r));
  h.app.page.shutdown(); h.shelf.close();
});

test('prototype frame: session required, exact sandbox CSP even directly, inline kit CSS and no frame denial', async () => {
  const h = setup();
  const p = await (await h.publish(typedFixtures[3])).json() as any;
  const path = `/shelf/p/${p.id}/frame`;
  assert.equal((await h.app.request(path)).status, 401);
  const r = await h.app.request(path, { headers: { cookie: h.cookie } });
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-security-policy'), FRAME_CSP);
  assert.equal(r.headers.get('cache-control'), 'no-store'); assert.equal(r.headers.get('x-frame-options'), null);
  const text = await r.text(); assert.match(text, /--kit-surface-canvas/); assert.match(text, /kit-button/); assert.match(text, /Sample reading flow/);
  const report = await (await h.publish({ title: 'Old report', body: 'Report words' })).json() as any;
  assert.equal((await h.app.request(`/shelf/p/${report.id}/frame`, { headers: { cookie: h.cookie } })).status, 404);
  h.shelf.revokeKey('owner');
  assert.equal((await h.app.request(path, { headers: { cookie: h.cookie } })).status, 401);
  h.app.page.shutdown(); h.shelf.close();
});

test('typed text: HTML, attribute payloads and unsafe source links never execute outside the frame', async () => {
  const h = setup();
  const p = structuredClone(typedFixtures.find((f) => f.type === 'research')!);
  p.title = '<script>attack()</script>'; p.answer = '<img src=x onerror=attack()>';
  p.body.findings[0]!.evidence = '<iframe src="/signout"></iframe>';
  p.body.figures = [{ image: 'https://images.example.com/x%22.png', caption: '"><script>attack()</script>' }];
  const res = await h.publish(p); assert.equal(res.status, 201);
  const id = (await res.json() as any).id;
  const r = await h.app.request(`/shelf/p/${id}`, { headers: { cookie: h.cookie } });
  const text = await r.text(); assert.match(text, /&lt;script&gt;/); assert.doesNotMatch(text, /<script>attack|<iframe|<[^>]*\sonerror=/);
  for (const asset of ['typed.css', 'typed.js', 'national-park-latin-wght-normal.woff2', 'martian-mono-latin-wght-normal.woff2']) assert.equal((await h.app.request(`/shelf/assets/${asset}`)).status, 200, asset);
  h.app.page.shutdown(); h.shelf.close();
});

test('migration 6 is additive: old reports keep their body, owner, privacy and initial version', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at TEXT)');
  for (const m of MIGRATIONS.filter((m) => m.version < 6)) { db.exec(m.sql); db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(m.version, m.name, '2026-12-01'); }
  db.prepare("INSERT INTO pages(id,title,body,by,key_name,created_at) VALUES(?,?,?,?,?,?)").run('old', 'Original', '# Original\n\nLegacy body', 'builder', 'original-key', '2026-11-01T00:00:00Z');
  assert.deepEqual(migrate(db), MIGRATIONS.filter((m) => m.version >= 6).map((m) => m.version)); assert.deepEqual(migrate(db), []);
  const p = db.prepare('SELECT * FROM pages').get() as any;
  assert.equal(p.type, 'report'); assert.equal(p.version, 1); assert.equal(p.doc, null);
  assert.equal(p.body, '# Original\n\nLegacy body'); assert.equal(p.updated_at, p.created_at);
  assert.equal(p.visibility, 'private'); assert.equal(p.key_name, 'original-key'); db.close();
});

test('report republish: original Markdown API, body, owner and URL survive', async () => {
  const h = setup();
  const p = await (await h.publish({ title: 'Legacy report', body: '# Legacy report\n\nOriginal words', ticket: 'APP-291' })).json() as any;
  assert.deepEqual(Object.keys(p).sort(), ['id', 'ticket', 'url']);
  h.tick();
  const update = { title: 'Legacy report', body: '# Legacy report\n\nRevised **Markdown** words', ticket: 'APP-291' };
  assert.equal((await h.request('PUT', `/v1/pages/${p.id}`, h.keys.other, update)).status, 403);
  assert.equal((await h.request('PUT', `/v1/pages/${p.id}`, h.keys.worker, update)).status, 200);
  const meta = await (await h.get(p.id)).json() as any;
  assert.equal(meta.type, 'report'); assert.equal(meta.version, 2); assert.equal(meta.url, p.url);
  assert.equal(meta.doc, undefined); assert.equal(meta.body, undefined);
  const item = h.shelf.get({ actor: h.owner, id: p.id })!;
  assert.equal(item.body, update.body); assert.equal(item.updatedAt, meta.updatedAt);
  const html = await (await h.app.request(`/shelf/p/${p.id}`, { headers: { cookie: h.cookie } })).text();
  assert.match(html, /Revised <strong>Markdown<\/strong> words/);
  assert.match(html, /agent's report/); assert.doesNotMatch(html, /typed-page/);
  h.app.page.shutdown(); h.shelf.close();
});

test('concept clip is a controlled video in the figure with its own media CSP source', async () => {
  const h = setup();
  const fixture = structuredClone(typedFixtures.find((p) => p.type === 'concept')!);
  fixture.body.figure = { clip: 'https://images.example.com/sample.mp4', caption: 'Synthetic clip' };
  const res = await h.publish(fixture); assert.equal(res.status, 201);
  const p = await res.json() as any;
  const html = await h.app.request(`/shelf/p/${p.id}`, { headers: { cookie: h.cookie } });
  assert.match(await html.text(), /<video src="https:\/\/images.example.com\/sample.mp4" controls preload="metadata"><\/video>/);
  assert.match(html.headers.get('content-security-policy')!, /media-src 'self' https:\/\/images.example.com\/sample.mp4/);
  h.app.page.shutdown(); h.shelf.close();
});
