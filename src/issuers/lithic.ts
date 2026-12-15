// Lithic adapter. Field names from docs.lithic.com (read 2026-12-15). Amounts are cents.
//
// How X Card's controls land at Lithic:
// - per-transaction limit -> the card's own spend_limit (duration TRANSACTION)
// - daily / monthly limits -> VELOCITY_LIMIT auth rules scoped to the card
// - MCC allow-list        -> a CONDITIONAL_ACTION rule: DECLINE when MCC IS_NOT_ONE_OF the list
// A new auth rule only shadows until promoted, so every create/edit is promoted.
// The rule tokens live in the card's tags (xcard_rule_*), so a retried create or a
// later update edits the same rules instead of stacking new ones.
//
// Cardholder: cards go on the program's default account (no account_token), so X Card
// needs no KYC data and creates no account holder. Linked cards keep their own account.
import type { AuthorizationControls, IssuingTransaction, LimitInterval } from "../airwallex/issuing.ts";
import { decimalsFor } from "../policy/engine.ts";
import { type ChargeResult, type Issuer, ServiceError, type SimulatedCharge } from "../service.ts";
import { call, type Call, type Fetch, IssuerApiError, toMajor, toMinor } from "./http.ts";

export const LITHIC_SANDBOX = "https://sandbox.lithic.com";
export const LITHIC_PRODUCTION = "https://api.lithic.com";

const DEFAULT_HOLDER = "lithic-default-account";

const STATE: Record<string, string> = { OPEN: "ACTIVE", PAUSED: "INACTIVE", CLOSED: "CLOSED", PENDING_ACTIVATION: "PENDING", PENDING_FULFILLMENT: "PENDING" };

/** Rules X Card manages per card, keyed by the tag that holds the rule token. */
type RuleKind = "day" | "month" | "mcc";
const TAG: Record<RuleKind, string> = { day: "xcard_rule_day", month: "xcard_rule_month", mcc: "xcard_rule_mcc" };

interface LithicCard { token: string; last_four?: string; state: string; account_token?: string; tags?: Record<string, string>; pan?: string }
interface LithicEvent { type?: string; result?: string; detailed_results?: string[]; detailed_result?: string; amount?: number }
interface LithicTxn {
  token: string;
  card_token: string;
  status: string; // PENDING | SETTLED | DECLINED | VOIDED | EXPIRED
  result: string; // APPROVED or a decline reason
  amount?: number;
  amounts?: { cardholder?: { amount: number; currency?: string }; hold?: { amount: number } };
  currency?: string;
  merchant?: { descriptor?: string; mcc?: string };
  created?: string;
  events?: LithicEvent[];
}

/** Lithic decline -> the codes the policy engine reads (MCC strikes count toward auto-freeze). */
export function lithicFailure(t: Pick<LithicTxn, "result" | "events">): string | undefined {
  if (t.result === "APPROVED") return undefined;
  const detailed = (t.events ?? []).flatMap((e) => e.detailed_results ?? (e.detailed_result ? [e.detailed_result] : []));
  if (detailed.some((d) => d === "AUTH_RULE_BLOCKED_MCC" || d === "AUTH_RULE_ALLOWED_MCC" || d === "MERCHANT_NOT_PERMITTED")) return "MERCHANT_CATEGORY_NOT_ALLOWED";
  if (detailed.some((d) => d.endsWith("SPEND_LIMIT_EXCEEDED")) || t.result === "USER_TRANSACTION_LIMIT") return "TRANSACTION_LIMIT_EXCEEDED";
  if (t.result === "CARD_PAUSED") return "CARD_INACTIVE";
  return detailed.find((d) => d !== "APPROVED") ?? t.result ?? "DECLINED";
}

export class LithicIssuer implements Issuer {
  private key: string;
  private base: string;
  private sandbox: boolean;
  private f: Fetch;
  constructor(apiKey: string, opts: { sandbox: boolean; fetch?: Fetch }) {
    this.key = apiKey;
    this.sandbox = opts.sandbox;
    this.base = opts.sandbox ? LITHIC_SANDBOX : LITHIC_PRODUCTION;
    this.f = opts.fetch ?? fetch;
  }

  private req<T>(c: Call) {
    // Lithic takes the raw key: no "Bearer" prefix.
    return call<T>("Lithic", this.base, { Authorization: this.key }, c, (b) => {
      const e = b as { message?: string; code?: string; error_data?: { conflicts_with?: string; message?: string } } | null;
      const ref = e?.error_data?.conflicts_with;
      return { code: e?.code, message: e?.error_data?.message ?? e?.message, ref: typeof ref === "string" && /^[0-9a-f-]{36}$/i.test(ref) ? ref : undefined };
    }, this.f);
  }

  async verify() {
    await this.walletAvailable("USD");
  }

  async createCardholder(_email: string) {
    return { cardholderId: DEFAULT_HOLDER };
  }

  async createCard(i: { cardholderId: string; nickName: string; controls: AuthorizationControls; requestId: string }) {
    const perTx = i.controls.transaction_limits.limits.find((l) => l.interval === "PER_TRANSACTION");
    const cur = i.controls.transaction_limits.currency ?? "USD";
    // Idempotency-Key on POST /v1/cards: the same key returns the card already made (30 days).
    // Once that card has changed (X Card tags it with its rules right after), Lithic answers a
    // retry with 409 and the card's token in conflicts_with: carry on with that card.
    let card: LithicCard;
    try {
      card = await this.req<LithicCard>({
        method: "POST",
        path: "/v1/cards",
        headers: { "Idempotency-Key": `x402card-create-${i.requestId}` },
        body: {
          type: "VIRTUAL",
          memo: i.nickName.slice(0, 100),
          state: "OPEN",
          ...(perTx ? { spend_limit: toMinor(perTx.amount, cur, decimalsFor), spend_limit_duration: "TRANSACTION" } : {}),
          ...(i.cardholderId !== DEFAULT_HOLDER ? { account_token: i.cardholderId } : {}),
        },
      });
    } catch (e) {
      if (!(e instanceof IssuerApiError && e.status === 409 && e.ref)) throw e;
      card = await this.getCard(e.ref);
    }
    await this.syncRules(card, i.controls);
    return { cardId: card.token, last4: card.last_four, status: STATE[card.state] ?? card.state };
  }

  private getCard(cardId: string) {
    return this.req<LithicCard>({ method: "GET", path: `/v1/cards/${encodeURIComponent(cardId)}` });
  }

  async getCardStatus(cardId: string) {
    const c = await this.getCard(cardId);
    return STATE[c.state] ?? c.state;
  }

  async findCard(cardId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(cardId)) throw new ServiceError("bad_input", "a Lithic card token is a UUID");
    const c = await this.getCard(cardId);
    return { cardholderId: c.account_token ?? DEFAULT_HOLDER, last4: c.last_four, status: STATE[c.state] ?? c.state };
  }

  async updateCard(cardId: string, i: { status?: "ACTIVE" | "INACTIVE"; controls?: Partial<AuthorizationControls> }) {
    const patch: Record<string, unknown> = {};
    if (i.status) patch.state = i.status === "ACTIVE" ? "OPEN" : "PAUSED";
    const tl = i.controls?.transaction_limits;
    if (tl) {
      const perTx = tl.limits.find((l) => l.interval === "PER_TRANSACTION");
      // 0 = no card-level limit.
      patch.spend_limit = perTx ? toMinor(perTx.amount, tl.currency ?? "USD", decimalsFor) : 0;
      patch.spend_limit_duration = "TRANSACTION";
    }
    const card = Object.keys(patch).length
      ? await this.req<LithicCard>({ method: "PATCH", path: `/v1/cards/${encodeURIComponent(cardId)}`, body: patch })
      : i.controls ? await this.getCard(cardId) : null;
    if (card && i.controls) await this.syncRules(card, i.controls);
  }

  /** Brings the card's X Card auth rules in line with the controls given (absent parts are left alone). */
  private async syncRules(card: LithicCard, c: Partial<AuthorizationControls>) {
    const want: Partial<Record<RuleKind, Record<string, unknown> | null>> = {};
    if (c.transaction_limits) {
      const cur = c.transaction_limits.currency ?? "USD";
      const lim = (iv: LimitInterval) => c.transaction_limits!.limits.find((l) => l.interval === iv);
      for (const iv of c.transaction_limits.limits.map((l) => l.interval)) {
        if (iv === "WEEKLY" || iv === "ALL_TIME") throw new ServiceError("not_supported", `Lithic: X Card doesn't map a ${iv.toLowerCase()} limit`);
      }
      const day = lim("DAILY"), month = lim("MONTHLY");
      want.day = day ? { scope: "CARD", period: { type: "DAY" }, limit_amount: toMinor(day.amount, cur, decimalsFor), limit_count: null } : null;
      want.month = month ? { scope: "CARD", period: { type: "MONTH", day_of_month: 1 }, limit_amount: toMinor(month.amount, cur, decimalsFor), limit_count: null } : null;
    }
    if (c.allowed_merchant_categories !== undefined) {
      const mccs = c.allowed_merchant_categories;
      want.mcc = mccs.length ? { action: "DECLINE", conditions: [{ attribute: "MCC", operation: "IS_NOT_ONE_OF", value: mccs }] } : null;
    }
    const tags: Record<string, string | null> = {};
    for (const kind of Object.keys(want) as RuleKind[]) {
      const params = want[kind];
      const existing = card.tags?.[TAG[kind]];
      if (params && existing) {
        await this.req({ method: "POST", path: `/v2/auth_rules/${existing}/draft`, body: { parameters: params } });
        await this.req({ method: "POST", path: `/v2/auth_rules/${existing}/promote` });
      } else if (params) {
        const rule = await this.req<{ token: string }>({
          method: "POST",
          path: "/v2/auth_rules",
          body: {
            name: `x402card ${kind} ${card.token}`.slice(0, 100),
            type: kind === "mcc" ? "CONDITIONAL_ACTION" : "VELOCITY_LIMIT",
            event_stream: "AUTHORIZATION",
            entities: { include: [{ type: "CARD", token: card.token }] },
            parameters: params,
          },
        });
        await this.req({ method: "POST", path: `/v2/auth_rules/${rule.token}/promote` });
        tags[TAG[kind]] = rule.token;
      } else if (existing) {
        // A rule can't be re-activated by PATCH; a later limit creates a fresh one.
        await this.req({ method: "PATCH", path: `/v2/auth_rules/${existing}`, body: { state: "INACTIVE" } });
        tags[TAG[kind]] = null;
      }
    }
    if (Object.keys(tags).length) await this.req({ method: "PATCH", path: `/v1/cards/${card.token}`, body: { tags } });
  }

  private async txns(cardId: string) {
    return (await this.req<{ data: LithicTxn[] }>({ method: "GET", path: "/v1/transactions", query: { card_token: cardId, page_size: 50 } })).data;
  }

  async listTransactions(cardId: string): Promise<IssuingTransaction[]> {
    const out: IssuingTransaction[] = [];
    for (const t of await this.txns(cardId)) {
      const cur = (t.amounts?.cardholder?.currency ?? t.currency ?? "USD").toUpperCase();
      const minor = t.amounts?.cardholder?.amount ?? t.amounts?.hold?.amount ?? t.amount ?? 0;
      const base = {
        card_id: t.card_token,
        transaction_amount: toMajor(Math.abs(minor), cur, decimalsFor),
        transaction_currency: cur,
        merchant: { name: t.merchant?.descriptor, category_code: t.merchant?.mcc },
        transaction_date: t.created,
        lifecycle_id: t.token,
      };
      const failure = lithicFailure(t);
      out.push({ ...base, transaction_id: t.token, transaction_type: "AUTHORIZATION", status: failure ? "FAILED" : "APPROVED", failure_reason: failure });
      if (t.status === "SETTLED") out.push({ ...base, transaction_id: `${t.token}:clearing`, transaction_type: "CLEARING", status: "APPROVED" });
    }
    return out;
  }

  async walletAvailable(currency: string) {
    const b = await this.req<{ data: { available_amount: number; currency: string; financial_account_type?: string }[] }>({ method: "GET", path: "/v1/balances", query: { financial_account_type: "ISSUING" } });
    const row = b.data.find((x) => x.currency.toUpperCase() === currency.toUpperCase());
    return row ? toMajor(row.available_amount, currency, decimalsFor) : 0;
  }

  async simulateCharge(cardId: string, c: SimulatedCharge): Promise<ChargeResult> {
    if (!this.sandbox) throw new ServiceError("not_supported", "on a live issuer account the merchant charges the card; X Card checks the payment against the policy but can't place the charge");
    // The simulator takes the PAN, which Lithic's sandbox returns. It's used for this one call and goes nowhere else.
    const card = await this.getCard(cardId);
    if (!card.pan) throw new ServiceError("not_supported", "Lithic didn't return this card's number to simulate with");
    let token: string;
    try {
      token = (await this.req<{ token: string }>({
        method: "POST",
        path: "/v1/simulate/authorize",
        body: { amount: toMinor(c.amount, c.currency, decimalsFor), descriptor: (c.merchant ?? "X Card test").slice(0, 25), pan: card.pan, mcc: c.mcc },
      })).token;
    } catch (e) {
      // The simulator answers some declines (e.g. over the spend limit) with a 422.
      if (e instanceof IssuerApiError && e.status === 422) return { approved: false, decline_reason: /limit/i.test(e.message) ? "TRANSACTION_LIMIT_EXCEEDED" : "DECLINED" };
      throw e;
    }
    for (let i = 0; i < 4; i++) {
      const t = (await this.txns(cardId)).find((x) => x.token === token);
      if (t) {
        const failure = lithicFailure(t);
        return failure ? { approved: false, decline_reason: failure } : { approved: true };
      }
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
    throw new ServiceError("issuer_timeout", "Lithic accepted the test charge but hasn't shown its result yet");
  }
}
