#!/usr/bin/env -S node --experimental-strip-types --no-warnings
// Downloads MiniLM q8 (Xenova/all-MiniLM-L6-v2, about 23 MB) into TABOR_MODEL_DIR with transformers.js' own
// downloader, by loading the same embedder the server uses and embedding one word. The Docker build runs it so the image
// carries the files and a cold start downloads nothing; scripts/install.sh runs it so the first search is quick.
// Prints {model, dir, dims, ms}. Needs network the first time; with the files already there it only loads them.
import { miniLmEmbedder, modelDir } from "../src/store/embed-minilm.ts";

const t0 = performance.now();
const e = miniLmEmbedder();
const [v] = await e.embed(["shelf"]);
if (!v || v.length !== e.dims) throw new Error(`expected a ${e.dims}-dim vector`);
process.stdout.write(`${JSON.stringify({ model: e.model, dir: modelDir(), dims: v.length, ms: Math.round(performance.now() - t0) })}\n`);
