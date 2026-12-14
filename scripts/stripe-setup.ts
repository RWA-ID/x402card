// Creates (or finds) X Card's Stripe catalog and Customer Portal configuration.
// Idempotent: products and prices are found by lookup key, the portal
// configuration by its metadata. Run once per Stripe environment:
//
//   STRIPE_SECRET_KEY=sk_test_… node scripts/stripe-setup.ts
//
// Prints the IDs to put in wrangler.jsonc vars. Never prints the key.

const KEY = process.env.STRIPE_SECRET_KEY?.trim();
if (!KEY) throw new Error("set STRIPE_SECRET_KEY");
const VERSION = "2026-11-18.endive";
// Software as a service, business use. Stripe Tax monitoring needs a tax code on each product.
const SAAS_BUSINESS = "txcd_10103001";

export const PLANS = [
  { plan: "team", name: "X Card Team", description: "Up to 200 active cards with public ENS spend policies, approvals and the console.", amount: 9900, lookup: "xcard_team_monthly" },
  { plan: "business", name: "X Card Business", description: "Up to 750 active cards with public ENS spend policies, approvals and the console.", amount: 29900, lookup: "xcard_business_monthly" },
] as const;

function form(obj: Record<string, unknown>, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v === undefined) continue;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === "object" ? form(x as Record<string, unknown>, `${key}[${i}]`, out) : out.append(`${key}[${i}]`, String(x))));
    else if (v && typeof v === "object") form(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function stripe<T = any>(method: string, path: string, body?: Record<string, unknown>, idem?: string): Promise<T> {
  const res = await fetch(`https://api.stripe.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Stripe-Version": VERSION,
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      ...(idem ? { "Idempotency-Key": idem } : {}),
    },
    body: body ? form(body).toString() : undefined,
  });
  const data = (await res.json()) as any;
  if (!res.ok) throw new Error(`${method} ${path}: ${data?.error?.message ?? res.status}`);
  return data as T;
}

const mode = KEY.startsWith("sk_live_") || KEY.startsWith("rk_live_") ? "LIVE" : "test";
console.log(`Stripe ${mode} mode, API ${VERSION}`);

const prices: Record<string, string> = {};
const products: string[] = [];
for (const p of PLANS) {
  const found = await stripe("GET", `/v1/prices?active=true&lookup_keys[]=${p.lookup}&expand[]=data.product`);
  let price = found.data[0];
  if (price && (price.unit_amount !== p.amount || price.currency !== "usd" || price.recurring?.interval !== "month")) {
    throw new Error(`${p.lookup} exists with different terms (${price.unit_amount} ${price.currency}/${price.recurring?.interval}); archive it in the Dashboard first`);
  }
  if (!price) {
    const product = await stripe("POST", "/v1/products", { name: p.name, description: p.description, tax_code: SAAS_BUSINESS, metadata: { xcard_plan: p.plan } }, `xcard-product-${p.plan}-v1`);
    price = await stripe("POST", "/v1/prices", {
      product: product.id, currency: "usd", unit_amount: p.amount, recurring: { interval: "month" },
      tax_behavior: "exclusive", lookup_key: p.lookup, metadata: { xcard_plan: p.plan },
    }, `xcard-price-${p.plan}-v1`);
    console.log(`created ${p.name}: ${product.id} / ${price.id}`);
  } else {
    console.log(`found   ${p.name}: ${typeof price.product === "string" ? price.product : price.product.id} / ${price.id}`);
  }
  prices[p.plan] = price.id;
  products.push(typeof price.product === "string" ? price.product : price.product.id);
}

// Customer Portal: switch between the plans, update the card, see invoices, cancel at period end.
const configs = await stripe("GET", "/v1/billing_portal/configurations?limit=100");
let portal = configs.data.find((c: any) => c.metadata?.xcard === "v1" && c.active);
const portalBody = {
  business_profile: { headline: "X Card billing", privacy_policy_url: "https://x-card.dev/legal.html#privacy", terms_of_service_url: "https://x-card.dev/legal.html#terms" },
  default_return_url: "https://x-card.dev/console#billing",
  features: {
    invoice_history: { enabled: true },
    payment_method_update: { enabled: true },
    customer_update: { enabled: true, allowed_updates: ["email", "address", "tax_id"] },
    subscription_cancel: { enabled: true, mode: "at_period_end", cancellation_reason: { enabled: true, options: ["too_expensive", "missing_features", "switched_service", "unused", "other"] } },
    subscription_update: {
      enabled: true,
      default_allowed_updates: ["price"],
      proration_behavior: "create_prorations",
      products: products.map((product, i) => ({ product, prices: [prices[PLANS[i].plan]] })),
    },
  },
  metadata: { xcard: "v1" },
};
portal = portal
  ? await stripe("POST", `/v1/billing_portal/configurations/${portal.id}`, portalBody)
  : await stripe("POST", "/v1/billing_portal/configurations", portalBody, "xcard-portal-v1");
console.log(`portal  ${portal.id}`);

console.log(`\nwrangler.jsonc vars:\n  "STRIPE_PRICE_TEAM": "${prices.team}",\n  "STRIPE_PRICE_BUSINESS": "${prices.business}",\n  "STRIPE_PORTAL_CONFIG": "${portal.id}"`);
