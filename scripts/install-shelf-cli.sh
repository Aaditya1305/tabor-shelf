#!/usr/bin/env bash
# Installs the `shelf` command for a Claude Code lead: writes one file, ~/.local/bin/shelf, a wrapper that runs this
# checkout's bin/shelf.ts on Node 24 (fnm's Node 24 when fnm has it, else the node on PATH). It writes nothing else,
# reads no key and prints what it wrote. Running it again rewrites the same file.
#
# The lead's key goes in ~/.config/tabor-shelf/keys/<name> (mode 600), with TABOR_SHELF_AS=<name>, or anywhere with
# TABOR_SHELF_KEY_FILE=<path>. TABOR_SHELF_URL overrides the default address, http://127.0.0.1:8787.
set -euo pipefail

case "${1:-}" in
  "") ;;
  -h|--help) sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "install-shelf-cli: no options but --help" >&2; exit 2 ;;
esac

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ENTRY="$ROOT/bin/shelf.ts"
TARGET="$HOME/.local/bin/shelf"

NODE=""
if command -v fnm >/dev/null 2>&1; then
  NODE="$(fnm exec --using=24 node -p process.execPath 2>/dev/null || true)"
fi
if [ -z "$NODE" ] && command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ]; then
  NODE="$(command -v node)"
fi
if [ -z "$NODE" ]; then
  echo "install-shelf-cli: no Node 24 found (fnm install 24, or put Node 24 on PATH)" >&2
  exit 1
fi

CONTENT="#!/bin/sh
# Written by tabor-shelf scripts/install-shelf-cli.sh; run it again to rewrite. Runs $ENTRY.
NODE='$NODE'
[ -x \"\$NODE\" ] || NODE=node
exec \"\$NODE\" --experimental-strip-types --no-warnings '$ENTRY' \"\$@\"
"

mkdir -p "$(dirname -- "$TARGET")"
if [ -f "$TARGET" ] && [ "$(cat -- "$TARGET")" = "$(printf '%s' "$CONTENT")" ]; then
  echo "unchanged: $TARGET"
else
  printf '%s' "$CONTENT" > "$TARGET"
  chmod 755 "$TARGET"
  echo "wrote $TARGET:"
fi
sed 's/^/  /' "$TARGET"
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) echo "note: $HOME/.local/bin isn't on PATH" ;;
esac
