#!/usr/bin/env -S node --experimental-strip-types --no-warnings
// A consistent copy of the shelf db with SQLite's `VACUUM INTO`, safe while the server runs (WAL), then keeps the
// newest N copies (APP-25, docs/deploy.md). The image has no sqlite3 CLI, so this is the nightly backup's command.
//
//   node --experimental-strip-types --no-warnings scripts/backup-db.ts [--db FILE] [--dir DIR] [--keep 14]
//
// Defaults: --db $TABOR_DB, --dir <the db's folder>/backups, --keep 14. Files are named shelf-<UTC stamp>.db; only
// files of that shape are ever pruned. Each copy is checked with `PRAGMA integrity_check` before older ones go.
// Prints {file, bytes, kept, removed}.
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const NAME = /^shelf-\d{8}T\d{6}Z\.db$/;

export function backup(opts: { db: string; dir?: string; keep?: number; now?: Date }): { file: string; bytes: number; kept: number; removed: string[] } {
  const dir = opts.dir ?? join(dirname(opts.db), "backups");
  const keep = opts.keep ?? 14;
  if (!Number.isInteger(keep) || keep < 1) throw new Error("--keep is a whole number above 0");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = (opts.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const file = join(dir, `shelf-${stamp}.db`);
  const src = new DatabaseSync(opts.db, { readOnly: true });
  try {
    src.exec("PRAGMA busy_timeout = 5000");
    src.prepare("VACUUM INTO ?").run(file);
  } finally {
    src.close();
  }
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    const ok = (copy.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
    if (ok !== "ok") throw new Error("the new copy failed its integrity check; older copies were kept");
  } finally {
    copy.close();
  }
  const all = readdirSync(dir).filter((f) => NAME.test(f)).sort();
  const removed = all.slice(0, Math.max(0, all.length - keep));
  for (const f of removed) rmSync(join(dir, f));
  return { file, bytes: statSync(file).size, kept: all.length - removed.length, removed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const arg = (f: string) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
  try {
    const db = arg("--db") ?? process.env.TABOR_DB;
    if (!db) throw new Error("set TABOR_DB or pass --db FILE");
    const dir = arg("--dir");
    const r = backup({ db, ...(dir ? { dir } : {}), keep: Number(arg("--keep") ?? 14) });
    process.stdout.write(`${JSON.stringify(r)}\n`);
  } catch (e) {
    process.stderr.write(`backup-db: ${e instanceof Error ? e.message.split("\n")[0]!.slice(0, 200) : "failed"}\n`);
    process.exitCode = 1;
  }
}
