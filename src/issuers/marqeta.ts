// Marqeta Core API adapter. Field names from marqeta.com/docs/core-api (read 2026-12-15).
// Amounts are MAJOR units (decimals), like X Card's.
//
// How X Card's controls land at Marqeta:
// - X Card makes one Marqeta user per card, so user-scoped velocity controls are per card:
//   TRANSACTION, DAY and MONTH windows. Their tokens are derived from the user token, so
//   an update PUTs the same controls instead of creating new ones.
// - Marqeta documents no "allow only these MCCs" control, so the MCC allow-list is X Card's
//   pre-check only on Marqeta (the capability list says so).
// - Marqeta caps spend controls at 90 per program (velocity + auth together). Up to three
//   per card means a program reaches the cap at about 30 cards with all three limits set.
//
// Idempotency: Marqeta's is "send the same client token again", so card and user tokens
// are derived from X Card's request id / email.
import type { AuthorizationControls, IssuingTransaction, LimitInterval } from "../airwallex/issuing.ts";
import { type ChargeResult, type Issuer, ServiceError, type SimulatedCharge } from "../service.ts";
import { call, type Call, type Fetch, IssuerApiError, shortHash } from "./http.ts";

export const MARQETA_SANDBOX_HOST = "sandbox-api.marqeta.com";
/** Production is per program: <program>-api.marqeta.com. Anything else is refused (the key is sent there). */
export const MARQETA_HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?-api\.marqeta\.com$/;

const STATE: Record<string, string> = { ACTIVE: "ACTIVE", SUSPENDED: "INACTIVE", TERMINATED: "CLOSED", UNACTIVATED: "PENDING", LIMITED: "LIMITED", UNSUPPORTED: "UNSUPPORTED" };

const WINDOW: Partial<Record<LimitInterval, string>> = { PER_TRANSACTION: "TRANSACTION", DAILY: "DAY", WEEKLY: "WEEK", MONTHLY: "MONTH", ALL_TIME: "LIFETIME" };

/** Response codes: 0000/0002/1830 succeed; the rest are declines. */
const APPROVED = new Set(["0000", "0002", "1830"]);
export function marqetaFailure(code: string | undefined): string | undefined {
  if (!code || APPROVED.has(code)) return undefined;
  if (code === "1832") return "MERCHANT_CATEGORY_NOT_ALLOWED";
  if (code === "1834" || code === "1841" || code === "1817") return "TRANSACTION_LIMIT_EXCEEDED";
  if (code === "1003" || code === "1806" || code === "1901") return "CARD_INACTIVE";
  if (code === "1919" || code === "1920") return "CARD_CLOSED";
  if (code === "1016") return "INSUFFICIENT_FUNDS";
  return `MARQETA_${code}`;
}

const TYPE: Record<string, IssuingTransaction["transaction_type"]> = {
  authorization: "AUTHORIZATION",
  "authorization.clearing": "CLEARING",
  "authorization.reversal": "REVERSAL",
  refund: "REFUND",
};

interface MqCard { token: string; user_token: string; last_four?: string; state: string }
interface MqTxn {
  token: string;
  type: string;
  state: string;
  card_token?: string;
  amount: number;
  currency_code?: string;
  created_time?: string;
  user_transaction_time?: string;
  card_acceptor?: { mcc?: string; name?: string };
  response?: { code?: string; memo?: string };
}

export interface MarqetaCreds { application_token: string; admin_access_token: string; card_product_token: string; api_host?: string }

export class MarqetaIssuer implements Issuer {
  private creds: MarqetaCreds;
  private base: string;
  private sandbox: boolean;
  private f: Fetch;
  constructor(creds: MarqetaCreds, opts: { sandbox: boolean; fetch?: Fetch }) {
    this.creds = creds;
    this.sandbox = opts.sandbox;
    const host = opts.sandbox ? MARQETA_SANDBOX_HOST : (creds.api_host ?? "").trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/(v3\/?)?$/, "");
    // Checked again in verify(); here so a bad host can never be called.
    this.base = MARQETA_HOST.test(host) ? `https://${host}/v3` : "";
    this.f = opts.fetch ?? fetch;
  }

  private req<T>(c: Call) {
    if (!this.base) throw new ServiceError("bad_input", "Marqeta API host must be <program>-api.marqeta.com");
    const basic = btoa(`${this.creds.application_token}:${this.creds.admin_access_token}`);
    return call<T>("Marqeta", this.base, { Authorization: `Basic ${basic}` }, c, (b) => {
      const e = b as { error_code?: string; error_message?: string } | null;
      return { code: e?.error_code, message: e?.error_message };
    }, this.f);
  }

  async verify() {
    if (!this.base) throw new Error("the API host must be your program's <program>-api.marqeta.com");
    await this.req({ method: "GET", path: `/cardproducts/${encodeURIComponent(this.creds.card_product_token)}` });
    await this.walletAvailable("USD");
  }

  async createCardholder(email: string) {
    const token = `xcu-${await shortHash(email)}`;
    // A repeated token returns the user already made.
    const u = await this.req<{ token: string }>({ method: "POST", path: "/users", body: { token, email } });
    return { cardholderId: u.token };
  }

  async createCard(i: { cardholderId: string; nickName: string; controls: AuthorizationControls; requestId: string }) {
    const token = `xcc-${await shortHash(i.requestId)}`;
    let card = await this.req<MqCard>({
      method: "POST",
      path: "/cards",
      body: { token, user_token: i.cardholderId, card_product_token: this.creds.card_product_token, metadata: { x402card: i.nickName.slice(0, 255) } },
    });
    await this.syncControls(card.user_token, i.controls);
    // Card products that don't activate on issue leave the card UNACTIVATED.
    if (card.state === "UNACTIVATED") {
      await this.transition(card.token, "ACTIVE", "00", `xct-a-${await shortHash(i.requestId, 28)}`);
      card = { ...card, state: "ACTIVE" };
    }
    return { cardId: card.token, last4: card.last_four, status: STATE[card.state] ?? card.state };
  }

  private getCard(cardId: string) {
    return this.req<MqCard>({ method: "GET", path: `/cards/${encodeURIComponent(cardId)}` });
  }

  async getCardStatus(cardId: string) {
    const c = await this.getCard(cardId);
    return STATE[c.state] ?? c.state;
  }

  async findCard(cardId: string) {
    if (!/^[A-Za-z0-9_-]{1,36}$/.test(cardId)) throw new ServiceError("bad_input", "a Marqeta card token is 1-36 letters, digits, - or _");
    const c = await this.getCard(cardId);
    return { cardholderId: c.user_token, last4: c.last_four, status: STATE[c.state] ?? c.state };
  }

  private transition(cardId: string, state: "ACTIVE" | "SUSPENDED", reasonCode: string, token?: string) {
    return this.req({ method: "POST", path: "/cardtransitions", body: { ...(token ? { token } : {}), card_token: cardId, state, channel: "API", reason_code: reasonCode, reason: "x402card" } });
  }

  async updateCard(cardId: string, i: { status?: "ACTIVE" | "INACTIVE"; controls?: Partial<AuthorizationControls> }) {
    // 01 = requested by you; 32 = unblock request.
    if (i.status) await this.transition(cardId, i.status === "ACTIVE" ? "ACTIVE" : "SUSPENDED", i.status === "ACTIVE" ? "32" : "01");
    if (i.controls?.transaction_limits) await this.syncControls((await this.getCard(cardId)).user_token, i.controls);
  }

  /** One velocity control per window, token derived from the user: created once, then PUT. */
  private async syncControls(userToken: string, c: Partial<AuthorizationControls>) {
    if (!c.transaction_limits) return;
    const cur = c.transaction_limits.currency ?? "USD";
    const seen = new Set<string>();
    for (const l of c.transaction_limits.limits) {
      const window = WINDOW[l.interval];
      if (!window) continue;
      seen.add(window);
      await this.upsertControl(userToken, window, { amount_limit: l.amount, currency_code: cur, active: true });
    }
    // A limit that was dropped: switch its control off rather than leave it enforcing an old number.
    for (const window of ["TRANSACTION", "DAY", "MONTH"]) {
      if (!seen.has(window)) await this.upsertControl(userToken, window, { active: false }, true);
    }
  }

  private async upsertControl(userToken: string, window: string, fields: Record<string, unknown>, onlyIfExists = false) {
    const token = `xcv-${window.slice(0, 2).toLowerCase()}-${await shortHash(userToken, 28)}`;
    try {
      await this.req({ method: "PUT", path: `/velocitycontrols/${token}`, body: { token, ...fields } });
    } catch (e) {
      if (!(e instanceof IssuerApiError && e.status === 404)) throw e;
      if (onlyIfExists) return;
      await this.req({
        method: "POST",
        path: "/velocitycontrols",
        body: {
          token,
          name: `x402card ${window.toLowerCase()} ${userToken}`.slice(0, 255),
          association: { user_token: userToken },
          velocity_window: window,
          ...(window === "TRANSACTION" ? {} : { usage_limit: -1 }),
          include_purchases: true,
          include_withdrawals: true,
          include_transfers: true,
          include_cashback: true,
          ...fields,
        },
      });
    }
  }

  private async txns(cardId: string) {
    return (await this.req<{ data?: MqTxn[] }>({
      method: "GET",
      path: "/transactions",
      query: { card_token: cardId, count: 50, sort_by: "-user_transaction_time", state: "PENDING,CLEARED,COMPLETION,DECLINED" },
    })).data ?? [];
  }

  async listTransactions(cardId: string): Promise<IssuingTransaction[]> {
    return (await this.txns(cardId)).flatMap((t): IssuingTransaction[] => {
      const type = TYPE[t.type];
      if (!type) return [];
      const failure = t.state === "DECLINED" || t.state === "ERROR" ? marqetaFailure(t.response?.code) ?? "DECLINED" : undefined;
      return [{
        transaction_id: t.token,
        card_id: t.card_token ?? cardId,
        transaction_type: type,
        status: failure ? "FAILED" : t.state === "PENDING" ? "PENDING" : "APPROVED",
        failure_reason: failure,
        transaction_amount: Math.abs(t.amount),
        transaction_currency: (t.currency_code ?? "USD").toUpperCase(),
        merchant: { name: t.card_acceptor?.name, category_code: t.card_acceptor?.mcc },
        transaction_date: t.user_transaction_time ?? t.created_time,
      }];
    });
  }

  /** The program reserve: the funds the program's cards spend from. */
  async walletAvailable(currency: string) {
    const b = await this.req<{ available_balance?: number; currency_code?: string; balances?: Record<string, { available_balance?: number }> }>({ method: "GET", path: "/programreserve/balances" });
    const cur = currency.toUpperCase();
    return b.balances?.[cur]?.available_balance ?? (b.currency_code?.toUpperCase() === cur ? b.available_balance ?? 0 : 0);
  }

  async simulateCharge(cardId: string, c: SimulatedCharge): Promise<ChargeResult> {
    if (!this.sandbox) throw new ServiceError("not_supported", "on a live issuer account the merchant charges the card; X Card checks the payment against the policy but can't place the charge");
    // Marqeta's simulator takes no MCC, so this tests limits and freeze, not categories.
    const r = await this.req<{ transaction?: MqTxn }>({
      method: "POST",
      path: "/simulations/cardtransactions/authorization",
      body: { card_token: cardId, amount: c.amount, currency_code: c.currency.toUpperCase(), network: "VISA", card_acceptor: { mid: "x402card-sim" } },
    });
    const failure = marqetaFailure(r.transaction?.response?.code) ?? (r.transaction?.state === "DECLINED" ? "DECLINED" : undefined);
    return failure ? { approved: false, decline_reason: failure } : { approved: true };
  }
}
