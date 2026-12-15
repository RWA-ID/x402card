// The adapter contract, run against the in-memory issuer on every CI run, and
// against each issuer's sandbox when its credentials are in the environment:
//   AWX_CLIENT_ID=… AWX_API_KEY=… node --test src/issuers/conformance.test.ts
//   STRIPE_TEST_KEY=rk_test_… STRIPE_CARDHOLDER_ID=ich_… (a test-mode account with Issuing on)
//   LITHIC_SANDBOX_KEY=…
//   MARQETA_APP_TOKEN=… MARQETA_ADMIN_TOKEN=… MARQETA_CARD_PRODUCT=… (public sandbox: keys on app.marqeta.com → API Keys)
import { AirwallexClient } from "../airwallex/client.ts";
import { AirwallexIssuer } from "../service.ts";
import { FakeIssuer } from "../testing.ts";
import { issuerConformance } from "./conformance.ts";
import { LithicIssuer } from "./lithic.ts";
import { MarqetaIssuer } from "./marqeta.ts";
import { StripeIssuer } from "./stripe.ts";

const env = process.env;

issuerConformance("fake", () => new FakeIssuer(), { simulate: true });

if (process.env.AWX_CLIENT_ID && process.env.AWX_API_KEY) {
  const awx = new AirwallexClient({ clientId: process.env.AWX_CLIENT_ID, apiKey: process.env.AWX_API_KEY });
  issuerConformance("airwallex-sandbox", () => new AirwallexIssuer(awx), { simulate: true });
}

if (env.STRIPE_TEST_KEY && env.STRIPE_CARDHOLDER_ID) {
  issuerConformance("stripe-test", () => new StripeIssuer({ secret_key: env.STRIPE_TEST_KEY!, cardholder_id: env.STRIPE_CARDHOLDER_ID! }, { sandbox: true }), { simulate: true });
}

if (env.LITHIC_SANDBOX_KEY) {
  issuerConformance("lithic-sandbox", () => new LithicIssuer(env.LITHIC_SANDBOX_KEY!, { sandbox: true }), { simulate: true });
}

if (env.MARQETA_APP_TOKEN && env.MARQETA_ADMIN_TOKEN && env.MARQETA_CARD_PRODUCT) {
  issuerConformance("marqeta-sandbox", () => new MarqetaIssuer({ application_token: env.MARQETA_APP_TOKEN!, admin_access_token: env.MARQETA_ADMIN_TOKEN!, card_product_token: env.MARQETA_CARD_PRODUCT! }, { sandbox: true }), { simulate: true, mcc: false });
}
