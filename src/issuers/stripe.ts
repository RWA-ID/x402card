// Stripe Issuing adapter. Field names from docs.stripe.com/api/issuing (read 2026-12-15).
// Stripe amounts are minor units; X Card's are major. Stripe's category controls take
// names (computer_software_stores), not MCC numbers: see stripe-categories.ts.
//
// Cardholder: Stripe needs a name and billing address per cardholder, which X Card
// doesn't have. The company names one existing cardholder (ich_…) when connecting,
// and every card it issues through X Card is created under that cardholder.
//
// Funding: Stripe accounts that turned on Issuing before its Treasury rework spend
// from the Issuing balance (balance.issuing). Newer ones spend from a v2 financial
// account: cards need financial_account_v2, and nothing can be issued until Stripe
// opens that account (the Treasury onboarding in the Dashboard). Checked 2026-12-15
// against a new US sandbox: card create without it is parameter_missing
// financial_account_v2; with a pending account, "its status is pending".
import type { AuthorizationControls, IssuingTransaction, LimitInterval } from "../airwallex/issuing.ts";
import { decimalsFor } from "../policy/engine.ts";
import { type ChargeResult, type Issuer, ServiceError, type SimulatedCharge } from "../service.ts";
import { STRIPE_CATEGORY_BY_MCC } from "./stripe-categories.ts";
import { call, type Call, type Fetch, formEncode, IssuerApiError, toMajor, toMinor } from "./http.ts";

const BASE = "https://api.stripe.com/v1";
const BASE_V2 = "https://api.stripe.com/v2";
// v2 endpoints refuse a request without a version; pinned to the one these shapes were read from.
const V2_VERSION = "2026-10-28.endive";

export const TREASURY_NOT_READY =
  "this Stripe account issues cards from a Treasury financial account that isn't open yet: finish Treasury setup in the Stripe Dashboard (Treasury → Overview → Business account → Provide additional information), then connect again";

interface FinancialAccount {
  id: string;
  status: string;
  balance?: { available?: Record<string, { value: number; currency: string }> };
}

const INTERVAL: Record<LimitInterval, string> = {
  PER_TRANSACTION: "per_authorization",
  DAILY: "daily",
  WEEKLY: "weekly",
  MONTHLY: "monthly",
  ALL_TIME: "all_time",
};

const STATUS: Record<string, string> = { active: "ACTIVE", inactive: "INACTIVE", canceled: "CLOSED" };

const REASON: Record<string, string> = {
  card_inactive: "CARD_INACTIVE",
  card_canceled: "CARD_CLOSED",
  card_expired: "CARD_EXPIRED",
  cardholder_inactive: "CARDHOLDER_INACTIVE",
  insufficient_funds: "INSUFFICIENT_FUNDS",
  spending_controls: "SPENDING_CONTROLS",
  suspected_fraud: "SUSPECTED_FRAUD",
};

interface StripeCard { id: string; last4?: string; status: string; cardholder: string | { id: string }; currency: string }
interface StripeAuth {
  id: string;
  card: string | { id: string };
  approved: boolean;
  amount: number;
  currency: string;
  created: number;
  merchant_data?: { name?: string; category_code?: string };
  request_history?: { approved: boolean; reason?: string; amount?: number }[];
}
interface StripeTxn { id: string; card: string | { id: string }; type: "capture" | "refund"; amount: number; currency: string; created: number; merchant_data?: { name?: string; category_code?: string } }

export interface StripeCreds { secret_key: string; cardholder_id: string }

export function stripeCategory(mcc: string): string {
  const c = STRIPE_CATEGORY_BY_MCC[mcc];
  if (!c) throw new ServiceError("bad_input", `MCC ${mcc} has no Stripe Issuing category, so Stripe can't allow-list it; remove it from card.mcc.allow or use the nearest listed MCC`);
  return c;
}

/** X Card controls -> Stripe spending_controls (form params). Arrays that must be cleared are sent empty. */
export function toSpendingControls(c: Partial<AuthorizationControls>, currency: string): URLSearchParams {
  const p = new URLSearchParams();
  if (c.transaction_limits) {
    const cur = c.transaction_limits.currency ?? currency;
    c.transaction_limits.limits.forEach((l, i) => {
      p.append(`spending_controls[spending_limits][${i}][amount]`, String(toMinor(l.amount, cur, decimalsFor)));
      p.append(`spending_controls[spending_limits][${i}][interval]`, INTERVAL[l.interval]);
    });
    if (!c.transaction_limits.limits.length) p.append("spending_controls[spending_limits]", "");
  }
  if (c.allowed_merchant_categories !== undefined) {
    const cats = [...new Set(c.allowed_merchant_categories.map(stripeCategory))];
    if (cats.length) cats.forEach((x, i) => p.append(`spending_controls[allowed_categories][${i}]`, x));
    else p.append("spending_controls[allowed_categories]", "");
  }
  return p;
}

const idOf = (x: string | { id: string }) => (typeof x === "string" ? x : x.id);

export class StripeIssuer implements Issuer {
  private creds: StripeCreds;
  private sandbox: boolean;
  private f: Fetch;
  constructor(creds: StripeCreds, opts: { sandbox: boolean; fetch?: Fetch }) {
    this.creds = creds;
    this.sandbox = opts.sandbox;
    this.f = opts.fetch ?? fetch;
  }

  private req<T>(c: Call, base = BASE) {
    return call<T>("Stripe", base, { Authorization: `Bearer ${this.creds.secret_key}` }, c, (b) => {
      const e = (b as { error?: { code?: string; type?: string; message?: string } } | null)?.error;
      return { code: e?.code ?? e?.type, message: e?.message };
    }, this.f);
  }

  /**
   * The v2 financial account cards spend from, or null for an account on the
   * Issuing balance. Throws issuer_not_ready while Stripe still has it pending.
   * Read fresh each time: it carries the balance, and setup can finish at any point.
   */
  private async financialAccount(): Promise<FinancialAccount | null> {
    let list: { data?: FinancialAccount[] };
    try {
      list = await this.req<{ data?: FinancialAccount[] }>({ method: "GET", path: "/money_management/financial_accounts", headers: { "Stripe-Version": V2_VERSION } }, BASE_V2);
    } catch (e) {
      if (e instanceof IssuerApiError && e.status === 404) return null; // no v2 money management: Issuing balance
      throw e;
    }
    const all = list.data ?? [];
    const open = all.find((a) => a.status === "open");
    if (open) return open;
    if (all.some((a) => a.status === "pending")) throw new ServiceError("issuer_not_ready", TREASURY_NOT_READY);
    return null;
  }

  /** Key matches the environment, the cardholder exists and is active, and Issuing has a balance. */
  async verify() {
    const k = this.creds.secret_key;
    const live = /^(sk|rk)_live_/.test(k), test = /^(sk|rk)_test_/.test(k);
    if (!live && !test) throw new Error("that isn't a Stripe secret or restricted key (sk_… or rk_…)");
    if (this.sandbox && live) throw new Error("that's a live key; choose Live, or use a test-mode key for Sandbox");
    if (!this.sandbox && test) throw new Error("that's a test-mode key; choose Sandbox, or use a live key for Live");
    if (!/^ich_[A-Za-z0-9]+$/.test(this.creds.cardholder_id)) throw new Error("the cardholder ID starts with ich_");
    const h = await this.req<{ status: string }>({ method: "GET", path: `/issuing/cardholders/${this.creds.cardholder_id}` });
    if (h.status !== "active") throw new Error(`cardholder ${this.creds.cardholder_id} is ${h.status}; activate it in Stripe first`);
    await this.walletAvailable("USD");
  }

  async createCardholder(_email: string) {
    return { cardholderId: this.creds.cardholder_id };
  }

  async createCard(i: { cardholderId: string; nickName: string; controls: AuthorizationControls; requestId: string }) {
    const currency = (i.controls.transaction_limits.currency ?? i.controls.allowed_currencies?.[0] ?? "USD").toLowerCase();
    const fa = await this.financialAccount();
    const body = formEncode({ cardholder: i.cardholderId, currency, type: "virtual", status: "active", metadata: { x402card: i.nickName.slice(0, 450) } });
    if (fa) body.append("financial_account_v2", fa.id);
    for (const [k, v] of toSpendingControls(i.controls, currency)) body.append(k, v);
    // Stripe returns the first response for a repeated key (24h): a retried create doesn't make a second card.
    let c: StripeCard;
    try {
      c = await this.req<StripeCard>({ method: "POST", path: "/issuing/cards", body, headers: { "Idempotency-Key": `x402card-create-${i.requestId}` } });
    } catch (e) {
      // The account moved to a financial account, or it closed, after the lookup above.
      if (e instanceof IssuerApiError && /financial_?account/i.test(e.message)) throw new ServiceError("issuer_not_ready", TREASURY_NOT_READY);
      throw e;
    }
    return { cardId: c.id, last4: c.last4, status: STATUS[c.status] ?? c.status.toUpperCase() };
  }

  async getCardStatus(cardId: string) {
    const c = await this.req<StripeCard>({ method: "GET", path: `/issuing/cards/${encodeURIComponent(cardId)}` });
    return STATUS[c.status] ?? c.status.toUpperCase();
  }

  async findCard(cardId: string) {
    if (!/^ic_[A-Za-z0-9]+$/.test(cardId)) throw new ServiceError("bad_input", "a Stripe card ID starts with ic_");
    const c = await this.req<StripeCard>({ method: "GET", path: `/issuing/cards/${cardId}` });
    return { cardholderId: idOf(c.cardholder), last4: c.last4, status: STATUS[c.status] ?? c.status.toUpperCase() };
  }

  async updateCard(cardId: string, i: { status?: "ACTIVE" | "INACTIVE"; controls?: Partial<AuthorizationControls> }) {
    const body = new URLSearchParams();
    if (i.status) body.append("status", i.status === "ACTIVE" ? "active" : "inactive");
    if (i.controls) {
      const cur = i.controls.transaction_limits?.currency ?? "USD";
      for (const [k, v] of toSpendingControls(i.controls, cur)) body.append(k, v);
    }
    if ([...body.keys()].length) await this.req({ method: "POST", path: `/issuing/cards/${encodeURIComponent(cardId)}`, body });
  }

  async listTransactions(cardId: string): Promise<IssuingTransaction[]> {
    const q = { card: cardId, limit: 50 };
    const [auths, txns] = await Promise.all([
      this.req<{ data: StripeAuth[] }>({ method: "GET", path: "/issuing/authorizations", query: q }),
      this.req<{ data: StripeTxn[] }>({ method: "GET", path: "/issuing/transactions", query: q }),
    ]);
    const out: IssuingTransaction[] = auths.data.map((a) => {
      const last = a.request_history?.at(-1);
      const cur = a.currency.toUpperCase();
      return {
        transaction_id: a.id,
        card_id: idOf(a.card),
        transaction_type: "AUTHORIZATION",
        status: a.approved ? "APPROVED" : "FAILED",
        failure_reason: a.approved ? undefined : REASON[last?.reason ?? ""] ?? (last?.reason ?? "DECLINED").toUpperCase(),
        // A declined authorization's amount is 0; what was asked for is in its request history.
        transaction_amount: toMajor(Math.abs(a.approved ? a.amount : last?.amount ?? a.amount), cur, decimalsFor),
        transaction_currency: cur,
        merchant: { name: a.merchant_data?.name, category_code: a.merchant_data?.category_code },
        transaction_date: new Date(a.created * 1000).toISOString(),
        lifecycle_id: a.id,
      };
    });
    for (const t of txns.data) {
      const cur = t.currency.toUpperCase();
      out.push({
        transaction_id: t.id,
        card_id: idOf(t.card),
        transaction_type: t.type === "refund" ? "REFUND" : "CLEARING",
        status: "APPROVED",
        // Captures are negative (money out of the balance); X Card reports what was spent.
        transaction_amount: toMajor(Math.abs(t.amount), cur, decimalsFor),
        transaction_currency: cur,
        merchant: { name: t.merchant_data?.name, category_code: t.merchant_data?.category_code },
        transaction_date: new Date(t.created * 1000).toISOString(),
      });
    }
    return out.sort((a, b) => (b.transaction_date ?? "").localeCompare(a.transaction_date ?? ""));
  }

  async walletAvailable(currency: string) {
    const fa = await this.financialAccount();
    if (fa) {
      const row = fa.balance?.available?.[currency.toLowerCase()];
      return row ? toMajor(row.value, currency, decimalsFor) : 0;
    }
    const b = await this.req<{ issuing?: { available?: { amount: number; currency: string }[] } | null }>({ method: "GET", path: "/balance" });
    const row = b.issuing?.available?.find((x) => x.currency.toUpperCase() === currency.toUpperCase());
    return row ? toMajor(row.amount, currency, decimalsFor) : 0;
  }

  async simulateCharge(cardId: string, c: SimulatedCharge): Promise<ChargeResult> {
    if (!this.sandbox) throw new ServiceError("not_supported", "on a live issuer account the merchant charges the card; X Card checks the payment against the policy but can't place the charge");
    const a = await this.req<StripeAuth>({
      method: "POST",
      path: "/test_helpers/issuing/authorizations",
      body: formEncode({
        card: cardId,
        amount: toMinor(c.amount, c.currency, decimalsFor),
        currency: c.currency.toLowerCase(),
        merchant_data: { category: stripeCategory(c.mcc), name: (c.merchant ?? "X Card test").slice(0, 22) },
      }),
    });
    if (!a.approved) {
      const r = a.request_history?.at(-1)?.reason ?? "";
      return { approved: false, decline_reason: REASON[r] ?? (r ? r.toUpperCase() : "DECLINED") };
    }
    // Authorize + clear in one step, like the other adapters.
    await this.req({ method: "POST", path: `/test_helpers/issuing/authorizations/${a.id}/capture`, body: new URLSearchParams() });
    return { approved: true };
  }
}
