// @xcard/sdk: the X Card API (api.x-card.dev/v1) for companies, agents,
// merchants and card programs, plus pay-per-call x402 checks on Base.
export { NAMESPACES, type Namespace } from "@xcard/core";
export { XCardError } from "./errors.ts";
export * from "./types.ts";
export {
  BASE, USDC_BASE, XCARD_PAY_TO, encodeHeader, decodeHeader, pickTerms, signPayment,
  type X402Signer, type PaymentTerms, type Receipt, type Paid, type PayOptions,
} from "./x402.ts";
export { verifyWebhook, parseWebhook, type WebhookEvent, type WebhookType, type VerifyWebhookInput } from "./webhooks.ts";

import { XCardError } from "./errors.ts";
import { decodeHeader, pickTerms, signPayment, type Paid, type PaymentTerms, type Receipt, type X402Signer } from "./x402.ts";
import type {
  ApiKey, Card, Claim, FundingInput, IssueCardInput, Me, PayInput, PayeeCheckInput, PayeeCheckResult, PolicyChange,
  PolicyCheckInput, PolicyCheckResult, Program, ProgramCard, RenewCardResult, Scope, SetupCardInput, SetupCardResult,
  SignRequestInput, TapVerifyInput, TapVerifyResult, Term,
} from "./types.ts";

export const DEFAULT_API_URL = "https://api.x-card.dev";

/** The most each paid endpoint can cost, in USDC atomic units: the default cap per call. */
export const PRICE_CAPS = {
  payeeCheck: 10_000n,
  tapVerify: 5_000n,
  policyCheck: 5_000n,
  cards: { 3: 1_000_000n, 6: 1_750_000n, 12: 3_000_000n } as Record<Term, bigint>,
};

export interface XCardOptions {
  /** An API key (xk_…), a console session (xs_…) or an agent token (x4c_…). */
  token?: string;
  /** Defaults to https://api.x-card.dev. */
  apiUrl?: string;
  /** Pays x402 endpoints (paid.*): a viem account or any X402Signer. */
  signer?: X402Signer;
  /** A fetch to use instead of the global one. */
  fetch?: typeof fetch;
}

type Query = Record<string, string | undefined>;
interface Call { method: string; path: string; body?: unknown; query?: Query; headers?: Record<string, string> }

const seg = (s: string) => encodeURIComponent(s);

export class XCard {
  readonly apiUrl: string;
  readonly #token?: string;
  readonly #signer?: X402Signer;
  readonly #fetch: typeof fetch;

  constructor(opts: XCardOptions = {}) {
    this.apiUrl = (opts.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
    this.#token = opts.token;
    this.#signer = opts.signer;
    this.#fetch = opts.fetch ?? ((...a) => fetch(...a));
  }

  get authenticated(): boolean {
    return Boolean(this.#token);
  }

  // ---------- transport ----------

  #url(path: string, query?: Query) {
    const u = new URL(this.apiUrl + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, v);
    return u.toString();
  }

  #send(c: Call, auth = true) {
    const headers: Record<string, string> = { Accept: "application/json", ...c.headers };
    if (c.body !== undefined) headers["Content-Type"] = "application/json";
    if (auth && this.#token) headers.Authorization = `Bearer ${this.#token}`;
    return this.#fetch(this.#url(c.path, c.query), { method: c.method, headers, body: c.body === undefined ? undefined : JSON.stringify(c.body) });
  }

  static async #fail(res: Response, receipt?: unknown): Promise<never> {
    const text = await res.text().catch(() => "");
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    const e = (body as { error?: { code?: string; message?: string } })?.error;
    throw new XCardError(res.status, e?.code ?? `http_${res.status}`, e?.message ?? (text.slice(0, 200) || res.statusText), { body, receipt });
  }

  /** Any API call: `request("GET", "/v1/me")`. Throws XCardError when the API refuses. */
  async request<T = unknown>(method: string, path: string, body?: unknown, query?: Query): Promise<T> {
    const res = await this.#send({ method, path, body, query });
    if (!res.ok) return XCard.#fail(res);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  /**
   * A paid x402 call: ask, check the terms (USDC on Base, to X Card's Safe, at most `maxAmount`),
   * sign, and send again with the payment. Nothing is signed unless the terms pass.
   */
  async paidRequest<T = unknown>(path: string, body: unknown, o: { maxAmount: bigint; payTo?: string; confirm?: (t: PaymentTerms) => boolean | Promise<boolean> }): Promise<Paid<T>> {
    const signer = this.#signer;
    if (!signer) throw new XCardError(0, "no_signer", "paid calls need a signer: new XCard({ signer })");
    const ask = await this.#send({ method: "POST", path, body }, false);
    if (ask.status !== 402) {
      if (!ask.ok) return XCard.#fail(ask);
      return { result: (await ask.json()) as T, amount: 0n };
    }
    const header = ask.headers.get("PAYMENT-REQUIRED");
    const required = header ? decodeHeader<{ accepts?: PaymentTerms[]; resource?: unknown; extensions?: unknown }>(header) : await ask.json();
    const terms = pickTerms(required.accepts ?? [], o);
    if (o.confirm && !(await o.confirm(terms))) throw new XCardError(402, "declined", "payment declined; nothing was paid");
    const payment = await signPayment(signer, required, terms);
    const res = await this.#send({ method: "POST", path, body, headers: { "PAYMENT-SIGNATURE": payment } }, false);
    const rh = res.headers.get("PAYMENT-RESPONSE");
    const receipt = rh ? decodeHeader<Receipt>(rh) : undefined;
    if (!res.ok) return XCard.#fail(res, receipt);
    return { result: (await res.json()) as T, amount: BigInt(terms.amount), receipt };
  }

  // ---------- account ----------

  /** Who this token is: email, org, card (agent tokens) and scopes. */
  me() { return this.request<Me>("GET", "/v1/me"); }

  /** A card's public policy (its ENS records). No token needed. */
  policy(name: string) { return this.request<{ name: string; records: Record<string, string> }>("GET", `/v1/policy/${seg(name)}`); }

  readonly keys = {
    /** Your API keys (needs a console session token). */
    list: () => this.request<{ keys: ApiKey[] }>("GET", "/v1/keys"),
    /** Create a key; its secret is in the response once. */
    create: (input: { name?: string; scopes?: Scope[] } = {}) => this.request<ApiKey>("POST", "/v1/keys", input),
    revoke: (id: string) => this.request<unknown>("DELETE", `/v1/keys/${seg(id)}`),
  };

  // ---------- cards ----------

  readonly cards = {
    list: () => this.request<{ cards: Card[] }>("GET", "/v1/cards"),
    get: (name: string) => this.request<Card>("GET", `/v1/cards/${seg(name)}`),
    issue: (input: IssueCardInput) => this.request<Card>("POST", "/v1/cards", input),
    transactions: (name: string) => this.request<{ transactions: unknown[] }>("GET", `/v1/cards/${seg(name)}/transactions`),
    /** Tightening applies at once; loosening becomes an approval for the card's approver. */
    setPolicy: (name: string, change: PolicyChange) => this.request<unknown>("PATCH", `/v1/cards/${seg(name)}/policy`, change),
    /** Freeze now. Unfreezing is for a person, in the console. */
    freeze: (name: string, reason?: string) => this.request<unknown>("POST", `/v1/cards/${seg(name)}/freeze`, reason ? { reason } : {}),
    /** Pay a merchant, checked against the card's policy and the payee's ENS name. */
    pay: (name: string, input: PayInput) => this.request<unknown>("POST", `/v1/cards/${seg(name)}/pay`, input),
    /** Ask for more allowance; above the policy it waits for the approver. */
    requestFunding: (name: string, input: FundingInput) => this.request<unknown>("POST", `/v1/cards/${seg(name)}/funding`, input),
    /** Visa TAP signature headers for the agent's request to a merchant. */
    signRequest: (name: string, input: SignRequestInput) => this.request<{ url: string; tag: string; headers: Record<string, string>; keyid: string; expires_at: string }>("POST", `/v1/cards/${seg(name)}/sign-request`, input),
  };

  readonly approvals = {
    /** An approval's status and its approval_url (the decision is the approver's). */
    get: (id: string) => this.request<{ id: string; status: string; approval_url?: string }>("GET", `/v1/approvals/${seg(id)}`),
  };

  readonly batches = {
    /** Preview a CSV of cards; nothing is issued until start(). */
    preview: (csv: string) => this.request<{ id: string }>("POST", "/v1/batches", { csv }),
    get: (id: string) => this.request<unknown>("GET", `/v1/batches/${seg(id)}`),
    start: (id: string) => this.request<unknown>("POST", `/v1/batches/${seg(id)}/start`),
  };

  // ---------- merchants ----------

  readonly merchants = {
    list: () => this.request<{ merchants: unknown[] }>("GET", "/v1/merchants"),
    /** Claim a domain: returns the DNS TXT record or well-known file that proves it. */
    claim: (domain: string) => this.request<Claim>("POST", "/v1/merchants/claims", { domain }),
    /** Check the proof and publish <slug>.xcard.eth. */
    verify: (claimId: string) => this.request<unknown>("POST", `/v1/merchants/claims/${seg(claimId)}/verify`),
    get: (slug: string) => this.request<unknown>("GET", `/v1/merchants/${seg(slug)}`),
    setOrigins: (slug: string, origins: string[]) => this.request<unknown>("PATCH", `/v1/merchants/${seg(slug)}`, { origins }),
    unpublish: (slug: string) => this.request<unknown>("DELETE", `/v1/merchants/${seg(slug)}`),
    /** The text a payout wallet signs. */
    payToMessage: (slug: string, network: string, address: string) =>
      this.request<{ message: string }>("GET", `/v1/merchants/${seg(slug)}/payto-message`, undefined, { network, address }),
    addPayTo: (slug: string, input: { network: string; address: string; signature: string }) =>
      this.request<unknown>("POST", `/v1/merchants/${seg(slug)}/payto`, input),
  };

  // ---------- card programs ----------

  readonly programs = {
    list: () => this.request<{ programs: Program[] }>("GET", "/v1/programs"),
    /** Claim your domain: returns the DNS TXT record or well-known file that proves it. */
    claim: (domain: string) => this.request<Claim>("POST", "/v1/programs/claims", { domain }),
    /** Check the proof; <slug>.xcard.eth becomes your program's namespace. */
    verify: (claimId: string) => this.request<Program>("POST", `/v1/programs/claims/${seg(claimId)}/verify`),
    /** A program's public view. No token needed. */
    get: (slug: string) => this.request<Program>("GET", `/v1/programs/${seg(slug)}`),
    /** The text a paying wallet signs (personal_sign) to join the program. */
    walletMessage: (slug: string, address: string) =>
      this.request<{ message: string }>("GET", `/v1/programs/${seg(slug)}/wallet-message`, undefined, { address }),
    addWallet: (slug: string, address: string, signature: string) =>
      this.request<Program>("POST", `/v1/programs/${seg(slug)}/wallets`, { address, signature }),
    removeWallet: (slug: string, address: string) => this.request<Program>("DELETE", `/v1/programs/${seg(slug)}/wallets/${seg(address)}`),
    cards: (slug: string) => this.request<{ cards: ProgramCard[] }>("GET", `/v1/programs/${seg(slug)}/cards`),
    /** Set the webhook; the response carries its secret once. Verify deliveries with verifyWebhook(). */
    setWebhook: (slug: string, url: string) => this.request<{ secret?: string; [k: string]: unknown }>("PUT", `/v1/programs/${seg(slug)}/webhook`, { url }),
  };

  // ---------- issuer connection (operators) ----------

  readonly issuer = {
    /** Issuer adapters: credential fields, environments, capabilities. No token needed. */
    adapters: () => this.request<unknown>("GET", "/v1/issuers"),
    get: () => this.request<unknown>("GET", "/v1/org/issuer"),
    connect: (input: { issuer: string; environment: "sandbox" | "production"; credentials: Record<string, string> }) =>
      this.request<unknown>("PUT", "/v1/org/issuer", input),
    disconnect: () => this.request<unknown>("DELETE", "/v1/org/issuer"),
  };

  // ---------- paid (x402, USDC on Base) ----------

  readonly paid = {
    /** Prices and terms of every paid endpoint. Free. */
    terms: () => this.request<unknown>("GET", "/v1/x402"),
    /** Does this checkout origin (and payout address) belong to the merchant's ENS name? Only verdict true means pay. */
    payeeCheck: (input: PayeeCheckInput, o: { maxAmount?: bigint } = {}) =>
      this.paidRequest<PayeeCheckResult>("/v1/x402/payee-check", input, { maxAmount: o.maxAmount ?? PRICE_CAPS.payeeCheck }),
    /** Verify a Visa TAP signature on an agent's request, with replay protection. */
    tapVerify: (input: TapVerifyInput, o: { maxAmount?: bigint } = {}) =>
      this.paidRequest<TapVerifyResult>("/v1/x402/tap-verify", input, { maxAmount: o.maxAmount ?? PRICE_CAPS.tapVerify }),
    /** Would this payment pass the card's public policy? */
    policyCheck: (input: PolicyCheckInput, o: { maxAmount?: bigint } = {}) =>
      this.paidRequest<PolicyCheckResult>("/v1/x402/policy-check", input, { maxAmount: o.maxAmount ?? PRICE_CAPS.policyCheck }),
    /**
     * Card programs: set up a card's name and policy for a term. The signer must be one of the
     * program's paying wallets; any other is refused before settlement, so nothing is charged.
     */
    setupCard: (input: SetupCardInput, o: { confirm?: (t: PaymentTerms) => boolean | Promise<boolean> } = {}) =>
      this.paidRequest<SetupCardResult>("/v1/x402/cards", input, { maxAmount: PRICE_CAPS.cards[input.term], confirm: o.confirm }),
    /** Renew a program card for another term, from its current end. */
    renewCard: (name: string, term: Term, o: { confirm?: (t: PaymentTerms) => boolean | Promise<boolean> } = {}) =>
      this.paidRequest<RenewCardResult>(`/v1/x402/cards/${seg(name)}/renew`, { term }, { maxAmount: PRICE_CAPS.cards[term], confirm: o.confirm }),
  };
}
