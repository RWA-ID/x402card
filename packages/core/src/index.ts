// @xcard/core: code shared by the X Card Worker and its SDK, so the two can't drift.
//   records   the ENS text records that are a card's public policy
//   changes   what tightens a policy (applied at once) and what loosens it (needs the approver)
//   approvals EIP-712 typed data the approver signs
//   tap       Visa Trusted Agent Protocol: signing (agents) and verification (merchants)

/** The parents a card or merchant name can live under. */
export const NAMESPACES = ["xcard.eth", "x402card.eth"] as const;
export type Namespace = (typeof NAMESPACES)[number];

export * from "./records.ts";
export * from "./changes.ts";
export * from "./approvals.ts";
export * from "./tap/sign.ts";
export * from "./tap/verify.ts";
