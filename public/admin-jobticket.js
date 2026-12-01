// Job tickets (phase 9): a printable work order for an order — one page per order, each line with what to make, how
// it is decorated, a barcode and boxes to tick — and the Code 128 barcode drawn on it. admin.js loads this file the
// first time a ticket is printed (ensureJobTicketUi_), from the "Print job ticket" button on an order's row or card and
// on the Run order's cards.
//
// The barcodes: the order's is its order id ("CLUB-1001"); each line's is "<orderId>/<itemId>" ("CLUB-1001/7"). A USB
// keyboard-wedge scanner types that text and Enter; the Run order reads it (admin.js runScan_) and shows that order.
// Code 128 set B covers every printable ASCII character, so any order id (letters, digits and dashes) fits.
//
// A classic script like admin.js and admin-garments.js, so it uses admin.js's own helpers as they are (adminApi_,
// adminDate_, bizName_, decorationLabel_) and storefront.js's (escapeHtml, showToast). It adds these globals:
// code128Svg(text, opts) (pure; also used by tests), code128Values_(text) (the symbol values, for tests),
// showJobTicket_(orgId, orderId) (orderId may be a list: one page per order), and printJobTicketsChoose_(entries, skipped)
// for the Orders page's Print job tickets (one or several tickets a page). Printing is admin.js's printInFrame_: a
// hidden frame holding only the tickets (and admin.css, body.print-doc.jt-print) is printed, never the page itself.
(function () {
  "use strict";

  // Code 128: each symbol is three bars and three spaces, 11 modules wide (widths below, bar first); the stop symbol
  // is 13 modules (four bars). Values 0–94 in set B are the characters " " (32) to "~" (126).
  const C128_PATTERNS = [
    "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
    "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
    "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
    "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
    "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
    "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
    "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
    "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
    "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
    "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
    "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
  ];
  const C128_START_B = 104, C128_STOP = 106, C128_MOD = 103, QUIET_MODULES = 10;
  const TEXT_MAX = 80;

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // The symbol values for `text`: start B, one per character, the checksum ((104 + Σ value × position) mod 103), stop.
  function code128Values_(text) {
    const s = String(text == null ? "" : text);
    if (!s.length) throw new Error("A barcode needs some text.");
    if (s.length > TEXT_MAX) throw new Error("That's too long for a barcode (" + TEXT_MAX + " characters at most).");
    const vals = [C128_START_B];
    let sum = C128_START_B;
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      if (code < 32 || code > 126) throw new Error("A barcode can only hold plain letters, numbers and punctuation.");
      vals.push(code - 32);
      sum += (code - 32) * (i + 1);
    }
    vals.push(sum % C128_MOD, C128_STOP);
    return vals;
  }

  // An SVG of the barcode: quiet zones of 10 modules each side, black bars on white, the text printed underneath
  // (opts.showText false leaves it off). opts.height: the bars' height; opts.moduleWidth: one module's width.
  function code128Svg(text, opts) {
    const o = opts || {};
    const mw = Number(o.moduleWidth) > 0 ? Number(o.moduleWidth) : 2;
    const h = Number(o.height) > 0 ? Number(o.height) : 50;
    const showText = o.showText !== false;
    const fontSize = Number(o.fontSize) > 0 ? Number(o.fontSize) : 12;
    const vals = code128Values_(text);
    const widths = vals.map((v) => C128_PATTERNS[v]).join("");
    let x = QUIET_MODULES, rects = "";
    for (let i = 0; i < widths.length; i++) {
      const w = Number(widths[i]);
      if (i % 2 === 0) rects += `<rect x="${x * mw}" y="0" width="${w * mw}" height="${h}"/>`;
      x += w;
    }
    const totalW = (x + QUIET_MODULES) * mw;
    const totalH = showText ? h + fontSize + 4 : h;
    const label = esc(String(text));
    return `<svg xmlns="http://www.w3.org/2000/svg" class="jt-barcode" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}" role="img" aria-label="Barcode ${label}">`
      + `<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="#fff"/>`
      + `<g fill="#000">${rects}</g>`
      + (showText ? `<text x="${totalW / 2}" y="${h + fontSize + 1}" text-anchor="middle" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="${fontSize}" fill="#000">${label}</text>` : "")
      + `</svg>`;
  }

  // ---- The ticket ---------------------------------------------------------------------------------------------
  // getJobTicket's answer, read leniently: { ticket: { orderId, orgId, shopName, customerName, placedAt, dueDate, rush,
  // barcode, lines: [{ itemId, productName, garmentColor, size, qty, sizes: [{ size, qty }], customerOwned,
  // personalization, barcode, decorations: [{ type, location, designName, graphicName, stitchCount, threadColors, ink }] }] } }.
  const pick = (obj, ...keys) => { for (const k of keys) { if (obj && obj[k] != null && obj[k] !== "") return obj[k]; } return ""; };
  const fmtDate = (v, opts) => { if (!v) return ""; try { return typeof adminDate_ === "function" ? adminDate_(v, opts) : String(v).slice(0, 10); } catch (e) { return String(v).slice(0, 10); } };
  const typeLabel = (k) => { if (!k) return ""; try { return (typeof decorationLabel_ === "function" && decorationLabel_(k)) || String(k); } catch (e) { return String(k); } };
  const num = (n) => { const v = Number(n); return Number.isFinite(v) ? v.toLocaleString("en-US") : ""; };
  // A thread colour: "Madeira 1801 Red", or { code, name, brand } → the same words.
  const threadText = (t) => typeof t === "string" ? t : t && typeof t === "object" ? [t.brand, t.code, t.name].filter(Boolean).join(" ") : "";
  const barcodeOr = (text) => { try { return code128Svg(text, { height: 42, moduleWidth: 1.6 }); } catch (e) { return `<div class="jt-nobarcode">${esc(text)}</div>`; } };

  function sizesHtml(line) {
    const sizes = Array.isArray(line.sizes) && line.sizes.length ? line.sizes
      : [{ size: pick(line, "size", "itemSize") || "One size", qty: pick(line, "qty", "quantity") }];
    return `<table class="jt-sizes"><thead><tr>${sizes.map((s) => `<th>${esc(s.size || "—")}</th>`).join("")}<th>Total</th></tr></thead>
      <tbody><tr>${sizes.map((s) => `<td>${esc(s.qty)}</td>`).join("")}<td><strong>${esc(sizes.reduce((a, s) => a + (Number(s.qty) || 0), 0))}</strong></td></tr></tbody></table>`;
  }
  // The rows of the decorations table. getJobTicket sends each location as { location, type, graphic, ink, inkColors,
  // design: { name, stitchCount, threadColors } }, a classic product's own designs as productDesigns [{ name, placement,
  // stitchCount, threadColors }] and designs uploaded for this line as lineDesigns [{ location, fileName, stitchCount,
  // threadColors, notes }]; flat rows ({ designName, stitchCount, threadColors }) are read too.
  function decorationRows(line) {
    const rows = [];
    for (const d of (Array.isArray(line.decorations) ? line.decorations : [])) {
      if (!d || typeof d !== "object") continue;
      const ds = d && d.design && typeof d.design === "object" ? d.design : {};
      const own = Array.isArray(d.threadColors) && d.threadColors.length ? d.threadColors : null;
      rows.push({ location: pick(d, "location", "label"), type: pick(d, "type", "decoration"),
        name: pick(d, "designName", "graphicName") || pick(ds, "name") || (typeof d.graphic === "string" ? d.graphic : "") || pick(d, "name"),
        stitchCount: d.stitchCount || ds.stitchCount || 0,
        threads: own || (Array.isArray(ds.threadColors) ? ds.threadColors : []),
        ink: d.ink || (Array.isArray(d.inkColors) ? d.inkColors.map(threadText).filter(Boolean).join(", ") : "") });
    }
    for (const pd of (Array.isArray(line.productDesigns) ? line.productDesigns : [])) {
      if (!pd) continue;
      rows.push({ location: pd.placement || "", type: "", name: pd.name || "", stitchCount: pd.stitchCount || 0,
        threads: Array.isArray(pd.threadColors) ? pd.threadColors : [], ink: "" });
    }
    for (const ld of (Array.isArray(line.lineDesigns) ? line.lineDesigns : [])) {
      if (!ld) continue;
      rows.push({ location: ld.location || "", type: "", name: ld.fileName || "This line's own design", stitchCount: ld.stitchCount || 0,
        threads: Array.isArray(ld.threadColors) ? ld.threadColors : [], ink: ld.notes || "" });
    }
    return rows;
  }
  function decorationsHtml(line) {
    const decos = decorationRows(line);
    if (!decos.length) return `<div class="jt-muted">No decoration listed.</div>`;
    return `<table class="jt-decos"><thead><tr><th>Location</th><th>Type</th><th>Design</th><th>Stitches</th><th>Thread / ink</th></tr></thead><tbody>${decos.map((d) => {
      const threads = d.threads.map(threadText).filter(Boolean);
      const colours = threads.length ? threads.map((t, i) => `${i + 1}. ${esc(t)}`).join("<br>") : esc(d.ink || "");
      return `<tr><td>${esc(d.location)}</td><td>${esc(typeLabel(d.type))}</td>
        <td>${d.name ? esc(d.name) : `<span class="jt-muted">—</span>`}</td>
        <td>${d.stitchCount ? esc(num(d.stitchCount)) : ""}</td><td>${colours}</td></tr>`;
    }).join("")}</tbody></table>`;
  }
  function lineHtml(t, line, n) {
    const itemId = pick(line, "itemId", "id");
    const code = pick(line, "barcode") || (t.orderId + "/" + itemId);
    const pers = pick(line, "personalization", "persName");
    const colour = pick(line, "garmentColor", "color");
    // name · size · color, leaving out the parts that are empty. A line of several sizes has them in its sizes table.
    const multi = Array.isArray(line.sizes) && line.sizes.length > 1;
    const title = [pick(line, "productName", "name", "itemName"), multi ? "" : pick(line, "size", "itemSize"), colour].filter(Boolean).join(" · ");
    return `<section class="jt-line">
      <div class="jt-line-head">
        <div>
          <div class="jt-line-title">${n}. ${esc(title)}</div>
          ${line.blankName ? `<div class="jt-muted">Blank: ${esc(line.blankName)}</div>` : ""}
          ${line.customerOwned ? `<div class="jt-flag">Customer's own garments — check them in and handle with care.</div>` : ""}
          ${pers ? `<div><strong>Personalization:</strong> ${esc(pers)}</div>` : ""}
          ${line.notes ? `<div><strong>Note:</strong> ${esc(line.notes)}</div>` : ""}
        </div>
        <div class="jt-code">${barcodeOr(code)}</div>
      </div>
      ${sizesHtml(line)}
      ${decorationsHtml(line)}
      <div class="jt-checks">${["Blanks", "Decorated", "QA", "Packed"].map((k) => `<span class="jt-check"><span class="jt-box"></span>${k}</span>`).join("")}</div>
    </section>`;
  }
  function ticketHtml(t) {
    const shop = pick(t, "shopName", "orgName") || (typeof bizName_ === "function" ? bizName_() : "");
    const lines = Array.isArray(t.lines) ? t.lines : [];
    return `<article class="jt-ticket">
      <header class="jt-head">
        <div>
          <div class="jt-shop">${esc(shop)}</div>
          <div class="jt-title">Job ticket — order ${esc(t.orderId)}${t.rush ? ` <span class="jt-rush">RUSH</span>` : ""}</div>
          <table class="jt-facts"><tbody>
            <tr><th>Customer</th><td>${esc(pick(t, "customerName", "customer"))}</td></tr>
            <tr><th>Placed</th><td>${esc(fmtDate(t.placedAt))}</td></tr>
            <tr><th>Due</th><td>${t.dueDate ? `<strong>${esc(fmtDate(t.dueDate))}</strong>` : "—"}</td></tr>
          </tbody></table>
        </div>
        <div class="jt-code">${barcodeOr(pick(t, "barcode") || t.orderId)}</div>
      </header>
      ${lines.length ? lines.map((l, i) => lineHtml(t, l, i + 1)).join("") : `<div class="jt-muted">Nothing left to make on this order.</div>`}
    </article>`;
  }

  // Prints the tickets on their own: a hidden frame with only the tickets in it (admin.js printInFrame_), never the
  // page, so the Orders list around the button can't end up on the paper. Resolves to the frame once it has printed.
  // layout "several": several tickets on a page (body.jt-compact: no page break between them, none split across two
  // pages unless it is taller than a page); otherwise one ticket a page.
  function printTickets(tickets, layout) {
    const title = "Job ticket" + (tickets.length === 1 ? " — order " + tickets[0].orderId : "s — " + tickets.length + " orders");
    return printInFrame_(title, layout === "several" ? "jt-print jt-compact" : "jt-print", tickets.map(ticketHtml).join(""));
  }

  // Print job tickets on the Orders page's bulk bar (admin.js printJobTicketsSelected_). entries: [{ orgId, orderId }]
  // (each order read under its own shop); skipped: how many ticked orders were left out (nothing to make).
  // The window asks One ticket per page or Several per page (the choice kept in this browser and picked again next
  // time), then reads the tickets 4 at a time, saying how far it has got, and prints them all in one frame. A ticket that
  // can't be read stops it: the window names that order and nothing is printed (Print tries again).
  const LAYOUT_KEY = "odd_jobticket_layout";
  let layoutMem = null;
  function savedLayout() {
    let v = layoutMem;
    try { const k = localStorage.getItem(LAYOUT_KEY); if (k != null) v = k; } catch (e) { /* private window: this visit only */ }
    return v === "several" ? "several" : "one";
  }
  function saveLayout(v) {
    layoutMem = v;
    try { localStorage.setItem(LAYOUT_KEY, v); } catch (e) { /* private window: this visit only */ }
  }
  async function readTickets(entries, onProgress) {
    const out = new Array(entries.length);
    let next = 0, done = 0, failed = null;
    const worker = async () => {
      while (!failed && next < entries.length) {
        const i = next++, e = entries[i];
        let t = null, why = "";
        try { const r = await adminApi_({ action: "getJobTicket", orderId: e.orderId, org: e.orgId }); t = (r && r.ticket) || r; }
        catch (ex) { why = (ex && ex.message) || ""; }
        if (!t || !t.orderId) { if (!failed) failed = { orderId: e.orderId, why }; return; }
        out[i] = t;
        done++;
        if (onProgress) onProgress(done, entries.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker));
    if (failed) throw new Error("Couldn't read the job ticket for order " + failed.orderId + (failed.why ? ": " + failed.why.replace(/\.$/, "") : "") + ". Nothing was printed.");
    return out;
  }
  function printJobTicketsChoose_(entries, skipped) {
    entries = (entries || []).filter(e => e && e.orgId && e.orderId);
    if (!entries.length) return Promise.resolve(null);
    const n = entries.length, layout = savedLayout();
    return new Promise(resolve => {
      const ov = document.createElement("div");
      ov.className = "admin-pass-overlay";
      ov.innerHTML = `
        <form class="admin-pass-box jt-choose" style="max-width:400px;">
          <label data-dialog-title style="font-weight:600;font-size:15px;margin-bottom:6px;display:block;">Print job tickets — ${n} order${n === 1 ? "" : "s"}</label>
          ${skipped ? `<div class="jt-choose-skip" style="font-size:13px;margin-bottom:10px;">${skipped} order${skipped === 1 ? " has" : "s have"} nothing to make and ${skipped === 1 ? "is" : "are"} left out.</div>` : ""}
          <fieldset style="border:none;padding:0;margin:0 0 12px;">
            <legend style="font-size:13px;margin-bottom:6px;">On paper</legend>
            <label style="display:flex;gap:8px;align-items:center;margin-bottom:6px;"><input type="radio" name="jtLayout" value="one"${layout === "one" ? " checked" : ""}> One ticket per page</label>
            <label style="display:flex;gap:8px;align-items:center;"><input type="radio" name="jtLayout" value="several"${layout === "several" ? " checked" : ""}> Several per page (no ticket split across pages)</label>
          </fieldset>
          <div class="jt-choose-status" role="status" aria-live="polite" style="font-size:13px;min-height:1.2em;margin-bottom:8px;"></div>
          <div class="jt-choose-err" role="alert" style="color:#b03a2e;font-size:13px;margin-bottom:8px;"></div>
          <div class="admin-pass-actions">
            <button type="button" class="admin-btn admin-btn-secondary admin-pass-cancel">Cancel</button>
            <button type="submit" class="admin-pass-submit">Print</button>
          </div>
        </form>`;
      document.body.appendChild(ov);
      const form = ov.querySelector("form"), status = ov.querySelector(".jt-choose-status"), err = ov.querySelector(".jt-choose-err");
      const go = ov.querySelector(".admin-pass-submit");
      let working = false, closed = false;
      const shut = () => { if (closed) return false; closed = true; ov.remove(); return true; };
      const close = (v) => { if (shut()) resolve(v); };
      ov.querySelector(".admin-pass-cancel").addEventListener("click", () => close(null));
      form.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        if (working) return;
        const pick = (form.querySelector('input[name="jtLayout"]:checked') || {}).value === "several" ? "several" : "one";
        saveLayout(pick);
        working = true; go.disabled = true; err.textContent = "";
        status.textContent = n > 4 ? "Reading 0 of " + n + "…" : "Reading…";
        try {
          const tickets = await readTickets(entries, (k, all) => { if (all > 4) status.textContent = "Reading " + k + " of " + all + "…"; });
          if (closed) return;
          shut();
          resolve(await printTickets(tickets, pick));
        } catch (ex) {
          if (closed) return;
          status.textContent = "";
          err.textContent = (ex && ex.message) || "Couldn't print the job tickets.";
          working = false; go.disabled = false;
        }
      });
      // ✕ and Escape close it, like every other window (admin.js overlayWindow_).
      const focus = form.querySelector('input[name="jtLayout"]:checked');
      if (typeof overlayWindow_ === "function") overlayWindow_(ov, { onDismiss: () => close(null), focus });
      else if (typeof dialogize_ === "function") dialogize_(ov, { onEscape: () => close(null), focus });
    });
  }

  // One order or a list of them (same shop): each read with getJobTicket, then all printed together, a page each.
  let busy = false;
  async function showJobTicket_(orgId, orderId) {
    const ids = (Array.isArray(orderId) ? orderId : [orderId]).map(String).filter(Boolean);
    if (!ids.length || busy) return null;
    busy = true;
    try {
      const tickets = [];
      for (const id of ids) {
        const r = await adminApi_({ action: "getJobTicket", orderId: id, org: orgId });
        const t = (r && r.ticket) || r;
        if (!t || !t.orderId) throw new Error("Couldn't read the job ticket for order " + id + ".");
        tickets.push(t);
      }
      return printTickets(tickets);
    } catch (e) {
      // The ticket's own "Couldn't read the job ticket for order …." already says what failed; the server's words don't.
      const m = (e && e.message) || "unknown error";
      if (typeof showToast === "function") showToast(/^Couldn't /.test(m) ? m : "Couldn't print the job ticket: " + m, true);
      return null;
    } finally { busy = false; }
  }

  window.code128Svg = code128Svg;
  window.code128Values_ = code128Values_;
  window.jobTicketHtml_ = ticketHtml;
  window.showJobTicket_ = showJobTicket_;
  window.printJobTicketsChoose_ = printJobTicketsChoose_;
})();
