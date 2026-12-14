// @xcard/core: code shared by the X Card Worker and its SDK, so the two can't drift.
// Phase 1 moves the policy records, approval typed data and TAP helpers here.

/** The parents a card or merchant name can live under. */
export const NAMESPACES = ["xcard.eth", "x402card.eth"] as const;
export type Namespace = (typeof NAMESPACES)[number];
