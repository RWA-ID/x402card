// Shared HTTP plumbing for issuer adapters (Stripe, Lithic, Marqeta).
// Errors carry the issuer's own code and message, never the request or response
// body: a card response can hold a PAN, and errors end up in logs and API replies.

export type Fetch = typeof fetch;

const MAX_429_RETRIES = 3;

export class IssuerApiError extends Error {
  issuer: string;
  status: number;
  code: string | undefined;
  /** An ID the issuer points at (e.g. Lithic's conflicts_with: the card a retried create already made). Never secret. */
  ref: string | undefined;
  constructor(issuer: string, status: number, path: string, code: string | undefined, message: string | undefined, ref?: string) {
    super(`${issuer} ${status} on ${path}${code ? `: ${code}` : ""}${message ? ` ${message}` : ""}`.slice(0, 400));
    this.issuer = issuer;
    this.status = status;
    this.code = code;
    this.ref = ref;
  }
}

export interface Call {
  method: "GET" | "POST" | "PATCH" | "PUT";
  path: string;
  query?: Record<string, string | number | undefined>;
  /** JSON body, or a URLSearchParams for form-encoded APIs (Stripe). */
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * One JSON request with 429 backoff. `errorOf` pulls the issuer's error code and
 * message out of a failed response body; nothing else from the body is kept.
 */
export async function call<T>(
  issuer: string,
  base: string,
  auth: Record<string, string>,
  c: Call,
  errorOf: (body: unknown) => { code?: string; message?: string; ref?: string },
  f: Fetch = fetch,
): Promise<T> {
  const url = new URL(base + c.path);
  for (const [k, v] of Object.entries(c.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
  const form = c.body instanceof URLSearchParams;
  const init: RequestInit = {
    method: c.method,
    headers: {
      ...auth,
      Accept: "application/json",
      ...(c.body !== undefined ? { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" } : {}),
      ...c.headers,
    },
    body: c.body === undefined ? undefined : form ? String(c.body) : JSON.stringify(c.body),
  };
  for (let attempt = 0; ; attempt++) {
    const res = await f(url, init);
    if (res.status === 429 && attempt < MAX_429_RETRIES) {
      const after = Number(res.headers.get("retry-after"));
      await new Promise((r) => setTimeout(r, Number.isFinite(after) && after > 0 ? Math.min(after, 5) * 1000 : 250 * 2 ** attempt));
      continue;
    }
    const text = await res.text();
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (!res.ok) {
      const e = errorOf(body);
      throw new IssuerApiError(issuer, res.status, c.path, e.code, e.message, e.ref);
    }
    return body as T;
  }
}

/** Major units -> the issuer's integer minor units (cents). */
export function toMinor(amount: number, currency: string, decimals: (c: string) => number): number {
  return Math.round(amount * 10 ** decimals(currency));
}
export function toMajor(minor: number, currency: string, decimals: (c: string) => number): number {
  return minor / 10 ** decimals(currency);
}

/** Stripe-style nested form encoding: a[b][0][c]=v. */
export function formEncode(obj: Record<string, unknown>): URLSearchParams {
  const p = new URLSearchParams();
  const walk = (v: unknown, key: string) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${key}[${i}]`));
    else if (typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, `${key}[${k}]`);
    else p.append(key, String(v));
  };
  for (const [k, v] of Object.entries(obj)) walk(v, k);
  return p;
}

/** A short, stable hex digest: deterministic tokens for issuers whose idempotency is "reuse the same token". */
export async function shortHash(s: string, hexChars = 32): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, hexChars);
}
