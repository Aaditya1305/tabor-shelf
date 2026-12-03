// The keys CLI: mint prints the key once on stdout and stores only its hash; list and revoke never print a key or hash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hashKey } from "../src/store/keys.ts";
import { Shelf } from "../src/store/store.ts";

const BIN = new URL("../bin/tabor.ts", import.meta.url).pathname;
const run = (db: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", BIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, TABOR_DB: db },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test("keys mint, list, revoke: the key appears once, on mint's stdout, and never again", () => {
  const dir = mkdtempSync(join(process.env.TABOR_TEST_CACHE ?? join(homedir(), ".cache"), "tabor-test-"));
  try {
    const db = join(dir, "shelf.db");
    const mint = run(db, "keys", "mint", "--name", "researcher", "--handle", "researcher", "--scopes", "shelf:read,shelf:write");
    assert.equal(mint.code, 0, mint.err);
    const key = mint.out.trim();
    assert.match(key, /^tsk_[A-Za-z0-9_-]{43}$/);
    assert.ok(!mint.err.includes(key), "stderr has no key");
    const hash = hashKey(key);

    const owner = run(db, "keys", "mint", "--name", "owner", "--handle", "owner", "--scopes", "shelf:read,shelf:write,shelf:owner");
    assert.equal(owner.code, 0, owner.err);
    const ownerKey = owner.out.trim();

    const outputs = [
      run(db, "keys", "list"),
      run(db, "keys", "revoke", "--name", "researcher"),
      run(db, "keys", "list"),
      run(db, "keys", "revoke", "--name", "researcher"),
      run(db, "keys", "mint", "--name", "researcher", "--handle", "researcher", "--scopes", "shelf:read"),
      run(db, "keys", "mint", "--name", "bad", "--handle", "researcher", "--scopes", "shelf:everything"),
      run(db, "keys", "mint", "--name", "fake-owner", "--handle", "researcher", "--scopes", "shelf:owner"),
      run(db, "keys"),
    ];
    assert.match(outputs[0]!.out, /^researcher\tresearcher\tshelf:read,shelf:write\t\S+\tlive$/m);
    assert.match(outputs[2]!.out, /^researcher\tresearcher\t.*\trevoked /m);
    assert.equal(outputs[3]!.code, 1);
    for (const o of outputs.slice(4)) assert.notEqual(o.code, 0, "refused");
    for (const o of outputs) {
      for (const secret of [key, hash, ownerKey, hashKey(ownerKey)]) {
        assert.ok(!o.out.includes(secret) && !o.err.includes(secret), "key material in list/revoke output");
      }
      assert.doesNotMatch(o.out + o.err, /tsk_|[0-9a-f]{64}/);
    }

    // Only the hash is at rest, and the revoked key no longer authenticates.
    for (const f of readdirSync(dir)) assert.ok(!readFileSync(join(dir, f)).includes(key), `${f} holds the raw key`);
    const shelf = new Shelf({ path: db });
    assert.equal(shelf.authenticate(key), null);
    assert.ok(shelf.authenticate(ownerKey));
    shelf.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
