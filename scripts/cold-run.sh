#!/usr/bin/env bash
# Fresh home and pnpm store. Run from a checkout; retained logs/data are under TABOR_COLD_ROOT.
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
START="${TABOR_COLD_STARTED:-$(date +%s)}"
COLD="${TABOR_COLD_ROOT:-$(mktemp -d "${TMPDIR:-${XDG_CACHE_HOME:-$HOME/.cache}}/tabor-cold.XXXXXX")}"
mkdir -p "$COLD"
COLD="$(cd "$COLD" && pwd)"
# Refuse reuse: no old db, model, key, store or lockfile can make this look cold.
[ ! -e "$COLD/home" ] && [ ! -e "$COLD/store" ] && [ ! -e "$COLD/repo" ] || { echo 'cold-run: use a fresh TABOR_COLD_ROOT' >&2; exit 1; }
export TABOR_HOME="$COLD/home" TABOR_PORT="${TABOR_COLD_PORT:-18781}" CI=true
export TABOR_DB="$TABOR_HOME/shelf.db" TABOR_MODEL_DIR="$TABOR_HOME/models"
export TABOR_FILES_DIR="$TABOR_HOME/files" TABOR_FILES_SPOOL="$TABOR_HOME/spool"
unset TABOR_FILES TABOR_R2_ENDPOINT TABOR_R2_BUCKET TABOR_R2_ACCESS_KEY_ID TABOR_R2_SECRET_ACCESS_KEY TABOR_BASE_PATH TABOR_PUBLIC_URL
export TABOR_PNPM_STORE_DIR="$COLD/store"
SERVER_PID=''
WATCH_PID=''
cleanup() {
  local result=$?
  [ -z "$WATCH_PID" ] || kill "$WATCH_PID" 2>/dev/null || true
  [ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null || true
  if [ "$result" -ne 0 ]; then printf 'Cold run failed after %s seconds; artifacts: %s\n' "$(( $(date +%s) - START ))" "$COLD" >&2; fi
  return "$result"
}
trap cleanup EXIT
# Wall-clock deadline includes the clone when the workflow passes TABOR_COLD_STARTED.
LEFT=$((600 - $(date +%s) + START))
[ "$LEFT" -gt 0 ] || { echo 'cold-run: clone already exceeded 10 minutes'; exit 1; }
node -e 'setTimeout(() => { console.error("cold-run: exceeded 10 minutes"); process.kill(Number(process.argv[1]), "SIGTERM"); }, Number(process.argv[2]) * 1000)' "$$" "$LEFT" &
WATCH_PID=$!
# Copy only source into a new checkout directory: installed node_modules cannot warm this run.
mkdir -p "$COLD/repo"
if git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  (cd "$ROOT" && git ls-files --cached --others --exclude-standard -z | tar --null -T - -cf -) | tar -C "$COLD/repo" -xf -
else
  # Standalone exported tree (no git metadata yet).
  tar -C "$ROOT" --exclude=node_modules --exclude=.git --exclude=.env --exclude='*.db*' --exclude=data --exclude=models -cf - . | tar -C "$COLD/repo" -xf -
fi
cd "$COLD/repo"
scripts/install.sh --no-start
node --experimental-strip-types --no-warnings bin/serve.ts >"$COLD/server.log" 2>&1 &
SERVER_PID=$!
export TABOR_SHELF_URL="http://127.0.0.1:$TABOR_PORT" TABOR_SHELF_KEY_FILE="$TABOR_HOME/owner.key"
for _ in $(seq 1 100); do
  if curl --fail --silent "$TABOR_SHELF_URL/v1/health" > /dev/null; then break; fi
  kill -0 "$SERVER_PID" 2>/dev/null || { echo "cold-run: server exited; see $COLD/server.log"; exit 1; }
  sleep .2
done
node --experimental-strip-types --no-warnings bin/tabor.ts doctor
node --experimental-strip-types --no-warnings bin/shelf.ts save 'Synthetic cold-run media readback' --json >"$COLD/save.json"
node --experimental-strip-types --no-warnings --input-type=module - "$COLD" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { png } from './test/fixtures/images.ts';
import { mp4 } from './test/fixtures/video.ts';
const dir = process.argv[2];
const saved = JSON.parse(readFileSync(join(dir, 'save.json'), 'utf8'));
const id = saved.id ?? saved.item?.id;
if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id)) throw new Error('save did not return an item');
writeFileSync(join(dir, 'item-id'), id);
writeFileSync(join(dir, 'image.png'), png());
writeFileSync(join(dir, 'clip.mp4'), mp4());
JS
ITEM="$(cat "$COLD/item-id")"
for file in image.png clip.mp4; do
  node --experimental-strip-types --no-warnings bin/tabor.ts attach "$ITEM" "$COLD/$file" >"$COLD/$file.id"
done
node --experimental-strip-types --no-warnings --input-type=module - "$COLD" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.argv[2], base = process.env.TABOR_SHELF_URL;
const key = readFileSync(process.env.TABOR_SHELF_KEY_FILE, 'utf8').trim();
for (const [file, mime] of [['image.png','image/png'], ['clip.mp4','video/mp4']]) {
  const id = readFileSync(join(dir, file + '.id'), 'utf8').trim();
  const headers = { authorization: `Bearer ${key}` }, url = `${base}/f/${id}`;
  const expected = readFileSync(join(dir, file));
  const r = await fetch(url, { headers, redirect: 'error' });
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), mime); assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), expected);
  const range = await fetch(url, { headers: { ...headers, range: 'bytes=0-3' }, redirect: 'error' });
  assert.equal(range.status, 206); assert.deepEqual(Buffer.from(await range.arrayBuffer()), expected.subarray(0,4));
  assert.equal((await fetch(url)).status, 404);
  console.log(`Read back ${file}: full bytes, Range, MIME, no-store and anonymous denial passed`);
}
JS
ELAPSED=$(( $(date +%s) - START ))
[ "$ELAPSED" -le 600 ] || { echo "cold-run: took $ELAPSED seconds (limit 600)"; exit 1; }
printf 'Cold run passed in %s seconds; fresh home and pnpm store. Artifacts: %s\n' "$ELAPSED" "$COLD"
