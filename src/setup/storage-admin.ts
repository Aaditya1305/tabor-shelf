import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileConfig, ItemFiles } from '../store/files.ts';
import { localStorage, s3Storage, filesDir, type StorageDriver } from '../store/storage.ts';
import { Shelf } from '../store/store.ts';
import { dbPath, shellQuote } from './config.ts';

async function digest(stream: ReadableStream<Uint8Array>): Promise<string> {
  const sha = createHash('sha256');
  for await (const chunk of Readable.fromWeb(stream as any)) sha.update(chunk);
  return sha.digest('hex');
}
export async function storageProbe(driver: StorageDriver): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'tabor-probe-'));
  const key = `checks/${randomUUID()}`, spool = join(dir, 'probe');
  const body = Buffer.from(randomUUID());
  const { writeFileSync } = await import('node:fs');
  writeFileSync(spool, body, { mode: 0o600 });
  try {
    await driver.put(key, spool, 'application/octet-stream', body.length);
    if (await digest(await driver.stream(key)) !== createHash('sha256').update(body).digest('hex')) throw new Error('storage verification failed');
  } finally {
    try { await driver.del(key); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
export async function moveToS3(shelf: Shelf, local: StorageDriver, remote: StorageDriver, onMoved: (id: string) => void = () => {}): Promise<number> {
  // Per-file location makes interrupted runs resumable; legacy attachments stay S3 by default.
  new ItemFiles(shelf);
  const rows = shelf.db.prepare("SELECT f.id,f.r2_key,f.mime,f.bytes,f.sha256 FROM item_files f JOIN file_storage s ON s.id=f.id WHERE s.driver='local' ORDER BY f.id").all() as unknown as Array<{ id: string; r2_key: string; mime: string; bytes: number; sha256: string }>;
  let moved = 0;
  for (const row of rows) {
    const dir = mkdtempSync(join(tmpdir(), 'tabor-move-')), spool = join(dir, 'file');
    try {
      const sha = createHash('sha256');
      await pipeline(Readable.fromWeb(await local.stream(row.r2_key) as any), new Transform({ transform(chunk, _encoding, done) { sha.update(chunk); done(null, chunk); } }), createWriteStream(spool, { mode: 0o600 }));
      if (sha.digest('hex') !== row.sha256) throw new Error('local file checksum mismatch');
      await remote.put(row.r2_key, spool, row.mime, row.bytes);
      if (await digest(await remote.stream(row.r2_key)) !== row.sha256) throw new Error('bucket file checksum mismatch');
      shelf.db.prepare("UPDATE file_storage SET driver='s3' WHERE id=? AND driver='local'").run(row.id);
      // Keep the local copy until the owner has backed up and checked the migration.
      moved++; onMoved(row.id);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  return moved;
}
export async function storageAdmin(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const { parseArgs } = await import('node:util');
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { to: { type: 'string' }, endpoint: { type: 'string' }, bucket: { type: 'string' }, 'access-key-file': { type: 'string' }, 'secret-key-file': { type: 'string' } } });
    const cfgEnv = { ...env };
    if (values.endpoint) cfgEnv.TABOR_R2_ENDPOINT = values.endpoint;
    if (values.bucket) cfgEnv.TABOR_R2_BUCKET = values.bucket;
    if (values['access-key-file']) cfgEnv.TABOR_R2_ACCESS_KEY_ID = readFileSync(values['access-key-file'], 'utf8').trim();
    if (values['secret-key-file']) cfgEnv.TABOR_R2_SECRET_ACCESS_KEY = readFileSync(values['secret-key-file'], 'utf8').trim();
    const config = fileConfig(cfgEnv, () => {});
    if (!config) throw new Error();
    const remote = s3Storage(config);
    if (positionals[0] === 'connect') {
      await storageProbe(remote);
      console.log('Bucket write-read-delete passed. Set these in private runtime configuration, then restart:');
      console.log(`export TABOR_R2_ENDPOINT=${shellQuote(config.endpoint)}`);
      console.log(`export TABOR_R2_BUCKET=${shellQuote(config.bucket)}`);
      for (const [name, file] of [['TABOR_R2_ACCESS_KEY_ID', values['access-key-file']], ['TABOR_R2_SECRET_ACCESS_KEY', values['secret-key-file']]]) {
        console.log(file ? `export ${name}="$(cat ${shellQuote(file)})"` : `export ${name} # keep the tested private value already in your environment`);
      }
      console.log('Existing local files stay readable. Stop uploads, then run tabor storage move --to s3 to copy and verify them.');
    } else if (positionals[0] === 'move' && values.to === 's3') {
      const shelf = new Shelf({ path: dbPath(env) });
      try { console.log(`Moved ${await moveToS3(shelf, localStorage(filesDir(env, dbPath(env))), remote, id => console.log(`Verified ${id}`))} files; safe to resume.`); }
      finally { shelf.close(); }
    } else throw new Error();
    return 0;
  } catch { console.error('storage: failed; check endpoint, bucket, private credential files and bucket permissions (read, write, delete); no configuration was changed'); return 1; }
}
