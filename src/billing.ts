// Subscriptions for console accounts, billed by Stripe.
//
//   Free       3 active cards
//   Team       $99 / month, up to 200 active cards
//   Business   $299 / month, up to 750 active cards
//   Enterprise above 750: a contract; an operator's org caps (set by X Card) apply
//
// A company (org) subscribes for all its operators; a person without a company
// subscribes for their own cards. Stripe Checkout takes the payment, the Customer
// Portal handles plan changes, card updates, invoices and cancelling, and webhooks
// keep KV in step. State is always re-read from Stripe, never taken from an
// event's payload, so duplicate or out-of-order events can't leave it stale.
// When a subscription lapses the account drops to the free limit: existing cards
// keep working, new ones above the limit are refused.
//
// KV:
//   billing:<account>          BillingRecord   (account = org:<slug> | user:<email>)
//   billing:cust:<customer id> account         (Stripe customer → our account)
//   stripe:evt:<event id>      processed marker (7 days)

import type { Mailer } from "./auth/mail.ts";

export type Plan = "free" | "team" | "business";
export const PLAN_CARDS: Record<Plan, number> = { free: 3, team: 200, business: 750 };
export const PLAN_USD: Record<Exclude<Plan, "free">, number> = { team: 99, business: 299 };
/** Stripe statuses that keep the paid limit. past_due: Stripe is still retrying the payment. */
const PAID = new Set(["active", "trialing", "past_due"]);
export const STRIPE_VERSION = "2026-11-18.endive";
const EVENT_TTL_S = 7 * 86400;

export type Account = { kind: "org"; slug: string; name?: string } | { kind: "user"; email: string };
export const accountId = (a: Account) => (a.kind === "org" ? `org:${a.slug}` : `user:${a.email.toLowerCase()}`);

export interface BillingRecord {
  account: string;
  customer?: string;
  subscription?: string;
  /** The plan of the subscription; the limit only applies while `status` is paid. */
  plan: Plan;
  status?: string;
  periodEnd?: number;
  cancelAtPeriodEnd?: boolean;
  /** Who to tell about failed payments. */
  email?: string;
  updatedAt: number;
}

export class BillingError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface KV {
  kvGet<T>(key: string): Promise<T | null>;
  kvPut(key: string, v: unknown, ttlS?: number): Promise<void>;
}

/** A form-encoded Stripe API call. */
export type StripeCall = (method: "GET" | "POST", path: string, body?: Record<string, unknown>, idempotencyKey?: string) => Promise<any>;

export function stripeApi(secretKey: string, fetcher: typeof fetch = fetch): StripeCall {
  return async (method, path, body, idem) => {
    const res = await fetcher(`https://api.stripe.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Stripe-Version": STRIPE_VERSION,
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(idem ? { "Idempotency-Key": idem } : {}),
      },
      body: body ? formEncode(body).toString() : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: string } };
    if (!res.ok) throw new BillingError("stripe_error", `Stripe: ${data.error?.message ?? `HTTP ${res.status}`}`);
    return data;
  };
}

export function formEncode(obj: Record<string, unknown>, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((x, i) => (x && typeof x === "object" ? formEncode(x as Record<string, unknown>, `${key}[${i}]`, out) : out.append(`${key}[${i}]`, String(x))));
    else if (typeof v === "object") formEncode(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

/** Stripe-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>[,v1=…]. */
export async function verifyStripeSignature(secret: string, header: string | null, body: string, nowMs = Date.now(), toleranceS = 300): Promise<boolean> {
  if (!header) return false;
  let t = NaN;
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2).map((s) => s.trim());
    if (k === "t") t = Number(v);
    if (k === "v1" && v) sigs.push(v);
  }
  if (!Number.isInteger(t) || !sigs.length || Math.abs(Math.floor(nowMs / 1000) - t) > toleranceS) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)));
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => {
    if (s.length !== expected.length) return false;
    let d = 0;
    for (let i = 0; i < s.length; i++) d |= s.charCodeAt(i) ^ expected.charCodeAt(i);
    return d === 0;
  });
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export interface BillingDeps {
  store: KV;
  /** null: billing is off on this deployment (no STRIPE_SECRET_KEY): everyone has the free limit or their org caps. */
  stripe: StripeCall | null;
  webhookSecret?: string;
  prices: { team?: string; business?: string };
  portalConfig?: string;
  /** Where Checkout and the portal send people back: the console. */
  siteUrl: string;
  mail?: Mailer;
  alertTo?: string;
  now?: () => number;
}

export class Billing {
  private d: BillingDeps;
  constructor(d: BillingDeps) {
    this.d = d;
  }
  private now() { return this.d.now?.() ?? Date.now(); }
  get enabled() { return Boolean(this.d.stripe && this.d.prices.team && this.d.prices.business); }

  async record(a: Account): Promise<BillingRecord> {
    const id = accountId(a);
    return (await this.d.store.kvGet<BillingRecord>(`billing:${id}`)) ?? { account: id, plan: "free", updatedAt: 0 };
  }

  static effectivePlan(r: BillingRecord): Plan {
    return r.plan !== "free" && r.status && PAID.has(r.status) ? r.plan : "free";
  }

  /**
   * How many cards the account may have. An org's caps, set by X Card for an
   * enterprise contract or an existing company, are a floor the plan can't lower.
   */
  async cardLimit(a: Account, floor = 0): Promise<number> {
    return Math.max(PLAN_CARDS[Billing.effectivePlan(await this.record(a))], floor);
  }

  async view(a: Account, used: number, floor = 0) {
    const r = await this.record(a);
    const plan = Billing.effectivePlan(r);
    return {
      account: a.kind === "org" ? { kind: "company", slug: a.slug, name: a.name } : { kind: "personal", email: a.email },
      enabled: this.enabled,
      plan,
      subscribed_plan: r.plan === "free" ? null : r.plan,
      status: r.status ?? null,
      cancel_at_period_end: Boolean(r.cancelAtPeriodEnd),
      period_end: r.periodEnd ? new Date(r.periodEnd).toISOString() : null,
      cards: { used, limit: Math.max(PLAN_CARDS[plan], floor) },
      /** "company": a limit X Card set for this company (an Enterprise contract, or 50 for a company that joined before plans) is above the plan's. */
      limit_source: floor > PLAN_CARDS[plan] ? "company" : "plan",
      can_manage: Boolean(r.customer),
      plans: [
        { id: "free", usd_month: 0, cards: PLAN_CARDS.free },
        { id: "team", usd_month: PLAN_USD.team, cards: PLAN_CARDS.team },
        { id: "business", usd_month: PLAN_USD.business, cards: PLAN_CARDS.business },
        { id: "enterprise", usd_month: null, cards: `more than ${PLAN_CARDS.business}`, contact: "hello@x-card.dev" },
      ],
    };
  }

  private need(): StripeCall {
    if (!this.enabled) throw new BillingError("billing_unavailable", "billing isn't set up on this deployment");
    return this.d.stripe!;
  }

  /** The account's Stripe customer, created once (idempotently) and stored before anything else uses it. */
  private async customer(a: Account, email: string, displayName?: string): Promise<string> {
    const r = await this.record(a);
    if (r.customer) return r.customer;
    const id = accountId(a);
    const c = await this.need()("POST", "/v1/customers", {
      email,
      name: a.kind === "org" ? a.name ?? a.slug : displayName || undefined,
      metadata: { xcard_account: id },
    }, `xcard-customer-${id}`);
    await this.d.store.kvPut(`billing:${id}`, { ...r, customer: c.id, email, updatedAt: this.now() } satisfies BillingRecord);
    await this.d.store.kvPut(`billing:cust:${c.id}`, id);
    return c.id;
  }

  /** A Stripe Checkout URL to start a Team or Business subscription. */
  async checkout(a: Account, plan: unknown, email: string, displayName?: string): Promise<{ url: string }> {
    if (plan !== "team" && plan !== "business") throw new BillingError("bad_input", "plan is team or business; for more than 750 cards write to hello@x-card.dev");
    const stripe = this.need();
    const r = await this.record(a);
    if (r.plan !== "free" && r.status && PAID.has(r.status)) {
      throw new BillingError("already_subscribed", `this account is already on ${r.plan}: change plans in Manage billing`);
    }
    const customer = await this.customer(a, email, displayName);
    const id = accountId(a);
    const s = await stripe("POST", "/v1/checkout/sessions", {
      mode: "subscription",
      // Labels these sessions in the Stripe Dashboard (API 2026-03-25 and later).
      integration_identifier: "xcard_console_plans_hwqzmkte",
      customer,
      client_reference_id: id,
      line_items: [{ price: this.d.prices[plan], quantity: 1 }],
      success_url: `${this.d.siteUrl}/console?billing=done#billing`,
      cancel_url: `${this.d.siteUrl}/console#billing`,
      allow_promotion_codes: true,
      billing_address_collection: "auto",
      customer_update: { address: "auto", name: "auto" },
      tax_id_collection: { enabled: true },
      metadata: { xcard_account: id, xcard_plan: plan },
      subscription_data: { metadata: { xcard_account: id } },
    });
    if (typeof s.url !== "string") throw new BillingError("stripe_error", "Stripe returned no Checkout URL");
    return { url: s.url };
  }

  /** A Customer Portal URL: change plan, update the card, see invoices, cancel. */
  async portal(a: Account): Promise<{ url: string }> {
    const stripe = this.need();
    const r = await this.record(a);
    if (!r.customer) throw new BillingError("no_subscription", "this account has no billing yet: choose a plan first");
    const s = await stripe("POST", "/v1/billing_portal/sessions", {
      customer: r.customer,
      return_url: `${this.d.siteUrl}/console#billing`,
      ...(this.d.portalConfig ? { configuration: this.d.portalConfig } : {}),
    });
    return { url: s.url };
  }

  // ---------- webhooks ----------

  /** Verifies and applies one Stripe event. Throws to make Stripe retry. */
  async webhook(body: string, signature: string | null): Promise<{ status: number; body: unknown }> {
    if (!this.d.stripe || !this.d.webhookSecret) return { status: 503, body: { error: "billing isn't set up" } };
    if (!(await verifyStripeSignature(this.d.webhookSecret, signature, body, this.now()))) return { status: 400, body: { error: "bad signature" } };
    const event = JSON.parse(body) as { id: string; type: string; data: { object: any } };
    const seen = `stripe:evt:${event.id}`;
    if (await this.d.store.kvGet(seen)) return { status: 200, body: { duplicate: true } };
    await this.apply(event);
    await this.d.store.kvPut(seen, { type: event.type, at: this.now() }, EVENT_TTL_S);
    return { status: 200, body: { received: true } };
  }

  private async apply(event: { type: string; data: { object: any } }) {
    const o = event.data.object;
    switch (event.type) {
      case "checkout.session.completed": {
        if (o.mode !== "subscription" || !o.subscription) return;
        const account = typeof o.client_reference_id === "string" ? o.client_reference_id : null;
        if (!account) throw new BillingError("unknown_account", `checkout ${o.id} has no client_reference_id`);
        const r = await this.d.store.kvGet<BillingRecord>(`billing:${account}`);
        const customer = typeof o.customer === "string" ? o.customer : o.customer?.id;
        // The session must be for the customer we stored for this account.
        if (!r?.customer || r.customer !== customer) throw new BillingError("customer_mismatch", `checkout ${o.id}: customer ${customer} isn't ${account}'s`);
        await this.syncSubscription(typeof o.subscription === "string" ? o.subscription : o.subscription.id);
        return;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
      case "customer.subscription.paused":
      case "customer.subscription.resumed":
        await this.syncSubscription(o.id);
        return;
      case "invoice.paid":
      case "invoice.payment_failed": {
        const sub = o.parent?.subscription_details?.subscription ?? o.subscription;
        const subId = typeof sub === "string" ? sub : sub?.id;
        if (!subId) return;
        const r = await this.syncSubscription(subId);
        if (event.type === "invoice.payment_failed" && r) await this.tellPaymentFailed(r, o);
        return;
      }
      case "charge.dispute.created":
      case "charge.refunded":
      case "radar.early_fraud_warning.created":
        await this.alertOps(event.type, o);
        return;
    }
  }

  /** Re-reads the subscription from Stripe and stores what it says now. */
  private async syncSubscription(subId: string): Promise<BillingRecord | null> {
    const sub = await this.d.stripe!("GET", `/v1/subscriptions/${encodeURIComponent(subId)}`);
    const customer = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
    const account = await this.d.store.kvGet<string>(`billing:cust:${customer}`);
    if (!account) throw new BillingError("unknown_customer", `subscription ${subId}: customer ${customer} isn't an X Card account's`);
    const r = (await this.d.store.kvGet<BillingRecord>(`billing:${account}`)) ?? { account, plan: "free" as Plan, updatedAt: 0 };
    if (r.customer && r.customer !== customer) throw new BillingError("customer_mismatch", `subscription ${subId} belongs to another customer`);
    // A newer paid subscription wins over an old one ending.
    if (r.subscription && r.subscription !== sub.id && r.status && PAID.has(r.status) && !PAID.has(sub.status)) return r;
    const item = sub.items?.data?.[0];
    const price = item?.price?.id;
    const plan: Plan = price === this.d.prices.team ? "team" : price === this.d.prices.business ? "business" : "free";
    const periodEnd = item?.current_period_end ?? sub.current_period_end;
    const next: BillingRecord = {
      ...r,
      customer,
      subscription: sub.id,
      plan,
      status: sub.status,
      periodEnd: typeof periodEnd === "number" ? periodEnd * 1000 : undefined,
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end || sub.cancel_at),
      updatedAt: this.now(),
    };
    await this.d.store.kvPut(`billing:${account}`, next);
    return next;
  }

  private async tellPaymentFailed(r: BillingRecord, invoice: any) {
    if (!this.d.mail || !r.email) return;
    const text = `The payment for your X Card ${r.plan} plan didn't go through${invoice.amount_due ? ` ($${(invoice.amount_due / 100).toFixed(2)})` : ""}. Stripe will retry it. To keep your card limit, update your payment method: ${this.d.siteUrl}/console#billing`;
    await this.d.mail({ from: "X Card <hello@x-card.dev>", to: r.email, subject: "Your X Card payment didn't go through", text, html: `<p>${esc(text)}</p>` }).catch(() => undefined);
  }

  private async alertOps(type: string, o: any) {
    if (!this.d.mail || !this.d.alertTo) return;
    const text = `Stripe ${type}: ${o.id}${o.amount ? `, ${(o.amount / 100).toFixed(2)} ${String(o.currency ?? "").toUpperCase()}` : ""}${o.charge ? `, charge ${typeof o.charge === "string" ? o.charge : o.charge.id}` : ""}. Check it in the Stripe Dashboard.`;
    await this.d.mail({ from: "X Card <hello@x-card.dev>", to: this.d.alertTo, subject: `Stripe: ${type}`, text, html: `<p>${esc(text)}</p>` }).catch(() => undefined);
  }
}
