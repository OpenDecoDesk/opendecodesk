// Settings → Setup questions, "Get started" (phase 11): #getstarted and #getstarted/<step>. admin.js loads this file on
// demand (ensureGetStartedPage_), after public/admin-getstarted-model.js, whose window.__getStarted holds the questions,
// the presets, the step list and the payload Apply sends. This file draws the screens and talks to the server.
//
// The screens follow the New shop setup wizard's layout (.wiz): the steps down the left (a <select> on phones), a
// progress bar, Back / Skip / Save & continue, and Save & exit. Step 1 is what you make (with the common setups under
// it), Step 2 how you work (one question per screen on phones, two or three on a computer), Step 3 one page per area
// that is on (D0–D15, with the service key panels on the Cloudflare, payments, shipping, email and site keys pages),
// Step 4 the review ("Was → Will be"), then Apply: phase A is ONE saveGlobalSettingsAll request with every changed
// section and the `setupWizard` section (all or nothing), phase B adds the machines, capacity hours and supplies one by
// one, noting each in `created` so a retry or a re-run never adds one twice. Then Done, with what is still to do.
//
// Where the owner is (the step, the answers, what was skipped) is saved on every move (saveSetupWizard), so Save & exit
// and closing the tab lose at most one screen. Nothing is applied until Apply. A role that can read Global settings but
// not change them sees the questions and the review, without Save or Apply.
//
// Keys: a key typed on a key panel goes straight to saveServiceKey with the person's password (asked again each time),
// and is never put in the answers, the page's state or any other request. The page only ever shows a key's state
// (set or not, test or live, its last 4 characters).
//
// A classic script like admin-supplies.js: it uses admin.js's helpers (adminApi_, adminSave_, adminSetHash, adminTitle_,
// adminPageHead_, adminCan_, adminDesktop_, adminFeatureOn_, inventoryModal_, dialogize_, askConfirm_, renderAdminNav,
// rushRuleFieldsHtml_, wireRushRule_, readRushRule_, setupStatusHtml_, DECO_FIELDS_, decoDollars_) and storefront.js's
// (escapeHtml, showToast). It adds one global, renderGetStarted(app, step). No data-admin-action here: its listeners are
// on its own elements, which go away with the page.
(function () {
  "use strict";

  const FN = "settings.global";
  const TITLE = "Setup questions";
  const esc = (v) => escapeHtml(v == null ? "" : String(v));
  const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const M = () => window.__getStarted;
  const onPhone = () => !!(window.matchMedia && window.matchMedia("(max-width:760px)").matches);
  const stillHere = () => /^getstarted(\/|$)/.test(String(_currentAdminHash || "")) && !!document.getElementById("gsRoot");
  // Dollars typed → whole cents (NaN when it isn't an amount), and back.
  const toCents = (v) => { const m = /^\s*\$?(\d+)(?:\.(\d{1,2}))?\s*$/.exec(String(v == null ? "" : v)); return m ? Number(m[1]) * 100 + Number((m[2] || "").padEnd(2, "0") || 0) : NaN; };
  const dollars = (c) => (Number.isFinite(Number(c)) ? (Number(c) / 100).toFixed(2) : "");
  const num = (v) => { const t = String(v == null ? "" : v).trim(); return t === "" ? null : Number(t); };

  // The page's own state while it is open.
  let S = null;

  // ---- Loading: the live settings, as the model takes them (its header lists the shape) ----
  async function loadLive() {
    const get = (body, pick) => adminApi_(body).then(pick, () => undefined);
    const costsView = adminCan_("costs.view", "read");
    const [feat, glob, business, loc, salesTax, shipFrom, accounting, email, digital, pricing, rush, discountRules, giftCards, terms, capacity, deco,
      machines, capacityResources, supplies] = await Promise.all([
      get({ action: "getFeatures" }, r => r),
      get({ action: "getGlobalSettings" }, r => obj(r.globalSettings).enabledPayments),
      get({ action: "getBusinessProfile" }, r => r.business),
      get({ action: "getLocaleSettings" }, r => r),
      get({ action: "getSalesTaxSettings" }, r => r.salesTax),
      get({ action: "getShipFromAddress" }, r => r.shipFrom),
      get({ action: "getAccountingSettings" }, r => r.accounting),
      get({ action: "getEmailSettings" }, r => r),
      adminDesktop_() ? Promise.resolve(undefined) : get({ action: "getDigitalSettings" }, r => r.digital),
      costsView ? get({ action: "getPricingSettings" }, r => r.pricing) : Promise.resolve(undefined),
      get({ action: "getRushSettings" }, r => r.rush),
      get({ action: "getDiscountRules" }, r => r.discountRules || r.rules),
      get({ action: "getGiftCardSettings" }, r => r.giftCards || r.settings),
      get({ action: "getTermsSettings" }, r => r.terms),
      get({ action: "getCapacitySettings" }, r => r.capacity || r.settings),
      get({ action: "getDecorationSettings" }, r => r),
      get({ action: "listMachines" }, r => r.machines),
      get({ action: "listCapacityResources" }, r => r.resources),
      get({ action: "listSupplies", includeInactive: true }, r => r.supplies),
    ]);
    const f = obj(feat);
    return {
      live: {
        features: obj(f.features), payments: glob, business, locale: loc && loc.locale, salesTax, accounting,
        email: email && email.emailSettings, digital, pricing, rush, discountRules, giftCards, terms, capacity,
        decoration: deco && Array.isArray(deco.types) ? { types: deco.types, pricing: deco.pricing || {} } : undefined,
        shipFrom, machines: Array.isArray(machines) ? machines : [], capacityResources: Array.isArray(capacityResources) ? capacityResources : [],
        supplies: Array.isArray(supplies) ? supplies : [],
      },
      featureList: Array.isArray(f.list) ? f.list : [],
      locked: Array.isArray(f.locked) ? f.locked : [],
      effectiveTimeZone: loc && loc.effectiveTimeZone || "",
      mailbox: email && email.mailbox || null,
      giftCardReady: !giftCards || giftCards.cardReady !== false,
    };
  }
  // getSetupWizard's counts (db.js setupWizardInUse_): the model reads the server's own names.
  function inUseFor(inUse) { return obj(inUse); }
  // Each service key's state (never a key): { set, mode, last4, ready, needs: "cloudflare" | "domain" | "" }, from
  // getServiceKeysStatus ({ keys: { services, tokenLink } }). The Cloudflare key's link (permissions filled in) is kept.
  let tokenLink = "";
  async function loadKeys() {
    if (adminDesktop_()) return {};
    try {
      const r = await adminApi_({ action: "getServiceKeysStatus" }), k = obj(r.keys);
      if (typeof k.tokenLink === "string") tokenLink = k.tokenLink;
      return obj(k.services || r.services);
    } catch (e) { return {}; }
  }
  async function loadInfo() {
    try { const r = await adminApi_({ action: "getSetupWizard" }); return { state: r.state || null, fresh: r.fresh === true, inUse: r.inUse || null, ready: obj(r.ready) }; }
    catch (e) { return { state: null, fresh: false, inUse: null, ready: {}, error: e.message }; }
  }
  function makeCtx() {
    const ready = Object.assign({}, S.info.ready);
    return { desktop: adminDesktop_(), locked: S.loaded.locked, costsView: adminCan_("costs.view", "read"), phone: onPhone(), fresh: S.info.fresh,
      shopCount: (typeof adminOrgs !== "undefined" && Array.isArray(adminOrgs)) ? adminOrgs.length : 0,
      cloudflare: ready.cloudflare === true || obj(S.keys.cloudflare).ready === true, ready, inUse: inUseFor(S.info.inUse),
      created: obj(S.created), skipped: S.skipped.slice(), live: S.loaded.live };
  }

  async function renderGetStarted(app, stepId) {
    adminSetHash(stepId ? "getstarted/" + stepId : "getstarted");
    document.title = adminTitle_(TITLE);
    app.innerHTML = `${adminPageHead_(TITLE, { crumbs: [{ label: "Settings" }, { label: TITLE }] })}<div class="wiz" id="gsRoot"><div class="admin-summary">Loading&hellip;</div></div>`;
    if (!M()) { document.getElementById("gsRoot").innerHTML = `<div class="admin-empty">The setup questions didn't load. Reload the page.</div>`; return; }
    const [info, loaded, keys] = await Promise.all([loadInfo(), loadLive(), loadKeys()]);
    if (!stillHere()) return;
    if (info.error) { document.getElementById("gsRoot").innerHTML = `<div class="admin-empty">${esc(info.error)}</div>`; return; }
    const st = info.state || null, canEdit = adminCan_(FN, "edit");
    S = { app, info, loaded, keys, canEdit, state: st, skipped: [], visited: [], created: obj(st && st.created), restart: false, lastStep: "",
      snapshot: JSON.stringify(M().liveFull(loaded.live)), applied: null, phone: onPhone() };
    const ctx = makeCtx();
    // Started and not applied: resume where it was. Applied (or skipped) before: a re-run, every answer read from the live
    // settings (the last applied answers only for the preset and "carriers or both"); the first save starts a new draft.
    if (st && st.answers && !st.appliedAt && !st.dismissedAt) {
      S.answers = clone(st.answers);
      S.skipped = Array.isArray(st.skipped) ? st.skipped.slice() : [];
      S.visited = Array.isArray(st.visited) ? st.visited.slice() : [];
      S.step = stepId || st.step || "types";
    } else {
      S.answers = M().startAnswers(loaded.live, ctx, st && (st.appliedAnswers || st.answers));
      if (st && st.preset && !S.answers.preset) S.answers.preset = st.preset;
      S.restart = !!st;
      S.step = stepId || "types";
    }
    if (!Array.isArray(S.answers.types)) S.answers.types = [];
    S.answers.f = obj(S.answers.f); S.answers.d = obj(S.answers.d);
    // Phone ↔ computer: the question screens differ, so the list is rebuilt when the width crosses over.
    if (window.matchMedia && !S.mqWired) {
      const mq = window.matchMedia("(max-width:760px)");
      const onChange = () => { if (!stillHere() || !S || S.phone === mq.matches) return; collectNow(); S.phone = mq.matches; draw(); };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
      S.mqWired = true;
    }
    draw();
  }

  // ---- Saving the draft (every Back, Next, rail jump, Save & exit) ----
  async function saveDraft() {
    if (!S || !S.canEdit) return true;
    const state = { v: 1, step: S.step, preset: S.answers.preset || null, answers: S.answers, visited: S.visited, skipped: S.skipped, created: S.created };
    try {
      const r = await adminApi_(Object.assign({ action: "saveSetupWizard", state }, S.restart ? { restart: true } : {}));
      S.restart = false;
      S.state = r.state || S.state;
      if (typeof _getStartedInfo !== "undefined") _getStartedInfo = null;   // admin.js's banner reads it again
      return true;
    } catch (e) { showToast("Couldn't save your answers: " + e.message, true); return false; }
  }
  // Only the records made (phase B), once the answers are applied: the server keeps applied answers as they were.
  async function saveCreated() {
    try { await adminApi_({ action: "saveSetupWizard", state: { step: S.step, created: S.created } }); } catch (e) { /* the next try notes them again */ }
  }

  // ---- Drawing ----
  let screen = null;
  function steps() { return M().stepList(S.answers, makeCtx(), S.loaded.live); }
  // The current screen's fields into the answers (no checks): before any move, redraw or save.
  function collectNow() { if (screen && screen.collect && document.querySelector("#gsRoot .wiz-screen")) try { screen.collect(); } catch (e) { /* a half-drawn screen */ } }

  function draw() {
    const root = document.getElementById("gsRoot");
    if (!root || !S) return;
    const G = M(), ctx = makeCtx(), list = steps();
    let idx = G.findStep(list, S.step);
    if (list[idx] && list[idx].id === "done" && !S.applied) idx = list.findIndex(s => s.id === "review");
    const cur = list[idx];
    S.step = cur.id;
    if (!S.visited.includes(cur.id) && cur.id !== "done") S.visited.push(cur.id);
    adminSetHash("getstarted" + (cur.id === "types" ? "" : "/" + cur.id));
    const prog = G.progress(list, cur.id);
    const railSteps = list.filter(s => s.id !== "done" || S.applied);
    const status = (s) => s.id === cur.id ? "todo" : S.skipped.includes(s.id) ? "warn" : S.visited.includes(s.id) ? "done" : "todo";
    const mark = { done: "✓", warn: "–", todo: "○" };
    const words = { done: "seen", warn: "skipped", todo: "" };
    let lastGroup = 0;
    const rail = railSteps.map(s => {
      let head = "";
      if (s.group !== lastGroup && s.group <= 4) { const g = G.RAIL_GROUPS.find(x => x.n === s.group); head = `<div class="wiz-group">${s.group} · ${esc(g ? g.label : "")}</div>`; lastGroup = s.group; }
      const st = status(s);
      return head + `<button type="button" class="wiz-step wiz-${st}${s.id === cur.id ? " wiz-current" : ""}" data-gs-step="${esc(s.id)}"${s.id === cur.id ? ' aria-current="step"' : ""}>
        <span class="wiz-mark" aria-hidden="true">${mark[st]}</span>${esc(railLabel(s))}${words[st] ? `<span class="sr-only"> (${words[st]})</span>` : ""}</button>`;
    }).join("");
    screen = screenFor(cur, ctx, list);
    const isFirst = idx === 0;
    const canSkipAll = S.canEdit && isFirst && !(S.state && (S.state.appliedAt || S.state.dismissedAt));
    root.innerHTML = `
      <aside class="wiz-rail" aria-label="${TITLE}">
        <select class="wiz-rail-pick" aria-label="Go to a screen">${railSteps.map((s, i) => `<option value="${esc(s.id)}"${s.id === cur.id ? " selected" : ""}>${i + 1} of ${railSteps.length}: ${esc(railLabel(s))}</option>`).join("")}</select>
        <div class="wiz-rail-list">${rail}</div>
      </aside>
      <section class="wiz-main">
        <div class="wiz-top">
          <div class="wiz-shop">${TITLE}</div>
          <div class="wiz-progress" role="progressbar" aria-label="Progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${prog.percent}" aria-valuetext="${esc(prog.text)}"><span style="width:${prog.percent}%"></span></div>
          <div class="gs-stepline" id="gsStepLine">${esc(prog.text)}</div>
          ${S.canEdit && cur.id !== "done" ? `<button type="button" class="admin-btn admin-btn-secondary" id="gsExit">Save &amp; exit</button>` : ""}
        </div>
        <div class="wiz-screen" data-screen="${esc(cur.id)}">
          ${screen.kicker ? `<div class="wiz-kicker">${esc(screen.kicker)}</div>` : ""}
          <h2 class="wiz-q" id="gsQ" tabindex="-1">${esc(screen.title)}</h2>
          ${screen.help ? `<p class="wiz-help">${screen.help}</p>` : ""}
          ${!S.canEdit ? `<div class="wiz-note" style="margin-bottom:10px;">You can look through the questions and the answers. Only someone who can change Global settings can save or apply them.</div>` : ""}
          <div class="wiz-body">${screen.html}</div>
          <div class="wiz-err" id="gsErr" role="alert"></div>
          <div class="wiz-nav gs-screen-nav">
            ${idx > 0 && cur.id !== "done" ? `<button type="button" class="admin-btn admin-btn-secondary" id="gsBack">Back</button>` : "<span></span>"}
            <span class="wiz-actions">
              ${canSkipAll ? `<button type="button" class="admin-btn admin-btn-secondary" id="gsSkipAll">Skip — I'll set things up myself</button>` : ""}
              ${screen.skippable ? `<button type="button" class="admin-btn admin-btn-secondary" id="gsSkip">Skip for now</button>` : ""}
              ${screen.noNext ? "" : `<button type="button" class="admin-btn" id="gsNext">${screen.nextLabel || (S.canEdit ? "Save &amp; continue" : "Next")}</button>`}
            </span>
          </div>
        </div>
      </section>`;
    const go = async (id, save) => {
      collectNow();
      S.step = id;
      if (save !== false) await saveDraft();
      draw();
      try { window.scrollTo(0, 0); } catch (e) {}
    };
    root.querySelectorAll("[data-gs-step]").forEach(b => b.addEventListener("click", () => go(b.dataset.gsStep)));
    root.querySelector(".wiz-rail-pick").addEventListener("change", (e) => go(e.target.value));
    const back = root.querySelector("#gsBack"); if (back) back.addEventListener("click", () => go(list[idx - 1].id));
    const exit = root.querySelector("#gsExit");
    if (exit) exit.addEventListener("click", async () => {
      collectNow();
      if (await saveDraft()) { showToast("Saved. Settings → Setup questions picks up here."); location.hash = "#home"; }
    });
    const skipAll = root.querySelector("#gsSkipAll");
    if (skipAll) skipAll.addEventListener("click", async () => {
      skipAll.disabled = true;
      try { await adminApi_({ action: "saveSetupWizard", dismiss: true }); if (typeof _getStartedInfo !== "undefined") _getStartedInfo = null; location.hash = "#settings"; }
      catch (e) { skipAll.disabled = false; root.querySelector("#gsErr").textContent = e.message; }
    });
    const skip = root.querySelector("#gsSkip");
    if (skip) skip.addEventListener("click", () => {
      if (!S.skipped.includes(cur.id)) S.skipped.push(cur.id);
      const after = steps(), at = M().findStep(after, cur.id);
      go((after[at + 1] || after[after.length - 1]).id);
    });
    const next = root.querySelector("#gsNext");
    if (next) next.addEventListener("click", async () => {
      const err = root.querySelector("#gsErr"); err.textContent = "";
      collectNow();
      const why = screen.check ? screen.check() : "";
      if (why) { err.textContent = why; return; }
      S.skipped = S.skipped.filter(x => x !== cur.id);
      if (screen.onNext) { next.disabled = true; try { await screen.onNext(); } finally { if (next.isConnected) next.disabled = false; } if (!stillHere()) return; }
      if (screen.stay) return;
      const after = steps(), at = M().findStep(after, cur.id);
      go(screen.nextStep || (after[at + 1] || after[after.length - 1]).id);
    });
    // Enter in the last field is Next (not in a textarea, and never on a key panel).
    root.querySelector(".wiz-body").addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.target.tagName === "TEXTAREA" || e.target.closest(".gs-key") || e.target.type === "checkbox" || e.target.type === "radio") return;
      const fields = [...root.querySelectorAll(".wiz-body input:not([type=hidden]), .wiz-body select")].filter(x => !x.closest(".gs-key"));
      if (fields[fields.length - 1] === e.target && next) { e.preventDefault(); next.click(); }
    });
    if (screen.wire) Promise.resolve().then(() => screen.wire(root)).catch(e => { const el = root.querySelector("#gsErr"); if (el && el.isConnected) el.textContent = (e && e.message) || "Something didn't load. Try again."; });
    if (!S.canEdit) root.querySelectorAll(".wiz-body input:not(.gs-ro-ok), .wiz-body select, .wiz-body textarea").forEach(el => { el.disabled = true; });
    if (S.lastStep !== cur.id) { const q = root.querySelector("#gsQ"); if (q && S.lastStep) try { q.focus(); } catch (e) {} S.lastStep = cur.id; }
  }
  function railLabel(s) {
    if (s.kind === "types") return "What you make";
    if (s.kind === "questions") return s.questions.map(shortQ).join(", ");
    if (s.kind === "summary") return "What you'll use";
    if (s.kind === "detail") { const p = M().DETAIL_PAGES.find(x => x.id === s.page) || {}; return s.type ? "Prices: " + M().typeLabel(s.type) : SHORT_PAGE[s.page] || p.title || s.page; }
    if (s.kind === "review") return "Review and apply";
    return "Done";
  }
  const SHORT_Q = { storefront: "Online shop", digital: "Downloads", shipping: "Shipping", production: "Run order", designVerification: "Proofs", quotes: "Quotes",
    discounts: "Discount codes", giftCards: "Gift cards", emailCampaigns: "Marketing email", net30: "Net 30", onDelivery: "Pay on pickup", ownGarments: "Customer garments",
    bookkeeping: "Bookkeeping", scheduling: "Capacity", supplies: "Supplies", timeClock: "Time clock", rush: "Rush fee" };
  const shortQ = (id) => SHORT_Q[id] || id;
  const SHORT_PAGE = { cloudflare: "Connect Cloudflare", business: "Business and region", payments: "How customers pay", salesTax: "Sales tax", shipping: "Shipping",
    email: "Email", sitekeys: "Bot check and storage", machines: "Machines", capacity: "Hours and capacity", supplies: "Supplies", timeClock: "Time clock",
    books: "Your books", fees: "Fees and targets", extras: "More choices", team: "Your team", firstShop: "Your first shop" };

  // ---- One screen: { title, help, html, collect(), check() → error, wire(root), skippable, noNext, nextLabel, onNext } ----
  function screenFor(step, ctx, list) {
    if (step.kind === "types") return typesScreen(ctx);
    if (step.kind === "questions") return questionsScreen(step, ctx);
    if (step.kind === "summary") return summaryScreen(ctx);
    if (step.kind === "detail") return detailScreen(step, ctx, list);
    if (step.kind === "review") return reviewScreen(ctx, list);
    return doneScreen(ctx);
  }
  const fieldOf = (sel) => { const el = document.querySelector(sel); return el ? el.value.trim() : ""; };
  const checkedOf = (sel) => { const el = document.querySelector(sel); return !!(el && el.checked); };
  const card = (type, name, value, label, on, small) => `<label class="wiz-choice"><input type="${type}" name="${esc(name)}" value="${esc(value)}"${on ? " checked" : ""}> <span>${label}${small ? `<small>${small}</small>` : ""}</span></label>`;
  const input = (id, label, value, extra) => `<label class="wiz-field" for="${id}">${label}<input class="wiz-input" id="${id}" value="${esc(value)}" ${extra || ""}></label>`;

  // Step 1: what you make, and the common setups under it.
  function typesScreen(ctx) {
    const G = M(), a = S.answers;
    const presetsHtml = (types) => {
      const list = G.presetsFor(types);
      if (!list.length) return "";
      return `<fieldset class="gs-fs gs-presets"><legend>Start from a common setup?</legend>
        <p class="wiz-note" style="margin:0;">It fills in the next questions for you. You can still change each answer.</p>
        ${card("radio", "gsPreset", "", "No, I'll answer each question", !a.preset)}
        ${list.map(p => card("radio", "gsPreset", p.id, esc(p.label), a.preset === p.id, esc(p.blurb + (p.note ? " " + p.note : "")))).join("")}
        ${ctx.desktop ? `<p class="wiz-note" style="margin:0;">An online shop and downloads are not part of the desktop version, so a setup leaves them out.</p>` : ""}</fieldset>`;
    };
    const types = a.types.length ? a.types : [];
    return {
      title: "What do you make?",
      help: "Tick every kind of decoration you do. The pages and questions that follow are for these only. You can change this any time in Settings → Global settings → Decoration types.",
      html: `${S.state && S.state.startedBy && !S.state.appliedAt && !S.state.dismissedAt && adminMe && S.state.startedBy !== (adminMe.email || "") ? `<div class="wiz-warn">${esc(S.state.startedBy)} started these questions${S.state.startedAt ? " on " + esc(adminDate_(String(S.state.startedAt).slice(0, 10), { month: "short", day: "numeric" })) : ""}. Continue their answers, or <button type="button" class="admin-btn admin-btn-secondary" id="gsStartOver">start over</button>.</div>` : ""}
        <fieldset class="gs-fs"><legend>The kinds of decoration you do</legend>
          <div class="gs-cards">${G.TYPES.map(t => card("checkbox", "gsType", t.key, esc(t.label), types.includes(t.key), esc(t.text))).join("")}</div>
        </fieldset>
        <div id="gsPresetBox">${presetsHtml(types)}</div>`,
      collect() {
        const picked = [...document.querySelectorAll('input[name="gsType"]:checked')].map(x => x.value);
        a.types = G.TYPE_KEYS.filter(k => picked.includes(k));
      },
      check() {
        const why = G.checkTypes(a.types);
        return why;
      },
      onNext() {
        const sel = document.querySelector('input[name="gsPreset"]:checked'), id = sel ? sel.value : "";
        if (id && id !== a.preset) {
          const { answers, dropped } = G.applyPreset(a, id, S.loaded.live, makeCtx());
          S.answers = answers; S.answers.types = a.types.length ? a.types : answers.types;
          if (dropped.length) showToast("Not part of the desktop version: " + dropped.map(k => G.FEATURE_LABELS[k] || k).join(", ") + ".");
        } else if (!id) a.preset = "";
      },
      wire(root) {
        root.querySelectorAll('input[name="gsType"]').forEach(x => x.addEventListener("change", () => {
          const picked = [...root.querySelectorAll('input[name="gsType"]:checked')].map(y => y.value);
          const box = root.querySelector("#gsPresetBox"); if (box) box.innerHTML = presetsHtml(picked);
        }));
        const over = root.querySelector("#gsStartOver");
        if (over) over.addEventListener("click", async () => {
          if (!await askConfirm_("Start the questions over?\n\nThe answers given so far are cleared. Nothing has been applied.", { confirmLabel: "Start over" })) return;
          S.answers = M().startAnswers(S.loaded.live, makeCtx(), null); S.skipped = []; S.visited = []; S.restart = true; S.state = Object.assign({}, S.state, { startedBy: "" });
          await saveDraft(); draw();
        });
      },
    };
  }

  // Step 2: one to three questions on a screen.
  function questionsScreen(step, ctx) {
    const G = M(), a = S.answers, L = G.liveFull(S.loaded.live);
    const qs = step.questions.map(id => G.QUESTIONS.find(q => q.id === id)).filter(Boolean);
    const valueOf = (q) => { const v = a.f[q.id]; return v === true ? "yes" : v === false ? "no" : v === undefined || v === null || v === "" ? "unsure" : String(v); };
    const isOn = (q) => q.feature ? L.features[q.feature] === true : q.id === "net30" ? L.payments.net30 : q.id === "rush" ? L.rush.rule.mode !== "off" : false;
    const fs = (q) => {
      const v = valueOf(q);
      const choices = q.kind === "choice" ? q.choices.map(c => [c.value, c.label]) : [["yes", q.yes || "Yes"], ["no", q.no || "No"]];
      return `<fieldset class="gs-fs" data-q="${esc(q.id)}"><legend>${esc(q.q)}</legend>
        <p class="wiz-help" style="margin:0;">${esc(q.help)}</p>
        <p class="gs-changes"><strong>What changes:</strong> ${esc(q.changes)}</p>
        ${choices.map(([val, label]) => card("radio", "gsQ-" + q.id, val, esc(label), v === val)).join("")}
        ${card("radio", "gsQ-" + q.id, "unsure", "Not sure — leave it as it is", v === "unsure")}
        ${q.offNote && isOn(q) ? `<p class="gs-off-note" data-off-note="${esc(q.id)}"${v === "no" || (q.id === "shipping" && v === "pickup") ? "" : " hidden"}>${esc(q.offNote)}</p>` : ""}
        ${q.id === "shipping" && !(ctx.ready && ctx.ready.shippo) ? `<p class="wiz-note" style="margin:0;">Labels need a Shippo key. You can add it on a later page. Until then, offer pickup.</p>` : ""}
      </fieldset>`;
    };
    return {
      kicker: qs.length > 1 ? "How you work" : "",
      title: qs.length === 1 ? qs[0].q : "How you work",
      help: qs.length === 1 ? "" : "Answer each one. \"Not sure\" leaves it as it is now.",
      html: qs.length === 1 ? fs(qs[0]).replace(/<legend>[^<]*<\/legend>/, `<legend class="sr-only">${esc(qs[0].q)}</legend>`) : qs.map(fs).join(""),
      collect() {
        for (const q of qs) {
          const sel = document.querySelector(`input[name="gsQ-${q.id}"]:checked`);
          const v = sel ? sel.value : "unsure";
          // A choice question keeps its value ("no" on "pay when you pick up" is a choice, not false).
          a.f[q.id] = q.kind === "choice" ? v : v === "yes" ? true : v === "no" ? false : v;
        }
      },
      wire(root) {
        root.querySelectorAll("fieldset[data-q]").forEach(f => f.addEventListener("change", () => {
          const note = f.querySelector("[data-off-note]"); if (!note) return;
          const sel = f.querySelector("input:checked");
          note.hidden = !(sel && (sel.value === "no" || sel.value === "pickup"));
        }));
      },
    };
  }

  function summaryScreen(ctx) {
    const sum = M().summary(S.answers, S.loaded.live, ctx);
    const li = (sym, word, label) => `<li><span aria-hidden="true">${sym}</span> <span>${esc(label)} <span class="sr-only">(${word})</span></span></li>`;
    return {
      title: "Here's what you'll use",
      help: "This is how your menus will look. Nothing changes until you apply it at the end.",
      html: `<div><strong>What you make:</strong> ${esc(sum.types.join(", ") || "none ticked")}</div>
        <h3 class="admin-h3">Turned on</h3><ul class="gs-sum">${sum.on.map(l => li("✓", "on", l)).join("")}</ul>
        <h3 class="admin-h3">Turned off</h3><ul class="gs-sum">${sum.off.length ? sum.off.map(l => li("○", "off", l)).join("") : "<li>Nothing</li>"}</ul>
        <p class="wiz-note">${esc(M().OFF_NOTE)}</p>`,
    };
  }

  // ---- Step 3: the detail pages ----
  function detailScreen(step, ctx, list) {
    const G = M(), page = G.DETAIL_PAGES.find(p => p.id === step.page) || { id: step.page, what: "", sections: [] };
    const id = step.type ? "pricing:" + step.type : step.page;
    const d = S.answers.d[id] = obj(S.answers.d[id]);
    const body = DETAIL[step.page] ? DETAIL[step.page](d, ctx, step) : { html: "" };
    const keys = G.keysFor(id, ctx);
    const link = page.anchor && /^gs-[A-Za-z]+$/.test(page.anchor)
      ? `<a href="#settings/${esc(page.anchor.slice(3))}" target="_blank" rel="noopener">Open the full settings</a>` : "";
    return {
      title: step.title,
      help: `<strong>What this does:</strong> ${esc(page.what)}${link ? " " + link + "." : ""}`,
      html: body.html + (keys.length ? `<div class="gs-keys">${keys.map(k => keyPanelHtml(k, ctx)).join("")}</div>` : ""),
      collect: body.collect || null,
      check: body.check || null,
      skippable: S.canEdit && body.noSkip !== true,
      wire(root) { if (body.wire) body.wire(root); if (keys.length) wireKeyPanels(root); },
      onNext: body.onNext,
    };
  }
  const DETAIL = {
    cloudflare(d, ctx) {
      return { noSkip: false, html: `<p style="margin:0;font-size:14px;">Do this once. Then the next pages can check each key and save it for you.</p>
        <ol class="gs-list"><li>Click <b>Make the key on Cloudflare</b> below. Cloudflare opens with the permissions filled in.</li>
        <li>At the bottom, click <b>Continue to summary</b>, then <b>Create Token</b>. Copy the key it shows.</li>
        <li>Paste it below and click <b>Check and save</b>.</li></ol>
        <p class="wiz-note" style="margin:0;">No Cloudflare account to connect? Skip this. Each key page then shows how to set the key by hand.</p>` };
    },
    business(d, ctx) {
      const L = M().liveFull(S.loaded.live), b = Object.assign({}, L.business, obj(d.business)), loc = Object.assign({}, L.locale, obj(d.locale));
      return {
        html: `<div class="gs-row">${input("gsBizName", "Business name", b.name, 'maxlength="120" autocomplete="organization"')}${input("gsBizPhone", "Phone <span class=\"wiz-opt\">(optional)</span>", b.phone, 'maxlength="40" type="tel" autocomplete="tel"')}</div>
          <div class="gs-row">${input("gsBizSupport", "Contact email <span class=\"wiz-opt\">(customers write to this)</span>", b.supportEmail, 'type="email" maxlength="200" autocomplete="email"')}
          ${input("gsBizOwner", "Your inbox <span class=\"wiz-opt\">(new orders and alerts come here)</span>", b.ownerEmail, 'type="email" maxlength="200"')}</div>
          <div class="gs-row"><label class="wiz-field" for="gsCountry">Country<select class="wiz-input" id="gsCountry"><option value="US"${loc.country === "US" ? " selected" : ""}>United States</option><option value="GB"${loc.country === "GB" ? " selected" : ""}>United Kingdom (USD)</option><option value="OTHER"${loc.country === "OTHER" ? " selected" : ""}>Other (outside the US)</option></select></label>
          <label class="wiz-field" for="gsTz">Time zone<input class="wiz-input" id="gsTz" value="${esc(loc.timeZone)}" placeholder="${esc(S.loaded.effectiveTimeZone || "America/Chicago")}" maxlength="64" autocomplete="off" spellcheck="false"></label></div>
          <div><button type="button" class="admin-btn admin-btn-secondary" id="gsTzHere">Use this computer's time zone</button> <span class="wiz-note">A name like America/Chicago.</span></div>`,
        collect() {
          d.business = { name: fieldOf("#gsBizName"), phone: fieldOf("#gsBizPhone"), supportEmail: fieldOf("#gsBizSupport"), ownerEmail: fieldOf("#gsBizOwner") };
          d.locale = { country: fieldOf("#gsCountry") || "US", timeZone: fieldOf("#gsTz") };
        },
        check() {
          const re = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
          for (const [k, label] of [["supportEmail", "contact email"], ["ownerEmail", "inbox"]]) if (d.business[k] && !re.test(d.business[k])) return "That doesn't look like an email address: the " + label + ".";
          if (d.locale.timeZone) { try { new Intl.DateTimeFormat("en-US", { timeZone: d.locale.timeZone }); } catch (e) { return "That isn't a time zone this site knows. Use a name like America/Chicago."; } }
          return "";
        },
        wire(root) {
          const b2 = root.querySelector("#gsTzHere");
          if (b2) b2.addEventListener("click", () => { try { root.querySelector("#gsTz").value = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) {} });
        },
      };
    },
    payments(d, ctx) {
      const L = M().liveFull(S.loaded.live), p = Object.assign({}, L.payments, obj(d.payments)), b = Object.assign({}, L.business, obj(d.business));
      const box = (k, label, small) => card("checkbox", "gsPay", k, label, p[k], small);
      const cardWord = ctx.desktop ? "" : ctx.ready.stripe ? `<span class="gs-ok">Ready.</span>` : `Needs a Stripe key. You can add it below.`;
      return {
        html: `<fieldset class="gs-fs"><legend>The ways you take money</legend>
          <div class="wiz-methods">${ctx.desktop ? "" : box("card", "Card", cardWord)}${box("venmo", "Venmo")}${box("zelle", "Zelle")}${box("check", "Check")}</div>
          <p class="wiz-note" style="margin:0;">Pay on pickup, Net 30 and gift cards follow your answers in Step 2.</p></fieldset>
          <div data-pay-field="venmo"${p.venmo ? "" : " hidden"}>${input("gsBizVenmo", "Venmo username", b.venmo, 'maxlength="60" placeholder="@your-shop"')}</div>
          <div data-pay-field="zelle"${p.zelle ? "" : " hidden"}>${input("gsBizZelle", "Zelle email or phone", b.zelle, 'maxlength="120"')}</div>
          <div data-pay-field="check"${p.check ? "" : " hidden"}><label class="wiz-field" for="gsBizMail">Business postal address (checks are mailed here)<textarea class="wiz-input" id="gsBizMail" rows="3" maxlength="300">${esc(b.mailingAddress)}</textarea></label>
            ${input("gsBizLegal", "Make checks out to <span class=\"wiz-opt\">(optional)</span>", b.legalName, 'maxlength="120"')}</div>
          <label class="wiz-field" for="gsBizNote">A note on how to pay <span class="wiz-opt">(optional, shown on invoices)</span><textarea class="wiz-input" id="gsBizNote" rows="2" maxlength="300">${esc(b.paymentNote)}</textarea></label>`,
        collect() {
          const on = new Set([...document.querySelectorAll('input[name="gsPay"]:checked')].map(x => x.value));
          d.payments = {}; for (const k of ["card", "venmo", "zelle", "check"]) if (!(ctx.desktop && k === "card")) d.payments[k] = on.has(k);
          d.business = { venmo: fieldOf("#gsBizVenmo").replace(/^@/, ""), zelle: fieldOf("#gsBizZelle"), mailingAddress: fieldOf("#gsBizMail"), legalName: fieldOf("#gsBizLegal"), paymentNote: fieldOf("#gsBizNote") };
        },
        check() { return d.business.venmo && !/^[A-Za-z0-9_-]+$/.test(d.business.venmo) ? "A Venmo username has only letters, numbers, - and _." : ""; },
        wire(root) {
          root.querySelectorAll('input[name="gsPay"]').forEach(x => x.addEventListener("change", () => {
            const f = root.querySelector(`[data-pay-field="${x.value}"]`); if (f) f.hidden = !x.checked;
          }));
        },
      };
    },
    salesTax(d, ctx) {
      const L = M().liveFull(S.loaded.live), t = Object.assign({}, L.salesTax, obj(d.salesTax));
      const collect = d.collect !== undefined ? d.collect : (t.ratePercent > 0 || t.states.length > 0);
      const us = (obj(obj(S.answers.d.business).locale).country || L.locale.country) === "US";
      const row = (s) => `<div class="gs-key-row" data-tax-row><input class="wiz-input wiz-short" data-tax-state maxlength="2" value="${esc(s.state)}" placeholder="State" aria-label="State (2 letters)" style="max-width:90px;text-transform:uppercase;">
        <input class="wiz-input wiz-short" data-tax-rate type="number" min="0" max="15" step="0.001" value="${esc(s.ratePercent)}" aria-label="Rate %" placeholder="Rate %" style="max-width:110px;"> %
        <button type="button" class="admin-btn admin-btn-secondary" data-tax-remove>Remove</button></div>`;
      return {
        html: `<fieldset class="gs-fs"><legend class="sr-only">Do you collect sales tax?</legend>
          ${card("radio", "gsTaxCollect", "no", "I don't collect sales tax", !collect)}
          ${card("radio", "gsTaxCollect", "yes", "I collect sales tax", collect)}</fieldset>
          <div id="gsTaxFields"${collect ? "" : " hidden"}>
            <div class="gs-row">${input("gsTaxRate", "Rate (%)", t.ratePercent, 'type="number" min="0" max="15" step="0.001"')}
            ${input("gsTaxState", us ? "Home state (2 letters)" : "State or region", t.jurisdiction, us ? 'maxlength="2" style="text-transform:uppercase;"' : 'maxlength="50"')}</div>
            <label class="wiz-field" for="gsTaxMode">Your prices<select class="wiz-input" id="gsTaxMode"><option value="inclusive"${t.taxMode !== "exclusive" ? " selected" : ""}>include sales tax</option><option value="exclusive"${t.taxMode === "exclusive" ? " selected" : ""}>have sales tax added on top</option></select></label>
            ${us ? `<div><strong style="font-size:14px;">Do you collect in other states?</strong> <span class="wiz-note">Add each state and its rate.</span>
              <div id="gsTaxStates">${t.states.map(row).join("")}</div>
              <button type="button" class="admin-btn admin-btn-secondary" id="gsTaxAdd">+ Add a state</button></div>` : ""}
          </div>`,
        collect() {
          const sel = document.querySelector('input[name="gsTaxCollect"]:checked');
          d.collect = !sel || sel.value === "yes";
          const states = [...document.querySelectorAll("[data-tax-row]")].map(r => ({ state: r.querySelector("[data-tax-state]").value.trim().toUpperCase(), ratePercent: num(r.querySelector("[data-tax-rate]").value) }))
            .filter(x => x.state || x.ratePercent !== null);
          d.salesTax = { ratePercent: num(fieldOf("#gsTaxRate")), jurisdiction: fieldOf("#gsTaxState").toUpperCase(), taxMode: fieldOf("#gsTaxMode") === "exclusive" ? "exclusive" : "inclusive", states };
        },
        check() {
          if (!d.collect) return "";
          if (d.salesTax.ratePercent == null) return "Type the sales tax rate, or choose that you don't collect sales tax.";
          const r = Number(d.salesTax.ratePercent);
          if (!(r >= 0 && r <= 15)) return "The tax rate must be between 0% and 15%.";
          if (us && d.salesTax.jurisdiction && !/^[A-Z]{2}$/.test(d.salesTax.jurisdiction)) return "The home state is its 2-letter code, like OH.";
          for (const s of d.salesTax.states) if (!/^[A-Z]{2}$/.test(s.state) || s.ratePercent == null || !(s.ratePercent >= 0 && s.ratePercent <= 15)) return "Each other state needs its 2-letter code and a rate from 0% to 15%.";
          return "";
        },
        wire(root) {
          root.querySelectorAll('input[name="gsTaxCollect"]').forEach(x => x.addEventListener("change", () => { root.querySelector("#gsTaxFields").hidden = x.value !== "yes" || !x.checked; }));
          const add = root.querySelector("#gsTaxAdd");
          if (add) add.addEventListener("click", () => { root.querySelector("#gsTaxStates").insertAdjacentHTML("beforeend", row({ state: "", ratePercent: "" })); });
          const box = root.querySelector("#gsTaxStates");
          if (box) box.addEventListener("click", (e) => { const b = e.target.closest("[data-tax-remove]"); if (b) b.closest("[data-tax-row]").remove(); });
        },
      };
    },
    shipping(d, ctx) {
      const L = M().liveFull(S.loaded.live), s = Object.assign({}, L.shipFrom, obj(d.shipFrom));
      const uk = (obj(obj(S.answers.d.business).locale).country || L.locale.country) === "GB";
      const f = (k, label, extra) => input("gsShip-" + k, label, s[k], extra);
      return {
        html: `${uk ? `<div class="wiz-warn">UK shops can offer pickup and flat-fee delivery. Carrier rates and labels are unavailable.</div>` : ctx.ready.shippo ? `<div class="wiz-ok">Shippo is set up. Rate quotes and labels work.</div>` : `<div class="wiz-warn">Labels need a Shippo key. Until then, offer pickup.</div>`}
          ${f("name", "Name on the label", 'maxlength="100"')}
          ${f("street1", "Street", 'maxlength="120" autocomplete="address-line1"')}
          <div class="gs-row">${f("city", uk ? "Post town" : "City", 'maxlength="80"')}${f("state", uk ? "County (optional)" : "State", 'maxlength="50" style="max-width:120px;"')}${f("zip", uk ? "UK postcode" : "ZIP", 'maxlength="12" style="max-width:140px;"')}</div>
          <div class="gs-row">${f("phone", "Phone", 'type="tel" maxlength="40"')}${f("email", "Email", 'type="email" maxlength="200"')}</div>
          <p class="wiz-note" style="margin:0;">Box sizes for rate quotes are on <a href="#packages" target="_blank" rel="noopener">Package sizes</a>.</p>`,
        collect() { d.shipFrom = {}; for (const k of ["name", "street1", "city", "state", "zip", "phone", "email"]) d.shipFrom[k] = fieldOf("#gsShip-" + k); },
      };
    },
    email(d, ctx) {
      const L = M().liveFull(S.loaded.live), e = Object.assign({}, L.email, obj(d.email));
      const sending = ctx.ready.email ? `<div class="wiz-ok">Emails can go out now.</div>` : `<div class="wiz-warn">No way to send email is set up yet. Order and payment emails won't go out until one is.</div>`;
      return {
        html: `${ctx.desktop ? "" : sending}
          <fieldset class="gs-fs"><legend>Which emails go out</legend>
          ${card("checkbox", "gsEmail", "attachPdf", "Attach a PDF receipt to payment emails", e.attachPdf)}
          ${card("checkbox", "gsEmail", "paymentReceived", "Email the customer a receipt when you record a payment", e.paymentReceived)}
          ${card("checkbox", "gsEmail", "readyForPickup", "Email the customer when an order is ready for pickup", e.readyForPickup)}
          ${card("checkbox", "gsEmail", "shipped", "Email the customer when an order ships", e.shipped)}</fieldset>
          ${ctx.desktop ? `<p class="wiz-note">The desktop program's mailbox is in Global settings → Features.</p>` : `<p class="wiz-note" style="margin:0;">Want to send from your own mailbox instead? Set it in <a href="#settings/email" target="_blank" rel="noopener">Global settings → Email</a>. These questions never ask for a mailbox password.</p>`}`,
        collect() { const on = new Set([...document.querySelectorAll('input[name="gsEmail"]:checked')].map(x => x.value)); d.email = { attachPdf: on.has("attachPdf"), paymentReceived: on.has("paymentReceived"), readyForPickup: on.has("readyForPickup"), shipped: on.has("shipped") }; },
      };
    },
    sitekeys() { return { html: "" }; },
    pricing(d, ctx, step) {
      const t = step.type, L = M().liveFull(S.loaded.live), p = Object.assign({}, L.decoration.pricing[t], obj(d.pricing));
      const fields = ((typeof DECO_FIELDS_ !== "undefined" && DECO_FIELDS_[t]) || []).filter(f => f.k !== "costCents" || ctx.costsView);
      const fid = (k) => "gsPrice-" + k;
      const html = fields.map(f => {
        if (f.kind === "bool") return card("checkbox", "gsPriceBool", f.k, esc(f.label), !!p[f.k]);
        const v = f.kind === "money" ? dollars(p[f.k] || 0) : String(p[f.k] != null ? p[f.k] : (f.min || 0));
        return `<label class="wiz-field" for="${fid(f.k)}">${esc(f.label)}<input class="wiz-input wiz-short" id="${fid(f.k)}" type="number" min="${f.min != null ? f.min : 0}"${f.max != null ? ` max="${f.max}"` : ""} step="${f.kind === "money" ? "0.01" : "1"}" value="${esc(v)}"></label>`;
      }).join("");
      return {
        html: `<p style="margin:0;font-size:14px;">${esc(t === "embroidery" ? "Stitch pricing works out a price from a design's stitch count: stitches times the price per 1,000, never less than the minimum." :
          t === "screenprint" ? "A job costs colours times the colour price for each location, plus a setup fee for every screen." :
            "A job costs the price per location, plus one setup fee.")} Leave a price at 0 if you don't use it.</p><div class="gs-row">${html}</div>`,
        collect() {
          const out = {};
          for (const f of fields) {
            if (f.kind === "bool") { out[f.k] = !!document.querySelector(`input[name="gsPriceBool"][value="${f.k}"]:checked`); continue; }
            const raw = fieldOf("#" + fid(f.k));
            out[f.k] = f.kind === "money" ? toCents(raw || "0") : Number(raw || 0);
          }
          d.pricing = out;
        },
        check() {
          for (const f of fields) {
            const v = d.pricing[f.k];
            if (f.kind === "money" && !(Number.isInteger(v) && v >= 0 && v <= 100000000)) return f.label.replace(/ \(\$\)$/, "") + ": type an amount in dollars, like 4.50.";
            if (f.kind === "int" && !(Number.isInteger(v) && v >= (f.min || 0) && (f.max == null || v <= f.max))) return f.label + ": a whole number" + (f.max != null ? " from " + (f.min || 0) + " to " + f.max : "") + ".";
          }
          return "";
        },
      };
    },
    machines(d, ctx) {
      const L = M().liveFull(S.loaded.live);
      const rows = Array.isArray(d.machines) ? d.machines : [];
      const row = (m) => `<div class="gs-mini" data-mrow="${esc(m.cid)}">
          <label class="wiz-field">Name<input class="wiz-input" data-m="name" value="${esc(m.name)}" maxlength="60"></label>
          <label class="wiz-field">Heads<input class="wiz-input" data-m="heads" type="number" min="1" max="50" step="1" value="${esc(m.heads == null || m.heads === "" ? 1 : m.heads)}"></label>
          <label class="wiz-field">Stitches a minute<input class="wiz-input" data-m="spm" type="number" min="50" max="3000" step="1" value="${esc(m.stitchesPerMinute != null ? m.stitchesPerMinute : "")}" placeholder="700"></label>
          ${S.created[m.cid] != null ? `<span class="wiz-note">Added</span>` : `<button type="button" class="admin-btn admin-btn-secondary" data-mremove>Remove</button>`}</div>`;
      return {
        html: `${L.machines.length ? `<div><strong style="font-size:14px;">Your machines now:</strong> ${esc(L.machines.map(m => m.name).join(", "))}</div>` : `<div class="wiz-note">You have no machines yet.</div>`}
          <div id="gsMachines">${rows.map(row).join("")}</div>
          <div><button type="button" class="admin-btn admin-btn-secondary" id="gsMachineAdd">+ Add a machine</button></div>
          <p class="wiz-note" style="margin:0;">Machines are added when you apply. Needles, hoops and the rest are on the <a href="#machines" target="_blank" rel="noopener">Machines</a> page.</p>`,
        collect() {
          // Heads left empty is 1; anything typed (0 included) is kept as typed, for check() to refuse.
          const headsOf = (v) => (String(v).trim() === "" ? 1 : Number(v));
          d.machines = [...document.querySelectorAll("[data-mrow]")].map(r => {
            const old = rows.find(m => m.cid === r.dataset.mrow) || {};
            const spm = r.querySelector('[data-m="spm"]').value.trim();
            return Object.assign({}, old, { cid: r.dataset.mrow, name: r.querySelector('[data-m="name"]').value.trim(), heads: headsOf(r.querySelector('[data-m="heads"]').value),
              stitchesPerMinute: spm === "" ? null : Number(spm), needleCount: old.needleCount || 15 });
          }).filter(m => m.name || S.created[m.cid] != null);
        },
        check() {
          for (const m of d.machines) {
            if (!(Number.isInteger(m.heads) && m.heads >= 1 && m.heads <= 50)) return m.name + ": heads is a whole number from 1 to 50.";
            if (m.stitchesPerMinute !== null && !(Number.isInteger(m.stitchesPerMinute) && m.stitchesPerMinute >= 50 && m.stitchesPerMinute <= 3000)) return m.name + ": stitches a minute is a whole number from 50 to 3,000.";
          }
          return "";
        },
        wire(root) {
          root.querySelector("#gsMachineAdd").addEventListener("click", () => {
            const box = root.querySelector("#gsMachines");
            box.insertAdjacentHTML("beforeend", row({ cid: newCid("m"), name: "", heads: 1, stitchesPerMinute: null }));
            const last = box.lastElementChild && box.lastElementChild.querySelector('[data-m="name"]'); if (last) last.focus();
          });
          root.querySelector("#gsMachines").addEventListener("click", (e) => { const b = e.target.closest("[data-mremove]"); if (b) b.closest("[data-mrow]").remove(); });
        },
      };
    },
    capacity(d, ctx) {
      const L = M().liveFull(S.loaded.live), c = Object.assign({}, L.capacity, obj(d.capacity));
      const tm = Object.assign({}, L.capacity.typeMinutes, obj(c.typeMinutes));
      const types = M().TYPE_KEYS.filter(k => S.answers.types.includes(k));
      const DAYS = [["mon", "Mon"], ["tue", "Tue"], ["wed", "Wed"], ["thu", "Thu"], ["fri", "Fri"], ["sat", "Sat"], ["sun", "Sun"]];
      const ship = Array.isArray(c.shipDays) ? c.shipDays : ["mon", "tue", "wed", "thu", "fri"];
      const res = Array.isArray(d.resources) ? d.resources : [];
      const rrow = (r) => {
        const wk = obj(r.week), days = DAYS.filter(([k]) => Number(wk[k]) > 0).map(([k]) => k);
        const hours = r.hours != null ? r.hours : days.length ? Math.round((Math.max(...DAYS.map(([k]) => Number(wk[k]) || 0)) / 60) * 10) / 10 : 8;
        return `<div class="gs-key" data-rrow="${esc(r.cid)}">
          <div class="gs-mini" style="grid-template-columns:1fr 130px 110px auto;">
            <label class="wiz-field">Name<input class="wiz-input" data-r="name" value="${esc(r.name)}" maxlength="60"></label>
            <label class="wiz-field">Is a<select class="wiz-input" data-r="kind"><option value="person"${r.kind !== "machine" ? " selected" : ""}>Person</option><option value="machine"${r.kind === "machine" ? " selected" : ""}>Machine</option></select></label>
            <label class="wiz-field">Hours a day<input class="wiz-input" data-r="hours" type="number" min="0" max="24" step="0.5" value="${esc(hours)}"></label>
            ${S.created[r.cid] != null ? `<span class="wiz-note">Added</span>` : `<button type="button" class="admin-btn admin-btn-secondary" data-rremove>Remove</button>`}</div>
          <div class="wiz-chips" role="group" aria-label="Days worked">${DAYS.map(([k, l]) => `<label class="wiz-chip"><input type="checkbox" data-rday value="${k}"${(days.length ? days : ship).includes(k) ? " checked" : ""}> ${l}</label>`).join("")}</div></div>`;
      };
      return {
        html: `<div class="gs-row"><label class="wiz-field" for="gsCapChunk">Round each job up to<select class="wiz-input wiz-short" id="gsCapChunk">${[10, 15, 20].map(n => `<option value="${n}"${Number(c.chunkMinutes) === n ? " selected" : ""}>${n} minutes</option>`).join("")}</select></label>
          ${input("gsCapLead", "Days to get blanks in", c.blankLeadDays, 'type="number" min="0" max="60" step="1" style="max-width:120px;"')}</div>
          <table class="wiz-grid" style="font-size:14px;"><thead><tr><th>Type</th><th>Set-up minutes <small>per job</small></th><th>Minutes <small>per piece</small></th></tr></thead><tbody>
          ${types.map(t => `<tr data-tm="${t}"><td>${esc(M().typeLabel(t))}</td><td><input class="wiz-input wiz-short" data-tm-setup type="number" min="0" max="600" step="1" value="${esc(obj(tm[t]).setup)}" aria-label="${esc(M().typeLabel(t))} set-up minutes"></td>
            <td><input class="wiz-input wiz-short" data-tm-piece type="number" min="0" max="120" step="0.1" value="${esc(obj(tm[t]).perPiece)}" aria-label="${esc(M().typeLabel(t))} minutes per piece"></td></tr>`).join("")}</tbody></table>
          <fieldset class="gs-fs"><legend style="font-size:15px;">Days you ship</legend><div class="wiz-chips">${DAYS.map(([k, l]) => `<label class="wiz-chip"><input type="checkbox" name="gsShipDay" value="${k}"${ship.includes(k) ? " checked" : ""}> ${l}</label>`).join("")}</div></fieldset>
          <h3 class="admin-h3">Usual hours for each person and machine</h3>
          ${L.capacityResources.length ? `<div class="wiz-note">On the calendar now: ${esc(L.capacityResources.map(r => r.name).join(", "))}.</div>` : ""}
          <div id="gsRes" style="display:flex;flex-direction:column;gap:8px;">${res.map(rrow).join("")}</div>
          <div><button type="button" class="admin-btn admin-btn-secondary" id="gsResAdd">+ Add a person or machine</button></div>`,
        collect() {
          const typeMinutes = {};
          document.querySelectorAll("[data-tm]").forEach(r => { typeMinutes[r.dataset.tm] = { setup: Number(r.querySelector("[data-tm-setup]").value) || 0, perPiece: Number(r.querySelector("[data-tm-piece]").value) || 0 }; });
          const lead = num(fieldOf("#gsCapLead"));
          d.capacity = { chunkMinutes: Number(fieldOf("#gsCapChunk")) || 15, typeMinutes, shipDays: [...document.querySelectorAll('input[name="gsShipDay"]:checked')].map(x => x.value),
            blankLeadDays: lead === null ? c.blankLeadDays : lead };
          d.resources = [...document.querySelectorAll("[data-rrow]")].map(r => {
            const old = res.find(x => x.cid === r.dataset.rrow) || {}, hours = Number(r.querySelector('[data-r="hours"]').value) || 0;
            const days = new Set([...r.querySelectorAll("[data-rday]:checked")].map(x => x.value)), week = {};
            for (const [k] of DAYS) week[k] = days.has(k) ? Math.round(hours * 60) : 0;
            return Object.assign({}, old, { cid: r.dataset.rrow, name: r.querySelector('[data-r="name"]').value.trim(), kind: r.querySelector('[data-r="kind"]').value, week, hours,
              decorationTypes: r.querySelector('[data-r="kind"]').value === "machine" ? (old.decorationTypes || types) : undefined });
          }).filter(r => r.name || S.created[r.cid] != null);
        },
        check() {
          if (!d.capacity.shipDays.length) return "Tick at least one day you ship.";
          if (!(Number.isInteger(d.capacity.blankLeadDays) && d.capacity.blankLeadDays >= 0 && d.capacity.blankLeadDays <= 60)) return "Days to get blanks in is a whole number from 0 to 60.";
          for (const r of d.resources) if (!(r.hours >= 0 && r.hours <= 24)) return r.name + ": hours a day is 0 to 24.";
          return "";
        },
        wire(root) {
          root.querySelector("#gsResAdd").addEventListener("click", () => {
            root.querySelector("#gsRes").insertAdjacentHTML("beforeend", rrow({ cid: newCid("r"), name: "", kind: "person", hours: 8, week: {} }));
            const last = root.querySelector("#gsRes").lastElementChild.querySelector('[data-r="name"]'); if (last) last.focus();
          });
          root.querySelector("#gsRes").addEventListener("click", (e) => { const b = e.target.closest("[data-rremove]"); if (b) b.closest("[data-rrow]").remove(); });
        },
      };
    },
    supplies(d, ctx) {
      const L = M().liveFull(S.loaded.live), have = new Set(L.supplies.map(s => String(s.name || "").trim().toLowerCase()));
      const list = M().startersFor(S.answers.types);
      const picked = Array.isArray(d.picked) ? d.picked : [];
      return {
        html: list.length ? `<fieldset class="gs-fs"><legend class="sr-only">Supplies to count</legend><div class="gs-cards">${list.map(s => have.has(s.name.toLowerCase())
          ? `<div class="wiz-choice"><span aria-hidden="true">✓</span> <span>${esc(s.name)}<small>Already on your Supplies page.</small></span></div>`
          : card("checkbox", "gsSupply", s.id, esc(s.name), picked.includes(s.id) || S.created["s:" + s.id] != null, "Counted in " + esc(s.unit) + "s")).join("")}</div></fieldset>
          <p class="wiz-note" style="margin:0;">Each one starts at 0. Set how much each piece uses on the <a href="#supplies" target="_blank" rel="noopener">Supplies</a> page.</p>` : `<div class="wiz-note">No starter supplies for the types you ticked. Add your own on the Supplies page.</div>`,
        collect() { d.picked = [...document.querySelectorAll('input[name="gsSupply"]:checked')].map(x => x.value); },
      };
    },
    timeClock(d, ctx) {
      return { noSkip: true, html: `<ul class="gs-list"><li>Staff press <b>Clock in</b> in the menu bar when they start, and <b>Clock out</b> when they stop.</li>
        <li>Time on each job comes from the Run order: Start, then Mark made.</li>
        <li>Fix a missed clock-out on the <a href="#timesheets" target="_blank" rel="noopener">Timesheets</a> page.</li></ul>
        ${ctx.costsView ? `<p style="margin:0;font-size:14px;">Labour counts in profit per job once each person has an hourly rate. Set it on the <a href="#users" target="_blank" rel="noopener">Users</a> page.</p>` : ""}` };
    },
    books(d, ctx) {
      const L = M().liveFull(S.loaded.live), sd = (obj(d.accounting).saleDate || L.accounting.saleDate);
      return {
        html: `<fieldset class="gs-fs"><legend class="sr-only">When a sale counts</legend>
          ${card("radio", "gsSaleDate", "shipped", "When it ships, or is picked up", sd !== "placed", "The usual rule. Until then, blanks used on it still count as stock.")}
          ${card("radio", "gsSaleDate", "placed", "When the order is placed", sd === "placed", "Simpler, but a month can look better than it was.")}</fieldset>
          <p class="wiz-note" style="margin:0;">You start with five accounts and the usual expense categories. See them on <a href="#money" target="_blank" rel="noopener">Accounts and money</a> and <a href="#expenses" target="_blank" rel="noopener">Expenses</a>. What your time and equipment cost is on <a href="#shoprate" target="_blank" rel="noopener">Shop rate</a>.</p>`,
        collect() { const s = document.querySelector('input[name="gsSaleDate"]:checked'); d.accounting = { saleDate: s && s.value === "placed" ? "placed" : "shipped" }; },
      };
    },
    fees(d, ctx) {
      const L = M().liveFull(S.loaded.live), p = Object.assign({}, L.pricing, obj(d.pricing));
      const n = (id, label, v, extra) => input(id, label, v == null ? "" : v, 'type="number" min="0" step="0.01" ' + (extra || ""));
      return {
        html: `<div class="gs-row">${n("gsFeePct", "Card fee (%)", p.cardPct, 'max="20"')}${n("gsFeeFixed", "Card fee per payment ($)", p.cardFixed)}${n("gsFeeSupplies", "Shop supplies per piece ($)", p.supplies)}</div>
          <div class="gs-row">${n("gsTargetHourly", "Target per hour ($) <span class=\"wiz-opt\">(optional)</span>", p.targetHourly, 'placeholder="none"')}${n("gsTargetIncome", "Target per year ($) <span class=\"wiz-opt\">(optional)</span>", p.targetIncome, 'placeholder="none"')}</div>`,
        collect() { d.pricing = { cardPct: fieldOf("#gsFeePct"), cardFixed: fieldOf("#gsFeeFixed"), supplies: fieldOf("#gsFeeSupplies"), targetHourly: fieldOf("#gsTargetHourly"), targetIncome: fieldOf("#gsTargetIncome") }; },
        check() {
          const pct = Number(d.pricing.cardPct);
          if (d.pricing.cardPct === "" || !(pct >= 0 && pct <= 20)) return "The card fee is a percent from 0 to 20.";
          for (const k of ["cardFixed", "supplies", "targetHourly", "targetIncome"]) if (d.pricing[k] !== "" && !(Number(d.pricing[k]) >= 0)) return "Amounts are dollars, 0 or more.";
          return "";
        },
      };
    },
    extras(d, ctx) {
      const G = M(), L = G.liveFull(S.loaded.live), parts = G.extrasParts(S.answers, S.loaded.live, ctx);
      const rush = Object.assign({}, L.rush, obj(d.rush)), rule = Object.assign({}, L.rush.rule, obj(obj(d.rush).rule));
      if (rule.mode === "off") rule.mode = "fixed";
      const dr = Object.assign({}, L.discountRules, obj(d.discountRules)), gc = Object.assign({}, L.giftCards, obj(d.giftCards)), tm = Object.assign({}, L.terms, obj(d.terms)), dg = Object.assign({}, L.digital, obj(d.digital));
      const waiver = obj(d.features).ownGarmentsWaiver != null ? obj(d.features).ownGarmentsWaiver : (typeof L.features.ownGarmentsWaiver === "string" ? L.features.ownGarmentsWaiver : "");
      const sec = (title, html) => `<fieldset class="gs-fs"><legend>${esc(title)}</legend>${html}</fieldset>`;
      const out = [];
      if (parts.includes("rush")) out.push(sec("Rush fee", (typeof rushRuleFieldsHtml_ === "function" ? rushRuleFieldsHtml_("gsRush", rule, { allowOff: false }) : "") +
        card("checkbox", "gsRushTaxable", "1", "The rush fee is taxed like the items", rush.taxable)));
      if (parts.includes("discountRules")) out.push(sec("Discount codes", card("checkbox", "gsDiscMultiple", "1", "More than one code can be used on an order", dr.multiple)));
      if (parts.includes("giftCards")) out.push(sec("Gift cards", card("checkbox", "gsGiftSell", "1", "Customers can buy gift cards on your shop", gc.sellOnline, "Paid by card. Needs card payments with a Stripe key.") +
        input("gsGiftAmounts", "Amounts offered ($, up to 6, with commas)", (gc.amounts || []).map(c => Number(c) % 100 ? dollars(c) : String(Number(c) / 100)).join(", "), 'placeholder="25, 50, 100"')));
      if (parts.includes("terms")) out.push(sec("Net 30 terms", `<div class="gs-row">${input("gsTermsDays", "Days to pay", tm.defaultDays, 'type="number" min="1" max="365" step="1" style="max-width:120px;"')}
        <label class="wiz-field" for="gsTermsStarts">The days start at<select class="wiz-input" id="gsTermsStarts">${[["invoice", "the invoice"], ["order", "the order"], ["completed", "the order being done"]].map(([v, l]) => `<option value="${v}"${tm.startsAt === v ? " selected" : ""}>${l}</option>`).join("")}</select></label></div>`));
      if (parts.includes("digital")) out.push(sec("Downloads", `<div class="gs-row">${input("gsDigDays", "The link works for (days)", dg.days == null ? "" : dg.days, 'type="number" min="1" max="3650" placeholder="no limit"')}
        ${input("gsDigDownloads", "Downloads allowed", dg.downloads == null ? "" : dg.downloads, 'type="number" min="1" max="100" placeholder="no limit"')}</div>
        ${card("checkbox", "gsDigEmail", "1", "Email the download link", dg.email !== false)}`));
      if (parts.includes("waiver")) out.push(sec("Customer garments", `<label class="wiz-field" for="gsWaiver">The line on the waiver slip <span class="wiz-opt">(blank uses the usual sentence)</span><textarea class="wiz-input" id="gsWaiver" rows="3" maxlength="500">${esc(waiver)}</textarea></label>`));
      return {
        html: out.join(""),
        collect() {
          if (parts.includes("rush") && document.getElementById("gsRushMode")) {
            const r = typeof readRushRule_ === "function" ? readRushRule_("gsRush") : { rule };
            d.rush = { rule: r.rule || rule, taxable: checkedOf('input[name="gsRushTaxable"]') };
            d._rushError = r.error || "";
          }
          if (parts.includes("discountRules")) d.discountRules = { multiple: checkedOf('input[name="gsDiscMultiple"]') };
          if (parts.includes("giftCards")) {
            const amounts = fieldOf("#gsGiftAmounts").split(/[,\s]+/).filter(Boolean).map(toCents);
            d.giftCards = { sellOnline: checkedOf('input[name="gsGiftSell"]'), amounts: [...new Set(amounts)].sort((x, y) => x - y) };
          }
          if (parts.includes("terms")) d.terms = { defaultDays: Number(fieldOf("#gsTermsDays")), startsAt: fieldOf("#gsTermsStarts") || "invoice" };
          if (parts.includes("digital")) { const dd = num(fieldOf("#gsDigDays")), dn = num(fieldOf("#gsDigDownloads")); d.digital = { days: dd, downloads: dn, email: checkedOf('input[name="gsDigEmail"]') }; }
          if (parts.includes("waiver")) d.features = { ownGarmentsWaiver: fieldOf("#gsWaiver") };
        },
        check() {
          if (d._rushError) return "Rush fee: " + d._rushError;
          if (d.giftCards && (!d.giftCards.amounts.length || d.giftCards.amounts.length > 6 || d.giftCards.amounts.some(c => !(c >= 100 && c <= 1000000)))) return "Gift cards: enter 1 to 6 amounts, each from $1 to $10,000, like 25, 50, 100.";
          if (d.terms && !(Number.isInteger(d.terms.defaultDays) && d.terms.defaultDays >= 1 && d.terms.defaultDays <= 365)) return "Net 30: the days to pay is a whole number from 1 to 365.";
          return "";
        },
        wire() { if (parts.includes("rush") && typeof wireRushRule_ === "function") wireRushRule_("gsRush"); },
      };
    },
    team(d, ctx) {
      return { noSkip: true, html: `<ul class="gs-list"><li><b>Admin</b> can do everything, including settings and users.</li><li><b>Manager</b> runs the shop day to day.</li>
        <li><b>Back office</b> handles money, orders and customers.</li><li><b>Production</b> makes the orders on the Run order.</li></ul>
        ${adminCanOpen_("users") ? `<div><a class="admin-btn admin-btn-secondary" href="#users" target="_blank" rel="noopener">Open the Users page</a></div>
        <p class="wiz-note" style="margin:0;">A new person's first password is shown once on the Users page.</p>` : ""}` };
    },
    firstShop() {
      return { noSkip: true, html: `<p style="margin:0;font-size:15px;">After you apply, press Make your first shop to open Shop setup. It walks you through your first shop page: its name, what you decorate, delivery, payment and its products.</p>` };
    },
  };
  let cidSeq = 0;
  function newCid(prefix) { cidSeq++; return prefix + Date.now().toString(36).slice(-5) + cidSeq; }

  // ---- Service key panels (cloud only): the key's state, a box to paste a new one, the password asked again ----
  const KEY_TEXT = {
    cloudflare: { title: "Your Cloudflare key", what: "This key can edit Workers and secrets, routes, DNS, R2 storage, Turnstile and D1 databases, and read domain details. Review the account and zones before granting access.", input: "The key from Cloudflare", button: "Check and save" },
    stripe: { title: "Card payments (Stripe)", what: "Paste your Stripe secret key. It starts sk_test_ or sk_live_. We check it with Stripe and set up Stripe's messages to this site for you.", input: "sk_live_… or sk_test_…", button: "Check and save" },
    shippo: { title: "Shipping labels (Shippo)", what: "Paste your Shippo API key. We check it with Shippo.", input: "shippo_live_… or shippo_test_…", button: "Check and save" },
    resend: { title: "Sending email (Resend)", what: "Paste your Resend API key. We check it and say whether your sending domain is verified.", input: "re_…", button: "Check and save" },
    mailboxKey: { title: "Your own mailbox's lock key", what: "Your own mailbox's password is kept locked with a key on the server. Make that key here once, then set the mailbox in Global settings → Email.", button: "Make the key" },
    turnstile: { title: "Bot check (Turnstile)", what: "Keeps spam out of your shop's checkout. We make it on Cloudflare for you, or you can paste its two keys.", button: "Make it for me" },
    r2: { title: "File storage (R2)", what: "Keeps product pictures and design files. We make the storage on Cloudflare for you.", button: "Make the storage" },
  };
  // The keys a panel can remove (the server deletes their Worker secrets). File storage and the mailbox key have none.
  const REMOVABLE = ["stripe", "shippo", "resend", "turnstile", "cloudflare"];
  const REMOVE_TEXT = {
    stripe: "Card payments stop: the shop can't take cards until a key is saved again. Stripe's webhook for this site is removed too.",
    shippo: "Shipping labels and live rates stop until a key is saved again.",
    resend: "Email stops sending through Resend until a key is saved again.",
    turnstile: "The bot check on your shop's checkout is switched off.",
    cloudflare: "This site can't save or remove your other keys any more, or set up the bot check and file storage, until the key is saved again.",
  };
  const MANUAL = "Set it by hand with npm run setup, or in Cloudflare's dashboard under the Worker's Variables and Secrets. See docs/accounts-and-keys.md.";
  function keyPanelHtml(service, ctx) {
    const t = KEY_TEXT[service] || { title: service, what: "" }, k = obj(S.keys[service]);
    const full = adminCan_(FN, "full");
    const state = k.set
      ? `<span class="gs-ok">Set.</span>${k.mode ? ` ${k.mode === "live" ? "Live" : "Test"} mode.` : ""}${k.last4 ? ` Ends …${esc(k.last4)}.` : ""}${k.ready === false ? " Not working yet." : ""}`
      : `Not set.`;
    const needsCf = k.needs ? k.needs === "cloudflare" : (service !== "cloudflare" && !ctx.cloudflare);
    let body;
    if (!full) body = `<p class="wiz-note" style="margin:0;">Only an admin can set keys.</p>`;
    else if (needsCf) body = `<p class="wiz-note" style="margin:0;">Connect Cloudflare to do this here. <a href="#getstarted/d:cloudflare" data-gs-go="d:cloudflare">Connect Cloudflare</a>. Or: ${esc(MANUAL)}</p>`;
    else if (k.needs === "domain") body = `<p class="wiz-note" style="margin:0;">This needs your site's own domain first. Connect it in <a href="#settings" target="_blank" rel="noopener">Global settings → Your domain</a>, then come back.</p>`;
    else if (service === "mailboxKey") body = k.set ? `<p class="wiz-note" style="margin:0;">The key is made. It is never replaced here: a new one would lock the saved mailbox password away.</p>`
      : `<div class="gs-key-row"><button type="button" class="admin-btn" data-key-save>${t.button}</button></div>`;
    else if (service === "r2") body = `<div class="gs-key-row"><button type="button" class="admin-btn" data-key-save>${k.set ? "Check the storage again" : t.button}</button></div>`;
    else if (service === "turnstile") body = `<div class="gs-key-row"><button type="button" class="admin-btn" data-key-save>${k.set ? "Make a new one" : t.button}</button></div>
      <details><summary class="wiz-note" style="cursor:pointer;">Or paste the two keys</summary><div class="gs-key-row" style="margin-top:6px;">
        <input class="wiz-input" data-key-site autocomplete="off" spellcheck="false" placeholder="Site key" aria-label="Turnstile site key">
        <input class="wiz-input" type="password" data-key-input autocomplete="off" spellcheck="false" placeholder="Secret key" aria-label="Turnstile secret key">
        <button type="button" class="admin-btn admin-btn-secondary" data-key-save data-key-paste>Save the two keys</button></div></details>`;
    else body = `<div class="gs-key-row"><input class="wiz-input" type="password" data-key-input autocomplete="off" spellcheck="false" placeholder="${esc(t.input || "")}" aria-label="${esc(t.title)}">
      <button type="button" class="admin-btn" data-key-save>${k.set ? "Replace" : t.button}</button></div>
      ${service === "resend" ? `<label class="wiz-field" style="font-weight:400;">Send from <span class="wiz-opt">(optional, an address on your verified domain)</span><input class="wiz-input" type="email" data-key-from maxlength="200" placeholder="orders@your-domain.com"></label>` : ""}
      ${service === "cloudflare" ? `<div><a class="admin-btn admin-btn-secondary" id="gsCfLink" href="${esc(/^https:\/\/dash\.cloudflare\.com\//.test(tokenLink) ? tokenLink : "https://dash.cloudflare.com/profile/api-tokens")}" target="_blank" rel="noopener">Make the key on Cloudflare</a></div>` : ""}
      ${service === "stripe" && k.set && k.mode === "test" ? `<p class="wiz-note" style="margin:0;">You're using test keys: no real money moves. When you're ready, <button type="button" class="admin-btn admin-btn-secondary" data-key-live>Switch to live keys</button></p>` : ""}`;
    const remove = full && k.set && !needsCf && REMOVABLE.includes(service)
      ? `<div class="gs-key-row"><button type="button" class="admin-btn admin-btn-secondary" data-key-remove>Remove</button></div>` : "";
    return `<section class="gs-key" data-service="${esc(service)}" aria-label="${esc(t.title)}">
      <h3>${esc(t.title)}</h3><div class="gs-key-state" data-key-state>${state}</div>
      <p class="wiz-note" style="margin:0;">${esc(t.what)}</p>${body}${remove}
      <div class="wiz-err" data-key-msg role="status" style="min-height:0;margin:0;"></div></section>`;
  }
  function wireKeyPanels(root) {
    root.querySelectorAll(".gs-key[data-service]").forEach(panel => {
      const service = panel.dataset.service;
      panel.querySelectorAll("[data-key-save]").forEach(btn => btn.addEventListener("click", () => saveKey(panel, service, btn)));
      const rm = panel.querySelector("[data-key-remove]");
      if (rm) rm.addEventListener("click", () => removeKey(panel, service, rm));
      const live = panel.querySelector("[data-key-live]");
      if (live) live.addEventListener("click", () => { const i = panel.querySelector("[data-key-input]"); if (i) { i.placeholder = "sk_live_…"; i.focus(); } });
      const go = panel.querySelector("[data-gs-go]");
      if (go) go.addEventListener("click", (e) => { e.preventDefault(); collectNow(); S.step = go.dataset.gsGo; saveDraft().then(draw); });
    });
  }
  // The password, asked again before a key is saved, replaced or removed (never kept).
  function askPassword(removing) {
    return new Promise((resolve) => {
      const { ov, close } = inventoryModal_("Type your password", `<form id="gsPwForm" class="gs-pw" autocomplete="off">
          <p style="margin:0 0 8px;font-size:14px;">To ${removing ? "remove" : "save"} a key, type your own password again. You stay signed in either way.</p>
          <label class="wiz-field" for="gsPw">Password<input class="wiz-input" type="password" id="gsPw" autocomplete="current-password"></label>
          <div class="wiz-nav" style="border:none;padding-top:8px;"><button type="button" class="admin-btn admin-btn-secondary" id="gsPwCancel">Cancel</button><button type="submit" class="admin-btn">${removing ? "Remove the key" : "Save the key"}</button></div>
        </form>`, 420, { onClose: () => resolve("") });
      let done = false;
      const finish = (v) => { if (done) return; done = true; close(); resolve(v); };
      ov.querySelector("#gsPwCancel").addEventListener("click", () => finish(""));
      ov.querySelector("#gsPwForm").addEventListener("submit", (e) => { e.preventDefault(); finish(ov.querySelector("#gsPw").value); });
      const f = ov.querySelector("#gsPw"); if (f) f.focus();
    });
  }
  // saveServiceKey is sent once, as it is (never repeated after a sign-in: it carries the key and the password). Its
  // service's key goes in `serviceKey` (orders.js reads body.serviceKey); `key` stays the sign-in, as on every other
  // call, and the server refuses a key from anything but a signed-in user's own account. A call with no key to paste (R2,
  // the mailbox key, a bot check made for you) sends no serviceKey. A wrong password answers 401 with code
  // "wrong_password": that is said on the panel, and the session goes on. Any other 401 is a session that ended.
  async function postKey(body) {
    if (!adminKey) return { ok: false, data: { message: "Your session ended. Sign in again, then save the key." } };
    try {
      const r = await fetch("/api/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(Object.assign({}, body, { key: adminKey })) });
      const data = await r.json().catch(() => ({ status: "error", message: "Server error (" + r.status + ")" }));
      if (r.status === 401 && data.code !== "wrong_password") { adminSessionEnded_(r); return { ok: false, data: { message: "Your session ended. Sign in again, then save the key." } }; }
      if (data.code === "wrong_password") return { ok: false, data: { message: "That password isn't right. Try again." } };
      return { ok: r.ok && data.status !== "error", data };
    } catch (e) { return { ok: false, data: { message: "Couldn't reach the server. Try again." } }; }
  }
  // The keys are read again some seconds after one is saved or removed, and the page drawn from them. What the other keys'
  // panels say, and what is typed in them, stays; `show` writes this one's answer into its new panel.
  const keyPanel = (service, was) => document.querySelector(`.gs-key[data-service="${service}"]`) || was;
  // A key being checked or removed: its button is off and says so, in the panel drawn meanwhile too.
  const keysBusy = new Map();   // service → { at: which button, text }
  const keyButton = (service, at) => { const p = keyPanel(service); return p ? p.querySelectorAll("button")[at] : null; };
  const showKeyBusy = (service) => { const x = keysBusy.get(service), b = x && keyButton(service, x.at); if (b) { b.disabled = true; b.textContent = x.text; } };
  function keyBusy(service, panel, btn, text) {
    const at = [...panel.querySelectorAll("button")].indexOf(btn), label = btn.textContent;
    keysBusy.set(service, { at, text }); btn.disabled = true; btn.textContent = text;
    return () => { keysBusy.delete(service); for (const b of [btn, keyButton(service, at)]) if (b) { b.disabled = false; b.textContent = label; } };
  }
  function redrawKeys(service, show) {
    const BOXES = "input, select, textarea", kept = [...document.querySelectorAll(".gs-key[data-service]")].map(p => {
      const m = p.querySelector("[data-key-msg]");
      return { service: p.dataset.service, cls: m ? m.className : "", html: m ? m.innerHTML : "", typed: p.dataset.service === service ? [] : [...p.querySelectorAll(BOXES)].map(x => x.type === "checkbox" ? x.checked : x.value) };
    });
    const at = document.activeElement, atPanel = at && at.closest ? at.closest(".gs-key[data-service]") : null, atBox = atPanel ? [...atPanel.querySelectorAll(BOXES)].indexOf(at) : -1;
    collectNow(); draw();
    for (const k of kept) {
      const p = keyPanel(k.service), m = p && p.querySelector("[data-key-msg]");
      if (!p || k.service === service) continue;
      if (m && k.html) { m.className = k.cls; m.innerHTML = k.html; }
      const now = [...p.querySelectorAll(BOXES)];
      if (keysBusy.has(k.service)) { showKeyBusy(k.service); continue; }   // still being checked: the key that was sent isn't put back in the box
      if (now.length === k.typed.length) now.forEach((x, i) => { if (x.type === "checkbox") x.checked = k.typed[i]; else if (x.value !== k.typed[i]) x.value = k.typed[i]; });
    }
    const p = keyPanel(service), m = p && p.querySelector("[data-key-msg]");
    if (m) show(m);
    if (atBox >= 0) { const q = keyPanel(atPanel.dataset.service), x = q && q.querySelectorAll(BOXES)[atBox]; if (x) x.focus(); }
  }
  async function saveKey(panel, service, btn) {
    const msg = panel.querySelector("[data-key-msg]"), keyBox = panel.querySelector("[data-key-input]"), siteBox = panel.querySelector("[data-key-site]");
    msg.className = "wiz-err"; msg.textContent = "";
    const paste = btn.hasAttribute("data-key-paste");
    const needsKey = !(service === "mailboxKey" || service === "r2" || (service === "turnstile" && !paste));
    const key = needsKey && keyBox ? keyBox.value.trim() : "";
    const siteKey = paste && siteBox ? siteBox.value.trim() : "";
    if (needsKey && !key) { msg.textContent = "Paste the key first."; if (keyBox) keyBox.focus(); return; }
    if (paste && !siteKey) { msg.textContent = "Paste the site key too."; return; }
    if (service === "stripe" && /^pk_/.test(key)) { msg.textContent = "This is a publishable key. Paste the secret key that starts sk_."; return; }
    const password = await askPassword();
    if (!password) return;
    const free = keyBusy(service, panel, btn, "Checking…");
    const fromBox = panel.querySelector("[data-key-from]"), from = fromBox ? fromBox.value.trim() : "";
    const res = await postKey(Object.assign({ action: "saveServiceKey", service, password }, key ? { serviceKey: key } : {}, siteKey ? { siteKey } : {}, from ? { from } : {}));
    if (keyBox) keyBox.value = "";
    free();
    const line = () => keyPanel(service, panel).querySelector("[data-key-msg]") || msg;   // the page may have been drawn again meanwhile
    if (!res.ok) { const m = line(); m.className = "wiz-err"; m.textContent = (res.data && res.data.message) || "That key wasn't saved."; return; }
    const d = res.data || {}, saved = obj(d.saved);
    // What the check found, in the server's words: the Stripe account and mode, the webhook, notes and what's left to do.
    const told = [d.message || "Saved."];
    if (saved.account) told.push("Stripe account: " + saved.account + ".");
    if (saved.mode) told.push(saved.mode === "live" ? "Live mode." : "Test mode.");
    if (saved.webhook) told.push(saved.webhook === "reused" ? "Stripe's messages to this site were already set up." : "Stripe's messages to this site are set up.");
    const remaining = (Array.isArray(saved.notes) ? saved.notes : []).concat(Array.isArray(saved.remaining) ? saved.remaining : []);
    const show = (el) => { el.className = "wiz-note gs-ok"; el.innerHTML = esc(told.join(" ")) + (remaining.length ? `<ul class="gs-list">${remaining.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""); };
    show(line());
    // Saving a secret deploys a new Worker version: wait a moment, then read the state again.
    await new Promise(r => setTimeout(r, 4000));
    if (!stillHere()) return;
    const [keys, info] = await Promise.all([loadKeys(), loadInfo()]);
    if (!stillHere()) return;
    S.keys = keys; if (!info.error) S.info.ready = info.ready;
    if (obj(keys[service]).ready) told.push("Ready.");
    redrawKeys(service, show);
  }

  // Remove: confirmed, the password asked again, then removeServiceKey deletes the key from the Worker's secrets (and,
  // for Stripe, the webhook it made; the server says when that couldn't be done). The state is read again after.
  async function removeKey(panel, service, btn) {
    const msg = panel.querySelector("[data-key-msg]"), t = KEY_TEXT[service] || { title: service };
    msg.className = "wiz-err"; msg.textContent = "";
    if (!await askConfirm_(`Remove the key for ${t.title}?\n\n${REMOVE_TEXT[service] || ""}`, { confirmLabel: "Remove", danger: true })) return;
    const password = await askPassword(true);
    if (!password) return;
    const free = keyBusy(service, panel, btn, "Removing…");
    const res = await postKey({ action: "removeServiceKey", service, password });
    free();
    const line = () => keyPanel(service, panel).querySelector("[data-key-msg]") || msg;
    if (!res.ok) { const m = line(); m.className = "wiz-err"; m.textContent = (res.data && res.data.message) || "That key wasn't removed."; return; }
    const d = res.data || {}, gone = obj(d.removed), notes = Array.isArray(gone.notes) ? gone.notes : [];
    const told = [d.message || "Removed."];
    if (gone.webhook === "removed") told.push("Stripe's webhook for this site is removed too.");
    const show = (el) => { el.className = "wiz-note gs-ok"; el.innerHTML = esc(told.join(" ")) + (notes.length ? `<ul class="gs-list">${notes.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""); };
    show(line());
    await new Promise(r => setTimeout(r, 4000));
    if (!stillHere()) return;
    const [keys, info] = await Promise.all([loadKeys(), loadInfo()]);
    if (!stillHere()) return;
    S.keys = keys; if (!info.error) S.info.ready = info.ready;
    redrawKeys(service, show);
  }

  // ---- Step 4: the review, and Apply ----
  function reviewScreen(ctx, list) {
    return {
      title: "Review and apply",
      help: "Here is every change, as it is now and as it will be. Nothing is saved until you apply it.",
      html: `<div id="gsReview" class="gs-review"><div class="admin-summary">Checking your settings&hellip;</div></div>`,
      noNext: true,
      wire: (root) => drawReview(root, list),
    };
  }
  async function drawReview(root, list, refused) {
    const box = root.querySelector("#gsReview");
    // The live settings read again: another admin may have changed them since this page loaded.
    const [loaded, info] = await Promise.all([loadLive(), loadInfo()]);
    if (!box.isConnected) return;
    const changedSince = JSON.stringify(M().liveFull(loaded.live)) !== S.snapshot;
    S.loaded = loaded; if (!info.error) { S.info.ready = info.ready; S.info.inUse = info.inUse; }
    S.snapshot = JSON.stringify(M().liveFull(loaded.live));
    const ctx = makeCtx(), G = M();
    const payload = G.buildPayload(S.answers, loaded.live, ctx), diff = G.diff(loaded.live, payload);
    S.pending = { payload, diff };
    const blocks = payload.warnings.filter(w => w.block), notes = payload.warnings.filter(w => !w.block);
    const pageLabel = (pg) => { const s = list.find(x => x.id === pg); return s ? railLabel(s) : ""; };
    // A warning's page: that screen, or for one question ("f:quotes") the screen holding it (grouped on a computer).
    const stepOf = (pg) => { if (!pg) return ""; const s = list[G.findStep(list, pg)]; return s && (s.id === pg || (pg.startsWith("f:") && s.kind === "questions")) ? s.id : ""; };
    const fix = (w) => { const id = stepOf(w.page); return id ? ` <a href="#getstarted/${esc(id)}" data-gs-go="${esc(id)}">Fix this${pageLabel(id) ? " (" + esc(pageLabel(id)) + ")" : ""}</a>` : ""; };
    const sectionPage = (key) => { const p = G.DETAIL_PAGES.find(x => (x.sections || []).includes(key)); const id = p ? "d:" + p.id : key === "decoration" ? "types" : key === "features" ? "summary" : ""; return list.some(s => s.id === id) ? id : ""; };
    const L = G.liveFull(loaded.live);
    const sec = (s) => {
      const isRefused = refused && refused.section && (refused.section === s.label || refused.section === s.key);
      const rows = s.rows.flatMap(r => expandRow(s.key, r, obj(L[s.key])[r.key], obj(payload.settings[s.key])[r.key]))
        .map(r => `<tr class="${r.changed ? "" : "gs-same"}"><td>${esc(r.label)}</td><td>${esc(r.was)}</td><td>${esc(r.willBe)}${r.turns ? ` <strong>(turns ${r.turns})</strong>` : ""}</td></tr>`).join("");
      const pg = sectionPage(s.key);
      return `<details${s.changed || isRefused ? " open" : ""} class="${isRefused ? "gs-refused" : ""}" data-section="${esc(s.key)}"><summary>${esc(s.label)}${s.changed ? "" : " — no change"}</summary>
        ${isRefused ? `<div class="wiz-err" role="alert">${esc(refused.message)}${pg ? ` <a href="#getstarted/${esc(pg)}" data-gs-go="${esc(pg)}">Fix this</a>` : ""}</div>` : ""}
        <table><thead><tr><th scope="col">Setting</th><th scope="col">Was</th><th scope="col">Will be</th></tr></thead><tbody>${rows}</tbody></table></details>`;
    };
    const recs = payload.records;
    box.innerHTML = `${changedSince ? `<div class="wiz-warn">Settings changed since you started. Check the review again.</div>` : ""}
      ${blocks.length ? `<div class="wiz-warn" role="alert"><strong>Fix these first:</strong><ul class="wiz-issues">${blocks.map(w => `<li>${esc(w.message)}${fix(w)}</li>`).join("")}</ul></div>` : ""}
      ${notes.length ? `<div class="wiz-note"><strong>Good to know:</strong><ul class="wiz-issues">${notes.map(w => `<li>${esc(w.message)}${fix(w)}</li>`).join("")}</ul></div>` : ""}
      ${diff.sections.length ? diff.sections.map(sec).join("") : ""}
      ${diff.nothing && !recs.length ? `<div class="wiz-ok">Nothing to change.</div>` : ""}
      ${recs.length ? `<details open><summary>Will be added</summary><ul class="gs-list">${recs.map(r => `<li>${esc({ machine: "Machine", resource: "On the capacity calendar", supply: "Supply" }[r.kind] || r.kind)}: ${esc(r.label)}</li>`).join("")}</ul></details>` : ""}
      ${S.canEdit ? `<div class="wiz-nav"><span></span><button type="button" class="admin-btn" id="gsApply"${blocks.length ? " disabled" : ""}>Apply these settings</button></div>` : ""}
      <div id="gsApplyMsg" role="status"></div>`;
    box.querySelectorAll("[data-gs-go]").forEach(a => a.addEventListener("click", (e) => { e.preventDefault(); S.step = a.dataset.gsGo; saveDraft().then(draw); }));
    const apply = box.querySelector("#gsApply");
    if (apply) apply.addEventListener("click", () => applyAll(root, list, apply));
  }
  // A review row whose value is a set of values (each type's prices, minutes per type): one row per value that changes,
  // in words and dollars, instead of the whole set at once.
  const SUB_LABELS = { setup: "Set-up minutes", perPiece: "Minutes per piece" };
  const ROW_LABELS = { ownGarmentsWaiver: "The waiver slip's line" };
  function expandRow(section, r, was, will) {
    if (r.label === r.key && ROW_LABELS[r.key]) r = Object.assign({}, r, { label: ROW_LABELS[r.key] });
    const isSet = (v) => v && typeof v === "object" && !Array.isArray(v);
    if (!isSet(was) && !isSet(will)) return [r];
    const out = [];
    const walk = (path, a, b) => {
      if (isSet(a) || isSet(b)) { for (const k of new Set([...Object.keys(obj(a)), ...Object.keys(obj(b))])) walk(path.concat(k), obj(a)[k], obj(b)[k]); return; }
      if (b === undefined || JSON.stringify(a) === JSON.stringify(b)) return;
      const leaf = path[path.length - 1], type = path.find(p => M().TYPE_KEYS.includes(p));
      const f = type && typeof DECO_FIELDS_ !== "undefined" ? (DECO_FIELDS_[type] || []).find(x => x.k === leaf) : null;
      const label = [r.label, type ? M().typeLabel(type) : "", f ? f.label.replace(/ \(\$\)$/, "") : SUB_LABELS[leaf] || leaf].filter(Boolean).join(" · ");
      const show = (v) => v === true ? "On" : v === false ? "Off" : v == null || v === "" ? "(none)" : (f && f.kind === "money") || /Cents$/.test(leaf) ? "$" + dollars(v) : String(v);   // centsPer1000 is money too
      out.push({ label, was: show(a), willBe: show(b), changed: true, turns: typeof b === "boolean" ? (b ? "on" : "off") : "" });
    };
    walk([], was, will);
    return out.length ? out : [{ label: r.label, was: "No change", willBe: "No change", changed: false, turns: "" }];
  }
  async function applyAll(root, list, btn) {
    const { payload, diff } = S.pending || {};
    if (!payload) return;
    const msg = root.querySelector("#gsApplyMsg");
    btn.disabled = true; btn.textContent = "Applying…";
    const settings = Object.assign({}, diff.settings, { setupWizard: { preset: S.answers.preset || null, answers: S.answers } });
    // Phase A: every changed section and "applied", in one request: all saved, or nothing.
    let res;
    try { res = await adminSave_({ action: "saveGlobalSettingsAll", settings }); }
    catch (e) { res = { ok: false, data: { message: "Couldn't reach the server. Try again." } }; }
    if (!res.ok) {
      const d = res.data || {};
      if (res.signedOut) { msg.innerHTML = `<div class="wiz-err">${esc(d.message)}</div>`; btn.disabled = false; btn.textContent = "Apply these settings"; return; }
      await drawReview(root, list, { section: d.section || "", message: "Nothing was saved. " + (d.section ? d.section + ": " : "") + String(d.message || "It couldn't be saved.") });
      const m2 = root.querySelector("#gsApplyMsg"); if (m2) m2.innerHTML = `<div class="wiz-err" role="alert">Nothing was saved. ${esc((d.section ? d.section + ": " : "") + (d.message || ""))}</div>`;
      return;
    }
    afterSave(res.data || {});
    S.applied = { sections: diff.sections.filter(s => s.changed).map(s => s.label), records: [], failed: [] };
    // Phase B: the records, each on its own; `created` saved after each one, so a retry never adds one twice.
    await addRecords(payload.records);
    if (typeof _getStartedInfo !== "undefined") _getStartedInfo = null;
    S.step = "done";
    await saveCreated();
    draw();
  }
  function afterSave(data) {
    const saved = data.settings || {};
    try {
      if (saved.locale && typeof applyCountry_ === "function") applyCountry_(saved.locale.country);
      if (data.effectiveTimeZone && typeof setAdminTimeZone_ === "function") setAdminTimeZone_(data.effectiveTimeZone);
      if (saved.features && typeof applyFeatures_ === "function") {
        applyFeatures_(Object.assign({}, typeof siteFeatures !== "undefined" && siteFeatures ? siteFeatures : {}, saved.features));
        try { _accountsCache = null; } catch (e) {}
      }
      if (saved.business && typeof applyBusiness_ === "function") applyBusiness_(saved.business);
      if (saved.decoration) {
        const dl = Array.isArray(saved.decoration) ? saved.decoration : saved.decoration.types;
        if (Array.isArray(dl) && typeof applyDecorationList_ === "function") applyDecorationList_(dl);
        if (typeof loadDecorationTypes_ === "function") loadDecorationTypes_(true);
      }
      renderAdminNav();
    } catch (e) { /* the menu follows on the next page load */ }
  }
  async function addRecords(records) {
    const G = M();
    S.applied.failed = [];
    for (const rec of records || []) {
      if (S.created[rec.cid] != null) continue;
      const r = G.resolveRecord(rec, S.created);
      try {
        const d = await adminApi_(Object.assign({ action: r.action }, r.body));
        S.created[rec.cid] = d.id != null ? d.id : "made";   // the server keeps ids or short text; true would be refused
        S.applied.records.push(rec.label);
        await saveCreated();
      } catch (e) { S.applied.failed.push({ rec, message: e.message }); }
    }
  }

  function doneScreen(ctx) {
    const a = S.applied || { sections: [], records: [], failed: [] };
    const G = M(), eff = G.effectiveFeatures(S.answers, S.loaded.live, ctx);
    const shop = eff.storefront === true && !(ctx.shopCount > 0) && adminCanOpen_("setup");
    return {
      title: "You're set up",
      help: "",
      noNext: true,
      html: `<div class="wiz-ok">Your settings are saved and already live.</div>
        ${a.sections.length ? `<div><strong>Changed:</strong> ${esc(a.sections.join(", "))}.</div>` : `<div>Nothing needed changing.</div>`}
        ${a.records.length ? `<div><strong>Added:</strong> ${esc(a.records.join(", "))}.</div>` : ""}
        ${a.failed.length ? `<div class="wiz-warn" role="alert">Settings are saved. Not added: ${esc(a.failed.map(f => f.rec.label).join(", "))}. ${esc(a.failed[0].message || "")}
          <button type="button" class="admin-btn admin-btn-secondary" id="gsRetry">Try again</button></div>` : ""}
        <div id="gsStillToDo"><div class="admin-summary">Checking what's still to do&hellip;</div></div>
        <div class="wiz-actions">${shop ? `<a class="admin-btn" href="#wizard/new">Make your first shop</a>` : ""}
          ${adminCanOpen_("users") ? `<a class="admin-btn admin-btn-secondary" href="#users">Add your team</a>` : ""}
          <a class="admin-btn admin-btn-secondary" href="#home">Go to Home</a></div>`,
      async wire(root) {
        const retry = root.querySelector("#gsRetry");
        if (retry) retry.addEventListener("click", async () => {
          retry.disabled = true;
          await addRecords(a.failed.map(f => f.rec));
          draw();
        });
        const box = root.querySelector("#gsStillToDo");
        try {
          const d = await adminApi_({ action: "getSetupStatus" });
          const items = (d.items || []).filter(i => !i.ready && i.level !== "optional");
          if (!box.isConnected) return;
          box.innerHTML = items.length ? `<h3 class="admin-h3 admin-h-flush">Still to do</h3>` + setupStatusHtml_(items).replace(/<h2[^>]*>Setup status<\/h2>/, "") : `<div class="wiz-note">Everything required is set up.</div>`;
        } catch (e) { if (box.isConnected) box.innerHTML = ""; }
      },
    };
  }

  window.renderGetStarted = renderGetStarted;
})();
