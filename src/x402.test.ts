// Paid endpoints: 402 with Base USDC terms, verify -> work -> settle, nothing
// charged for bad input, failed work or a failed settle.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "./index.ts";
import { MemoryKV } from "./testing.ts";
import { USDC_BASE } from "./x402.ts";

const SAFE = "0x5A578eDdD28Bac066464BB2462ff052a65103602";
const kv = new MemoryKV();
const base = {
  KV: kv.asKV(),
  ISSUER: "fake",
  MCP_ADMIN_TOKEN: "admin-token",
  APPROVAL_SECRET: "s",
  GATEWAY_SIGNER_KEY: "0x" + "11".repeat(32),
  APPROVAL_URL: "https://x-card.dev/approve#{id}",
};
const env = { ...base, X402_PAY_TO: SAFE, X402_FACILITATOR_URL: "https://fac.test/x402/", X402_FACILITATOR_AUTH: "Bearer fac-key" } as unknown as Env;

let verdict = { isValid: true, payer: "0xpayer" } as Record<string, unknown>;
let settle = { success: true, transaction: "0xtx", network: "eip155:8453" } as Record<string, unknown>;
const calls: { path: string; body: any; auth: string | null }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://fac.test/x402/")) {
    const path = url.slice("https://fac.test/x402/".length);
    calls.push({ path, body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("Authorization") });
    return Response.json(path === "verify" ? verdict : settle);
  }
  return realFetch(input, init);
}) as typeof fetch;

const payment = btoa(JSON.stringify({ x402Version: 2, payload: { signature: "0xsig" } }));
const call = async (path: string, body: unknown, headers: Record<string, string> = {}, e: Env = env) => {
  const r = await worker.fetch(new Request("https://w" + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }), e);
  return { status: r.status, headers: r.headers, body: (await r.json().catch(() => ({}))) as any };
};

await kv.put("rec:pc.xcard.eth", JSON.stringify({ "card.limit.tx": "25", "card.limit.monthly": "250", "card.currencies": "USD", "card.mcc.allow": "5734", "card.status": "active", "card.approver": "a@b.com" }));
await kv.put("card:pc.xcard.eth", JSON.stringify({ cardholderId: "h", cardId: "c", createdAt: 1 }));

test("x402: prices are public; unpaid gets 402 with USDC-on-Base terms to the Safe", async () => {
  const list = await worker.fetch(new Request("https://w/v1/x402"), env);
  const l = (await list.json()) as any;
  assert.equal(l.enabled, true);
  assert.equal(l.endpoints["POST /v1/x402/policy-check"].usdc, 0.005);

  const r = await call("/v1/x402/policy-check", { name: "pc.xcard.eth", amount: 10, currency: "USD", mcc: "5734" });
  assert.equal(r.status, 402);
  const pr = JSON.parse(atob(r.headers.get("PAYMENT-REQUIRED")!));
  assert.equal(pr.x402Version, 2);
  assert.deepEqual(pr.accepts[0], {
    scheme: "exact", network: "eip155:8453", amount: "5000", asset: USDC_BASE, payTo: SAFE, maxTimeoutSeconds: 120, extra: { name: "USD Coin", version: "2" },
  });
  assert.equal(calls.length, 0);
});

test("x402: bad input is refused before any payment", async () => {
  const before = calls.length;
  const r = await call("/v1/x402/policy-check", { name: "pc.xcard.eth", amount: -1, currency: "USD", mcc: "5734" }, { "PAYMENT-SIGNATURE": payment });
  assert.equal(r.status, 400);
  assert.equal((await call("/v1/x402/payee-check", { name: "acme.eth", origin: "https://acme.com", pay_to: "0x" + "1".repeat(40) }, { "PAYMENT-SIGNATURE": payment })).status, 400, "pay_to without network");
  assert.equal(calls.length, before, "no facilitator call");
});

test("x402: paid -> verified, worked, settled, receipt returned", async () => {
  calls.length = 0;
  verdict = { isValid: true, payer: "0xpayer" };
  settle = { success: true, transaction: "0xtx", network: "eip155:8453" };
  const ok = await call("/v1/x402/policy-check", { name: "pc.xcard.eth", amount: 10, currency: "USD", mcc: "5734" }, { "PAYMENT-SIGNATURE": payment });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(JSON.parse(atob(ok.headers.get("PAYMENT-RESPONSE")!)).transaction, "0xtx");
  assert.deepEqual(calls.map((c) => c.path), ["verify", "settle"]);
  assert.equal(calls[0].auth, "Bearer fac-key");
  assert.equal(calls[1].auth, "Bearer fac-key");
  assert.equal(calls[0].body.paymentRequirements.payTo, SAFE);
  assert.deepEqual(calls[0].body.paymentPayload, { x402Version: 2, payload: { signature: "0xsig" } });

  const over = await call("/v1/x402/policy-check", { name: "pc.xcard.eth", amount: 100, currency: "USD", mcc: "5734" }, { "X-PAYMENT": payment });
  assert.equal(over.status, 200, "the v1 header works too");
  assert.equal(over.body.ok, false);
});

test("x402: an invalid payment or a failed settle returns 402 and no result", async () => {
  calls.length = 0;
  verdict = { isValid: false, invalidReason: "insufficient_funds" };
  const bad = await call("/v1/x402/policy-check", { name: "pc.xcard.eth", amount: 10, currency: "USD", mcc: "5734" }, { "PAYMENT-SIGNATURE": payment });
  assert.equal(bad.status, 402);
  assert.equal(bad.body.error, "insufficient_funds");
  assert.deepEqual(calls.map((c) => c.path), ["verify"], "never settled");

  verdict = { isValid: true };
  settle = { success: false, errorReason: "nonce_used" };
  const unsettled = await call("/v1/x402/policy-check", { name: "pc.xcard.eth", amount: 10, currency: "USD", mcc: "5734" }, { "PAYMENT-SIGNATURE": payment });
  assert.equal(unsettled.status, 402);
  assert.equal(unsettled.body.ok, undefined, "the result isn't given away");
});

test("x402: off without a facilitator", async () => {
  const off = await call("/v1/x402/policy-check", { name: "pc.xcard.eth", amount: 10, currency: "USD", mcc: "5734" }, {}, base as unknown as Env);
  assert.equal(off.status, 503);
});

test("x402: Coinbase's facilitator gets a fresh EdDSA JWT per call, scoped to the URI", async () => {
  const { x402Config } = await import("./x402.ts");
  const { generateKeyPairSync } = await import("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "jwk" }).d!;
  const pub = publicKey.export({ format: "jwk" }).x!;
  const raw = Buffer.concat([Buffer.from(seed, "base64url"), Buffer.from(pub, "base64url")]);
  const cfg = x402Config({ X402_PAY_TO: SAFE, X402_CDP_KEY_ID: "kid-1", CDP_API_KEY_SECRET: raw.toString("base64") })!;
  assert.equal(cfg.facilitatorUrl, "https://api.cdp.coinbase.com/platform/v2/x402");
  const a = (await cfg.auth!("POST", cfg.facilitatorUrl + "/verify")).slice(7);
  const b = (await cfg.auth!("POST", cfg.facilitatorUrl + "/verify")).slice(7);
  assert.notEqual(a, b, "a new nonce each time");
  const [h, p, sig] = a.split(".");
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  assert.equal(header.alg, "EdDSA");
  assert.equal(header.kid, "kid-1");
  assert.deepEqual([claims.sub, claims.iss, claims.aud[0], claims.uri], ["kid-1", "cdp", "cdp_service", "POST api.cdp.coinbase.com/platform/v2/x402/verify"]);
  assert.equal(claims.exp - claims.nbf, 120);
  const { verify } = await import("node:crypto");
  assert.ok(verify(null, Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig, "base64url")), "signed by the key");
});

test("x402scan: a bare probe (no body, no payment) gets the 402 with a Bazaar input description", async () => {
  const before = calls.length;
  for (const k of ["payee-check", "tap-verify", "policy-check"]) {
    const r = await worker.fetch(new Request(`https://w/v1/x402/${k}`, { method: "POST" }), env);
    assert.equal(r.status, 402, k);
    const body = (await r.json()) as any;
    const header = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(r.headers.get("PAYMENT-REQUIRED")!), (c) => c.charCodeAt(0))));
    assert.deepEqual(body, header, "body and header agree (UTF-8)");
    assert.equal(body.resource.url, `https://w/v1/x402/${k}`);
    assert.equal(body.resource.serviceName, "X Card");
    assert.match(body.accepts[0].amount, /^\d+$/, "atomic units");
    const bz = body.extensions.bazaar;
    assert.deepEqual([bz.info.input.type, bz.info.input.method, bz.info.input.bodyType], ["http", "POST", "json"]);
    assert.ok(Object.keys(bz.info.input.body).length > 0, "an example body");
    const bodySchema = bz.schema.properties.input.properties.body;
    for (const req of bodySchema.required) assert.ok(req in bz.info.input.body, `${k}: example has ${req}`);
  }
  assert.equal(calls.length, before, "no facilitator call for an unpaid probe");
});

test("x402scan: /openapi.json declares each paid route with x-payment-info, a 402 and schemas; nothing else is unclassified", async () => {
  const r = await worker.fetch(new Request("https://w/openapi.json"), env);
  assert.equal(r.status, 200);
  const doc = (await r.json()) as any;
  assert.ok(doc.info.title && doc.info.version && doc.info["x-guidance"]);
  assert.equal(doc.info.contact.email, "hello@x-card.dev");
  const prices: Record<string, string> = { "payee-check": "0.010000", "tap-verify": "0.005000", "policy-check": "0.005000" };
  for (const [k, amount] of Object.entries(prices)) {
    const op = doc.paths[`/v1/x402/${k}`].post;
    assert.deepEqual(op["x-payment-info"], { price: { mode: "fixed", currency: "USD", amount }, protocols: [{ x402: {} }] });
    assert.ok(op.responses["402"]);
    assert.ok(op.requestBody.content["application/json"].schema.properties);
    assert.ok(op.responses["200"].content["application/json"].schema.properties);
  }
  // Mirrors @agentcash/discovery's inferAuthMode: every operation must be paid, public or apiKey.
  const schemes = doc.components.securitySchemes;
  for (const [path, ops] of Object.entries<any>(doc.paths)) {
    for (const [m, op] of Object.entries<any>(ops)) {
      const sec = op.security ?? doc.security ?? [];
      const apiKey = sec.some((req: object) => Object.keys(req).some((n) => schemes[n]?.type === "apiKey"));
      const mode = op["x-payment-info"] ? (apiKey ? "apiKey+paid" : "paid") : Array.isArray(op.security) && op.security.length === 0 ? "unprotected" : apiKey ? "apiKey" : undefined;
      assert.ok(mode && mode !== "apiKey+paid", `${m.toUpperCase()} ${path} classifies as ${mode}`);
      if (path.startsWith("/v1/x402/") && m === "post") assert.equal(mode, "paid", path);
    }
  }
});
