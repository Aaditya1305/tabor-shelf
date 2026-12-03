# Deploy on your own server

Use a small Linux server with persistent storage and a reverse proxy or tunnel for HTTPS.
The Dockerfile defaults to Node 24, port 8798, `/data/shelf.db`, a baked MiniLM search model and a 384 MB V8 heap.
Start with a 512 MB container memory limit and monitor it as your collection grows.
Local measurements with 5,000 items used about 231–263 MiB at peak while searching; bulk embedding used about
791 MiB, so keep bulk embedding in a separate worker. These are measurements, not capacity guarantees.

## Build and run

```bash
docker build --build-arg TABOR_COMMIT=$(git rev-parse HEAD) -t tabor-shelf:local .
docker run -d --name tabor-shelf \
  -p 127.0.0.1:8798:8798 -v tabor-shelf-data:/data \
  --memory 512m --memory-swap 512m tabor-shelf:local
curl -s http://127.0.0.1:8798/v1/health
```

The image installs production dependencies without build scripts, removes unused macOS and Windows ONNX binaries,
downloads the 23 MB model, and runs as uid 1000. Only `/data` is writable by the app user.
It needs network access to package registries and Hugging Face while building, but no private registry or GitHub
credentials: the public copy has no private workspace dependencies. The production layout has been exercised outside Docker;
the Docker build and volume permissions still need verification on your own server.

Health returns the package version and `TABOR_COMMIT` (`unknown` if no build commit is supplied).
The image health check follows `TABOR_PORT` and `TABOR_BASE_PATH`. Pin a known commit/image for each deployment,
and check the returned commit after starting it. Back up the database before changing versions.

## Address and configuration

Keep the port bound to loopback and proxy it through your own HTTPS address, for example
`https://shelf.example.com`. Preserve the public `Host` header and forward the browser's `Origin` unchanged.
Check sign-in in a browser and confirm the session cookie has `Secure` and the expected path.
For a shared host, set `TABOR_BASE_PATH=/shelf`: the proxy must preserve that prefix, so health is
`/shelf/v1/health`, MCP is `/shelf/mcp`, saves use `/shelf/v1/save`, and the page is `/shelf/`.
Routes outside the prefix return 404. Without a base path, everything is served from `/`.

| Environment variable | Purpose |
|---|---|
| `TABOR_HOST`, `TABOR_PORT` | Listen address and port; image defaults `0.0.0.0`, `8798` |
| `TABOR_DB`, `TABOR_MODEL_DIR` | Persistent SQLite path and model cache; defaults `/data/shelf.db`, `/app/models` |
| `TABOR_BASE_PATH` | Optional path prefix, leading slash and no trailing slash |
| `TABOR_PUBLIC_URL` | Your public HTTPS base URL, including the prefix |
| `TABOR_AGENT_SAVES` | `suggest` by default; `direct` keeps agents' saves immediately |
| `TABOR_DENY_HOSTS` | Hosts you do not want the shelf to save |
| `TABOR_CORS_ORIGINS` | Explicit browser origins if needed; the extension uses granted host permissions |
| `TABOR_KIT_URL`, `TABOR_KIT_KEY_FILE`, `TABOR_KIT_TAG_TICKET`, `TABOR_MENTION_HANDLES` | Optional compatible ticket-service mention integration; leave unset without that service |

## Keys and enrichment

Mint an owner key into a private file on the host, never the terminal output:

```bash
umask 077
docker exec tabor-shelf node --experimental-strip-types --no-warnings bin/tabor.ts keys mint \
  --name owner --handle owner --scopes shelf:read,shelf:write,shelf:owner > ./tabor-owner.key
```

Mint separate agent keys with `shelf:read,shelf:write` or `shelf:read`, and a worker key with `shelf:enrich`.
Names and scopes are visible through `keys list`, never the keys themselves.
Connect clients using [install.md](install.md) and [clients/README.md](../clients/README.md).

Run enrichment on a separate computer with your own optional description provider and set
`TABOR_ENRICH_URL=https://shelf.example.com` (include your base path) and `TABOR_ENRICH_KEY_FILE` to its key file,
then run `pnpm enrich`. Descriptions are off without a configured provider in the public copy; metadata,
classification and embeddings still run. Set all of `TABOR_DESCRIBE_URL` (the full OpenAI-compatible chat completions
endpoint), `TABOR_DESCRIBE_MODEL` and `TABOR_DESCRIBE_KEY_FILE` (a private file containing your API key) to enable them.
The endpoint receives only the existing capped, untrusted-item prompt and has no tools. Keep these credentials on the
worker. Leave `TABOR_ENRICH_INPROCESS` unset on the server unless you deliberately want in-process enrichment.
Set `TABOR_MENTION_HANDLES` to your comma-separated service handles; the default list is empty. Without
`TABOR_KIT_URL` the mention sender stays off.

## Back up, restore and roll back

```bash
docker exec tabor-shelf node --experimental-strip-types --no-warnings scripts/backup-db.ts --keep 14
```

Schedule this yourself if needed. It makes a consistent SQLite copy with `VACUUM INTO`, verifies integrity,
then retains the newest 14 backups under `/data/backups`. Copy backups off the server too: copies on the same
volume do not protect against losing that volume.

To restore, stop the app, move the current database and its `-wal`/`-shm` files aside, copy a verified backup to
`/data/shelf.db`, give uid 1000 ownership, then start the app. Check health, recent items and item counts.
Restoring loses saves made after the backup; enrichment completed later returns to pending.

Migrations run once at startup and are forward-only. Additive changes can usually roll back code alone.
If a change affects data older code reads, restore the pre-deployment database as well as the previous image.
Keep the moved-aside data until the restore is verified. Stopping the app preserves its volume.

## Optional private item files

Provision your own private S3-compatible bucket (for example Cloudflare R2), with no public access or lifecycle rule.
Use credentials scoped to that bucket and set all four variables in private runtime configuration:

| Variable | Meaning |
|---|---|
| `TABOR_R2_ENDPOINT` | HTTPS S3 API endpoint |
| `TABOR_R2_BUCKET` | Your private bucket name |
| `TABOR_R2_ACCESS_KEY_ID` | Bucket-scoped credential id |
| `TABOR_R2_SECRET_ACCESS_KEY` | Its secret |

With none set, file routes return 503, files are off. Partial configuration logs missing variable names only and
also returns 503. Removing all four and restarting turns files off while retaining existing objects and metadata;
existing presigned URLs expire after ten minutes. Other shelf features keep working.

Limits are 500 MB per file, 20 GB total (decimal bytes, retained files included; active uploads reserve capacity),
and 50 upload attempts per key per UTC day. Failed attempts still count; deletion frees space, not daily attempts.
Signatures identify MP4/MOV/WebM, PNG/JPEG/WebP/GIF. The service streams uploads and computes SHA-256 incrementally,
with no transcoding or ffprobe. Configure your proxy for 500 MB streaming requests and long upload times, without
whole-body buffering.

The bucket holds the only copy of each attached file. Database backups cover metadata, source URLs, upload-link
hashes and quota records, **not file bytes**. URL attachments retain their source URL for possible recovery;
local uploads cannot be recovered from a database backup. Tossing an item retains files; only explicit owner
file deletion removes the object and row. A database restore cannot resurrect a deleted object.

Failed uploads attempt cleanup. Crashes or bucket outages may leave unreferenced objects and conservative byte
reservations in `file_uploads`; there is no automatic destructive sweep. Stop active uploads and reconcile upload
ids against the bucket and `item_files` before manually reclaiming reservations. Verify upload, playback and proxy
limits on your own deployment before relying on attachments.
