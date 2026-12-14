// Card programs: an issuer proves its domain, registers the wallets it pays from,
// then pays per card term over x402. Settled before the card is made; a wrong payer,
// a taken name or a failed settle charges nothing. Terms remind, freeze, lapse, release.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import worker, { service, type Env } from "./index.ts";
import { GRACE_MS, HOLD_MS, Programs, walletMessage, type Program, type ProgramTerm } from "./programs.ts";
import type { Probe } from "./merchants.ts";
import { Store } from "./store.ts";
import { MemoryKV } from "./testing.ts";

const SAFE = "0x5A578eDdD28Bac066464BB2462ff052a65103602";
const payer = privateKeyToAccount(("0x" + "42".repeat(32)) as `0x${string}`);
const stranger = privateKeyToAccount(("0x" + "43".repeat(32)) as `0x${string}`);
const DAY = 86400_000;

function setup() {
  const kv = new MemoryKV();
  const store = new Store(kv.asKV());
  const env = {
    KV: kv.asKV(),
    ISSUER: "fake",
    MCP_ADMIN_TOKEN: "admin-token",
    APPROVAL_SECRET: "s",
    GATEWAY_SIGNER_KEY: "0x" + "11".repeat(32),
    APPROVAL_URL: "https://x-card.dev/approve#{id}",
    X402_PAY_TO: SAFE,
    X402_FACILITATOR_URL: "https://fac.test/x402",
  } as unknown as Env;
  const dns = new Map<string, string[]>();
  const probe: Probe = { txt: async (n) => dns.get(n) ?? [], wellKnown: async () => null };
  hooks.length = 0;
  let now = 1_800_000_000_000;
  const progs: Programs = new Programs({
    store,
    probe,
    svc: () => service(env, store),
    slugFree: async () => true,
    verifySignature: (_n, address, message, signature) => verifyMessage({ address, message, signature }),
    mintAgentToken: async () => "x4c_test",
    now: () => now,
  });
  return { kv, store, env, dns, progs, hooks, advance: (ms: number) => (now += ms), now: () => now };
}

/** A registered program, as verify + addWallet leave it. */
async function seedProgram(kv: MemoryKV, wallets: string[] = [payer.address]) {
  const p: Program = { slug: "acme", domain: "acme.com", email: "ops@acme.com", token: "t", wallets, createdAt: 1 };
  await kv.put("program:acme", JSON.stringify(p));
  await kv.put("pdomain:acme.com", JSON.stringify("acme"));
}

// Webhooks, caught at the network like any POST the Worker sends.
const hooks: { url: string; body: string; sig: string }[] = [];
// The facilitator: verify says who paid, settle can be made to fail.
let verifyPayer: string = payer.address;
let settleOk = true;
const fac: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://fac.test/x402/")) {
    const path = url.slice("https://fac.test/x402/".length);
    fac.push(path);
    if (path === "verify") return Response.json({ isValid: true, payer: verifyPayer });
    return Response.json(settleOk ? { success: true, transaction: "0xtx" + fac.length, network: "eip155:8453" } : { success: false, errorReason: "insufficient_funds" });
  }
  if (url.startsWith("https://acme.com/hooks")) {
    hooks.push({ url, body: String(init?.body), sig: new Headers(init?.headers).get("X-XCard-Signature") ?? "" });
    return new Response(null, { status: 200 });
  }
  return realFetch(input, init);
}) as typeof fetch;

const payment = btoa(JSON.stringify({ x402Version: 2, payload: { signature: "0xsig" } }));
const post = async (env: Env, path: string, body?: unknown, pay = true) => {
  const r = await worker.fetch(new Request("https://w" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(pay ? { "PAYMENT-SIGNATURE": payment } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
  return { status: r.status, headers: r.headers, body: (await r.json().catch(() => ({}))) as any };
};
const policy = { limit_tx: 50, limit_monthly: 500, approver: "ops@acme.com" };

test("register: domain proof makes the namespace and its company; wallets join by signature", async () => {
  const { progs, dns, store } = setup();
  const c = await progs.claim("ops@acme.com", "acme.com");
  assert.deepEqual(c.namespaces, ["acme.xcard.eth", "acme-com.xcard.eth"]);
  await assert.rejects(progs.verify("ops@acme.com", c.claim_id), /found neither/);
  dns.set(c.dns.name, [c.dns.value]);
  const v = await progs.verify("ops@acme.com", c.claim_id);
  assert.equal(v.namespace, "acme.xcard.eth");
  assert.deepEqual((await store.getOrg("acme"))?.operators, ["ops@acme.com"], "the namespace is a company only its operator issues under");

  const message = walletMessage("acme", payer.address);
  await assert.rejects(progs.addWallet("ops@acme.com", "acme", { address: payer.address, signature: await stranger.signMessage({ message }) }), /isn't .*signature/);
  await assert.rejects(progs.addWallet("other@x.com", "acme", { address: payer.address, signature: await payer.signMessage({ message }) }), /isn't one of your/);
  const w = await progs.addWallet("ops@acme.com", "acme", { address: payer.address, signature: await payer.signMessage({ message }) });
  assert.deepEqual(w.wallets, [payer.address]);
  assert.deepEqual(w.terms, { "3_months": 1, "6_months": 1.75, "12_months": 3 });
});

test("paid setup: an unpaid probe gets the 402 at the term's price", async () => {
  const { env } = setup();
  for (const [term, amount] of [[undefined, "1000000"], [3, "1000000"], [6, "1750000"], [12, "3000000"]] as const) {
    const r = await post(env, "/v1/x402/cards", term === undefined ? undefined : { name: "a.acme.xcard.eth", term }, false);
    assert.equal(r.status, 402);
    assert.equal(r.body.accepts[0].amount, amount, `term ${term}`);
    assert.equal(r.body.accepts[0].payTo, SAFE);
    assert.ok(r.body.extensions.bazaar.info.input.body.policy, "a working example body");
  }
});

test("paid setup: the program's wallet pays, settled first, then the card is made", async () => {
  const { env, kv, store } = setup();
  await seedProgram(kv);
  verifyPayer = payer.address;
  fac.length = 0;
  const r = await post(env, "/v1/x402/cards", { name: "agent-7.acme.xcard.eth", term: 6, policy, issuer_ref: "card_123" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(fac, ["verify", "settle"]);
  assert.ok(r.headers.get("PAYMENT-RESPONSE"));
  assert.equal(r.body.card.name, "agent-7.acme.xcard.eth");
  assert.equal(r.body.term_months, 6);
  assert.equal(r.body.agent_token.slice(0, 4), "x4c_");
  const ref = await store.getCard("agent-7.acme.xcard.eth");
  assert.equal(ref?.connection, "program:acme", "attached: no issuer account needed");
  assert.equal((await store.getRecords("agent-7.acme.xcard.eth"))?.["card.limit.tx"], "50", "policy published");
  const t = JSON.parse((await kv.get("pterm:agent-7.acme.xcard.eth"))!) as ProgramTerm;
  assert.equal(t.issuerRef, "card_123");
});

test("paid setup: wrong payer, taken name, bad policy or a failed settle charge nothing", async () => {
  const { env, kv, store } = setup();
  await seedProgram(kv);

  fac.length = 0;
  verifyPayer = stranger.address;
  const wrong = await post(env, "/v1/x402/cards", { name: "b.acme.xcard.eth", term: 3, policy });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, "wrong_payer");
  assert.deepEqual(fac, ["verify"], "never settled");
  assert.equal(await store.getCard("b.acme.xcard.eth"), null);

  fac.length = 0;
  verifyPayer = payer.address;
  const bad = await post(env, "/v1/x402/cards", { name: "b.acme.xcard.eth", term: 3, policy: { limit_tx: 50 } });
  assert.equal(bad.status, 400);
  assert.deepEqual(fac, [], "bad input is refused before verify");
  const other = await post(env, "/v1/x402/cards", { name: "b.other.xcard.eth", term: 3, policy });
  assert.equal(other.status, 404, "not a program");

  settleOk = false;
  const failed = await post(env, "/v1/x402/cards", { name: "b.acme.xcard.eth", term: 3, policy });
  settleOk = true;
  assert.equal(failed.status, 402);
  assert.equal(await store.getCard("b.acme.xcard.eth"), null, "no card without settlement");

  assert.equal((await post(env, "/v1/x402/cards", { name: "b.acme.xcard.eth", term: 3, policy })).status, 201);
  fac.length = 0;
  const again = await post(env, "/v1/x402/cards", { name: "b.acme.xcard.eth", term: 3, policy });
  assert.equal(again.status, 409);
  assert.deepEqual(fac, [], "a taken name is refused before verify");
});

test("terms: reminders, freeze at the end, lapse after grace, renew restores, release after the hold", async () => {
  const { env, kv, store, progs, hooks, advance } = setup();
  await seedProgram(kv);
  await kv.put("program:acme", JSON.stringify({ ...JSON.parse((await kv.get("program:acme"))!), webhook: { url: "https://acme.com/hooks", secret: "whsec_x" } }));
  const prog = (await progs.get("acme"))!;
  const prep = await progs.prepareSetup({ name: "c.acme.xcard.eth", term: 3, policy });
  const made = await progs.setup(prep);
  const end = Date.parse(made.term_ends_at);
  assert.equal(hooks.at(-1)?.url, "https://acme.com/hooks");
  assert.equal(JSON.parse(hooks.at(-1)!.body).type, "card.created");

  // Every webhook is signed: t=<unix>,v1=HMAC-SHA256(secret, "<t>.<body>").
  const { body, sig } = hooks.at(-1)!;
  const [, t, v1] = sig.match(/^t=(\d+),v1=([0-9a-f]{64})$/)!;
  assert.equal(createHmac("sha256", "whsec_x").update(`${t}.${body}`).digest("hex"), v1);

  const types = () => hooks.map((h) => JSON.parse(h.body).type);
  // 14 days out: first reminder; 3 days out: second; neither twice.
  const until = async (ms: number) => { advance(ms); return progs.sweep(); };
  const startGap = end - 13 * DAY;
  await until(startGap - (await nowOf(progs)));
  assert.ok(types().includes("card.term_ending"));
  const reminders = () => types().filter((x) => x === "card.term_ending").length;
  assert.equal(reminders(), 1);
  await until(0);
  assert.equal(reminders(), 1, "once per threshold");
  await until(11 * DAY);
  assert.equal(reminders(), 2, "3 days out");

  await until(2 * DAY + 1000);
  assert.equal((await service(env, store).getCard("c.acme.xcard.eth")).status, "frozen", "frozen at the end");
  assert.ok(types().includes("card.term_ended"));
  assert.ok(types().includes("card.frozen"), "the issuer is told to stop the card");

  await until(GRACE_MS);
  assert.equal(await store.getRecords("c.acme.xcard.eth"), null, "lapsed: no longer served");
  assert.ok(types().includes("card.lapsed"));
  assert.ok(await store.getCard("c.acme.xcard.eth"), "the name is held");
  await assert.rejects(progs.prepareSetup({ name: "c.acme.xcard.eth", term: 3, policy }), /already has a card/);

  const r = await progs.renew(await progs.prepareRenew("c.acme.xcard.eth", { term: 12 }));
  assert.equal(r.restored, true);
  assert.equal((await store.getRecords("c.acme.xcard.eth"))?.["card.limit.tx"], "50", "records back");
  assert.equal((await service(env, store).getCard("c.acme.xcard.eth")).status, "active", "thawed");
  assert.ok(Date.parse(r.term_ends_at) > (await nowOf(progs)) + 360 * DAY);

  // Lapse again, then the hold ends: released.
  await until(Date.parse(r.term_ends_at) - (await nowOf(progs)) + GRACE_MS + 1000);
  await until(0);
  assert.equal(await store.getRecords("c.acme.xcard.eth"), null);
  await until(HOLD_MS);
  assert.equal(await store.getCard("c.acme.xcard.eth"), null, "released");
  assert.ok(types().includes("card.released"));
  void prog;
});

test("renew: extends from the current end, paid by the program's wallet", async () => {
  const { env, kv, progs } = setup();
  await seedProgram(kv);
  verifyPayer = payer.address;
  const made = await post(env, "/v1/x402/cards", { name: "d.acme.xcard.eth", term: 3, policy });
  const end = Date.parse(made.body.term_ends_at);
  verifyPayer = stranger.address;
  assert.equal((await post(env, "/v1/x402/cards/d.acme.xcard.eth/renew", { term: 6 })).status, 403);
  verifyPayer = payer.address;
  const r = await post(env, "/v1/x402/cards/d.acme.xcard.eth/renew", { term: 6 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ends = Date.parse(r.body.term_ends_at);
  assert.ok(ends - end > 180 * DAY && ends - end < 185 * DAY, "6 months added to the old end, not to today");
  assert.equal((await post(env, "/v1/x402/cards/nope.acme.xcard.eth/renew", { term: 3 })).status, 404);
  void progs;
});

test("openapi: card setup and renew are paid with a dynamic price; program routes are classified", async () => {
  const { env } = setup();
  const doc = (await (await worker.fetch(new Request("https://w/openapi.json"), env)).json()) as any;
  for (const path of ["/v1/x402/cards", "/v1/x402/cards/{name}/renew"]) {
    assert.deepEqual(doc.paths[path].post["x-payment-info"].price, { mode: "dynamic", currency: "USD", min: "1.000000", max: "3.000000" });
    assert.deepEqual(doc.paths[path].post.security, []);
  }
  assert.deepEqual(doc.paths["/v1/programs/{slug}"].get.security, []);
  assert.equal(doc.paths["/v1/programs/claims"].post.security, undefined, "key-protected via the global scheme");
});

async function nowOf(p: Programs) {
  return (p as unknown as { now(): number }).now();
}

test("recheck: three missed daily proofs suspend a program (no new cards or renewals); the proof back restores it", async () => {
  const { progs, kv, dns, advance } = setup();
  await seedProgram(kv);
  const p = (await progs.get("acme"))!;
  dns.set("_xcard.acme.com", [`xcard-verify=${p.token}`]);
  // "t" isn't a valid proof token; give it a real one.
  await kv.put("program:acme", JSON.stringify({ ...p, token: "0123456789abcdef0123456789abcdef" }));
  dns.set("_xcard.acme.com", ["xcard-verify=0123456789abcdef0123456789abcdef"]);
  assert.equal((await progs.recheckDue())[0].status, "active");
  assert.deepEqual(await progs.recheckDue(), [], "at most daily");
  dns.delete("_xcard.acme.com");
  for (let i = 1; i <= 3; i++) {
    advance(DAY);
    const [r] = await progs.recheckDue();
    assert.equal(r.status, i < 3 ? "active" : "suspended", `miss ${i}`);
  }
  await assert.rejects(progs.prepareSetup({ name: "e.acme.xcard.eth", term: 3, policy }), /suspended/);
  dns.set("_xcard.acme.com", ["xcard-verify=0123456789abcdef0123456789abcdef"]);
  advance(DAY);
  assert.equal((await progs.recheckDue())[0].status, "active");
  await progs.prepareSetup({ name: "e.acme.xcard.eth", term: 3, policy });
});

test("refunds: a settled payment whose work failed is recorded, mailed to ops, re-sent daily until resolved", async () => {
  const { store, env } = setup();
  const sent: { to: string; subject: string; text: string }[] = [];
  let now = 1_800_000_000_000;
  const progs = new Programs({
    store,
    probe: { txt: async () => [], wellKnown: async () => null },
    svc: () => service(env, store),
    slugFree: async () => true,
    verifySignature: async () => true,
    mintAgentToken: async () => "x4c_test",
    mail: async (m) => { sent.push(m); },
    alertTo: "ops@x-card.dev",
    now: () => now,
  });
  await progs.owed({ success: true, transaction: "0xabc", amount: "1000000" }, payer.address, "f.acme.xcard.eth", "kv down");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "ops@x-card.dev");
  assert.match(sent[0].text, /f\.acme\.xcard\.eth: 1 USDC from 0x.*tx 0xabc/);
  assert.equal(await progs.remindOwed(), 0, "not again the same day");
  now += DAY;
  assert.equal(await progs.remindOwed(), 1);
  assert.equal(sent.length, 2);
  await assert.rejects(progs.resolveOwed("0xabc", ""), /note/);
  await progs.resolveOwed("0xabc", "refunded in 0xdef");
  now += DAY;
  assert.equal(await progs.remindOwed(), 0, "resolved: no more reminders");
  assert.equal((await progs.listOwed()).length, 0);
  assert.equal((await progs.listOwed(true))[0].resolved?.note, "refunded in 0xdef");
});

test("cards: a program's owner lists its cards with their terms", async () => {
  const { progs, kv } = setup();
  await seedProgram(kv);
  await progs.setup(await progs.prepareSetup({ name: "g.acme.xcard.eth", term: 12, policy, issuer_ref: "r1" }));
  const list = await progs.cards("ops@acme.com", "acme");
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].name, list[0].status, list[0].issuer_ref, list[0].limit_tx], ["g.acme.xcard.eth", "active", "r1", "50"]);
  await assert.rejects(progs.cards("other@x.com", "acme"), /isn't one of your/);
});

test("renew 402: one catalog entry for every card (Bazaar routeTemplate + pathParams)", async () => {
  const { env } = setup();
  const r = await post(env, "/v1/x402/cards/agent-1.acme.xcard.eth/renew", { term: 6 }, false);
  assert.equal(r.status, 402);
  const bz = r.body.extensions.bazaar;
  assert.equal(bz.routeTemplate, "/v1/x402/cards/:name/renew");
  assert.match(bz.routeTemplate, /^\/[a-zA-Z0-9_/:.\-~%]+$/, "passes the spec's isValidRouteTemplate pattern");
  assert.deepEqual(bz.info.input.pathParams, { name: "agent-1.acme.xcard.eth" });
  assert.ok(bz.schema.properties.input.properties.pathParams, "allowed by the input schema");
  assert.equal(r.body.accepts[0].amount, "1750000");
  const setupBz = (await post(env, "/v1/x402/cards", undefined, false)).body.extensions.bazaar;
  assert.equal(setupBz.routeTemplate, undefined, "static routes carry none");
});
