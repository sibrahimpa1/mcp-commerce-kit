/** The replacements for Node and Stripe against the originals. */
import { createRequire } from "node:module";
import type * as NodeCrypto from "node:crypto";
import { expect, test } from "vitest";
import * as ours from "../src/shims/crypto";
import { Buffer as Ours } from "../src/shims/buffer";
import OurStripe from "../src/shims/stripe";

// `require` goes past the aliases, to the real ones.
const require = createRequire(new URL("../../server/package.json", import.meta.url));
const real: typeof NodeCrypto = require("node:crypto");
const { Buffer: Real }: typeof import("node:buffer") = require("node:buffer");
const RealStripe = require("stripe");
const Stripe = RealStripe.default ?? RealStripe;

const TEXTS = ["", "abc", "Café Zoë 🧾", "x".repeat(5000)];

test("hashes and signatures", () => {
  for (const t of TEXTS) for (const enc of ["hex", "base64url"] as const) {
    expect(ours.createHash("sha256").update(t).digest(enc)).toBe(real.createHash("sha256").update(t).digest(enc));
    expect(ours.createHmac("sha256", "key é").update(t).update("more").digest(enc)).toBe(real.createHmac("sha256", "key é").update(t).update("more").digest(enc));
  }
  expect(ours.timingSafeEqual(Ours.from("same"), Ours.from("same"))).toBe(true);
  expect(ours.timingSafeEqual(Ours.from("same"), Ours.from("sane"))).toBe(false);
  expect(() => ours.timingSafeEqual(Ours.from("a"), Ours.from("ab"))).toThrow(RangeError);
  expect(ours.randomBytes(32).toString("base64url")).toHaveLength(43);
});

test("bytes", () => {
  for (const t of TEXTS) {
    for (const enc of ["utf8", "hex", "base64url", "latin1"] as const) expect(Ours.from(t).toString(enc)).toBe(Real.from(t).toString(enc));
    const packed = Real.from(t).toString("base64url");
    expect(Ours.from(packed, "base64url").toString()).toBe(t);
  }
  expect(Ours.isBuffer(new Uint8Array(1))).toBe(false);
});

test("Stripe signatures, both ways", () => {
  const a = new OurStripe().webhooks, b = new Stripe("sk_test_offline_signature_helpers_only").webhooks;
  const payload = JSON.stringify({ id: "evt_1", object: "event", name: "Zoë" }), secret = "whsec_test";
  for (const [make, check] of [[a, b], [b, a]]) {
    const header = make.generateTestHeaderString({ payload, secret });
    expect(check.constructEvent(payload, header, secret).id).toBe("evt_1");
    expect(() => check.constructEvent(payload, header, "whsec_other")).toThrow();
    expect(() => check.constructEvent(`${payload} `, header, secret)).toThrow();
    const old = make.generateTestHeaderString({ payload, secret, timestamp: Math.floor(Date.now() / 1000) - 301 });
    expect(() => check.constructEvent(payload, old, secret)).toThrow(/tolerance/);
  }
  expect(() => new OurStripe().checkout).toThrow("no Stripe client");
});
