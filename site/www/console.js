// X Card console (console.html) and the one-request approval page (approve.html).
//
// Console: sign in by email (a demo account: your cards, issuing, your
// approvals) or with the operator's admin token (every card). The email
// session is shared with auth.js (localStorage); the admin token stays in this
// tab only (sessionStorage).
//
// Approval page (#<id>): an email approver confirms signed in with a code;
// a wallet or ENS approver signs EIP-712 typed data with their wallet.
// ?api=http://127.0.0.1:8787 points the page at a local Worker.
(() => {
  "use strict";

  const Auth = window.XCardAuth;
  const API = Auth.API;
  const TOKEN_KEY = "x402card.admin";
  const qs = new URLSearchParams(location.search);
  // Opened by the chat's approval card: decide this one request, then close.
  const POPUP = qs.get("popup");
  // Approvals carry the card key: a bare label for x402card.eth, the full name for xcard.eth.
  const fullName = (key) => (key.includes(".") ? key : key + ".x402card.eth");
  const POLL_MS = 5000;
  const $ = (s, el = document) => el.querySelector(s);
  const R = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const CONSOLE = !!$("[data-app]");
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  // The approval page without a request is just the console.
  if (!CONSOLE && !UUID.test(location.hash.slice(1))) { location.replace("console.html" + location.search); return; }

  let admin = readAdmin();
  let me = null; // { email } or { admin: true }, from /api/me
  let caps = null;
  let busy = false;
  let focusId = location.hash.slice(1);
  let timer;
  let lastSig = "";

  function readAdmin() { try { return sessionStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; } }
  function saveAdmin(t) { try { t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY); } catch { /* private mode */ } }
  const bearer = () => admin || Auth.session()?.token || "";

  // ---------- helpers ----------
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") n.className = v;
      else if (k === "style") n.setAttribute("style", v);
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (k === "text") n.textContent = v;
      // Boolean attributes: setAttribute("disabled", false) would still disable.
      else if (typeof v === "boolean") n.toggleAttribute(k, v);
      else n.setAttribute(k, v);
    }
    for (const kid of kids) if (kid != null) n.append(kid);
    return n;
  }
  const money = (n, cur = "USD") => {
    const v = Number(n);
    if (!Number.isFinite(v)) return "—";
    const sym = { USD: "$", EUR: "€", GBP: "£", JPY: "¥" }[cur];
    return (sym ?? "") + v.toLocaleString("en-US", { maximumFractionDigits: 2 }) + (sym ? "" : " " + cur);
  };
  const ago = (t) => {
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return s + "s ago";
    if (s < 3600) return Math.round(s / 60) + "m ago";
    if (s < 86400) return Math.round(s / 3600) + "h ago";
    return Math.round(s / 86400) + "d ago";
  };
  const STATUS = {
    pending: ["PENDING_HUMAN", "var(--warning)", "oklch(var(--warning-lch) / 0.1)"],
    approved: ["APPROVED", "var(--success)", "oklch(var(--success-lch) / 0.1)"],
    denied: ["DENIED", "var(--error)", "oklch(var(--error-lch) / 0.12)"],
    expired: ["EXPIRED", "var(--muted)", "rgb(var(--ink) / 0.06)"],
    active: ["ACTIVE", "var(--success)", "oklch(var(--success-lch) / 0.1)"],
    frozen: ["FROZEN", "var(--ice)", "oklch(var(--ice-lch) / 0.1)"],
  };
  const pill = (k) => { const [t, c, bg] = STATUS[k] || [k.toUpperCase(), "var(--muted)", "rgb(var(--ink) / 0.06)"]; return el("span", { class: "status-pill", style: `color:${c};background:${bg}`, text: t }); };
  const short = (a) => a.slice(0, 6) + "…" + a.slice(-4);
  // card.approver as people read it: the name or email, or a bare address shortened.
  const who = (s) => (/^0x[0-9a-fA-F]{40}$/.test(s) ? short(s) : s);
  const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(s || "");

  async function api(path, opts = {}) {
    const r = await fetch(API + path, {
      ...opts,
      headers: { Authorization: "Bearer " + bearer(), ...(opts.body ? { "Content-Type": "application/json" } : {}) },
    });
    const body = await r.json().catch(() => ({}));
    if (r.status === 401 && CONSOLE) { signOut(admin ? "That token was rejected." : "Your session ended. Sign in again."); throw new Error("unauthorized"); }
    if (!r.ok) throw new Error(body?.error?.message || body?.error || `HTTP ${r.status}`);
    return body;
  }

  // ---------- sign in (console) ----------
  function showSignin(msg = "") {
    hideRedirect();
    $("main").classList.remove("signed-in");
    $("[data-signin]").hidden = false;
    $("[data-meta]").hidden = true;
    document.querySelectorAll("[data-app]").forEach((n) => (n.hidden = true));
    $("[data-signin-err]").textContent = msg;
  }
  function signOut(msg) {
    clearTimeout(timer);
    if (admin) { admin = ""; saveAdmin(""); } else Auth.signOut();
    me = null;
    showSignin(msg);
  }

  async function start() {
    try {
      const r = await api("/api/me");
      me = r; caps = r.caps;
    } catch (err) {
      if (err.message !== "unauthorized") $("[data-signin-err]").textContent = "Couldn't reach the API: " + err.message;
      return;
    }
    $("main").classList.add("signed-in");
    $("[data-signin]").hidden = true;
    $("[data-meta]").hidden = false;
    $("[data-who]").textContent = me.admin ? "operator" : me.profile?.name ? `${me.profile.name} · ${me.email}` : me.email;
    document.querySelectorAll("[data-app]").forEach((n) => (n.hidden = false));
    $("[data-org]").hidden = !me.org;
    $("[data-batch]").hidden = !me.org;
    $("[data-issuer]").hidden = !me.org;
    if (me.org) { initBatch(); loadIssuer(); }
    $("[data-keys]").hidden = !!me.admin;
    $("[data-billing]").hidden = true;
    if (!me.admin) { initKeys(); initPrograms(); loadBilling(); } else hideRedirect();
    if (me.org) $("[data-pending-title]").textContent = "Waiting on approval";
    (configureIssue ??= initIssue())();
    load();
    // Signing in swaps the tall sign-in view for the app: start at the top, not wherever the page was.
    if (!location.hash || location.hash === "#") window.scrollTo({ top: 0, behavior: "instant" });
  }

  function initSignin() {
    $("[data-email-signin]").addEventListener("click", async () => {
      const s = await Auth.open({ mode: "login" });
      if (s) { admin = ""; saveAdmin(""); start(); }
    });
    $("[data-signin-form]").addEventListener("submit", async (e) => {
      e.preventDefault();
      const t = $("[data-token]").value.trim();
      if (!t) return;
      admin = t;
      try {
        await api("/api/approvals");
        saveAdmin(t);
        $("[data-token]").value = "";
        start();
      } catch (err) {
        if (err.message !== "unauthorized") $("[data-signin-err]").textContent = "Couldn't reach the API: " + err.message;
      }
    });
    $("[data-signout]").addEventListener("click", () => signOut(""));
    $("[data-refresh]").addEventListener("click", () => { lastSig = ""; load(); });
  }

  // ---------- pending requests ----------
  const canDecide = (a) => me?.admin || a.can_decide;

  // Decide controls for one request; null buttons when this account only watches it.
  function controls(a, labels) {
    if (!canDecide(a)) {
      return { approveBtn: null, denyBtn: null, by: () => "", row: el("p", { class: "one-note", text: `Waiting for ${who(a.approver)}. Only the card's approver can decide it.` }) };
    }
    const approveBtn = el("button", { class: "approve-btn", text: labels.approve });
    const denyBtn = el("button", { class: "btn-deny", text: "Deny" });
    const as = me.admin ? el("input", { value: a.approver || "admin", "aria-label": "Decide as", spellcheck: "false" }) : null;
    const row = el("div", { class: "req-actions" }, approveBtn, denyBtn, as ? el("label", { class: "as" }, "as ", as) : el("span", { class: "as", text: "as " + me.email }));
    return { approveBtn, denyBtn, row, by: () => (as ? as.value.trim() || "admin" : me.email) };
  }

  function wire(a, c, whyRow, onApproved) {
    if (!c.approveBtn) return;
    const decide = async (approve) => {
      busy = true; c.approveBtn.disabled = c.denyBtn.disabled = true;
      const by = c.by();
      try {
        const res = await api(`/api/approvals/${a.id}`, { method: "POST", body: JSON.stringify(me.admin ? { approve, by } : { approve }) });
        if (!approve) {
          c.denyBtn.textContent = "Denied"; c.approveBtn.style.opacity = "0.3";
          whyRow.className = "req-why no"; whyRow.lastChild.textContent = `DENIED · by ${by}`;
        } else await onApproved(res, by);
        setTimeout(() => { busy = false; lastSig = ""; load(); }, 1800);
      } catch (err) {
        busy = false; c.approveBtn.disabled = c.denyBtn.disabled = false;
        whyRow.className = "req-why no"; whyRow.lastChild.textContent = err.message;
      }
    };
    c.approveBtn.addEventListener("click", () => decide(true));
    c.denyBtn.addEventListener("click", () => decide(false));
  }

  function renderPending(approvals, cards) {
    const box = $("[data-pending]");
    const pending = approvals.filter((a) => a.status === "pending" && a.expiresAt > Date.now());
    $("[data-pending-count]").textContent = pending.length ? `${pending.length} pending` : "";
    box.textContent = "";
    if (!pending.length) {
      box.append(el("div", { class: "empty", style: "grid-column:1/-1", text: "Nothing waiting. When an agent asks for more than its card allows, the request lands here and in the approver's inbox." }));
      return;
    }
    for (const a of pending) {
      const card = cards.find((c) => c.name === fullName(a.name));
      box.append(a.kind === "payment" ? paymentCard(a, card) : a.kind === "policy" ? policyCard(a) : requestCard(a, card));
    }
    if (focusId) {
      const f = box.querySelector(`[data-id="${CSS.escape(focusId)}"]`);
      if (f) { f.classList.add("focus"); f.scrollIntoView({ block: "center", behavior: R ? "auto" : "smooth" }); }
      focusId = "";
    }
  }

  function requestCard(a, card) {
    const rec = card?.records || {};
    const cur = a.currency;
    const now = Number(rec["card.limit.monthly"]) || 0;
    const next = now + a.amount;
    const scale = Math.max(next * 1.25, 1);
    const [why, purpose] = splitReason(a.reason);

    const fill = el("div", { class: "fill", style: `transform:scaleX(${now / scale})` });
    const fillNext = el("div", { class: "fill-next", style: `transform:scaleX(${next / scale})` });
    const allowVal = el("span", { class: "mono", text: money(now, cur) });
    const recLine = el("span", { text: `card.limit.monthly = ${now}` });
    const whyRow = el("div", { class: "req-why" }, el("span", { class: "dot" }), el("span", { text: "PAUSED · " + why }));
    const c = controls(a, { approve: `Approve ${money(a.amount, cur)}` });
    wire(a, c, whyRow, async (res, by) => {
      c.approveBtn.textContent = "Approved ✓"; c.approveBtn.style.background = "var(--success)";
      whyRow.className = "req-why ok"; whyRow.lastChild.textContent = `RELEASED · approved by ${by}`;
      const after = Number(res.card?.records?.["card.limit.monthly"]) || next;
      recLine.textContent = `card.limit.monthly = ${after}`;
      if (!R) {
        fill.animate([{ transform: `scaleX(${now / scale})` }, { transform: `scaleX(${after / scale})` }], { duration: 1100, easing: "cubic-bezier(.4,0,.2,1)", fill: "forwards" });
        recLine.animate([{ color: "oklch(var(--accent-tag-lch))" }, { color: "oklch(var(--accent-tag-lch))", offset: 0.7 }, { color: "var(--dim)" }], { duration: 2000 });
        await countUp(allowVal, now, after, cur, 1100);
      } else { allowVal.textContent = money(after, cur); }
    });

    return el("article", { class: "req-card", "data-id": a.id },
      el("div", { class: "req-top" },
        el("div", { style: "min-width:0" },
          el("div", { class: "req-name", text: fullName(a.name) }),
          el("div", { class: "req-purpose", text: "requests funds" + (purpose ? " · " + purpose : "") })),
        el("div", { class: "req-amt" }, "+" + money(a.amount, cur), el("small", { text: cur }))),
      whyRow,
      el("div", { class: "allow" },
        el("div", { class: "allow-top" }, el("span", { text: "Monthly allowance" }), allowVal),
        el("div", { class: "track" }, fillNext, fill),
        el("div", { class: "allow-foot" }, recLine, el("span", { text: `→ ${next} if approved` }))),
      el("div", { class: "kv" },
        el("span", { text: "approver" }), el("span", { text: who(a.approver) }),
        el("span", { text: "card.limit.tx" }), el("span", { text: rec["card.limit.tx"] ?? "—" }),
        el("span", { text: "requested" }), el("span", { text: ago(a.createdAt) }),
        el("span", { text: "binding" }), el("span", { text: `${a.name} · ${a.amount} · ${cur}` })),
      c.row);
  }

  // A payment the payee gate held: approving charges the card for exactly this merchant.
  function paymentCard(a, card) {
    const rec = card?.records || {};
    const p = a.payment || {};
    const cur = a.currency;
    const [why] = splitReason(a.reason);
    const whyRow = el("div", { class: "req-why" }, el("span", { class: "dot" }), el("span", { text: "HELD · " + why }));
    const c = controls(a, { approve: `Approve & pay ${money(a.amount, cur)}` });
    wire(a, c, whyRow, async (res, by) => {
      if (res.approval?.charge?.approved === false) {
        c.approveBtn.textContent = "Declined by issuer";
        whyRow.className = "req-why no"; whyRow.lastChild.textContent = `ISSUER DECLINED · ${res.approval.charge.decline_reason || "DECLINED"}`;
      } else {
        c.approveBtn.textContent = "Paid ✓"; c.approveBtn.style.background = "var(--success)";
        whyRow.className = "req-why ok"; whyRow.lastChild.textContent = `PAID · approved by ${by}`;
      }
    });
    return el("article", { class: "req-card", "data-id": a.id },
      el("div", { class: "req-top" },
        el("div", { style: "min-width:0" },
          el("div", { class: "req-name", text: fullName(a.name) }),
          el("div", { class: "req-purpose", text: `wants to pay ${p.merchant || "a merchant"}` + (p.purpose ? " · " + p.purpose : "") })),
        el("div", { class: "req-amt" }, money(a.amount, cur), el("small", { text: cur }))),
      whyRow,
      el("div", { class: "kv" },
        el("span", { text: "approver" }), el("span", { text: who(a.approver) }),
        el("span", { text: "checkout" }), el("span", { text: p.merchantUrl || "not given" }),
        el("span", { text: "payee name" }), el("span", { text: p.payeeName ? `${p.payeeName} · ${p.payeeStatus}` : "not given" }),
        el("span", { text: "MCC" }), el("span", { text: p.mcc || "—" }),
        el("span", { text: "card.payee" }), el("span", { text: rec["card.payee"] || "any" }),
        el("span", { text: "requested" }), el("span", { text: ago(a.createdAt) })),
      c.row);
  }

  // A policy change: each record from → to. Approving applies them all.
  const showVal = (k, v) => (v ? v : k === "card.limit.daily" ? "none" : "any");
  const changeRows = (a) => (a.policy?.changes || []).flatMap((c) => [
    el("span", { text: c.key }), el("span", { text: `${showVal(c.key, c.from)} → ${showVal(c.key, c.to)}${c.loosens ? "" : " (tighter)"}` })]);

  function policyCard(a) {
    const [why, purpose] = splitReason(a.reason);
    const whyRow = el("div", { class: "req-why" }, el("span", { class: "dot" }), el("span", { text: "PAUSED · " + why }));
    const c = controls(a, { approve: "Approve changes" });
    wire(a, c, whyRow, async (_res, by) => {
      c.approveBtn.textContent = "Applied ✓"; c.approveBtn.style.background = "var(--success)";
      whyRow.className = "req-why ok"; whyRow.lastChild.textContent = `APPLIED · approved by ${by}`;
    });
    return el("article", { class: "req-card", "data-id": a.id },
      el("div", { class: "req-top" },
        el("div", { style: "min-width:0" },
          el("div", { class: "req-name", text: fullName(a.name) }),
          el("div", { class: "req-purpose", text: "wants a policy change" + (purpose ? " · " + purpose : "") })),
        el("div", { class: "req-amt" }, "Policy")),
      whyRow,
      el("div", { class: "kv" }, el("span", { text: "approver" }), el("span", { text: who(a.approver) }), ...changeRows(a), el("span", { text: "requested" }), el("span", { text: ago(a.createdAt) })),
      c.row);
  }

  // Reasons look like "300 > card.limit.tx (50) · dataset license".
  function splitReason(r = "") {
    const i = r.indexOf(" · ");
    return i === -1 ? [r, ""] : [r.slice(0, i), r.slice(i + 3)];
  }

  async function countUp(node, from, to, cur, d) {
    const t0 = performance.now();
    await new Promise((res) => {
      const f = (t) => {
        const p = Math.min(1, (t - t0) / d), e = 1 - Math.pow(1 - p, 3);
        node.textContent = money(Math.round(from + (to - from) * e), cur);
        p < 1 ? requestAnimationFrame(f) : res();
      };
      requestAnimationFrame(f);
    });
  }

  // ---------- the company panel, for an org's operators ----------
  function renderOrg(cards, approvals) {
    if (!me?.org) return;
    const mine = cards.filter((c) => c.org === me.org.slug);
    const names = new Set(mine.map((c) => c.name));
    const allowance = mine.reduce((sum, c) => sum + (Number(c.records?.["card.limit.monthly"]) || 0), 0);
    $("[data-org-name]").textContent = me.org.name;
    $("[data-org-cards]").textContent = `${mine.length} of ${window.XCardPlans.cardsText(caps.cards)}`;
    $("[data-org-allow]").textContent = money(allowance);
    $("[data-org-pending]").textContent = String(approvals.filter((a) => a.status === "pending" && a.expiresAt > Date.now() && names.has(fullName(a.name))).length);
    $("[data-org-frozen]").textContent = String(mine.filter((c) => c.status === "frozen").length);
    const cap = (n) => (n >= 1e8 ? "no cap" : money(n));
    $("[data-org-caps]").textContent = caps.tx >= 1e8 && caps.daily >= 1e8 && caps.monthly >= 1e8
      ? "Per card: no company cap; each card's own policy sets its limits."
      : `Per card: up to ${cap(caps.tx)} per transaction, ${cap(caps.daily)} a day, ${cap(caps.monthly)} a month.`;
    $("[data-org-ops]").textContent = `Operators: ${me.org.operators.join(", ")}`;
  }

  // ---------- issue from a CSV: preview, confirm, then a few rows per request ----------
  let batchReady = false;
  function initBatch() {
    if (batchReady) return;
    batchReady = true;
    const out = $("[data-batch-result]"), err = $("[data-batch-err]"), file = $("[data-batch-file]");
    file.addEventListener("change", async () => {
      const f = file.files[0];
      file.value = "";
      if (!f) return;
      err.textContent = ""; out.textContent = "";
      try { draw(await api("/api/batches", { method: "POST", body: JSON.stringify({ csv: await f.text() }) })); }
      catch (ex) { if (ex.message !== "unauthorized") err.textContent = ex.message; }
    });
    // A leading = + - @ would run as a formula when the report opens in a spreadsheet.
    const cell = (v) => { const s = String(v ?? "").replace(/^([=+\-@])/, "'$1"); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const report = (b) => URL.createObjectURL(new Blob([["line,name,holder,approver,status,claim_email_sent,last4,error", ...b.rows.map((r) =>
      [r.line, r.name, r.holder, r.approver, r.status, r.claim_sent ?? "", r.last4 ?? "", r.error ?? ""].map(cell).join(","))].join("\n")], { type: "text/csv" }));
    function draw(b) {
      const t = b.totals, preview = b.status === "preview";
      $("[data-batch-count]").textContent = preview ? "preview" : b.status === "running" ? "issuing" : "done";
      const go = el("button", { class: "btn-primary batch-go", type: "button", text: `Issue ${t.pending} card${t.pending === 1 ? "" : "s"} and email the claim links`, onclick: async (e) => {
        e.target.disabled = true; err.textContent = "";
        try { draw(await api(`/api/batches/${b.batch_id}/start`, { method: "POST" })); }
        catch (ex) { e.target.disabled = false; err.textContent = ex.message; }
      } });
      if (!t.pending) go.disabled = true;
      out.textContent = "";
      out.append(
        el("p", { class: "batch-sum", text: preview ? `Nothing is issued yet. ${t.pending} ready, ${t.invalid} with errors (skipped), under ${b.parent}.`
          : `${t.issued} of ${t.rows - t.invalid} issued${t.failed ? `, ${t.failed} failed` : ""}${t.emails_unsent ? `, ${t.emails_unsent} emails not sent` : ""}.` }),
        el("div", { class: "batch-scroll" }, el("table", { class: "batch-table" },
          el("thead", {}, el("tr", {}, ...["Name", "Holder", "Approver", "Tx / day / month", "Status"].map((h) => el("th", { text: h })))),
          el("tbody", {}, ...b.rows.map((r) => el("tr", { class: r.status === "invalid" || r.status === "failed" ? "bad" : "" },
            el("td", { text: r.name }), el("td", { text: r.holder }), el("td", { text: who(r.approver || "") }),
            el("td", { text: r.error || `$${r.limit_tx} / ${r.limit_daily ? "$" + r.limit_daily : "–"} / $${r.limit_monthly}` }),
            el("td", { text: r.status === "pending" ? (preview ? "ready" : "…") : r.status })))))),
        ...(preview ? [go] : []),
        ...(b.status === "done" ? [el("a", { class: "btn-xs batch-file", style: "margin-top:12px", href: report(b), download: `xcard-batch-${b.batch_id.slice(0, 8)}.csv`, text: "Download the report" })] : []));
      if (b.status === "running") setTimeout(async () => { try { draw(await api(`/api/batches/${b.batch_id}`)); } catch { setTimeout(() => draw(b), 4000); } }, 1500);
      if (b.status === "done") { lastSig = ""; load(); }
    }
  }

  // ---------- cards: the same card face as the home page ----------
  let highlight = "";
  // ---------- API keys (/v1/keys, email sessions only) ----------
  let keysReady = false;
  function initKeys() {
    const scopesBox = $("[data-keys-scopes]");
    const err = $("[data-keys-err]");
    // Fresh each sign-in: an operator also gets the CSV scope.
    scopesBox.querySelectorAll("label").forEach((n) => n.remove());
    const offered = ["cards:read", "cards:write", ...(me.org ? ["batches:write"] : []), "payments:write", "programs:write"];
    for (const sc of offered) {
      const box = el("input", { type: "checkbox", value: sc });
      box.checked = sc === "cards:read" || sc === "cards:write";
      scopesBox.append(el("label", {}, box, sc));
    }
    loadKeys();
    if (keysReady) return;
    keysReady = true;
    $("[data-keys-form]").addEventListener("submit", async (e) => {
      e.preventDefault();
      err.textContent = "";
      const scopes = [...scopesBox.querySelectorAll("input:checked")].map((i) => i.value);
      if (!scopes.length) { err.textContent = "Pick at least one scope."; return; }
      const btn = e.submitter || e.target.querySelector("button");
      btn.disabled = true;
      try {
        const k = await api("/v1/keys", { method: "POST", body: JSON.stringify({ name: $("[data-keys-name]").value.trim() || undefined, scopes }) });
        $("[data-keys-value]").textContent = k.key;
        $("[data-keys-copy]").textContent = "copy";
        $("[data-keys-new]").hidden = false;
        $("[data-keys-name]").value = "";
        loadKeys();
      } catch (x) { if (x.message !== "unauthorized") err.textContent = x.message; }
      btn.disabled = false;
    });
    $("[data-keys-copy]").addEventListener("click", async (e) => {
      try { await navigator.clipboard.writeText($("[data-keys-value]").textContent); e.target.textContent = "copied"; } catch { e.target.textContent = "copy failed"; }
    });
  }

  async function loadKeys() {
    const box = $("[data-keys-list]");
    let keys;
    try { ({ keys } = await api("/v1/keys")); } catch (x) { if (x.message !== "unauthorized") $("[data-keys-err]").textContent = "Couldn't load keys: " + x.message; return; }
    $("[data-keys-count]").textContent = keys.length ? `${keys.length} key${keys.length === 1 ? "" : "s"}` : "";
    box.textContent = "";
    if (!keys.length) { box.append(el("div", { class: "empty", text: "No keys yet." })); return; }
    const tbody = el("tbody");
    for (const k of keys) {
      const revoke = el("button", { class: "btn-xs", type: "button", text: "Revoke", onclick: async (e) => {
        if (e.target.dataset.armed !== "1") { e.target.dataset.armed = "1"; e.target.textContent = "Confirm revoke"; return; }
        e.target.disabled = true;
        try { await api(`/v1/keys/${k.id}`, { method: "DELETE" }); loadKeys(); } catch (x) { $("[data-keys-err]").textContent = x.message; e.target.disabled = false; }
      } });
      tbody.append(el("tr", {},
        el("td", { text: k.name }),
        el("td", { class: "mono", text: "xk_" + k.id + "…" }),
        el("td", { text: k.scopes.join(", ") }),
        el("td", { text: k.last_used_at ? ago(Date.parse(k.last_used_at)) : "never" }),
        el("td", {}, revoke)));
    }
    box.append(el("div", { class: "batch-scroll" }, el("table", { class: "batch-table" },
      el("thead", {}, el("tr", {}, ...["Name", "Key", "Scopes", "Last used", ""].map((h) => el("th", { text: h })))), tbody)));
  }

  // ---------- plan (/v1/billing, Stripe) ----------
  // A full-page "taking you to Stripe" screen, so the hop never looks like a glitch.
  function showRedirect(title, sub) {
    let o = $("[data-redirect]");
    if (!o) {
      o = el("div", { class: "redirect", "data-redirect": "", role: "status", "aria-live": "polite" },
        el("div", { class: "redirect-card" },
          el("div", { class: "redirect-spin", "aria-hidden": "true" }),
          el("h2", { "data-redirect-title": "" }),
          el("p", { "data-redirect-sub": "" })));
      document.body.append(o);
    }
    $("[data-redirect-title]", o).textContent = title;
    $("[data-redirect-sub]", o).textContent = sub || "";
    o.hidden = false;
  }
  const hideRedirect = () => { const o = $("[data-redirect]"); if (o) o.hidden = true; };

  // Back from Checkout: a clear "you're on Team" once the webhook has landed.
  function showWelcome(plan, b) {
    const dlg = el("dialog", { class: "welcome", "aria-labelledby": "welcome-title" });
    const close = () => { dlg.close(); dlg.remove(); };
    dlg.append(
      el("div", { class: "welcome-tick", "aria-hidden": "true", text: "✓" }),
      el("div", { class: "welcome-k", text: "Payment confirmed" }),
      el("h2", { id: "welcome-title", text: `You're on ${plan.name}` }),
      el("p", { text: `Up to ${Plans.cardsText(b.cards.limit)} active cards${b.account.kind === "company" ? ` for ${b.account.name || b.account.slug}` : ""}. Stripe emails the receipt to ${me?.email || "you"}${b.period_end ? `, and the plan renews on ${new Date(b.period_end).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })}` : ""}.` }),
      el("div", { class: "welcome-btns" },
        el("button", { class: "btn-primary", type: "button", text: "Issue a card", onclick: () => { close(); const f = $("[data-issue-block]"); f?.scrollIntoView({ behavior: "instant", block: "start" }); } }),
        el("button", { class: "btn-ghost", type: "button", text: "Close", onclick: close })));
    dlg.addEventListener("cancel", close);
    document.body.append(dlg);
    dlg.showModal();
  }
  const Plans = window.XCardPlans;
  // Arriving from a pricing card on the home page: ?plan=team|business goes on to checkout.
  const wantedPlan = (() => { const p = new URLSearchParams(location.search).get("plan"); return p === "team" || p === "business" ? p : null; })();
  let wantedHandled = false;
  // Deferred script: the body is there; cover the page before the API answers.
  if (wantedPlan) showRedirect("Taking you to Stripe…", "Secure checkout for your plan opens in a moment.");
  const returnedFromStripe = new URLSearchParams(location.search).get("billing") === "done";
  let welcomePolls = 0;
  const dropParams = (...keys) => {
    const u = new URL(location.href);
    keys.forEach((k) => u.searchParams.delete(k));
    history.replaceState(null, "", u.pathname + u.search + u.hash);
  };
  // ---------- card issuer (a company's own account) ----------
  // Credentials go straight to the API, which checks them with the issuer and stores them
  // encrypted; nothing here keeps them, and no API ever returns them.
  let issuerConn = null;
  // Shown as pills; whether each can connect comes from /v1/issuers, so a new adapter lights its pill up.
  // Logos: brand/<id>.svg on dark, brand/<id>-dark.svg on ivory (swapped in styles.css).
  const ISSUER_PILLS = [
    { id: "airwallex", name: "Airwallex", logo: "airwallex" },
    { id: "lithic", name: "Lithic", logo: "lithic" },
    { id: "stripe", name: "Stripe", logo: "stripe" },
    { id: "marqeta", name: "Marqeta", logo: "marqeta" },
    { id: "custom", name: "Custom" },
  ];
  async function loadIssuer() {
    const body = $("[data-issuer-body]");
    let st, list;
    try { [st, list] = await Promise.all([api("/v1/org/issuer"), api("/v1/issuers")]); }
    catch (e) { body.replaceChildren(el("p", { class: "claim-err", text: e.message })); return; }
    issuerConn = st.connection;
    syncExisting();
    const err = el("p", { class: "claim-err", role: "alert" });
    $("[data-issuer-count]").textContent = issuerConn ? `${issuerConn.issuer_name} · ${issuerConn.environment === "production" ? "live" : "sandbox"}` : "not connected";
    const form = (replacing) => {
      const issuers = list.issuers;
      const live = (id) => issuers.find((i) => i.id === id);
      // Every pill is shown; only the ones the API has an adapter for can connect.
      const shown = [...ISSUER_PILLS.filter((p) => p.id !== "custom"), ...issuers.filter((i) => !ISSUER_PILLS.some((p) => p.id === i.id)).map((i) => ({ id: i.id, name: i.name })), ISSUER_PILLS.find((p) => p.id === "custom")];
      let picked = replacing ? issuerConn.issuer : (shown.find((p) => live(p.id)) ?? shown[0]).id;
      let env = replacing ? issuerConn.environment : "sandbox";
      const pills = el("div", { class: "issuer-pills", role: "radiogroup", "aria-label": "Card issuer" });
      const seg = el("div", { class: "ix-seg issuer-env-seg", role: "radiogroup", "aria-label": "Environment" });
      const segInd = el("div", { class: "ix-seg-ind" });
      const envNote = el("p", { class: "ix-hint" });
      const fields = el("div", { class: "issuer-fields" });
      const soon = el("p", { class: "batch-help issuer-soon" });
      const go = el("button", { class: "btn-primary", type: "submit", text: replacing ? "Replace keys" : "Connect" });
      const keysBlock = el("div", { class: "issuer-keys" }, fields,
        el("p", { class: "batch-help", text: "X Card checks the keys with your issuer before saving them, stores them encrypted, and never shows them again. Use a key limited to card issuing." }));
      const draw = () => {
        const a = live(picked);
        const p = shown.find((x) => x.id === picked);
        pills.replaceChildren(...shown.map((s) => {
          const ok = !!live(s.id);
          const b = el("button", { type: "button", role: "radio", class: "issuer-pill" + (ok ? "" : " is-soon"), "aria-checked": String(s.id === picked), "aria-label": s.name + (ok ? "" : s.id === "custom" ? "" : " (not available yet)"), title: s.name, onclick: () => { picked = s.id; err.textContent = ""; draw(); } },
            s.logo ? el("img", { src: `brand/${s.logo}.svg`, alt: "", class: `issuer-logo logo-${s.id}`, draggable: "false" }) : el("span", { class: "issuer-pill-text", text: s.id === "custom" ? "+ Custom" : s.name }),
            !ok && s.id !== "custom" ? el("span", { class: "issuer-tag", text: "soon" }) : null);
          if (replacing && s.id !== picked) b.disabled = true;
          return b;
        }));
        if (a) {
          if (!a.environments.includes(env)) env = a.environments[0];
          seg.replaceChildren(segInd, ...["sandbox", "production"].filter((e) => a.environments.includes(e)).map((e) =>
            el("button", { type: "button", role: "radio", "aria-checked": String(e === env), text: e === "production" ? "Live" : "Sandbox", onclick: () => { env = e; draw(); } })));
          segInd.classList.toggle("r", env === "production");
          seg.style.gridTemplateColumns = `repeat(${a.environments.length}, minmax(0,1fr))`;
          segInd.style.width = `calc((100% - 6px) / ${a.environments.length})`;
          envNote.textContent = env === "production" ? "Live keys: cards spend real money from your issuer account." : "Sandbox keys: test cards, no real money.";
          envNote.className = "ix-hint" + (env === "production" ? " ok" : "");
          const keep = Object.fromEntries([...fields.querySelectorAll("input")].map((i) => [i.dataset.key, i.value]));
          fields.replaceChildren(...a.fields.filter((f) => !f.environments || f.environments.includes(env)).map((f) => el("label", { class: "issuer-field" }, el("span", { text: `${a.name} ${f.label}` }),
            // A host isn't a secret: shown as typed. Keys and tokens stay masked.
            el("input", { "data-key": f.key, type: f.key === "api_host" ? "text" : "password", autocomplete: "off", spellcheck: "false", maxlength: "512", value: keep[f.key] ?? "", ...(f.hint ? { placeholder: f.hint } : {}) }))));
        } else {
          const ask = `mailto:hello@x-card.dev?subject=${encodeURIComponent(`Issuer: ${picked === "custom" ? "custom" : p.name}`)}`;
          soon.replaceChildren(...(picked === "custom"
            ? ["Use another card issuer, or your own processor? Tell us which one at ", el("a", { href: ask + "&body=" + encodeURIComponent("Our issuer or processor is: "), text: "hello@x-card.dev" }), " and we'll add a connector for it."]
            : [`X Card can't connect to ${p.name} yet. `, el("a", { href: ask, text: "Tell us you need it" }), " and we'll prioritize it."]));
        }
        for (const n of [seg, envNote, keysBlock, go]) n.hidden = !a;
        soon.hidden = !!a;
      };
      draw();
      const f = el("form", { class: "issuer-form", novalidate: true },
        pills,
        el("div", { class: "issuer-env-row" }, seg, envNote),
        keysBlock, soon,
        el("div", { class: "batch-actions" }, go, replacing ? el("button", { class: "btn-ghost", type: "button", text: "Cancel", onclick: () => loadIssuer() }) : null), err);
      f.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!live(picked)) return;
        const credentials = Object.fromEntries([...fields.querySelectorAll("input")].map((i) => [i.dataset.key, i.value.trim()]));
        if (Object.values(credentials).some((v) => !v)) { err.textContent = "Fill in every key."; return; }
        go.disabled = true; go.textContent = "Checking with your issuer…"; err.textContent = "";
        try {
          await api("/v1/org/issuer", { method: "PUT", body: JSON.stringify({ issuer: picked, environment: env, credentials }) });
          fields.querySelectorAll("input").forEach((i) => (i.value = ""));
          loadIssuer();
        } catch (x) { err.textContent = x.message; go.disabled = false; go.textContent = replacing ? "Replace keys" : "Connect"; }
      });
      return f;
    };
    if (!issuerConn) {
      body.replaceChildren(
        el("p", { class: "batch-help", text: "Connect your company's card issuer account. New cards are then issued there, on your own funds, and cards you already have there can be linked to names. Until then, cards are test cards that can't spend real money." }),
        form(false));
      return;
    }
    const c = issuerConn;
    const caps = (list.issuers.find((i) => i.id === c.issuer)?.capabilities?.[c.environment] ?? c.capabilities).map((k) => list.capabilities?.[k] ?? k);
    body.replaceChildren(
      el("div", { class: "issuer-now" },
        el("div", { class: "issuer-now-head" },
          ISSUER_PILLS.find((p) => p.id === c.issuer)?.logo
            ? el("img", { src: `brand/${ISSUER_PILLS.find((p) => p.id === c.issuer).logo}.svg`, alt: c.issuer_name, class: `issuer-logo logo-${c.issuer}` })
            : el("b", { text: c.issuer_name }),
          el("span", { class: "pill-sandbox" + (c.environment === "production" ? " pill-live" : ""), text: c.environment === "production" ? "LIVE" : "SANDBOX" })),
        el("p", { class: "batch-help", text: `Connected by ${c.connected_by} on ${new Date(c.connected_at).toLocaleDateString()}. New cards are issued here, and existing ones can be linked by their card ID.` }),
        caps.length ? el("ul", { class: "issuer-caps" }, ...caps.map((t) => el("li", { text: t }))) : null),
      el("div", { class: "batch-actions" },
        el("button", { class: "btn-xs", type: "button", text: "Replace keys", onclick: () => body.replaceChildren(form(true)) }),
        el("button", { class: "btn-xs", type: "button", text: "Disconnect", onclick: async (e) => {
          const b = e.currentTarget;
          if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = "Disconnect: sure?"; return; }
          try { await api("/v1/org/issuer", { method: "DELETE" }); loadIssuer(); } catch (x) { err.textContent = x.message; }
        } })),
      err);
  }
  function syncExisting() {
    const f = $("[data-existing-field]");
    if (f) f.hidden = !(me?.org && issuerConn);
  }

  async function loadBilling() {
    const err = $("[data-billing-err]");
    err.textContent = "";
    let b;
    // Off on this deployment (no Stripe): the section stays hidden and limits are as before.
    try { b = await api("/v1/billing"); } catch { hideRedirect(); return; }
    $("[data-billing]").hidden = false;
    const forCompany = b.account.kind === "company";
    // A limit X Card set for the company above every plan (a contract, or the house account): Enterprise.
    const custom = b.limit_source === "company" && b.cards.limit > 750;
    const shown = custom ? "enterprise" : b.plan;
    const plan = Plans.byId(shown);
    const limitText = Plans.cardsText(b.cards.limit);
    const until = b.period_end ? new Date(b.period_end).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" }) : "";

    $("[data-billing-count]").textContent = forCompany ? `for ${b.account.name || b.account.slug}` : "your own account";
    $("[data-billing-kind]").textContent = forCompany ? `Company plan · ${b.account.name || b.account.slug}` : "Personal plan";
    $("[data-billing-name]").textContent = plan.name;
    $("[data-billing-price]").textContent = custom ? "Custom limits" : plan.usd ? `$${plan.usd} / month` : "$0";
    $("[data-billing-help]").textContent =
      custom ? "Limits set by X Card for your company." :
      b.limit_source === "company" ? `Your company keeps the ${limitText}-card limit it joined with. Team or Business raises it.` :
      b.plan === "free" ? `${forCompany ? "Every operator shares these cards. " : ""}Need more cards? Upgrade below.` :
      b.cancel_at_period_end && until ? `Ends ${until}. After that the Free limit applies.` :
      until ? `Renews ${until}.${forCompany ? " Any operator can manage it." : ""}` : "";
    $("[data-billing-used]").textContent = b.cards.used.toLocaleString("en-US");
    $("[data-billing-limit]").textContent = limitText;
    const pct = b.cards.limit >= 1e6 ? Math.min(100, b.cards.used ? 2 : 0) : Math.min(100, Math.round((b.cards.used / Math.max(1, b.cards.limit)) * 100));
    const meter = $("[data-billing-meter]");
    meter.style.width = pct + "%";
    meter.classList.toggle("is-full", b.cards.used >= b.cards.limit);

    const go = async (btn, path, body) => {
      err.textContent = "";
      const label = btn?.textContent;
      if (btn) { btn.disabled = true; btn.textContent = "Opening Stripe…"; }
      showRedirect(path.endsWith("/portal") ? "Opening billing…" : "Taking you to Stripe…", path.endsWith("/portal") ? "Stripe's billing page: change plan, update your card, invoices." : "Secure checkout for your plan opens in a moment.");
      try { location.assign((await api(path, { method: "POST", body: JSON.stringify(body || {}) })).url); return true; }
      catch (x) { hideRedirect(); if (x.message !== "unauthorized") err.textContent = x.message; if (btn) { btn.disabled = false; btn.textContent = label; } return false; }
    };
    const portalBtn = (text, cls = "btn-sm") => el("button", { class: cls, type: "button", text, onclick: (e) => go(e.target, "/v1/billing/portal") });
    const act = $("[data-billing-act]");
    act.textContent = "";
    if (b.plan !== "free" && b.can_manage) act.append(portalBtn("Manage billing"));
    else if (custom) act.append(el("a", { class: "btn-sm ghost", href: "mailto:hello@x-card.dev?subject=X%20Card%20Enterprise", text: "Contact us" }));
    else act.append(el("button", { class: "btn-sm", type: "button", text: "Upgrade", onclick: () => { const d = $("[data-billing-compare]"); d.open = true; d.scrollIntoView({ behavior: "smooth", block: "start" }); } }));

    // The plan, top right of the page: always in sight.
    const chip = $("[data-plan-chip]");
    chip.hidden = false;
    $("[data-plan-chip-k]").textContent = forCompany ? "Company plan" : "Your plan";
    $("[data-plan-chip-name]").textContent = custom ? "Enterprise" : plan.usd ? `${plan.name} · $${plan.usd}/mo` : plan.name;
    $("[data-plan-chip-cards]").textContent = `${b.cards.used.toLocaleString("en-US")} of ${limitText} cards`;
    $("[data-plan-chip-meter]").style.width = pct + "%";
    $("[data-plan-chip-meter]").classList.toggle("is-full", b.cards.used >= b.cards.limit);
    $("[data-plan-chip-go]").textContent = custom ? "Details →" : b.plan === "free" ? "Upgrade →" : "Manage →";

    const note = $("[data-billing-note]");
    const msg =
      b.status === "past_due" ? "Your last payment didn't go through. Stripe will retry it; update your card in Manage billing to keep your limit." :
      ["unpaid", "incomplete", "incomplete_expired"].includes(b.status) ? "Your plan isn't paid, so the Free limit applies. Update your card in Manage billing." :
      "";
    note.textContent = msg;
    note.hidden = !msg;
    // Back from Checkout: Stripe's webhook usually lands first; if not, wait for it (up to ~30 s).
    if (returnedFromStripe && !welcomePolls) showRedirect("Confirming your payment…", "Stripe is telling us your plan. This takes a few seconds.");
    if (returnedFromStripe && b.plan === "free" && !custom && welcomePolls >= 0 && welcomePolls < 15) {
      welcomePolls++;
      setTimeout(loadBilling, 2000);
    } else if (returnedFromStripe && welcomePolls >= 0) {
      welcomePolls = -1;
      hideRedirect();
      dropParams("billing");
      if (b.plan !== "free") showWelcome(plan, b);
      else if (!custom) { note.textContent = "Stripe hasn't confirmed the payment yet. Reload in a minute; if your card was charged, the plan switches on by itself."; note.hidden = false; }
    }

    // Free (and not on custom limits): the comparison starts open, so the upgrade is one click away.
    $("[data-billing-compare]").open = !custom && b.plan === "free";
    Plans.render($("[data-billing-plans]"), {
      current: shown,
      action: (p) => {
        if (p.id === shown) return b.plan !== "free" && b.can_manage ? portalBtn("Manage billing", "btn-sm ghost") : el("span", { class: "plan-current", text: "Current plan" });
        if (p.id === "enterprise") return el("a", { class: "btn-sm ghost", href: "mailto:hello@x-card.dev?subject=X%20Card%20Enterprise", text: "Contact us" });
        if (custom) return null;
        if (p.id === "free") return b.plan !== "free" ? portalBtn("Downgrade in Manage billing", "btn-sm ghost") : null;
        if (b.plan !== "free") return portalBtn(`Switch to ${p.name}`, "btn-sm ghost");
        return el("button", { class: "btn-sm", type: "button", text: `Upgrade to ${p.name}`, onclick: (e) => go(e.target, "/v1/billing/checkout", { plan: p.id }) });
      },
    });

    // Came from a pricing card: straight on to Stripe Checkout, once.
    if (wantedPlan && !wantedHandled) {
      wantedHandled = true;
      dropParams("plan");
      if (custom || b.plan !== "free") {
        hideRedirect();
        note.textContent = custom ? "Your company is on custom limits already: nothing to buy." : `You're already on ${plan.name}. To change plans, use Manage billing.`;
        note.hidden = false;
      } else if (b.enabled) {
        await go(null, "/v1/billing/checkout", { plan: wantedPlan });
      } else hideRedirect();
    }
  }

  // ---------- card programs (issuers) ----------
  let programsReady = false;
  let programClaim = null;
  function initPrograms() {
    loadPrograms();
    if (programsReady) return;
    programsReady = true;
    const err = $("[data-programs-err]");
    $("[data-programs-claim]").addEventListener("submit", async (e) => {
      e.preventDefault();
      err.textContent = "";
      const btn = e.submitter || e.target.querySelector("button");
      btn.disabled = true;
      try {
        programClaim = await api("/v1/programs/claims", { method: "POST", body: JSON.stringify({ domain: $("[data-programs-domain]").value.trim() }) });
        $("[data-programs-proof-dns]").textContent = `DNS TXT  ${programClaim.dns.name}  "${programClaim.dns.value}"`;
        $("[data-programs-proof-file]").textContent = `or ${programClaim.well_known.url}  ${JSON.stringify(programClaim.well_known.body)}`;
        $("[data-programs-proof-note]").textContent = `Your namespace will be ${programClaim.namespaces[0]} (or ${programClaim.namespaces[1]} if that's taken). Publish one of these, then Verify. The claim lasts 7 days.`;
        $("[data-programs-proof]").hidden = false;
      } catch (x) { if (x.message !== "unauthorized") err.textContent = x.message; }
      btn.disabled = false;
    });
    $("[data-programs-verify]").addEventListener("click", async (e) => {
      if (!programClaim) return;
      err.textContent = "";
      e.target.disabled = true;
      try {
        await api(`/v1/programs/claims/${programClaim.claim_id}/verify`, { method: "POST" });
        $("[data-programs-proof]").hidden = true;
        $("[data-programs-domain]").value = "";
        programClaim = null;
        loadPrograms();
      } catch (x) { if (x.message !== "unauthorized") err.textContent = x.message; }
      e.target.disabled = false;
    });
    $("[data-programs-secret-copy]").addEventListener("click", async (e) => {
      try { await navigator.clipboard.writeText($("[data-programs-secret-value]").textContent); e.target.textContent = "copied"; } catch { e.target.textContent = "copy failed"; }
    });
  }

  async function loadPrograms() {
    const box = $("[data-programs-list]");
    const err = $("[data-programs-err]");
    let programs;
    try { ({ programs } = await api("/v1/programs")); } catch (x) { if (x.message !== "unauthorized") err.textContent = "Couldn't load programs: " + x.message; return; }
    $("[data-programs-count]").textContent = programs.length ? `${programs.length} program${programs.length === 1 ? "" : "s"}` : "";
    box.textContent = "";
    if (!programs.length) { box.append(el("div", { class: "empty", text: "No programs yet. Register your domain above." })); return; }
    for (const p of programs) box.append(await programItem(p));
  }

  async function programItem(p) {
    const slug = p.namespace.split(".")[0];
    const err = $("[data-programs-err]");
    const wrap = el("div", { class: "program" });
    wrap.append(el("h3", { class: "fleet-group" }, el("span", { class: "mono", text: p.namespace }), " ", pill(p.status === "suspended" ? "frozen" : "active"), el("span", { class: "program-domain", text: " · " + p.domain })));
    if (p.status === "suspended") wrap.append(el("p", { class: "claim-err", text: `Suspended: ${p.domain} no longer shows its proof. Your cards keep working; new cards and renewals are refused until it's back (checked daily).` }));

    // Paying wallets.
    const wl = el("ul", { class: "program-wallets" });
    const lastWallet = p.wallets.length === 1;
    for (const w of p.wallets) {
      wl.append(el("li", {}, el("span", { class: "mono", text: w }), " ", el("button", { class: "btn-xs", type: "button", text: "Remove",
        // With no paying wallet, every new card and renewal is refused: add the next wallet first.
        disabled: lastWallet, title: lastWallet ? "Add another paying wallet first: with none, new cards and renewals can't be paid for." : "", onclick: async (e) => {
        if (e.target.dataset.armed !== "1") { e.target.dataset.armed = "1"; e.target.textContent = "Confirm remove"; return; }
        e.target.disabled = true;
        try { await api(`/v1/programs/${slug}/wallets/${w}`, { method: "DELETE" }); loadPrograms(); } catch (x) { err.textContent = x.message; e.target.disabled = false; }
      } })));
    }
    if (lastWallet) wl.append(el("li", { class: "empty", text: "Your only paying wallet can't be removed: add the new one first, then remove this one." }));
    if (!p.wallets.length) wl.append(el("li", { class: "empty", text: "No paying wallet yet: add the Base wallet you'll pay for cards from." }));
    const addr = el("input", { placeholder: "0x… paying wallet on Base", maxlength: "42", autocomplete: "off", spellcheck: "false" });
    const sig = el("input", { placeholder: "0x… signature (or sign with your browser wallet)", autocomplete: "off", spellcheck: "false" });
    const msgBox = el("code", { class: "program-msg" });
    const showMsg = async () => {
      msgBox.textContent = "";
      if (!/^0x[0-9a-fA-F]{40}$/.test(addr.value.trim())) return null;
      const { message } = await api(`/v1/programs/${slug}/wallet-message?address=${addr.value.trim()}`);
      msgBox.textContent = message;
      return message;
    };
    addr.addEventListener("change", () => showMsg().catch(() => undefined));
    const signBtn = el("button", { class: "btn-xs", type: "button", text: "Sign with wallet", onclick: async () => {
      err.textContent = "";
      try {
        if (!window.ethereum) throw new Error("No browser wallet found: sign the message elsewhere and paste the signature.");
        const [acct] = await window.ethereum.request({ method: "eth_requestAccounts" });
        addr.value = acct;
        const message = await showMsg();
        sig.value = await window.ethereum.request({ method: "personal_sign", params: [message, acct] });
      } catch (x) { err.textContent = x.message || String(x); }
    } });
    const addBtn = el("button", { class: "btn-sm", type: "button", text: "Add wallet", onclick: async (e) => {
      err.textContent = "";
      e.target.disabled = true;
      try { await api(`/v1/programs/${slug}/wallets`, { method: "POST", body: JSON.stringify({ address: addr.value.trim(), signature: sig.value.trim() }) }); loadPrograms(); }
      catch (x) { if (x.message !== "unauthorized") err.textContent = x.message; e.target.disabled = false; }
    } });
    wrap.append(el("div", { class: "ix-label", text: "PAYING WALLETS" }), wl,
      el("div", { class: "program-add" }, addr, sig, signBtn, addBtn), msgBox);

    // Webhook.
    const hook = el("input", { placeholder: "https://you.example/xcard-webhook", value: p.webhook?.url ?? "", autocomplete: "off", spellcheck: "false" });
    const hookBtn = el("button", { class: "btn-xs", type: "button", text: p.webhook ? "Replace" : "Set", onclick: async (e) => {
      err.textContent = "";
      e.target.disabled = true;
      try {
        const r = await api(`/v1/programs/${slug}/webhook`, { method: "PUT", body: JSON.stringify({ url: hook.value.trim() }) });
        $("[data-programs-secret-value]").textContent = r.webhook_secret;
        $("[data-programs-secret]").hidden = false;
        loadPrograms();
      } catch (x) { if (x.message !== "unauthorized") err.textContent = x.message; e.target.disabled = false; }
    } });
    wrap.append(el("div", { class: "ix-label", text: "WEBHOOK" + (p.webhook?.last_status != null ? ` · LAST ${p.webhook.last_status || "UNREACHABLE"}` : "") }), el("div", { class: "program-add" }, hook, hookBtn));

    // Cards and their terms.
    let cards = [];
    try { ({ cards } = await api(`/v1/programs/${slug}/cards`)); } catch { /* shown as none */ }
    wrap.append(el("div", { class: "ix-label", text: `CARDS · ${cards.length}` }));
    if (!cards.length) {
      wrap.append(el("div", { class: "empty", text: "No cards yet. Pay for one with POST /v1/x402/cards {name, term, policy} from a paying wallet." }));
    } else {
      const tbody = el("tbody");
      for (const c of cards) {
        const days = Math.ceil((Date.parse(c.term_ends_at) - Date.now()) / 86400000);
        tbody.append(el("tr", {},
          el("td", { class: "mono", text: c.name }),
          el("td", {}, pill(c.status === "lapsed" ? "frozen" : c.status)),
          el("td", { text: `${c.term_ends_at.slice(0, 10)}${c.status === "lapsed" ? ` · held until ${c.held_until.slice(0, 10)}` : days >= 0 ? ` · ${days}d left` : " · ended"}` }),
          el("td", { text: `$${c.limit_tx ?? "?"} / $${c.limit_monthly ?? "?"} mo` }),
          el("td", { class: "mono", text: c.issuer_ref ?? "" })));
      }
      wrap.append(el("div", { class: "batch-scroll" }, el("table", { class: "batch-table" },
        el("thead", {}, el("tr", {}, ...["Card", "Status", "Term ends", "Limits", "Your ref"].map((h) => el("th", { text: h })))), tbody)));
    }
    return wrap;
  }

  function renderFleet(cards) {
    const box = $("[data-fleet]");
    $("[data-fleet-count]").textContent = cards.length ? `${cards.length} card${cards.length === 1 ? "" : "s"}` : "";
    box.textContent = "";
    if (!cards.length) {
      box.append(el("div", { class: "empty", text: me?.admin ? "No cards yet. Issue one above, or with the issue_card MCP tool." : "No cards yet. Issue your first one above: pick a name, set its limits, name who approves." }));
      return;
    }
    // An operator sees the company's cards first, then any of their own.
    const groups = me?.org
      ? [[me.org.name, cards.filter((c) => c.org === me.org.slug)], ["Your own cards", cards.filter((c) => c.org !== me.org.slug)]]
      : [["", cards]];
    for (const [title, group] of groups) {
      if (!group.length) continue;
      if (title) box.append(el("h3", { class: "fleet-group", text: title }));
      const grid = el("div", { class: "fleet-grid" });
      for (const c of group) grid.append(fleetItem(c));
      box.append(grid);
    }
    if (highlight) {
      const f = box.querySelector(`[data-card="${CSS.escape(highlight)}"]`);
      if (f) { f.classList.add("fresh"); f.scrollIntoView({ block: "nearest", behavior: R ? "auto" : "smooth" }); }
      highlight = "";
    }
  }

  function fleetItem(c) {
    const r = c.records || {};
    const cur = (r["card.currencies"] || "USD").split(",")[0];
    const frozen = c.status === "frozen";
    const tags = [
      `tx ≤ ${money(r["card.limit.tx"], cur)}`,
      r["card.limit.daily"] ? `day ≤ ${money(r["card.limit.daily"], cur)}` : null,
      `mo ≤ ${money(r["card.limit.monthly"], cur)}`,
    ].filter(Boolean);
    const pending = c.pending_approvals?.length || 0;
    const face = el("div", { class: "card fleet-card" + (frozen ? " is-frozen" : "") },
      el("div", { class: "card-top" },
        el("div", { class: "wordmark" }, el("img", { class: "mark", src: "brand/xcard-mark.svg", alt: "", "aria-hidden": "true", width: "48", height: "48" }), "X Card"),
        el("div", { class: "card-kind", text: "VIRTUAL · " + cur })),
      el("div", { class: "fleet-mid" }, el("div", { class: "chip" }), el("div", { class: "fleet-tags" }, ...tags.map((t) => el("span", { class: "tag-sm", text: t })))),
      el("div", { class: "card-bottom" },
        el("div", { class: "card-num", text: "•••• •••• •••• " + (c.last4 || "····") }),
        el("div", { class: "card-name", text: c.name })),
      frozen ? el("div", { class: "frost", style: "opacity:1" }) : null,
      frozen ? el("div", { class: "stamp", style: "opacity:1" }, el("div", { text: "FROZEN" })) : null);

    const action = frozen
      ? el("button", { class: "btn-xs", text: "Unfreeze", onclick: async (e) => {
          e.target.disabled = true;
          try { await api(`/api/cards/${encodeURIComponent(c.name)}/unfreeze`, { method: "POST" }); lastSig = ""; load(); }
          catch (err) { e.target.disabled = false; e.target.textContent = err.message; }
        } })
      : null;
    const resend = c.holder && !c.claimed && c.org
      ? el("button", { class: "btn-xs", text: "Resend claim link", onclick: async (e) => {
          e.target.disabled = true;
          try { const r = await api(`/api/cards/${encodeURIComponent(c.name)}/claim`, { method: "POST" }); e.target.textContent = r.sent ? "Sent" : "Couldn't send"; }
          catch (err) { e.target.textContent = err.message; }
        } })
      : null;
    return el("article", { class: "fleet-item", "data-card": c.name },
      face,
      el("div", { class: "fleet-meta" },
        el("div", { class: "fleet-row" }, pill(c.status), pending ? el("span", { class: "status-pill", style: "color:var(--warning);background:oklch(var(--warning-lch) / 0.1)", text: `${pending} PENDING` }) : null, el("span", { style: "flex:1" }), action, resend),
        el("div", { class: "kv" },
          ...(c.holder ? [el("span", { text: "holder" }), el("span", { text: `${c.holder} · ${c.claimed ? "claimed" : "not claimed yet"}` })] : []),
          el("span", { text: "approver" }), el("span", { text: who(r["card.approver"] || "—") }),
          el("span", { text: "merchants" }), el("span", { text: r["card.mcc.allow"] ? "MCC " + r["card.mcc.allow"] : "any category" }),
          el("span", { text: "payee" }), el("span", { text: payeeCell(r) }))));
  }

  // "verified-only · modelhub.eth +1"; cards issued before the payee gate read as any.
  function payeeCell(r) {
    const mode = r["card.payee"] || "any";
    const allow = (r["card.payee.allow"] || "").split(",").filter(Boolean);
    return allow.length ? `${mode} · ${allow[0]}${allow.length > 1 ? ` +${allow.length - 1}` : ""}` : mode;
  }

  function renderHistory(approvals) {
    const box = $("[data-history]");
    const done = approvals.filter((a) => a.status !== "pending" || a.expiresAt <= Date.now()).slice(0, 20);
    $("[data-history-count]").textContent = done.length ? `last ${done.length}` : "";
    box.textContent = "";
    if (!done.length) { box.append(el("div", { class: "empty", text: "Decisions appear here." })); return; }
    const panel = el("div", { class: "feed-panel" });
    for (const a of done) {
      const status = a.status === "pending" ? "expired" : a.status;
      panel.append(el("div", { class: "feed-row" },
        el("div", { class: "feed-t", text: new Date(a.createdAt).toTimeString().slice(0, 8) }),
        el("div", { style: "min-width:0" },
          el("div", { class: "feed-agent", text: fullName(a.name) }),
          el("div", { class: "feed-merch", text: a.reason })),
        el("div", { class: "feed-right" }, el("div", { class: "feed-amt", text: a.kind === "policy" ? "policy" : (a.kind === "payment" ? "" : "+") + money(a.amount, a.currency) }), pill(status))));
    }
    box.append(panel);
  }

  // ---------- load loop ----------
  async function load() {
    if (busy || !me) return;
    clearTimeout(timer);
    // A background tab stops polling; coming back to it loads at once (visibilitychange below).
    if (document.hidden) return;
    try {
      const [{ approvals }, { cards }] = await Promise.all([api("/api/approvals"), api("/api/cards")]);
      if (busy) return;
      // Skip re-rendering when nothing changed (keeps inputs and focus intact).
      const sig = JSON.stringify([approvals, cards]);
      if (sig !== lastSig || focusId) {
        lastSig = sig;
        renderOrg(cards, approvals);
        renderPending(approvals, cards);
        renderFleet(cards);
        renderHistory(approvals);
        firstCard(cards);
      }
      $("[data-updated]").textContent = "updated " + new Date().toTimeString().slice(0, 8);
    } catch (err) {
      if (err.message === "unauthorized") return;
      $("[data-updated]").textContent = "offline · retrying";
    }
    timer = setTimeout(load, POLL_MS);
  }

  // A new account with no cards: the issue form leads, titled for it.
  function firstCard(cards) {
    const none = cards.length === 0;
    const blk = $("[data-issue-block]");
    const mine = cards.filter((c) => (me.org ? c.org === me.org.slug : c.issued_by_me)).length;
    const allowed = me.org ? caps?.cards : caps?.perAccount;
    $("[data-issue-left]").textContent = me.admin || !caps ? "" : (allowed >= 1e6 ? "no card limit" : `${Math.max(0, allowed - mine)} of ${allowed} left`);
    const first = (me.org ? !mine : none) && !me.admin;
    blk.classList.toggle("first", first);
    $("[data-issue-title]").textContent = me.org ? `Issue a card for ${me.org.name}` : first ? "Issue your first card" : "Issue a card";
  }

  // ---------- issue a card ----------
  const NS_KEY = "xcard.ns";
  const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  // Same as the Worker (ens/gateway.ts): demo is only reserved under x402card.eth, its hosted site.
  const RESERVED = new Set(["ai", "www", "app", "api", "gateway", "shop"]);
  const isReserved = (v) => RESERVED.has(v) || v === "demo";
  const MCP_URL = API.replace("://api.", "://mcp.") + "/mcp";
  // Same shape the Worker checks for card.payee.allow (policy/records.ts).
  const PAYEE_NAME_RE = /^[^\s.,]+(\.[^\s.,]+)*\.eth$/;
  const APPROVER_RE = /^(0x[0-9a-fA-F]{40}|[^\s.,@]+(\.[^\s.,@]+)*\.[a-z]{2,})$/i;
  let configureIssue;

  // Radio-group behaviour shared by the switches on the form.
  function radioGroup(sel, attr, onPick) {
    const radios = [...document.querySelectorAll(sel)];
    const set = (v, focus) => {
      for (const r of radios) {
        const on = r.dataset[attr] === v;
        r.setAttribute("aria-checked", String(on));
        r.tabIndex = on ? 0 : -1;
        if (on && focus) r.focus();
      }
      onPick(v);
    };
    radios.forEach((r, i) => {
      r.addEventListener("click", () => set(r.dataset[attr]));
      r.addEventListener("keydown", (e) => {
        const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
        if (!d) return;
        e.preventDefault();
        set(radios[(i + d + radios.length) % radios.length].dataset[attr], true);
      });
    });
    return { set, radios };
  }

  // Binds the form once; returns what re-applies on every sign-in (who's signed in decides the options).
  // The left side is a live preview: the card face, how the limits nest, and a summary,
  // all redrawn on every keystroke. Edit → issuing (the API call) → issued (token shown once).
  function initIssue() {
    const form = $("[data-issue-form]"), labelIn = $("[data-issue-label]"), err = $("[data-issue-err]");
    const go = $("[data-issue-submit]"), tokenBox = $("[data-issued]"), again = $("[data-ix-again]");
    const approverIn = $('[data-issue="approver"]'), payeesIn = $('[data-issue="payee_allow"]');
    const curIn = $('[data-issue="currencies"]'), mccIn = $('[data-issue="mcc_allow"]');
    const hint = $("[data-ix-namehint]"), segInd = $("[data-ix-segind]");
    const card = { name: $("[data-ix-name]"), num: $("[data-ix-num]"), tags: $("[data-ix-tags]"), status: $("[data-ix-status]"),
      apline: $("[data-ix-apline]"), mo: $("[data-ix-mo]"), glow: $("[data-ix-glow]"), flash: $("[data-ix-flash]") };
    const isAccount = () => !me.admin;
    const KEYS = ["limit_tx", "limit_daily", "limit_monthly"];
    const num = (k) => $(`[data-ix="${k}"]`), range = (k) => $(`[data-ix-range="${k}"]`);
    const usd = (v) => "$" + Number(v).toLocaleString("en-US");
    const PAYEE_LABEL = { "verified-or-escalate": "verified or ask", "verified-only": "verified only", any: "any" };

    let ns = "xcard.eth", apMode = "email", payee = "verified-or-escalate";
    let phase = "edit"; // edit | issuing | issued
    let taken = null;   // null = not checked yet, true / false from /api/names
    let issued = null;  // { name, last4, token }

    const nsGroup = radioGroup("[data-ns-switch] [data-ns]", "ns", (v) => {
      ns = v;
      segInd.classList.toggle("r", v === document.querySelectorAll("[data-ns-switch] [data-ns]")[1]?.dataset.ns);
      if (!isAccount()) { try { localStorage.setItem(NS_KEY, v); } catch { /* private mode */ } }
      edited(); checkName();
    });
    const AP_PH = { email: "manager@company.com", wallet: "alice.eth or 0x…" };
    const apGroup = radioGroup("[data-approver-switch] [data-ap]", "ap", (v) => {
      const prev = apMode; apMode = v;
      approverIn.placeholder = AP_PH[v];
      approverIn.type = v === "email" ? "email" : "text";
      // Switching modes clears a value that belongs to the other one; email starts as you.
      if (prev !== v) approverIn.value = v === "email" && isAccount() ? me.email : "";
      edited();
    });
    const payGroup = radioGroup("[data-payee-switch] [data-payee]", "payee", (v) => { payee = v; edited(); });

    // Pasting a full name picks its namespace.
    const label = () => {
      let v = labelIn.value.trim().toLowerCase();
      // A pasted demo name means the default namespace; a full name picks its own (a company: theirs or xcard.eth).
      for (const p of [...(me?.org ? [`${me.org.slug}.xcard.eth`] : []), ...(isAccount() ? ["demo.xcard.eth"] : []), "xcard.eth", ...(isAccount() ? [] : ["x402card.eth"])]) {
        if (!v.endsWith("." + p)) continue;
        v = v.slice(0, -(p.length + 1));
        labelIn.value = v;
        const pick = p === "demo.xcard.eth" ? (me?.org ? `${me.org.slug}.xcard.eth` : "xcard.eth") : p;
        if (!$("[data-ns-switch]").hidden && ns !== pick) nsGroup.set(pick);
        break;
      }
      return v;
    };
    const vals = () => Object.fromEntries(KEYS.map((k) => [k, num(k).value.trim()]));
    const nameOk = (v) => LABEL_RE.test(v) && !isReserved(v, ns);
    const approverOk = () => {
      const v = approverIn.value.trim();
      return apMode === "email" ? isEmail(v) : APPROVER_RE.test(v);
    };

    // Taken names show while typing.
    let checkSeq = 0, checkTimer;
    function checkName() {
      const v = label();
      taken = null;
      clearTimeout(checkTimer);
      if (!v || !nameOk(v)) return draw();
      const seq = ++checkSeq;
      checkTimer = setTimeout(async () => {
        try {
          const r = await api(`/api/names/${encodeURIComponent(`${v}.${ns}`)}`);
          if (seq === checkSeq) { taken = !r.available; draw(); }
        } catch { /* the submit reports it */ }
      }, 250);
      draw();
    }

    // Any edit after issuing goes back to editing a new card.
    function edited() {
      if (phase === "issued") { phase = "edit"; issued = null; tokenBox.hidden = true; again.hidden = true; $("[data-ix-claimed]").hidden = true; }
      draw();
    }

    function draw() {
      const v = label(), f = vals();
      const full = `${v || "name"}.${ns}`;
      const ok = nameOk(v), numsOk = f.limit_tx !== "" && f.limit_monthly !== "";
      const ready = ok && taken === false && numsOk && approverOk();

      // Name hint.
      hint.className = "ix-hint";
      if (phase === "issued") { hint.textContent = `${issued.name} issued`; hint.classList.add("ok"); }
      else if (!v) hint.textContent = "lowercase letters, digits and hyphens";
      else if (!LABEL_RE.test(v)) { hint.textContent = "only a–z, 0–9 and inner hyphens"; hint.classList.add("no"); }
      else if (isReserved(v, ns)) { hint.textContent = `${full} is reserved`; hint.classList.add("no"); }
      else if (taken) { hint.textContent = `${full} is taken`; hint.classList.add("no"); }
      else if (taken === false) { hint.textContent = `${full} is available`; hint.classList.add("ok"); }
      else hint.textContent = `checking ${full}…`;

      // Card face.
      card.name.textContent = phase === "issued" ? issued.name : full;
      card.name.classList.toggle("empty", !v && phase !== "issued");
      card.num.textContent = "•••• •••• •••• " + (phase === "issued" && issued.last4 ? issued.last4 : "····");
      card.tags.textContent = "";
      const mcc = mccIn.value.trim();
      for (const t of [`tx ≤ ${f.limit_tx === "" ? "—" : usd(f.limit_tx)}`, f.limit_daily === "" ? "no daily cap" : `day ≤ ${usd(f.limit_daily)}`, `mcc: ${mcc || "any"}`]) {
        card.tags.append(el("span", { text: t }));
      }
      card.status.textContent = phase === "issued" ? "ACTIVE" : "DRAFT";
      card.status.classList.toggle("on", phase === "issued");
      card.apline.textContent = `→ ${approverIn.value.trim() || "approver"} · ${PAYEE_LABEL[payee]}`;
      card.mo.textContent = f.limit_monthly === "" ? "—" : usd(f.limit_monthly);
      card.glow.style.opacity = phase === "issued" ? 1 : phase === "issuing" ? 0.6 : ready ? 0.25 : 0;

      // How the limits nest: each as a share of the monthly allowance.
      const mo = Math.max(1, Number(f.limit_monthly) || 0);
      for (const [k, key] of [["monthly", "limit_monthly"], ["daily", "limit_daily"], ["tx", "limit_tx"]]) {
        const raw = f[key];
        $(`[data-ix-mv="${k}"]`).textContent = raw === "" ? (k === "daily" ? "none" : "—") : usd(raw);
        $(`[data-ix-bar="${k}"]`).style.width = `${Math.min(100, ((Number(raw) || 0) / mo) * 100)}%`;
      }
      $('[data-ix-sum="approver"]').textContent = approverIn.value.trim() || "—";
      $('[data-ix-sum="payee"]').textContent = PAYEE_LABEL[payee];
      $('[data-ix-sum="payees"]').textContent = payeesIn.value.trim() || "any verified";

      // The action button.
      go.hidden = phase === "issued";
      go.classList.toggle("busy", phase === "issuing");
      go.disabled = phase !== "edit" || !ready;
      go.textContent = phase === "issuing" ? "Writing to ENS…"
        : ready ? `Issue ${full} →`
        : !ok ? "Add a valid name" : taken ? "Name is taken" : taken === null ? "Checking the name…" : !numsOk ? "Set the limits" : "Add an approver";
    }

    // Sliders and number boxes move together; demo accounts are capped.
    for (const k of KEYS) {
      num(k).addEventListener("input", () => { if (num(k).value !== "") range(k).value = num(k).value; edited(); });
      range(k).addEventListener("input", () => { num(k).value = range(k).value; edited(); });
    }
    labelIn.addEventListener("input", () => { edited(); checkName(); });
    for (const i of [approverIn, payeesIn, curIn, mccIn]) i.addEventListener("input", edited);

    // Tilt and sheen follow the pointer over the preview.
    const zone = $("[data-ix-tiltzone]"), tilt = $("[data-ix-tilt]");
    if (!R) {
      zone.addEventListener("mousemove", (e) => {
        const r = zone.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width, py = (e.clientY - r.top) / r.height;
        tilt.style.transform = `rotateY(${(px - 0.5) * 16}deg) rotateX(${(0.5 - py) * 12}deg)`;
        tilt.style.setProperty("--sx", `${(px - 0.5) * 40}%`);
      });
      zone.addEventListener("mouseleave", () => { tilt.style.transform = ""; tilt.style.setProperty("--sx", "0%"); });
    }

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (go.disabled || phase !== "edit") return;
      const v = label(), f = vals();
      const list = (x) => x.split(/[\s,]+/).filter(Boolean);
      const payeeAllow = list(payeesIn.value.toLowerCase());
      const bad = payeeAllow.find((n) => !PAYEE_NAME_RE.test(n));
      if (bad) { err.textContent = `${bad} isn't an ENS name. Allowed payees look like modelhub.eth.`; return; }
      err.textContent = "";
      phase = "issuing"; draw();
      card.flash.classList.remove("go"); void card.flash.offsetWidth; card.flash.classList.add("go");
      const t0 = Date.now();
      try {
        const holder = me.org ? $("[data-issue-holder]").value.trim() : "";
        const existing = me.org && issuerConn ? $("[data-issue-existing]").value.trim() : "";
        if (/^[\d\s-]{12,23}$/.test(existing)) throw new Error("That looks like a card number. Use the card's ID at your issuer: X Card never takes card numbers.");
        const r = await api("/api/cards", { method: "POST", body: JSON.stringify({ name: `${v}.${ns}`, ...(holder ? { holder } : {}), ...(existing ? { issuer_card_id: existing } : {}), policy: {
          limit_tx: Number(f.limit_tx), limit_monthly: Number(f.limit_monthly),
          ...(f.limit_daily !== "" ? { limit_daily: Number(f.limit_daily) } : {}),
          currencies: list(curIn.value.toUpperCase()), mcc_allow: list(mccIn.value), approver: approverIn.value.trim(),
          payee, payee_allow: payeeAllow,
        } }) });
        // Let the sweep finish before the card turns active.
        await new Promise((res) => setTimeout(res, Math.max(0, 1100 - (Date.now() - t0))));
        issued = { name: r.card.name, last4: r.card.last4, token: r.agent_token };
        phase = "issued";
        if (r.agent_token) showToken();
        else {
          // Issued to a holder: the token is theirs, when they claim it.
          $("[data-ix-claimed]").textContent = r.card.claim_sent ? `${holder} got a one-time link to claim it.` : `The claim email to ${holder} didn't go out. Send it again from the card below.`;
          $("[data-ix-claimed]").hidden = false;
          again.hidden = false;
          $("[data-issue-holder]").value = "";
        }
        highlight = r.card.name;
        lastSig = ""; load();
      } catch (ex) {
        phase = "edit";
        if (ex.message !== "unauthorized") err.textContent = ex.message;
      } finally {
        card.flash.classList.remove("go");
        draw();
      }
    });

    // The agent token, shown once: masked until revealed (the page is often on a shared screen).
    let revealed = false;
    const masked = (t) => t.slice(0, 4) + "•".repeat(12);
    function showToken() {
      revealed = false;
      $("[data-ix-token]").textContent = masked(issued.token);
      $("[data-ix-reveal]").textContent = "reveal";
      $("[data-ix-copy]").textContent = "copy";
      $("[data-ix-copycmd]").textContent = "copy the claude mcp add line";
      tokenBox.hidden = false; again.hidden = false;
    }
    const copy = async (btn, text, done) => {
      try { await navigator.clipboard.writeText(text); btn.textContent = done; } catch { btn.textContent = "copy failed"; }
    };
    $("[data-ix-reveal]").addEventListener("click", (e) => {
      revealed = !revealed;
      $("[data-ix-token]").textContent = revealed ? issued.token : masked(issued.token);
      e.target.textContent = revealed ? "hide" : "reveal";
    });
    $("[data-ix-copy]").addEventListener("click", (e) => copy(e.target, issued.token, "copied"));
    $("[data-ix-copycmd]").addEventListener("click", (e) =>
      copy(e.target, `claude mcp add --transport http ${issued.name.split(".")[0]} ${MCP_URL} --header "Authorization: Bearer ${issued.token}"`, "copied the claude mcp add line"));
    again.addEventListener("click", () => { labelIn.value = ""; edited(); checkName(); labelIn.focus(); });

    return function configure() {
      const account = isAccount();
      // A person's cards are word.xcard.eth. A company's operator picks: word.<company>.xcard.eth or word.xcard.eth.
      // The admin picks between the two parents.
      const company = account && me?.org ? `${me.org.slug}.xcard.eth` : null;
      const [nsA, nsB] = document.querySelectorAll("[data-ns-switch] [data-ns]");
      [[nsA, company ?? "xcard.eth"], [nsB, company ? "xcard.eth" : "x402card.eth"]].forEach(([b, v]) => { b.dataset.ns = v; b.textContent = "." + v; });
      $("[data-ns-switch]").hidden = account && !company;
      $("[data-ns-fixed]").hidden = !(account && !company);
      const capEl = $("[data-caps]");
      capEl.hidden = !account;
      const cap = (n) => (n >= 1e8 ? "no cap" : money(n));
      const capText = caps && caps.tx >= 1e8 && caps.daily >= 1e8 && caps.monthly >= 1e8
        ? `${me?.org ? me.org.name : "Your"} cards have no company cap: each card's policy sets its limits, in USD.`
        : caps ? `${me?.org ? me.org.name : "Your"} limits: up to ${cap(caps.tx)} per transaction, ${cap(caps.daily)} a day, ${cap(caps.monthly)} a month, USD.` : "";
      if (account && caps) capEl.textContent = `${capText} ${company ? `Name a card under ${company}, or pick a .xcard.eth name: those are first come, first served.` : "Names are first come, first served; company, merchant and card-program names stay theirs."}`;
      const maxes = account && caps ? { limit_tx: caps.tx, limit_daily: caps.daily, limit_monthly: caps.monthly } : { limit_tx: 1000, limit_daily: 5000, limit_monthly: 20000 };
      const defaults = { limit_tx: 100, limit_daily: 500, limit_monthly: 2000 };
      for (const k of KEYS) {
        range(k).max = String(maxes[k]); num(k).max = String(maxes[k]);
        num(k).value = range(k).value = String(Math.min(defaults[k], maxes[k]));
      }
      curIn.readOnly = account;
      curIn.value = "USD";
      let saved = "xcard.eth";
      if (!account) { try { if (localStorage.getItem(NS_KEY) === "x402card.eth") saved = "x402card.eth"; } catch { /* private mode */ } }
      phase = "edit"; issued = null; tokenBox.hidden = true; again.hidden = true;
      $("[data-holder-field]").hidden = !me.org;
      syncExisting();
      $("[data-ix-claimed]").hidden = true;
      payGroup.set("verified-or-escalate");
      apGroup.set(account ? "email" : "wallet");
      approverIn.value = account ? me.email : "";
      // A first name to start from: the email's name part.
      labelIn.value = "";
      if (account) {
        const guess = me.email.split("@")[0].toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
        if (guess && LABEL_RE.test(guess)) labelIn.value = guess;
      }
      nsGroup.set(company ?? saved);
      // A person's cards are under xcard.eth, with no choice to make.
      if (account && !company) {
        ns = "xcard.eth";
        $("[data-ns-fixed]").textContent = `.${ns}`;
        edited();
      }
    };
  }

  // ---------- one approval (approve.html, and the console's #<id>) ----------
  // approval_url deep-links here (#<id>). GET /approvals/:id is public by link.
  // An email approver decides signed in with a code to that inbox; a wallet or
  // ENS approver signs EIP-712 typed data (free, nothing goes on-chain).
  const wallets = [];
  window.addEventListener("eip6963:announceProvider", (e) => {
    const { info, provider } = e.detail || {};
    if (provider && !wallets.some((w) => w.info.uuid === info.uuid)) wallets.push({ info, provider });
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));

  async function loadOne() {
    const id = location.hash.slice(1);
    const box = $("[data-one]"), body = $("[data-one-body]");
    if (!box) return;
    if (!UUID.test(id)) { box.hidden = true; return; }
    box.hidden = false;
    body.textContent = "";
    body.append(el("div", { class: "empty", text: "Loading the request…" }));
    try {
      const r = await fetch(`${API}/approvals/${id}`);
      const v = await r.json().catch(() => ({}));
      body.textContent = "";
      if (r.status === 404) { body.append(el("div", { class: "empty", text: "This approval link isn't valid. Ask the agent for a new one." })); return; }
      if (!r.ok) throw new Error(v?.error?.message || `HTTP ${r.status}`);
      $("[data-one-how]").textContent = v.email_approver ? "confirmed by email" : "signed with your wallet";
      body.append(oneCard(v));
    } catch (err) {
      body.textContent = "";
      body.append(el("div", { class: "empty", text: "Couldn't load the request: " + err.message }));
    }
  }

  function oneCard(v) {
    const a = v.approval, p = a.payment || {}, cur = a.currency;
    const pay = a.kind === "payment", pol = a.kind === "policy";
    const live = a.status === "pending" && a.expiresAt > Date.now();
    const [why, purpose] = splitReason(a.reason);
    const whyRow = el("div", { class: "req-why" }, el("span", { class: "dot" }),
      el("span", { text: live ? (pay ? "HELD · " : "PAUSED · ") + why : (a.status === "pending" ? "EXPIRED" : a.status.toUpperCase()) }));
    if (!live) whyRow.className = "req-why " + (a.status === "approved" ? "ok" : "no");
    const kv = el("div", { class: "kv" },
      el("span", { text: "approver" }), el("span", { text: who(a.approver) + (v.approver_address && who(a.approver) !== short(v.approver_address) ? ` · ${short(v.approver_address)}` : "") }),
      ...(pay ? [
        el("span", { text: "checkout" }), el("span", { text: p.merchantUrl || "not given" }),
        el("span", { text: "payee name" }), el("span", { text: p.payeeName ? `${p.payeeName} · ${p.payeeStatus}` : "not given" }),
        el("span", { text: "MCC" }), el("span", { text: p.mcc || "—" }),
      ] : []),
      ...(pol ? changeRows(a) : []),
      el("span", { text: "expires" }), el("span", { text: new Date(a.expiresAt).toLocaleString() }));
    const note = el("p", { class: "one-note" });
    const err = el("div", { class: "err" });
    const card = el("article", { class: "req-card focus", "data-id": a.id },
      el("div", { class: "req-top" },
        el("div", { style: "min-width:0" },
          el("div", { class: "req-name", text: v.card }),
          el("div", { class: "req-purpose", text: pay ? `wants to pay ${p.merchant || "a merchant"}` + (p.purpose ? " · " + p.purpose : "") : (pol ? "wants a policy change" : "requests funds") + (purpose ? " · " + purpose : "") })),
        pol ? el("div", { class: "req-amt" }, "Policy") : el("div", { class: "req-amt" }, (pay ? "" : "+") + money(a.amount, cur), el("small", { text: cur }))),
      whyRow, kv);

    if (!live) return card;
    if (!v.signable && !v.email_approver) {
      note.textContent = `This card's approver ("${a.approver}") isn't an email, an ENS name or an address, so only the operator can decide it on the console.`;
      card.append(note);
      return card;
    }

    const approveBtn = el("button", { class: "approve-btn", text: pay ? `Approve & pay ${money(a.amount, cur)}` : pol ? "Approve changes" : `Approve ${money(a.amount, cur)}` });
    const denyBtn = el("button", { class: "btn-deny", text: "Deny" });
    const picker = el("div", { class: "ns-switch one-wallets", role: "radiogroup", "aria-label": "Wallet", hidden: "" });

    const done = (approve, res, how) => {
      const charge = res.approval?.charge;
      if (!approve) {
        denyBtn.textContent = "Denied"; approveBtn.style.opacity = "0.3";
        whyRow.className = "req-why no"; whyRow.lastChild.textContent = `DENIED · ${how}`;
      } else if (charge?.approved === false) {
        approveBtn.textContent = "Declined by issuer";
        whyRow.className = "req-why no"; whyRow.lastChild.textContent = `ISSUER DECLINED · ${charge.decline_reason || "DECLINED"}`;
      } else {
        approveBtn.textContent = pay ? "Paid ✓" : pol ? "Applied ✓" : "Approved ✓"; approveBtn.style.background = "var(--success)";
        const lim = res.card?.records?.["card.limit.monthly"];
        whyRow.className = "req-why ok";
        whyRow.lastChild.textContent = (pay ? "PAID" : pol ? "APPLIED" : `APPROVED · allowance now ${money(lim, cur)}`) + ` · ${how}`;
      }
      picker.hidden = true;
      note.textContent = POPUP ? "Done. Closing…" : "Done. You can close this tab and go back to the chat.";
      // A tab the host opened can't be closed by script; say so if it's still here.
      if (POPUP) setTimeout(() => { window.close(); setTimeout(() => { note.textContent = "Done. You can close this tab and go back to the chat."; }, 400); }, 1200);
      if (CONSOLE && me) { lastSig = ""; load(); }
    };

    // ----- email approver: sign in with a code, then decide -----
    const decideByEmail = async (approve) => {
      approveBtn.disabled = denyBtn.disabled = true; err.textContent = "";
      const btn = approve ? approveBtn : denyBtn, label = btn.textContent;
      try {
        let s = Auth.session();
        if (!s) {
          s = await Auth.open({ title: "Confirm it's you", sub: `Only ${a.approver} can decide this. Enter that email and we'll send a 6-digit code.`, hint: "Signing in keeps you signed in on this browser for 7 days." });
          if (!s) { btn.textContent = label; approveBtn.disabled = denyBtn.disabled = false; return; }
        }
        btn.textContent = "Submitting…";
        const r = await fetch(`${API}/api/approvals/${a.id}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + s.token }, body: JSON.stringify({ approve }) });
        const res = await r.json().catch(() => ({}));
        if (r.status === 401) { Auth.forget(); throw new Error("Your session ended. Press the button again to sign in."); }
        if (r.status === 403) {
          throw Object.assign(new Error(res?.error?.message || "You aren't this card's approver."), { other: true });
        }
        if (!r.ok) throw new Error(res?.error?.message || `HTTP ${r.status}`);
        done(approve, res, `confirmed by ${s.email}`);
      } catch (e) {
        btn.textContent = label; approveBtn.disabled = denyBtn.disabled = false;
        err.textContent = e.message;
        if (e.other) err.append(" ", el("button", { class: "auth-link", type: "button", text: "Sign in as someone else", onclick: async () => { await Auth.signOut(); err.textContent = ""; drawEmailNote(); } }));
      }
    };
    const drawEmailNote = () => {
      const s = Auth.session();
      note.textContent = s ? `You're signed in as ${s.email}. Your decision applies at once.` : `You confirm signed in with a code sent to ${a.approver}. No wallet needed.`;
    };

    // ----- wallet approver: EIP-712 signature -----
    let chosen = 0;
    const drawPicker = () => {
      picker.textContent = "";
      picker.hidden = wallets.length < 2;
      wallets.forEach((w, i) => picker.append(el("button", { type: "button", role: "radio", "aria-checked": String(i === chosen), text: w.info.name,
        onclick: () => { chosen = i; drawPicker(); } })));
    };
    const provider = () => wallets[chosen]?.provider || window.ethereum;
    const decideByWallet = async (approve) => {
      const p0 = provider();
      if (!p0) {
        err.textContent = "No wallet in this browser. Open this link in your wallet app's browser (MetaMask, Rabby, Coinbase Wallet) or on a computer with a wallet extension.";
        return;
      }
      approveBtn.disabled = denyBtn.disabled = true; err.textContent = "";
      const btn = approve ? approveBtn : denyBtn, label = btn.textContent;
      try {
        btn.textContent = "Connecting…";
        const accounts = await p0.request({ method: "eth_requestAccounts" });
        const want = (v.approver_address || "").toLowerCase();
        const acct = accounts.find((x) => x.toLowerCase() === want) || accounts[0];
        if (want && acct.toLowerCase() !== want) {
          throw new Error(`Connected ${short(acct)}, but the approver is ${short(v.approver_address)}. Switch to that account in your wallet and try again.`);
        }
        if ((await p0.request({ method: "eth_chainId" })) !== "0x1") {
          try { await p0.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x1" }] }); }
          catch { throw new Error("Switch your wallet to Ethereum mainnet. Signing is free; nothing is sent on-chain."); }
        }
        btn.textContent = "Sign in your wallet…";
        const signature = await p0.request({ method: "eth_signTypedData_v4", params: [acct, JSON.stringify(v.typed_data[approve ? "approve" : "deny"])] });
        btn.textContent = "Submitting…";
        const r = await fetch(`${API}/approvals/${a.id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ approve, signature }) });
        const res = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(res?.error?.message || `HTTP ${r.status}`);
        done(approve, res, `signed by ${who(a.approver)}`);
      } catch (e) {
        btn.textContent = label;
        approveBtn.disabled = denyBtn.disabled = false;
        err.textContent = e?.code === 4001 ? "You cancelled in your wallet. Nothing was decided." : e.message;
      }
    };

    const email = v.email_approver;
    const decide = email ? decideByEmail : decideByWallet;
    approveBtn.addEventListener("click", () => decide(true));
    denyBtn.addEventListener("click", () => decide(false));
    if (email) drawEmailNote();
    else {
      drawPicker();
      const signer = who(a.approver) === who(v.approver_address || "") ? who(a.approver) : `${a.approver}${v.approver_address ? ` (${short(v.approver_address)})` : ""}`;
      note.textContent = `Your wallet asks you to sign a message: free, nothing is sent on-chain. Sign with ${signer}.`;
      // Wallets that announce late (extensions) still make the picker.
      window.addEventListener("eip6963:announceProvider", () => setTimeout(drawPicker));
    }
    card.append(el("div", { class: "req-actions" }, approveBtn, denyBtn, picker), note, err);
    // From the chat: the click there was the decision, so go straight on (after
    // wallet extensions announce). The wallet prompt, or the code, confirms it.
    if ((POPUP === "approve" || POPUP === "deny") && !autoStarted) {
      autoStarted = true;
      setTimeout(() => decide(POPUP === "approve"), 400);
    }
    return card;
  }

  let autoStarted = false;
  document.addEventListener("visibilitychange", () => { if (CONSOLE && !document.hidden) load(); });
  window.addEventListener("hashchange", () => { focusId = location.hash.slice(1); lastSig = ""; if (CONSOLE) load(); loadOne(); });
  loadOne();
  if (CONSOLE && !POPUP) {
    initSignin();
    bearer() ? start() : showSignin();
  }
})();
