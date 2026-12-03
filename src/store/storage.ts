// File drivers share the spool/commit boundary; reads never buffer whole attachments.
import { createReadStream, createWriteStream, mkdirSync, renameSync, rmSync, statfsSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { s3, type S3Config } from './s3.ts';
import { ShelfError } from './store.ts';

export interface StorageDriver {
  kind: 'local' | 's3';
  put(key: string, spool: string, mime: string, bytes: number): Promise<void>;
  read(key: string, mime: string, range?: string): string | Response;
  stream(key: string): Promise<ReadableStream<Uint8Array>>;
  del(key: string): Promise<void>;
  free(): number | null;
}
export function localStorage(dir: string): StorageDriver {
  const root = resolve(dir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = (key: string) => {
    const p = resolve(root, key);
    if (!p.startsWith(root + sep)) throw new Error('invalid storage path');
    return p;
  };
  return {
    kind: 'local',
    free: () => { const s = statfsSync(root); return s.bavail * s.bsize; },
    async put(key, spool) {
      const dest = path(key), pending = dest + '.' + randomUUID() + '.pending';
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      try {
        await pipeline(createReadStream(spool), createWriteStream(pending, { flags: 'wx', mode: 0o600 }));
        renameSync(pending, dest);
      } finally { rmSync(pending, { force: true }); }
    },
    read(key, mime, range) {
      const p = path(key), size = statSync(p).size;
      let start = 0, end = size - 1;
      const headers = new Headers({ 'content-type': mime, 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'referrer-policy': 'no-referrer' });
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!m || (!m[1] && !m[2])) return new Response(null, { status: 416, headers: { ...Object.fromEntries(headers), 'content-range': `bytes */${size}` } });
        if (!m[1]) start = Math.max(0, size - Number(m[2]));
        else { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return new Response(null, { status: 416, headers: { ...Object.fromEntries(headers), 'content-range': `bytes */${size}` } });
        headers.set('content-range', `bytes ${start}-${end}/${size}`);
      }
      headers.set('content-length', String(end - start + 1));
      return new Response(Readable.toWeb(createReadStream(p, { start, end })) as ReadableStream<Uint8Array>, { status: range ? 206 : 200, headers });
    },
    async stream(key) { return Readable.toWeb(createReadStream(path(key))) as ReadableStream<Uint8Array>; },
    async del(key) { rmSync(path(key), { force: true }); },
  };
}
export function s3Storage(config: S3Config, storageFetch: typeof fetch = fetch): StorageDriver {
  const client = s3(config, storageFetch);
  return {
    kind: 's3', free: () => null,
    put: (key, spool, mime, bytes) => client.putStream(key, Readable.toWeb(createReadStream(spool)) as ReadableStream<Uint8Array>, mime, bytes),
    read: key => client.presignGet(key),
    async stream(key) {
      const r = await storageFetch(client.presignGet(key), { redirect: 'error', signal: AbortSignal.timeout(30 * 60_000) });
      if (!r.ok || !r.body) throw new Error('file storage unavailable');
      return r.body;
    },
    del: key => client.del(key),
  };
}
export function checkFree(driver: StorageDriver, bytes: number): void {
  const free = driver.free();
  if (free !== null && free < bytes) throw new ShelfError('storage-full', 'not enough free disk space; free space in TABOR_FILES_DIR');
}
export function filesDir(env: NodeJS.ProcessEnv, db: string): string { return env.TABOR_FILES_DIR ?? join(dirname(resolve(db)), 'files'); }
