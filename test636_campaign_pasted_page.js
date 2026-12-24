const { ok } = require("./testlib/check");
const { JSDOM } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const fs = require("fs");

// A campaign written as HTML, or a whole page pasted into it (public/campaign-render.js cleanRaw). Everything after the
// first <meta>, <link>, <base> or <input> used to be cut, so a pasted page went out empty. What goes out must still be
// safe, and nothing pasted may hide or swallow the business's address and the unsubscribe link under it.
require("./public/campaign-render.js");
const R = globalThis.OddCampaignRender;
const FOOT = '<i id="FOOT">12 Example Street <a id="UNSUB" href="https://shop.example/u">Unsubscribe</a></i>';
const reader = new (new JSDOM("", { url: "https://page.example/" }).window.DOMParser)(), parse = (html) => reader.parseFromString(html, "text/html");
const email = (html, vars = {}) => {
  const out = R.render({ theme: "plain", design: { html }, vars, footerHtml: FOOT, footerText: "12 Example Street\nUnsubscribe: https://shop.example/u" });
  const d = parse(out.html);
  return { ...out, d, foot: d.getElementById("FOOT"), words: d.body.textContent };
};
// The footer sits in the email's own table, inside nothing that was pasted.
const HOME = "TD>TR>TBODY>TABLE>TD>TR>TBODY>TABLE>BODY>HTML";
const home = (e) => { const up = []; for (let x = e.foot && e.foot.parentElement; x; x = x.parentElement) up.push(x.tagName); return up.join(">") === HOME && !!e.d.getElementById("UNSUB"); };

(async () => {
  console.log("=== A whole page ===");
  const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Our newsletter</title>
    <link rel="stylesheet" href="https://a.example/x.css"><base href="https://a.example/"><style>.x{color:red} a{display:none}</style></head>
    <body bgcolor="#101010" style="margin:0;color:#fff"><!-- top --><table width="600"><tr><td><h1>Fall sale</h1><p>Hi {first name},</p><img src="https://a.example/hat.png" alt="Hat">
    <a href="https://a.example/shop?a=1&amp;b=2" onclick="x()">Shop hats</a></td></tr></table><form action="https://b.example"><input name="q"><p>After the form</p></form></body></html>`;
  const e = email(page, { name: "Pat Lee" });
  ok("the words, picture and link of a pasted page are all there", /Fall sale/.test(e.words) && /Hi Pat,/.test(e.words) && /After the form/.test(e.words) && !!e.d.querySelector('img[src="https://a.example/hat.png"]')
    && e.d.querySelector('a[href="https://a.example/shop?a=1&b=2"]')?.textContent === "Shop hats");
  ok("…and in the plain-text part, a line each", /Fall sale\nHi Pat,\n/.test(e.text) && /After the form/.test(e.text) && /Unsubscribe: https/.test(e.text));
  ok("its title, styles and head aren't shown as words", !/Our newsletter|color:red/.test(e.words + e.text));
  ok("the page's own background and text colour stay, on a block around it", /background-color:#101010/.test(String(e.d.querySelector("div[style]")?.getAttribute("style"))) && /color:#fff/.test(e.html));
  ok("no form, field, script, style, base or link is left", !e.d.querySelector("form, input, script, base, link, td style, td meta"));
  ok("the address and the unsubscribe link follow it", home(e));
  for (const t of ["meta charset=x", "link rel=x", "base href=x", "input value=x"]) ok(`words after a <${t.split(" ")[0]}> stay`, /before.*after/.test(email(`before <${t}> after`).words));

  const styled = (style) => email(`<p id="p" style="${style}">x</p>`).d.getElementById("p").getAttribute("style") || "";
  ok("a picture's address with /* in it doesn't cut off the styles after it", styled("background-image:url(https://a.example/a/*.png);color:red") === "background-image:url(https://a.example/a/%2A.png);color:red"
    && /color:red/.test(styled("background:#fff url('https://a.example/*/b.png') no-repeat;color:red")));
  ok("...and nothing hides behind such an address", ["background:url(https://a.example/*);position:fixed;x:url(*/)", "a:url(https://a.example/*/;position:fixed", "/*url(https://a.example/*/x);position:fixed", "a:url(https://a.example/*);posi/**/tion:fixed"].every((s) => !/position\s*:/i.test(styled(s))));

  console.log("=== Nothing dangerous ===");
  ok("Outlook's own picture address is held to the same rule as a link", !/javascript/i.test(email('<!--[if mso]><v:imagedata o:href="javascript:x" src="https://a.example/a.png"/><![endif]-->').html)
    && /o:href="https:\/\/a\.example\/b\.png"/.test(email('<!--[if mso]><v:imagedata o:href="https://a.example/b.png"/><![endif]-->').html));
  const bad = (html, vars) => {
    const x = email(html, vars);
    for (const n of x.d.querySelectorAll("td td *")) {
      if (/^(script|style|iframe|object|embed|form|input|button|textarea|select|svg|math|template|base|link|meta)$/i.test(n.tagName)) return n.tagName;
      for (const a of n.attributes) if (/^on|^srcdoc$|^formaction$|^action$/i.test(a.name) || /^[\s\u0000-\u0020]*(javascript|vbscript|data):/i.test(a.value)) return a.name + "=" + a.value;
    }
    return home(x) ? "" : "the footer moved";
  };
  for (const [what, html] of Object.entries({
    "a script": "<script>x()</script>", "a script with a > in it": "<script>if (a > b) x('<p>')</script>hi", "a handler after a slash": "<img/onerror=x() src=y>", "a handler in capitals": '<p ONCLICK="x()">hi</p>',
    "a javascript: link": '<a href="javascript:x()">hi</a>', "one written with entities": '<a href="&#106;ava&#x73;cript&colon;x()">hi</a>', "one with a line break in it": '<a href="java\nscript:x()">hi</a>',
    "a data: link": '<a href="data:text/html,x">hi</a>', "a frame": '<iframe srcdoc="<script>x()</script>"></iframe>', "an SVG": "<svg><script>x()</script><a href='javascript:x()'>y</a></svg>hi",
    "a button that sends a form": '<button formaction="https://b.example">Go</button>', "a script tag made by taking another out": "<scr<script></script>ipt>x()</script>",
  })) ok(`${what} is taken out`, bad(html) === "");
  ok("a customer's name can't add a tag or a link of its own", bad('<p title={name}>Hi {name}</p><a href="{name}">x</a>', { name: 'x" onclick="y()"><script>z()</script>' }) === "" && bad('<a href="{name}">x</a>', { name: "javascript:x()" }) === "");
  const kept = email('<a href="mailto:a@b.example">m</a><a href="tel:+15550100">t</a><p style="text-transform:uppercase;position:fixed;top:0;color:red" class="k">Up</p>').d;
  ok("email and phone links and ordinary styles stay; laying something over the rest of the email doesn't", !!kept.querySelector('a[href^="mailto:"]') && !!kept.querySelector('a[href^="tel:"]')
    && /text-transform:uppercase/.test(kept.querySelector(".k").getAttribute("style")) && !/position/.test(kept.querySelector(".k").getAttribute("style")));

  console.log("=== The address and the unsubscribe link are always there ===");
  for (const [what, html] of Object.entries({
    "a comment never ended": "Hello <!-- note", "a hidden block never closed": '<div style="display:none">Hello', "a hidden block in a table never closed": 'Hello<table style="display:none"><tr><td><div>',
    "closing tags that end the email's own tables": 'Hello</td></tr></table></td></tr></table><div style="display:none">', "a style that hides everything": "Hello<style>*{display:none}</style>", "a style never closed": "Hello<style>*{display:none}",
    "a script never closed": "Hello<script>x(", "a tag never ended": 'Hello<a href="https://a.example', "a quote never closed": 'Hello<a title="x>y</a>', "a title never closed": "Hello<title>", "a text box never closed": "Hello<textarea>", "plaintext": "Hello<plaintext>",
    "a template never closed": "Hello<template>", "a table straight inside a table": "Hello<table><table><tr><td>x</table>", "rows pasted without their table": "<tr><td>Hello</td><td>there</td></tr>",
  })) { const x = email(html); ok(`after ${what}`, home(x) && /Hello/.test(x.words)); }
  let seed = 5, wrong = "";
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n, pick = (a) => a[rnd(a.length)];
  const tags = "a b p div table tr td th tbody caption colgroup col li ul dl dt h1 h2 font span script style title form input select option textarea svg math template noscript plaintext xmp iframe object center pre br body html head meta link base".split(" ");
  for (let i = 0; i < 600 && !wrong; i++) {
    let h = "w";
    for (let k = 0; k < 10; k++) h += pick([`<${pick(tags)}${pick(["", ' style="display:none"', " onclick=x()", ' href="javascript:x"', ' x="', "/"])}>`, `</${pick(tags)}>`, pick(["<!--", "-->", "<", "'", '"', "word", "<![CDATA["])]);
    const no = bad(h); if (no) wrong = no + " in " + h;
  }
  if (wrong) console.error(wrong);
  ok("…and after 600 jumbles of tags", !wrong);
  const t0 = Date.now(); for (const x of ["<!--", "<script", "<a x=\"", "<title>", "<table>", "<p>", "</div>", "<svg>"]) R.cleanRaw(x.repeat(30000)); ok("a very long jumble takes no time to read", Date.now() - t0 < 8000);

  console.log("=== However a character is spelled ===");
  // Browsers read a numbered character with any number of digits, and with no ; after it.
  const spell = (c) => { const n = c.codePointAt(0), o = "0".repeat(rnd(14)), end = pick([";", ";", ""]); return pick([c, c, `&#${o}${n}${end}`, `&#x${o}${n.toString(16)}${end}`, `&#X${o}${n.toString(16).toUpperCase()}${end}`, { ":": "&colon;", "\t": "&Tab;", "\n": "&NewLine;", "/": "&sol;", "&": "&amp;", "(": "&lpar;" }[c] || c]); };
  let odd = "", kept2 = 0;
  for (let i = 0; i < 2500 && !odd; i++) {
    const src = [...pick(["javascript:x()", "java\tscript:x()", "\u0001javascript:x()", "vbscript:x", "data:text/html,x", "blob:x", "file:///x", "https://a.example/p?a=1&b=2", "mailto:a@b.example", "/x:y", "cid:logo"])].map(spell).join("") + pick(["", "", "&#0;", "&#xD800;", "&#99999999999;"]);
    const [a, z] = [`<a href="${src}">x</a>`, R.cleanRaw(`<a href="${src}">x</a>`)].map(h => parse(h).querySelector("a"));
    const safe = /^(https?|mailto|tel|sms|cid):$/.test(a.protocol) || a.protocol === "" && /^\//.test(a.getAttribute("href"));
    if (safe ? z.href !== a.href && z.getAttribute("href") !== "#" : z.getAttribute("href") !== "#") odd = src + " => " + z.getAttribute("href");
    if (z.getAttribute("href") !== "#") kept2++;
  }
  if (odd) console.error(odd);
  ok("2,500 random spellings of links: only web, email, phone and picture ones are left, reading as they did", !odd && kept2 > 500);
  let over = "";
  for (let i = 0; i < 1500 && !over; i++) {
    const src = [...pick(["position:fixed", "color:red;position:absolute", "POSITION:sticky", "position/**/:fixed", "color:red;/*;*/position:fixed", "-webkit-transform:scale(9)", "translate:9px", "po\\73ition:fixed", "width:expression(x())"])].map(spell).join("");
    const st = parse(R.cleanRaw(`<p style="${src}">x</p>`)).querySelector("p").getAttribute("style") || "";
    if (/(^|;)\s*(-webkit-)?(position|transform|translate)\s*:|expression\(|\\/i.test(st)) over = src + " => " + st;
  }
  if (over) console.error(over);
  ok("…and of styles that lay something over the email: gone", !over);

  console.log("=== Outlook's conditional comments ===");
  const cols = '<!--[if mso]><table width="600"><tr><td width="300"><![endif]--><div>A</div><!--[if mso]></td><td width="300"><![endif]--><div>B</div><!--[if mso]></td></tr></table><![endif]-->';
  ok("a template's columns for Outlook come through as they were", R.cleanRaw(cols) === cols);
  const button = R.cleanRaw('<!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="https://a.example" arcsize="10%"><w:anchorlock/><center>Shop</center></v:roundrect><![endif]--><!--[if !mso]><!--><a href="https://a.example">Shop</a><!--<![endif]-->');
  ok("…and its button, with the one everyone else sees", /<v:roundrect [^>]*href="https:\/\/a\.example"[^>]*><w:anchorlock \/><center>Shop<\/center><\/v:roundrect><!\[endif\]-->/.test(button) && /<!--\[if !mso\]><!--><a href="https:\/\/a\.example">Shop<\/a><!--<!\[endif\]-->/.test(button));
  ok("the older way of writing the second kind is kept as well", R.cleanRaw("<![if !mso]><p>P</p><![endif]>q") === "<!--[if !mso]><!--><p>P</p><!--<![endif]-->q");
  const inside = R.cleanRaw('<!--[if mso]><script>x()</script><p onclick="x()" style="position:fixed;color:red">a--></p><a href="javascript:x()">b</a><![endif]-->c<!--[if mso]><a href="javascript:x()">d</a><iframe src=x></iframe><![endif]-->');
  ok("what is inside follows the same rules", !/script|onclick|position|iframe/.test(inside) && /<!--\[if mso\]>.*<a href="#">d<\/a>/.test(inside));
  ok("it isn't in the plain-text part, and alone it is nothing to see", !/mso|endif|Only Outlook/.test(email("Hi<!--[if mso]><p>Only Outlook</p><![endif]-->").text) && !R.rawHasWords("<!--[if mso]><p>x</p><![endif]-->"));
  // The email as each program reads it: what is in a condition that is true is there, the rest isn't.
  const view = (h, T) => h.replace(/<!--\[if ([^\]]*)\]><!-->([\s\S]*?)<!--<!\[endif\]-->/g, (m, c, x) => T(c) ? x : "").replace(/<!--\[if ([^\]]*)\]>([\s\S]*?)<!\[endif\]-->/g, (m, c, x) => T(c) ? x : "");
  const views = { others: null, all: () => true, none: () => false, mso: (c) => c === "mso", not: (c) => c === "!mso" };
  const at = (h) => Object.keys(views).filter(k => { const d = parse(views[k] ? view(h, views[k]) : h); return !home({ d, foot: d.getElementById("FOOT") }); }).join();
  let moved = "", conds = 0;
  const cells = "a b p div table table tr tr td td th tbody caption col ul li span font center v:rect v:fill body".split(" ");
  for (let i = 0; i < 500 && !moved; i++) {
    let h = "w";
    const tag = () => rnd(5) < 3 ? `<${pick(cells)}${pick(["", ' style="display:none"'])}>` : `</${pick(cells)}>`;
    for (let k = 0; k < 12; k++) h += pick([tag, tag, () => `<!--[if ${pick(["mso", "gte mso 9", "!mso"])}]>${Array.from({ length: 1 + rnd(4) }, tag).join("")}<![endif]-->`, () => pick(["<!--[if !mso]><!-->", "<![if !mso]>"]), () => pick(["<!--<![endif]-->", "<![endif]>"]), () => pick(["word", "word", "-->", "--", ">", "<!--"])])();
    const out = email(h).html; if (/\[if/.test(out)) conds++;
    const no = at(out); if (no) moved = no + " in " + h;
  }
  if (moved) console.error(moved);
  ok("the address and unsubscribe link are in their place for Outlook and everyone else, after 500 jumbles", !moved && conds > 100);

  console.log("=== Fast ===");
  let t1 = Date.now(); R.cleanRaw("<div>".repeat(40000)); const open40k = Date.now() - t1;
  ok("40,000 tags never closed take well under a second", open40k < 1500);
  const big = { theme: "plain", design: { html: `<p>${"word ".repeat(200)}</p>`.repeat(190) }, footerHtml: FOOT, footerText: "x" };
  R.cleanRaw(big.design.html); let calls = 0; const rx = String.prototype.indexOf;
  String.prototype.indexOf = function (...a) { if (a[0] === "<") calls++; return rx.apply(this, a); };
  try { for (let i = 0; i < 20; i++) R.render({ ...big, vars: { name: "Person " + i } }); } finally { String.prototype.indexOf = rx; }
  ok("the HTML is cleaned once, not again for each person", calls < 50);

  console.log("=== Emails made with blocks, changed as HTML ===");
  const all = { blocks: [{ t: "banner", h: "Sale", s: "Now" }, { t: "heading", x: "Hi" }, { t: "text", x: "Some <b>bold</b> <a href=\"https://a.example\">link</a>" }, { t: "code", x: "CODE" }, { t: "button", x: "GO", url: "https://a.example" },
    { t: "products", items: [{ name: "Hat", price: "$5", image: "https://a.example/h.png", url: "https://a.example/h" }] }, { t: "image", src: "https://a.example/i.png", alt: "i" }, { t: "divider" }, { t: "spacer", h: 10 }] };
  const rows = "<table>" + /max-width:600px[^>]*>([\s\S]*)<tr><td style="padding:18px/.exec(R.render({ theme: "summer", design: all, vars: { code: "AB" }, assetBase: "https://shop.example" }).html)[1] + "</table>";
  const same = (h) => new JSDOM(h).window.document.body.innerHTML;
  ok("the blocks' own HTML comes through unchanged", same(R.cleanRaw(rows)) === same(rows) && rows.length > 1500);

  console.log("=== Saving and sending ===");
  const C = await import("./functions/_lib/campaigns.js");
  const d1 = await createD1(); d1._raw.exec(fs.readFileSync(__dirname + "/schema.sql", "utf8"));
  const long = await C.saveCampaign(d1, { subject: "x", design: { html: "<p>" + "y".repeat(200001) + "</p>" } });
  ok("HTML that is too long is refused, not cut", /too long/.test(long.error || "") && d1.q("SELECT count(*) AS n FROM email_campaigns")[0].n === 0);
  const c = (await C.saveCampaign(d1, { subject: "x", design: { html: "<style>p{color:red}</style><script>x()</script>" }, audience: { onlyTyped: true, extra: "a@b.example" } })).campaign;
  ok("HTML with nothing in it to see can't be sent", /empty/.test(C.campaignNotReady(c)));
  ok("…a pasted page, or one picture, can", C.campaignNotReady({ ...c, design: { html: page } }) === "" && C.campaignNotReady({ ...c, design: { html: '<meta x><img src="https://a.example/i.png">' } }) === "");
})();
