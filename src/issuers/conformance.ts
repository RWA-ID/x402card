// The contract every issuer adapter must meet, as node:test cases. Run it
// against an adapter's sandbox before adding it to registry.ts:
//
//   import { issuerConformance } from "./conformance.ts";
//   issuerConformance("acme-issuing", () => new AcmeIssuer(sandboxCreds), { simulate: true });
//
// Each case is one guarantee the policy engine relies on.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuthorizationControls } from "../airwallex/issuing.ts";
import type { Issuer } from "../service.ts";

const controls = (perTx: number, mcc: string[] = ["5734"]): AuthorizationControls => ({
  allowed_transaction_count: "MULTIPLE",
  transaction_limits: { currency: "USD", limits: [{ amount: perTx, interval: "PER_TRANSACTION" }, { amount: perTx * 10, interval: "MONTHLY" }] },
  allowed_currencies: ["USD"],
  allowed_merchant_categories: mcc,
});

/**
 * simulate: the adapter can place sandbox charges. mcc: false when the issuer can't
 * enforce a merchant-category allow-list (or simulate a category), as at Marqeta:
 * there the category check is X Card's pre-check only, so it's not asserted here.
 */
export function issuerConformance(name: string, make: () => Issuer | Promise<Issuer>, opts: { simulate?: boolean; mcc?: boolean } = {}) {
  const fresh = async () => {
    const issuer = await make();
    const holder = await issuer.createCardholder(`conformance+${crypto.randomUUID().slice(0, 8)}@example.com`);
    return { issuer, holder };
  };

  test(`${name}: issues an active card and never exposes a full card number`, async () => {
    const { issuer, holder } = await fresh();
    const card = await issuer.createCard({ cardholderId: holder.cardholderId, nickName: "conformance", controls: controls(25), requestId: crypto.randomUUID() });
    assert.ok(card.cardId);
    assert.equal(await issuer.getCardStatus(card.cardId), "ACTIVE");
    if (card.last4 !== undefined) assert.match(card.last4, /^\d{4}$/);
    assert.ok(!JSON.stringify(card).match(/\d{13,19}/), "no PAN in the create result");
  });

  test(`${name}: a retried create (same request id) doesn't issue a second card`, async () => {
    const { issuer, holder } = await fresh();
    const requestId = crypto.randomUUID();
    const a = await issuer.createCard({ cardholderId: holder.cardholderId, nickName: "retry", controls: controls(25), requestId });
    const b = await issuer.createCard({ cardholderId: holder.cardholderId, nickName: "retry", controls: controls(25), requestId });
    assert.equal(a.cardId, b.cardId);
  });

  test(`${name}: freeze and unfreeze take effect at the issuer`, async () => {
    const { issuer, holder } = await fresh();
    const { cardId } = await issuer.createCard({ cardholderId: holder.cardholderId, nickName: "freeze", controls: controls(25), requestId: crypto.randomUUID() });
    await issuer.updateCard(cardId, { status: "INACTIVE" });
    assert.equal(await issuer.getCardStatus(cardId), "INACTIVE");
    await issuer.updateCard(cardId, { status: "ACTIVE" });
    assert.equal(await issuer.getCardStatus(cardId), "ACTIVE");
  });

  test(`${name}: limits can be changed after issue`, async () => {
    const { issuer, holder } = await fresh();
    const { cardId } = await issuer.createCard({ cardholderId: holder.cardholderId, nickName: "limits", controls: controls(25), requestId: crypto.randomUUID() });
    await issuer.updateCard(cardId, { controls: controls(10) });
    assert.equal(await issuer.getCardStatus(cardId), "ACTIVE");
  });

  test(`${name}: transactions and balance read`, async () => {
    const { issuer, holder } = await fresh();
    const { cardId } = await issuer.createCard({ cardholderId: holder.cardholderId, nickName: "reads", controls: controls(25), requestId: crypto.randomUUID() });
    assert.ok(Array.isArray(await issuer.listTransactions(cardId)));
    assert.equal(typeof (await issuer.walletAvailable("USD")), "number");
  });

  if (opts.simulate) {
    test(`${name}: the card network enforces limits and merchant categories`, async () => {
      const { issuer, holder } = await fresh();
      const { cardId } = await issuer.createCard({ cardholderId: holder.cardholderId, nickName: "enforce", controls: controls(25, ["5734"]), requestId: crypto.randomUUID() });
      assert.equal((await issuer.simulateCharge(cardId, { amount: 5, currency: "USD", mcc: "5734", merchant: "Conformance" })).approved, true);
      assert.equal((await issuer.simulateCharge(cardId, { amount: 50, currency: "USD", mcc: "5734", merchant: "Conformance" })).approved, false, "over the per-tx limit");
      if (opts.mcc !== false) assert.equal((await issuer.simulateCharge(cardId, { amount: 5, currency: "USD", mcc: "5812", merchant: "Conformance" })).approved, false, "a category not allowed");
      await issuer.updateCard(cardId, { status: "INACTIVE" });
      assert.equal((await issuer.simulateCharge(cardId, { amount: 5, currency: "USD", mcc: "5734", merchant: "Conformance" })).approved, false, "frozen");
    });
  }
}
