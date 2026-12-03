import { accessSync, constants, existsSync, mkdirSync, readFileSync, statfsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { Shelf } from '../store/store.ts';
import { localStorage, s3Storage } from '../store/storage.ts';
import { home, dbPath, storageOptions } from './config.ts';
import { storageProbe } from './storage-admin.ts';

export async function doctor(env: NodeJS.ProcessEnv = process.env, out: (line: string) => void = console.log, io: { fetch?: typeof fetch; pnpmVersion?: () => string } = {}): Promise<number> {
  let red = false;
  const check = async (name: string, fix: string, run: () => unknown | Promise<unknown>) => {
    try { const detail = await run(); out(`OK ${name}${typeof detail === 'string' ? ': ' + detail : ''}; fix: ${fix}`); }
    catch { red = true; out(`RED ${name}; fix: ${fix}`); }
  };
  const db = dbPath(env), dir = home(env), port = Number(env.TABOR_PORT ?? 8787);
  const base = `http://127.0.0.1:${port}${env.TABOR_BASE_PATH ?? ''}`;
  const request = (url: string, init: RequestInit = {}) => (io.fetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(5000), redirect: 'error' });
  await check('Node', 'install Node 24 or later', () => { if (Number(process.versions.node.split('.')[0]) < 24) throw 0; return process.versions.node; });
  await check('pnpm', 'npm install -g pnpm@11', async () => { const version = io.pnpmVersion ? io.pnpmVersion() : (await promisify(execFile)('pnpm', ['--version'], { encoding: 'utf8', timeout: 5000 })).stdout.trim(); if (Number(version.split('.')[0]) < 11) throw 0; return version; });
  await check('port', 'stop the other process or set TABOR_PORT, then pnpm start', async () => {
    try { const r = await request(base + '/v1/health'); if (r.ok && (await r.json() as any).ok === true) return `shelf answering on ${port}`; } catch { /* try a free port */ }
    await new Promise<void>((resolve, reject) => { const s = createServer(); s.once('error', reject); s.listen(port, '127.0.0.1', () => s.close(e => e ? reject(e) : resolve())); });
    return `${port} free`;
  });
  await check('database writable', 'run scripts/install.sh --no-start; make TABOR_DB and its directory writable', () => {
    accessSync(dirname(db), constants.W_OK);
    if (!existsSync(db)) throw 0;
    const s = new Shelf({ path: db });
    try { s.db.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS doctor_probe (id INTEGER); ROLLBACK'); } finally { s.close(); }
    return db;
  });
  let key: string | undefined;
  await check('owner key', 'run scripts/install.sh --no-start or tabor keys init', () => {
    const file = join(dir, 'owner.key'); key = readFileSync(file, 'utf8').trim();
    if (!existsSync(db)) throw 0;
    const s = new Shelf({ path: db });
    try { const actor = s.authenticate(key); if (!actor?.scopes.includes('shelf:owner')) throw 0; } finally { s.close(); }
    return file;
  });
  await check('search model', 'TABOR_MODEL_DIR=<model directory> node scripts/fetch-model.ts', () => {
    const model = env.TABOR_MODEL_DIR ?? join(dir, 'models');
    if (!existsSync(join(model, 'Xenova/all-MiniLM-L6-v2/onnx/model_quantized.onnx'))) throw 0;
    return model;
  });
  await check('storage', 'free disk space, check TABOR_FILES_DIR permissions or run tabor storage connect; unset TABOR_FILES=off to enable', async () => {
    const options = storageOptions(env, db);
    const driver = options.config ? s3Storage(options.config) : options.localDir ? localStorage(options.localDir) : undefined;
    if (!driver) throw 0;
    await storageProbe(driver);
    const free = driver.free();
    if (free !== null && free < 500_000_000) throw 0;
    const spool = env.TABOR_FILES_SPOOL ?? join(dirname(db), 'spool');
    mkdirSync(spool, { recursive: true, mode: 0o700 });
    const spoolFree = statfsSync(spool);
    if (spoolFree.bavail * spoolFree.bsize < 500_000_000) throw 0;
    return `${driver.kind}, write-read-delete passed${free === null ? ', free space managed by bucket' : `, ${free} bytes free`}`;
  });
  await check('MCP initialize', 'start the shelf with pnpm start and the matching TABOR_DB and owner.key', async () => {
    if (!key) throw 0;
    const r = await request(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'tabor-doctor', version: '1' } } }) });
    if (!r.ok || !(await r.json() as any).result?.serverInfo) throw 0;
  });
  await check('public URL', 'set TABOR_PUBLIC_URL to the reachable shelf URL including TABOR_BASE_PATH, or leave unset for local use', async () => {
    if (!env.TABOR_PUBLIC_URL) return 'unset (local use)';
    const u = new URL(env.TABOR_PUBLIC_URL);
    if (u.username || u.password || u.search || u.hash || !['http:', 'https:'].includes(u.protocol) || u.pathname.replace(/\/+$/, '') !== (env.TABOR_BASE_PATH ?? '')) throw 0;
    const r = await request(u.href.replace(/\/+$/, '') + '/v1/health');
    if (!r.ok || (await r.json() as any).ok !== true) throw 0;
    return 'shelf answering';
  });
  return red ? 1 : 0;
}
