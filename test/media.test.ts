import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness } from './server-harness.ts';
import { typedFixtures } from './fixtures/typed-pages.ts';
import { png, jpeg } from './fixtures/images.ts';
import { MEDIA_BYTES } from '../src/store/media.ts';
import { run } from '../bin/shelf.ts';

function setup() {
  let time = new Date('2026-12-02T12:00:00Z');
  const h = harness({ shelf: { now: () => time }, deps: { basePath: '/shelf', publicUrl: 'https://shelf.example/shelf', ratePerMinute: 1000 } });
  h.keys.worker = h.shelf.mintKey({ name: 'worker', handle: 'worker', scopes: ['shelf:page'] });
  h.keys.other = h.shelf.mintKey({ name: 'other', handle: 'worker', scopes: ['shelf:page'] });
  const upload = (bytes = png(), key: string | undefined = h.keys.worker, contentType?: string) => h.app.request('/shelf/v1/media', {
    method: 'POST', headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(contentType === undefined ? {} : { 'content-type': contentType }) }, body: new Uint8Array(bytes),
  });
  const publish = (body: unknown, key = h.keys.worker, id?: string) => h.app.request(`/shelf/v1/pages${id ? '/' + id : ''}`, {
    method: id ? 'PUT' : 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { ...h, upload, publish, tick: () => { time = new Date(time.getTime() + 3_600_000); }, close: () => { h.app.page.shutdown(); h.shelf.close(); } };
}

test('media: upload dedupes bytes per exact key, records hash and never enters items, context or search', async () => {
  const h = setup();
  try {
    const before = await h.call('owner', 'shelf_context');
    const bytes = png();
    const r = await h.upload(bytes, h.keys.worker, 'image/png'); assert.equal(r.status, 201);
    const media = await r.json() as any;
    assert.equal(media.url, `https://shelf.example/shelf/m/${media.id}`);
    assert.deepEqual(await (await h.upload(bytes)).json(), media);
    const other = await (await h.upload(bytes, h.keys.other)).json() as any;
    assert.notEqual(other.id, media.id);
    const row = h.shelf.db.prepare('SELECT * FROM page_media WHERE id=?').get(media.id) as any;
    assert.equal(row.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(row.size, bytes.length); assert.equal(row.mime, 'image/png');
    assert.deepEqual(Buffer.from(row.bytes), bytes);
    assert.deepEqual(await h.call('owner', 'shelf_context'), before);
    assert.equal((await h.call('owner', 'shelf_recent')).out.total, 0);
    assert.equal((await h.call('owner', 'shelf_search', { q: media.id })).out.total, 0);
    assert.equal((await h.call('owner', 'shelf_get', { id: media.id })).out.notFound, true);
    assert.equal((h.shelf.db.prepare('SELECT count(*) AS n FROM items').get() as any).n, 0);
    assert.equal((await h.upload(jpeg(), h.keys.researcher, 'image/jpeg')).status, 201);
    assert.equal((await h.upload(png(), h.keys.owner)).status, 201);
    assert.equal((await h.upload(png(), h.keys.reader)).status, 403);
    assert.equal((await h.upload(png(), '')).status, 401);
  } finally { h.close(); }
});

test('media: signature allowlist, declared type and 2 MB cap', async () => {
  const h = setup();
  try {
    for (const bytes of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('<html><script>alert(1)</script></html>'), Buffer.alloc(0), Buffer.from('not an image')]) {
      assert.equal((await h.upload(bytes)).status, 400);
    }
    for (const mime of ['text/html', 'image/jpeg', 'image/svg+xml', 'application/octet-stream', '']) assert.equal((await h.upload(png(), h.keys.worker, mime)).status, 400);
    assert.equal((await h.upload(png(), h.keys.worker, 'IMAGE/PNG; charset=binary')).status, 201);
    assert.equal((await h.upload(Buffer.from('GIF89a'), h.keys.worker, 'image/gif')).status, 201);
    assert.equal((await h.upload(Buffer.from('RIFF0000WEBP'), h.keys.worker, 'image/webp')).status, 201);
    const atLimit = Buffer.alloc(MEDIA_BYTES); png().copy(atLimit);
    assert.equal((await h.upload(atLimit)).status, 201);
    const overLimit = Buffer.concat([atLimit, Buffer.from([0])]);
    assert.equal((await h.upload(overLimit)).status, 413);
    assert.throws(() => h.shelf.uploadMedia({ actor: h.owner, bytes: overLimit }), /at most 2 MB/);
  } finally { h.close(); }
});

test('media: 30 uploads an hour, duplicates count and keys have independent windows', async () => {
  const h = setup();
  try {
    for (let i = 0; i < 30; i++) assert.equal((await h.upload()).status, 201);
    const capped = await h.upload(); assert.equal(capped.status, 429); assert.equal(capped.headers.get('retry-after'), '3600');
    assert.equal((await h.upload(png(), h.keys.other)).status, 201);
    h.tick(); assert.equal((await h.upload()).status, 201);
  } finally { h.close(); }
});

test('media: rate and dedupe survive reopening the database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-rate-'));
  const config = { path: join(dir, 'shelf.db') };
  const { Shelf } = await import('../src/store/index.ts');
  let shelf = new Shelf(config);
  try {
    const key = shelf.mintKey({ name: 'synthetic-worker', handle: 'worker', scopes: ['shelf:page'] });
    let actor = shelf.authenticate(key)!;
    const media = shelf.uploadMedia({ actor, bytes: png() });
    for (let i = 1; i < 30; i++) shelf.uploadMedia({ actor, bytes: png() });
    shelf.close(); shelf = new Shelf(config); actor = shelf.authenticate(key)!;
    assert.deepEqual(shelf.getMedia({ actor, id: media.id })?.bytes, new Uint8Array(png()));
    assert.throws(() => shelf.uploadMedia({ actor, bytes: png() }), /30 uploads/);
  } finally { shelf.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('media: only uploader Bearer or owner session reads, with exact security headers', async () => {
  const h = setup();
  try {
    for (const [bytes, mime] of [[png(), 'image/png'], [jpeg(), 'image/jpeg']] as const) {
      const { id } = await (await h.upload(bytes)).json() as any;
      const path = `/shelf/m/${id}`;
      for (const key of ['', 'unknown', h.keys.other, h.keys.reader, h.keys.owner]) {
        const r = await h.app.request(path, { headers: key ? { authorization: `Bearer ${key}` } : {} });
        assert.equal(r.status, 404); assert.equal(r.headers.get('location'), null);
      }
      const cookie = `tabor_session=${h.app.page.sessions.open(h.owner).id}`;
      for (const headers of [{ cookie }, { authorization: `Bearer ${h.keys.worker}` }]) {
        const r = await h.app.request(path, { headers }); assert.equal(r.status, 200);
        for (const [name, value] of Object.entries({ 'content-type': mime, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'private, max-age=86400', 'cross-origin-resource-policy': 'same-origin' })) assert.equal(r.headers.get(name), value);
        assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
      }
      assert.equal((await h.app.request('/shelf/m/missing', { headers: { cookie } })).status, 404);
    }
    const { id } = await (await h.upload()).json() as any;
    h.shelf.revokeKey('worker');
    assert.equal((await h.app.request(`/shelf/m/${id}`, { headers: { authorization: `Bearer ${h.keys.worker}` } })).status, 404);
  } finally { h.close(); }
});

test('media: own concept and research figures render under page CSP; Hive summaries stay unchanged', async () => {
  const h = setup();
  try {
    const { url } = await (await h.upload()).json() as any;
    for (const type of ['concept', 'research']) {
      const doc: any = structuredClone(typedFixtures.find(f => f.type === type)!);
      if (type === 'concept') doc.body.figure = { image: url, caption: 'Synthetic owned figure' };
      else doc.body.figures = [{ image: url, caption: 'Synthetic owned figure' }];
      const res = await h.publish(doc); assert.equal(res.status, 201);
      const summary = await res.json() as any;
      assert.deepEqual(Object.keys(summary).sort(), ['answer','id','provider','publishedAt','ticket','title','type','updatedAt','url','version','visibility']);
      const meta = await h.app.request(`/shelf/v1/pages/${summary.id}`, { headers: { authorization: `Bearer ${h.keys.worker}` } });
      assert.deepEqual(await meta.json(), summary);
      const cookie = `tabor_session=${h.app.page.sessions.open(h.owner).id}`;
      const view = await h.app.request(`/shelf/p/${summary.id}`, { headers: { cookie } });
      assert.match(view.headers.get('content-security-policy')!, /img-src 'self'/);
      const html = await view.text(); assert.ok(html.includes(`<img src="${url}"`)); assert.match(html, /<figcaption>Synthetic owned figure<\/figcaption>/);
    }
  } finally { h.close(); }
});

test('media: foreign, missing and encoded local references refused by block on publish, republish and MCP', async () => {
  const h = setup();
  try {
    const { url } = await (await h.upload()).json() as any;
    const concept: any = structuredClone(typedFixtures.find(f => f.type === 'concept')!);
    const original = await (await h.publish(concept, h.keys.other)).json() as any;
    for (const image of [url, url + '?download=1', url.replace('/m/', '/m/%'), url.replace(/[^/]+$/, 'missing')]) {
      concept.body.figure.image = image;
      for (const id of [undefined, original.id]) {
        const res = await h.publish(concept, h.keys.other, id); assert.equal(res.status, 400);
        assert.match((await res.json() as any).error.message, /body\/figure\/image/);
      }
    }
    const research: any = structuredClone(typedFixtures[0]!); research.body.figures = [{ image: url, caption: 'Sample' }];
    const res = await h.publish(research, h.keys.other); assert.equal(res.status, 400); assert.match((await res.json() as any).error.message, /body\/figures\/0\/image/);
    const prototype: any = structuredClone(typedFixtures.find(f => f.type === 'prototype')!);
    for (const bundle of [`<img src="${url}">`, `<img src='${url.replace('/m/', '/&#109;/')}'>`, `<img src=${new URL(url).pathname}>`, `<picture><source srcset="${url} 1x"><img></picture>`]) {
      prototype.body.bundle = bundle;
      const refused = await h.publish(prototype, h.keys.other);
      assert.equal(refused.status, 400); assert.match((await refused.json() as any).error.message, /body\/bundle/);
    }
    const report = { title: 'Synthetic report', body: `![Sample](${url})`, images: [url] };
    assert.equal((await h.publish(report)).status, 201);
    assert.equal((await h.publish(report, h.keys.other)).status, 400);
    const mcp = await h.call('other', 'shelf_page_save', report); assert.equal(mcp.isError, true); assert.match(mcp.out.error.message, /images\/0/);
    assert.equal((h.shelf.getPage({ actor: h.shelf.authenticate(h.keys.other!)!, id: original.id })!).version, 1);
  } finally { h.close(); }
});

test('media: URL uses request origin and base path when public URL is unset', async () => {
  const h = harness({ deps: { basePath: '/shelf' } });
  try {
    const r = await h.app.request('https://local.example/shelf/v1/media', { method: 'POST', headers: { authorization: `Bearer ${h.keys.researcher}` }, body: new Uint8Array(png()) });
    const media = await r.json() as any;
    assert.equal(media.url, `https://local.example/shelf/m/${media.id}`);
    const doc: any = structuredClone(typedFixtures[1]!); doc.body.figure.image = media.url;
    const res = await h.app.request('https://local.example/shelf/v1/pages', { method: 'POST', headers: { authorization: `Bearer ${h.keys.writer}`, 'content-type': 'application/json' }, body: JSON.stringify(doc) });
    assert.equal(res.status, 400);
  } finally { h.app.page.shutdown(); h.shelf.close(); }
});

test('shelf media: uploads raw file bytes to real app and prints URL without key', async () => {
  const h = setup();
  try {
    const lines: string[] = [], errors: string[] = [];
    const code = await run(['media', 'synthetic.png'], { env: { TABOR_SHELF_URL: 'https://shelf.example/shelf', TABOR_SHELF_KEY_FILE: 'synthetic-key' }, home: '/unused', readFile: () => h.keys.worker!, readBytes: () => png(), fetch: ((url: any, init: any) => h.app.request(url, init)) as typeof fetch, out: s => lines.push(s), err: s => errors.push(s) });
    assert.equal(code, 0); assert.deepEqual(errors, []); assert.match(lines.join(''), /^https:\/\/shelf.example\/shelf\/m\/[0-9A-Z]+\n$/); assert.ok(!lines.join('').includes(h.keys.worker!));
  } finally { h.close(); }
});
