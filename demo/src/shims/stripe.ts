/**
 * Only the signature helpers of the Stripe library, which is all that demo
 * billing uses. There is no Stripe client in this build: anything else throws.
 */
import { createHmac, timingSafeEqual } from "./crypto";
import { Buffer } from "./buffer";

const TOLERANCE = 300;
const sign = (payload: string, secret: string, t: number) => createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");

export default class Stripe {
  webhooks = {
    generateTestHeaderString({ payload, secret, timestamp = Math.floor(Date.now() / 1000) }: { payload: string; secret: string; timestamp?: number }) {
      return `t=${timestamp},v1=${sign(payload, secret, timestamp)}`;
    },
    constructEvent(body: string | Uint8Array, header: string, secret: string) {
      const payload = typeof body === "string" ? body : new TextDecoder().decode(body);
      const parts = header.split(",").map((p) => p.split("="));
      const t = Number(parts.find(([k]) => k === "t")?.[1]);
      const given = parts.filter(([k]) => k === "v1").map(([, v]) => Buffer.from(v));
      const want = Buffer.from(sign(payload, secret, t));
      if (!t || !given.some((g) => g.length === want.length && timingSafeEqual(g, want))) throw new Error("No signatures found matching the expected signature for payload");
      if (Math.floor(Date.now() / 1000) - t > TOLERANCE) throw new Error("Timestamp outside the tolerance zone");
      return JSON.parse(payload);
    },
  };
  get billing(): never { throw new Error("There is no Stripe client in the demo"); }
  get checkout(): never { throw new Error("There is no Stripe client in the demo"); }
  get billingPortal(): never { throw new Error("There is no Stripe client in the demo"); }
}
