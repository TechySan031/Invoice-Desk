import { createHmac, timingSafeEqual } from "crypto";

const KEY_ID = () => process.env.RAZORPAY_KEY_ID || "";
const KEY_SECRET = () => process.env.RAZORPAY_KEY_SECRET || "";

export const paymentsEnabled = () => !!(KEY_ID() && KEY_SECRET());
export const keyId = KEY_ID;

export async function createOrder(amountPaise: number, currency: string, receipt: string, notes: Record<string, string>) {
  const r = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${KEY_ID()}:${KEY_SECRET()}`).toString("base64"),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ amount: amountPaise, currency, receipt, notes }),
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(j?.error?.description || "Razorpay error");
  return j;
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function verifySignature(orderId: string, paymentId: string, signature: string) {
  const expected = createHmac("sha256", KEY_SECRET()).update(`${orderId}|${paymentId}`).digest("hex");
  return safeEqual(expected, String(signature || ""));
}

export function verifyWebhook(rawBody: Buffer | undefined, signature: string) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !rawBody) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqual(expected, signature);
}
