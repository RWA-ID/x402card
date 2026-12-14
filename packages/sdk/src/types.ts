// Request and response shapes for the X Card API (api.x-card.dev/v1).
// Responses carry more fields than are typed here; the typed ones are stable.

export type PayeeRule = "any" | "verified-or-escalate" | "verified-only";
export type Scope = "cards:read" | "cards:write" | "batches:write" | "payments:write" | "merchants:write" | "programs:write";

/** A card's policy, as written to its ENS records. Limits are in the card's currency units. */
export interface Policy {
  limit_tx?: number;
  limit_daily?: number;
  limit_monthly?: number;
  /** Comma-separated merchant category codes, e.g. "5734,7372". */
  mcc_allow?: string;
  payee?: PayeeRule;
  /** Comma-separated payee names always allowed. */
  payee_allow?: string;
  /** Email or 0x wallet of the person who decides escalations. */
  approver?: string;
}

export interface IssueCardInput {
  /** A label ("researcher") or a full name under your namespace. */
  name: string;
  policy?: Policy;
  /** Email of the person the card is issued to (never published). */
  holder?: string;
}

export interface PolicyChange extends Policy {
  /** Shown to the approver when the change loosens the policy. */
  reason?: string;
}

export interface PayInput {
  amount: number;
  currency: string;
  mcc: string;
  merchant: string;
  merchant_url?: string;
  /** The merchant's ENS name, checked against merchant_url and the payout address. */
  payee_name?: string;
  purpose?: string;
  /** Your idempotency key: a retried request with the same id is not paid twice. */
  request_id?: string;
}

export interface FundingInput {
  amount: number;
  currency: string;
  purpose?: string;
}

export interface SignRequestInput {
  url: string;
  purpose: "browse" | "checkout";
}

export interface Me {
  email?: string;
  org?: string;
  card?: string;
  scopes?: Scope[];
  [k: string]: unknown;
}

export interface ApiKey {
  id: string;
  name: string;
  scopes: Scope[];
  /** Present only in the response that created the key. */
  key?: string;
  [k: string]: unknown;
}

export interface Card {
  name: string;
  status?: string;
  records?: Record<string, string>;
  [k: string]: unknown;
}

export interface Claim {
  /** Pass to verify() once the proof is published. */
  claim_id: string;
  domain: string;
  /** The names this domain can take, best first. */
  namespaces?: string[];
  /** Publish either one to prove you control the domain. */
  dns?: { type: "TXT"; name: string; value: string };
  well_known?: { url: string; body: Record<string, string> };
  [k: string]: unknown;
}

export interface Program {
  namespace: string;
  domain: string;
  status?: "active" | "suspended";
  wallets: string[];
  terms?: Record<string, number>;
  [k: string]: unknown;
}

export interface ProgramCard {
  name: string;
  status?: string;
  term_months?: number;
  term_ends_at?: string;
  [k: string]: unknown;
}

// ---------- paid (x402) ----------

export interface PayeeCheckInput {
  /** The merchant's ENS name, e.g. shop.xcard.eth. */
  name: string;
  /** The checkout origin, https://… */
  origin: string;
  /** CAIP-2 network of the payout address, with pay_to. */
  network?: string;
  pay_to?: string;
}

export interface PayeeCheckResult {
  verdict: true | false | "inconclusive";
  reason: string;
  origin_verified?: boolean;
  [k: string]: unknown;
}

export interface TapVerifyInput {
  url: string;
  method?: string;
  /** The request's headers, including signature-input and signature. */
  headers: Record<string, string>;
}

export interface TapVerifyResult {
  ok: boolean;
  tag?: string;
  keyid?: string;
  code?: string;
  reason?: string;
  [k: string]: unknown;
}

export interface PolicyCheckInput {
  /** A card's ENS name, e.g. researcher.xcard.eth. */
  name: string;
  amount: number;
  currency: string;
  mcc: string;
}

export interface PolicyCheckResult {
  ok: boolean;
  code?: string;
  reason?: string;
  [k: string]: unknown;
}

export type Term = 3 | 6 | 12;

export interface SetupCardInput {
  /** <card>.<your program>.xcard.eth */
  name: string;
  term: Term;
  policy: Required<Pick<Policy, "limit_tx" | "limit_monthly" | "approver">> & Policy & { currencies?: string };
  /** Your own reference for the card, shown in your program's card list. */
  issuer_ref?: string;
}

export interface SetupCardResult {
  card: Card;
  term_months: Term;
  term_ends_at: string;
  /** The card's agent token: returned once, keep it secret. */
  agent_token: string;
  [k: string]: unknown;
}

export interface RenewCardResult {
  name: string;
  term_months: Term;
  term_ends_at: string;
  restored: boolean;
  [k: string]: unknown;
}
