// Self-serve merchant names: <slug>.xcard.eth, free, for whoever controls the domain.
//
//   1. claim    a signed-in person names a domain; we hand back a token to publish
//               as DNS TXT `_xcard.<domain>` = `xcard-verify=<token>`, or as
//               https://<domain>/.well-known/xcard.json {"xcard-verify": "<token>"}
//   2. verify   we look for it (DNS over HTTPS, or the file without following
//               redirects). The name comes from the domain, never from the person:
//               acme.com -> acme.xcard.eth; if that's taken, acme-com.xcard.eth.
//   3. publish  the gateway serves org.x402.origins (https://acme.com, plus any
//               subdomains they add), org.x402.payto (wallets they signed for) and
//               org.xcard.verified (domain | business).
//   4. recheck  daily. Three failed checks in a row suspend the listing (the
//               gateway stops serving its records, at once and without gas);
//               a passing check restores it. Domains lapse and get resold.
//
// Whoever proves the domain controls the name: a later verified claim by
// someone else takes it over. No support ticket, no brand list.
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { parse } from "tldts";
import type { Store } from "./store.ts";

export const PARENT = "xcard.eth";
export const CLAIM_TTL_S = 7 * 24 * 3600;
export const RECHECK_MS = 24 * 3600 * 1000;
export const FAILS_TO_SUSPEND = 3;
export const MAX_ORIGINS = 10;
export const MAX_PAYTO = 10;

export type Level = "domain" | "business";
export type Method = "dns" | "well-known";

export interface Merchant {
  slug: string;
  domain: string;
  /** Who manages it: the email that last proved the domain. */
  email: string;
  token: string;
  method: Method;
  level: Level;
  origins: string[];
  /** CAIP-10 style: eip155:8453:0xabc… */
  payto: string[];
  status: "active" | "suspended";
  verifiedAt: number;
  lastCheckedAt: number;
  failures: number;
}

export interface MerchantClaim {
  id: string;
  domain: string;
  email: string;
  token: string;
  createdAt: number;
}

export class MerchantError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** What the outside world needs: DNS answers and the well-known file. Swapped out in tests. */
export interface Probe {
  txt(name: string): Promise<string[]>;
  wellKnown(domain: string): Promise<unknown>;
}

export interface MerchantDeps {
  store: Store;
  probe: Probe;
  /** Can this slug's name be used? False for reserved names, card names and companies. */
  slugFree(slug: string): Promise<boolean>;
  /** Checks a wallet's signature (EOA, ERC-1271, ERC-6492) on the payee's chain. */
  verifySignature(network: string, address: Address, message: string, signature: Hex): Promise<boolean>;
  now?: () => number;
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TOKEN = /^[0-9a-f]{32}$/;
const txtName = (domain: string) => `_xcard.${domain}`;
const txtValue = (token: string) => `xcard-verify=${token}`;

/** A registrable ICANN domain (acme.com, acme.co.uk), lowercased; no IPs, no punycode, no subdomains. */
export function registrableDomain(input: unknown): string {
  if (typeof input !== "string") throw new MerchantError("bad_input", "domain is required");
  const host = input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  const p = parse(host);
  if (p.isIp || !p.domain || !p.isIcann || !p.domainWithoutSuffix) throw new MerchantError("bad_input", `${host} isn't a public domain name`);
  if (p.subdomain) throw new MerchantError("bad_input", `claim the domain itself (${p.domain}); subdomains are added as origins after`);
  if (host.split(".").some((l) => l.startsWith("xn--"))) throw new MerchantError("bad_input", "internationalised (punycode) domains need a manual review: write to hello@x-card.dev");
  return p.domain;
}

/** The names a domain may get, best first: acme.com -> acme, acme-com. */
export function slugCandidates(domain: string): string[] {
  const p = parse(domain);
  const base = p.domainWithoutSuffix!;
  return [base, `${base}-${p.publicSuffix!.replace(/\./g, "-")}`].filter((s) => SLUG.test(s));
}

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

export class Merchants {
  private d: MerchantDeps;
  constructor(d: MerchantDeps) { this.d = d; }
  private now() { return (this.d.now ?? Date.now)(); }

  async claim(email: string, domainInput: unknown) {
    const domain = registrableDomain(domainInput);
    const c: MerchantClaim = { id: crypto.randomUUID(), domain, email, token: hex(16), createdAt: this.now() };
    await this.d.store.kvPut(`mclaim:${c.id}`, c, CLAIM_TTL_S);
    return { claim_id: c.id, ...instructions(c), expires_in_days: CLAIM_TTL_S / 86400 };
  }

  async verify(email: string, claimId: string) {
    const c = await this.d.store.kvGet<MerchantClaim>(`mclaim:${claimId}`);
    if (!c || c.email !== email) throw new MerchantError("not_found", "no such claim on this account (claims last 7 days)");
    const method = await this.proves(c.domain, c.token);
    if (!method) throw new MerchantError("not_verified", `found neither the TXT record ${txtName(c.domain)} = "${txtValue(c.token)}" nor the file at https://${c.domain}/.well-known/xcard.json. DNS can take a few minutes to show up; try again.`);

    // The domain's existing listing moves to whoever proved it now; otherwise pick a free name.
    const existing = await this.byDomain(c.domain);
    let slug = existing?.slug;
    if (!slug) {
      for (const s of slugCandidates(c.domain)) {
        if ((await this.get(s)) || !(await this.d.slugFree(s))) continue;
        slug = s;
        break;
      }
    }
    if (!slug) throw new MerchantError("needs_review", `${slugCandidates(c.domain).map((s) => `${s}.${PARENT}`).join(" and ")} are taken; write to hello@x-card.dev`);

    const at = this.now();
    const m: Merchant = existing
      ? { ...existing, email, token: c.token, method, status: "active", verifiedAt: at, lastCheckedAt: at, failures: 0 }
      : { slug, domain: c.domain, email, token: c.token, method, level: "domain", origins: [`https://${c.domain}`], payto: [], status: "active", verifiedAt: at, lastCheckedAt: at, failures: 0 };
    if (existing && existing.email !== email) await this.unindex(existing.email, slug);
    await this.save(m);
    await this.index(email, slug);
    await this.d.store.kvPut(`mdomain:${c.domain}`, slug);
    await this.d.store.kvDelete(`mclaim:${claimId}`);
    return view(m);
  }

  get(slug: string) { return this.d.store.kvGet<Merchant>(`merchant:${slug}`); }

  async mine(email: string) {
    const out = [];
    for (const slug of await this.slugsOf(email)) {
      const m = await this.get(slug);
      if (m && m.email === email) out.push(view(m));
    }
    return out;
  }

  /** Origins must be https on the verified domain or a subdomain of it. */
  async setOrigins(email: string, slug: string, origins: unknown) {
    const m = await this.owned(email, slug);
    if (!Array.isArray(origins) || !origins.length || origins.length > MAX_ORIGINS) throw new MerchantError("bad_input", `origins: one to ${MAX_ORIGINS} https origins`);
    const out: string[] = [];
    for (const o of origins) {
      let u: URL;
      try { u = new URL(String(o)); } catch { throw new MerchantError("bad_input", `${o} isn't a URL`); }
      if (u.protocol !== "https:" || u.port || (u.pathname !== "/" && u.pathname !== "")) throw new MerchantError("bad_input", `${o}: use an https origin like https://shop.${m.domain}`);
      if (u.hostname !== m.domain && !u.hostname.endsWith(`.${m.domain}`)) throw new MerchantError("bad_input", `${u.hostname} isn't on ${m.domain}; verify that domain separately`);
      out.push(u.origin);
    }
    m.origins = [...new Set(out)];
    await this.save(m);
    return view(m);
  }

  /** Message a wallet signs to be listed as this merchant's payee on a network. */
  static paytoMessage(slug: string, network: string, address: string) {
    return `X Card: ${slug}.${PARENT} receives payments at ${getAddress(address)} on ${network}.`;
  }

  async addPayto(email: string, slug: string, input: { network?: unknown; address?: unknown; signature?: unknown }) {
    const m = await this.owned(email, slug);
    const network = typeof input.network === "string" ? input.network : "";
    if (!/^eip155:[1-9][0-9]{0,9}$/.test(network)) throw new MerchantError("bad_input", "network: an EVM chain as eip155:<chain id>, e.g. eip155:8453 for Base");
    if (typeof input.address !== "string" || !isAddress(input.address, { strict: false })) throw new MerchantError("bad_input", "address: a 0x address");
    if (typeof input.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(input.signature)) throw new MerchantError("bad_input", `signature: the wallet's personal_sign of the message from GET /v1/merchants/${slug}/payto-message`);
    const address = getAddress(input.address);
    const ok = await this.d.verifySignature(network, address, Merchants.paytoMessage(slug, network, address), input.signature as Hex).catch(() => false);
    if (!ok) throw new MerchantError("bad_signature", `that signature isn't ${address}'s over the payto message`);
    const entry = `${network}:${address}`;
    if (!m.payto.includes(entry)) {
      if (m.payto.length >= MAX_PAYTO) throw new MerchantError("limit_reached", `at most ${MAX_PAYTO} payout addresses`);
      m.payto = [...m.payto, entry];
      await this.save(m);
    }
    return view(m);
  }

  async removePayto(email: string, slug: string, entry: string) {
    const m = await this.owned(email, slug);
    m.payto = m.payto.filter((p) => p.toLowerCase() !== entry.toLowerCase());
    await this.save(m);
    return view(m);
  }

  async remove(email: string, slug: string) {
    const m = await this.owned(email, slug);
    await this.d.store.kvDelete(`merchant:${slug}`);
    await this.d.store.kvDelete(`mdomain:${m.domain}`);
    await this.d.store.deleteRecordsOf(`${slug}.${PARENT}`);
    await this.d.store.deleteHold(slug);
    await this.unindex(email, slug);
  }

  /** Operator: a person reviewed the business behind it. */
  async setLevel(slug: string, level: Level) {
    const m = await this.get(slug);
    if (!m) throw new MerchantError("not_found", `${slug}.${PARENT} isn't a merchant`);
    m.level = level;
    await this.save(m);
    return view(m);
  }

  /** Cron: re-check the oldest few listings. */
  async recheckDue(limit = 5) {
    const due: Merchant[] = [];
    for (const key of await this.d.store.kvKeys("merchant:")) {
      const m = await this.d.store.kvGet<Merchant>(key);
      if (m && this.now() - m.lastCheckedAt >= RECHECK_MS) due.push(m);
    }
    due.sort((a, b) => a.lastCheckedAt - b.lastCheckedAt);
    const out = [];
    for (const m of due.slice(0, limit)) out.push(await this.recheck(m));
    return out;
  }

  async recheck(m: Merchant) {
    const method = await this.proves(m.domain, m.token).catch(() => null);
    m.lastCheckedAt = this.now();
    if (method) {
      m.failures = 0;
      m.status = "active";
      m.method = method;
    } else {
      m.failures += 1;
      if (m.failures >= FAILS_TO_SUSPEND) m.status = "suspended";
    }
    await this.save(m);
    return { slug: m.slug, status: m.status, failures: m.failures };
  }

  // ---- internals ----

  private proves(domain: string, token: string) { return proveDomain(this.d.probe, domain, token); }

  private async owned(email: string, slug: string) {
    const m = await this.get(slug);
    if (!m || m.email !== email) throw new MerchantError("not_found", `${slug}.${PARENT} isn't one of your merchant names`);
    return m;
  }

  private async byDomain(domain: string) {
    const slug = await this.d.store.kvGet<string>(`mdomain:${domain}`);
    return slug ? this.get(slug) : null;
  }

  /** The record and what the gateway serves, written together. A suspended listing serves nothing. */
  private async save(m: Merchant) {
    await this.d.store.kvPut(`merchant:${m.slug}`, m);
    const name = `${m.slug}.${PARENT}`;
    if (m.status === "suspended") await this.d.store.deleteRecordsOf(name);
    else await this.d.store.putAnyRecords(name, gatewayRecords(m));
    await this.d.store.putHold(m.slug, { kind: "merchant", status: "active", at: m.verifiedAt });
  }

  private async slugsOf(email: string) { return (await this.d.store.kvGet<string[]>(`merchants:${email}`)) ?? []; }
  private async index(email: string, slug: string) {
    const s = await this.slugsOf(email);
    if (!s.includes(slug)) await this.d.store.kvPut(`merchants:${email}`, [...s, slug]);
  }
  private async unindex(email: string, slug: string) {
    await this.d.store.kvPut(`merchants:${email}`, (await this.slugsOf(email)).filter((x) => x !== slug));
  }
}

export function gatewayRecords(m: Merchant): Record<string, string> {
  return {
    "org.x402.origins": m.origins.join(" "),
    ...(m.payto.length ? { "org.x402.payto": m.payto.join(" ") } : {}),
    "org.xcard.verified": m.level,
    "org.xcard.domain": m.domain,
  };
}

/** Is the token published for this domain, by DNS TXT or the well-known file? Shared with programs.ts. */
export async function proveDomain(probe: Probe, domain: string, token: string): Promise<Method | null> {
  if (!TOKEN.test(token)) return null;
  const txt = await probe.txt(txtName(domain)).catch(() => [] as string[]);
  if (txt.some((t) => t.trim() === txtValue(token))) return "dns";
  const file = await probe.wellKnown(domain).catch(() => null);
  if (file && typeof file === "object" && (file as Record<string, unknown>)["xcard-verify"] === token) return "well-known";
  return null;
}

export const newToken = () => hex(16);

export function proofInstructions(domain: string, token: string) {
  return {
    dns: { type: "TXT", name: txtName(domain), value: txtValue(token) },
    well_known: { url: `https://${domain}/.well-known/xcard.json`, body: { "xcard-verify": token } },
  };
}

function instructions(c: MerchantClaim) {
  return {
    domain: c.domain,
    names: slugCandidates(c.domain).map((s) => `${s}.${PARENT}`),
    ...proofInstructions(c.domain, c.token),
  };
}

/** What anyone may see: no email, no token. */
export function view(m: Merchant) {
  return {
    name: `${m.slug}.${PARENT}`,
    domain: m.domain,
    status: m.status,
    level: m.level,
    origins: m.origins,
    payto: m.payto,
    verified_by: m.method,
    verified_at: new Date(m.verifiedAt).toISOString(),
    last_checked_at: new Date(m.lastCheckedAt).toISOString(),
    ...(m.failures ? { failed_checks: m.failures } : {}),
  };
}

/** DNS over HTTPS (Cloudflare) and a redirect-free, size-capped fetch of the well-known file. */
export const liveProbe: Probe = {
  async txt(name) {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`, {
      headers: { Accept: "application/dns-json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return [];
    const j = (await r.json()) as { Answer?: { type: number; data: string }[] };
    // A TXT answer is one or more quoted strings; join them as RFC 7208 does.
    return (j.Answer ?? []).filter((a) => a.type === 16).map((a) => (a.data.match(/"((?:[^"\\]|\\.)*)"/g) ?? [a.data]).map((s) => s.replace(/^"|"$/g, "")).join(""));
  },
  async wellKnown(domain) {
    const r = await fetch(`https://${domain}/.well-known/xcard.json`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (r.status !== 200) return null;
    const text = await r.text();
    if (text.length > 4096) return null;
    return JSON.parse(text);
  },
};
