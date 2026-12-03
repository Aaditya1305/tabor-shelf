# syntax=docker/dockerfile:1
# Tabor shelf server image (APP-25, docs/deploy.md). UNBUILT: Docker isn't installed where this was written; the same
# steps ran by hand outside Docker (docs/deploy.md, "What was tried").
#
#   docker build --build-arg TABOR_COMMIT=$(git rev-parse HEAD) -t tabor-shelf:<sha> .
#   docker run -d --name tabor-shelf -p 127.0.0.1:8798:8798 -v tabor-shelf-data:/data --memory 512m tabor-shelf:<sha>
#
# Enrichment does not run here by default (TABOR_ENRICH_INPROCESS unset): the worker on the PC pulls pending items
# over /v1/enrich, so no model login lives on the server. the public build has no private workspace dependencies.

ARG NODE_IMAGE=node:24-slim

# ---- deps: production node_modules, no install scripts ------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# Node 24 still ships corepack; it fetches the pnpm the lockfile was written with.
RUN corepack enable && corepack prepare pnpm@11.0.3 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm-workspace.yaml allows no dependency build scripts: onnxruntime-node carries its linux x64 binary in the
# package, and its postinstall only fetches CUDA files; sharp and protobufjs need none for this use.
RUN pnpm install --frozen-lockfile --prod \
 && rm -rf node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v*/darwin \
           node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v*/win32 \
 && ls node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v*/linux/x64/onnxruntime_binding.node

# ---- model: MiniLM q8 baked in, fetched by transformers.js' own downloader ------------------------------------------
FROM deps AS model
ENV TABOR_MODEL_DIR=/app/models
COPY src/store/embed-minilm.ts src/store/embedder.ts ./src/store/
COPY scripts/fetch-model.ts ./scripts/
RUN node --experimental-strip-types --no-warnings scripts/fetch-model.ts \
 && test -s /app/models/Xenova/all-MiniLM-L6-v2/onnx/model_quantized.onnx

# ---- runtime ------------------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=384 \
    TABOR_HOST=0.0.0.0 \
    TABOR_PORT=8798 \
    TABOR_DB=/data/shelf.db \
    TABOR_MODEL_DIR=/app/models
# curl: hosting's own health probe (set in its UI, which then overrides HEALTHCHECK below) shells out to curl or wget,
# and node:24-slim has neither; without it every deploy is marked unhealthy and rolled back (hosting-deploy notes).
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
# Code and model are root-owned and read-only to the app user; only /data is writable.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=model /app/models ./models
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY contracts ./contracts
COPY scripts/backup-db.ts ./scripts/backup-db.ts
RUN mkdir -p /data && chown node:node /data
# The commit the image is built from, answered on /v1/health ("unknown" when the build doesn't pass it). Not a secret.
# Declared last so a new commit doesn't invalidate the cached layers above.
# hosting passes SOURCE_COMMIT when "Include Source Commit in Build" is on; TABOR_COMMIT wins when both are given.
ARG SOURCE_COMMIT=unknown
ARG TABOR_COMMIT=${SOURCE_COMMIT}
ENV TABOR_COMMIT=${TABOR_COMMIT}
USER node
VOLUME ["/data"]
EXPOSE 8798
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.TABOR_PORT||8798)+(process.env.TABOR_BASE_PATH||'')+'/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "--experimental-strip-types", "--no-warnings", "bin/serve.ts"]
