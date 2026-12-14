// What a person told us when they created an account: their name and, optionally,
// their company. Used to greet them in the console and to name their Stripe
// customer. It grants nothing: company access (an org and its namespace) is still
// a reviewed request.
//
// KV: profile:<email> → Profile

export interface Profile {
  name?: string;
  company?: string;
  createdAt: number;
  updatedAt: number;
}

interface KV {
  kvGet<T>(key: string): Promise<T | null>;
  kvPut(key: string, v: unknown, ttlS?: number): Promise<void>;
}

/** Trimmed, single-line, without control characters; "" when nothing usable. */
export function cleanField(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

export function getProfile(store: KV, email: string): Promise<Profile | null> {
  return store.kvGet<Profile>(`profile:${email.toLowerCase()}`);
}

/** Saves the fields given; a field left out (or blank) keeps what was there. */
export async function saveProfile(store: KV, email: string, input: { name?: unknown; company?: unknown }, now = Date.now()): Promise<Profile | null> {
  const name = cleanField(input.name, 80);
  const company = cleanField(input.company, 120);
  if (!name && !company) return getProfile(store, email);
  const prev = await getProfile(store, email);
  const next: Profile = { ...prev, ...(name ? { name } : {}), ...(company ? { company } : {}), createdAt: prev?.createdAt ?? now, updatedAt: now };
  await store.kvPut(`profile:${email.toLowerCase()}`, next);
  return next;
}
