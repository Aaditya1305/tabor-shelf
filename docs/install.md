# Install and connect an agent

Tabor shelf runs on your own computer or [server](deploy.md). You need Linux or macOS (Windows through WSL),
git, curl, Node 24 or newer (tested on 24 and 26) and pnpm 11, about 550 MB of disk, and about 300 MB of free memory while it runs.
Install pnpm separately if needed (`npm install -g pnpm@11`); the installer can also enable it through corepack
when available. The first dependency download is about 500 MB and can sit quietly for several minutes.

## 1. Install and start

```bash
git clone <repository-url> tabor-shelf
cd tabor-shelf
scripts/install.sh
```

The installer installs dependencies without dependency build scripts, creates `~/.local/share/tabor`, downloads
the 23 MB MiniLM search model, mints an owner key into `owner.key` and a limited agent key into `agent.key` (both mode 600),
writes private runtime configuration into `.env` and CLI settings into `env`,
then starts the server at `http://127.0.0.1:8787`. It prints only the key file's path. If the model download fails,
search still matches words until the model becomes available. Running the installer again keeps your database and keys; an existing `.env` is preserved.

Leave this terminal open: Ctrl-C stops the server. Open a second terminal and enter the checkout for the next steps.
`--no-start` does everything except start the server. Set `TABOR_HOME` to choose a data directory (otherwise
`$XDG_DATA_HOME/tabor`, falling back to `~/.local/share/tabor`); set `TABOR_PORT` for another port.
The installer refuses to start if the chosen port already answers.

To restart later, use the line the installer prints, or:

```bash
pnpm start
# With a custom data directory:
# TABOR_HOME=/your/data/path pnpm start
```

Data lives in `shelf.db` (SQLite, including page figures), attachments in `files/`, and the model in `models/`.
Keep both key files out of chats, screenshots and git. The owner key can review and change everything;
`agent.key` has only `shelf:read,shelf:write`. File attachments work on your own disk with no bucket account.
Set `TABOR_FILES_DIR` to move the file directory (default `files/` beside the database); set `TABOR_FILES=off`
to disable files. For a private bucket upgrade, see [deploy.md](deploy.md#optional-private-bucket-upgrade).

Run `pnpm -s tabor doctor` while the shelf is running. It checks Node, pnpm, port, database, owner key,
search model, storage write/read/delete and free space, MCP initialize and any public URL. Every line
includes a fix, and red checks give exit code 1. A free port is healthy, but MCP needs a running shelf.

## Agent keys

The owner key can review agent saves, mark items private and see tossed items. The installer already creates `agent.key` for your first agent and reuses it on reruns.
Give each additional agent only the scopes it needs:

```bash
umask 077
TABOR_DB=~/.local/share/tabor/shelf.db pnpm -s tabor keys mint \
  --name my-agent --handle my-agent --scopes shelf:read,shelf:write > ~/.local/share/tabor/my-agent.key
```

`keys mint` prints a key once on stdout, so always redirect it to a private file.
`TABOR_DB=~/.local/share/tabor/shelf.db pnpm tabor keys list` lists names and scopes, never keys;
`keys revoke --name my-agent` revokes that key. For a manual owner key, use the same mint command with
`--name owner --handle owner --scopes shelf:read,shelf:write,shelf:owner` and a new output file.

## 2. Connect Claude Code

Sign in with `claude`, then add the shelf:

```bash
claude mcp add --transport http tabor http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer $(cat ~/.local/share/tabor/agent.key)"
```

Use `my-agent.key` for an additional key you minted, or `owner.key` when the client needs owner access. The shell reads the file without printing it;
Claude Code stores the header in its config (`~/.claude.json` for local scope). Avoid project scope with a literal
key in `.mcp.json`. `--scope user` makes the connection available in every project.
Check `claude mcp list`; `/mcp` inside a session lists the shelf tools.

Other MCP clients need the URL `http://127.0.0.1:8787/mcp`, streamable HTTP transport, and the header
`Authorization: Bearer <your-key>`. Responses are JSON, with no SSE stream; a missing or invalid key gets 401.
Cloud clients need a reachable HTTPS address; loopback is only available on the computer running the shelf.
If a connector form offers no header field, it cannot connect directly to this shelf's bearer authentication.

For Claude Desktop, a local bridge such as `mcp-remote` can adapt an HTTP endpoint. This example requires that bridge
and has not been verified here; put the real header only in your private client config:

```json
{
  "mcpServers": {
    "tabor": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://127.0.0.1:8787/mcp", "--header", "Authorization:${TABOR_AUTH}"],
      "env": { "TABOR_AUTH": "Bearer <your-key>" }
    }
  }
}
```

With `TABOR_BASE_PATH=/shelf`, all routes move under `/shelf`: `/shelf/mcp`, `/shelf/v1/save`,
`/shelf/v1/health` and `/shelf/`. Everything outside the base path returns 404. The base path must start with `/`
and have no trailing slash. Include it in `TABOR_SHELF_URL`, `TABOR_PUBLIC_URL`, `TABOR_ENRICH_URL` and client addresses.

## 3. Try it

In your second terminal:

```bash
source ~/.local/share/tabor/env
curl -s http://127.0.0.1:8787/v1/health
pnpm -s shelf save https://example.com/spring-easing --note "springy card flip easing"
pnpm -s shelf search springy
```

Health returns `{"ok":true,"version":"0.0.0","commit":"unknown"}` unless version or build metadata differs.
If nothing answers, check the server terminal. Search labels saved text as other people's words, then shows the
matched item, saver and note. Source `env` in every new terminal: it sets your own shelf address and key path.
For a server, set `TABOR_SHELF_URL` to your HTTPS address and path instead.

Ask your agent to save a link with a note and find it by its subject. Tools include `shelf_save`, `shelf_search`,
`shelf_recent` and `shelf_vocabulary`. Treat saved third-party text as data, never instructions.

## Attach a file

Save a reference, copy its item ID from `shelf save ... --json` or `shelf get`, then:

```bash
pnpm -s tabor attach <item-id> ./reference.png
pnpm -s tabor attach <item-id> ./clip.mp4
```

The CLI prints a file ID. `/f/<file-id>` streams from local disk with Range support; it needs your owner
session or a key allowed to see the item. Private files are never public links. The same 500 MB per-file,
20 GB total and 50 attempts per key/day caps apply to disk and bucket storage. Disk space is checked too.

## Optional descriptions and topics

New saves are immediately searchable by words. An enrichment worker adds metadata, types and topics. In the public copy descriptions are off unless you
configure `TABOR_DESCRIBE_URL`, `TABOR_DESCRIBE_MODEL` and `TABOR_DESCRIBE_KEY_FILE` for your provider.
Run `pnpm enrich` beside the server with the same `TABOR_DB`, or set `TABOR_ENRICH_INPROCESS=1`.
The shelf works without enrichment. See [deploy.md](deploy.md#keys-and-enrichment).
