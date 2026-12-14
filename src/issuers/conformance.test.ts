// The adapter contract, run against the in-memory issuer on every CI run, and
// against Airwallex's sandbox when its credentials are in the environment:
//   AWX_CLIENT_ID=… AWX_API_KEY=… node --test src/issuers/conformance.test.ts
import { AirwallexClient } from "../airwallex/client.ts";
import { AirwallexIssuer } from "../service.ts";
import { FakeIssuer } from "../testing.ts";
import { issuerConformance } from "./conformance.ts";

issuerConformance("fake", () => new FakeIssuer(), { simulate: true });

if (process.env.AWX_CLIENT_ID && process.env.AWX_API_KEY) {
  const awx = new AirwallexClient({ clientId: process.env.AWX_CLIENT_ID, apiKey: process.env.AWX_API_KEY });
  issuerConformance("airwallex-sandbox", () => new AirwallexIssuer(awx), { simulate: true });
}
