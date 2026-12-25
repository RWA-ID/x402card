// The app: every route except OAuth (worker.ts wraps it and owns /mcp in production).
//   /gateway/...           CCIP-Read gateway for *.x402card.eth and *.xcard.eth (public)
//   /mcp                   MCP server for agents (bearer token)
//   /v1/*                  versioned REST API for the SDK and CLI (v1.ts; spec at /v1/openapi.json)
//   /auth/email/start      POST {email}: mail a 6-digit sign-in code (demo accounts, email approvers)
//   /auth/email/verify     POST {email, code}: a session token (xs_…) for the console
//   /auth/signout          POST: end the session in the Bearer header
//   /api/*                 the console. Admin token = every card; a session (xs_…) = that account's cards:
//   /api/me                who the session is, and the demo caps
//   /api/names/:name       is this card name free?
//   /api/approvals[/:id]   list / decide escalated requests (an account decides those whose approver is its email)
//   /api/cards             GET cards with records + pending count; POST issue a card {name, policy}
//   /api/orgs              POST create or replace a company {slug, name, operators[], caps?} (admin token)
//   /api/merchants/:slug/level  POST {level: domain|business}: a person reviewed the business behind a self-serve merchant name (admin token)
//   /api/merchants         POST give a merchant <slug>.xcard.eth listing its origins {slug, name, origins[]} (admin token)
//   /api/requests          GET access requests from the site (admin token)
//   /api/x402/owed         GET x402 payments owed a refund (?all=1 incl. resolved); POST /api/x402/owed/:tx/resolve {note} (admin token)
//   /api/cards/:name/unfreeze   human-only unfreeze
//   /api/cards/:name/simulate   sandbox: a merchant charges the card directly, skipping the pre-check (admin token)
//   /api/cards/:name/check      run the anomaly rules now instead of waiting for cron (admin token)
//   /public/cards/:name    public ENS records for a name (same data the gateway serves)
//   /approvals/:id         GET an approval + the EIP-712 typed data card.approver signs; POST {approve, signature} decides it (no token: the signature is the authority)
//   /public/feed           recent policy events across cards, for the demo site
//   /public/requests       POST a company or merchant asks for access: holds the name for 30 days, grants nothing
//   /keys[?keyID=]         Visa TAP public keys as a JWK set (the spec's Public Key Retrieval)
//   /keys/:keyid           the same key in the agent-registry shape Visa's reference merchant fetches
//   /demo-merchant/*       a merchant that verifies TAP signatures, for the demo
//   cron (every minute)    anomaly check -> freeze
import { createPublicClient, fallback, http, verifyMessage, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { base, mainnet } from "viem/chains";
import { verifyPayee, viemReader } from "@x402identity/payee";
import { AirwallexClient, KvTokenStore } from "./airwallex/client.ts";
import { AuthError, EmailAuth } from "./auth/email.ts";
import { FROM_APPROVALS, FROM_HELLO, REQUESTS_INBOX, accessRequestEmail, approvalEmail, claimEmail, resendMailer, type Mailer } from "./auth/mail.ts";
import { RESERVED_KEYS, RESERVED_LABELS, gatewayResponse } from "./ens/gateway.ts";
import { McpServer, authenticate, issueAccountWithToken, issueWithToken, mintAgentToken } from "./mcp.ts";
import { ensApproverAuth } from "./policy/approver.ts";
import { describeChanges } from "@xcard/core";
import { isEmail, maskEmail, publicRecords, type TextRecords } from "@xcard/core";
import { ensPayeeChecker } from "./policy/payee.ts";
import { b64, fromB64, tapSigner, type TapSigner } from "@xcard/core";
import { verifyTap } from "@xcard/core";
import { handleV1 } from "./v1.ts";
import { Billing, stripeApi } from "./billing.ts";
import { getProfile, saveProfile } from "./profile.ts";
import { MerchantError, Merchants, liveProbe } from "./merchants.ts";
import { Connections } from "./issuers/connections.ts";
import { x402Config } from "./x402.ts";
import { AttachedIssuer, ProgramError, Programs } from "./programs.ts";
import { AirwallexIssuer, CardService, DEMO_CARDS, ORG_DEFAULT_CAPS, ServiceError, cardNamespace, describeError, fullName, labelOfKey, normalizeLabel, topLevelTaken } from "./service.ts";
import { Store } from "./store.ts";
import { advanceBatch, advanceRunning, batchFor, batchView, previewBatch, startBatch } from "./batch.ts";
import { FakeIssuer } from "./testing.ts";
import { domainCheck } from "./domaincheck.ts";

export interface Env {
  KV: KVNamespace;
  GATEWAY_SIGNER_KEY: string;
  PARENT_ADDR?: string;
  AWX_CLIENT_ID: string;
  AWX_API_KEY: string;
  MCP_ADMIN_TOKEN: string;
  APPROVAL_SECRET: string;
  CARDHOLDER_EMAIL?: string;
  /** Where humans approve escalations; {id} is replaced. */
  APPROVAL_URL?: string;
  /** Ethereum mainnet RPC for the payee gate's ENS reads. Public RPCs throttle Workers; a failed read holds the payment, never passes it. */
  ETH_RPC_URL?: string;
  /** Base RPC for merchant payout-wallet signatures from smart wallets; a public endpoint when unset. */
  BASE_RPC_URL?: string;
  /** 64 hex chars: encrypts companies' issuer credentials (issuers/connections.ts). Unset = companies can't connect an issuer. */
  CONNECTIONS_KEY?: string;
  /** Paid endpoints (x402.ts): the payout wallet on Base, and the facilitator that verifies and settles. Both unset = off. */
  X402_PAY_TO?: string;
  X402_FACILITATOR_URL?: string;
  X402_FACILITATOR_AUTH?: string;
  /** Coinbase CDP facilitator: the API key id (var) and its Ed25519 secret (secret). */
  X402_CDP_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  /** Visa TAP signing key: an Ed25519 private JWK (scripts/tap-keygen.ts). */
  TAP_PRIVATE_KEY?: string;
  /** Local dev only (`wrangler dev --var ISSUER:fake`): in-memory issuer instead of Airwallex. */
  ISSUER?: string;
  /** OAuth grants, clients and tokens for MCP clients (worker.ts; @cloudflare/workers-oauth-provider). */
  OAUTH_KV?: KVNamespace;
  /** Operator wallets, comma-separated: signing in with one grants every card over OAuth. */
  OPERATORS?: string;
  /** More origins for shop.xcard.eth's org.x402.origins, space-separated (custom domains of this Worker). */
  DEMO_MERCHANT_ORIGINS?: string;
  /** Resend, for sign-in codes and approval emails from x-card.dev. Without it (local dev only) codes come back in the response. */
  RESEND_API_KEY?: string;
  /** Where refund alerts go; hello@x-card.dev if unset. */
  ALERT_EMAIL?: string;
  /** Stripe Billing (billing.ts). Secrets: STRIPE_SECRET_KEY (a restricted key), STRIPE_WEBHOOK_SECRET. Without the key, billing is off. */
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** From scripts/stripe-setup.ts. */
  STRIPE_PRICE_TEAM?: string;
  STRIPE_PRICE_BUSINESS?: string;
  STRIPE_PORTAL_CONFIG?: string;
  /** Where Checkout and the portal return to. Default https://x-card.dev. */
  SITE_URL?: string;
}

/** The mailer, or undefined in local dev; a deployed Worker without a key refuses to sign anyone in. */
function mailer(env: Env): Mailer | undefined {
  if (env.RESEND_API_KEY) return resendMailer(env.RESEND_API_KEY);
  if (env.ISSUER === "fake") return undefined;
  throw new AuthError("mail_unavailable", "email sign-in isn't configured on this deployment", 503);
}

export function emailAuth(env: Env, store: Store): EmailAuth {
  return new EmailAuth({ store, mailer: mailer(env), secret: env.APPROVAL_SECRET });
}

// One fake per isolate, so local dev keeps state between requests.
let fakeIssuer: FakeIssuer | undefined;
// The imported TAP key, per isolate (keyed by the secret, so a rotation takes effect).
let tapCache: { secret: string; signer: Promise<TapSigner> } | undefined;

function tap(env: Env): (() => Promise<TapSigner>) | undefined {
  const secret = env.TAP_PRIVATE_KEY;
  if (!secret) return undefined;
  return () => {
    if (tapCache?.secret !== secret) tapCache = { secret, signer: tapSigner(secret) };
    return tapCache.signer;
  };
}

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Protocol-Version, Signature-Input, Signature",
};

/** Public RPCs, used when ours is unset or failing (outage, quota, a suspended account). */
const ETH_BACKUP_RPCS = ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"];
const BASE_BACKUP_RPCS = ["https://base-rpc.publicnode.com", "https://mainnet.base.org"];

const rpcs = (own: string | undefined, backups: string[]) => fallback([...(own ? [own] : []), ...backups].map((u) => http(u)));

/** Mainnet client for ENS reads and signature checks (payee gate, approvers, sign-in). */
export function ethClient(env: Pick<Env, "ETH_RPC_URL">): PublicClient {
  return createPublicClient({ chain: mainnet, transport: rpcs(env.ETH_RPC_URL, ETH_BACKUP_RPCS) }) as PublicClient;
}

/**
 * Where a plain-http request should go instead, or null. The OAuth library throws on an
 * http issuer, so without this every http:// request is a 500. Loopback stays: wrangler dev.
 */
export function httpsRedirect(url: URL): Response | null {
  if (url.protocol !== "http:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
  const to = new URL(url);
  to.protocol = "https:";
  to.port = "";
  // 308 keeps the method and body.
  return new Response(null, { status: 308, headers: { Location: to.href } });
}

/**
 * Self-serve merchant names. A slug is free unless it's reserved, a card, a company,
 * or held by a request under review or an operator-listed merchant (merchants.ts
 * handles its own listings).
 */
export function merchants(env: Env, store: Store): Merchants {
  return new Merchants({
    store,
    probe: liveProbe,
    async slugFree(slug) {
      if (RESERVED_LABELS.has(slug)) return false;
      const key = `${slug}.${DEMO_CARDS.parent}`;
      if (RESERVED_KEYS.has(key) || (await store.getCard(key)) || (await store.getOrg(slug))) return false;
      return !(await store.getHold(slug));
    },
    verifySignature: merchantsVerify(env),
  });
}

/** Ethereum and Base check smart wallets too (ERC-1271/6492); other EVM chains, EOAs only. */
function merchantsVerify(env: Env) {
  const baseClient = createPublicClient({ chain: base, transport: rpcs(env.BASE_RPC_URL, BASE_BACKUP_RPCS) });
  return async (network: string, address: Address, message: string, signature: Hex) => {
    if (network === "eip155:1") return ethClient(env).verifyMessage({ address, message, signature });
    if (network === "eip155:8453") return baseClient.verifyMessage({ address, message, signature });
    return verifyMessage({ address, message, signature });
  };
}

/** Issuers' card programs (programs.ts). svc is passed lazily: the service builds attached issuers from this. */
export function programs(env: Env, store: Store, svc: () => CardService): Programs {
  const ms = merchants(env, store);
  return new Programs({
    store,
    probe: liveProbe,
    svc,
    async slugFree(slug, domain) {
      if (RESERVED_LABELS.has(slug)) return false;
      const key = `${slug}.${DEMO_CARDS.parent}`;
      if (RESERVED_KEYS.has(key) || (await store.getCard(key)) || (await store.getOrg(slug))) return false;
      const hold = await store.getHold(slug);
      if (!hold) return true;
      // The same company may list its merchant name and run a card program under it.
      const m = await ms.get(slug);
      return hold.kind === "merchant" && m?.domain === domain;
    },
    verifySignature: (network, address, message, signature) => merchantsVerify(env)(network, address, message, signature),
    mintAgentToken: (label) => mintAgentToken(store, label),
    ...(env.RESEND_API_KEY ? { mail: resendMailer(env.RESEND_API_KEY) } : {}),
    alertTo: env.ALERT_EMAIL ?? REQUESTS_INBOX,
  });
}

/** Subscriptions (billing.ts); off (null) without STRIPE_SECRET_KEY and both prices. */
export function billing(env: Env, store: Store): Billing | null {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PRICE_TEAM || !env.STRIPE_PRICE_BUSINESS) return null;
  return new Billing({
    store,
    stripe: stripeApi(env.STRIPE_SECRET_KEY),
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    prices: { team: env.STRIPE_PRICE_TEAM, business: env.STRIPE_PRICE_BUSINESS },
    portalConfig: env.STRIPE_PORTAL_CONFIG,
    siteUrl: env.SITE_URL ?? "https://x-card.dev",
    ...(env.RESEND_API_KEY ? { mail: resendMailer(env.RESEND_API_KEY) } : {}),
    alertTo: env.ALERT_EMAIL ?? REQUESTS_INBOX,
  });
}

/** Companies' own issuer accounts, or null when this deployment has no CONNECTIONS_KEY. */
/** site/www/brand/favicon.svg */
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0A0B0D"></rect><g transform="translate(3 3) scale(0.5417)"><circle cx="14" cy="14" r="6" fill="#ECEEF1"></circle><circle cx="34" cy="14" r="6" fill="#ECEEF1"></circle><circle cx="14" cy="34" r="6" fill="#ECEEF1"></circle><path d="M29 29l10 10M39 29l-10 10" stroke="#4A90FF" stroke-width="4.5" stroke-linecap="round"></path></g></svg>`;

export function connections(env: Env, store: Store): Connections | null {
  return env.CONNECTIONS_KEY ? new Connections(store, env.KV, env.CONNECTIONS_KEY) : null;
}

export function service(env: Env, store: Store, origin?: string): CardService {
  const issuer =
    env.ISSUER === "fake"
      ? (fakeIssuer ??= new FakeIssuer())
      : new AirwallexIssuer(
          new AirwallexClient({ clientId: env.AWX_CLIENT_ID, apiKey: env.AWX_API_KEY, tokenStore: new KvTokenStore(env.KV) }),
        );
  const eth = ethClient(env);
  const send = env.RESEND_API_KEY ? resendMailer(env.RESEND_API_KEY) : undefined;
  const conns = connections(env, store);
  const bill = billing(env, store);
  let svc: CardService;
  const progs = programs(env, store, () => svc);
  svc = new CardService(store, issuer, {
    issuers: {
      async forCard(org, id) {
        if (id === `program:${org}`) return new AttachedIssuer(store, progs, org);
        if (!conns) throw new ServiceError("disconnected", "issuer connections aren't configured on this deployment");
        return conns.issuer(org, id);
      },
      async forNew(org) {
        const c = conns ? await conns.get(org) : null;
        if (c && conns) return { issuer: await conns.issuer(org, c.id), connection: c.id };
        // A card program without its own issuer account: attached cards.
        if (await progs.get(org)) return { issuer: new AttachedIssuer(store, progs, org), connection: `program:${org}` };
        return null;
      },
    },
    ...(send ? {
      sendClaim: async (c) => {
        const r = c.records;
        const cur = (r["card.currencies"] || "USD").split(",")[0];
        const limits: [string, string][] = [["per transaction", `${r["card.limit.tx"]} ${cur}`], ...(r["card.limit.daily"] ? [["per day", `${r["card.limit.daily"]} ${cur}`] as [string, string]] : []), ["per month", `${r["card.limit.monthly"]} ${cur}`]];
        await send({ from: FROM_APPROVALS, ...claimEmail({ to: c.to, card: c.card, last4: c.last4, org: c.org, limits, approver: r["card.approver"] ?? "", url: c.url, expiresAt: c.expiresAt }) });
      },
      notify: async (a, card) => {
        const [why, ...rest] = a.reason.split(" · ");
        await send({ from: FROM_APPROVALS, ...approvalEmail({
          to: a.approver,
          card: card.name,
          last4: card.last4,
          kind: a.kind ?? "funding",
          amount: a.amount,
          currency: a.currency,
          why,
          purpose: a.payment ? a.payment.purpose : rest.join(" · ") || undefined,
          merchant: a.payment?.merchant,
          changes: a.policy ? describeChanges(a.policy.changes) : undefined,
          url: card.approvalUrl ?? `https://x-card.dev/approve#${a.id}`,
          expiresAt: a.expiresAt,
        }) });
      },
    } : {}),
    ...(bill ? { cardLimit: (account, floor) => bill.cardLimit(account, floor) } : {}),
    approvalSecret: env.APPROVAL_SECRET,
    cardholderEmail: env.CARDHOLDER_EMAIL ?? "agents@x402card.dev",
    approvalUrl: env.APPROVAL_URL,
    tap: tap(env),
    ...(origin ? { tapKeysUrl: `${origin}/keys` } : {}),
    checkPayee: ensPayeeChecker(viemReader(eth)),
    approverAuth: ensApproverAuth(eth),
  });
  return svc;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...CORS } });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const store = new Store(env.KV);

    if (req.method === "OPTIONS") return new Response(null, { headers: { ...CORS, "Access-Control-Max-Age": "7200" } });
    if (path === "/health") return json({ ok: true });

    if (path.startsWith("/gateway")) {
      // ENS records are public: an email approver is served masked.
      const masked = { getRecords: async (k: string) => publicRecords(await store.getRecords(k)) };
      return gatewayResponse(req, path, masked, env.GATEWAY_SIGNER_KEY as Hex, {
        parentAddr: env.PARENT_ADDR as Address | undefined,
        // The gateway is reached on the URL set on-chain, so list the custom domains too.
        selfOrigin: [...new Set([url.origin, ...(env.DEMO_MERCHANT_ORIGINS ?? "").split(/\s+/).filter(Boolean)])].join(" "),
      });
    }

    // The brand icon, so x402 catalogs (x402scan, Bazaar) can show it for this origin.
    if ((path === "/favicon.svg" || path === "/favicon.ico") && (req.method === "GET" || req.method === "HEAD")) {
      return new Response(req.method === "HEAD" ? null : FAVICON_SVG, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
    }
    if ((path === "/keys" || path.startsWith("/keys/")) && req.method === "GET") {
      const signer = await tap(env)?.();
      if (!signer) return json({ error: "TAP is not configured" }, 404);
      const wanted = path.startsWith("/keys/") ? decodeURIComponent(path.slice(6)) : url.searchParams.get("keyID");
      if (wanted && wanted !== signer.keyid) return json({ error: "unknown keyID" }, 404);
      if (path.startsWith("/keys/")) {
        // Visa's reference merchant reads {key_id, algorithm, public_key} with the raw key in base64.
        return json({ key_id: signer.keyid, algorithm: "ed25519", public_key: b64(fromB64(signer.publicJwk.x)), is_active: true });
      }
      return json({ keys: [{ ...signer.publicJwk, kid: signer.keyid, use: "sig", alg: "EdDSA" }] });
    }

    if (path.startsWith("/demo-merchant/")) {
      // Stands in for a merchant (or its CDN) that checks TAP before serving an agent.
      // A real merchant fetches the key from /keys; this one shares the Worker's key.
      const signer = await tap(env)?.();
      if (!signer) return json({ error: "TAP is not configured" }, 404);
      const verdict = await verifyTap(req, {
        resolveKey: async (kid) => (kid === signer.keyid ? signer.publicJwk : null),
        nonces: { claim: (n, ttl) => store.claimTapNonce(n, ttl) },
      });
      const page = path.slice("/demo-merchant".length);
      if (!verdict.ok) return json({ merchant: "demo", page, trusted_agent: false, ...verdict }, verdict.code === "NOT_AGENT" ? 200 : 403);
      const checkout = verdict.tag === "agent-payer-auth";
      return json({
        merchant: "demo",
        page,
        trusted_agent: true,
        tag: verdict.tag,
        keyid: verdict.keyid,
        message: checkout ? "Trusted agent at checkout: express checkout offered." : "Trusted agent browsing: product data served.",
      });
    }

    if (path === "/public/requests" && req.method === "POST") return accessRequest(req, env, store);

    if (path.startsWith("/public/") && req.method === "GET") {
      const c = path.match(/^\/public\/cards\/([a-z0-9.-]+)$/);
      if (c) {
        let label: string;
        try {
          label = normalizeLabel(c[1]);
        } catch {
          return json({ error: "bad name" }, 400);
        }
        const records = publicRecords(await store.getRecords(label));
        if (!records) return json({ name: fullName(label), exists: false }, 404);
        return json({ name: fullName(label), exists: true, records });
      }
      if (path === "/public/feed") {
        // Public, and reads every card's events: at most once per 15 s per Cloudflare location.
        const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
        const key = `${url.origin}/public/feed`;
        // Browsers must not keep it: on a cache hit the zone's browser TTL (4 h) replaces our max-age.
        const live = (r: Response) => {
          const out = new Response(r.body, r);
          out.headers.set("Cache-Control", "no-store");
          return out;
        };
        const hit = await cache?.match(key);
        if (hit) return live(hit);
        const labels = await store.listLabels();
        const events = (await Promise.all(labels.map(async (l) => (await store.getEvents(l)).map((e) => ({ ...e, name: fullName(l) })))))
          .flat()
          .sort((a, b) => b.at - a.at)
          .slice(0, 20);
        const res = json({ events });
        res.headers.set("Cache-Control", "public, max-age=15");
        await cache?.put(key, res.clone());
        return live(res);
      }
      return json({ error: "not found" }, 404);
    }

    const ap = path.match(/^\/approvals\/([0-9a-f-]{36})$/);
    if (ap) {
      const svc = service(env, store);
      try {
        if (req.method === "GET") return json(await svc.approvalView(ap[1]));
        if (req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as { approve?: unknown; signature?: unknown };
          if (typeof b.approve !== "boolean" || typeof b.signature !== "string") {
            return json({ error: { code: "bad_input", message: "body must be {approve: boolean, signature: string}" } }, 400);
          }
          const approval = await svc.decideSigned(ap[1], b.approve, b.signature);
          return json({ approval, card: await svc.getCard(approval.name) });
        }
        return json({ error: "method not allowed" }, 405);
      } catch (e) {
        const err = describeError(e);
        return json({ error: err }, err.code === "not_found" ? 404 : err.code === "bad_signature" ? 403 : 400);
      }
    }

    // Stripe Billing events (billing.ts): signed, so no other auth.
    if (path === "/stripe/webhook" && req.method === "POST") {
      const b = billing(env, store);
      if (!b) return json({ error: "billing isn't set up" }, 503);
      try {
        const r = await b.webhook(await req.text(), req.headers.get("Stripe-Signature"));
        return json(r.body, r.status);
      } catch (e) {
        // 500: Stripe retries later (e.g. the event came before our own save finished).
        console.error("stripe webhook", e instanceof Error ? e.message : e);
        return json({ error: e instanceof Error ? e.message : "failed" }, 500);
      }
    }

    if (path === "/v1" || path.startsWith("/v1/") || path === "/openapi.json") {
      return handleV1(req, path, {
        store,
        svc: service(env, store, url.origin),
        adminToken: env.MCP_ADMIN_TOKEN,
        sessionEmail: (t) => new EmailAuth({ store, secret: env.APPROVAL_SECRET }).session(t),
        origin: url.origin,
        cors: CORS,
        merchants: merchants(env, store),
        programs: programs(env, store, () => service(env, store, url.origin)),
        billing: billing(env, store),
        connections: connections(env, store),
        x402: x402Config(env),
        async payeeCheck(name, origin, network, payTo) {
          // Without a payTo, only the origin is judged (the zero address is never listed, so
          // "payto-not-listed" then means the origin passed).
          const pr = { accepts: [{ network: network ?? "eip155:1", payTo: payTo ?? zeroAddress }], extensions: { "payee-name": { info: { name } } } };
          const [v] = (await verifyPayee(pr, origin, viemReader(ethClient(env)))) ?? [];
          return { ...(v ?? { verdict: "inconclusive", reason: "no-declaration" }), name, origin, ...(payTo ? { network, pay_to: payTo } : {}), origin_verified: v?.verdict === true || (!payTo && v?.reason === "payto-not-listed") };
        },
        async tapVerify(forwarded) {
          const signer = await tap(env)?.();
          // Thrown, so the payment isn't settled.
          if (!signer) throw new ServiceError("tap_not_configured", "TAP isn't configured on this deployment");
          return verifyTap(forwarded, {
            resolveKey: async (kid) => (kid === signer.keyid ? signer.publicJwk : null),
            nonces: { claim: (n, ttl) => store.claimTapNonce(n, ttl) },
          });
        },
      });
    }

    if (path === "/mcp") {
      const caller = await authenticate(req, store, env.MCP_ADMIN_TOKEN);
      if (!caller) {
        return new Response(JSON.stringify({ error: "missing or invalid bearer token" }), {
          status: 401,
          headers: { "Content-Type": "application/json", "WWW-Authenticate": "Bearer", ...CORS },
        });
      }
      const res = await new McpServer(service(env, store, url.origin), store, caller, url.origin).handle(req);
      for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
      return res;
    }

    if (path.startsWith("/auth/") && req.method === "POST") {
      try {
        const auth = emailAuth(env, store);
        const b = (await req.json().catch(() => ({}))) as { email?: unknown; code?: unknown; name?: unknown; company?: unknown };
        if (path === "/auth/email/start") return json(await auth.start(b.email, req.headers.get("CF-Connecting-IP") ?? "local"));
        if (path === "/auth/email/verify") {
          const s = await auth.verify(b.email, b.code);
          // Creating an account: the name and company typed in the sign-up form, kept only once the code proves the email.
          const profile = await saveProfile(store, s.email, { name: b.name, company: b.company });
          return json({ ...s, ...(profile ? { profile: { name: profile.name ?? null, company: profile.company ?? null } } : {}) });
        }
        if (path === "/auth/signout") {
          await auth.signOut(bearer(req));
          return json({ ok: true });
        }
        return json({ error: "not found" }, 404);
      } catch (e) {
        if (e instanceof AuthError) return json({ error: { code: e.code, message: e.message } }, e.status);
        throw e;
      }
    }

    // A holder's claim link: public to read, the holder's own email session to claim.
    const claimPath = path.match(/^\/claims\/([^/]+)$/);
    if (claimPath) {
      const svc = service(env, store);
      try {
        if (req.method === "GET") return json(await svc.claimView(claimPath[1]));
        if (req.method === "POST") {
          const email = await new EmailAuth({ store, secret: env.APPROVAL_SECRET }).session(bearer(req));
          if (!email) return json({ error: "sign in first" }, 401);
          const card = await svc.claimCard(claimPath[1], email);
          return json({ card, agent_token: await mintAgentToken(store, normalizeLabel(card.name)) });
        }
        return json({ error: "not found" }, 404);
      } catch (e) {
        const err = describeError(e);
        return json({ error: err }, err.code === "not_found" ? 404 : err.code === "not_holder" ? 403 : 400);
      }
    }

    if (path.startsWith("/api/")) {
      const caller = await authenticate(req, store, env.MCP_ADMIN_TOKEN);
      if (caller?.kind !== "admin") {
        // Not the operator: a demo account's session, or nothing.
        const email = caller ? null : await new EmailAuth({ store, secret: env.APPROVAL_SECRET }).session(bearer(req));
        if (!email) return json({ error: "sign in first" }, 401);
        return accountApi(req, path, env, store, email);
      }
      const svc = service(env, store);
      try {
        if (path === "/api/me" && req.method === "GET") return json({ admin: true, caps: DEMO_CARDS });
        const n = path.match(/^\/api\/names\/([^/]+)$/);
        if (n && req.method === "GET") return json(await nameStatus(store, decodeURIComponent(n[1])));
        if (path === "/api/approvals" && req.method === "GET") {
          return json({ approvals: (await store.listApprovals()).map(({ sig: _sig, ...a }) => a) });
        }
        const m = path.match(/^\/api\/approvals\/([0-9a-f-]{36})$/);
        if (m && req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as { approve?: boolean; by?: string };
          if (typeof body.approve !== "boolean") return json({ error: "body must be {approve: boolean}" }, 400);
          const { sig: _sig, ...a } = { sig: "", ...(await svc.decide(m[1], body.approve, body.by || "admin")) };
          return json({ approval: a, card: await svc.getCard(a.name) });
        }
        if (path === "/api/cards" && req.method === "GET") {
          const labels = await store.listLabels();
          return json({ cards: await Promise.all(labels.map((l) => svc.getCard(l))) });
        }
        if (path === "/api/cards" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as { name?: unknown; policy?: unknown };
          if (typeof b.name !== "string" || !b.name.trim()) return json({ error: { code: "bad_input", message: "name is required" } }, 400);
          return json(await issueWithToken(svc, store, b.name, b.policy), 201);
        }
        if (path === "/api/orgs" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as { slug?: unknown; name?: unknown; operators?: unknown; caps?: Record<string, unknown> };
          const bad = (message: string) => json({ error: { code: "bad_input", message } }, 400);
          if (typeof b.slug !== "string" || !SLUG.test(b.slug)) return bad("slug: lowercase letters, digits and hyphens");
          if (typeof b.name !== "string" || !b.name.trim()) return bad("name is required");
          const operators = Array.isArray(b.operators) ? b.operators.map((e) => String(e).trim().toLowerCase()) : [];
          if (!operators.length || !operators.every(isEmail)) return bad("operators: one or more emails");
          const caps = { ...ORG_DEFAULT_CAPS, ...b.caps };
          if (!Object.values(caps).every((v) => typeof v === "number" && v > 0)) return bad("caps must be positive numbers");
          // <slug>.xcard.eth becomes the company's namespace.
          if (RESERVED_LABELS.has(b.slug)) return bad(`${b.slug} is reserved`);
          if (await store.getCard(`${b.slug}.${DEMO_CARDS.parent}`)) return bad(`${b.slug}.${DEMO_CARDS.parent} already has a card`);
          if ((await store.getHold(b.slug))?.status === "active") return bad(`${b.slug}.${DEMO_CARDS.parent} is a merchant's name`);
          for (const e of operators) {
            const other = await store.orgOf(e);
            if (other && other.slug !== b.slug) return bad(`${e} already operates ${other.slug}`);
          }
          const was = await store.getOrg(b.slug);
          const org = { slug: b.slug, name: b.name.trim(), operators, caps, createdAt: was?.createdAt ?? Date.now() };
          await store.putOrg(org, (was?.operators ?? []).filter((e) => !operators.includes(e)));
          await store.deleteHold(b.slug); // the org itself reserves the name from here on
          return json({ org }, 201);
        }
        if (path === "/api/requests" && req.method === "GET") return json({ requests: await store.listRequests() });
        // x402 payments that settled but whose work failed: refund from the Safe, then resolve.
        if (path === "/api/x402/owed" && req.method === "GET") {
          return json({ owed: await programs(env, store, () => svc).listOwed(new URL(req.url).searchParams.get("all") === "1") });
        }
        const owedTx = path.match(/^\/api\/x402\/owed\/([^/]+)\/resolve$/);
        if (owedTx && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as { note?: unknown };
          try {
            return json(await programs(env, store, () => svc).resolveOwed(decodeURIComponent(owedTx[1]), b.note));
          } catch (e) {
            if (e instanceof ProgramError) return json({ error: { code: e.code, message: e.message } }, e.code === "not_found" ? 404 : 400);
            throw e;
          }
        }
        const lvl = path.match(/^\/api\/merchants\/([a-z0-9-]+)\/level$/);
        if (lvl && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as { level?: unknown };
          if (b.level !== "domain" && b.level !== "business") return json({ error: { code: "bad_input", message: "level: domain or business" } }, 400);
          try {
            return json(await merchants(env, store).setLevel(lvl[1], b.level));
          } catch (e) {
            if (e instanceof MerchantError) return json({ error: { code: e.code, message: e.message } }, 404);
            throw e;
          }
        }
        if (path === "/api/merchants" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as { slug?: unknown; origins?: unknown };
          const bad = (message: string) => json({ error: { code: "bad_input", message } }, 400);
          if (typeof b.slug !== "string" || !SLUG.test(b.slug)) return bad("slug: lowercase letters, digits and hyphens");
          const origins = parseOrigins(b.origins);
          if (!origins) return bad("origins: one to ten https origins");
          if (RESERVED_LABELS.has(b.slug)) return bad(`${b.slug} is reserved`);
          const key = `${b.slug}.${DEMO_CARDS.parent}`;
          if (await store.getCard(key)) return bad(`${key} already has a card`);
          if (await store.getOrg(b.slug)) return bad(`${key} is a company's name`);
          await store.putRecords(key, { "org.x402.origins": origins.join(" ") } as TextRecords);
          await store.putHold(b.slug, { kind: "merchant", status: "active", at: Date.now() });
          return json({ name: key, origins }, 201);
        }
        const u = path.match(/^\/api\/cards\/([a-z0-9.-]+)\/(unfreeze|simulate|check)$/);
        if (u && req.method === "POST") {
          const [, name, action] = u;
          if (action === "unfreeze") return json({ card: await svc.unfreeze(name, "admin") });
          if (action === "check") return json({ ...(await svc.checkActivity(name)), card: await svc.getCard(name) });
          const b = (await req.json().catch(() => ({}))) as { amount?: number; currency?: string; mcc?: string; merchant?: string };
          const result = await svc.simulateCharge(name, {
            amount: Number(b.amount),
            currency: String(b.currency ?? "USD"),
            mcc: String(b.mcc ?? ""),
            merchant: typeof b.merchant === "string" ? b.merchant.slice(0, 43) : undefined,
          });
          return json({ result });
        }
        return json({ error: "not found" }, 404);
      } catch (e) {
        const err = describeError(e);
        return json({ error: err }, err.code === "not_found" ? 404 : 400);
      }
    }

    return new Response("not found", { status: 404 });
  },

  async scheduled(_ev: ScheduledController, env: Env, ctx: ExecutionContext) {
    const store = new Store(env.KV);
    const svc = service(env, store);
    ctx.waitUntil(svc.checkAll());
    ctx.waitUntil(advanceRunning(svc, store));
    // A few merchant names a minute, each at most daily: a lapsed domain loses its listing.
    ctx.waitUntil(merchants(env, store).recheckDue().catch(() => undefined));
    // Card program terms: reminders, term-end freezes, lapses and releases.
    // Card programs: terms (reminders, freezes, lapses, releases), daily domain rechecks, unresolved refunds.
    const progs = programs(env, store, () => svc);
    ctx.waitUntil(progs.sweep().catch(() => undefined));
    ctx.waitUntil(progs.recheckDue().catch(() => undefined));
    ctx.waitUntil(progs.remindOwed().catch(() => undefined));
  },
} satisfies ExportedHandler<Env>;

function bearer(req: Request): string {
  return (req.headers.get("Authorization") ?? "").match(/^Bearer\s+(\S+)$/i)?.[1] ?? "";
}

/** Is name free for a new card? Accepts a label (under xcard.eth) or a full name. */
async function nameStatus(store: Store, name: string): Promise<{ name: string; available: boolean; reason?: string }> {
  const n = name.trim().toLowerCase();
  const full = n.includes(".") ? n : `${n}.${DEMO_CARDS.parent}`;
  let key: string;
  try {
    key = normalizeLabel(full);
  } catch {
    return { name: full, available: false, reason: "Use lowercase letters, digits and hyphens (not at the start or end)." };
  }
  if (RESERVED_LABELS.has(labelOfKey(key)) || RESERVED_KEYS.has(key)) return { name: full, available: false, reason: `${full} is reserved.` };
  if (await store.getCard(key)) return { name: full, available: false, reason: `${full} already has a card.` };
  if (key.split(".").length === 3 && key.endsWith(`.${DEMO_CARDS.parent}`)) {
    const why = await topLevelTaken(store, labelOfKey(key));
    if (why) return { name: full, available: false, reason: `${full} is ${why}.` };
  }
  return { name: full, available: true };
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const REQUEST_HOLD_S = 30 * 24 * 3600;
const REQUESTS_PER_IP_PER_HOUR = 5;

/** Https origins from a list or a space-separated string, or null if any isn't one. */
function parseOrigins(v: unknown): string[] | null {
  const raw = Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(/[\s,]+/).filter(Boolean) : [];
  if (!raw.length || raw.length > 10) return null;
  const out: string[] = [];
  for (const r of raw) {
    try {
      const u = new URL(r);
      if (u.protocol !== "https:") return null;
      if (!out.includes(u.origin)) out.push(u.origin);
    } catch {
      return null;
    }
  }
  return out;
}

/**
 * The site's request forms. Holds the name so no demo card can take it while a
 * person reviews the request; it grants nothing else. Anyone can send one, so
 * it's rate limited, and the only mail it sends goes to us.
 */
async function accessRequest(req: Request, env: Env, store: Store): Promise<Response> {
  const bad = (message: string, code = "bad_input", status = 400) => json({ error: { code, message } }, status);
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const text = (k: string, max: number) => (typeof b[k] === "string" ? (b[k] as string).replace(/\s+/g, " ").trim().slice(0, max) : "");
  // The hidden field only a bot fills in: looks accepted, does nothing.
  if (text("url", 200)) return json({ ok: true }, 201);
  const kind = b.kind;
  if (kind !== "org" && kind !== "merchant") return bad("kind: org or merchant");
  const slug = text("slug", 63).toLowerCase();
  if (!SLUG.test(slug)) return bad("Name: lowercase letters, digits and hyphens.");
  const company = text("company", 120);
  if (!company) return bad(kind === "org" ? "Add your company's name." : "Add your business name.");
  const email = text("email", 254).toLowerCase();
  if (!isEmail(email)) return bad("Add a valid email.");
  const origins = kind === "merchant" ? parseOrigins(b.origins) : undefined;
  if (origins === null) return bad("List one to ten https addresses you take payments on.");
  const ip = req.headers.get("CF-Connecting-IP") ?? "local";
  if ((await store.hit(`reqip:${ip}`)) > REQUESTS_PER_IP_PER_HOUR) return bad("Too many requests. Try again in an hour, or write to hello@x-card.dev.", "rate_limited", 429);
  const full = `${slug}.${DEMO_CARDS.parent}`;
  const taken = RESERVED_LABELS.has(slug) || (await store.getCard(full)) || (await store.getOrg(slug)) || (await store.getHold(slug));
  if (taken) return bad(`${full} is taken. Try another name, or write to hello@x-card.dev if it's yours.`, "name_taken", 409);
  const cards = text("cards", 40);
  const note = text("note", 1000);
  const request = { id: crypto.randomUUID(), kind, slug, company, email, ...(cards && kind === "org" ? { cards } : {}), ...(origins ? { origins } : {}), ...(note ? { note } : {}), domain_check: domainCheck({ kind, slug, email, ...(origins ? { origins } : {}) }), at: Date.now() } as const;
  await store.putRequest(request);
  await store.putHold(slug, { kind, status: "requested", at: request.at }, REQUEST_HOLD_S);
  // The request is saved either way, so a mail failure doesn't lose it.
  if (env.RESEND_API_KEY) {
    await resendMailer(env.RESEND_API_KEY)({ from: FROM_HELLO, replyTo: email, ...accessRequestEmail(request) }).catch((e) => console.error("request mail failed", e));
  }
  return json({ ok: true, name: full }, 201);
}

/**
 * The console for a demo account or org operator (email session): its cards,
 * issuing within DEMO_CARDS or the org's caps, and deciding requests whose approver is this email.
 */
async function accountApi(req: Request, path: string, env: Env, store: Store, email: string): Promise<Response> {
  const svc = service(env, store);
  try {
    if (path === "/api/me" && req.method === "GET") {
      const [org, p] = await Promise.all([store.orgOf(email), getProfile(store, email)]);
      const profile = { name: p?.name ?? null, company: p?.company ?? null };
      // caps.cards / caps.perAccount carry the plan's card limit (billing.ts).
      return json(org
        ? { email, profile, caps: { ...org.caps, cards: await svc.orgCardLimit(org) }, org: { slug: org.slug, name: org.name, operators: org.operators } }
        : { email, profile, caps: { ...DEMO_CARDS, perAccount: await svc.accountCardLimit(email) } });
    }
    if (path === "/api/profile" && req.method === "POST") {
      const p = await saveProfile(store, email, (await req.json().catch(() => ({}))) as { name?: unknown; company?: unknown });
      return json({ name: p?.name ?? null, company: p?.company ?? null });
    }
    const n = path.match(/^\/api\/names\/([^/]+)$/);
    if (n && req.method === "GET") {
      // A person's names are word.xcard.eth; an operator's, the company's namespace unless asked for in full.
      const org = await store.orgOf(email);
      const { word, parent } = cardNamespace(decodeURIComponent(n[1]), org?.slug);
      return json(await nameStatus(store, `${word}.${parent}`));
    }
    const cards = await svc.accountCards(email);
    const mine = new Set(cards.map((c) => normalizeLabel(c.name)));

    if (path === "/api/cards" && req.method === "GET") return json({ cards });
    if (path === "/api/cards" && req.method === "POST") {
      const b = (await req.json().catch(() => ({}))) as { name?: unknown; policy?: unknown; holder?: unknown; issuer_card_id?: unknown };
      if (typeof b.name !== "string" || !b.name.trim()) return json({ error: { code: "bad_input", message: "name is required" } }, 400);
      const existing = typeof b.issuer_card_id === "string" && b.issuer_card_id.trim() ? b.issuer_card_id : undefined;
      return json(await issueAccountWithToken(svc, store, email, b.name, b.policy, typeof b.holder === "string" && b.holder.trim() ? b.holder : undefined, existing), 201);
    }
    if (path === "/api/approvals" && req.method === "GET") {
      const all = await store.listApprovals();
      // A company's operators see who approves its cards.
      const orgCards = new Set(cards.filter((c) => c.org).map((c) => normalizeLabel(c.name)));
      const approvals = all
        .filter((a) => a.approver === email || mine.has(a.name))
        .map(({ sig: _sig, ...a }) => ({ ...a, approver: a.approver === email || !isEmail(a.approver) || orgCards.has(a.name) ? a.approver : maskEmail(a.approver), can_decide: a.approver === email }));
      return json({ approvals });
    }
    const m = path.match(/^\/api\/approvals\/([0-9a-f-]{36})$/);
    if (m && req.method === "POST") {
      const b = (await req.json().catch(() => ({}))) as { approve?: unknown };
      if (typeof b.approve !== "boolean") return json({ error: { code: "bad_input", message: "body must be {approve: boolean}" } }, 400);
      const approval = await svc.decideByEmail(m[1], b.approve, email);
      return json({ approval, card: await svc.getCard(approval.name) });
    }
    if (path === "/api/batches" || path.startsWith("/api/batches/")) {
      const org = await store.orgOf(email);
      if (!org) return json({ error: { code: "forbidden", message: "only a company's operator can issue from a CSV" } }, 403);
      if (path === "/api/batches" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as { csv?: unknown };
        if (typeof b.csv !== "string") return json({ error: { code: "bad_input", message: "csv is required" } }, 400);
        return json(batchView(await previewBatch(svc, store, org, email, b.csv)), 201);
      }
      const bm = path.match(/^\/api\/batches\/([0-9a-f-]{36})(\/start)?$/);
      if (!bm) return json({ error: "not found" }, 404);
      let batch = await batchFor(store, bm[1], org);
      if (bm[2] && req.method === "POST") batch = await startBatch(store, batch, org, await svc.orgCardLimit(org));
      return json(batchView(await advanceBatch(svc, store, batch)));
    }
    const resend = path.match(/^\/api\/cards\/([a-z0-9.-]+)\/claim$/);
    if (resend && req.method === "POST") {
      const org = await store.orgOf(email);
      if (!org) return json({ error: { code: "forbidden", message: "only a company's operator can do this" } }, 403);
      return json({ sent: await svc.resendClaim(resend[1], org) });
    }
    const u = path.match(/^\/api\/cards\/([a-z0-9.-]+)\/unfreeze$/);
    if (u && req.method === "POST") {
      // A holder uses the card; someone else lifts a freeze on it.
      const c = cards.find((x) => normalizeLabel(x.name) === normalizeLabel(u[1]));
      if (c && !c.issued_by_me && !c.org && c.records["card.approver"] !== email) return json({ error: { code: "forbidden", message: "the card's holder can't unfreeze it" } }, 403);
      if (!mine.has(normalizeLabel(u[1]))) return json({ error: { code: "not_found", message: "not one of your cards" } }, 404);
      return json({ card: await svc.unfreeze(u[1], maskEmail(email)) });
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    const err = describeError(e);
    return json({ error: err }, err.code === "not_found" ? 404 : err.code === "not_approver" ? 403 : 400);
  }
}
