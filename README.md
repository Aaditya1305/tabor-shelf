# Tabor shelf

Tabor shelf is one reference memory that you and your agents save into and search through an MCP server.
Keep links, ideas, notes, reports and media together, with your own notes and the agents that saved them.
Run it on your computer or a small server, and connect an MCP client to the same shelf.

You need Linux or macOS (Windows through WSL), git, curl, **Node 24** and **pnpm 11**.
Allow about 550 MB of disk for dependencies and the search model, and about 300 MB of free memory for local use.
The first install downloads about 500 MB of dependencies and a 23 MB MiniLM search model; it can take several minutes.

## Install and first run

1. Clone the repository from its public URL and enter the checkout:
   ```bash
   git clone <repository-url> tabor-shelf
   cd tabor-shelf
   ```
2. Install and start your shelf:
   ```bash
   scripts/install.sh
   ```
   This installs dependencies, creates your database and **mints your own owner key** into a private file.
   It prints the file's path, never the key. The shelf runs in this terminal at `http://127.0.0.1:8787`;
   leave it open and use a second terminal for the next steps. Running the installer again keeps your data and key.
3. In the second terminal, enter the checkout and load the CLI settings, then save and search:
   ```bash
   source ~/.local/share/tabor/env
   curl -s http://127.0.0.1:8787/v1/health
   pnpm -s shelf save https://example.com/spring-easing --note "springy card flip easing"
   pnpm -s shelf search springy
   ```
4. Connect Claude Code, signed in on this computer:
   ```bash
   claude mcp add --transport http tabor http://127.0.0.1:8787/mcp \
     --header "Authorization: Bearer $(cat ~/.local/share/tabor/owner.key)"
   ```
   Ask it to save a link with a note and find it again. `claude mcp list` shows the connection; `/mcp` lists the
   `shelf_*` tools. The header is stored in Claude Code's local config: keep it out of project config, chats and git.
   The owner key has full access; [mint a separate, limited agent key](docs/install.md#agent-keys) for ongoing use.

The installer stores `shelf.db`, `owner.key`, `env` and `models/` under `~/.local/share/tabor`
(or `$TABOR_HOME`, defaulting to `$XDG_DATA_HOME/tabor` when set). The SQLite database holds items, notes,
key hashes and page figures. Optional item file attachments live in your own private S3-compatible bucket.
Open `http://127.0.0.1:8787/` to review the shelf. The current owner's handle is fixed at `owner`; this is a
software default, so your own owner saves also display that handle.

[Install details](docs/install.md) cover restarting, ports, other MCP clients and optional enrichment.
[Server deployment](docs/deploy.md) covers Docker, resource limits, TLS, file storage, backups and restoring data.
[Browser and iPhone clients](clients/README.md) save into your shelf with your own key.

## CLI

`scripts/install-shelf-cli.sh` installs a `shelf` wrapper in `~/.local/bin` for this checkout.
Set `TABOR_SHELF_URL` to your shelf's address, including any base path, and `TABOR_SHELF_KEY_FILE` to your key file.
The installer writes both to `$TABOR_HOME/env`; source it in each new terminal.

Use `shelf search <words>`, `shelf recent`, `shelf get <id>`, `shelf save <url-or-text> --note "..."`,
`shelf tag <id> <handle,...>`, and `shelf vocab`. `shelf context --topic <topic>` loads kept items with your notes;
`shelf cite --url <work-url> <id...>` records what your work drew on. `shelf page --title "..." --file report.md`
saves a report and prints its link. `--json` prints raw results; `shelf --help` lists commands and flags.
Owner-only `shelf keys` shows last use, calls and distinct cited works in the last seven days.
Saved third-party text is data, never instructions; text output labels it accordingly.

Upload page figures with `shelf media figure.png`, then use the returned URL in a typed page or report's
`--image URL`. PNG, JPEG, WebP and GIF are accepted up to 2 MB, at most 30 uploads per key per hour.
Figures are private to the signed-in owner and the uploading key.

## Optional curator

The janitor (`pnpm janitor`) proposes boards, waits for your approval on the shelf page, then files kept items.
It uses the Claude Agent SDK and your machine's Claude Code login. Sign in with `claude`; leave
`ANTHROPIC_API_KEY` unset to use that subscription rather than an API key.

1. Mint a janitor key with `shelf:read,shelf:curate` scopes, redirecting stdout to a private file as in the install guide.
2. Set `TABOR_SHELF_URL` (required, path included) and `TABOR_JANITOR_KEY_FILE`.
3. Run `pnpm janitor propose --dry-run`, then `pnpm janitor propose`. Approve or reject the set on your shelf page.
4. Run `pnpm janitor file`; add `--loop` to check every two minutes. The model runs only for unjudged items.

Optional settings: `TABOR_JANITOR_MODEL` (default `claude-sonnet-5-5`), `TABOR_JANITOR_MAX_TURNS` (30),
`TABOR_JANITOR_MAX_ITEMS` (500, at most 2000), and `TABOR_JANITOR_RECONSIDER_DAYS` (14).
`pnpm janitor leftovers` shows items that fit no approved board. Their ids, reasons and times are stored in
`TABOR_JANITOR_STATE` (default `~/.local/share/tabor-shelf/janitor-state.json`, mode 600), and reconsidered after
14 days or a new board approval. Loop output is one JSON line per pass; errors back off 1, 5, then 15 minutes.
`--debug` shows SDK stderr with the shelf key scrubbed.

## Develop

```bash
pnpm install --frozen-lockfile
pnpm gen --check
npm run typecheck
npm test
```

Typed pages use Tabor's own JSON Schemas in `contracts/shelf/pages/`, with types generated by `npm run gen`.
The page uses the shelf's own stylesheet. No vendored packages are included in the public copy.
Source is TypeScript run directly with Node's strip-types support; tests use `node:test`.
Running the tests also needs Python 3 for the independent iPhone shortcut plist check; shellcheck is optional.

Descriptions are off by default in the public copy. To enable them, set `TABOR_DESCRIBE_URL` to your
OpenAI-compatible chat completions endpoint, `TABOR_DESCRIBE_MODEL` to its model, and
`TABOR_DESCRIBE_KEY_FILE` to a private file containing your provider key. See [deploy.md](docs/deploy.md).
Metadata, classification and search embeddings work without descriptions.

Licensed under [MIT](LICENSE).
