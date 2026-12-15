// The versioned REST API (/v1), for the SDK, the CLI and anyone's backend.
// Every card operation runs through McpServer.run, the same code the MCP tools
// use, so REST and MCP can never disagree about who may do what.
//
// Who can call:
//   xk_…  an API key (apikeys.ts): the person who made it, narrowed by its scopes
//   x4c_… an agent token: one card, as its agent (payments)
//   xs_…  an email session (the console, `xcard login`): the person, all scopes
//   the admin token: everything (operator only)
// Public, no token: GET /openapi.json (= /v1/openapi.json), GET /v1/policy/:name.
import { Billing, BillingError, type Account } from "./billing.ts";
import { getProfile } from "./profile.ts";
import { parseRecords, publicRecords, type TapVerdict } from "@xcard/core";
import { precheckPayment } from "./policy/engine.ts";
import { PRICES, paid, requirements, type X402Config } from "./x402.ts";
import { ApiKeyError, SCOPES, apiKeyFor, createApiKey, listApiKeys, revokeApiKey, type Scope } from "./apikeys.ts";
import { McpServer, authenticate, type Caller } from "./mcp.ts";
import { MerchantError, Merchants, view as merchantView } from "./merchants.ts";
import { ProgramError, TERMS, cardPrice, walletMessage, type Programs, type Term } from "./programs.ts";
import { ConnectionError, type Connections } from "./issuers/connections.ts";
import { ADAPTERS, CAPABILITIES } from "./issuers/registry.ts";
import { emailCards } from "./oauth/access.ts";
import { openapi } from "./openapi.ts";
import { describeError, fullName, normalizeLabel, type CardService } from "./service.ts";
import type { Store } from "./store.ts";

export interface V1Deps {
  store: Store;
  svc: CardService;
  adminToken: string;
  /** The email behind a console session token (xs_…), or null. */
  sessionEmail(token: string): Promise<string | null>;
  origin: string;
  cors: Record<string, string>;
  merchants: Merchants;
  programs: Programs;
  connections: Connections | null;
  /** Stripe subscriptions; null = billing off on this deployment. */
  billing?: Billing | null;
  /** Paid endpoints over x402 on Base; null = off on this deployment. */
  x402: X402Config | null;
  /** x402 payee-name check: does this origin (and payTo, if given) belong to the named merchant? */
  payeeCheck(name: string, origin: string, network?: string, payTo?: string): Promise<unknown>;
  /** TAP verification of a merchant's forwarded request against X Card's agent keys. */
  tapVerify(req: Request): Promise<TapVerdict>;
}

type Who =
  | { caller: Caller; scopes: Set<Scope>; email?: string; via: "key" | "session" | "agent" | "admin" };

const ALL = new Set(Object.keys(SCOPES) as Scope[]);

const STATUS: Record<string, number> = {
  unauthorized: 401,
  billing_unavailable: 503,
  already_subscribed: 409,
  no_subscription: 409,
  stripe_error: 502,
  credentials_rejected: 422, in_use: 409, not_configured: 503, disconnected: 409, not_supported: 409, issuer_not_ready: 409,
  not_verified: 422, needs_review: 409, bad_signature: 403, wrong_payer: 403, no_wallet: 409, suspended: 409,
  forbidden: 403, not_holder: 403, not_approver: 403, not_email_approver: 403, approver_cannot_sign: 403, insufficient_scope: 403,
  not_found: 404,
  exists: 409, already_decided: 409, claimed: 409, busy: 409, frozen: 409, limit_reached: 409, too_many_keys: 409, policy_changed: 409,
  internal: 500,
};
const statusOf = (code: string) => STATUS[code] ?? (code.startsWith("airwallex_") ? 502 : 400);

export async function handleV1(req: Request, path: string, d: V1Deps): Promise<Response> {
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...d.cors } });
  const fail = (code: string, message: string) => json({ error: { code, message } }, statusOf(code));
  const method = req.method;

  // Awaited here so a rejected handler lands in the catch below.
  try {
    return await route();
  } catch (e) {
    if (e instanceof ApiKeyError || e instanceof MerchantError || e instanceof ConnectionError || e instanceof ProgramError) return fail(e.code, e.message);
    if (e instanceof BodyError) return fail("bad_input", e.message);
    const err = describeError(e);
    return fail(err.code, err.message);
  }

  async function route(): Promise<Response> {
    // Public.
    if ((path === "/v1/openapi.json" || path === "/openapi.json") && method === "GET") return json(openapi(d.origin));
    const pol = path.match(/^\/v1\/policy\/([a-z0-9.-]+)$/);
    if (pol && method === "GET") {
      const label = normalizeLabel(pol[1]);
      const records = publicRecords(await d.store.getRecords(label));
      return records ? json({ name: fullName(label), records }) : fail("not_found", `${fullName(label)} has no card`);
    }

    // Paid over x402 (USDC on Base). A request without payment gets the 402 at once, so
    // catalogs can probe with no body; one with payment has its input checked before
    // verify and settle, so nobody pays for a bad request.
    if (path === "/v1/x402" && method === "GET") {
      return json(d.x402
        ? {
            enabled: true,
            endpoints: Object.fromEntries(Object.entries(PRICES).map(([k, p]) => [`POST /v1/x402/${k}`, { usdc: Number(p.amount) / 1e6, description: p.description, accepts: [requirements(d.x402!, p)] }])),
            card_programs: {
              setup: "POST /v1/x402/cards {name, term, policy, issuer_ref?}",
              renew: "POST /v1/x402/cards/{name}/renew {term}",
              terms_usdc: Object.fromEntries(Object.entries(TERMS).map(([k, t]) => [`${k}_months`, Number(t.amount) / 1e6])),
              register: "a program is registered first (free): POST /v1/programs/claims, then verify, then add the paying wallet",
            },
          }
        : { enabled: false });
    }
    // Card programs, paid per term. Settled before the card is made (it can't be undone);
    // the payer must be a wallet registered to the card's program, checked before settling.
    const renewing = path.match(/^\/v1\/x402\/cards\/([^/]+)\/renew$/);
    if ((path === "/v1/x402/cards" || renewing) && method === "POST") {
      if (!d.x402) return fail("not_configured", "paid endpoints aren't enabled on this deployment");
      const hasPayment = Boolean(req.headers.get("PAYMENT-SIGNATURE") || req.headers.get("X-PAYMENT"));
      let b: Record<string, unknown> = {};
      try {
        b = await body(req);
      } catch (e) {
        if (hasPayment) throw e;
      }
      const term = (Number(b.term) in TERMS ? Number(b.term) : 3) as Term;
      const price = {
        ...cardPrice(renewing ? "renew" : "setup", term),
        // One catalog entry for every card's renewal, not one per card.
        ...(renewing ? { route: { template: "/v1/x402/cards/:name/renew", params: { name: decodeURIComponent(renewing[1]) } } } : {}),
      };
      if (!hasPayment) return paid(req, d.x402, price, d.cors, async () => { throw new Error("unreachable: no payment"); });
      const prep = renewing
        ? await d.programs.prepareRenew(decodeURIComponent(renewing[1]), b)
        : await d.programs.prepareSetup(b);
      let locked = false;
      const settleFirst = {
        async precheck(v: { payer?: string }) {
          try {
            d.programs.assertPayer(prep.program, v.payer);
          } catch (e) {
            return fail((e as ProgramError).code, (e as ProgramError).message);
          }
          if (!(await d.programs.lock(prep.name))) return fail("busy", `${prep.name} is being set up or renewed; try again in a minute (nothing was charged)`);
          locked = true;
          return null;
        },
        owed: (receipt: Record<string, unknown>, v: { payer?: string }, why: string) => d.programs.owed(receipt, v.payer, prep.name, why),
      };
      try {
        return await paid(req, d.x402, price, d.cors, async () => {
          const out = "t" in prep ? await d.programs.renew(prep) : await d.programs.setup(prep);
          return json(out, "t" in prep ? 200 : 201);
        }, { settleFirst });
      } finally {
        if (locked) await d.programs.unlock(prep.name);
      }
    }

    const x = path.match(/^\/v1\/x402\/(payee-check|tap-verify|policy-check)$/);
    if (x && method === "POST") {
      if (!d.x402) return fail("not_configured", "paid endpoints aren't enabled on this deployment");
      if (!req.headers.get("PAYMENT-SIGNATURE") && !req.headers.get("X-PAYMENT")) {
        return paid(req, d.x402, PRICES[x[1]], d.cors, async () => { throw new Error("unreachable: no payment"); });
      }
      const b = await body(req);
      const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string).trim() : "");
      let work: () => Promise<Response>;
      if (x[1] === "payee-check") {
        const name = str("name").toLowerCase();
        const origin = str("origin");
        const network = str("network") || undefined;
        const payTo = str("pay_to") || undefined;
        if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name) || !/^https?:\/\/[^/]+/.test(origin)) return fail("bad_input", "name (an ENS name) and origin (https://…) are required");
        if ((network && !/^eip155:[1-9][0-9]*$/.test(network)) || (payTo && !/^0x[0-9a-fA-F]{40}$/.test(payTo)) || Boolean(network) !== Boolean(payTo)) return fail("bad_input", "pass network (eip155:<id>) and pay_to (0x…) together, or neither");
        work = async () => json(await d.payeeCheck(name, origin, network, payTo));
      } else if (x[1] === "tap-verify") {
        const url = str("url");
        const headers = b.headers as Record<string, unknown> | undefined;
        if (!/^https:\/\//.test(url) || !headers || typeof headers !== "object") return fail("bad_input", "url (the request the agent made) and headers (incl. signature-input and signature) are required");
        const h = new Headers();
        for (const [k, v] of Object.entries(headers)) if (typeof v === "string") h.set(k, v);
        const forwarded = new Request(url, { method: str("method") || "GET", headers: h });
        work = async () => json(await d.tapVerify(forwarded));
      } else {
        const amount = Number(b.amount);
        const currency = str("currency").toUpperCase();
        const mcc = str("mcc");
        if (!Number.isFinite(amount) || amount <= 0 || !/^[A-Z]{3}$/.test(currency) || !/^\d{4}$/.test(mcc)) return fail("bad_input", "amount, currency (USD) and mcc (4 digits) are required");
        const label = normalizeLabel(str("name"));
        const records = await d.store.getRecords(label);
        if (!records) return fail("not_found", `${fullName(label)} has no card`);
        work = async () => {
          const policy = parseRecords(records);
          if (policy.status === "frozen") return json({ name: fullName(label), ok: false, code: "FROZEN", reason: "the card is frozen" });
          return json({ name: fullName(label), ...precheckPayment(policy, { amount, currency, mcc }) });
        };
      }
      return paid(req, d.x402, PRICES[x[1]], d.cors, work);
    }

    const pubProgram = path.match(/^\/v1\/programs\/([a-z0-9-]+)(\/wallet-message)?$/);
    if (pubProgram && method === "GET") {
      const p = await d.programs.get(pubProgram[1]);
      if (!p) return fail("not_found", `${pubProgram[1]}.xcard.eth isn't a card program`);
      if (!pubProgram[2]) return json(d.programs.publicView(p));
      const address = new URL(req.url).searchParams.get("address") ?? "";
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return fail("bad_input", "pass ?address=0x…");
      return json({ message: walletMessage(p.slug, address) });
    }

    const pubMerchant = path.match(/^\/v1\/merchants\/([a-z0-9-]+)(\/payto-message)?$/);
    if (pubMerchant && method === "GET") {
      const m = await d.merchants.get(pubMerchant[1]);
      if (!m) return fail("not_found", `${pubMerchant[1]}.xcard.eth isn't a merchant name`);
      if (!pubMerchant[2]) return json(merchantView(m));
      const u = new URL(req.url);
      const network = u.searchParams.get("network") ?? "";
      const address = u.searchParams.get("address") ?? "";
      if (!/^eip155:[1-9][0-9]*$/.test(network) || !/^0x[0-9a-fA-F]{40}$/.test(address)) return fail("bad_input", "pass ?network=eip155:<chain id>&address=0x…");
      return json({ message: Merchants.paytoMessage(m.slug, network, address) });
    }

    // Public: which issuers can be connected and what each enforces.
    if (path === "/v1/issuers" && method === "GET") {
      return json({
        issuers: Object.values(ADAPTERS).map((a) => ({ id: a.id, name: a.name, fields: a.fields, environments: a.environments, capabilities: Object.fromEntries(a.environments.map((e) => [e, a.capabilities(e)])) })),
        capabilities: CAPABILITIES,
      });
    }
    const token = (req.headers.get("Authorization") ?? "").match(/^Bearer\s+(\S+)$/i)?.[1] ?? "";
    if (!token) return fail("unauthorized", "send Authorization: Bearer <API key, agent token or session>");

    // Billing is a person's decision: a signed-in session only, never an API key or agent token.
    if (path === "/v1/billing" || path.startsWith("/v1/billing/")) {
      const email = await d.sessionEmail(token);
      if (!email) return fail("unauthorized", "billing is managed from a signed-in session (the console), not with a key");
      if (!d.billing) return fail("billing_unavailable", "billing isn't set up on this deployment");
      const org = await d.store.orgOf(email);
      const account: Account = org ? { kind: "org", slug: org.slug, name: org.name } : { kind: "user", email };
      try {
        if (path === "/v1/billing" && method === "GET") {
          const used = org ? (await d.store.orgIndex(org.slug)).length : await d.svc.accountIssuedCount(email);
          return json(await d.billing.view(account, used, org ? org.caps.cards : 0));
        }
        if (path === "/v1/billing/checkout" && method === "POST") {
          const p = await getProfile(d.store, email);
          // The Stripe customer's name: the company, else the person's own name or company.
          const customerName = org ? org.name : p?.company || p?.name;
          return json(await d.billing.checkout(account, ((await body(req)) as { plan?: unknown }).plan, email, customerName));
        }
        if (path === "/v1/billing/portal" && method === "POST") return json(await d.billing.portal(account));
      } catch (e) {
        if (e instanceof BillingError) return fail(e.code, e.message);
        throw e;
      }
      return fail("not_found", "no such route");
    }

    // Keys are managed by a signed-in person only: a key can't mint or revoke keys.
    if (path === "/v1/keys" || path.startsWith("/v1/keys/")) {
      const email = await d.sessionEmail(token);
      if (!email) return fail("unauthorized", "API keys are managed from a signed-in session (the console or `xcard login`), not with a key");
      if (path === "/v1/keys" && method === "GET") return json({ keys: await listApiKeys(d.store, email), scopes: SCOPES });
      if (path === "/v1/keys" && method === "POST") return json(await createApiKey(d.store, email, (await body(req)) as { name?: unknown; scopes?: unknown }), 201);
      const k = path.match(/^\/v1\/keys\/([0-9a-f]{8})$/);
      if (k && method === "DELETE") {
        await revokeApiKey(d.store, email, k[1]);
        return json({ revoked: k[1] });
      }
      return fail("not_found", "no such route");
    }

    const who = await identify(token, d);
    if (!who) return fail("unauthorized", "unknown or revoked token");
    const mcp = new McpServer(d.svc, d.store, who.caller, d.origin);
    const run = async (tool: string, args: Record<string, unknown>, scope: Scope, status = 200) => {
      if (!who.scopes.has(scope)) return fail("insufficient_scope", `this key lacks the ${scope} scope`);
      // ui_only holds what the MCP keeps out of the model's view (a new card's agent token);
      // a REST caller is the person or system that asked for it, so it gets it.
      // note is guidance for a model in a chat; REST callers get data only.
      const { ui_only, note: _note, ...data } = await mcp.run(tool, args);
      return json({ ...data, ...(ui_only as object | undefined) }, status);
    };

    if (path === "/v1/me" && method === "GET") {
      return json({
        via: who.via,
        ...(who.email ? { email: who.email } : {}),
        ...(who.caller.kind === "agent" ? { card: fullName(who.caller.label) } : {}),
        scopes: [...who.scopes],
        ...(who.email ? { org: orgView(await d.store.orgOf(who.email)) } : {}),
      });
    }

    if (path === "/v1/merchants" || path.startsWith("/v1/merchants/")) {
      if (!who.email) return fail("forbidden", "merchant names belong to a person: use an API key or a signed-in session");
      if (!who.scopes.has("merchants:write")) return fail("insufficient_scope", "this key lacks the merchants:write scope");
      const email = who.email;
      if (path === "/v1/merchants" && method === "GET") return json({ merchants: await d.merchants.mine(email) });
      if (path === "/v1/merchants/claims" && method === "POST") return json(await d.merchants.claim(email, (await body(req)).domain), 201);
      const v = path.match(/^\/v1\/merchants\/claims\/([0-9a-f-]{36})\/verify$/);
      if (v && method === "POST") return json(await d.merchants.verify(email, v[1]));
      const m = path.match(/^\/v1\/merchants\/([a-z0-9-]+)(\/payto(?:\/([^/]+))?)?$/);
      if (m && !m[2] && method === "PATCH") return json(await d.merchants.setOrigins(email, m[1], (await body(req)).origins));
      if (m && !m[2] && method === "DELETE") {
        await d.merchants.remove(email, m[1]);
        return json({ removed: `${m[1]}.xcard.eth` });
      }
      if (m && m[2] && !m[3] && method === "POST") return json(await d.merchants.addPayto(email, m[1], await body(req)));
      if (m && m[3] && method === "DELETE") return json(await d.merchants.removePayto(email, m[1], decodeURIComponent(m[3])));
      return fail("not_found", "no such route; see /v1/openapi.json");
    }

    if (path === "/v1/programs" || path.startsWith("/v1/programs/")) {
      if (!who.email) return fail("forbidden", "card programs belong to a person: use an API key or a signed-in session");
      if (!who.scopes.has("programs:write")) return fail("insufficient_scope", "this key lacks the programs:write scope");
      const email = who.email;
      if (path === "/v1/programs" && method === "GET") return json({ programs: await d.programs.mine(email) });
      if (path === "/v1/programs/claims" && method === "POST") return json(await d.programs.claim(email, (await body(req)).domain), 201);
      const v = path.match(/^\/v1\/programs\/claims\/([0-9a-f-]{36})\/verify$/);
      if (v && method === "POST") return json(await d.programs.verify(email, v[1]));
      const w = path.match(/^\/v1\/programs\/([a-z0-9-]+)\/wallets(?:\/(0x[0-9a-fA-F]{40}))?$/);
      if (w && !w[2] && method === "POST") return json(await d.programs.addWallet(email, w[1], await body(req)));
      if (w && w[2] && method === "DELETE") return json(await d.programs.removeWallet(email, w[1], w[2]));
      const pc = path.match(/^\/v1\/programs\/([a-z0-9-]+)\/cards$/);
      if (pc && method === "GET") return json({ cards: await d.programs.cards(email, pc[1]) });
      const h = path.match(/^\/v1\/programs\/([a-z0-9-]+)\/webhook$/);
      if (h && method === "PUT") return json(await d.programs.setWebhook(email, h[1], (await body(req)).url));
      return fail("not_found", "no such route; see /v1/openapi.json");
    }

    // A company's issuer account. Credentials are a person's to set: a session only, never a key.
    if (path === "/v1/org/issuer") {
      const org = who.email ? await d.store.orgOf(who.email) : null;
      if (!org) return fail("forbidden", "only a company's operator manages its issuer connection");
      if (!d.connections) return fail("not_configured", "issuer connections aren't configured on this deployment");
      if (method === "GET") {
        const c = await d.connections.get(org.slug);
        return json({ org: org.slug, connection: c ? d.connections.view(c) : null, note: c ? undefined : "No issuer connected: new cards are test cards that can't spend real money. Connect your issuer to issue real cards and link the ones you have." });
      }
      if (who.via !== "session") return fail("forbidden", "issuer credentials are set from a signed-in session (the console or `xcard login`), never with an API key");
      if (method === "PUT") return json({ org: org.slug, connection: await d.connections.connect(org.slug, who.email!, await body(req)) });
      if (method === "DELETE") {
        await d.connections.disconnect(org.slug);
        return json({ org: org.slug, connection: null });
      }
    }

    if (path === "/v1/cards" && method === "GET") return run("list_cards", {}, "cards:read");
    if (path === "/v1/cards" && method === "POST") {
      const b = await body(req);
      return run("issue_card", { ...b, submit: true }, "cards:write", 201);
    }
    const card = path.match(/^\/v1\/cards\/([a-z0-9.-]+)(\/[a-z-]+)?$/);
    if (card) {
      const name = card[1];
      const sub = card[2] ?? "";
      if (sub === "" && method === "GET") return run("get_card", { name }, "cards:read");
      if (sub === "/transactions" && method === "GET") return run("list_transactions", { name }, "cards:read");
      if (sub === "/policy" && method === "PATCH") return run("update_policy", { ...(await body(req)), name }, "cards:write");
      if (sub === "/freeze" && method === "POST") return run("freeze", { ...(await body(req)), name }, "cards:write");
      if (sub === "/unfreeze") return fail("forbidden", "unfreezing is for a person in the console, never an API key");
      if (sub === "/pay" && method === "POST") return run("pay", { ...(await body(req)), name }, "payments:write");
      if (sub === "/funding" && method === "POST") return run("request_funding", { ...(await body(req)), name }, "payments:write");
      if (sub === "/sign-request" && method === "POST") return run("sign_request", { ...(await body(req)), name }, "payments:write");
    }
    const appr = path.match(/^\/v1\/approvals\/([0-9a-f-]{36})$/);
    if (appr) {
      if (method === "GET") return run("get_approval", { approval_id: appr[1] }, "cards:read");
      return fail("forbidden", "approvals are decided by the approver on the approval page, never with a token");
    }
    if (path === "/v1/batches" && method === "POST") return run("issue_cards", { csv: (await body(req)).csv }, "batches:write", 201);
    const batch = path.match(/^\/v1\/batches\/([0-9a-f-]{36})(\/start)?$/);
    if (batch && method === "GET" && !batch[2]) return run("issue_cards", { batch_id: batch[1] }, "batches:write");
    if (batch && method === "POST" && batch[2]) return run("issue_cards", { batch_id: batch[1], submit: true }, "batches:write");

    return fail("not_found", "no such route; see /v1/openapi.json");
  }
}

async function identify(token: string, d: V1Deps): Promise<Who | null> {
  const key = await apiKeyFor(d.store, token);
  if (key) return { caller: await ownerCaller(key.email, d.store), scopes: new Set(key.scopes as Scope[]), email: key.email, via: "key" };
  if (token.startsWith("xs_")) {
    const email = await d.sessionEmail(token);
    return email ? { caller: await ownerCaller(email, d.store), scopes: ALL, email, via: "session" } : null;
  }
  const caller = await authenticate(new Request("https://x/", { headers: { Authorization: `Bearer ${token}` } }), d.store, d.adminToken);
  if (!caller) return null;
  if (caller.kind === "admin") return { caller, scopes: ALL, via: "admin" };
  // An agent token is its card's agent: it reads its card and pays, nothing else.
  return { caller, scopes: new Set<Scope>(["cards:read", "payments:write"]), via: "agent" };
}

/** Same reach as the connector's "All my cards" grant for an email, worked out live. */
async function ownerCaller(email: string, store: Store): Promise<Caller> {
  return { kind: "owner", email, labels: (await emailCards(email, store)).map((c) => c.label) };
}

const orgView = (o: { slug: string; name: string } | null) => (o ? { slug: o.slug, name: o.name } : null);

class BodyError extends Error {}
async function body(req: Request): Promise<Record<string, unknown>> {
  if (!req.body) return {};
  const b = await req.json().catch(() => { throw new BodyError("body must be JSON"); });
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new BodyError("body must be a JSON object");
  return b as Record<string, unknown>;
}
