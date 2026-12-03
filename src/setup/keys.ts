import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Shelf } from '../store/store.ts';
import { home, dbPath } from './config.ts';

/** Idempotent private key files; stdout contains paths only. */
export function initKeys(env: NodeJS.ProcessEnv = process.env): void {
  const dir = home(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const shelf = new Shelf({ path: dbPath(env) });
  try {
    for (const [name, handle, scopes] of [['owner', shelf.ownerHandle, ['shelf:read', 'shelf:write', 'shelf:owner']], ['agent', 'my-agent', ['shelf:read', 'shelf:write']]] as const) {
      const file = join(dir, `${name}.key`);
      if (existsSync(file) && readFileSync(file, 'utf8').trim()) {
        const actor = shelf.authenticate(readFileSync(file, 'utf8').trim());
        if (!actor || !scopes.every(s => actor.scopes.includes(s))) throw new Error(`${name} key file is not live for this database; restore the matching database or move the file aside`);
      } else {
        // Never silently create another key if an existing key's private file has been lost.
        if (shelf.listKeys().some(k => k.name === name && !k.revokedAt)) throw new Error(`${name} key file is missing; restore it or revoke the lost key first`);
        const key = shelf.mintKey({ name: shelf.listKeys().some(k => k.name === name) ? `${name}-${Date.now()}` : name, handle, scopes: [...scopes] });
        const pending = file + '.pending';
        writeFileSync(pending, key + '\n', { mode: 0o600, flag: 'wx' });
        renameSync(pending, file);
      }
      chmodSync(file, 0o600);
      console.log(`${name} key: ${file}`);
    }
  } finally { shelf.close(); }
}
