// Card issuers X Card can drive. Each company connects its own issuer account;
// X Card never holds funds. An adapter turns that account's credentials into
// the Issuer interface (service.ts) and says what the issuer can do, so the
// policy engine knows which rules the card network enforces and which only
// X Card's pre-check does.
//
// Adding an issuer: implement Issuer, add an entry here, and pass the
// conformance suite (conformance.ts) against its sandbox.
import { AirwallexClient, KvTokenStore, PRODUCTION_BASE_URL, SANDBOX_BASE_URL } from "../airwallex/client.ts";
import { AirwallexIssuer, type Issuer } from "../service.ts";
import { LithicIssuer } from "./lithic.ts";
import { MarqetaIssuer } from "./marqeta.ts";
import { StripeIssuer } from "./stripe.ts";

export const CAPABILITIES = {
  issue: "create virtual cards",
  limits: "per-transaction, daily and monthly limits enforced by the card network",
  mcc: "merchant category allow-lists enforced by the card network",
  freeze: "freeze and unfreeze at the issuer",
  transactions: "read card transactions",
  balance: "read the funding balance",
  simulate: "place test charges (sandbox only)",
  realtime_auth: "X Card approves or declines each authorization live (policy enforced on the charge itself)",
} as const;
export type Capability = keyof typeof CAPABILITIES;

export type Environment = "sandbox" | "production";

export interface CredentialField {
  key: string;
  label: string;
  /** Placeholder shown in the console form. */
  hint?: string;
  /** Asked for only in these environments (default: all). */
  environments?: Environment[];
}

/** The fields an adapter asks for in one environment. */
export function fieldsFor(a: Pick<IssuerAdapter, "fields">, env: Environment): CredentialField[] {
  return a.fields.filter((f) => !f.environments || f.environments.includes(env));
}

export interface IssuerAdapter {
  id: string;
  name: string;
  fields: CredentialField[];
  environments: Environment[];
  capabilities(env: Environment): Capability[];
  connect(creds: Record<string, string>, env: Environment, ctx: { kv: KVNamespace; cacheKey: string }): Issuer;
  /** A cheap read that proves the credentials work, before they're saved. */
  check(issuer: Issuer): Promise<void>;
}

export const airwallex: IssuerAdapter = {
  id: "airwallex",
  name: "Airwallex",
  fields: [{ key: "client_id", label: "Client ID" }, { key: "api_key", label: "API key" }],
  environments: ["sandbox", "production"],
  capabilities: (env) => ["issue", "limits", "mcc", "freeze", "transactions", "balance", ...(env === "sandbox" ? (["simulate"] as const) : [])],
  connect(creds, env, ctx) {
    return new AirwallexIssuer(new AirwallexClient({
      clientId: creds.client_id,
      apiKey: creds.api_key,
      baseUrl: env === "production" ? PRODUCTION_BASE_URL : SANDBOX_BASE_URL,
      tokenStore: new KvTokenStore(ctx.kv, ctx.cacheKey),
    }), { sandbox: env === "sandbox" });
  },
  async check(issuer) {
    await issuer.walletAvailable("USD");
  },
};

export const stripe: IssuerAdapter = {
  id: "stripe",
  name: "Stripe",
  fields: [
    { key: "secret_key", label: "Restricted key", hint: "rk_… with Issuing read/write only" },
    { key: "cardholder_id", label: "Cardholder ID", hint: "ich_… cards are issued under" },
  ],
  environments: ["sandbox", "production"],
  capabilities: (env) => ["issue", "limits", "mcc", "freeze", "transactions", "balance", ...(env === "sandbox" ? (["simulate"] as const) : [])],
  connect: (creds, env) => new StripeIssuer({ secret_key: creds.secret_key, cardholder_id: creds.cardholder_id }, { sandbox: env === "sandbox" }),
  check: (issuer) => (issuer as StripeIssuer).verify(),
};

export const lithic: IssuerAdapter = {
  id: "lithic",
  name: "Lithic",
  fields: [{ key: "api_key", label: "API key" }],
  environments: ["sandbox", "production"],
  capabilities: (env) => ["issue", "limits", "mcc", "freeze", "transactions", "balance", ...(env === "sandbox" ? (["simulate"] as const) : [])],
  connect: (creds, env) => new LithicIssuer(creds.api_key, { sandbox: env === "sandbox" }),
  check: (issuer) => (issuer as LithicIssuer).verify(),
};

export const marqeta: IssuerAdapter = {
  id: "marqeta",
  name: "Marqeta",
  fields: [
    { key: "application_token", label: "Application token" },
    { key: "admin_access_token", label: "Admin access token" },
    { key: "card_product_token", label: "Card product token" },
    { key: "api_host", label: "API host", hint: "yourprogram-api.marqeta.com", environments: ["production"] },
  ],
  environments: ["sandbox", "production"],
  // No "mcc": Marqeta documents no allow-only-these-MCCs control, so categories are X Card's pre-check there.
  capabilities: (env) => ["issue", "limits", "freeze", "transactions", "balance", ...(env === "sandbox" ? (["simulate"] as const) : [])],
  connect: (creds, env) => new MarqetaIssuer({ application_token: creds.application_token, admin_access_token: creds.admin_access_token, card_product_token: creds.card_product_token, api_host: creds.api_host }, { sandbox: env === "sandbox" }),
  check: (issuer) => (issuer as MarqetaIssuer).verify(),
};

export const ADAPTERS: Record<string, IssuerAdapter> = { airwallex, stripe, lithic, marqeta };
