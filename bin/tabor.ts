import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { home, dbPath } from '../src/setup/config.ts';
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

const USAGE = "usage: tabor keys mint --name N --handle H --scopes a,b | keys list | keys revoke --name N  [--db path]";

function main(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { name: { type: "string" }, handle: { type: "string" }, scopes: { type: "string" }, db: { type: "string" } },
  });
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

if (import.meta.main) {
  const file = join(home(), '.env');
  if (existsSync(file)) process.loadEnvFile(file);
  const args = process.argv.slice(2);
  if (args[0] === 'doctor') process.exitCode = await doctor();
  else if (args[0] === 'storage') process.exitCode = await storageAdmin(args.slice(1));
  else if (args[0] === 'keys' && args[1] === 'init') {
    try { initKeys(); } catch (e) { console.error(e instanceof Error ? e.message : 'key initialization failed'); process.exitCode = 1; }
  } else process.exitCode = args[0] === "attach" ? await attach(args[1], args[2]) : main(args);

}
