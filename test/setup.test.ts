import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initKeys } from '../src/setup/keys.ts';
import { doctor } from '../src/setup/doctor.ts';
import { dbPath, storageOptions, connectLine } from '../src/setup/config.ts';
import { ItemFiles } from '../src/store/files.ts';
import { localStorage, s3Storage } from '../src/store/storage.ts';
import { storageProbe, moveToS3 } from '../src/setup/storage-admin.ts';
import { Shelf } from '../src/store/store.ts';
import { fakeS3 } from './fixtures/fake-s3.ts';
import { png } from './fixtures/images.ts';
import { harness } from './server-harness.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'setup-'));

test('initialization keeps private keys and data, grants only the first-agent scopes, never logs keys', () => {
  const dir = temp(), env = { TABOR_HOME: dir }, lines: string[] = [], log = console.log;
  console.log = (...s) => { lines.push(s.join(' ')); };
  try {
    initKeys(env);
    const owner = readFileSync(join(dir, 'owner.key'), 'utf8'), agent = readFileSync(join(dir, 'agent.key'), 'utf8');
    const s = new Shelf({ path: dbPath(env) });
    const actor = s.authenticate(owner.trim())!;
    s.save({ actor, text: 'Synthetic persistent first save' });
    s.close();
    initKeys(env);
    assert.equal(readFileSync(join(dir, 'owner.key'), 'utf8'), owner);
    assert.equal(readFileSync(join(dir, 'agent.key'), 'utf8'), agent);
    assert.equal(statSync(join(dir, 'agent.key')).mode & 0o777, 0o600);
    const after = new Shelf({ path: dbPath(env) });
    try {
      assert.equal(after.listKeys().length, 2);
      assert.deepEqual(after.authenticate(agent.trim())?.scopes, ['shelf:read','shelf:write']);
      assert.equal(after.db.prepare('SELECT count(*) n FROM items').get()!.n, 1);
    } finally { after.close(); }
    assert.ok(!lines.join('\n').includes(owner.trim()) && !lines.join('\n').includes(agent.trim()));
  } finally { console.log = log; rmSync(dir, { recursive: true, force: true }); }
});

test('storage selection defaults to local; complete S3, partial config and off are explicit', () => {
  assert.match(storageOptions({}, '/sample/data/shelf.db').localDir!, /data\/files$/);
  assert.deepEqual(storageOptions({ TABOR_FILES: 'off' }, '/sample/db'), {});
  assert.deepEqual(storageOptions({ TABOR_R2_BUCKET: 'synthetic' }, '/sample/db'), {});
  const env = { TABOR_R2_ENDPOINT: 'https://s3.example.com', TABOR_R2_BUCKET: 'synthetic', TABOR_R2_ACCESS_KEY_ID: 'FAKE_ID', TABOR_R2_SECRET_ACCESS_KEY: 'FAKE_SECRET' };
  assert.equal(storageOptions(env, '/sample/db').config?.bucket, 'synthetic');
  assert.deepEqual(storageOptions({ ...env, TABOR_FILES: 'off' }, '/sample/db'), {});
  const command = connectLine('https://shelf.example.com/base', "/sample/agent's key");
  assert.ok(command.includes('/base/mcp')); assert.ok(command.includes("agent'\\''s key"));
});

test('doctor gives nine plain lines with fixes, validates authenticated MCP, and returns nonzero on red', async () => {
  const dir = temp(), env = { TABOR_HOME: dir, TABOR_MODEL_DIR: join(dir, 'models'), TABOR_PUBLIC_URL: 'https://shelf.example.com' };
  const log = console.log; console.log = () => {};
  try { initKeys(env); } finally { console.log = log; }
  mkdirSync(join(env.TABOR_MODEL_DIR, 'Xenova/all-MiniLM-L6-v2/onnx'), { recursive: true });
  writeFileSync(join(env.TABOR_MODEL_DIR, 'Xenova/all-MiniLM-L6-v2/onnx/model_quantized.onnx'), 'Synthetic model presence fixture');
  const h = harness(), lines: string[] = [];
  const transport = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/mcp') {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + readFileSync(join(dir, 'owner.key'), 'utf8').trim());
      const rpc = JSON.parse(String(init.body)); assert.equal(rpc.method, 'initialize');
      return new Response(JSON.stringify({ result: { serverInfo: { name: 'synthetic shelf' } } }), { headers: { 'content-type': 'application/json' } });
    }
    return h.app.request('/v1/health');
  }) as typeof fetch;
  try {
    assert.equal(await doctor(env, line => lines.push(line), { fetch: transport, pnpmVersion: () => '11.0.3' }), 0);
    assert.equal(lines.length, 9);
    for (const line of lines) { assert.match(line, /^OK .*; fix: /); assert.ok(!line.includes('\n')); }
    assert.ok(lines.some(line => line.includes('local, write-read-delete passed')));
    const red: string[] = [];
    assert.equal(await doctor({ ...env, TABOR_FILES: 'off' }, line => red.push(line), { fetch: transport, pnpmVersion: () => '10.0.0' }), 1);
    assert.equal(red.filter(line => line.startsWith('RED ')).length, 2);
    for (const secretFile of ['owner.key','agent.key']) assert.ok(!lines.join('\n').includes(readFileSync(join(dir, secretFile), 'utf8').trim()));
  } finally { h.app.page.shutdown(); h.shelf.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('bucket probe removes its test object and resumable migration verifies source and destination sha256', async () => {
  const dir = temp(), bucket = await fakeS3();
  const shelf = new Shelf({ path: join(dir, 'shelf.db') });
  const local = localStorage(join(dir, 'files')), remote = s3Storage(bucket.config, bucket.fetch);
  const actor = shelf.authenticate(shelf.mintKey({ name: 'owner', handle: shelf.ownerHandle, scopes: ['shelf:read','shelf:write','shelf:owner'] }))!;
  const item = shelf.save({ actor, text: 'Synthetic migration' }).item!;
  const files = new ItemFiles(shelf, { localDir: join(dir, 'files'), spoolDir: join(dir, 'spool') });
  try {
    await storageProbe(remote); assert.equal(bucket.paths.size, 0);
    const first = await files.attach(actor, item.id, new Response(new Uint8Array(png())).body);
    const second = await files.attach(actor, item.id, new Response(new Uint8Array(png(2,2))).body);
    shelf.db.prepare('UPDATE item_files SET sha256=? WHERE id=?').run('bad-checksum', second.id);
    await assert.rejects(moveToS3(shelf, local, remote), /checksum mismatch/);
    assert.equal(shelf.db.prepare('SELECT driver FROM file_storage WHERE id=?').get(first.id)!.driver, 's3');
    assert.equal(shelf.db.prepare('SELECT driver FROM file_storage WHERE id=?').get(second.id)!.driver, 'local');
    const { createHash } = await import('node:crypto');
    shelf.db.prepare('UPDATE item_files SET sha256=? WHERE id=?').run(createHash('sha256').update(png(2,2)).digest('hex'), second.id);
    const corrupt = { ...remote, async stream() { return new Response('Synthetic corrupt bytes').body!; } };
    await assert.rejects(moveToS3(shelf, local, corrupt), /bucket file checksum mismatch/);
    assert.equal(shelf.db.prepare('SELECT driver FROM file_storage WHERE id=?').get(second.id)!.driver, 'local');
    assert.equal(await moveToS3(shelf, local, remote), 1);
    assert.equal(await moveToS3(shelf, local, remote), 0);
    assert.equal(bucket.paths.size, 2);
    assert.deepEqual(bucket.failures, []);
  } finally { shelf.close(); await bucket.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('owner first-run is global-empty only, never filtered-empty; command contains a file path and no key', async () => {
  const dir = temp(), agentFile = join(dir, 'agent.key'); writeFileSync(agentFile, 'Synthetic file never rendered');
  const h = harness({ deps: { setup: { agentKeyFile: agentFile, storage: 'Files are stored on this machine.', publicUrl: 'https://shelf.example.com' } } });
  const cookie = `tabor_session=${h.app.page.sessions.open(h.owner).id}`;
  try {
    const html = await (await h.app.request('/', { headers: { cookie } })).text();
    assert.match(html, /Your shelf is running/); assert.match(html, /Copy connect command/); assert.match(html, /agent.key/);
    assert.ok(!html.includes('Synthetic file never rendered'));
    assert.match(await (await h.app.request('/?tab=boards', { headers: { cookie } })).text(), /Your shelf is running/);
    const item = h.shelf.save({ actor: h.owner, text: 'Synthetic first thing' }).item!;
    h.shelf.review({ actor: h.owner, ids: [item.id], action: 'toss' });
    assert.doesNotMatch(await (await h.app.request('/?q=no-match', { headers: { cookie } })).text(), /Your shelf is running/);
    assert.equal((await h.app.request('/')).status, 303);
  } finally { h.app.page.shutdown(); h.shelf.close(); rmSync(dir, { recursive: true, force: true }); }
});
