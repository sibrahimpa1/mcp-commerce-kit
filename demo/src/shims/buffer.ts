/** The part of Node's Buffer the server uses. */
type Encoding = "utf8" | "hex" | "base64url" | "latin1";

const b64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export class Buffer extends Uint8Array {
  static get [Symbol.species]() { return Uint8Array; }
  static override from(v: any, enc: any = "utf8"): Buffer {
    if (typeof v !== "string") return new Buffer(v instanceof ArrayBuffer ? new Uint8Array(v) : v);
    if (enc === "utf8") return new Buffer(new TextEncoder().encode(v));
    if (enc === "base64url") return new Buffer(b64(v));
    throw new Error(`Buffer.from: ${String(enc)} is not supported here`);
  }
  static alloc(n: number) { return new Buffer(n); }
  static isBuffer(v: unknown): v is Buffer { return v instanceof Buffer; }
  static byteLength(s: string) { return new TextEncoder().encode(s).byteLength; }
  override toString(enc: Encoding = "utf8"): string {
    if (enc === "utf8") return new TextDecoder().decode(this);
    if (enc === "hex") return Array.from(this, (b) => b.toString(16).padStart(2, "0")).join("");
    let s = "";
    for (const b of this) s += String.fromCharCode(b);
    if (enc === "latin1") return s;
    if (enc === "base64url") return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    throw new Error(`toString: ${String(enc)} is not supported here`);
  }
}
