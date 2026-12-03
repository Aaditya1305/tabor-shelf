// APP-25: the synthetic seed, the db backup, the install script and the Dockerfile's promises (unbuilt here: these
// check its text against the code it runs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { backup } from "../scripts/backup-db.ts";
import { fakeMiniLm, seed } from "../scripts/seed-synthetic.ts";
import { Shelf } from "../src/store/store.ts";

const root = process.env.TABOR_TEST_CACHE ?? join(homedir(), ".cache", "tabor-shelf-tests");
const scratch = (p: string) => { mkdirSync(root, { recursive: true }); return mkdtempSync(join(root, p)); };
const repo = new URL("..", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, repo), "utf8");

test("seed-synthetic: 200 items saved, enriched and embedded through the store; its key revoked; a full shelf refused", async () => {
  const dir = scratch("seed-");
  try {
    const db = join(dir, "shelf.db");
    const r = await seed({ db, items: 200, embed: "fake" });
    assert.equal(r.items, 200);
    const shelf = new Shelf({ path: db, embedder: fakeMiniLm() });
    try {
      const n = (sql: string) => Number((shelf.db.prepare(sql).get() as { n: number }).n);
      assert.equal(n("SELECT count(*) AS n FROM items"), 200);
      assert.equal(n("SELECT count(*) AS n FROM items WHERE enrichment_state = 'done' AND state = 'kept'"), 200);
      assert.equal(n("SELECT count(*) AS n FROM vectors WHERE model = 'Xenova/all-MiniLM-L6-v2:q8' AND dims = 384"), 200);
      assert.ok(n("SELECT count(*) AS n FROM items WHERE kind = 'idea'") > 20);
      assert.deepEqual(shelf.listKeys().map((k) => [k.name, Boolean(k.revokedAt)]), [["seed-owner", true]]);
      const key = shelf.mintKey({ name: "t-reader", handle: "reader", scopes: ["shelf:read"] });
      const res = await shelf.search({ actor: shelf.authenticate(key)!, q: "deploy pipeline", mode: "hybrid" });
      assert.ok(res.hits.length > 0);
      assert.equal(res.meaningUnavailable, undefined);
    } finally {
      shelf.close();
    }
    await assert.rejects(seed({ db, items: 5, embed: "fake" }), /already has 200 items/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backup-db: a checked VACUUM INTO copy, and only the newest N shelf-*.db files kept", async () => {
  const dir = scratch("backup-");
  try {
    const db = join(dir, "shelf.db");
    await seed({ db, items: 10, embed: "fake" });
    const out = join(dir, "backups");
    mkdirSync(out);
    const at = (s: number) => new Date(Date.UTC(2026, 10, 30, 3, 0, s));
    for (let s = 0; s < 4; s++) backup({ db, dir: out, keep: 2, now: at(s) });
    assert.deepEqual(readdirSync(out).sort(), ["shelf-20261130T030002Z.db", "shelf-20261130T030003Z.db"]);
    const copy = new Shelf({ path: join(out, "shelf-20261130T030003Z.db") });
    try {
      assert.equal(Number((copy.db.prepare("SELECT count(*) AS n FROM items").get() as { n: number }).n), 10);
    } finally {
      copy.close();
    }
    assert.throws(() => backup({ db, dir: out, keep: 0 }), /--keep/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install.sh: parses, and passes shellcheck (warnings and errors) where it is installed", { skip: process.platform === "win32" }, () => {
  const scripts = ["scripts/install.sh", "scripts/vendor-cello-kit.sh"].filter((f) => existsSync(new URL(f, repo)));
  for (const f of scripts) {
    const n = spawnSync("bash", ["-n", new URL(f, repo).pathname], { encoding: "utf8" });
    assert.equal(n.status, 0, n.stderr);
  }
  const which = spawnSync("sh", ["-c", "command -v shellcheck"], { encoding: "utf8" });
  if (which.status !== 0) return; // not installed here; CI's ubuntu image has it
  const sc = spawnSync("shellcheck", ["-S", "warning", ...scripts.map((f) => new URL(f, repo).pathname)], { encoding: "utf8" });
  assert.equal(sc.status, 0, sc.stdout);
});

test("install.sh never prints a key: the mint goes to a file, and only its path is echoed", () => {
  const s = read("scripts/install.sh");
  assert.match(s, /keys init/);
  const init = read("src/setup/keys.ts");
  assert.match(init, /writeFileSync\(pending, key/);
  assert.doesNotMatch(init, /console\.log\(key/);
  assert.match(s, /umask 077/);
  assert.match(s, /chmod 600 "\$KEY_FILE"/);
  assert.doesNotMatch(s, /cat "\$KEY_FILE"|echo .*\$\(cat/);
});

test("Dockerfile: env names the server reads, /data volume, non-root, health on /v1/health, model baked, no secrets", () => {
  const d = read("Dockerfile");
  const serve = read("bin/serve.ts");
  for (const name of d.matchAll(/\b(TABOR_[A-Z_]+)=/g)) assert.ok(serve.includes(name[1]!), `${name[1]} is not read by bin/serve.ts`);
  assert.match(d, /TABOR_DB=\/data\/shelf\.db/);
  assert.match(d, /TABOR_HOST=0\.0\.0\.0/);
  assert.match(d, /TABOR_MODEL_DIR=\/app\/models/);
  assert.match(d, /NODE_OPTIONS=--max-old-space-size=384/);
  assert.match(d, /^USER node$/m);
  assert.match(d, /^VOLUME \["\/data"\]$/m);
  assert.match(d, /^EXPOSE 8798$/m);
  assert.match(d, /TABOR_PORT=8798/);
  assert.match(d, /HEALTHCHECK[\s\S]*\/v1\/health/);
  assert.match(d, /pnpm install --frozen-lockfile --prod/);
  assert.match(d, /scripts\/fetch-model\.ts/);
  const code = d.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
  assert.doesNotMatch(code, /TABOR_ENRICH_INPROCESS/, "enrichment stays off in the image");
  assert.doesNotMatch(d, /\bARG\b.*(KEY|TOKEN|SECRET|AUTH)/i);
  for (const p of ["bin/serve.ts", "scripts/fetch-model.ts", "scripts/backup-db.ts", "src/store/embed-minilm.ts"]) assert.ok(existsSync(new URL(p, repo)), p);
  assert.match(d, /^COPY contracts \.\/contracts$/m, "runtime page validation needs the authored schemas");
  const ignore = read(".dockerignore").split("\n").map((l) => l.trim());
  assert.ok(!ignore.some((l) => l === "vendor" || l.startsWith("vendor/") || l === "dist" || l === "**/dist"), ".dockerignore must keep vendor/cello-kit");
  assert.ok(ignore.includes("*.db") && ignore.includes(".env*"));
});
