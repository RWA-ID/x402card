// X Card plans: one description shared by the home page's pricing section and
// the console's Plan section. Prices and limits must match src/billing.ts
// (PLAN_CARDS, PLAN_USD); the console overlays the API's own figures.
(() => {
  "use strict";

  const PLANS = [
    {
      id: "free", name: "Free", usd: 0, cards: 3,
      tagline: "Try it with a few agents.",
      features: ["3 active cards", "A public ENS spend policy on every card", "Email or wallet approvals", "MCP connector, REST API, SDK and CLI"],
    },
    {
      id: "team", name: "Team", usd: 99, cards: 200,
      tagline: "A team's agents and staff cards.",
      features: ["Up to 200 active cards", "Everything in Free", "Monthly invoices and receipts", "Upgrade, downgrade or cancel any time"],
    },
    {
      id: "business", name: "Business", usd: 299, cards: 750, popular: true,
      tagline: "Cards across every department.",
      features: ["Up to 750 active cards", "Everything in Free", "Monthly invoices and receipts", "Upgrade, downgrade or cancel any time"],
    },
    {
      id: "enterprise", name: "Enterprise", usd: null, cards: null,
      tagline: "Fleets of agents, at scale.",
      features: ["More than 750 active cards", "Your own namespace: name.yourcompany.xcard.eth", "Limits set for your company", "A contract and invoicing"],
    },
  ];

  /** A card count as people read it: 1,000,000+ is a limit nobody will reach. */
  const cardsText = (n) => (n >= 1e6 ? "Unlimited" : Number(n).toLocaleString("en-US"));

  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (typeof v === "boolean") n.toggleAttribute(k, v);
      else n.setAttribute(k, v);
    }
    for (const kid of kids) if (kid != null && kid !== false) n.append(kid);
    return n;
  }

  /**
   * The plan cards. o.current: the plan id to mark as yours. o.action(plan): the
   * element for a card's foot (a button or link), or null for none.
   */
  function render(box, o = {}) {
    box.textContent = "";
    box.classList.add("plan-grid");
    for (const p of PLANS) {
      const current = o.current === p.id;
      const price = p.usd === null
        ? el("div", { class: "pc-price" }, el("b", { text: "Custom" }))
        : el("div", { class: "pc-price" }, el("b", { text: `$${p.usd}` }), el("span", { text: p.usd ? " / month" : " forever" }));
      box.append(el("article", { class: "pc" + (current ? " is-current" : "") + (p.popular ? " is-popular" : ""), "data-plan": p.id },
        el("header", { class: "pc-head" },
          el("span", { class: "pc-name", text: p.name }),
          current ? el("span", { class: "pc-badge is-yours", text: "Your plan" }) : p.popular ? el("span", { class: "pc-badge", text: "Most cards per dollar" }) : null),
        price,
        el("p", { class: "pc-tag", text: p.tagline }),
        el("ul", { class: "pc-feat" }, ...p.features.map((f) => el("li", { text: f }))),
        el("div", { class: "pc-foot" }, o.action ? o.action(p) : null)));
    }
  }

  window.XCardPlans = { PLANS, render, cardsText, byId: (id) => PLANS.find((p) => p.id === id) };
})();
