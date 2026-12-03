// The real Embedder (APP-17's pick): transformers.js with Xenova/all-MiniLM-L6-v2, q8, mean pooling, normalized,
// 384 dims. The library and the model load lazily on the first embed() call. Model files cache in TABOR_MODEL_DIR
// (default ~/.cache/tabor-models); a container bakes them in there so a cold start doesn't download.
import { homedir } from "node:os";
import { join } from "node:path";
import type { Embedder } from "./embedder.ts";

export const MINILM_MODEL = "Xenova/all-MiniLM-L6-v2";

type Extractor = (texts: string[], opts: { pooling: "mean"; normalize: true }) => Promise<{ data: Float32Array; dims: number[] }>;

export function modelDir(): string {
  return process.env.TABOR_MODEL_DIR || join(homedir(), ".cache", "tabor-models");
}

export function miniLmEmbedder(): Embedder {
  let extractor: Promise<Extractor> | undefined;
  const load = async (): Promise<Extractor> => {
    const { pipeline, env } = await import("@huggingface/transformers");
    env.cacheDir = modelDir();
    return (await pipeline("feature-extraction", MINILM_MODEL, { dtype: "q8" })) as unknown as Extractor;
  };
  return {
    model: `${MINILM_MODEL}:q8`,
    dims: 384,
    async embed(texts: string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return [];
      extractor ??= load();
      const out = await (await extractor)(texts, { pooling: "mean", normalize: true });
      const dims = out.dims[out.dims.length - 1]!;
      return texts.map((_, i) => out.data.slice(i * dims, (i + 1) * dims));
    },
  };
}
