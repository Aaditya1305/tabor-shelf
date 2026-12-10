# Install prompt

Copy everything in the box into Claude Code, Codex or any agent with a shell. It installs Tabor shelf on this
computer and connects the agent to it. To do the same by hand, follow the [README](README.md).

````text
Install Tabor shelf, a self-hosted reference shelf, on this computer and connect yourself to it. Run the commands
yourself. Ask me only what you can't find out or safely default, and ask before installing system software or
replacing anything that already exists.

Never print, paste, commit or send me a key. Keys stay in their files: don't cat, open or echo them except inside
$(...) in the commands below, and don't show your config file afterwards.

Your shell may not keep variables between commands, so start each command from step 3 on with:
  cd ~/tabor-shelf; TH="${TABOR_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/tabor}"

1. Check: Linux, macOS or WSL; git, curl; node -v is 24 or newer; pnpm -v is 11 or newer (if pnpm is missing and
   corepack exists, the installer enables it; otherwise npm install -g pnpm@11). About 1.5 GB of free disk.

2. Clone (if ~/tabor-shelf already exists, check what it is and reuse it only if it's this repo):
     cd ~
     git clone https://github.com/celloopa/tabor-shelf.git
   Read ~/tabor-shelf/AGENTS.md.

3. Pick a port. If $TH/.env exists, a shelf was installed before: keep it, its data and the TABOR_PORT in that file,
   and if its health check (step 4) already answers, go to step 5. Otherwise use 8787, or if
   curl -s http://127.0.0.1:8787/ gets any answer, another free port. Then install (several minutes with no output;
   allow a 10 minute timeout, or run it in the background and wait for it to finish):
     COREPACK_ENABLE_DOWNLOAD_PROMPT=0 TABOR_PORT=8787 scripts/install.sh --no-start

4. Start the shelf so it keeps running after your command ends, then check it:
     TABOR_HOME="$TH" node -e 'const fs=require("fs"),log=fs.openSync(process.env.TABOR_HOME+"/server.log","a");require("child_process").spawn(process.execPath,["--experimental-strip-types","--no-warnings","bin/serve.ts"],{detached:true,stdio:["ignore",log,log]}).unref()'
     . "$TH/env"; sleep 3; curl -s "$TABOR_SHELF_URL/v1/health"; echo; pnpm -s tabor doctor
   Health must say "ok":true and every doctor line must start with OK (the "fix:" text on an OK line is not a problem). Run the check again as a separate command to
   confirm the shelf is still up. If your sandbox kills it or blocks the network or the port, ask me to approve
   running it outside the sandbox.

5. Connect the client you are, using the limited agent key (not the owner key). If a server named tabor is already
   configured (claude mcp get tabor, or codex mcp list), ask me before touching it.
   Claude Code:
     . "$TH/env"; claude mcp add --scope user --transport http tabor "$TABOR_SHELF_URL/mcp" --header "Authorization: Bearer $(cat "$TH/agent.key")" >/dev/null
     claude mcp list
   Codex:
     . "$TH/env"; C="${CODEX_HOME:-$HOME/.codex}"; mkdir -p "$C"; (umask 077; printf '\n[mcp_servers.tabor]\nurl = "%s/mcp"\nhttp_headers = { Authorization = "Bearer %s" }\n' "$TABOR_SHELF_URL" "$(cat "$TH/agent.key")" >> "$C/config.toml")
     codex mcp list
   Any other client: add a streamable HTTP MCP server at <TABOR_SHELF_URL>/mcp with the header
   "Authorization: Bearer <key>", filling the key into its private config from $TH/agent.key with a command, without
   printing it. If it can't send a header, tell me; docs/install.md has more.

6. Save one test item and search it back:
     . "$TH/env"; export TABOR_SHELF_KEY_FILE="$TH/agent.key"
     pnpm -s shelf save 'Tabor shelf install check' --note 'saved by my agent during setup'
     pnpm -s shelf search install check
   The search must show the item. New MCP tools usually appear only after the client restarts, so this uses the CLI,
   which calls the same MCP endpoint.

If a step fails: read the whole error, then $TH/server.log if the shelf is involved. pnpm -s tabor doctor names a fix
for each red line, and README.md and docs/install.md cover the rest. If the install failed, run pnpm install
--frozen-lockfile in the checkout to see why. scripts/install.sh is safe to rerun. Don't delete $TH or mint new keys
to get past an error. If one fix doesn't work, stop and tell me the step, the command and the error.

When done, tell me in a few lines:
- the shelf's address, and that I sign in there with the owner key in the owner.key file (give its full path; I open
  it myself);
- that I should restart this client to get the shelf tools;
- that the shelf does not restart after a reboot, and the command to start it again:
  cd ~/tabor-shelf && TABOR_HOME=<data folder> pnpm start
- and ask which of the three setups in AGENTS.md fits my work.
````
