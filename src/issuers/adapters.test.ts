// Stripe, Lithic and Marqeta adapters against a recording fake fetch: what goes on the
// wire (amounts, units, auth, idempotency) and how issuer answers map back to X Card's shapes.
// The live contract is issuerConformance (conformance.ts), run with sandbox keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuthorizationControls } from "../airwallex/issuing.ts";
import { ServiceError } from "../service.ts";
import { LithicIssuer, lithicFailure } from "./lithic.ts";
import { MarqetaIssuer, marqetaFailure } from "./marqeta.ts";
import { ADAPTERS, fieldsFor } from "./registry.ts";
import { StripeIssuer, toSpendingControls } from "./stripe.ts";

interface Seen { method: string; url: URL; headers: Record<string, string>; body: string }
type Route = (r: Seen) => { status?: number; json?: unknown } | undefined;

function fakeFetch(routes: Route[]) {
  const seen: Seen[] = [];
  const f = (async (input: URL | string, init?: RequestInit) => {
    const r: Seen = { method: init?.method ?? "GET", url: new URL(String(input)), headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body ?? "") };
    seen.push(r);
    for (const route of routes) {
      const hit = route(r);
      if (hit) return new Response(JSON.stringify(hit.json ?? {}), { status: hit.status ?? 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ message: `no route for ${r.method} ${r.url.pathname}` }), { status: 404 });
  }) as typeof fetch;
  return { f, seen };
}
const on = (method: string, path: string | RegExp, json: unknown, status = 200): Route => (r) =>
  r.method === method && (typeof path === "string" ? r.url.pathname === path : path.test(r.url.pathname)) ? { json, status } : undefined;

const controls = (o: Partial<{ tx: number; daily: number; monthly: number; mcc: string[] }> = {}): AuthorizationControls => ({
  allowed_transaction_count: "MULTIPLE",
  transaction_limits: {
    currency: "USD",
    limits: [
      { interval: "PER_TRANSACTION", amount: o.tx ?? 25 },
      ...(o.daily !== undefined ? [{ interval: "DAILY" as const, amount: o.daily }] : []),
      { interval: "MONTHLY", amount: o.monthly ?? 250 },
    ],
  },
  allowed_currencies: ["USD"],
  allowed_merchant_categories: o.mcc ?? ["5734"],
});

// ---------- Stripe ----------

const stripeCreds = { secret_key: "rk_test_abc", cardholder_id: "ich_123" };

test("stripe: a card is created active and virtual, limits in cents, MCCs as Stripe categories, idempotent", async () => {
  const { f, seen } = fakeFetch([on("POST", "/v1/issuing/cards", { id: "ic_1", last4: "4242", status: "active", cardholder: "ich_123", currency: "usd" })]);
  const s = new StripeIssuer(stripeCreds, { sandbox: true, fetch: f });
  const r = await s.createCard({ cardholderId: "ich_123", nickName: "ops", controls: controls({ tx: 25.5, daily: 100 }), requestId: "req-1" });
  assert.deepEqual(r, { cardId: "ic_1", last4: "4242", status: "ACTIVE" });
  const post = seen.find((x) => x.method === "POST")!;
  const b = new URLSearchParams(post.body);
  assert.equal(post.headers.Authorization, "Bearer rk_test_abc");
  assert.equal(post.headers["Idempotency-Key"], "x402card-create-req-1");
  assert.equal(b.get("type"), "virtual");
  assert.equal(b.get("status"), "active", "Stripe defaults new cards to inactive");
  assert.equal(b.get("currency"), "usd");
  assert.equal(b.get("spending_controls[spending_limits][0][amount]"), "2550");
  assert.equal(b.get("spending_controls[spending_limits][0][interval]"), "per_authorization");
  assert.equal(b.get("spending_controls[spending_limits][1][interval]"), "daily");
  assert.equal(b.get("spending_controls[spending_limits][2][amount]"), "25000");
  assert.equal(b.get("spending_controls[allowed_categories][0]"), "computer_software_stores");
});

test("stripe: an MCC with no Stripe category is refused, not silently dropped", () => {
  assert.throws(() => toSpendingControls({ allowed_merchant_categories: ["0000"] }, "USD"), (e: unknown) => e instanceof ServiceError && e.code === "bad_input");
});

test("stripe: clearing the MCC allow-list sends it empty", () => {
  assert.equal(toSpendingControls({ allowed_merchant_categories: [] }, "USD").get("spending_controls[allowed_categories]"), "");
});

test("stripe: the key must match the environment, before any call", async () => {
  const { f, seen } = fakeFetch([]);
  await assert.rejects(new StripeIssuer({ ...stripeCreds, secret_key: "sk_live_x" }, { sandbox: true, fetch: f }).verify(), /live key/);
  await assert.rejects(new StripeIssuer(stripeCreds, { sandbox: false, fetch: f }).verify(), /test-mode key/);
  await assert.rejects(new StripeIssuer({ ...stripeCreds, secret_key: "pk_test_x" }, { sandbox: true, fetch: f }).verify(), /isn't a Stripe secret/);
  assert.equal(seen.length, 0);
});

test("stripe: transactions map to X Card's shape (declines keep the asked amount; captures are positive)", async () => {
  const { f } = fakeFetch([
    on("GET", "/v1/issuing/authorizations", { data: [
      { id: "iauth_1", card: "ic_1", approved: false, amount: 0, currency: "usd", created: 1765800000, merchant_data: { name: "Diner", category_code: "5812" }, request_history: [{ approved: false, reason: "spending_controls", amount: 1200 }] },
    ] }),
    on("GET", "/v1/issuing/transactions", { data: [{ id: "ipi_1", card: "ic_1", type: "capture", amount: -500, currency: "usd", created: 1765800100, merchant_data: { name: "Soft", category_code: "5734" } }] }),
  ]);
  const txs = await new StripeIssuer(stripeCreds, { sandbox: true, fetch: f }).listTransactions("ic_1");
  const auth = txs.find((t) => t.transaction_type === "AUTHORIZATION")!;
  assert.equal(auth.status, "FAILED");
  assert.equal(auth.failure_reason, "SPENDING_CONTROLS");
  assert.equal(auth.transaction_amount, 12);
  assert.equal(auth.merchant?.category_code, "5812");
  const clr = txs.find((t) => t.transaction_type === "CLEARING")!;
  assert.equal(clr.transaction_amount, 5);
  assert.equal(clr.transaction_currency, "USD");
});

test("stripe: test charges authorize then capture; declines carry Stripe's reason", async () => {
  const { f, seen } = fakeFetch([
    (r) => r.method === "POST" && r.url.pathname === "/v1/test_helpers/issuing/authorizations"
      ? { json: new URLSearchParams(r.body).get("amount") === "500" ? { id: "iauth_ok", approved: true } : { id: "iauth_no", approved: false, request_history: [{ approved: false, reason: "card_inactive" }] } }
      : undefined,
    on("POST", "/v1/test_helpers/issuing/authorizations/iauth_ok/capture", { id: "iauth_ok" }),
  ]);
  const s = new StripeIssuer(stripeCreds, { sandbox: true, fetch: f });
  assert.deepEqual(await s.simulateCharge("ic_1", { amount: 5, currency: "USD", mcc: "5734" }), { approved: true });
  assert.equal(new URLSearchParams(seen[0].body).get("merchant_data[category]"), "computer_software_stores");
  assert.ok(seen.some((r) => r.url.pathname.endsWith("/capture")));
  assert.deepEqual(await s.simulateCharge("ic_1", { amount: 9, currency: "USD", mcc: "5734" }), { approved: false, decline_reason: "CARD_INACTIVE" });
  await assert.rejects(new StripeIssuer(stripeCreds, { sandbox: false, fetch: f }).simulateCharge("ic_1", { amount: 5, currency: "USD", mcc: "5734" }), (e: unknown) => e instanceof ServiceError && e.code === "not_supported");
});

test("stripe: balance is the Issuing balance, in major units", async () => {
  const { f } = fakeFetch([on("GET", "/v1/balance", { issuing: { available: [{ amount: 123456, currency: "usd" }] } })]);
  assert.equal(await new StripeIssuer(stripeCreds, { sandbox: true, fetch: f }).walletAvailable("USD"), 1234.56);
});

const fa = (status: string, cents = 0) => on("GET", "/v2/money_management/financial_accounts", { data: [{ id: "fa_test_1", status, balance: { available: { usd: { value: cents, currency: "usd" } } } }] });

test("stripe: on a Treasury account, cards draw on the open financial account and the balance is its balance", async () => {
  const { f, seen } = fakeFetch([fa("open", 20000), on("POST", "/v1/issuing/cards", { id: "ic_1", last4: "4242", status: "active", cardholder: "ich_123", currency: "usd" })]);
  const s = new StripeIssuer(stripeCreds, { sandbox: true, fetch: f });
  await s.createCard({ cardholderId: "ich_123", nickName: "ops", controls: controls(), requestId: "req-1" });
  const v2 = seen.find((r) => r.url.pathname.startsWith("/v2/"))!;
  assert.ok(v2.headers["Stripe-Version"], "v2 refuses a request without a version");
  assert.equal(v2.headers.Authorization, "Bearer rk_test_abc");
  assert.equal(new URLSearchParams(seen.find((r) => r.method === "POST")!.body).get("financial_account_v2"), "fa_test_1");
  assert.equal(await s.walletAvailable("USD"), 200);
});

test("stripe: an account without v2 money management issues from the Issuing balance, no financial_account_v2", async () => {
  const { f, seen } = fakeFetch([on("POST", "/v1/issuing/cards", { id: "ic_1", status: "active", cardholder: "ich_123", currency: "usd" })]);
  await new StripeIssuer(stripeCreds, { sandbox: true, fetch: f }).createCard({ cardholderId: "ich_123", nickName: "ops", controls: controls(), requestId: "r" });
  assert.equal(new URLSearchParams(seen.find((r) => r.method === "POST")!.body).get("financial_account_v2"), null);
});

test("stripe: a pending financial account stops issuing with a plain next step, before any card call", async () => {
  const { f, seen } = fakeFetch([fa("pending"), on("GET", "/v1/issuing/cardholders/ich_123", { status: "active" })]);
  const s = new StripeIssuer(stripeCreds, { sandbox: true, fetch: f });
  await assert.rejects(s.createCard({ cardholderId: "ich_123", nickName: "ops", controls: controls(), requestId: "r" }),
    (e: unknown) => e instanceof ServiceError && e.code === "issuer_not_ready" && /finish Treasury setup/.test(e.message));
  assert.ok(!seen.some((r) => r.method === "POST"), "no card was attempted");
  await assert.rejects(s.verify(), /finish Treasury setup/, "connecting says the same thing");
});

test("stripe: Stripe's own financial-account refusal on create is translated too", async () => {
  const { f } = fakeFetch([fa("open"), on("POST", "/v1/issuing/cards", { error: { type: "invalid_request_error", message: "You cannot create a new card for FinancialAccount fa_test_1 because its status is pending." } }, 400)]);
  await assert.rejects(new StripeIssuer(stripeCreds, { sandbox: true, fetch: f }).createCard({ cardholderId: "ich_123", nickName: "ops", controls: controls(), requestId: "r" }),
    (e: unknown) => e instanceof ServiceError && e.code === "issuer_not_ready");
});

// ---------- Lithic ----------

function lithicRoutes(card: Record<string, unknown> = {}) {
  let n = 0;
  return [
    on("POST", "/v1/cards", { token: "11111111-1111-1111-1111-111111111111", last_four: "1234", state: "OPEN", ...card }),
    (r: Seen) => (r.method === "POST" && r.url.pathname === "/v2/auth_rules" ? { json: { token: `rule-${++n}` } } : undefined),
    on("POST", /^\/v2\/auth_rules\/[^/]+\/(promote|draft)$/, {}),
    on("PATCH", /^\/v2\/auth_rules\//, {}),
    on("PATCH", /^\/v1\/cards\//, { token: "11111111-1111-1111-1111-111111111111", state: "OPEN", tags: {} }),
    on("GET", /^\/v1\/cards\//, { token: "11111111-1111-1111-1111-111111111111", state: "OPEN", ...card }),
  ];
}

test("lithic: raw key auth, idempotent create, per-tx as spend limit, daily/monthly/MCC as promoted card rules", async () => {
  const { f, seen } = fakeFetch(lithicRoutes());
  const l = new LithicIssuer("lk_test", { sandbox: true, fetch: f });
  const r = await l.createCard({ cardholderId: "lithic-default-account", nickName: "ops", controls: controls({ daily: 100 }), requestId: "req-9" });
  assert.equal(r.status, "ACTIVE");
  const create = seen[0];
  assert.equal(create.url.origin, "https://sandbox.lithic.com");
  assert.equal(create.headers.Authorization, "lk_test", "no Bearer prefix");
  assert.equal(create.headers["Idempotency-Key"], "x402card-create-req-9");
  const body = JSON.parse(create.body);
  assert.deepEqual([body.type, body.state, body.spend_limit, body.spend_limit_duration], ["VIRTUAL", "OPEN", 2500, "TRANSACTION"]);
  assert.equal(body.account_token, undefined, "default account");
  const rules = seen.filter((s) => s.method === "POST" && s.url.pathname === "/v2/auth_rules").map((s) => JSON.parse(s.body));
  assert.equal(rules.length, 3);
  const day = rules.find((x) => x.parameters.period?.type === "DAY");
  assert.equal(day.parameters.limit_amount, 10000);
  assert.deepEqual(day.entities, { include: [{ type: "CARD", token: "11111111-1111-1111-1111-111111111111" }] });
  assert.equal(rules.find((x) => x.parameters.period?.type === "MONTH").parameters.limit_amount, 25000);
  assert.deepEqual(rules.find((x) => x.type === "CONDITIONAL_ACTION").parameters, { action: "DECLINE", conditions: [{ attribute: "MCC", operation: "IS_NOT_ONE_OF", value: ["5734"] }] });
  assert.equal(seen.filter((s) => s.url.pathname.endsWith("/promote")).length, 3, "every new rule is promoted");
  const tags = JSON.parse(seen.at(-1)!.body).tags;
  assert.deepEqual(Object.keys(tags).sort(), ["xcard_rule_day", "xcard_rule_mcc", "xcard_rule_month"]);
  assert.equal(new Set(Object.values(tags)).size, 3, "each tag holds its own rule");
});

test("lithic: a retried create edits the card's existing rules instead of adding new ones", async () => {
  const tags = { xcard_rule_day: "rd", xcard_rule_month: "rm", xcard_rule_mcc: "rx" };
  const { f, seen } = fakeFetch(lithicRoutes({ tags }));
  await new LithicIssuer("lk", { sandbox: true, fetch: f }).createCard({ cardholderId: "lithic-default-account", nickName: "ops", controls: controls({ daily: 100 }), requestId: "req-9" });
  assert.equal(seen.filter((s) => s.method === "POST" && s.url.pathname === "/v2/auth_rules").length, 0);
  assert.deepEqual(seen.filter((s) => s.url.pathname.endsWith("/draft")).map((s) => s.url.pathname).sort(), ["/v2/auth_rules/rd/draft", "/v2/auth_rules/rm/draft", "/v2/auth_rules/rx/draft"]);
});

test("lithic: a retry after the card was tagged (409 conflicts_with) carries on with that card", async () => {
  const tags = { xcard_rule_day: "rd", xcard_rule_month: "rm", xcard_rule_mcc: "rx" };
  const { f, seen } = fakeFetch([
    on("POST", "/v1/cards", { message: "Conflict", error_data: { conflicts_with: "22222222-2222-2222-2222-222222222222", message: "Resource has been modified since creation" } }, 409),
    on("GET", "/v1/cards/22222222-2222-2222-2222-222222222222", { token: "22222222-2222-2222-2222-222222222222", last_four: "4321", state: "OPEN", tags }),
    on("POST", /^\/v2\/auth_rules\/[^/]+\/(promote|draft)$/, {}),
  ]);
  const r = await new LithicIssuer("lk", { sandbox: true, fetch: f }).createCard({ cardholderId: "lithic-default-account", nickName: "ops", controls: controls({ daily: 100 }), requestId: "req-9" });
  assert.deepEqual(r, { cardId: "22222222-2222-2222-2222-222222222222", last4: "4321", status: "ACTIVE" });
  assert.equal(seen.filter((s) => s.method === "POST" && s.url.pathname === "/v2/auth_rules").length, 0, "no duplicate rules");
});

test("lithic: a dropped daily limit disables its rule and clears the tag; freeze = PAUSED", async () => {
  const { f, seen } = fakeFetch([
    on("PATCH", /^\/v1\/cards\//, { token: "c1", state: "OPEN", tags: { xcard_rule_day: "rd", xcard_rule_month: "rm", xcard_rule_mcc: "rx" } }),
    on("POST", /^\/v2\/auth_rules\/[^/]+\/(promote|draft)$/, {}),
    on("PATCH", /^\/v2\/auth_rules\//, {}),
  ]);
  const l = new LithicIssuer("lk", { sandbox: true, fetch: f });
  await l.updateCard("c1", { controls: controls() });
  const off = seen.find((s) => s.method === "PATCH" && s.url.pathname === "/v2/auth_rules/rd")!;
  assert.deepEqual(JSON.parse(off.body), { state: "INACTIVE" });
  assert.deepEqual(JSON.parse(seen.at(-1)!.body), { tags: { xcard_rule_day: null } });
  seen.length = 0;
  await l.updateCard("c1", { status: "INACTIVE" });
  assert.deepEqual(JSON.parse(seen[0].body), { state: "PAUSED" });
});

test("lithic: declines map to the codes the policy engine counts", () => {
  assert.equal(lithicFailure({ result: "APPROVED" }), undefined);
  assert.equal(lithicFailure({ result: "DECLINED", events: [{ detailed_results: ["AUTH_RULE_BLOCKED_MCC"] }] }), "MERCHANT_CATEGORY_NOT_ALLOWED");
  assert.equal(lithicFailure({ result: "USER_TRANSACTION_LIMIT" }), "TRANSACTION_LIMIT_EXCEEDED");
  assert.equal(lithicFailure({ result: "CARD_PAUSED" }), "CARD_INACTIVE");
});

test("lithic: a test charge uses the sandbox PAN internally and returns only the decision", async () => {
  const pan = "4111111289144142";
  const { f, seen } = fakeFetch([
    on("GET", /^\/v1\/cards\//, { token: "c1", state: "OPEN", pan }),
    on("POST", "/v1/simulate/authorize", { token: "t1" }),
    on("GET", "/v1/transactions", { data: [{ token: "t1", card_token: "c1", status: "PENDING", result: "DECLINED", events: [{ detailed_results: ["AUTH_RULE_BLOCKED_MCC"] }] }] }),
  ]);
  const r = await new LithicIssuer("lk", { sandbox: true, fetch: f }).simulateCharge("c1", { amount: 5, currency: "USD", mcc: "5812" });
  assert.deepEqual(r, { approved: false, decline_reason: "MERCHANT_CATEGORY_NOT_ALLOWED" });
  assert.ok(!JSON.stringify(r).includes(pan));
  assert.equal(JSON.parse(seen[1].body).mcc, "5812");
});

test("lithic: the simulator's 422 over-limit answer is a decline, and errors never echo bodies", async () => {
  const { f } = fakeFetch([
    on("GET", /^\/v1\/cards\//, { token: "c1", state: "OPEN", pan: "4111111289144142" }),
    on("POST", "/v1/simulate/authorize", { message: "Transaction exceeds user-set transaction limit" }, 422),
  ]);
  assert.deepEqual(await new LithicIssuer("lk", { sandbox: true, fetch: f }).simulateCharge("c1", { amount: 500, currency: "USD", mcc: "5734" }), { approved: false, decline_reason: "TRANSACTION_LIMIT_EXCEEDED" });
});

// ---------- Marqeta ----------

const mqCreds = { application_token: "app", admin_access_token: "adm", card_product_token: "cp1" };

test("marqeta: a production host that isn't <program>-api.marqeta.com is never called", async () => {
  for (const api_host of ["evil.example.com", "marqeta.com.evil.io", "x-api.marqeta.com.evil.io", "169.254.169.254", ""]) {
    const { f, seen } = fakeFetch([]);
    const m = new MarqetaIssuer({ ...mqCreds, api_host }, { sandbox: false, fetch: f });
    await assert.rejects(m.verify());
    await assert.rejects(m.getCardStatus("c"));
    assert.equal(seen.length, 0, api_host);
  }
  const { f, seen } = fakeFetch([on("GET", "/v3/cards/c", { token: "c", user_token: "u", state: "ACTIVE" })]);
  await new MarqetaIssuer({ ...mqCreds, api_host: "https://acme-api.marqeta.com/v3" }, { sandbox: false, fetch: f }).getCardStatus("c");
  assert.equal(seen[0].url.origin, "https://acme-api.marqeta.com");
});

test("marqeta: basic auth, deterministic tokens, activation, per-user velocity controls", async () => {
  const { f, seen } = fakeFetch([
    (r) => r.method === "POST" && r.url.pathname === "/v3/users" ? { status: 201, json: { token: JSON.parse(r.body).token } } : undefined,
    (r) => r.method === "POST" && r.url.pathname === "/v3/cards" ? { status: 201, json: { token: JSON.parse(r.body).token, user_token: JSON.parse(r.body).user_token, last_four: "9876", state: "UNACTIVATED" } } : undefined,
    on("PUT", /^\/v3\/velocitycontrols\//, { error_code: "404", error_message: "not found" }, 404),
    on("POST", "/v3/velocitycontrols", {}, 201),
    on("POST", "/v3/cardtransitions", {}, 201),
  ]);
  const m = new MarqetaIssuer(mqCreds, { sandbox: true, fetch: f });
  const h = await m.createCardholder("agents+ops-1@x-card.dev");
  assert.equal(h.cardholderId, (await m.createCardholder("agents+ops-1@x-card.dev")).cardholderId, "same email, same user token");
  assert.equal(seen[0].headers.Authorization, `Basic ${btoa("app:adm")}`);
  assert.equal(seen[0].url.origin, "https://sandbox-api.marqeta.com");
  seen.length = 0;
  const a = await m.createCard({ cardholderId: h.cardholderId, nickName: "ops", controls: controls({ daily: 100 }), requestId: "req-5" });
  const b = await m.createCard({ cardholderId: h.cardholderId, nickName: "ops", controls: controls({ daily: 100 }), requestId: "req-5" });
  assert.equal(a.cardId, b.cardId, "a retried create reuses the card token");
  assert.ok(a.cardId.length <= 36);
  assert.equal(a.status, "ACTIVE");
  const vcs = seen.filter((s) => s.method === "POST" && s.url.pathname === "/v3/velocitycontrols").slice(0, 3).map((s) => JSON.parse(s.body));
  assert.deepEqual(vcs.map((v) => [v.velocity_window, v.amount_limit]), [["TRANSACTION", 25], ["DAY", 100], ["MONTH", 250]]);
  assert.deepEqual(vcs[0].association, { user_token: h.cardholderId });
  assert.equal(vcs[0].usage_limit, undefined, "no usage_limit on a TRANSACTION window");
  assert.ok(vcs.every((v) => v.token.length <= 36));
  const act = JSON.parse(seen.find((s) => s.url.pathname === "/v3/cardtransitions")!.body);
  assert.deepEqual([act.state, act.channel], ["ACTIVE", "API"]);
});

test("marqeta: response codes map to the codes the policy engine counts", () => {
  assert.equal(marqetaFailure("0000"), undefined);
  assert.equal(marqetaFailure("1830"), undefined);
  assert.equal(marqetaFailure("1832"), "MERCHANT_CATEGORY_NOT_ALLOWED");
  assert.equal(marqetaFailure("1841"), "TRANSACTION_LIMIT_EXCEEDED");
  assert.equal(marqetaFailure("1003"), "CARD_INACTIVE");
  assert.equal(marqetaFailure("4242"), "MARQETA_4242");
});

test("marqeta: freeze/unfreeze are card transitions; transactions map; balance is the program reserve", async () => {
  const { f, seen } = fakeFetch([
    on("POST", "/v3/cardtransitions", {}, 201),
    on("GET", "/v3/transactions", { data: [
      { token: "t1", type: "authorization", state: "DECLINED", card_token: "c1", amount: 40, currency_code: "USD", card_acceptor: { mcc: "5812", name: "Diner" }, response: { code: "1841" } },
      { token: "t2", type: "authorization.clearing", state: "COMPLETION", card_token: "c1", amount: 5, currency_code: "USD" },
      { token: "t3", type: "gpa.credit", state: "COMPLETION", amount: 100 },
    ] }),
    on("GET", "/v3/programreserve/balances", { available_balance: 10100, currency_code: "USD", balances: { USD: { available_balance: 10100 } } }),
  ]);
  const m = new MarqetaIssuer(mqCreds, { sandbox: true, fetch: f });
  await m.updateCard("c1", { status: "INACTIVE" });
  assert.equal(JSON.parse(seen[0].body).state, "SUSPENDED");
  const txs = await m.listTransactions("c1");
  assert.equal(txs.length, 2, "only card activity");
  assert.equal(txs[0].failure_reason, "TRANSACTION_LIMIT_EXCEEDED");
  assert.equal(txs[1].transaction_type, "CLEARING");
  assert.equal(await m.walletAvailable("USD"), 10100);
});

// ---------- registry ----------

test("registry: every adapter is listed, and Marqeta asks for its host only for Live", () => {
  assert.deepEqual(Object.keys(ADAPTERS).sort(), ["airwallex", "lithic", "marqeta", "stripe"]);
  assert.ok(!fieldsFor(ADAPTERS.marqeta, "sandbox").some((x) => x.key === "api_host"));
  assert.ok(fieldsFor(ADAPTERS.marqeta, "production").some((x) => x.key === "api_host"));
  assert.ok(!ADAPTERS.marqeta.capabilities("production").includes("mcc"), "no network MCC allow-list at Marqeta");
});
