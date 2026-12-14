import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { verifyTypedData } from "viem";
import { XCard, XCardError, DEFAULT_API_URL, XCARD_PAY_TO, USDC_BASE, encodeHeader, decodeHeader, verifyWebhook, parseWebhook } from "./index.ts";

// A throwaway test key (Hardhat's well-known account #0): never holds funds.
const signer = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");

type Seen = { url: string; method: string; headers: Record<string, string>; body?: string };
function fakeFetch(reply: (s: Seen, n: number) => Response) {
  const seen: Seen[] = [];
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const s: Seen = { url: String(input), method: init.method ?? "GET", headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])), body: init.body as string | undefined };
    seen.push(s);
    return reply(s, seen.length);
  }) as typeof fetch;
  return { f, seen };
}
const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json", ...headers } });

const terms = (over: Record<string, unknown> = {}) => ({
  scheme: "exact", network: "eip155:8453", asset: USDC_BASE, amount: "5000", payTo: XCARD_PAY_TO, maxTimeoutSeconds: 120, extra: { name: "USD Coin", version: "2" }, ...over,
});
const challenge = (t = terms()) => json({ error: "payment required" }, 402, {
  "PAYMENT-REQUIRED": encodeHeader({ x402Version: 2, resource: { url: "https://api.x-card.dev/v1/x402/policy-check", serviceName: "X Card — paid" }, accepts: [t], extensions: { bazaar: { info: {} } } }),
});

test("defaults to the public API and strips a trailing slash", () => {
  assert.equal(new XCard().apiUrl, DEFAULT_API_URL);
  assert.equal(new XCard({ apiUrl: "http://localhost:8787/" }).apiUrl, "http://localhost:8787");
});

test("never exposes the token", () => {
  const x = new XCard({ token: "x4c_secret" });
  assert.equal(x.authenticated, true);
  assert.ok(!JSON.stringify(x).includes("x4c_secret"));
});

test("sends the bearer token, JSON body, query and encoded path segments", async () => {
  const { f, seen } = fakeFetch(() => json({ ok: true }));
  const x = new XCard({ token: "xk_test", fetch: f });
  await x.cards.pay("agent 1.acme.xcard.eth", { amount: 12.5, currency: "USD", mcc: "5734", merchant: "Shop" });
  await x.programs.walletMessage("acme", "0xabc");
  assert.equal(seen[0].url, "https://api.x-card.dev/v1/cards/agent%201.acme.xcard.eth/pay");
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].headers.authorization, "Bearer xk_test");
  assert.equal(seen[0].headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(seen[0].body!), { amount: 12.5, currency: "USD", mcc: "5734", merchant: "Shop" });
  assert.equal(seen[1].url, "https://api.x-card.dev/v1/programs/acme/wallet-message?address=0xabc");
  assert.equal(seen[1].body, undefined);
});

test("API errors become XCardError with the API's code", async () => {
  const { f } = fakeFetch(() => json({ error: { code: "forbidden", message: "needs cards:write" } }, 403));
  const err = await new XCard({ token: "xk_t", fetch: f }).cards.freeze("a.acme.xcard.eth").catch((e) => e);
  assert.ok(err instanceof XCardError);
  assert.equal(err.status, 403);
  assert.equal(err.code, "forbidden");
  assert.equal(err.message, "needs cards:write");
});

test("headers are UTF-8 base64 both ways", () => {
  const v = { s: "X Card — paid ✓" };
  assert.deepEqual(decodeHeader(encodeHeader(v)), v);
});

test("paid call: checks the terms, signs an EIP-3009 authorization the payer can be recovered from, returns the receipt", async () => {
  const { f, seen } = fakeFetch((s, n) => n === 1
    ? challenge()
    : json({ ok: true }, 200, { "PAYMENT-RESPONSE": encodeHeader({ success: true, transaction: "0xabc", network: "eip155:8453", payer: signer.address }) }));
  const x = new XCard({ token: "xk_never_sent", signer, fetch: f });
  const r = await x.paid.policyCheck({ name: "researcher.xcard.eth", amount: 12.5, currency: "USD", mcc: "5734" });
  assert.deepEqual(r.result, { ok: true });
  assert.equal(r.amount, 5000n);
  assert.equal(r.receipt?.transaction, "0xabc");
  assert.equal(seen.length, 2);
  assert.equal(seen[0].headers.authorization, undefined, "paid calls never send the API token");
  assert.equal(seen[1].body, seen[0].body, "same request, now with the payment");
  const p = decodeHeader<any>(seen[1].headers["payment-signature"]);
  assert.equal(p.x402Version, 2);
  assert.equal(p.accepted.payTo, XCARD_PAY_TO);
  assert.deepEqual(p.extensions, { bazaar: { info: {} } });
  const a = p.payload.authorization;
  assert.equal(a.from, signer.address);
  assert.equal(a.to, XCARD_PAY_TO);
  assert.equal(a.value, "5000");
  assert.ok(Number(a.validBefore) > Date.now() / 1000);
  const valid = await verifyTypedData({
    address: signer.address,
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC_BASE },
    types: { TransferWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
    ] },
    primaryType: "TransferWithAuthorization",
    message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) },
    signature: p.payload.signature,
  });
  assert.ok(valid, "USDC would accept this signature from the payer");
});

test("paid call: refuses other recipients, other assets and prices over the cap without signing", async () => {
  const cases = [
    [terms({ payTo: "0x000000000000000000000000000000000000dEaD" }), "unexpected_terms"],
    [terms({ asset: "0x0000000000000000000000000000000000000001" }), "unexpected_terms"],
    [terms({ network: "eip155:1" }), "unexpected_terms"],
    [terms({ amount: "5001" }), "over_max_amount"],
  ] as const;
  for (const [t, code] of cases) {
    let signed = 0;
    const spy = { address: signer.address, signTypedData: async (a: any) => { signed++; return signer.signTypedData(a); } };
    const { f, seen } = fakeFetch(() => challenge(t as any));
    const err = await new XCard({ signer: spy, fetch: f }).paid.policyCheck({ name: "r.xcard.eth", amount: 1, currency: "USD", mcc: "5734" }).catch((e) => e);
    assert.equal(err.code, code);
    assert.equal(signed, 0, "nothing signed");
    assert.equal(seen.length, 1, "nothing sent with a payment");
  }
});

test("paid call: card terms are capped by term, and confirm() can stop it", async () => {
  const { f } = fakeFetch(() => challenge(terms({ amount: "1750000" })));
  const x = new XCard({ signer, fetch: f });
  const over = await x.paid.renewCard("a.acme.xcard.eth", 3).catch((e) => e);
  assert.equal(over.code, "over_max_amount", "a 6-month price is refused for a 3-month renewal");
  let shown: any;
  const no = await x.paid.renewCard("a.acme.xcard.eth", 6, { confirm: (t) => { shown = t; return false; } }).catch((e) => e);
  assert.equal(no.code, "declined");
  assert.equal(shown.amount, "1750000");
});

test("paid call: a failure after settlement carries the receipt", async () => {
  const { f } = fakeFetch((_s, n) => n === 1 ? challenge() : json({ error: { code: "internal", message: "boom" } }, 500, { "PAYMENT-RESPONSE": encodeHeader({ success: true, transaction: "0xdef" }) }));
  const err = await new XCard({ signer, fetch: f }).paid.policyCheck({ name: "r.xcard.eth", amount: 1, currency: "USD", mcc: "5734" }).catch((e) => e);
  assert.equal(err.status, 500);
  assert.equal((err.receipt as any).transaction, "0xdef");
});

test("paid call without a signer is refused before any request", async () => {
  const { f, seen } = fakeFetch(() => challenge());
  const err = await new XCard({ fetch: f }).paid.payeeCheck({ name: "shop.xcard.eth", origin: "https://shop.example" }).catch((e) => e);
  assert.equal(err.code, "no_signer");
  assert.equal(seen.length, 0);
});

test("webhooks: X Card's signature verifies; a changed body, old timestamp or other secret doesn't", async () => {
  const secret = "whsec_test";
  const body = JSON.stringify({ type: "card.created", card: "agent-7.acme.xcard.eth", at: "2026-12-14T00:00:00.000Z" });
  const t = 1_800_000_000;
  // Signed the way the Worker signs (src/programs.ts notify).
  const sig = `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  const now = t * 1000 + 10_000;
  assert.equal(await verifyWebhook({ secret, signature: sig, body, now }), true);
  assert.equal(await verifyWebhook({ secret, signature: sig, body: body.replace("agent-7", "agent-8"), now }), false);
  assert.equal(await verifyWebhook({ secret, signature: sig, body, now: now + 600_000 }), false);
  assert.equal(await verifyWebhook({ secret: "other", signature: sig, body, now }), false);
  assert.equal(await verifyWebhook({ secret, signature: null, body, now }), false);
  assert.equal(await verifyWebhook({ secret, signature: "t=abc,v1=zz", body, now }), false);
  assert.equal((await parseWebhook({ secret, signature: sig, body, now })).card, "agent-7.acme.xcard.eth");
  await assert.rejects(parseWebhook({ secret: "other", signature: sig, body, now }));
});
