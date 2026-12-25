process.env.TZ = "UTC";
// Phase 9, the shop floor's paper and scanner (public/admin-jobticket.js and the Run order in public/admin.js), in jsdom
// with the real orders.js / db.js on sql.js behind fetch. Invented data only; no check depends on today's date or zone.
//   code128Svg / code128Values_  Code 128 set B: start 104, one value per character (code - 32), the mod-103 checksum,
//                                stop 106; 11-module symbols (13 for stop), 10-module quiet zones, the text underneath;
//                                empty, too long and non-printable text refused
//   the job ticket               the order's header (shop, order barcode, customer, placed, due, RUSH, notes), each line
//                                (product, colour, sizes, decorations with designs, stitches, thread colours or ink, the
//                                customer's own garments, personalization, its own barcode, the four tick boxes), no money;
//                                printed from a hidden frame of its own (never the page; the frame goes after printing)
//   Print job ticket             among an order's actions (its row's ⋯ menu) and on every Run order card, loading admin-jobticket.js once
//   Print job tickets (N)        on the Orders page's bulk bar (orders.details read): counts the ticked orders with
//                                something to make, off with its reason; One ticket per page or Several per page (kept in
//                                this browser), read 4 at a time with "Reading k of N…", one frame, jt-compact; an
//                                unreadable ticket named and nothing printed; at most 100
//   the Run order's scan         the Scan box and button, "/" to reach it, the page-wide fast-key buffer (ignored in a text
//                                box, with a modifier, under a window, off the page, too slow or too short); an order or
//                                order/line filters to its cards with "Showing order X · Show all"; not on the Run order →
//                                findOrder → the Orders page; unknown → "No order X"
//   Open order                   on embroidery, DTF and other cards → openOrderFromDashboard_, only for a role with Orders
//   Run order choices            kept on the account (savePrefs) when signed in with one, this browser as the fallback,
//                                a choice made here before moved onto the account once
//   leftovers                    Dates… on an unpaid order; Transfers in the menu with DTF off while stock is left; the
//                                shop form's Net 30 tick (only with Global Net 30 on, merged on save) and ship date tick
//                                (only with scheduling on)
const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok, counts } = require("./testlib/check");
const { autoConfirm } = require("./testlib/confirm.js");
const { stubFramePrint, frames } = require("./testlib/frame-print.js");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + `\nreturn { insertOrder, createProduct, createBlank, setBlankLink, createHoop, saveDesign, addDesignVersion, setProductDesign, saveMachine, createThread, getOrgById, addOrderItemDesign };`)();
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" + strip(read("functions/_lib/capacity.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(globalThis.__role429, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do that here.' }, 403);\n" +
  "const adminActor = () => 'owner@example.test';\n" +
  "const adminUser = () => globalThis.__role429 ? { id: 1, email: 'pat@example.com', name: 'Pat Example', role: globalThis.__role429.key, roleInfo: globalThis.__role429 } : null;\n" +
  "const adminLevel = (request, fn) => effectiveLevel(globalThis.__role429, fn);\n" +
  "const adminCan = (request, fn, level) => permRank(adminLevel(request, fn)) >= permRank(level || 'read');\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false;\n" +
  "const sendInvoiceEmail = async () => false, sendEstimateEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + strip(read("functions/_lib/quickbooks.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn { post: onRequestPost, DEFAULT_ROLES, PERMISSION_AREAS, effectivePermissions };")();
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 300) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });

// An SVG barcode read back: the bar/space widths in modules between the quiet zones, and the quiet zones themselves.
function decodeSvg(svg, mw) {
  const width = Number(/<svg[^>]* width="([\d.]+)"/.exec(svg)[1]);
  const g = /<g fill="#000">([\s\S]*?)<\/g>/.exec(svg)[1];
  const bars = [...g.matchAll(/<rect x="([\d.]+)" y="0" width="([\d.]+)" height="([\d.]+)"\/>/g)].map(m => ({ x: Number(m[1]) / mw, w: Number(m[2]) / mw, h: Number(m[3]) }));
  const first = bars[0].x, last = bars[bars.length - 1].x + bars[bars.length - 1].w;
  let widths = "", pos = first;
  for (const b of bars) { if (b.x > pos) widths += String(b.x - pos); widths += String(b.w); pos = b.x + b.w; }
  return { widths, leftQuiet: first, rightQuiet: width / mw - last, modules: width / mw, bars };
}
const symbols = (widths) => { const out = []; let i = 0; while (i < widths.length) { const sz = widths.length - i === 7 ? 7 : 6; out.push(widths.slice(i, i + sz)); i += sz; } return out; };
const sumOf = (p) => [...p].reduce((a, c) => a + Number(c), 0);

(async () => {
  globalThis.__role429 = api.DEFAULT_ROLES.admin;
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const call = async (body) => {
    const waits = [];
    const res = await api.post({ env: { DB: d1 }, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const sql = (s, ...a) => d1._raw.run(s, a);
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t'), ('band','band','Example <b>Band</b>','t','t');`);
  const hoop = await lib.createHoop(d1, { name: "Cap Frame", isCapFrame: true });
  await lib.saveMachine(d1, { name: "Machine A", needleCount: 12, hoopIds: [hoop] });
  const thread = await lib.createThread(d1, { brand: "Example", type: "Poly", weight: "40", code: "1801", name: "Red", colorHex: "cc2222" });
  const capBlank = (await lib.createBlank(d1, { name: "Cap 112", brand: "Example", color: "Navy", productType: "cap" })).id;
  const teeBlank = (await lib.createBlank(d1, { name: "Tee 5000", brand: "Example", color: "Navy", productType: "shirt" })).id;
  for (const org of ["club", "band"]) {
    await lib.createProduct(d1, org, { productId: "cap", type: "cap", name: "Club Cap", pricingMode: "flat", flatPrice: 20, visible: true });
    const designId = await lib.saveDesign(d1, org, { name: "Club Logo", stabilizer: "cutaway", hoopId: hoop });
    await lib.addDesignVersion(d1, designId, { designFileKey: "d/a.emb", designFileName: "a.emb", designFileExt: "emb", machineFileKey: "d/a.dst", machineFileName: "a.dst", machineFileExt: "dst", threadColors: [{ needle: 1, threadId: thread }] });
    sql("UPDATE design_versions SET stitchCount=8250 WHERE designId=?", designId);
    await lib.setProductDesign(d1, org, "cap", designId);
    await lib.setBlankLink(d1, org, "cap", "", "OSFA", capBlank, "Navy", "OSFA");
    await lib.createProduct(d1, org, { productId: "tee", type: "shirt", name: "Club Tee", pricingMode: "sized", sizePricing: { M: 18 }, visible: true, noDesignNeeded: true, configurable: true, garmentColors: ["Navy"] });
    await lib.setBlankLink(d1, org, "tee", "Navy", "M", teeBlank, "Navy", "M");
  }
  const loc = (decoration) => ({ location: "front", label: "Front", kind: decoration === "embroidery" ? "embroidery" : "transfer", decoration, graphicName: "Crest", ink: "White", imageUrl: "", thumbUrl: "" });
  async function mk(id, o) {
    const product = o.product || "tee";
    await lib.insertOrder(d1, { orderId: id, orgId: o.org || "club", customerName: o.cust, contact: "pat@example.com", placedAt: o.placed },
      [{ productId: product, name: product === "tee" ? "Club Tee" : "Club Cap", type: product === "tee" ? "shirt" : "cap", size: product === "tee" ? "M" : "OSFA", qty: o.qty || 2, unitPrice: 20 }]);
    if (o.decos) sql("UPDATE order_items SET configJson=? WHERE orderId=?", JSON.stringify({ garmentColor: "Navy", locations: o.decos.map(loc) }), id);
    sql("UPDATE orders SET paid=?, dueDate=?, blankReceivedAt='2026-01-02T00:00:00Z', designApprovedAt='2026-01-01', digitizingCompleteAt='2026-01-01' WHERE orderId=?", o.unpaid ? 0 : 1, o.due || null, id);
    if (o.xfer) sql("UPDATE order_items SET transferReceivedAt='2026-01-03T00:00:00Z' WHERE orderId=?", id);
    return Number(d1._raw.exec("SELECT id FROM order_items WHERE orderId='" + id + "'")[0].values[0][0]);
  }
  const capItem = await mk("CLUB-1001", { product: "cap", cust: "Pat Example", placed: "2026-01-05T05:30:00Z", due: "2026-02-10", qty: 3 });
  const dtfItem = await mk("CLUB-1002", { cust: "Sam Example", placed: "2026-01-06T05:59:00Z", due: "2026-02-11", decos: ["dtf"], xfer: true });
  const spItem = await mk("BAND-2001", { org: "band", cust: "Lee Example", placed: "2026-01-07T06:00:00Z", due: "2026-02-12", decos: ["screenprint"] });
  await mk("CLUB-1009", { cust: "Alex Example", placed: "2026-01-08T05:00:00Z", unpaid: true });
  sql("UPDATE order_items SET personalized=1, persName='PAT 7', customerOwned=1, ownReceivedAt='2026-01-06T00:00:00Z' WHERE orderId='CLUB-1001'");
  sql("UPDATE orders SET rushRequested=1 WHERE orderId='CLUB-1001'");
  await lib.addOrderItemDesign(d1, capItem, { location: "Side", machineFileName: "pat7.dst", threadColors: [{ needle: 1, threadId: thread }, { needle: 2, threadId: 999 }], notes: "Name only" });
  sql("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('decorationTypes', ?)", JSON.stringify(["embroidery", "dtf", "screenprint"]));

  // ---- The page -------------------------------------------------------------------------------------------------
  const adminJs = read("public/admin.js"), ticketJs = read("public/admin-jobticket.js");
  const sent = [], toasts = [], prefSaves = [];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
  let scripted = [], ticketScriptFails = false, ticketScriptLoads = 0, prefsAnswer = null;
  class Loader extends ResourceLoader {
    fetch(url) {
      if (/\/admin\.js(\?|$)/.test(url)) return Promise.resolve(Buffer.from(adminJs));
      if (/\/admin-jobticket\.js(\?|$)/.test(url)) { ticketScriptLoads++; return ticketScriptFails ? Promise.reject(new Error("offline")) : Promise.resolve(Buffer.from(ticketJs)); }
      return Promise.resolve(Buffer.from(""));
    }
  }
  const vc = new VirtualConsole();
  vc.sendTo(console, { omitJSDOMErrors: true });
  vc.on("jsdomError", (e) => { if (!/Not implemented|offline|Could not load script/.test(e.message)) console.error(e); });
  let inflight = 0;
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
      win.scrollTo = () => {};
      autoConfirm(win, () => true);
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (u.includes("/api/admin-users")) {
          prefSaves.push(b);
          if (prefsAnswer) return prefsAnswer(b);
          return reply(200, { status: "ok", prefs: Object.assign({}, b.prefs) });
        }
        if (!u.includes("/api/orders")) return reply(404, { status: "error", message: "not here" });
        sent.push(b); inflight++;
        try {
          const i = scripted.findIndex(x => x.action === b.action);
          if (i >= 0) { const x = scripted.splice(i, 1)[0]; return reply(x.status || 200, x.body); }
          const x = await call(b);
          return reply(x.status, x.body);
        } finally { inflight--; }
      };
    } });
  const w = dom.window, d = w.document;
  await pause(150);
  await w.loadAdminScript();
  w.showToast = (m, isErr) => toasts.push({ m: String(m), err: !!isErr });
  w.eval('adminKey = "cookie"; setAdminTimeZone_("America/Chicago");');
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }, { orgId: "band", name: "Example <b>Band</b>" }]) + ";");
  const q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
  const app = d.getElementById("app");
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const idle = async () => { for (let calm = 0, i = 0; calm < 3 && i < 500; i++) { await pause(10); calm = inflight === 0 ? calm + 1 : 0; } };
  const of = (action) => sent.filter(b => b.action === action);
  const signIn = (role, me) => { globalThis.__role429 = role; w.eval(`adminMe = ${JSON.stringify(me || { role: "custom", roleName: "Front desk" })}; adminPerms = ${JSON.stringify(api.effectivePermissions(role))}; adminAreas = ${JSON.stringify(api.PERMISSION_AREAS)};`); };
  const custom = (fns) => ({ key: "custom", name: "Front desk", rank: 10, builtIn: false, locked: false, permissions: { menus: {}, items: {}, fns, costsApart: true } });
  const admin = api.DEFAULT_ROLES.admin;
  signIn(admin);

  // ==== 1. Code 128 ===============================================================================================
  console.log("=== Code 128 set B: the values ===");
  ok("before anything prints, admin.js has not loaded the job ticket file", typeof w.code128Svg !== "function" && ticketScriptLoads === 0);
  await w.ensureJobTicketUi_();
  ok("ensureJobTicketUi_ loads public/admin-jobticket.js, which adds code128Svg, code128Values_, jobTicketHtml_ and showJobTicket_", ticketScriptLoads === 1 &&
    ["code128Svg", "code128Values_", "jobTicketHtml_", "showJobTicket_"].every(k => typeof w[k] === "function"));
  await w.ensureJobTicketUi_();
  ok("asking again does not load it twice", ticketScriptLoads === 1);
  ok("PJJ123C is start B 104, P 48, J 42, J 42, 1 17, 2 18, 3 19, C 35, checksum 55, stop 106", same(w.code128Values_("PJJ123C"), [104, 48, 42, 42, 17, 18, 19, 35, 55, 106]));
  const csum = (s) => [...s].reduce((a, c, i) => a + (c.charCodeAt(0) - 32) * (i + 1), 104) % 103;
  ok("an order number's checksum is (104 + the sum of value times position) mod 103", same(w.code128Values_("CLUB-1001"), [104, ...[..."CLUB-1001"].map(c => c.charCodeAt(0) - 32), csum("CLUB-1001"), 106]));
  ok("a line barcode CLUB-1001/7 ends in its own checksum then stop", same(w.code128Values_("CLUB-1001/7").slice(-2), [csum("CLUB-1001/7"), 106]));
  ok("the space is value 0 and the tilde is value 94, the two ends of set B", same(w.code128Values_(" ~").slice(1, 3), [0, 94]));
  ok("a single character's checksum is 104 plus its value, mod 103 (A gives 34)", same(w.code128Values_("A"), [104, 33, 34, 106]));
  const refuse = (t) => { try { w.code128Values_(t); return ""; } catch (e) { return e.message; } };
  ok("empty text is refused: A barcode needs some text.", refuse("") === "A barcode needs some text." && refuse(null) === "A barcode needs some text." && refuse(undefined) === "A barcode needs some text.");
  ok("text over 80 characters is refused, 80 is fine", refuse("A".repeat(81)) === "That's too long for a barcode (80 characters at most)." && refuse("A".repeat(80)) === "");
  const PRINTABLE = "A barcode can only hold plain letters, numbers and punctuation.";
  ok("a tab, a newline, DEL, an accented letter and an emoji are refused as not printable", ["A\tB", "A\nB", "A\u007fB", "Caf\u00e9", "A\u{1F600}"].every(t => refuse(t) === PRINTABLE));
  ok("code128Svg refuses the same text", (() => { try { w.code128Svg("Caf\u00e9"); return false; } catch (e) { return e.message === PRINTABLE; } })());
  ok("a number is read as its text", same(w.code128Values_(42), [104, 20, 18, csum("42"), 106]));

  console.log("\n=== Code 128: the bars ===");
  {
    const svg = w.code128Svg("PJJ123C", { moduleWidth: 1, height: 30 });
    const dec = decodeSvg(svg, 1);
    const syms = symbols(dec.widths);
    ok("10 modules of quiet zone on each side", dec.leftQuiet === 10 && dec.rightQuiet === 10);
    ok("start B, 7 characters, checksum and stop: 10 symbols, 11 modules each and 13 for stop (132 modules wide in all)", syms.length === 10 && syms.slice(0, 9).every(p => sumOf(p) === 11) && sumOf(syms[9]) === 13 && dec.modules === 132);
    ok("the start B symbol is 2-1-1-2-1-4 and stop is 2-3-3-1-1-1-2", syms[0] === "211214" && syms[9] === "2331112");
    ok("known symbols: P (48) is 3-1-3-1-2-1, J (42) is 1-1-2-1-3-3, 1 (17) is 1-2-3-2-2-1, C (35) is 1-3-1-3-2-1", syms[1] === "313121" && syms[2] === "112133" && syms[3] === "112133" && syms[4] === "123221" && syms[7] === "131321");
    ok("the checksum 55 is drawn as 3-1-1-3-2-1", syms[8] === "311321");
    ok("every bar is the requested 30 high, black on a white box", dec.bars.every(b => b.h === 30) && /<rect x="0" y="0" width="132" height="\d+" fill="#fff"\/>/.test(svg));
    const all = [];
    for (let c = 32; c <= 126; c++) { const s = symbols(decodeSvg(w.code128Svg(String.fromCharCode(c), { moduleWidth: 1 }), 1).widths); all.push(s[1]); }
    ok("every printable character's symbol is 11 modules with three bars and three spaces", all.every(p => p.length === 6 && sumOf(p) === 11 && [...p].every(c => c >= "1" && c <= "4")));
    ok("all 95 printable characters have different symbols, and none is the start or stop", new Set(all).size === 95 && !all.includes("211214") && !all.includes("211412") && !all.includes("211232"));
    ok("space is 2-1-2-2-2-2, the digit 0 is 1-2-3-1-2-2, A is 1-1-1-3-2-3, the dash is 1-2-2-1-3-2 and the slash 1-1-3-2-2-2", all[0] === "212222" && all[16] === "123122" && all[33] === "111323" && all[13] === "122132" && all[15] === "113222");
    const CHECK_ONLY = { 95: "114113", 96: "114311", 97: "411113", 98: "411311", 99: "113141", 100: "114131", 101: "311141", 102: "411131" };
    const checkDrawn = Object.keys(CHECK_ONLY).map(Number).every(k => {
      let txt = null;
      for (let a = 32; a <= 126 && !txt; a++) for (let b = 32; b <= 126 && !txt; b++) { const t2 = String.fromCharCode(a, b); if (csum(t2) === k) txt = t2; }
      const sy = symbols(decodeSvg(w.code128Svg(txt, { moduleWidth: 1 }), 1).widths);
      return w.code128Values_(txt)[3] === k && sy[3] === CHECK_ONLY[k];
    });
    ok("a checksum of 95 to 102 (values no character has) is drawn with its own symbol", checkDrawn);
    ok("the last printable symbols: | (92) is 1-1-1-1-4-3, } (93) is 1-1-1-3-4-1 and ~ (94) is 1-3-1-1-4-1", all[92] === "111143" && all[93] === "111341" && all[94] === "131141");
  }
  {
    const dflt = w.code128Svg("AB");
    const n = 10 + 11 * 4 + 13 + 10;
    ok("by default a module is 2 wide and the bars 50 high, with the text 12 high underneath", new RegExp(`width="${n * 2}" height="66" viewBox="0 0 ${n * 2} 66"`).test(dflt) && /<rect x="20" y="0" width="4" height="50"\/>/.test(dflt) && /font-size="12"[^>]*>AB<\/text>/.test(dflt));
    ok("the text is centred under the bars, a monospace face in black", new RegExp(`<text x="${n}" y="63" text-anchor="middle" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="12" fill="#000">AB</text>`).test(dflt));
    ok("the SVG is an image named for screen readers, class jt-barcode", /<svg xmlns="http:\/\/www.w3.org\/2000\/svg" class="jt-barcode" [^>]*role="img" aria-label="Barcode AB">/.test(dflt));
    const custom2 = w.code128Svg("AB", { moduleWidth: 3, height: 20, fontSize: 9 });
    ok("moduleWidth, height and fontSize are used when given", new RegExp(`width="${n * 3}" height="33"`).test(custom2) && /<rect x="30" y="0" width="6" height="20"\/>/.test(custom2) && /font-size="9"/.test(custom2));
    const bad = w.code128Svg("AB", { moduleWidth: -1, height: "x", fontSize: 0 });
    ok("a nonsense size falls back to the defaults", bad === dflt);
    const bare = w.code128Svg("AB", { showText: false });
    ok("showText false leaves the text off and the picture only as high as the bars", !/<text/.test(bare) && new RegExp(`height="50" viewBox="0 0 ${n * 2} 50"`).test(bare));
    const amp = w.code128Svg(`A<&>"'`);
    ok("the text under the bars and in its name is escaped, not markup", /aria-label="Barcode A&lt;&amp;&gt;&quot;&#39;"/.test(amp) && />A&lt;&amp;&gt;&quot;&#39;<\/text>/.test(amp));
  }

  // ==== 2. The ticket =============================================================================================
  console.log("\n=== The ticket: what it shows ===");
  const holder = d.createElement("div");
  const ticket = {
    orderId: "CLUB-1001", orgId: "club", shopName: "Example <i>Club</i>", barcode: "CLUB-1001", customerName: "Pat <b>Example</b>",
    placedAt: "2026-01-05T05:30:00Z", dueDate: "2026-02-10", rush: true, notes: "Fold, don't hang", totalCents: 9900,
    lines: [
      { itemId: 7, barcode: "CLUB-1001/7", name: "Club Tee", color: "Navy", size: "M", qty: 12, customerOwned: true, persName: "PAT 7", priceCents: 1800,
        decorations: [
          { location: "Left chest", type: "embroidery", graphic: "Crest", design: { name: "Club Logo", stitchCount: 8250, threadColors: [{ brand: "Example", code: "1801", name: "Red" }, "Example 1802 White"] } },
          { location: "Back", type: "screenprint", graphic: "Big crest", inkColors: ["Red", { name: "Navy" }] },
          { location: "Sleeve", type: "dtf", designName: "Flag", stitchCount: 0, ink: "Full colour" },
          { location: "Neck", type: "vinyl", threadColors: ["Own thread"], design: { name: "Ignored", threadColors: ["Not used"] } }, null] },
      { itemId: 8, name: "Club Cap", sizes: [{ size: "S/M", qty: 4 }, { size: "L/XL", qty: 6 }], blankName: "Cap 112", notes: "Low profile",
        productDesigns: [{ name: "Cap Logo", placement: "Front", stitchCount: 12000, threadColors: ["Example 1801 Red"] }, null],
        lineDesigns: [{ location: "Side", fileName: "", stitchCount: 2400, threadColors: [], notes: "Name only" }, null] },
      { itemId: 9, name: "Plain Bag" }] };
  holder.innerHTML = w.jobTicketHtml_(ticket);
  const lines = [...holder.querySelectorAll(".jt-line")];
  ok("one article per order with the shop's name (as text) at the top", holder.querySelectorAll("article.jt-ticket").length === 1 && text(holder.querySelector(".jt-shop")) === "Example <i>Club</i>" && !holder.querySelector("i"));
  ok("its title is 'Job ticket — order CLUB-1001' with RUSH marked", text(holder.querySelector(".jt-title")) === "Job ticket — order CLUB-1001 RUSH" && !!holder.querySelector(".jt-title .jt-rush"));
  const factsOf = (el) => Object.fromEntries([...el.querySelectorAll(".jt-facts tr")].map(tr => [text(tr.querySelector("th")), text(tr.querySelector("td"))]));
  const facts = factsOf(holder);
  ok("the facts: customer (as text), placed and due in the business's zone (America/Chicago)", facts.Customer === "Pat <b>Example</b>" && facts.Placed === "1/4/2026" && facts.Due === "2/10/2026" && !holder.querySelector(".jt-facts b"));
  ok("no Notes row, even for an answer carrying notes (orders keep none)", same(Object.keys(facts), ["Customer", "Placed", "Due"]) && !/Fold, don't hang/.test(text(holder)));
  ok("the due date is bold", holder.querySelector(".jt-facts strong") && text(holder.querySelector(".jt-facts strong")) === "2/10/2026");
  ok("the order's barcode holds its order number", holder.querySelector(".jt-head .jt-code svg").getAttribute("aria-label") === "Barcode CLUB-1001");
  ok("each line is numbered with its product, size and colour (a breakdown's sizes stay in its table)", text(lines[0].querySelector(".jt-line-title")) === "1. Club Tee · M · Navy" && text(lines[1].querySelector(".jt-line-title")) === "2. Club Cap" && text(lines[2].querySelector(".jt-line-title")) === "3. Plain Bag");
  ok("each line has its own barcode: the one sent, else <orderId>/<itemId>", lines[0].querySelector(".jt-code svg").getAttribute("aria-label") === "Barcode CLUB-1001/7" &&
    lines[1].querySelector(".jt-code svg").getAttribute("aria-label") === "Barcode CLUB-1001/8" && lines[2].querySelector(".jt-code svg").getAttribute("aria-label") === "Barcode CLUB-1001/9");
  ok("the customer's own garments are flagged on their line only", /Customer's own garments — check them in and handle with care\./.test(text(lines[0].querySelector(".jt-flag"))) && !lines[1].querySelector(".jt-flag"));
  ok("personalization is printed on its line", /Personalization: PAT 7/.test(text(lines[0])) && !/Personalization/.test(text(lines[1])));
  ok("a line's blank and note are printed", /Blank: Cap 112/.test(text(lines[1])) && /Note: Low profile/.test(text(lines[1])));
  const sizeRow = (el) => [...el.querySelectorAll(".jt-sizes th")].map(text).join("|") + " = " + [...el.querySelectorAll(".jt-sizes td")].map(text).join("|");
  ok("sizes: one column for a single size, one per size with a total for a breakdown, 'One size' when none is named", sizeRow(lines[0]) === "M|Total = 12|12" && sizeRow(lines[1]) === "S/M|L/XL|Total = 4|6|10" && sizeRow(lines[2]) === "One size|Total = |0");
  const decoRows = (el) => [...el.querySelectorAll(".jt-decos tbody tr")].map(tr => [...tr.querySelectorAll("td")].map(td => td.innerHTML.includes("<br>") ? td.innerHTML.split("<br>").map(s => s.replace(/<[^>]+>/g, "").trim()).join(" / ") : text(td)));
  ok("the decorations table has Location, Type, Design, Stitches and Thread / ink", same([...lines[0].querySelectorAll(".jt-decos th")].map(text), ["Location", "Type", "Design", "Stitches", "Thread / ink"]));
  const r0 = decoRows(lines[0]);
  ok("an embroidered location: its type's label, the design's name, its stitches and numbered thread colours (brand, code, name)", same(r0[0], ["Left chest", "Embroidery", "Club Logo", "8,250", "1. Example 1801 Red / 2. Example 1802 White"]));
  ok("a printed location: the graphic's name and its ink colours", same(r0[1], ["Back", "Screen print", "Big crest", "", "Red, Navy"]));
  ok("a flat row: its design name and ink, no stitches when there are none", same(r0[2], ["Sleeve", "DTF transfer", "Flag", "", "Full colour"]));
  ok("a location's own thread colours win over its design's", same(r0[3], ["Neck", "Vinyl / heat transfer", "Ignored", "", "1. Own thread"]));
  ok("an empty (null) location in the list is skipped, not a crash", r0.length === 4);
  const r1 = decoRows(lines[1]);
  ok("a classic product's own design and a design uploaded for the line are listed (no name → 'This line's own design')", same(r1, [["Front", "", "Cap Logo", "12,000", "1. Example 1801 Red"], ["Side", "", "This line's own design", "2,400", "Name only"]]));
  ok("a line with nothing to decorate says 'No decoration listed.'", text(lines[2].querySelector(".jt-muted")) === "No decoration listed." && !lines[2].querySelector(".jt-decos"));
  ok("every line has the four boxes to tick: Blanks, Decorated, QA, Packed", lines.every(l => same([...l.querySelectorAll(".jt-check")].map(text), ["Blanks", "Decorated", "QA", "Packed"]) && l.querySelectorAll(".jt-box").length === 4));
  ok("no money anywhere on the ticket, even when the answer had prices", !/\$|99\.00|18\.00|1800|9900/.test(text(holder)));
  {
    const h2 = d.createElement("div");
    w.eval("window._bizNameWas = bizName_; bizName_ = () => 'Example Business';");
    h2.innerHTML = w.jobTicketHtml_({ orderId: "X-1", orgName: "", lines: [], rush: false });
    const noShop = text(h2.querySelector(".jt-shop"));
    h2.innerHTML = w.jobTicketHtml_({ orderId: "X-1", orgName: "Example Boosters" });
    const orgName = text(h2.querySelector(".jt-shop"));
    w.eval("bizName_ = window._bizNameWas;");
    h2.innerHTML = w.jobTicketHtml_({ orderId: "X-1", customer: "Example School District" });
    ok("no shop name → the business's name; orgName is read too; 'customer' is read for the customer", noShop === "Example Business" && orgName === "Example Boosters" && /Example School District/.test(text(h2.querySelector(".jt-facts"))));
    ok("an order with no lines says 'Nothing left to make on this order.', no due date shows —, no RUSH and no notes row", /Nothing left to make on this order\./.test(text(h2)) && factsOf(h2).Due === "—" && !h2.querySelector(".jt-rush") && !/Notes/.test(text(h2)));
    h2.innerHTML = w.jobTicketHtml_({ orderId: "A".repeat(90), lines: [{ itemId: 1, name: "Tee" }] });
    ok("a number too long for a barcode is printed as plain text instead", h2.querySelectorAll(".jt-nobarcode").length === 2 && !h2.querySelector("svg") && text(h2.querySelector(".jt-nobarcode")) === "A".repeat(90));
    h2.innerHTML = w.jobTicketHtml_({ orderId: "X-2", lines: [{ id: 5, itemName: "Mug", quantity: 2, itemSize: "11oz", garmentColor: "White", personalization: "Sam", decorations: [{ label: "Wrap", decoration: "sublimation", graphicName: "Photo", stitchCount: "x" }, {}] }] });
    ok("older names are read too: id, itemName, quantity, itemSize, garmentColor, personalization, label, decoration, graphicName", h2.querySelector(".jt-line .jt-code svg").getAttribute("aria-label") === "Barcode X-2/5" &&
      /1\. Mug · 11oz · White/.test(text(h2)) && sizeRow(h2) === "11oz|Total = 2|2" && /Personalization: Sam/.test(text(h2)) && same(decoRows(h2)[0], ["Wrap", "Sublimation", "Photo", "", ""]));
    ok("a decoration with nothing named shows a dash for the design", same(decoRows(h2)[1], ["", "", "—", "", ""]));
    w.eval("window._fmtWas = adminDate_; adminDate_ = () => { throw new Error('no'); };");
    h2.innerHTML = w.jobTicketHtml_({ orderId: "X-3", placedAt: "2026-03-01T12:00:00Z", dueDate: "2026-03-09" });
    w.eval("adminDate_ = window._fmtWas;");
    ok("if the date helper fails the date is shown as its day", factsOf(h2).Placed === "2026-03-01" && factsOf(h2).Due === "2026-03-09");
    w.eval("window._lblWas = decorationLabel_; decorationLabel_ = () => { throw new Error('no'); };");
    h2.innerHTML = w.jobTicketHtml_({ orderId: "X-4", lines: [{ itemId: 1, decorations: [{ location: "Front", type: "embroidery", threadColors: [{ code: "9" }, 5] }] }] });
    w.eval("decorationLabel_ = window._lblWas;");
    ok("if the type label helper fails the key is shown; a thread that is only a code still prints, a stray number is skipped", same(decoRows(h2)[0], ["Front", "embroidery", "—", "", "1. 9"]));
  }

  console.log("\n=== The ticket from the server (getJobTicket) ===");
  {
    const r = await call({ action: "getJobTicket", orderId: "CLUB-1001", org: "club" });
    const t = r.body.ticket;
    ok("getJobTicket answers the order with its barcode texts and no money", r.status === 200 && t.barcode === "CLUB-1001" && t.lines[0].barcode === "CLUB-1001/" + capItem && !/Cents|price|cost/i.test(JSON.stringify(t)));
    const h3 = d.createElement("div");
    h3.innerHTML = w.jobTicketHtml_(t);
    ok("printed: the shop, RUSH, no notes row (orders keep none), the cap line with its design, stitches, personalization and the customer's own garments", text(h3.querySelector(".jt-shop")) === "Example Club" && !!h3.querySelector(".jt-rush") &&
      !/Notes/.test(text(h3.querySelector(".jt-facts"))) && /1\. Club Cap/.test(text(h3)) && /Personalization: PAT 7/.test(text(h3)) && !!h3.querySelector(".jt-flag"));
    const row = decoRows(h3)[0];
    ok("the cap's design row: Club Logo, 8,250 stitches", row[2] === "Club Logo" && row[3] === "8,250");
    ok("the design's thread colours are printed by name (Example 1801 Red), not left blank", row[4] === "1. Example 1801 Red");
    const own = decoRows(h3).find(x => x[0] === "Side");
    ok("the line's own uploaded design is listed with its file and its threads by name (a thread no longer on the list is skipped)", !!own && own[2] === "pat7.dst" && own[4] === "1. Example 1801 Red" && t.lines[0].lineDesigns[0].threadColors[1].threadId === 999);
    const r2 = await call({ action: "getJobTicket", orderId: "CLUB-1002", org: "band" });
    ok("a ticket asked for under the wrong shop is not found", r2.status === 404 && r2.body.message === "That order wasn't found.");
  }

  console.log("\n=== Printing ===");
  {
    // Printed from a hidden frame of its own (admin.js printInFrame_), never the page: the Orders list around the button
    // can't reach the paper however the browser handles the page's print rules.
    const fp = stubFramePrint(w);
    const prints = fp.prints;
    const afterprint = () => { const f = frames(w)[0]; if (f) f.contentWindow.dispatchEvent(new f.contentWindow.Event("afterprint")); };
    let mainPrints = 0;
    w.print = () => { mainPrints++; };
    toasts.length = 0; sent.length = 0;
    const frame = await w.showJobTicket_("club", "CLUB-1001");
    ok("Print job ticket asks getJobTicket for that order of that shop", same(of("getJobTicket").map(b => [b.orderId, b.org]), [["CLUB-1001", "club"]]));
    const p0 = prints[0] || {};
    ok("the ticket is printed from its own frame: one print, of the frame, never of the page", prints.length === 1 && mainPrints === 0 && frame && frame.tagName === "IFRAME" && p0.frame === frame);
    ok("the frame is hidden and out of the way (print-frame, aria-hidden, not tabbable, titled Print)", frame.className === "print-frame" && frame.getAttribute("aria-hidden") === "true" && frame.tabIndex === -1 && frame.title === "Print" &&
      /\.print-frame\{position:fixed; right:0; bottom:0; width:0; height:0; border:0;\}/.test(read("public/admin.css")));
    const fdoc = new JSDOM(`<body>${p0.html || ""}</body>`).window.document;
    ok("the frame holds only the ticket: one .jt-ticket article and nothing else", fdoc.body.children.length === 1 && fdoc.body.children[0].matches("article.jt-ticket") && /CLUB-1001/.test(fdoc.querySelector(".jt-title").textContent));
    ok("…titled for the order, body.print-doc.jt-print, admin.css its only stylesheet, no inline script or style", p0.title === "Job ticket — order CLUB-1001" && p0.bodyClass === "print-doc jt-print" &&
      same(p0.links, ["https://admin.example.com/admin.css"]) && p0.scripts === 0 && p0.styles === 0);
    ok("the page is never changed while it prints: no class on its body, no ticket in it", !/print/.test(p0.pageClass) && p0.pageHasPrintout === false && !q(".jt-ticket") && !q("#jtPrint") && !d.body.classList.contains("jt-printing"));
    ok("admin.css styles the ticket inside the frame (page breaks between orders) and has no rule hiding the page", /\.print-doc \.jt-ticket\{page-break-after:always; break-after:page;\}/.test(read("public/admin.css")) &&
      !/jt-printing|og-printing|#jtPrint|#ogSlipPrint/.test(read("public/admin.css")));
    ok("…the frame stays until the printing ends", frames(w).length === 1 && frame.isConnected);
    w.dispatchEvent(new w.Event("afterprint"));
    ok("…the page's own afterprint doesn't touch it", frame.isConnected);
    afterprint();
    ok("the frame's afterprint takes the frame away", !frame.isConnected && frames(w).length === 0);
    sent.length = 0;
    await w.showJobTicket_("club", ["CLUB-1001", "CLUB-1002", ""]);
    const p1 = prints[1] || {};
    ok("a list of orders: each read, printed together in one frame, one article (page) each", same(of("getJobTicket").map(b => b.orderId), ["CLUB-1001", "CLUB-1002"]) && (p1.html.match(/<article class="jt-ticket"/g) || []).length === 2 && prints.length === 2 && p1.title === "Job tickets — 2 orders");
    const frame2 = frames(w)[0];
    await w.showJobTicket_("club", "CLUB-1002");
    ok("printing again replaces the old frame (only one print frame)", frames(w).length === 1 && frames(w)[0] !== frame2 && !frame2.isConnected);
    afterprint();
    sent.length = 0;
    ok("nothing to print (no order, an empty list) asks nothing", (await w.showJobTicket_("club", "")) === null && (await w.showJobTicket_("club", [])) === null && sent.length === 0);
    sent.length = 0;
    const pa = w.showJobTicket_("club", "CLUB-1001"), pb = w.showJobTicket_("club", "CLUB-1002");
    const [a1, a2] = await Promise.all([pa, pb]);
    ok("a second Print while one is reading is ignored", a1 && a2 === null && of("getJobTicket").length === 1);
    afterprint();
    toasts.length = 0;
    const before = prints.length;
    ok("an order that isn't there: nothing printed, the server's words shown as an error", (await w.showJobTicket_("club", "CLUB-9999")) === null && !frames(w).length && prints.length === before && toasts.some(t => t.m === "Couldn't print the job ticket: That order wasn't found." && t.err));
    scripted.push({ action: "getJobTicket", body: { status: "ok" } });
    toasts.length = 0;
    await w.showJobTicket_("club", "CLUB-1001");
    ok("an answer with no ticket: 'Couldn't read the job ticket for order CLUB-1001.'", toasts.some(t => t.m === "Couldn't read the job ticket for order CLUB-1001." && t.err) && !frames(w).length);
    scripted.push({ action: "getJobTicket", body: { status: "ok", ticket: { orderId: "CLUB-1001", lines: [] } } });
    fp.onPrint = () => { throw new Error("no printer"); };
    await w.showJobTicket_("club", "CLUB-1001");
    ok("a ticket sent flat (not under ticket) still prints, and a browser with no printer doesn't break it", /class="jt-ticket"/.test(prints[prints.length - 1].html) && frames(w).length === 1);
    afterprint();
    ok("…and its frame still goes", !frames(w).length);
    fp.onPrint = null;
    const timers = [];
    const realST = w.setTimeout;
    w.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return 0; };
    await w.showJobTicket_("club", "CLUB-1001");
    w.setTimeout = realST;
    const late = timers.find(t => t.ms === 60000);
    ok("a browser that never says printing ended loses the frame after a minute", !!late && frames(w).length === 1 && (late.fn(), !frames(w).length));
    afterprint();
    ok("…and a later afterprint does nothing more", !frames(w).length);
    let printed = [];
    fp.onPrint = (fw) => { printed.push(true); Object.defineProperty(fw, "onafterprint", { configurable: true, value: undefined, writable: true }); };
    await w.showJobTicket_("club", "CLUB-1001");
    fp.onPrint = null;
    ok("a browser with no afterprint event at all prints, then takes the frame away at once", same(printed, [true]) && !frames(w).length);
    const st = timers.find(t => t.ms === 3000);
    ok("the frame prints once its stylesheet has loaded, with a 3-second fallback for one that never says", !!st);
    w.eval("window._toastWas = showToast; showToast = undefined;");
    let threw = false;
    try { await w.showJobTicket_("club", "CLUB-9999"); } catch (e) { threw = true; }
    w.eval("showToast = window._toastWas;");
    ok("with no toast to show, a failure is quiet", !threw && !frames(w).length);
    ok("in all of it the page itself was never printed", mainPrints === 0);
    fp.restore();
  }

  // ==== 3. Print job ticket buttons ===============================================================================
  console.log("\n=== Print job ticket on the Orders page: the order's actions ===");
  {
    // What an order offers (orderActionList_, which the row's ⋯ menu is drawn from): the pieces the Action cell used to
    // stack. The cell itself (adminActionCell) is now one primary action and a ⋯.
    const actionsHtml = (o) => w.orderActionList_({ orgId: "club" }, o, true).filter(a => a && a.cell === "action").map(a => a.html).join("");
    const cell = (o, role) => { if (role) signIn(role); const t = d.createElement("div"); t.innerHTML = actionsHtml(o); return t; };
    const paid = { orderId: "CLUB-1001", paid: true, items: [{ id: 1, productId: "cap" }] }, unpaid = { orderId: "CLUB-1009", paid: false, items: [{ id: 2, productId: "tee" }] };
    const btnOf = (t, a) => t.querySelector(`[data-admin-action="${a}"]`);
    ok("a paid order's actions have Print job ticket (orders.details read)", btnOf(cell(paid, admin), "printJobTicket_") && btnOf(cell(paid), "printJobTicket_").dataset.need === "orders.details:read");
    ok("an unpaid order's actions have it too", !!btnOf(cell(unpaid), "printJobTicket_"));
    ok("a downloads-only order has no job ticket", !btnOf(cell(Object.assign({}, paid, { digitalOnly: true })), "printJobTicket_") && !btnOf(cell(Object.assign({}, unpaid, { digitalOnly: true })), "printJobTicket_"));
    ok("a role without order details has no job ticket button", !btnOf(cell(unpaid, custom({ "orders.payments": "edit" })), "printJobTicket_"));

    console.log("\n=== Dates… on an unpaid order ===");
    const ud = btnOf(cell(unpaid, admin), "showOrderDates_");
    ok("an unpaid order's actions offer Dates… (after Mark as paid), marked orders.details:edit like its neighbours", ud && text(ud) === "Dates…" && ud.dataset.need === "orders.details:edit" && ud.dataset.order === "CLUB-1009" && ud.dataset.org === "club" &&
      text(cell(unpaid)).indexOf("Mark as paid") < text(cell(unpaid)).indexOf("Dates…"));
    ok("a paid order's actions still have it", !!btnOf(cell(paid), "showOrderDates_"));
    ok("Back office (orders.details edit) gets it on an unpaid order; Production (read only) doesn't", !!btnOf(cell(unpaid, api.DEFAULT_ROLES.staff), "showOrderDates_") && !btnOf(cell(unpaid, api.DEFAULT_ROLES.production), "showOrderDates_"));
    ok("a role with order details at read only: no Dates…, still Print job ticket", (() => { const t = cell(unpaid, custom({ "orders.details": "read" })); return !btnOf(t, "showOrderDates_") && !!btnOf(t, "printJobTicket_"); })());
    signIn(admin);
    { const t = d.createElement("div"); t.innerHTML = w.adminActionCell({ orgId: "club" }, unpaid);
      ok("the unpaid order's row itself shows Mark as paid and a ⋯ (Dates… and Print job ticket are on its menu)", t.querySelectorAll(".oa-primary").length === 1 &&
        t.querySelector(".oa-primary").dataset.adminAction === "markOrderPaid" && t.querySelectorAll(".oa-more").length === 1 && !btnOf(t, "showOrderDates_") && !btnOf(t, "printJobTicket_")); }
    const shown = [];
    const wasDates = w.showOrderDates_;
    w.showOrderDates_ = (org, id) => shown.push([org, id]);
    // The order's actions put in the document, so a click goes through the page's own dispatcher as the ⋯ menu's items do.
    const host = d.createElement("div"); host.innerHTML = actionsHtml(unpaid); d.body.appendChild(host);
    btnOf(host, "showOrderDates_").click();
    w.showOrderDates_ = wasDates;
    ok("clicking it opens that order's dates", same(shown, [["club", "CLUB-1009"]]));
    const printedBy = [];
    const wasShow = w.showJobTicket_;
    w.showJobTicket_ = (org, id) => { printedBy.push([org, id]); return null; };
    btnOf(host, "printJobTicket_").click();
    await pause(20);
    w.showJobTicket_ = wasShow;
    host.remove();
    ok("clicking Print job ticket prints that order of that shop", same(printedBy, [["club", "CLUB-1009"]]));
    ok("printJobTicket_ with no shop or no order does nothing", (await w.printJobTicket_("", "CLUB-1001")) === undefined && (await w.printJobTicket_("club", "")) === undefined);
  }
  {
    console.log("\n=== The job ticket file failing to load ===");
    const dom2 = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
      beforeParse(win) { win.scrollTo = () => {}; win.fetch = async () => reply(404, {}); } });
    await pause(150);
    await dom2.window.loadAdminScript();
    const w2 = dom2.window, t2 = [];
    w2.showToast = (m, e) => t2.push({ m: String(m), err: !!e });
    ticketScriptFails = true;
    const loadsBefore = ticketScriptLoads;
    await w2.printJobTicket_("club", "CLUB-1001");
    ok("a job ticket file that won't load: 'Couldn't load the job ticket', shown as an error", t2.some(t => t.m === "Couldn't load the job ticket" && t.err) && typeof w2.showJobTicket_ !== "function");
    ok("…and its script tag is taken away", !w2.document.querySelector('script[src="/admin-jobticket.js"]'));
    ticketScriptFails = false;
    const p = stubFramePrint(w2).prints;
    w2.adminApi_ = async () => ({ ticket: { orderId: "CLUB-1001", lines: [] } });
    await w2.printJobTicket_("club", "CLUB-1001");
    ok("the next Print tries the file again and prints", ticketScriptLoads === loadsBefore + 2 && typeof w2.showJobTicket_ === "function" && p.length === 1);
    dom2.window.close();
  }

  // ==== 3b. Print job tickets for the ticked orders ================================================================
  console.log("\n=== Print job tickets on the Orders page's bulk bar ===");
  {
    signIn(admin);
    const fp = stubFramePrint(w), prints = fp.prints;
    const frameDone = () => { const f = frames(w)[0]; if (f) f.contentWindow.dispatchEvent(new f.contentWindow.Event("afterprint")); };
    // The orders were placed in January 2026: the list's dates widened to the whole year (not the last 30 days).
    w._ordersFilter = Object.assign(w._ordersFilter || {}, { from: "2026-01-01", to: "2026-12-31" }); w._ordersFilterAuto_ = {};
    const drawOrders = async () => { app.innerHTML = ""; await w.renderAdminOrders(app, { orgId: "club", name: "Example Club" }); await wait(() => !!q("#bulkBar")); await idle(); };
    await drawOrders();
    const btn = () => q("#bulkTicketsBtn");
    const box = (id) => q(`.order-select[data-order="${id}"]`);
    const tickOnly = (ids) => { qa(".order-select").forEach(c => { c.checked = ids.includes(c.dataset.order); }); const c = box(ids[0]) || qa(".order-select")[0]; c.dispatchEvent(new w.Event("change", { bubbles: true })); };
    ok("the Orders page lists the club's orders with their tick boxes", !!box("CLUB-1001") && !!box("CLUB-1002") && !!box("CLUB-1009"));
    ok("the bulk bar has Print job tickets (orders.details read), nothing ticked: (0), off, saying why", !!btn() && btn().dataset.need === "orders.details:read" && text(btn()) === "Print job tickets (0)" &&
      btn().disabled && btn().title === "Tick the orders whose job tickets to print");
    const cached = (id) => w._ordersCache.club.find(o => o.orderId === id);
    cached("CLUB-1009").digitalOnly = true;   // downloads only: nothing to make
    tickOnly(["CLUB-1001", "CLUB-1002", "CLUB-1009"]);
    ok("three ticked, one of them downloads only: “Print job tickets (2)”, on", text(btn()) === "Print job tickets (2)" && !btn().disabled && /2 ticked orders/.test(btn().title) && q("#bulkBar").style.display !== "none");
    tickOnly(["CLUB-1009"]);
    ok("only the downloads-only order ticked: (0), off, saying none has anything to make", text(btn()) === "Print job tickets (0)" && btn().disabled && btn().title === "None of the ticked orders has anything to make (downloads only, or voided)");
    toasts.length = 0;
    await w.printJobTicketsSelected_();
    ok("…and asked anyway, it says so and opens nothing", toasts.some(t => t.m === "None of the ticked orders has anything to make." && t.err) && !q(".jt-choose"));
    tickOnly([]);
    toasts.length = 0;
    await w.printJobTicketsSelected_();
    ok("nothing ticked: “No orders selected.”", toasts.some(t => t.m === "No orders selected." && t.err) && !q(".jt-choose"));
    // By role: the button follows orders.details read.
    signIn(custom({ "orders.details": "read" })); await drawOrders();
    ok("a role with order details at read only has the button", !!btn() && !btn().hasAttribute("data-perm-off"));
    signIn(custom({ "orders.payments": "edit" })); await drawOrders();
    ok("a role without order details has no Print job tickets", !btn());
    signIn(admin); await drawOrders();
    w._ordersCache.club.find(o => o.orderId === "CLUB-1009").digitalOnly = true;

    // The choice: one ticket a page or several, kept in this browser.
    try { w.localStorage.removeItem("odd_jobticket_layout"); } catch (e) { /* none */ }
    tickOnly(["CLUB-1001", "CLUB-1002", "CLUB-1009"]);
    sent.length = 0;
    btn().click();
    await wait(() => !!q(".jt-choose"));
    const win = () => q(".jt-choose");
    const radio = (v) => win().querySelector(`input[name="jtLayout"][value="${v}"]`);
    ok("Print job tickets opens a window: “Print job tickets — 2 orders”, as a dialog", !!win() && text(win().querySelector("[data-dialog-title]")) === "Print job tickets — 2 orders" && win().getAttribute("role") === "dialog");
    ok("…saying the downloads-only order is left out", text(win().querySelector(".jt-choose-skip")) === "1 order has nothing to make and is left out.");
    ok("…One ticket per page or Several per page, one per page picked the first time", !!radio("one") && !!radio("several") && radio("one").checked && !radio("several").checked &&
      /One ticket per page/.test(text(win())) && /Several per page/.test(text(win())));
    radio("several").checked = true;
    win().querySelector(".admin-pass-submit").click();
    await wait(() => prints.length === 1); await idle();
    const p0 = prints[0] || { html: "" };
    ok("Several per page: each ticket read (not the downloads-only order), the window gone", same(of("getJobTicket").map(b => [b.orderId, b.org]).sort(), [["CLUB-1001", "club"], ["CLUB-1002", "club"]]) && !q(".jt-choose"));
    const pageOrder = qa(".order-select").map(c => c.dataset.order).filter(id => id === "CLUB-1001" || id === "CLUB-1002");
    ok("…all printed in one frame, two tickets in the list's order, barcodes kept, body.jt-compact", frames(w).length === 1 && p0.bodyClass === "print-doc jt-print jt-compact" && p0.title === "Job tickets — 2 orders" &&
      same((p0.html.match(/<div class="jt-title">[^<]*/g) || []).map(x => x.replace(/.*>/, "").trim()), pageOrder.map(id => "Job ticket — order " + id)) && (p0.html.match(/class="jt-barcode"/g) || []).length >= 4 && p0.pageHasPrintout === false);
    let kept = null; try { kept = w.localStorage.getItem("odd_jobticket_layout"); } catch (e) { /* none */ }
    ok("…and the choice is kept in this browser", kept === "several");
    const css = read("public/admin.css");
    ok("admin.css: several per page forces no page break and never splits a ticket; one per page breaks after each",
      /\.print-doc\.jt-compact \.jt-ticket\{page-break-after:auto; break-after:auto; break-inside:avoid; page-break-inside:avoid;/.test(css) && /\.print-doc \.jt-ticket\{page-break-after:always; break-after:page;\}/.test(css));
    frameDone();
    btn().click();
    await wait(() => !!q(".jt-choose"));
    ok("next time Several per page is picked already", radio("several").checked && !radio("one").checked);
    radio("one").checked = true;
    win().querySelector(".admin-pass-submit").click();
    await wait(() => prints.length === 2); await idle();
    ok("One ticket per page: one frame, a page each (no jt-compact), and that choice kept", prints[1].bodyClass === "print-doc jt-print" && (prints[1].html.match(/<article class="jt-ticket"/g) || []).length === 2 &&
      (() => { try { return w.localStorage.getItem("odd_jobticket_layout") === "one"; } catch (e) { return true; } })());
    frameDone();

    // A big batch: read 4 at a time, saying how far it has got.
    const realApi = w.adminApi_;
    let live = 0, most = 0;
    const statuses = [];
    w.adminApi_ = async (b) => { live++; most = Math.max(most, live); statuses.push(text(q(".jt-choose-status"))); await pause(5); try { return await realApi(b); } finally { live--; } };
    const many = Array.from({ length: 10 }, (_, i) => ({ orgId: "club", orderId: i % 2 ? "CLUB-1002" : "CLUB-1001" }));
    const pBig = w.printJobTicketsChoose_(many, 0);
    await wait(() => !!q(".jt-choose"));
    ok("a window for 10 says nothing is left out", !q(".jt-choose-skip") && text(q(".jt-choose [data-dialog-title]")) === "Print job tickets — 10 orders");
    q(".jt-choose .admin-pass-submit").click();
    const bigFrame = await pBig;
    w.adminApi_ = realApi;
    ok("10 tickets: read at most 4 at a time, all 10 printed in one frame, in order", most === 4 && prints.length === 3 && (prints[2].html.match(/<article class="jt-ticket"/g) || []).length === 10 && bigFrame && bigFrame.tagName === "IFRAME" &&
      /CLUB-1001[\s\S]*CLUB-1002[\s\S]*CLUB-1001/.test(prints[2].html));
    ok("…saying “Reading 0 of 10…”, then how many are read", statuses[0] === "Reading 0 of 10…" && statuses.some(s => /^Reading [1-9] of 10…$/.test(s)));
    frameDone();

    // A ticket that can't be read: the order named, nothing printed, the window stays to try again or cancel.
    const pBad = w.printJobTicketsChoose_([{ orgId: "club", orderId: "CLUB-1001" }, { orgId: "club", orderId: "CLUB-9999" }], 0);
    await wait(() => !!q(".jt-choose"));
    q(".jt-choose .admin-pass-submit").click();
    await wait(() => text(q(".jt-choose-err")) !== ""); await idle();
    ok("one ticket that can't be read: the window names the order and prints nothing", text(q(".jt-choose-err")) === "Couldn't read the job ticket for order CLUB-9999: That order wasn't found. Nothing was printed." &&
      prints.length === 3 && !frames(w).length && !q(".jt-choose .admin-pass-submit").disabled && text(q(".jt-choose-status")) === "");
    q(".jt-choose .admin-pass-cancel").click();
    ok("…Cancel closes it, nothing printed", (await pBad) === null && !q(".jt-choose") && prints.length === 3);

    // At most 100 at a time.
    tickOnly(["CLUB-1001"]);
    const extra = Array.from({ length: 100 }, (_, i) => { const c = d.createElement("input"); c.type = "checkbox"; c.className = "order-select"; c.dataset.org = "club"; c.dataset.order = "X-" + i; c.checked = true; c.hidden = true; q("#adminPanel").appendChild(c); return c; });
    toasts.length = 0; sent.length = 0;
    await w.printJobTicketsSelected_();
    ok("101 to print: “Up to 100 job tickets can be printed at a time — 101 are ticked. …”, nothing read or opened", toasts.some(t => t.m === "Up to 100 job tickets can be printed at a time — 101 are ticked. Untick some and print the rest after." && t.err) &&
      !of("getJobTicket").length && !q(".jt-choose"));
    extra.forEach(c => c.remove());
    ok("in all of it the page itself was never printed and never held a ticket", prints.every(p => p.pageHasPrintout === false && !/print/.test(p.pageClass)));
    fp.restore();
  }

  // ==== 4. The Run order: cards, links, scanning ==================================================================
  console.log("\n=== The Run order's cards: Open order and Print job ticket ===");
  const store = (k, v) => { try { if (v === undefined) w.localStorage.removeItem(k); else w.localStorage.setItem(k, v); } catch (e) { /* none */ } };
  const load = async () => { sent.length = 0; toasts.length = 0; await w.renderRunOrder(app); await idle(); };
  const cardsOf = () => qa("#roBody .run-job-card, #roBody .ro-card").map(el => el.dataset.roOrder + "/" + (el.classList.contains("run-job-card") ? "embroidery" : el.dataset.type));
  const opened = [];
  w.openOrderFromDashboard_ = async (org, id, placed) => { opened.push([org, id, placed]); };
  store("odd_runorder_type", "all"); store("odd_runorder_sort", "due");
  await load();
  ok("the Run order lists the embroidery, DTF and screen print cards of the paid orders (not the unpaid one)", same(cardsOf().sort(), ["BAND-2001/screenprint", "CLUB-1001/embroidery", "CLUB-1001/embroidery", "CLUB-1001/embroidery", "CLUB-1002/dtf"]));
  const cardOf = (id, type) => qa("#roBody .run-job-card, #roBody .ro-card").find(el => el.dataset.roOrder === id && (type === "embroidery" ? el.classList.contains("run-job-card") : el.dataset.type === type));
  for (const [id, type, org, placed] of [["CLUB-1001", "embroidery", "club", "2026-01-05T05:30:00Z"], ["CLUB-1002", "dtf", "club", "2026-01-06T05:59:00Z"], ["BAND-2001", "screenprint", "band", "2026-01-07T06:00:00Z"]]) {
    const c = cardOf(id, type);
    const link = c && c.querySelector("a.ro-open-order");
    const tk = c && c.querySelector(".ro-ticket-btn");
    ok(`a ${type} card has 'Open order ${id}' and Print job ticket`, link && text(link) === "Open order " + id && link.dataset.org === org && tk && text(tk) === "Print job ticket" && tk.dataset.need === "orders.details:read");
    opened.length = 0;
    const ev = new w.MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(ev);
    ok(`…Open order goes to that order on the Orders page (shop, order, placed) instead of following the link`, same(opened, [[org, id, placed]]) && ev.defaultPrevented);
  }
  {
    const printedBy = [];
    const wasShow = w.showJobTicket_;
    w.showJobTicket_ = (org, id) => { printedBy.push([org, id]); return null; };
    cardOf("BAND-2001", "screenprint").querySelector(".ro-ticket-btn").click();
    await pause(20);
    w.showJobTicket_ = wasShow;
    ok("a card's Print job ticket prints that card's order", same(printedBy, [["band", "BAND-2001"]]));
  }
  {
    const links = (c) => w.runCardLinks_(c);
    const c = { orgId: "club", orderId: "CLUB-<1>", placedAt: "" };
    ok("the link and button are text-safe", !/CLUB-<1>/.test(links(c)) && /Open order CLUB-&lt;1&gt;/.test(links(c)));
    signIn(custom({ "run.queue": "read", "run.runs": "edit", "transfer.queue": "read" }));
    ok("a role that can't open Orders and has no order details gets neither (no empty row)", links(c) === "");
    signIn(custom({ "run.queue": "read", "orders.payments": "read" }));
    ok("a role that can open Orders but not read order details: Open order only, no dot", /ro-open-order/.test(links(c)) && !/ro-ticket-btn/.test(links(c)) && !/aria-hidden/.test(links(c)));
    signIn(custom({ "run.queue": "read", "orders.details": "read" }));
    ok("with order details: Open order · Print job ticket", /^<div class="ro-links"><a href="#orders" class="ro-open-order"[^>]*>Open order CLUB-&lt;1&gt;<\/a><span aria-hidden="true">·<\/span><button[^>]*class="ro-link-btn ro-ticket-btn"[^>]*>Print job ticket<\/button><\/div>$/.test(links(c)));
    w.eval("window._canOpenWas = adminCanOpen_; adminCanOpen_ = undefined;");
    const noHelper = links(c);
    w.eval("adminCanOpen_ = window._canOpenWas;");
    signIn(admin);
    ok("where the page can't say whether Orders opens, the link is shown", /ro-open-order/.test(noHelper));
  }

  console.log("\n=== Scanning: the Scan box ===");
  await load();
  const scanBox = () => q("#roScan");
  const scanBar = () => q(".ro-scan-bar");
  const hits = () => qa(".ro-scan-hit").map(el => el.dataset.roOrder + "/" + el.dataset.roItem);
  ok("the bar has a Scan box (named for screen readers) and a Scan button", scanBox() && scanBox().getAttribute("aria-label") === "Scan or type an order number" && scanBox().placeholder === "Scan a job ticket" && text(q("#roScanBtn")) === "Scan" && !scanBar());
  const typeScan = (v) => { scanBox().value = v; const ev = new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }); scanBox().dispatchEvent(ev); return ev; };
  sent.length = 0;
  let ev = typeScan("CLUB-1002");
  await idle();
  ok("Enter in the Scan box with an order number shows only that order's cards, without asking the server", same(cardsOf(), ["CLUB-1002/dtf"]) && sent.length === 0 && ev.defaultPrevented && scanBox().value === "");
  ok("a bar says 'Showing order CLUB-1002 · Show all'", scanBar() && text(scanBar()) === "Showing order CLUB-1002 · Show all" && scanBar().getAttribute("role") === "status");
  ok("the order's cards are marked", same(hits(), ["CLUB-1002/" + dtfItem]));
  ok("while scanned, the Paid-not-yet-run and waiting lists are left out", !/Paid, not yet run/.test(text(q("#roBody"))));
  q("#roScanAll").click();
  ok("Show all brings every card back and drops the bar", cardsOf().length === 5 && !scanBar() && hits().length === 0);
  typeScan("CLUB-1001/" + capItem);
  ok("an order/line scan shows the order and marks that line's cards", same(cardsOf(), ["CLUB-1001/embroidery", "CLUB-1001/embroidery", "CLUB-1001/embroidery"]) && hits().length === 3 && hits().every(h => h === "CLUB-1001/" + capItem));
  typeScan("CLUB-1001/999");
  ok("an order/line scan for a line not on the page still marks the order's cards", hits().length === 3);
  typeScan("band-2001");
  ok("a scan in the wrong case still finds the order (a scanner may shift letters), named as it is", same(cardsOf(), ["BAND-2001/screenprint"]) && text(scanBar()) === "Showing order BAND-2001 · Show all");
  q('.ro-filter[data-type="dtf"]').click();
  ok("choosing a type button ends the scan and filters by type", same(cardsOf(), ["CLUB-1002/dtf"]) && !scanBar());
  q('.ro-filter[data-type="all"]').click();
  typeScan("CLUB-1002");
  w.eval("window._roCtx.draw()");
  ok("the scan stays while the page redraws", same(cardsOf(), ["CLUB-1002/dtf"]));
  sql("UPDATE orders SET voidedAt='2026-01-09T00:00:00Z' WHERE orderId='CLUB-1002'");
  await w.renderRunOrder(app, { soft: true }); await idle();
  sql("UPDATE orders SET voidedAt=NULL WHERE orderId='CLUB-1002'");
  ok("a scanned order that leaves the Run order on a refresh: the scan ends and the rest are shown", !scanBar() && cardsOf().length === 4);
  await load();
  ok("opening the page again starts with no scan", !scanBar() && cardsOf().length === 5);
  scanBox().focus();
  q("#roScanBtn").click();
  ok("the Scan button with an empty box puts the cursor in the box", d.activeElement === scanBox() && !scanBar());
  scanBox().value = "  CLUB-1002 ";
  q("#roScanBtn").click();
  ok("the Scan button with a number scans it (spaces trimmed)", same(cardsOf(), ["CLUB-1002/dtf"]) && scanBox().value === "");
  q("#roScanAll").click();
  scanBox().value = "CLUB";
  scanBox().dispatchEvent(new w.KeyboardEvent("keydown", { key: "a", bubbles: true }));
  ok("other keys in the box just type", scanBox().value === "CLUB" && !scanBar());

  console.log("\n=== Scanning: an order not on the Run order, or no order ===");
  opened.length = 0; toasts.length = 0; sent.length = 0;
  typeScan("CLUB-1009");
  await idle();
  ok("an order with nothing on the Run order is looked up with findOrder", same(of("findOrder").map(b => b.orderId), ["CLUB-1009"]));
  ok("…opened on the Orders page (its shop, number and placed date), and the toast says why", same(opened, [["club", "CLUB-1009", "2026-01-08T05:00:00Z"]]) && toasts.some(t => t.m === "Order CLUB-1009 has nothing on the Run order — opening it on Orders." && !t.err));
  opened.length = 0; toasts.length = 0;
  typeScan("club-1009/4");
  await idle();
  ok("a line scan in another case opens the order as it is named", same(opened, [["club", "CLUB-1009", "2026-01-08T05:00:00Z"]]));
  opened.length = 0; toasts.length = 0;
  typeScan("CLUB-4040");
  await idle();
  ok("an unknown order: the toast 'No order CLUB-4040', as an error, nothing opened", toasts.some(t => t.m === "No order CLUB-4040" && t.err) && opened.length === 0);
  toasts.length = 0; sent.length = 0;
  typeScan("not an order!");
  await idle();
  ok("text that can't be an order number: 'No order not an order!' without asking the server", toasts.some(t => t.m === "No order not an order!" && t.err) && of("findOrder").length === 0);
  toasts.length = 0;
  typeScan("X".repeat(70) + " " + "Y".repeat(30));
  ok("a long bad scan is cut to 80 characters in the message", toasts.some(t => t.m === "No order " + "X".repeat(70) + " " + "Y".repeat(9)));
  toasts.length = 0; sent.length = 0;
  typeScan("   ");
  ok("an empty scan does nothing", toasts.length === 0 && sent.length === 0);
  scripted.push({ action: "findOrder", status: 500, body: { status: "error", message: "The server is busy" } });
  toasts.length = 0;
  typeScan("CLUB-1009"); await idle();
  ok("a findOrder failure shows its own words", toasts.some(t => t.m === "The server is busy" && t.err) && opened.length === 0);
  scripted.push({ action: "findOrder", status: 500, body: { status: "error", message: "" } });
  toasts.length = 0;
  typeScan("CLUB-1009"); await idle();
  ok("a failure with no words of its own shows the page's 'Request failed'", toasts.some(t => t.m === "Request failed" && t.err) && opened.length === 0);
  {
    const realApi = w.adminApi_;
    w.adminApi_ = async () => { throw new Error(""); };
    toasts.length = 0;
    await w.runScan_("CLUB-1009");
    w.adminApi_ = async () => { throw new Error("Unknown order"); };
    await w.runScan_("CLUB-1009");
    w.adminApi_ = async () => null;
    await w.runScan_("CLUB-1009");
    w.adminApi_ = realApi;
    ok("a lookup that fails with no message, or says unknown order, or answers nothing: 'No order CLUB-1009' each time", toasts.length === 3 && toasts.every(t => t.m === "No order CLUB-1009" && t.err) && opened.length === 0);
  }
  scripted.push({ action: "findOrder", body: { status: "ok", orderId: "CLUB-1009" } });
  toasts.length = 0;
  typeScan("CLUB-1009"); await idle();
  ok("an answer with no shop says 'No order CLUB-1009'", toasts.some(t => t.m === "No order CLUB-1009" && t.err) && opened.length === 0);
  scripted.push({ action: "findOrder", body: { status: "ok", orgId: "club" } });
  toasts.length = 0;
  typeScan("CLUB-1009"); await idle();
  ok("an answer naming only the shop opens the scanned number with no placed date", same(opened, [["club", "CLUB-1009", ""]]));
  opened.length = 0;
  {
    const r = await call({ action: "findOrder", orderId: "CLUB-1009/12" });
    const bad = await call({ action: "findOrder", orderId: "not one!" });
    const none = await call({ action: "findOrder", orderId: "CLUB-4040" });
    ok("findOrder: an order/line finds the order; a bad number is 400; an unknown one 404 'No order CLUB-4040.'", r.body.orgId === "club" && r.body.orderId === "CLUB-1009" && bad.status === 400 && none.status === 404 && none.body.message === "No order CLUB-4040.");
    globalThis.__role429 = api.DEFAULT_ROLES.production;
    const prod = await call({ action: "findOrder", orderId: "CLUB-1001" });
    const prodT = await call({ action: "getJobTicket", orderId: "CLUB-1001", org: "club" });
    globalThis.__role429 = custom({ "run.queue": "read" });
    const noRead = await call({ action: "findOrder", orderId: "CLUB-1001" });
    globalThis.__role429 = admin;
    ok("Production may look an order up and read its ticket; a role without order details may not", prod.status === 200 && prodT.status === 200 && noRead.status === 403);
  }
  toasts.length = 0; sent.length = 0;
  w.eval("window._roCtxWas = window._roCtx; window._roCtx = null;");
  await w.runScan_("CLUB-1001"); await idle();
  w.eval("window._roCtx = window._roCtxWas;");
  ok("with no Run order drawn, a scan of an order goes to findOrder too", of("findOrder").length === 1 && opened.length === 1);
  opened.length = 0;

  console.log("\n=== Scanning: the scanner typing anywhere on the page ===");
  {
    await load();
    const scans = [];
    const realScan = w.runScan_;
    w.runScan_ = (t) => scans.push(t);
    let clock = 1000000;
    const realNow = w.Date.now;
    w.Date.now = () => clock;
    const key = (k, target, extra) => { const e = new w.KeyboardEvent("keydown", Object.assign({ key: k, bubbles: true, cancelable: true }, extra || {})); (target || d.body).dispatchEvent(e); return e; };
    const burst = (s, gap, target) => { let last; for (const ch of s) { clock += gap; last = key(ch, target); } clock += gap; return key("Enter", target); };
    let e = burst("CLUB-1002", 8);
    ok("keys arriving under 50 ms apart and ending in Enter are a scan", same(scans, ["CLUB-1002"]) && e.defaultPrevented);
    scans.length = 0;
    burst("CLUB-1002", 60);
    ok("typing by hand (60 ms apart) is not", scans.length === 0);
    burst("CLUB-1002", 49);
    ok("49 ms apart still is", same(scans, ["CLUB-1002"]));
    scans.length = 0;
    burst("AB", 5);
    ok("fewer than 3 characters is not a scan", scans.length === 0);
    burst("ABC", 5);
    ok("3 characters is", same(scans, ["ABC"]));
    scans.length = 0;
    clock += 1000; key("C"); clock += 5; key("L"); clock += 5; key("Shift"); clock += 5; key("U"); clock += 5; key("B"); clock += 5; key("Enter");
    ok("a key that types nothing (Shift) is skipped without breaking the burst", same(scans, ["CLUB"]));
    scans.length = 0;
    clock += 1000; key("C"); clock += 5; key("L"); clock += 5; key("U", null, { ctrlKey: true }); clock += 5; key("B"); clock += 5; key("Enter");
    ok("a key with Ctrl starts again (what came before is dropped)", scans.length === 0);
    clock += 1000; key("C"); clock += 5; key("L"); clock += 5; key("U", null, { metaKey: true }); clock += 5; key("B"); clock += 5; key("1"); clock += 5; key("Enter");
    clock += 1000; key("C"); clock += 5; key("L"); clock += 5; key("U", null, { altKey: true }); clock += 5; key("B"); clock += 5; key("1"); clock += 5; key("Enter");
    ok("…so does one with Cmd or Alt (only the keys after it count, too few to be a scan)", scans.length === 0);
    scans.length = 0;
    const other = d.createElement("input"); app.appendChild(other);
    burst("CLUB-1002", 5, other);
    const ta = d.createElement("textarea"); app.appendChild(ta);
    burst("CLUB-1002", 5, ta);
    const sel = d.createElement("select"); app.appendChild(sel);
    burst("CLUB-1002", 5, sel);
    const ce = d.createElement("div"); ce.contentEditable = "true"; Object.defineProperty(ce, "isContentEditable", { value: true }); app.appendChild(ce);
    burst("CLUB-1002", 5, ce);
    ok("keys typed into a text box, text area, list or editable text are left alone", scans.length === 0);
    other.remove(); ta.remove(); sel.remove(); ce.remove();
    const dlg = d.createElement("div"); dlg.setAttribute("role", "dialog"); dlg.setAttribute("aria-modal", "true"); d.body.appendChild(dlg);
    burst("CLUB-1002", 5);
    dlg.remove();
    ok("…and while a window is open over the page", scans.length === 0);
    burst("CLUB-1001/" + capItem, 5);
    ok("a scanner's / inside a burst stays part of the text", same(scans, ["CLUB-1001/" + capItem]));
    scans.length = 0;
    d.activeElement && d.activeElement.blur && d.activeElement.blur();
    clock += 1000;
    e = key("/");
    ok("/ typed by hand puts the cursor in the Scan box", d.activeElement === scanBox() && e.defaultPrevented);
    scanBox().blur();
    const bar = q("#roBar"), keep = bar.innerHTML; bar.innerHTML = "";
    clock += 1000;
    e = key("/");
    ok("with no Scan box, / is left alone", !e.defaultPrevented);
    bar.innerHTML = keep;
    const body = q("#roBody"); body.id = "roBodyAway";
    burst("CLUB-1002", 5);
    body.id = "roBody";
    ok("off the Run order the keys are left alone", scans.length === 0);
    clock += 1000; key("A"); clock += 5; key("B"); body.id = "roBodyAway"; clock += 5; key("C"); body.id = "roBody"; clock += 5; key("D"); clock += 5; key("Enter");
    ok("…and what was gathered before leaving it is dropped", scans.length === 0);
    const before = scans.length;
    w.runScanWire_();
    burst("CLUB-1002", 5);
    ok("the listener is added once however often the page opens", scans.length === before + 1);
    w.Date.now = realNow;
    w.runScan_ = realScan;
  }

  // ==== 5. Run order choices on the account =======================================================================
  console.log("\n=== The Run order's choices kept on the account ===");
  {
    const prefs = () => w.eval("adminPrefs");
    const setPrefs = (p) => w.eval("adminPrefs = " + JSON.stringify(p));
    const onFilter = () => qa(".ro-filter.on").map(b => b.dataset.type).join();
    // No account (a passphrase sign-in): this browser only.
    signIn(admin, { role: "admin" });
    setPrefs(null); prefSaves.length = 0;
    store("odd_runorder_type", "dtf"); store("odd_runorder_sort", "customer");
    await load();
    ok("without an account the choice comes from this browser", onFilter() === "dtf" && q("#roSort").value === "customer" && prefSaves.length === 0);
    q('.ro-filter[data-type="screenprint"]').click();
    ok("…and is kept there, nothing sent to the account", w.localStorage.getItem("odd_runorder_type") === "screenprint" && prefSaves.length === 0);
    // An account with nothing saved: the choice made in this browser moves onto it once.
    signIn(admin, { id: 4, role: "admin", email: "pat@example.com" });
    setPrefs({ home: { hidden: ["sales"] } }); prefSaves.length = 0;
    store("odd_runorder_type", "dtf"); store("odd_runorder_sort", "customer");
    await load();
    await idle();
    ok("signed in with an account that has no saved choice: this browser's choice is sent with savePrefs", same(prefSaves.map(b => [b.action, b.key, b.prefs]), [["savePrefs", "cookie", { runorder: { type: "dtf", sort: "customer" } }]]));
    ok("…and the page follows it", onFilter() === "dtf" && q("#roSort").value === "customer" && same(prefs().runorder, { type: "dtf", sort: "customer" }));
    prefSaves.length = 0;
    await load();
    ok("it is moved once: opening the page again sends nothing", prefSaves.length === 0);
    // The account's choice wins over this browser's.
    setPrefs({ runorder: { type: "screenprint", sort: "order" } });
    store("odd_runorder_type", "dtf"); store("odd_runorder_sort", "customer");
    await load();
    ok("the account's choice wins over this browser's", onFilter() === "screenprint" && q("#roSort").value === "order" && prefSaves.length === 0);
    q('.ro-filter[data-type="embroidery"]').click();
    await idle();
    ok("choosing a type saves it on the account with the sort kept", same(prefSaves.map(b => b.prefs), [{ runorder: { type: "embroidery", sort: "order" } }]) && w.localStorage.getItem("odd_runorder_type") === "embroidery");
    prefSaves.length = 0;
    q('.ro-filter[data-type="embroidery"]').click();
    await idle();
    ok("choosing the one already saved sends nothing", prefSaves.length === 0);
    q("#roSort").value = "blank"; q("#roSort").dispatchEvent(new w.Event("change"));
    await idle();
    ok("changing Order by saves it with the type kept", same(prefSaves.map(b => b.prefs), [{ runorder: { type: "embroidery", sort: "blank" } }]));
    // An account choice that isn't allowed any more: this browser's, else the default.
    setPrefs({ runorder: { type: "laser", sort: "weight" } });
    store("odd_runorder_type", "dtf"); store("odd_runorder_sort", "zzz");
    await load();
    ok("a saved choice that isn't a type or sort here falls back to this browser's, then the default", onFilter() === "dtf" && q("#roSort").value === "due");
    setPrefs({ runorder: "dtf" });
    prefSaves.length = 0;
    await load();
    ok("a saved choice that isn't an object is not used (and not overwritten by a move)", onFilter() === "dtf" && prefSaves.length === 0);
    // A save that fails: this browser keeps the choice.
    setPrefs({ runorder: { type: "all", sort: "due" } });
    prefsAnswer = () => reply(500, { status: "error", message: "Down" });
    await load();
    q('.ro-filter[data-type="dtf"]').click();
    await idle();
    ok("a save the server refuses still changes this visit, and this browser keeps it", onFilter() === "dtf" && w.localStorage.getItem("odd_runorder_type") === "dtf" && prefSaves.length >= 1);
    ok("runPrefSave_ says false for a refused save, a broken answer, or no connection", await (async () => {
      const a = await w.runPrefSave_({ type: "all", sort: "due" });
      prefsAnswer = () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } });
      const b = await w.runPrefSave_({ type: "all", sort: "due" });
      prefsAnswer = () => { throw new Error("offline"); };
      const c = await w.runPrefSave_({ type: "all", sort: "due" });
      prefsAnswer = () => reply(200, { status: "ok" });
      const kept = JSON.stringify(prefs());
      const e2 = await w.runPrefSave_({ type: "all", sort: "due" });
      return a === false && b === false && c === false && e2 === true && JSON.stringify(prefs()) === kept;
    })());
    prefsAnswer = () => reply(200, { status: "ok", prefs: { runorder: { type: "screenprint", sort: "customer" }, home: { hidden: [] } } });
    ok("a kept save takes the server's cleaned prefs", (await w.runPrefSave_({ type: "x" })) === true && same(prefs().runorder, { type: "screenprint", sort: "customer" }));
    prefsAnswer = null;
    // Nothing chosen in this browser: nothing to move.
    setPrefs({}); prefSaves.length = 0;
    store("odd_runorder_type", undefined); store("odd_runorder_sort", undefined);
    await load();
    ok("an account with nothing saved and nothing in this browser: no save, All and Due date", prefSaves.length === 0 && onFilter() === "all" && q("#roSort").value === "due");
    setPrefs(null);
    store("odd_runorder_sort", "customer");
    await load(); await idle();
    ok("only a sort in this browser moves as the sort with All", same(prefSaves.map(b => b.prefs), [{ runorder: { type: "all", sort: "customer" } }]));
    prefSaves.length = 0;
    setPrefs(null); store("odd_runorder_sort", undefined); store("odd_runorder_type", "dtf");
    await load(); await idle();
    ok("only a type moves as the type with Due date", same(prefSaves.map(b => b.prefs), [{ runorder: { type: "dtf", sort: "due" } }]));
    // The browser keeps nothing (a private window): the choice still works this visit and goes onto the account.
    prefSaves.length = 0;
    setPrefs({ runorder: { type: "all", sort: "due" } });
    const was = Object.getOwnPropertyDescriptor(w, "localStorage");
    Object.defineProperty(w, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
    await load();
    q('.ro-filter[data-type="screenprint"]').click();
    await idle();
    ok("with no browser storage the choice still saves on the account", onFilter() === "screenprint" && same(prefSaves.map(b => b.prefs), [{ runorder: { type: "screenprint", sort: "due" } }]));
    signIn(admin, { role: "admin" });
    q('.ro-filter[data-type="dtf"]').click();
    ok("…and without an account it is kept for this visit only", onFilter() === "dtf" && w.runPref_("type", ["all", "dtf"], "all") === "dtf");
    Object.defineProperty(w, "localStorage", was);
    signIn(admin, { id: 4, role: "admin", email: "pat@example.com" });
    setPrefs({ runorder: { type: "embroidery", sort: "due" } }); prefSaves.length = 0;
    await w.renderRunOrder(app, { type: "dtf" }); await idle();
    ok("#runtransfer (the DTF filter) saves DTF on the account too", onFilter() === "dtf" && same(prefSaves.map(b => b.prefs), [{ runorder: { type: "dtf", sort: "due" } }]));
    signIn(admin);
    setPrefs(null);
  }

  // ==== 6. Transfers in the menu with DTF off =====================================================================
  console.log("\n=== Transfers in the menu while stock is left ===");
  {
    const transfersInMenu = () => { w.renderAdminNav(); return qa('#adminNav .admin-nav-row [data-h="transfers"], #adminNav .admin-nav-dropdown [data-h="transfers"], #adminNav [data-h="transfers"]').length > 0; };
    w.eval("window._decorationTypes = ['embroidery', 'dtf']; delete window._transferStockLeft; siteInfo_ = {};");
    ok("with DTF on, Transfers is in the menu", transfersInMenu() && w.adminCanOpen_("transfers") === true);
    w.eval("window._decorationTypes = ['embroidery'];");
    ok("with DTF off and nothing said about stock, it is not", !transfersInMenu() && w.decorationPageOn_("transfers") === false);
    w.eval("window._transferStockLeft = true;");
    ok("with DTF off and transfer stock left, it is", transfersInMenu() && w.decorationPageOn_("#transfers") === true);
    w.eval("window._transferStockLeft = false; siteInfo_ = { transferStockLeft: true };");
    ok("the server's latest word (none left) wins over the catalog's", !transfersInMenu());
    w.eval("delete window._transferStockLeft;");
    ok("with no word from getDecorationSettings, the admin catalog's site.transferStockLeft is used", transfersInMenu() && w.transferStockLeft_() === true);
    w.eval("siteInfo_ = { transferStockLeft: 'yes' };");
    ok("…only when it is exactly true", w.transferStockLeft_() === false);
    ok("other DTF-only pages don't follow the transfer stock", (w.eval("window._transferStockLeft = true;"), w.decorationPageOn_("machines") === true && w.decorationPageOn_("hoops") === true));
    // At sign-in: one getDecorationSettings when DTF is off or unknown, from the real server.
    w.eval("delete window._transferStockLeft; siteInfo_ = {}; window._decorationTypes = undefined; window._campaignsReady = false;");
    sent.length = 0;
    await w.navSignInLoads_(); await idle();
    ok("at sign-in with DTF not known, getDecorationSettings is asked once, and no stock means false", of("getDecorationSettings").length === 1 && w.eval("window._transferStockLeft") === false);
    sql("INSERT INTO transfers (name, description, orgIdsJson, quantity, purchasePriceCents, visible, sortOrder, createdAt, updatedAt) VALUES ('Reorder QR','', '[]', 4, 50, 1, 0, 't', 't')");
    w.eval("delete window._transferStockLeft;");
    sent.length = 0;
    await w.loadDecorationTypes_(true);
    ok("with a transfer in stock the server says so (transferStockLeft true)", w.eval("window._transferStockLeft") === true);
    sql("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('decorationTypes', ?)", JSON.stringify(["embroidery", "screenprint"]));
    await w.loadDecorationTypes_(true);
    ok("…and with DTF switched off, Transfers stays in the menu", transfersInMenu() && !w.decorationIsOn_("dtf"));
    sent.length = 0;
    await w.navSignInLoads_();
    ok("once it is known, signing in asks nothing again", of("getDecorationSettings").length === 0);
    w.eval("delete window._transferStockLeft; window._decorationTypes = ['embroidery', 'dtf'];");
    sent.length = 0;
    await w.navSignInLoads_();
    ok("with DTF known to be on, nothing is asked", of("getDecorationSettings").length === 0);
    w.eval("window._decorationTypes = ['embroidery'];");
    signIn(custom({ "orders.list": "read" }));
    sent.length = 0;
    await w.navSignInLoads_();
    ok("a role without the Transfers item asks nothing", of("getDecorationSettings").length === 0);
    signIn(admin);
    sql("UPDATE transfers SET quantity=0");
    const r = await call({ action: "getDecorationSettings" });
    ok("getDecorationSettings says transferStockLeft false once the stock is used up", r.body.transferStockLeft === false);
    sql("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('decorationTypes', ?)", JSON.stringify(["embroidery", "dtf", "screenprint"]));
    w.eval("window._decorationTypes = ['embroidery', 'dtf', 'screenprint']; window._transferStockLeft = false;");
  }

  // ==== 7. The shop form's ticks ==================================================================================
  console.log("\n=== The shop form: Net 30 and the ship date ===");
  {
    const org = await lib.getOrgById(d1, "club");
    const form = (o) => { w.renderOrgForm(app, o); return { net30: q("#orgFormPayNet30"), ship: q("#orgFormShipEstimate") }; };
    w.eval("window._adminGlobalNet30 = false; window._ordersNet30 = {}; siteFeatures = {};");
    let f = form(org);
    ok("with Global Net 30 off there is no Net 30 tick", !f.net30 && !/Net 30 \(with a PO\)/.test(text(app)));
    w.eval("window._adminGlobalNet30 = true;");
    f = form(org);
    ok("with Global Net 30 on: a 'Net 30 (with a PO)' tick, ticked unless the shop switched it off, with its note", f.net30 && f.net30.checked === true && /Net 30 \(with a PO\)/.test(text(f.net30.closest("label"))) && /untick to keep this shop's customers off invoice terms/.test(text(app)));
    f = form(Object.assign({}, org, { enabledPayments: { net30: false } }));
    ok("a shop with Net 30 switched off shows it unticked", f.net30.checked === false);
    w.eval("delete window._adminGlobalNet30; window._ordersNet30 = { club: { allowed: false }, band: null };");
    ok("without listOrgsAdmin's word, Global Net 30 is read from the Orders page's rules: none allowed → off", w.globalNet30On_() === false);
    w.eval("window._ordersNet30 = { club: { allowed: false }, band: { allowed: true } };");
    ok("…any shop allowed → on", w.globalNet30On_() === true);
    w.eval("delete window._ordersNet30;");
    ok("…nothing known → off", w.globalNet30On_() === false);
    // listOrgsAdmin says whether Global Net 30 is on.
    sent.length = 0;
    await w.renderAdminOrgList(app); await idle();
    ok("the shop list reads globalNet30 from listOrgsAdmin (off by default)", w.eval("window._adminGlobalNet30") === false);
    sql("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", JSON.stringify({ card: true, net30: true }));
    await w.renderAdminOrgList(app); await idle();
    ok("…and on once Global settings has Net 30 on", w.eval("window._adminGlobalNet30") === true);
    // The ship date tick follows the scheduling feature.
    w.eval("siteFeatures = { scheduling: false };");
    f = form(org);
    ok("with scheduling off there is no ship date tick", !f.ship && !/soonest ship date/.test(text(app)));
    w.eval("siteFeatures = {};");
    f = form(org);
    ok("with scheduling on: 'Show the soonest date in the cart', unticked by default, with its note", f.ship && f.ship.checked === false && /Show the soonest date in the cart/.test(text(f.ship.closest("label"))) && /It never stops a checkout\./.test(text(app)));
    // Saving: the ticks are sent only when shown; the server merges the shop's payments.
    const saveForm = async () => { sent.length = 0; await w.submitOrgForm(true); await idle(); return of("updateOrg")[0]; };
    sql("UPDATE orgs SET enabledPayments=? WHERE orgId='club'", JSON.stringify({ card: true, venmo: false, giftCard: false }));
    f = form(await lib.getOrgById(d1, "club"));
    f.net30.checked = false; f.ship.checked = true;
    let body = await saveForm();
    let saved = await lib.getOrgById(d1, "club");
    ok("Save sends net30 and showShipEstimate as ticked", body && body.enabledPayments.net30 === false && body.showShipEstimate === true);
    ok("the shop now keeps Net 30 off and shows the ship date; the gift card setting the form doesn't send is kept", saved.enabledPayments.net30 === false && saved.enabledPayments.giftCard === false && saved.showShipEstimate === true);
    const rules = await call({ action: "getOrders", org: "club" });
    ok("orders of that shop can't go on Net 30 now", rules.status === 200 && JSON.stringify(rules.body).includes('"net30":{"allowed":false'));
    f = form(saved);
    ok("the form opens again with Net 30 unticked and the ship date ticked", f.net30.checked === false && f.ship.checked === true);
    f.net30.checked = true;
    await saveForm();
    saved = await lib.getOrgById(d1, "club");
    ok("ticking Net 30 again turns it back on for the shop", saved.enabledPayments.net30 === true);
    w.eval("window._adminGlobalNet30 = false; siteFeatures = { scheduling: false };");
    f = form(saved);
    body = await saveForm();
    saved = await lib.getOrgById(d1, "club");
    ok("with the ticks hidden, Save sends neither", body && !("net30" in body.enabledPayments) && !("showShipEstimate" in body));
    ok("…and the shop keeps its Net 30 and ship date as they were", saved.enabledPayments.net30 === true && saved.showShipEstimate === true);
    w.eval("siteFeatures = {}; window._adminGlobalNet30 = true;");
    f = form(saved);
    f.ship.checked = false;
    await saveForm();
    ok("unticking the ship date turns it off", (await lib.getOrgById(d1, "club")).showShipEstimate === false);
    w.eval("renderCopyFromOrg_ = undefined;");
    w.renderOrgForm(app, null);
    ok("a new shop's form: Net 30 ticked, ship date unticked", q("#orgFormPayNet30").checked === true && q("#orgFormShipEstimate").checked === false);
    w.eval("window._adminOrgRegistry = " + JSON.stringify([{ orgId: "club", name: "Example Club", enabledPayments: { net30: false }, showShipEstimate: true }, { orgId: "band", name: "Example Band" }]));
    const pick = (id) => { const sel = q("#orgFormCloneFrom"); if (!sel.querySelector(`option[value="${id}"]`)) { const o = d.createElement("option"); o.value = id; sel.appendChild(o); } sel.value = id; w.applyCloneOrg(); };
    pick("club");
    ok("copying settings from a shop copies its Net 30 (off) and ship date (on)", q("#orgFormPayNet30").checked === false && q("#orgFormShipEstimate").checked === true);
    pick("band");
    ok("copying from a shop with neither set: Net 30 ticked, ship date unticked", q("#orgFormPayNet30").checked === true && q("#orgFormShipEstimate").checked === false);
    w.eval("window._adminGlobalNet30 = false; siteFeatures = { scheduling: false };");
    w.renderOrgForm(app, null);
    let threw = false;
    try { pick("club"); } catch (e) { threw = true; }
    w.eval("siteFeatures = {};");
    ok("copying into a form without the ticks doesn't break", !threw && !q("#orgFormPayNet30") && !q("#orgFormShipEstimate"));
  }

  console.log("\n" + counts().passed + " checks passed, " + counts().failed + " failed");
  process.exit(counts().failed ? 1 : 0);
})().catch((e) => { console.error(e); ok("the test ran to its end", false); process.exit(1); });
