// Paid endpoints over x402 (protocol v2), settled in USDC on Base.
//
// A request without payment gets 402 with the price in PAYMENT-REQUIRED. The
// client retries with PAYMENT-SIGNATURE (or v1's X-PAYMENT): we ask the
// facilitator to verify it, do the work, then settle, and return the receipt
// in PAYMENT-RESPONSE. A failed settle returns 402 and no result.
//
// Off unless the deployment sets X402_PAY_TO (the payout wallet on Base) and a
// facilitator: Coinbase's (X402_CDP_KEY_ID + the CDP_API_KEY_SECRET secret; a
// fresh JWT per call, see cdp.ts) or any other at X402_FACILITATOR_URL, with
// X402_FACILITATOR_AUTH sent as its Authorization header if set.
import { getAddress, isAddress } from "viem";
import { CDP_FACILITATOR_URL, cdpSigner } from "./cdp.ts";

export const BASE = "eip155:8453";
/** Circle's USDC on Base; its EIP-712 domain is { name: "USD Coin", version: "2" }. */
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

export interface X402Config {
  payTo: string;
  facilitatorUrl: string;
  /** The Authorization header for one facilitator call. */
  auth?: (method: string, url: string) => Promise<string>;
}

export interface Priced {
  /** USDC, 6 decimals: "1000" = $0.001. */
  amount: string;
  /** One line, for catalogs and the 402. */
  description: string;
  /** JSON Schema of the request body. */
  input: Record<string, unknown>;
  /** A request body that works, for catalogs and probes. */
  example: Record<string, unknown>;
  /** JSON Schema of the 200 body. */
  output: Record<string, unknown>;
  outputExample: Record<string, unknown>;
  /** A parameterized route: catalogs list every concrete URL under routeTemplate (bazaar.md, "Dynamic Routes"). */
  route?: { template: string; params: Record<string, string> };
}

const verdict = (extra: Record<string, unknown> = {}) => ({
  type: "object",
  properties: { ok: { type: "boolean" }, code: { type: "string", description: "Why not, when ok is false" }, reason: { type: "string" }, ...extra },
  required: ["ok"],
});

/** What each paid endpoint costs and takes. Per-check fees, above the facilitator's $0.001 settlement fee. */
export const PRICES: Record<string, Priced> = {
  "payee-check": {
    amount: "10000",
    description: "Check that a checkout origin and payout address belong to an ENS-named merchant (x402 payee-name)",
    input: {
      type: "object",
      properties: {
        name: { type: "string", description: "The merchant's ENS name", minLength: 3 },
        origin: { type: "string", description: "The checkout origin the agent is on, https://…" },
        network: { type: "string", description: "CAIP-2 network of pay_to, e.g. eip155:8453; with pay_to" },
        pay_to: { type: "string", description: "The address the checkout asks to be paid; with network" },
      },
      required: ["name", "origin"],
    },
    example: { name: "shop.xcard.eth", origin: "https://api.x-card.dev" },
    output: {
      type: "object",
      properties: {
        verdict: { description: "true, false or \"inconclusive\"", oneOf: [{ type: "boolean" }, { type: "string", const: "inconclusive" }] },
        reason: { type: "string", description: "payee-bound, origin-not-listed, payto-not-listed, name-expired, no-records, …" },
        origin_verified: { type: "boolean", description: "The origin is listed by the name (also true when only the origin was asked and it passed)" },
        name: { type: "string" },
        origin: { type: "string" },
        detail: { type: "object", properties: { field: { type: "string" }, expected: { type: "string" }, got: { type: "string" } } },
        checked_at: { type: "string" },
      },
      required: ["verdict", "reason", "origin_verified"],
    },
    outputExample: { verdict: false, reason: "payto-not-listed", origin_verified: true, name: "shop.xcard.eth", origin: "https://api.x-card.dev", accepts_index: 0, checked_at: "2026-12-14T18:00:00.000Z" },
  },
  "tap-verify": {
    amount: "5000",
    description: "Verify a Visa Trusted Agent Protocol signature on an agent's request, with replay protection",
    input: {
      type: "object",
      properties: {
        url: { type: "string", description: "The URL the agent requested, https://…" },
        method: { type: "string", description: "Its HTTP method; GET if left out" },
        headers: { type: "object", additionalProperties: { type: "string" }, description: "Its headers, including signature-input and signature" },
      },
      required: ["url", "headers"],
    },
    example: { url: "https://shop.example/product/1", method: "GET", headers: { "signature-input": "sig2=(\"@authority\" \"@path\");created=1765700000;expires=1765700480;keyid=\"key-1\";alg=\"ed25519\";nonce=\"n1\";tag=\"agent-browser-auth\"", signature: "sig2=:AAAA:" } },
    output: verdict({ tag: { type: "string" }, keyid: { type: "string" }, nonce: { type: "string" }, created: { type: "number" }, expires: { type: "number" } }),
    outputExample: { ok: true, tag: "agent-browser-auth", keyid: "key-1", nonce: "n1", created: 1765700000, expires: 1765700480 },
  },
  "policy-check": {
    amount: "5000",
    description: "Would this payment pass an X Card card's public policy?",
    input: {
      type: "object",
      properties: {
        name: { type: "string", description: "The card's ENS name, e.g. researcher.xcard.eth" },
        amount: { type: "number", exclusiveMinimum: 0 },
        currency: { type: "string", description: "ISO 4217, e.g. USD" },
        mcc: { type: "string", description: "4-digit merchant category code" },
      },
      required: ["name", "amount", "currency", "mcc"],
    },
    example: { name: "researcher.xcard.eth", amount: 12.5, currency: "USD", mcc: "5734" },
    output: verdict({ name: { type: "string" } }),
    outputExample: { name: "researcher.xcard.eth", ok: true },
  },
};

/** The Bazaar extension (x402 extensions/bazaar.md) for a POST endpoint. */
export function bazaar(price: Priced) {
  return {
    info: {
      input: { type: "http", method: "POST", bodyType: "json", body: price.example, ...(price.route ? { pathParams: price.route.params } : {}) },
      output: { type: "json", example: price.outputExample },
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: {
            type: { type: "string", const: "http" },
            method: { type: "string", enum: ["POST"] },
            bodyType: { type: "string", enum: ["json"] },
            body: price.input,
            ...(price.route ? { pathParams: { type: "object", additionalProperties: { type: "string" } } } : {}),
          },
          required: ["type", "method", "bodyType", "body"],
          additionalProperties: false,
        },
        output: { type: "object", properties: { type: { type: "string" }, example: price.output }, required: ["type"] },
      },
      required: ["input"],
    },
    ...(price.route ? { routeTemplate: price.route.template } : {}),
  };
}

/** Service metadata on the 402's resource (bazaar.md, "Service Metadata"). */
export const SERVICE = { serviceName: "X Card", tags: ["payments", "ens", "agents", "cards", "verification"], iconUrl: "https://x-card.dev/brand/app-icon-180.png" };

export function x402Config(env: { X402_PAY_TO?: string; X402_FACILITATOR_URL?: string; X402_FACILITATOR_AUTH?: string; X402_CDP_KEY_ID?: string; CDP_API_KEY_SECRET?: string }): X402Config | null {
  if (!env.X402_PAY_TO || !isAddress(env.X402_PAY_TO)) return null;
  const payTo = getAddress(env.X402_PAY_TO);
  if (env.X402_CDP_KEY_ID && env.CDP_API_KEY_SECRET) {
    return { payTo, facilitatorUrl: (env.X402_FACILITATOR_URL || CDP_FACILITATOR_URL).replace(/\/+$/, ""), auth: cdpSigner(env.X402_CDP_KEY_ID, env.CDP_API_KEY_SECRET) };
  }
  if (!env.X402_FACILITATOR_URL) return null;
  const fixed = env.X402_FACILITATOR_AUTH;
  return { payTo, facilitatorUrl: env.X402_FACILITATOR_URL.replace(/\/+$/, ""), ...(fixed ? { auth: async () => fixed } : {}) };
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

/** Base64 of the UTF-8 JSON (btoa alone throws on anything past Latin-1). */
const enc = (v: unknown) => {
  const bytes = new TextEncoder().encode(JSON.stringify(v));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

/**
 * Runs work() only for a request that paid. work's Response is returned with
 * the settlement receipt; a work() that throws or returns a non-2xx isn't settled,
 * so the client isn't charged for an error.
 */
/** The facilitator's verify answer: payer is the wallet that signed the payment. */
export interface Verified {
  isValid: true;
  payer?: string;
}

export interface PaidOptions {
  /**
   * Settle before work, for work that can't be undone (issuing a card). precheck runs after
   * verify and before settle: a Response from it is returned and nothing is charged.
   * A work() that fails after settling is recorded via owed() for a refund.
   */
  settleFirst?: {
    precheck(v: Verified): Promise<Response | null>;
    owed(receipt: Record<string, unknown>, v: Verified, why: string): Promise<void>;
  };
}

export async function paid(req: Request, cfg: X402Config, price: Priced, cors: Record<string, string>, work: (v: Verified) => Promise<Response>, opts: PaidOptions = {}): Promise<Response> {
  const reqs = requirements(cfg, price);
  const paymentRequired = (error?: string) => {
    const body = {
      x402Version: 2,
      error: error ?? "Payment required",
      resource: { url: req.url.split("?")[0], description: price.description, mimeType: "application/json", ...SERVICE },
      accepts: [reqs],
      extensions: { bazaar: bazaar(price) },
    };
    return new Response(JSON.stringify(body), {
      status: 402,
      headers: { "Content-Type": "application/json", "PAYMENT-REQUIRED": enc(body), "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE", ...cors },
    });
  };
  const header = req.headers.get("PAYMENT-SIGNATURE") ?? req.headers.get("X-PAYMENT");
  if (!header) return paymentRequired();
  let paymentPayload: unknown;
  try {
    paymentPayload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(header), (c) => c.charCodeAt(0))));
  } catch {
    return paymentRequired("payment header isn't base64 JSON");
  }
  const call = async (path: "verify" | "settle") => {
    const url = `${cfg.facilitatorUrl}/${path}`;
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...(cfg.auth ? { Authorization: await cfg.auth("POST", url) } : {}) },
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: reqs }),
      signal: AbortSignal.timeout(15000),
    });
    return (await r.json().catch(() => ({}))) as Record<string, unknown>;
  };

  const v = await call("verify").catch(() => null);
  if (!v) return paymentRequired("facilitator unavailable, nothing was charged");
  if (v.isValid !== true) return paymentRequired(String(v.invalidReason ?? "payment not valid"));

  const verified = v as unknown as Verified;
  const receipted = (res: Response, s: Record<string, unknown>) => {
    const out = new Response(res.body, res);
    out.headers.set("PAYMENT-RESPONSE", enc(s));
    out.headers.set("Access-Control-Expose-Headers", "PAYMENT-REQUIRED, PAYMENT-RESPONSE");
    return out;
  };
  if (opts.settleFirst) {
    const stop = await opts.settleFirst.precheck(verified);
    if (stop) return stop;
    const s = await call("settle").catch(() => null);
    if (!s || s.success !== true) return paymentRequired(String(s?.errorReason ?? "settlement failed, nothing was charged"));
    let res: Response;
    try {
      res = await work(verified);
    } catch (e) {
      res = new Response(JSON.stringify({ error: { code: "internal", message: "paid, but the work failed: the payment is recorded for a refund; write to hello@x-card.dev with this receipt" } }), { status: 500, headers: { "Content-Type": "application/json", ...cors } });
      await opts.settleFirst.owed(s, verified, e instanceof Error ? e.message : String(e)).catch(() => undefined);
      return receipted(res, s);
    }
    if (!res.ok) await opts.settleFirst.owed(s, verified, `work returned ${res.status}`).catch(() => undefined);
    return receipted(res, s);
  }

  const res = await work(verified);
  if (!res.ok) return res;
  const s = await call("settle").catch(() => null);
  if (!s || s.success !== true) return paymentRequired(String(s?.errorReason ?? "settlement failed, nothing was charged"));
  return receipted(res, s);
}
