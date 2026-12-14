// Billing: Stripe Checkout starts a subscription, webhooks (signed, re-read from
// Stripe) set the plan, the plan sets how many cards an account may have.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker, { type Env } from "./index.ts";
import { verifyStripeSignature } from "./billing.ts";
import { MemoryKV } from "./testing.ts";

const PRICE_TEAM = "price_team";
const PRICE_BUSINESS = "price_business";
const WHSEC = "whsec_test";

function makeEnv(billing = true) {
  const kv = new MemoryKV();
  const env = {
    KV: kv.asKV(),
    ISSUER: "fake",
    MCP_ADMIN_TOKEN: "admin-token",
    APPROVAL_SECRET: "s",
    GATEWAY_SIGNER_KEY: "0x" + "11".repeat(32),
    RESEND_API_KEY: "re_test",
    APPROVAL_URL: "https://x-card.dev/approve#{id}",
    ...(billing ? { STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_PRICE_TEAM: PRICE_TEAM, STRIPE_PRICE_BUSINESS: PRICE_BUSINESS, STRIPE_PORTAL_CONFIG: "bpc_1" } : {}),
  } as unknown as Env;
  return { kv, env };
}

// ---------- a fake Stripe, plus Resend ----------
type Sub = { id: string; customer: string; status: string; cancel_at_period_end?: boolean; items: { data: { price: { id: string }; current_period_end: number }[] } };
const stripe = {
  customers: new Map<string, string>(), // idempotency key → customer id
  sessions: [] as Record<string, string>[],
  portals: [] as Record<string, string>[],
  subs: new Map<string, Sub>(),
  subReads: 0,
  keys: new Set<string>(),
};
const sent: { to: string[]; subject: string; text: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "e1" });
  }
  if (url.startsWith("https://api.stripe.com/")) {
    const h = new Headers(init?.headers);
    stripe.keys.add(h.get("Authorization") ?? "");
    assert.equal(h.get("Stripe-Version"), "2026-11-18.endive");
    const path = new URL(url).pathname;
    const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    if (path === "/v1/customers") {
      const idem = h.get("Idempotency-Key")!;
      assert.ok(idem, "customers are created with an idempotency key");
      if (!stripe.customers.has(idem)) stripe.customers.set(idem, `cus_${stripe.customers.size + 1}`);
      return Response.json({ id: stripe.customers.get(idem) });
    }
    if (path === "/v1/checkout/sessions") {
      stripe.sessions.push(form);
      return Response.json({ id: `cs_${stripe.sessions.length}`, url: `https://checkout.stripe.com/c/pay/cs_${stripe.sessions.length}` });
    }
    if (path === "/v1/billing_portal/sessions") {
      stripe.portals.push(form);
      return Response.json({ id: "bps_1", url: "https://billing.stripe.com/p/session/bps_1" });
    }
    const m = path.match(/^\/v1\/subscriptions\/(.+)$/);
    if (m) {
      stripe.subReads++;
      const s = stripe.subs.get(m[1]);
      return s ? Response.json(s) : Response.json({ error: { message: "No such subscription" } }, { status: 404 });
    }
  }
  return realFetch(input, init);
}) as typeof fetch;

const sub = (id: string, customer: string, status: string, price = PRICE_TEAM): Sub => {
  const s = { id, customer, status, items: { data: [{ price: { id: price }, current_period_end: 1_900_000_000 }] } };
  stripe.subs.set(id, s);
  return s;
};

const call = async (env: Env, method: string, path: string, body?: unknown, token?: string) => {
  const r = await worker.fetch(new Request("https://w" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};

async function signIn(env: Env, email: string): Promise<string> {
  await call(env, "POST", "/auth/email/start", { email });
  const m = [...sent].reverse().find((s) => s.to[0] === email && /sign-in code/.test(s.text))!;
  const code = m.text.match(/(\d{3}) (\d{3})/)!.slice(1).join("");
  return (await call(env, "POST", "/auth/email/verify", { email, code })).body.token;
}

let evt = 0;
async function webhook(env: Env, type: string, object: unknown, opts: { id?: string; secret?: string } = {}) {
  const body = JSON.stringify({ id: opts.id ?? `evt_${++evt}`, type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", opts.secret ?? WHSEC).update(`${t}.${body}`).digest("hex");
  const r = await worker.fetch(new Request("https://w/stripe/webhook", { method: "POST", headers: { "Stripe-Signature": `t=${t},v1=${sig}`, "Content-Type": "application/json" }, body }), env);
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
}

const policy = { limit_tx: 10, limit_monthly: 50 };
const issue = (env: Env, name: string, token: string) => call(env, "POST", "/api/cards", { name, policy }, token);

test("a person: 3 free cards; Checkout makes one customer; after payment the Team limit applies", async () => {
  const { env } = makeEnv();
  const me = await signIn(env, "solo@bill.test");

  const free = await call(env, "GET", "/v1/billing", undefined, me);
  assert.equal(free.status, 200);
  assert.equal(free.body.plan, "free");
  assert.deepEqual(free.body.cards, { used: 0, limit: 3 });
  assert.deepEqual(free.body.plans.map((p: any) => [p.id, p.usd_month, p.cards]), [["free", 0, 3], ["team", 99, 200], ["business", 299, 750], ["enterprise", null, "more than 750"]]);

  for (const n of ["solo-a", "solo-b", "solo-c"]) assert.equal((await issue(env, n, me)).status, 201);
  const fourth = await issue(env, "solo-d", me);
  assert.equal(fourth.body.error.code, "limit_reached");
  assert.match(fourth.body.error.message, /upgrade in the console/);
  assert.equal((await call(env, "GET", "/api/me", undefined, me)).body.caps.perAccount, 3, "the console shows the plan's limit");

  // Only a person in a session can start billing.
  const key = (await call(env, "POST", "/v1/keys", { name: "k" }, me)).body.key;
  assert.equal((await call(env, "POST", "/v1/billing/checkout", { plan: "team" }, key)).status, 401);
  assert.equal((await call(env, "POST", "/v1/billing/checkout", { plan: "enterprise" }, me)).body.error.code, "bad_input");
  assert.equal((await call(env, "POST", "/v1/billing/portal", {}, me)).body.error.code, "no_subscription");

  const co = await call(env, "POST", "/v1/billing/checkout", { plan: "team" }, me);
  assert.equal(co.status, 200);
  assert.match(co.body.url, /^https:\/\/checkout\.stripe\.com\//);
  const s = stripe.sessions.at(-1)!;
  assert.equal(s.mode, "subscription");
  assert.equal(s.client_reference_id, "user:solo@bill.test");
  assert.equal(s["line_items[0][price]"], PRICE_TEAM);
  assert.equal(s["subscription_data[metadata][xcard_account]"], "user:solo@bill.test");
  assert.ok(!Object.keys(s).some((k) => k.startsWith("payment_method_types")), "dynamic payment methods");
  const customer = s.customer;
  assert.match(customer, /^cus_/);
  await call(env, "POST", "/v1/billing/checkout", { plan: "business" }, me);
  assert.equal(stripe.sessions.at(-1)!.customer, customer, "one customer per account");

  // Paid: the plan comes from the subscription Stripe holds, not the event.
  sub("sub_solo", customer, "active");
  assert.equal((await webhook(env, "checkout.session.completed", { id: "cs_1", mode: "subscription", client_reference_id: "user:solo@bill.test", customer, subscription: "sub_solo" })).status, 200);
  const team = (await call(env, "GET", "/v1/billing", undefined, me)).body;
  assert.equal(team.plan, "team");
  assert.deepEqual(team.cards, { used: 3, limit: 200 });
  assert.equal(team.period_end, new Date(1_900_000_000_000).toISOString());
  assert.equal((await issue(env, "solo-d", me)).status, 201);
  assert.equal((await call(env, "POST", "/v1/billing/checkout", { plan: "business" }, me)).body.error.code, "already_subscribed");

  const portal = await call(env, "POST", "/v1/billing/portal", {}, me);
  assert.match(portal.body.url, /^https:\/\/billing\.stripe\.com\//);
  assert.equal(stripe.portals.at(-1)!.customer, customer);
  assert.equal(stripe.portals.at(-1)!.configuration, "bpc_1");

  // Cancelled: back to 3. Existing cards stay; new ones are refused.
  sub("sub_solo", customer, "canceled");
  await webhook(env, "customer.subscription.deleted", { id: "sub_solo" });
  const after = (await call(env, "GET", "/v1/billing", undefined, me)).body;
  assert.equal(after.plan, "free");
  assert.deepEqual(after.cards, { used: 4, limit: 3 });
  assert.equal((await call(env, "GET", "/api/cards", undefined, me)).body.cards.length, 4);
  assert.equal((await issue(env, "solo-e", me)).body.error.code, "limit_reached");
});

test("webhooks: signature checked, duplicates applied once, stale events can't override Stripe, unknown or mismatched customers retry", async () => {
  const { env } = makeEnv();
  const me = await signIn(env, "hooks@bill.test");
  await call(env, "POST", "/v1/billing/checkout", { plan: "business" }, me);
  const customer = stripe.sessions.at(-1)!.customer;
  sub("sub_h", customer, "active", PRICE_BUSINESS);

  assert.equal((await webhook(env, "customer.subscription.updated", { id: "sub_h" }, { secret: "whsec_other" })).status, 400);
  const nosig = await worker.fetch(new Request("https://w/stripe/webhook", { method: "POST", body: "{}" }), env);
  assert.equal(nosig.status, 400);

  const reads = stripe.subReads;
  assert.equal((await webhook(env, "customer.subscription.updated", { id: "sub_h" }, { id: "evt_dup" })).status, 200);
  assert.deepEqual((await webhook(env, "customer.subscription.updated", { id: "sub_h" }, { id: "evt_dup" })).body, { duplicate: true });
  assert.equal(stripe.subReads, reads + 1, "a duplicate event isn't applied again");
  assert.equal((await call(env, "GET", "/v1/billing", undefined, me)).body.plan, "business");

  // A late "deleted" event for a subscription Stripe says is active changes nothing.
  await webhook(env, "customer.subscription.deleted", { id: "sub_h", status: "canceled" });
  assert.equal((await call(env, "GET", "/v1/billing", undefined, me)).body.plan, "business");

  // A payment that fails: past_due keeps the limit while Stripe retries; the person is told.
  sub("sub_h", customer, "past_due", PRICE_BUSINESS);
  assert.equal((await webhook(env, "invoice.payment_failed", { id: "in_1", amount_due: 29900, parent: { subscription_details: { subscription: "sub_h" } } })).status, 200);
  const due = (await call(env, "GET", "/v1/billing", undefined, me)).body;
  assert.equal(due.status, "past_due");
  assert.equal(due.cards.limit, 750);
  assert.ok(sent.some((m) => m.to[0] === "hooks@bill.test" && /didn't go through/.test(m.subject) && m.text.includes("$299.00")));

  // Unknown customer, or a Checkout for someone else's customer: 500 so Stripe retries and nothing is applied.
  sub("sub_x", "cus_nobody", "active");
  assert.equal((await webhook(env, "customer.subscription.created", { id: "sub_x" })).status, 500);
  assert.equal((await webhook(env, "checkout.session.completed", { id: "cs_x", mode: "subscription", client_reference_id: "user:hooks@bill.test", customer: "cus_nobody", subscription: "sub_x" })).status, 500);
  assert.equal((await call(env, "GET", "/v1/billing", undefined, me)).body.subscribed_plan, "business");

  // Disputes reach ops.
  await webhook(env, "charge.dispute.created", { id: "dp_1", amount: 9900, currency: "usd", charge: "ch_1" });
  assert.ok(sent.some((m) => m.subject === "Stripe: charge.dispute.created" && m.text.includes("99.00 USD")));
});

test("a company: billed once for the org, its caps are a floor, any operator manages it", async () => {
  const { env } = makeEnv();
  assert.equal((await call(env, "POST", "/api/orgs", { slug: "billco", name: "BillCo", operators: ["a@billco.test", "b@billco.test"], caps: { cards: 50 } }, "admin-token")).status, 201);
  const a = await signIn(env, "a@billco.test");
  const b = await signIn(env, "b@billco.test");
  const view = (await call(env, "GET", "/v1/billing", undefined, a)).body;
  assert.equal(view.account.kind, "company");
  assert.deepEqual(view.cards, { used: 0, limit: 50 }, "the caps X Card set stay as a floor");
  await call(env, "POST", "/v1/billing/checkout", { plan: "business" }, a);
  const s = stripe.sessions.at(-1)!;
  assert.equal(s.client_reference_id, "org:billco");
  sub("sub_org", s.customer, "active", PRICE_BUSINESS);
  await webhook(env, "customer.subscription.created", { id: "sub_org" });
  const other = (await call(env, "GET", "/v1/billing", undefined, b)).body;
  assert.equal(other.plan, "business");
  assert.equal(other.cards.limit, 750);
  assert.equal((await call(env, "GET", "/api/me", undefined, b)).body.caps.cards, 750);
});

test("without Stripe configured, billing is off and limits are as before", async () => {
  const { env } = makeEnv(false);
  const me = await signIn(env, "nobill@bill.test");
  assert.equal((await call(env, "GET", "/v1/billing", undefined, me)).body.error.code, "billing_unavailable");
  assert.equal((await call(env, "GET", "/api/me", undefined, me)).body.caps.perAccount, 5);
  assert.equal((await webhook(env, "customer.subscription.updated", { id: "sub" })).status, 503);
});

test("Stripe signatures: any v1 may match, old ones are refused", async () => {
  const body = '{"id":"evt"}';
  const t = 1_800_000_000;
  const good = createHmac("sha256", WHSEC).update(`${t}.${body}`).digest("hex");
  assert.equal(await verifyStripeSignature(WHSEC, `t=${t},v1=${"0".repeat(64)},v1=${good}`, body, t * 1000), true);
  assert.equal(await verifyStripeSignature(WHSEC, `t=${t},v1=${good}`, body, (t + 301) * 1000), false);
  assert.equal(await verifyStripeSignature(WHSEC, `t=${t},v1=${good}`, body + " ", t * 1000), false);
  assert.equal(await verifyStripeSignature(WHSEC, null, body, t * 1000), false);
});

test("sign-up keeps name and company, which name the Stripe customer; a company limit above the plans is reported as such", async () => {
  const { env } = makeEnv();
  await call(env, "POST", "/auth/email/start", { email: "maria@prof.test" });
  const m = [...sent].reverse().find((s) => s.to[0] === "maria@prof.test")!;
  const code = m.text.match(/(\d{3}) (\d{3})/)!.slice(1).join("");
  const v = await call(env, "POST", "/auth/email/verify", { email: "maria@prof.test", code, name: "  Maria\u0000 Lopez ", company: "Acme\nInc" });
  assert.deepEqual(v.body.profile, { name: "Maria Lopez", company: "Acme Inc" });
  const me = v.body.token;
  assert.deepEqual((await call(env, "GET", "/api/me", undefined, me)).body.profile, { name: "Maria Lopez", company: "Acme Inc" });
  // A later log-in without the fields keeps them.
  const again = await signIn(env, "maria@prof.test");
  assert.equal((await call(env, "GET", "/api/me", undefined, again)).body.profile.name, "Maria Lopez");
  await call(env, "POST", "/v1/billing/checkout", { plan: "team" }, me);
  assert.equal(stripe.sessions.at(-1)!.integration_identifier, "xcard_console_plans_hwqzmkte");

  await call(env, "POST", "/api/orgs", { slug: "bigco", name: "BigCo", operators: ["ops@bigco.test"], caps: { cards: 1_000_000_000 } }, "admin-token");
  const ops = await signIn(env, "ops@bigco.test");
  const view = (await call(env, "GET", "/v1/billing", undefined, ops)).body;
  assert.equal(view.limit_source, "company");
  assert.equal(view.cards.limit, 1_000_000_000);
  assert.equal((await call(env, "GET", "/v1/billing", undefined, me)).body.limit_source, "plan");
});
