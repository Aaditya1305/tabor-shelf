// One embedder for the whole shelf: the store's MiniLM q8 (src/store/embed-minilm.ts, APP-17's pick). Re-exported here so
// enrichment and meaning search always write and read vectors under the same model name and model folder (TABOR_MODEL_DIR).
import type { Embedder } from "./interface.ts";
import { miniLmEmbedder as storeMiniLm, MINILM_MODEL } from "../store/embed-minilm.ts";

export const MINILM = { model: `${MINILM_MODEL}:q8`, dims: 384 } as const;

export async function miniLmEmbedder(): Promise<Embedder> {
  return storeMiniLm();
}

/** A stand-in that writes no meaning: for --measure runs of the fetch and describe steps on an in-memory store only. */
export const noEmbedder: Embedder = { model: "none", dims: 1, embed: async (texts) => texts.map(() => new Float32Array([0])) };
