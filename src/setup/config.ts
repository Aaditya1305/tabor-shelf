import { fileConfig, type FilesOptions } from '../store/files.ts';
import { filesDir } from '../store/storage.ts';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
export function home(env: NodeJS.ProcessEnv = process.env): string {
  return env.TABOR_HOME ?? (env.TABOR_DB ? dirname(resolve(env.TABOR_DB)) : join(env.XDG_DATA_HOME ?? join(homedir(), '.local/share'), 'tabor'));
}
export function dbPath(env: NodeJS.ProcessEnv = process.env): string { return env.TABOR_DB ?? join(home(env), 'shelf.db'); }
export function storageOptions(env: NodeJS.ProcessEnv, db: string, log: (line: Record<string, unknown>) => void = () => {}): FilesOptions {
  if (env.TABOR_FILES === 'off') return {};
  const config = fileConfig(env, log);
  if (!config && ['TABOR_R2_ENDPOINT', 'TABOR_R2_BUCKET', 'TABOR_R2_ACCESS_KEY_ID', 'TABOR_R2_SECRET_ACCESS_KEY'].some(k => env[k]?.trim())) return {};
  return { config, localDir: filesDir(env, db), spoolDir: env.TABOR_FILES_SPOOL ?? join(dirname(resolve(db)), 'spool') };
}
export function shellQuote(value: string): string { return "'" + value.replaceAll("'", "'\\''") + "'"; }
export function connectLine(url: string, keyFile: string): string {
  return `claude mcp add --transport http tabor ${shellQuote(url.replace(/\/+$/, '') + '/mcp')} --header "Authorization: Bearer $(cat ${shellQuote(keyFile)})"`;
}
