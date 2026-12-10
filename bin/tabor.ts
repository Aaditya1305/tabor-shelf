import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { home } from '../src/setup/config.ts';
import { doctor } from '../src/setup/doctor.ts';
import { initKeys } from '../src/setup/keys.ts';
import { storageAdmin } from '../src/setup/storage-admin.ts';
import { attach } from "./attach.ts";
// tabor: the shelf's admin CLI.
//   tabor keys mint --name N --handle H --scopes a,b   prints the new key once, to stdout; stores only its hash
//   tabor keys list                                     names, handles, scopes and dates; never a key or hash
//   tabor keys revoke --name N
// The db is --db <path>, or env TABOR_DB.
import { parseArgs } from "node:util";
import { Shelf, ShelfError } from "../src/store/store.ts";

const USAGE = `Usage: tabor <command>

  doctor                                      Check the local installation.
  keys init                                   Initialize local key files.
  keys mint --name N --handle H --scopes a,b   Mint a key.
  keys list                                   List key names and scopes.
  keys revoke --name N                        Revoke a key by name.
  attach <item> <file|url>                     Attach a file or URL to an item.
  storage connect [options]                   Connect external storage.
  storage move --to s3                        Copy existing local files to S3.
  help, -h, --help                            Show this help.

Set TABOR_DB or pass --db <path> for keys mint, list, and revoke.`;

function main(argv: string[]): number {
  const options = { name: { type: "string" }, handle: { type: "string" }, scopes: { type: "string" }, db: { type: "string" } } as const;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options });
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : "invalid arguments";
    process.stderr.write(`tabor: ${message}\n${USAGE}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [group, cmd] = positionals;
  const path = values.db ?? process.env.TABOR_DB;
  if (group !== "keys" || !cmd) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  if (!path) {
    process.stderr.write("tabor: set TABOR_DB or pass --db\n");
    return 2;
  }
  const shelf = new Shelf({ path });
  try {
    if (cmd === "mint") {
      if (!values.name || !values.handle || !values.scopes) throw new ShelfError("invalid", "mint needs --name, --handle and --scopes");
      const key = shelf.mintKey({ name: values.name, handle: values.handle, scopes: values.scopes.split(",").map((s) => s.trim()) });
      process.stderr.write(`minted ${values.name} for ${values.handle}; the key is on stdout and is shown only this once\n`);
      process.stdout.write(`${key}\n`);
      return 0;
    }
    if (cmd === "list") {
      for (const k of shelf.listKeys()) {
        process.stdout.write(`${k.name}\t${k.handle}\t${k.scopes.join(",")}\t${k.createdAt}\t${k.revokedAt ? `revoked ${k.revokedAt}` : "live"}\n`);
      }
      return 0;
    }
    if (cmd === "revoke") {
      if (!values.name) throw new ShelfError("invalid", "revoke needs --name");
      const done = shelf.revokeKey(values.name);
      process.stdout.write(done ? `revoked ${values.name}\n` : `no live key named ${values.name}\n`);
      return done ? 0 : 1;
    }
    process.stderr.write(`${USAGE}\n`);
    return 2;
  } catch (e) {
    process.stderr.write(`tabor: ${e instanceof ShelfError ? e.message : "failed"}\n`);
    return 1;
  } finally {
    shelf.close();
  }
}

async function dispatch(args: string[]): Promise<number> {
  if (args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const file = join(home(), '.env');
  if (existsSync(file)) process.loadEnvFile(file);
  if (args[0] === 'doctor') return doctor();
  if (args[0] === 'storage') return storageAdmin(args.slice(1));
  if (args[0] === 'keys' && args[1] === 'init') {
    try { initKeys(); return 0; }
    catch (e) { console.error(e instanceof Error ? e.message : 'key initialization failed'); return 1; }
  }
  return args[0] === "attach" ? attach(args[1], args[2]) : main(args);
}

if (import.meta.main) process.exitCode = await dispatch(process.argv.slice(2));
