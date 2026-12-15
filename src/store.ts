// KV layout. Public records and private Airwallex IDs live under separate
// prefixes; only rec:* is ever served by the gateway.
// <label> is the card key: the bare label for x402card.eth, the full name for
// xcard.eth (see cardKeyOf in ens/gateway.ts).
//   rec:<label>       public ENS text records (TextRecords JSON)
//   card:<label>      private { cardholderId, cardId, last4, ... }
//   op:<kind>:<key>   request_id reserved for an in-flight write (reused on retry)
//   appr:<id>         funding approvals
//   tok:<sha256>      agent token -> label it may act for
//   evt:<label>       recent policy events (escalations, freezes) for the feed
//   pay:<label>:<id>  result of a pay call, replayed when the agent retries with the same request_id (24h)
//   tapok:<label>:<origin>  a payment to this merchant was approved, so a TAP checkout signature may be issued (15 min)
//   tapn:<nonce>      TAP nonce seen by the demo merchant (8 min)
//   authz:<handle>    an MCP client sign-in in progress on /authorize (10 min; see oauth/authorize.ts)
//   awx:token         cached Airwallex token (see airwallex/client.ts)
//   otp:<sha256(email)>      a sign-in code in flight: { hash, tries } (10 min; see auth/email.ts)
//   otprl:<sha256(email)>    sign-in codes sent to this email this hour (rate limit)
//   otpip:<ip>               sign-in codes requested from this IP this hour
//   sess:<sha256>            email session token -> { email, createdAt } (7 days)
//   acct:<email>             cards an email account issued or approves, by key (like wallet:)
//   org:<slug>               a company: { slug, name, operators, caps }
//   orgm:<email>             the org this email operates
//   orgc:<slug>              the org's cards, by key
//   claim:<sha256>           a card's one-time claim link -> { label, email, expiresAt } (7 days)
//   claimof:<label>          that link's hash, so sending a new one ends the old one
//   batch:<id>               a CSV of cards, previewed or being issued (7 days)
//   batchrun:<id>            a batch still issuing, for the cron
//   batchlock:<id>           the batch's one runner (a minute at most)
//   req:<id>                 a company's or merchant's access request from the site
//   hold:<slug>              <slug>.xcard.eth is spoken for: a request under review (30 days) or a merchant's name
//   merchant:<slug>          a self-serve merchant name (merchants.ts): domain, owner email, origins, payto, status
//   mdomain:<domain>         the slug a verified domain holds
//   merchants:<email>        slugs that email manages
//   mclaim:<id>              a domain claim waiting for its DNS/well-known proof (7 days)
//   apikey:<sha256>          an API key (xk_…) -> ApiKey { id, email, name, scopes, … } (see apikeys.ts)
//   apikeys:<email>          that email's keys: [{ id, hash }]
import type { TextRecords } from "@xcard/core";
import type { PendingApproval } from "./policy/approvals.ts";
import type { RecordSource } from "./ens/gateway.ts";

export interface ApiKey {
  /** Public handle, shown in lists and used to revoke: the key's first 8 characters after xk_. */
  id: string;
  /** The signed-in person who made it; the key acts with their access, never more. */
  email: string;
  name: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt?: number;
}

export interface CardRef {
  cardholderId: string;
  cardId: string;
  last4?: string;
  createdAt: number;
  /** Who issued it for themselves: a wallet (connector test cards) or an email (demo accounts); absent = the operator. */
  issuedBy?: string;
  /** The company it belongs to; that org's operators manage it. */
  org?: string;
  /** The person it was issued to, by email. They get access by claiming it. */
  holder?: string;
  claimedAt?: number;
  /** The company's issuer connection it was issued on (issuers/connections.ts); absent = X Card's own sandbox. */
  connection?: string;
}

export interface BatchRow {
  /** Its line in the file. */
  line: number;
  name: string;
  holder: string;
  records: TextRecords;
  /** An existing card on the company's issuer, linked instead of issuing a new one. */
  issuer_card_id?: string;
  status: "invalid" | "pending" | "issued" | "failed";
  error?: string;
  claim_sent?: boolean;
  last4?: string;
}

export interface Batch {
  id: string;
  org: string;
  /** The operator who uploaded it. */
  by: string;
  status: "preview" | "running" | "done";
  rows: BatchRow[];
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface Claim {
  label: string;
  email: string;
  expiresAt: number;
}

/** A company. Operators issue and manage its cards; approvals stay with each card's card.approver. */
export interface Org {
  slug: string;
  name: string;
  /** Lowercase emails. */
  operators: string[];
  caps: { tx: number; daily: number; monthly: number; cards: number };
  createdAt: number;
}

/** A company or merchant asking for access on the site. Grants nothing until a person acts on it. */
export interface AccessRequest {
  id: string;
  kind: "org" | "merchant";
  slug: string;
  company: string;
  email: string;
  /** Companies: how many cards they expect. */
  cards?: string;
  /** Merchants: the origins they take payments on. */
  origins?: string[];
  note?: string;
  /** A hint for the reviewer: does the email look like it belongs to this name? */
  domain_check?: { result: "match" | "mismatch" | "free_email"; detail: string };
  at: number;
}

export interface NameHold {
  kind: "org" | "merchant";
  status: "requested" | "active";
  at: number;
}

export interface CardEvent {
  at: number;
  /** "blocked" = refused by x402card's pre-check; "declined" = refused by the issuer. */
  kind: "issued" | "charged" | "blocked" | "declined" | "funded" | "escalated" | "approved" | "denied" | "frozen" | "unfrozen" | "policy";
  detail: string;
  amount?: number;
  currency?: string;
  /** Decline/block code, e.g. MERCHANT_CATEGORY_NOT_ALLOWED. */
  code?: string;
}

const MAX_EVENTS = 50;

export class Store implements RecordSource {
  private kv: KVNamespace;
  constructor(kv: KVNamespace) { this.kv = kv; }

  getRecords(label: string) { return this.kv.get<TextRecords>(`rec:${label}`, "json"); }
  putRecords(label: string, r: TextRecords) { return this.kv.put(`rec:${label}`, JSON.stringify(r)); }
  /** Records outside the card schema (a merchant's org.x402.* and org.xcard.*). */
  putAnyRecords(label: string, r: Record<string, string>) { return this.kv.put(`rec:${label}`, JSON.stringify(r)); }
  deleteRecordsOf(label: string) { return this.kv.delete(`rec:${label}`); }

  // Plain JSON values, for modules that own their own prefixes (merchants.ts).
  kvGet<T>(key: string) { return this.kv.get<T>(key, "json"); }
  kvPut(key: string, v: unknown, ttlS?: number) { return this.kv.put(key, JSON.stringify(v), ttlS ? { expirationTtl: ttlS } : undefined); }
  kvDelete(key: string) { return this.kv.delete(key); }
  async kvKeys(prefix: string): Promise<string[]> {
    const out: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.kv.list({ prefix, cursor });
      out.push(...page.keys.map((k) => k.name));
      cursor = page.list_complete ? undefined : (page as { cursor?: string }).cursor;
    } while (cursor);
    return out;
  }

  getCard(label: string) { return this.kv.get<CardRef>(`card:${label}`, "json"); }
  putCard(label: string, c: CardRef) { return this.kv.put(`card:${label}`, JSON.stringify(c)); }

  /**
   * Cards issued to a wallet, by key (lowercase address). A direct get, so a
   * card shows up at once; list() can lag new keys by about a minute.
   */
  async walletIndex(address: string): Promise<string[]> {
    return (await this.kv.get<string[]>(`wallet:${address.toLowerCase()}`, "json")) ?? [];
  }
  async addToWalletIndex(address: string, label: string): Promise<void> {
    const have = await this.walletIndex(address);
    if (!have.includes(label)) await this.kv.put(`wallet:${address.toLowerCase()}`, JSON.stringify([...have, label]));
  }

  /** Cards an email account issued or approves, by key. Direct get, like walletIndex. */
  async accountIndex(email: string): Promise<string[]> {
    return (await this.kv.get<string[]>(`acct:${email.toLowerCase()}`, "json")) ?? [];
  }
  async addToAccountIndex(email: string, label: string): Promise<void> {
    const have = await this.accountIndex(email);
    if (!have.includes(label)) await this.kv.put(`acct:${email.toLowerCase()}`, JSON.stringify([...have, label]));
  }

  getOrg(slug: string) { return this.kv.get<Org>(`org:${slug}`, "json"); }
  /** Writes the org and moves its operators' memberships to match. */
  async putOrg(org: Org, removed: string[] = []) {
    await this.kv.put(`org:${org.slug}`, JSON.stringify(org));
    await Promise.all(org.operators.map((e) => this.kv.put(`orgm:${e}`, org.slug)));
    await Promise.all(removed.map((e) => this.kv.delete(`orgm:${e}`)));
  }
  /** The org this email operates, if it's still listed there. */
  async orgOf(email: string): Promise<Org | null> {
    const me = email.toLowerCase();
    const slug = await this.kv.get(`orgm:${me}`);
    const org = slug ? await this.getOrg(slug) : null;
    return org?.operators.includes(me) ? org : null;
  }
  async orgIndex(slug: string): Promise<string[]> {
    return (await this.kv.get<string[]>(`orgc:${slug}`, "json")) ?? [];
  }
  async addToOrgIndex(slug: string, label: string): Promise<void> {
    const have = await this.orgIndex(slug);
    if (!have.includes(label)) await this.kv.put(`orgc:${slug}`, JSON.stringify([...have, label]));
  }

  putRequest(r: AccessRequest) { return this.kv.put(`req:${r.id}`, JSON.stringify(r)); }
  async listRequests(): Promise<AccessRequest[]> {
    const { keys } = await this.kv.list({ prefix: "req:" });
    const all = await Promise.all(keys.map((k) => this.kv.get<AccessRequest>(k.name, "json")));
    return all.filter((r) => r !== null).sort((a, b) => b.at - a.at);
  }
  getHold(slug: string) { return this.kv.get<NameHold>(`hold:${slug}`, "json"); }
  /** ttlS: a request's hold lapses unless someone acts on it; a merchant's name doesn't. */
  putHold(slug: string, h: NameHold, ttlS?: number) {
    return this.kv.put(`hold:${slug}`, JSON.stringify(h), ttlS ? { expirationTtl: ttlS } : undefined);
  }
  deleteHold(slug: string) { return this.kv.delete(`hold:${slug}`); }

  getClaim(hash: string) { return this.kv.get<Claim>(`claim:${hash}`, "json"); }
  /** Stores a card's claim link, ending any earlier one. */
  async putClaim(hash: string, c: Claim, ttlS: number) {
    const old = await this.kv.get(`claimof:${c.label}`);
    if (old) await this.kv.delete(`claim:${old}`);
    await this.kv.put(`claim:${hash}`, JSON.stringify(c), { expirationTtl: ttlS });
    await this.kv.put(`claimof:${c.label}`, hash, { expirationTtl: ttlS });
  }
  async deleteClaim(hash: string, label: string) {
    await this.kv.delete(`claim:${hash}`);
    await this.kv.delete(`claimof:${label}`);
  }

  getBatch(id: string) { return this.kv.get<Batch>(`batch:${id}`, "json"); }
  putBatch(b: Batch) { return this.kv.put(`batch:${b.id}`, JSON.stringify(b), { expirationTtl: 7 * 24 * 3600 }); }
  markBatchRunning(id: string) { return this.kv.put(`batchrun:${id}`, "1", { expirationTtl: 7 * 24 * 3600 }); }
  clearBatchRunning(id: string) { return this.kv.delete(`batchrun:${id}`); }
  async runningBatches() {
    const { keys } = await this.kv.list({ prefix: "batchrun:" });
    return keys.map((k) => k.name.slice("batchrun:".length));
  }
  /** Best effort, like every KV check: advanceBatch also tolerates a racing runner. */
  async lockBatch(id: string) {
    if ((await this.kv.get(`batchlock:${id}`)) !== null) return false;
    await this.kv.put(`batchlock:${id}`, "1", { expirationTtl: 60 });
    return true;
  }
  unlockBatch(id: string) { return this.kv.delete(`batchlock:${id}`); }

  getOtp(key: string) { return this.kv.get<{ hash: string; tries: number }>(`otp:${key}`, "json"); }
  putOtp(key: string, v: { hash: string; tries: number }) { return this.kv.put(`otp:${key}`, JSON.stringify(v), { expirationTtl: 10 * 60 }); }
  deleteOtp(key: string) { return this.kv.delete(`otp:${key}`); }

  /** Counts one more hit on a rate-limit key; returns the count including it (window = 1 hour). */
  async hit(key: string): Promise<number> {
    const n = Number((await this.kv.get(key)) ?? "0") + 1;
    await this.kv.put(key, String(n), { expirationTtl: 3600 });
    return n;
  }

  getApiKey(hash: string) { return this.kv.get<ApiKey>(`apikey:${hash}`, "json"); }
  putApiKey(hash: string, k: ApiKey) { return this.kv.put(`apikey:${hash}`, JSON.stringify(k)); }
  async apiKeyIndex(email: string): Promise<{ id: string; hash: string }[]> {
    return (await this.kv.get<{ id: string; hash: string }[]>(`apikeys:${email}`, "json")) ?? [];
  }
  putApiKeyIndex(email: string, keys: { id: string; hash: string }[]) { return this.kv.put(`apikeys:${email}`, JSON.stringify(keys)); }
  deleteApiKey(hash: string) { return this.kv.delete(`apikey:${hash}`); }

  getSession(hash: string) { return this.kv.get<{ email: string; createdAt: number }>(`sess:${hash}`, "json"); }
  putSession(hash: string, email: string) {
    return this.kv.put(`sess:${hash}`, JSON.stringify({ email, createdAt: Date.now() }), { expirationTtl: 7 * 24 * 3600 });
  }
  deleteSession(hash: string) { return this.kv.delete(`sess:${hash}`); }

  /** Next self-serve test number (test1, test2, …). Not atomic; the caller skips names already taken. */
  async nextTestNumber(): Promise<number> {
    const n = Number((await this.kv.get("seq:test")) ?? "0") + 1;
    await this.kv.put("seq:test", String(n));
    return n;
  }

  async listLabels(): Promise<string[]> {
    const { keys } = await this.kv.list({ prefix: "card:" });
    return keys.map((k) => k.name.slice("card:".length));
  }

  /** Returns the request_id reserved for this operation, creating one if needed. */
  async requestIdFor(kind: string, key: string): Promise<string> {
    const k = `op:${kind}:${key}`;
    const existing = await this.kv.get(k);
    if (existing) return existing;
    const id = crypto.randomUUID();
    await this.kv.put(k, id, { expirationTtl: 24 * 3600 });
    return id;
  }
  clearRequestId(kind: string, key: string) { return this.kv.delete(`op:${kind}:${key}`); }

  getApproval(id: string) { return this.kv.get<PendingApproval & { sig: string }>(`appr:${id}`, "json"); }
  putApproval(a: PendingApproval & { sig: string }) { return this.kv.put(`appr:${a.id}`, JSON.stringify(a)); }

  async listApprovals(): Promise<(PendingApproval & { sig: string })[]> {
    const { keys } = await this.kv.list({ prefix: "appr:" });
    const all = await Promise.all(keys.map((k) => this.kv.get<PendingApproval & { sig: string }>(k.name, "json")));
    return all.filter((a) => a !== null).sort((a, b) => b.createdAt - a.createdAt);
  }

  async tokenLabel(tokenHash: string) { return this.kv.get(`tok:${tokenHash}`); }
  putToken(tokenHash: string, label: string) { return this.kv.put(`tok:${tokenHash}`, label); }

  async getEvents(label: string): Promise<CardEvent[]> {
    return (await this.kv.get<CardEvent[]>(`evt:${label}`, "json")) ?? [];
  }
  async addEvent(label: string, e: CardEvent) {
    const events = [e, ...(await this.getEvents(label))].slice(0, MAX_EVENTS);
    await this.kv.put(`evt:${label}`, JSON.stringify(events));
  }

  getPayment<T>(label: string, requestId: string) { return this.kv.get<T>(`pay:${label}:${requestId}`, "json"); }
  putPayment(label: string, requestId: string, result: unknown) {
    return this.kv.put(`pay:${label}:${requestId}`, JSON.stringify(result), { expirationTtl: 24 * 3600 });
  }

  /** Opens the TAP checkout window for a merchant origin after a payment to it was approved. */
  allowTapCheckout(label: string, origin: string) {
    return this.kv.put(`tapok:${label}:${origin}`, String(Date.now()), { expirationTtl: 15 * 60 });
  }
  async tapCheckoutAllowed(label: string, origin: string) { return (await this.kv.get(`tapok:${label}:${origin}`)) !== null; }

  getAuthz<T>(handle: string) { return this.kv.get<T>(`authz:${handle}`, "json"); }
  putAuthz(handle: string, v: unknown) { return this.kv.put(`authz:${handle}`, JSON.stringify(v), { expirationTtl: 10 * 60 }); }
  deleteAuthz(handle: string) { return this.kv.delete(`authz:${handle}`); }

  /**
   * TAP replay check for the demo merchant. KV is eventually consistent, so two
   * requests racing within a second can both pass; a real merchant wants a
   * strongly consistent store (a Durable Object) here.
   */
  async claimTapNonce(nonce: string, ttlS: number): Promise<boolean> {
    const k = `tapn:${nonce}`;
    if ((await this.kv.get(k)) !== null) return false;
    await this.kv.put(k, "1", { expirationTtl: Math.max(60, ttlS) });
    return true;
  }
}
