// Contract validation for the digest stage. All saved speech and screen text is data, never instructions.
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { schemas } from "../generated/contract.ts";
import type { ShelfContract } from "../generated/types.ts";
export type Digest = ShelfContract["digest"];
export type DigestInput = ShelfContract["digest-input"];
export type DigestEdit = ShelfContract["digest-edit"];
export type DigestClaim = ShelfContract["digest-claim"];
export type DigestJob = ShelfContract["digest-job"];
const ajv = new Ajv2020({ strict: false });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
for (const schema of Object.values(schemas)) ajv.addSchema(schema);
export function validDigest(name: string, value: unknown): boolean {
  return !!ajv.getSchema(`https://contracts.tabor-shelf.invalid/shelf/v1/${name}.schema.json`)!(value);
}
export const DIGEST_FIELDS = ["hook", "beats", "onScreenText", "format", "whyItWorks", "transcript"] as const;
export function validTimes(data: DigestInput): boolean {
  // 1 fps evals round their final beat to the next whole second. Allow one sampled-frame boundary.
  const end = data.fps ? Math.ceil(data.seconds * data.fps) / data.fps : data.seconds;
  const m = data.measured;
  if (m && !m.cuts.every((cut, i) => cut < m.lengthS && (i === 0 || cut > m.cuts[i - 1]!))) return false;
  return data.beats.every((b, i) => b.end >= b.start && b.end <= end && (i === 0 ? b.start === 0 : b.start >= data.beats[i - 1]!.end))
    && data.onScreenText.every((t) => t.time <= end);
}
export function digestWords(data: DigestInput): string {
  return [data.hook, ...data.beats.map((b) => b.text), data.transcript].join("\n");
}

/** Short overlapping chunks keep a long transcript from being truncated by the shelf's sentence embedder. */
export function digestChunks(data: DigestInput): string[] {
  const text = digestWords(data);
  const chunks: string[] = [];
  for (let start = 0; start < text.length; start += 350) chunks.push(text.slice(start, start + 400));
  return chunks.length ? chunks : [""];
}
