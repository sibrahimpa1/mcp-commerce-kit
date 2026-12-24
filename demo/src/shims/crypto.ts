/** node:crypto, as far as the server uses it. The hashes are synchronous, which Web Crypto's are not. */
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { Buffer } from "./buffer";

type Data = string | Uint8Array;
type Enc = "hex" | "base64url";
const bytes = (d: Data) => (typeof d === "string" ? new TextEncoder().encode(d) : d);
const only = (alg: string) => { if (alg !== "sha256") throw new Error(`${alg} is not supported here`); };

class Digest {
  private parts: Uint8Array[] = [];
  constructor(private done: (all: Uint8Array) => Uint8Array) {}
  update(d: Data) { this.parts.push(bytes(d)); return this; }
  digest(): Buffer;
  digest(enc: Enc): string;
  digest(enc?: Enc): Buffer | string {
    const all = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of this.parts) { all.set(p, at); at += p.length; }
    const out = Buffer.from(this.done(all));
    return enc ? out.toString(enc) : out;
  }
}

export const createHash = (alg: string) => { only(alg); return new Digest((m) => sha256(m)); };
export const createHmac = (alg: string, key: Data) => { only(alg); return new Digest((m) => hmac(sha256, bytes(key), m)); };
export const randomUUID = () => crypto.randomUUID();
export const randomBytes = (n: number) => crypto.getRandomValues(Buffer.alloc(n) as unknown as Uint8Array<ArrayBuffer>) as unknown as Buffer;
export function timingSafeEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) throw new RangeError("Input buffers must have the same byte length");
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
