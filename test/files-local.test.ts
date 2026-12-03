import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness } from './server-harness.ts';
import { png } from './fixtures/images.ts';
import { localStorage } from '../src/store/storage.ts';

test('local spool commit: image/video bytes, Range, stored MIME, access, caps, deletion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-files-'));
  const h = harness({ deps: { files: { localDir: join(dir, 'files'), spoolDir: join(dir, 'spool') } } });
  try {
    const item = h.shelf.save({ actor: h.owner, text: 'Synthetic local attachments' }).item!;
    const path = `/v1/items/${item.id}/files`;
    for (const bytes of [png(), Buffer.from('0000ftypisom000000000000')]) {
      const r = await h.app.request(path, { method: 'POST', headers: { authorization: `Bearer ${h.keys.owner}`, 'content-type': 'text/plain' }, body: new Uint8Array(bytes) });
      assert.equal(r.status, 201);
      const file = await r.json() as any;
      const headers = { authorization: `Bearer ${h.keys.owner}` };
      const get = await h.app.request(file.url, { headers });
      assert.equal(get.status, 200); assert.equal(get.headers.get('cache-control'), 'no-store');
      assert.equal(get.headers.get('content-type'), file.mime);
      assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
      for (const [range, expected] of [['bytes=0-3', bytes.subarray(0, 4)], ['bytes=-4', bytes.subarray(-4)], ['bytes=4-', bytes.subarray(4)]] as const) {
        const part = await h.app.request(file.url, { headers: { ...headers, range } });
        assert.equal(part.status, 206); assert.deepEqual(Buffer.from(await part.arrayBuffer()), expected);
      }
      for (const range of ['bytes=999999-', 'bytes=0-1,3-4', 'bytes=-0', 'bytes=-']) assert.equal((await h.app.request(file.url, { headers: { ...headers, range } })).status, 416);
      assert.equal((await h.app.request(file.url)).status, 404);
      h.shelf.setVisibility({ actor: h.owner, id: item.id, visibility: 'private' });
      assert.equal((await h.app.request(file.url, { headers: { authorization: `Bearer ${h.keys.reader}` } })).status, 404);
      const sessionRead = await h.app.request(file.url, { headers: { cookie: `tabor_session=${h.app.page.sessions.open(h.owner).id}` } });
      assert.equal(sessionRead.status, 200); await sessionRead.arrayBuffer();
      assert.equal((await h.app.request(`${path}/${file.id}`, { method: 'DELETE', headers })).status, 204);
      assert.equal((await h.app.request(file.url, { headers })).status, 404);
    }
  } finally { h.app.page.shutdown(); h.shelf.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('local driver refuses insufficient free space without committing metadata or bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'full-files-'));
  const driver = { ...localStorage(dir), free: () => 0 };
  const h = harness({ deps: { files: { driver } } });
  try {
    const item = h.shelf.save({ actor: h.owner, text: 'Synthetic disk full' }).item!;
    const r = await h.app.request(`/v1/items/${item.id}/files`, { method: 'POST', headers: { authorization: `Bearer ${h.keys.owner}` }, body: new Uint8Array(png()) });
    assert.equal(r.status, 507); assert.equal(h.shelf.fileRefs(item.id).length, 0);
  } finally { h.app.page.shutdown(); h.shelf.close(); rmSync(dir, { recursive: true, force: true }); }
});
