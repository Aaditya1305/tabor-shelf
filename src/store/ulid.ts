// ULIDs: 48-bit millisecond time and 80 random bits in Crockford base32, upper case, monotonic within one millisecond.
import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastTime = -1;
let lastRandom: number[] = [];

function encodeTime(ms: number): string {
  let out = "";
  for (let i = 0; i < 10; i++) {
    out = ALPHABET[ms % 32]! + out;
    ms = Math.floor(ms / 32);
  }
  return out;
}

/** A new ULID. Two calls in the same millisecond still sort in call order. */
export function ulid(now: number = Date.now()): string {
  if (now <= lastTime) {
    // Same (or earlier) millisecond: increment the previous random part by one.
    let i = lastRandom.length - 1;
    while (i >= 0 && lastRandom[i] === 31) lastRandom[i--] = 0;
    if (i < 0) throw new Error("ulid: random part overflowed in one millisecond");
    lastRandom[i]!++;
    now = lastTime;
  } else {
    const bytes = randomBytes(16);
    lastRandom = [...bytes].map((b) => b % 32);
    lastTime = now;
  }
  return encodeTime(now) + lastRandom.map((d) => ALPHABET[d]).join("");
}
