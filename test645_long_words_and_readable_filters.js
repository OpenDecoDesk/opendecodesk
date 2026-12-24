// What the browser specs measure (gap-long-words-fit, gap-orders-readable), kept by the unit tests too: a customer's page
// lets a long word break, an admin table doesn't, and the Orders filters have a colour that can be read on the dark page.
const fs = require("fs");
const { JSDOM } = require("jsdom");
const { ok } = require("./testlib/check");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const html = read("public/index.html"), adminCss = read("public/admin.css"), adminJs = read("public/admin.js"), store = read("public/storefront.js");
const css = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || "";

const lum = (hex) => { const v = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(x => x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
const hexOf = (c) => { const m = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(c); return m ? "#" + m.slice(1).map(x => Number(x).toString(16).padStart(2, "0")).join("") : c; };

const rule = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*overflow-wrap:\s*anywhere[^{}]*)\}/g)].map(m => m[1].split(",").map(s => s.trim())).flat();
ok("a long word breaks on every customer page, its address window and its messages", [".shell:not(.admin-wide)", ".ship-addr-overlay", ".toast"].every(s => rule.includes(s)));
ok("…and not in the admin's tables, which would cut ordinary words", !rule.some(s => /^(body|html|\*|\.shell|td|table)$/.test(s)));

// The filter bar as admin.js writes it, with the real styles.
const from = adminJs.indexOf("function ordersFilterBar_("), lift = (name) => { const i = adminJs.indexOf("function " + name + "("); return adminJs.slice(i, adminJs.indexOf("\n}", i) + 2); };
const w = new JSDOM(`<style>${css}${adminCss}</style><div class="shell admin-wide"><main id="app"></main></div>`, { runScripts: "outside-only" }).window;
w.eval(`window._orderView = {}; const escapeHtml = (s) => String(s), ordersViewToggle_ = () => "", adminCan_ = () => true;
  ${lift("listSearchHtml_")}\nfunction listSearchCountHtml_(id){ return '<div class="cust-count list-search-count" id="' + id + 'Count"></div>'; }\n${adminJs.slice(from, adminJs.indexOf("\n}", from) + 2)}
  document.getElementById("app").innerHTML = ordersFilterBar_("club");`);
const page = "#1b1d22", colour = (el) => hexOf(w.getComputedStyle(el).color), d = w.document;
const faint = [["Search", d.querySelector(".orders-search .cust-field")], ["From", d.getElementById("ordFilterFrom").parentElement], ["To", d.getElementById("ordFilterTo").parentElement], ["the count", d.getElementById("ordQCount")]]
  .filter(([, el]) => !/^#[0-9a-f]{6}$/.test(colour(el)) || contrast(colour(el), page) < 4.5).map(x => x[0]);
ok("Search, From, To and the count: at least 4.5:1 on the dark page" + (faint.length ? " — not " + faint.join(", ") : ""), !faint.length);
ok("…and what is typed stays dark on its white box", contrast(colour(d.getElementById("ordQ")).replace(/^var.*/, "#232323"), "#ffffff") >= 4.5);
ok("the cart's count and the confirmation's last line aren't faded", !/opacity:\.[78];">(\(\$\{pieces|Keep your order|We'll email a copy)/.test(store));
