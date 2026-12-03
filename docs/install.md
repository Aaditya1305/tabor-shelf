# Install and connect an agent

Tabor shelf runs on your own computer or [server](deploy.md). You need Linux or macOS (Windows through WSL),
git, curl, Node 24 and pnpm 11, about 550 MB of disk, and about 300 MB of free memory while it runs.
Install pnpm separately if needed (`npm install -g pnpm@11`); the installer can also enable it through corepack
when available. The first dependency download is about 500 MB and can sit quietly for several minutes.

## 1. Install and start

```bash
git clone <repository-url> tabor-shelf
cd tabor-shelf
scripts/install.sh
```

The installer installs dependencies without dependency build scripts, creates `~/.local/share/tabor`, downloads
the 23 MB MiniLM search model, mints an owner key into `owner.key` (mode 600), writes CLI settings into `env`,
then starts the server at `http://127.0.0.1:8787`. It prints only the key file's path. If the model download fails,
search still matches words until the model becomes available. Running the installer again keeps your database and key.

Leave this terminal open: Ctrl-C stops the server. Open a second terminal and enter the checkout for the next steps.
`--no-start` does everything except start the server. Set `TABOR_HOME` to choose a data directory (otherwise
`$XDG_DATA_HOME/tabor`, falling back to `~/.local/share/tabor`); set `TABOR_PORT` for another port.
The installer refuses to start if the chosen port already answers.

To restart later, use the line the installer prints, or:

```bash
TABOR_DB=~/.local/share/tabor/shelf.db TABOR_MODEL_DIR=~/.local/share/tabor/models pnpm start
```

Data lives in `shelf.db` (SQLite, including page figures); `models/` is the model cache.
Keep `owner.key` out of chats, screenshots and git. The current owner's handle is fixed at `owner`, so owner saves
display that name even on your own installation. Optional file attachments use your own private bucket, described
in [deploy.md](deploy.md).

## Agent keys

The owner key can review agent saves, mark items private and see tossed items. Give an agent only the scopes it needs:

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
  --header "Authorization: Bearer $(cat ~/.local/share/tabor/my-agent.key)"
```

Use `owner.key` instead when that agent needs owner access. The shell reads the file without printing it;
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

## Optional descriptions and topics

New saves are immediately searchable by words. An enrichment worker adds descriptions, types and topics with one
small model call per item, using your ChatGPT subscription login (`~/.codex/auth.json`, read only;
`TABOR_AI_AUTH` selects another file). Run `pnpm enrich` beside the server with the same `TABOR_DB`, or set
`TABOR_ENRICH_INPROCESS=1` on the server. Without a login, items stay `pending`; the rest of the shelf still works.
