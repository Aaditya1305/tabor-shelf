#!/usr/bin/env bash
# Tabor shelf: one-command local install (Linux and macOS). docs/install.md walks through it and connecting an agent.
#
#   scripts/install.sh              install, create the shelf, mint the owner key, start the server
#   scripts/install.sh --no-start   everything but starting it
#
# Env (all optional):
#   TABOR_HOME   where the shelf keeps its files (default $XDG_DATA_HOME/tabor, else ~/.local/share/tabor)
#   TABOR_PORT   default 8787
#
# It never prints a key. The owner key goes into a file only you can read ($TABOR_HOME/owner.key), and the script
# prints that file's path. It also writes $TABOR_HOME/env, which points the shelf CLI at this local shelf
# (TABOR_SHELF_URL; without it the CLI calls the placeholder shelf address) and at the key file. Running it again is safe:
# it reuses the db and the key file it finds.
set -euo pipefail

START=1
for arg in "$@"; do
  case "$arg" in
    --no-start) START=0 ;;
    -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "install: unknown option $arg (try --help)" >&2; exit 2 ;;
  esac
done

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
TABOR_HOME="${TABOR_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/tabor}"
TABOR_PORT="${TABOR_PORT:-8787}"
DB="$TABOR_HOME/shelf.db"
KEY_FILE="$TABOR_HOME/owner.key"
MODELS="$TABOR_HOME/models"
NODE_RUN=(node --experimental-strip-types --no-warnings)

say() { printf '%s\n' "$*"; }
fail() { printf 'install: %s\n' "$*" >&2; exit 1; }

# 1. Node 24 or later, and pnpm
command -v node >/dev/null 2>&1 || fail "Node.js 24 or later is needed: https://nodejs.org (or: fnm install 24)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 24 ] || fail "Node.js 24 or later is needed; this is $(node -v)"
if ! command -v pnpm >/dev/null 2>&1; then
  if command -v corepack >/dev/null 2>&1; then
    say "pnpm not found; enabling it through corepack"
    corepack enable pnpm >/dev/null 2>&1 || fail "corepack couldn't enable pnpm; install it: npm install -g pnpm@11"
  else
    fail "pnpm is needed: npm install -g pnpm@11 (https://pnpm.io/installation)"
  fi
fi

# 2. Dependencies (no install scripts run: pnpm-workspace.yaml allows none)
say "Installing dependencies: about 500 MB to download, a few minutes on a fast connection and longer on a slow one."
say "  Nothing more prints until it's done."
(cd "$ROOT" && pnpm install --frozen-lockfile >/dev/null) || fail "pnpm install failed; run it in $ROOT to see why"

# 3. The shelf's folder, db and search model
umask 077
mkdir -p "$TABOR_HOME"
chmod 700 "$TABOR_HOME"
export TABOR_DB="$DB" TABOR_MODEL_DIR="$MODELS"
say "Fetching the search model (about 23 MB, once)..."
if ! (cd "$ROOT" && "${NODE_RUN[@]}" scripts/fetch-model.ts >/dev/null); then
  say "  The model didn't download. The shelf still works; search matches words only until it can fetch it."
fi

# 4. The owner key: minted once into a file only you can read; the key itself is never printed. The store's owner
#    handle is fixed at `owner` in stage 1 (src/store/store.ts), so the owner key carries that handle.
if [ -s "$KEY_FILE" ]; then
  say "Keeping the owner key already in $KEY_FILE"
else
  name="owner"
  if (cd "$ROOT" && "${NODE_RUN[@]}" bin/tabor.ts keys list 2>/dev/null) | awk '{print $1}' | grep -qx owner; then
    name="owner-$(date +%Y%m%d%H%M%S)"
  fi
  tmp="$KEY_FILE.tmp"
  (cd "$ROOT" && "${NODE_RUN[@]}" bin/tabor.ts keys mint --name "$name" --handle owner --scopes shelf:read,shelf:write,shelf:owner >"$tmp" 2>/dev/null) \
    || { rm -f "$tmp"; fail "couldn't mint the owner key"; }
  mv "$tmp" "$KEY_FILE"
  chmod 600 "$KEY_FILE"
  say "Minted the owner key ($name) into $KEY_FILE"
fi

# 5. The shelf CLI's settings for this shelf. bin/shelf.ts calls the placeholder shelf address unless TABOR_SHELF_URL is set,
#    so this file sets it to the local one, with the key file's path (never the key). Rewritten on every run.
URL="http://127.0.0.1:$TABOR_PORT"
ENV_FILE="$TABOR_HOME/env"
{
  printf '# Written by tabor-shelf scripts/install.sh: points the shelf CLI at this local shelf. Source it in each new terminal.\n'
  printf 'export TABOR_SHELF_URL=%q\n' "$URL"
  printf 'export TABOR_SHELF_KEY_FILE=%q\n' "$KEY_FILE"
} >"$ENV_FILE"
chmod 600 "$ENV_FILE"

cat <<TXT

Tabor shelf is installed.
  db         $DB
  owner key  $KEY_FILE   (only you can read it; keep it out of chats and git)
  MCP        $URL/mcp
  CLI env    $ENV_FILE   (TABOR_SHELF_URL=$URL and the key file's path)

Check it without an agent, in a second terminal once the shelf is running:
  curl -s $URL/v1/health
  cd '$ROOT' && source '$ENV_FILE' && pnpm -s shelf search <words>

Connect Claude Code (docs/install.md has Claude Desktop and other clients):
  claude mcp add --transport http tabor $URL/mcp --header "Authorization: Bearer \$(cat '$KEY_FILE')"

Start it again later:
  cd '$ROOT' && TABOR_DB='$DB' TABOR_MODEL_DIR='$MODELS' TABOR_PORT=$TABOR_PORT pnpm start
TXT

[ "$START" -eq 1 ] || exit 0
if command -v curl >/dev/null 2>&1 && curl -s -m 2 -o /dev/null "$URL/v1/health"; then
  fail "something already answers on port $TABOR_PORT; stop it, or run again with TABOR_PORT=<another port>"
fi
say ""
say "Starting the shelf on $URL. It runs in this terminal: leave it open (Ctrl-C stops it),"
say "and open a second terminal for the connect and check steps."
cd "$ROOT"
export TABOR_PORT TABOR_PUBLIC_URL="$URL"
exec "${NODE_RUN[@]}" bin/serve.ts
