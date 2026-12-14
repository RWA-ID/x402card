// Paid endpoints over x402 (protocol v2), settled in USDC on Base.
//
// A request without payment gets 402 with the price in PAYMENT-REQUIRED. The
// client retries with PAYMENT-SIGNATURE (or v1's X-PAYMENT): we ask the
// facilitator to verify it, do the work, then settle, and return the receipt
// in PAYMENT-RESPONSE. A failed settle returns 402 and no result.
//
// Off unless the deployment sets X402_PAY_TO (the payout wallet on Base) and
// X402_FACILITATOR_URL. X402_FACILITATOR_AUTH, if set, is sent as the
// Authorization header to the facilitator.
import { getAddress, isAddress } from "viem";

export const BASE = "eip155:8453";
/** Circle's USDC on Base; its EIP-712 domain is { name: "USD Coin", version: "2" }. */
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

export interface X402Config {
  payTo: string;
  facilitatorUrl: string;
  facilitatorAuth?: string;
}

export interface Priced {
  /** USDC, 6 decimals: "1000" = $0.001. */
  amount: string;
  description: string;
}

/** What each paid endpoint costs. Small on purpose: these are per-check fees. */
export const PRICES: Record<string, Priced> = {
  "payee-check": { amount: "2000", description: "Check that a checkout origin and payout address belong to an ENS-named merchant (x402 payee-name)" },
  "tap-verify": { amount: "1000", description: "Verify a Visa Trusted Agent Protocol signature on an agent's request, with replay protection" },
  "policy-check": { amount: "1000", description: "Would this payment pass an X Card card's public policy?" },
};

export function x402Config(env: { X402_PAY_TO?: string; X402_FACILITATOR_URL?: string; X402_FACILITATOR_AUTH?: string }): X402Config | null {
  if (!env.X402_PAY_TO || !isAddress(env.X402_PAY_TO) || !env.X402_FACILITATOR_URL) return null;
  return { payTo: getAddress(env.X402_PAY_TO), facilitatorUrl: env.X402_FACILITATOR_URL.replace(/\/+$/, ""), facilitatorAuth: env.X402_FACILITATOR_AUTH };
}

export function requirements(cfg: X402Config, price: Priced) {
  return {
    scheme: "exact",
    network: BASE,
    amount: price.amount,
    asset: USDC_BASE,
    payTo: cfg.payTo,
    maxTimeoutSeconds: 120,
    extra: { name: "USD Coin", version: "2" },
  };
}

const enc = (v: unknown) => btoa(JSON.stringify(v));

/**
 * Runs work() only for a request that paid. work's Response is returned with
 * the settlement receipt; a work() that throws or returns a non-2xx isn't settled,
 * so the client isn't charged for an error.
 */
export async function paid(req: Request, cfg: X402Config, price: Priced, cors: Record<string, string>, work: () => Promise<Response>): Promise<Response> {
  const reqs = requirements(cfg, price);
  const paymentRequired = (error?: string) => {
    const body = { x402Version: 2, ...(error ? { error } : {}), resource: { url: req.url, description: price.description, mimeType: "application/json" }, accepts: [reqs] };
    return new Response(JSON.stringify(body), {
      status: 402,
      headers: { "Content-Type": "application/json", "PAYMENT-REQUIRED": enc(body), "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE", ...cors },
    });
  };
  const header = req.headers.get("PAYMENT-SIGNATURE") ?? req.headers.get("X-PAYMENT");
  if (!header) return paymentRequired();
  let paymentPayload: unknown;
  try {
    paymentPayload = JSON.parse(atob(header));
  } catch {
    return paymentRequired("payment header isn't base64 JSON");
  }
  const call = async (path: "verify" | "settle") => {
    const r = await fetch(`${cfg.facilitatorUrl}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(cfg.facilitatorAuth ? { Authorization: cfg.facilitatorAuth } : {}) },
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: reqs }),
      signal: AbortSignal.timeout(15000),
    });
    return (await r.json().catch(() => ({}))) as Record<string, unknown>;
  };

  const v = await call("verify").catch(() => null);
  if (!v) return paymentRequired("facilitator unavailable, nothing was charged");
  if (v.isValid !== true) return paymentRequired(String(v.invalidReason ?? "payment not valid"));

  const res = await work();
  if (!res.ok) return res;
  const s = await call("settle").catch(() => null);
  if (!s || s.success !== true) return paymentRequired(String(s?.errorReason ?? "settlement failed, nothing was charged"));
  const out = new Response(res.body, res);
  out.headers.set("PAYMENT-RESPONSE", enc(s));
  out.headers.set("Access-Control-Expose-Headers", "PAYMENT-REQUIRED, PAYMENT-RESPONSE");
  return out;
}
