// Email campaigns (migrations/0117): the themes and the one renderer that turns a campaign's design into an email.
// The admin's editor (public/admin-campaigns.js) draws its preview with it, and the server (functions/_lib/campaigns.js)
// sends what it makes, so what the owner sees is what customers get.
//
// A classic script with no imports or exports, so it loads both ways: the admin page adds it with a <script> tag, and
// the Worker imports it for its side effect. Either way it sets one global, OddCampaignRender.
//
// A design is { blocks: [...] } or { html: "..." } (written by hand on the HTML tab). Blocks, each with an optional
// pad (the space above and below it, 0–40 px):
//   banner   { h, s, art: "theme" | "image" | "none", img }   the theme's band: its picture, a headline and a tagline
//   heading  { x, align }
//   text     { x, align, color }   x is a little HTML (bold, italic, underline, links, line breaks, colour), cleaned
//   code     { x }                 the discount code box: x is the line over the code; the code is {code}
//   button   { x, url }            url "" = the shop
//   products { items: [{ name, price, image, url }] }   up to 4, side by side
//   image    { src, alt, url }
//   divider  {}
//   spacer   { h }
// Merge fields, filled per person (escaped): {first name} {name} {code} {shop} {expires} {business}.
// Emails are tables with inline styles at 600 px: what mail programs show reliably. No SVG, no web fonts, no scripts.
(function (root) {
  "use strict";

  // Each theme: its colours (band, text on it, accent, text on the accent), a sample headline, tagline, text, button
  // and subject, and its banner picture (public/email-art/<key>.png, original art).
  const THEMES = {
    blackfriday: { name: "Black Friday", bg: "#111111", fg: "#F6D34A", accent: "#F6D34A", accentText: "#111111",
      h: "BLACK FRIDAY", s: "Our biggest sale of the year", body: "Every shirt, hoodie and hat is on sale through Monday. Here's a code just for you.",
      button: "SHOP THE SALE", subject: "Black Friday: our biggest sale of the year" },
    cybermonday: { name: "Cyber Monday", bg: "#0B1E3F", fg: "#5EEAD4", accent: "#5EEAD4", accentText: "#0B1E3F",
      h: "CYBER MONDAY", s: "One more day of deals", body: "Missed the weekend? The sale runs one more day. Order online and we'll get started.",
      button: "SHOP NOW", subject: "Cyber Monday: one more day of deals" },
    christmas: { name: "Christmas", bg: "#14532D", fg: "#FFFFFF", accent: "#B91C1C", accentText: "#FFFFFF",
      h: "Merry and bright", s: "Gifts they'll actually wear", body: "Custom shirts, hoodies and hats make great gifts. Order early so they arrive before Christmas.",
      button: "SHOP GIFTS", subject: "Gifts they'll actually wear" },
    hanukkah: { name: "Hanukkah", bg: "#1E3A8A", fg: "#FFFFFF", accent: "#FACC15", accentText: "#1E3A8A",
      h: "Happy Hanukkah", s: "Eight nights of gifts", body: "Wishing you a warm and bright Hanukkah. Here's something for the season.",
      button: "SHOP NOW", subject: "Happy Hanukkah from all of us" },
    newyear: { name: "New Year", bg: "#18181B", fg: "#FDE68A", accent: "#FDE68A", accentText: "#18181B",
      h: "Happy New Year", s: "New year, new gear", body: "Thank you for a great year. Start the next one with something new.",
      button: "SEE WHAT'S NEW", subject: "New year, new gear" },
    valentine: { name: "Valentine's Day", bg: "#FCE7F3", fg: "#9D174D", accent: "#BE185D", accentText: "#FFFFFF",
      h: "Made with love", s: "Matching sets for two", body: "Treat someone special to something custom this Valentine's Day.",
      button: "SHOP NOW", subject: "Made with love: matching sets for two" },
    halloween: { name: "Halloween", bg: "#1C1917", fg: "#F97316", accent: "#F97316", accentText: "#1C1917",
      h: "SPOOKY SEASON", s: "Frightfully good deals", body: "Costume tees and team gear, ready before the 31st.",
      button: "SHOP NOW", subject: "Frightfully good deals this Halloween" },
    thanksgiving: { name: "Thanksgiving", bg: "#7C2D12", fg: "#FDE68A", accent: "#CA8A04", accentText: "#FFFFFF",
      h: "Thank you", s: "We're grateful for you", body: "A little thank-you for being part of our shop this year.",
      button: "SHOP NOW", subject: "A thank-you from our shop" },
    backtoschool: { name: "Back to school", bg: "#1E3A8A", fg: "#FFFFFF", accent: "#FACC15", accentText: "#1E3A8A",
      h: "Back to school", s: "Spirit wear is here", body: "Show your colors this year. Team and class orders welcome.",
      button: "SHOP SPIRIT WEAR", subject: "Back to school: spirit wear is here" },
    summer: { name: "Summer", bg: "#0E7490", fg: "#FFFFFF", accent: "#F59E0B", accentText: "#FFFFFF",
      h: "Summer sale", s: "Fresh styles for sunny days", body: "Light tees and tanks for every summer plan.",
      button: "SHOP SUMMER", subject: "Summer sale: fresh styles for sunny days" },
    plain: { name: "Plain", bg: "#1E7A4C", fg: "#FFFFFF", accent: "#1E7A4C", accentText: "#FFFFFF",
      h: "News from our shop", s: "", body: "Write your message here.",
      button: "VISIT THE SHOP", subject: "News from our shop" },
  };
  const THEME_KEYS = Object.keys(THEMES);
  const theme = (key) => THEMES[key] || THEMES.plain;
  const BLOCK_TYPES = ["banner", "heading", "text", "code", "button", "products", "image", "divider", "spacer"];
  const MAX_BLOCKS = 40;
  const RAW_MAX = 200000;   // the longest HTML a campaign takes (campaigns.js saveCampaign refuses more)

  const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const COLOR_RE = /^#[0-9a-f]{3}([0-9a-f]{3})?$/i;
  const color = (c, dflt) => COLOR_RE.test(String(c || "")) ? String(c) : dflt;
  const ALIGNS = ["left", "center", "right"];
  const align = (a, dflt) => ALIGNS.includes(a) ? a : dflt;
  const pad = (n, dflt) => { const v = Math.round(Number(n)); return Number.isFinite(v) ? Math.max(0, Math.min(40, v)) : dflt; };
  // A link a person can follow: http(s) or mailto, nothing else (no javascript:, no data:).
  function safeUrl(u) {
    const s = String(u == null ? "" : u).trim();
    if (/^https?:\/\/[^\s"'<>]+$/i.test(s) || /^mailto:[^\s"'<>]+$/i.test(s)) return s.slice(0, 1000);
    return "";
  }
  // A picture: an http(s) address, a cid: attachment, or a path on this site (made absolute by the caller's base).
  function safeImg(u, base) {
    const s = String(u == null ? "" : u).trim();
    if (/^https?:\/\/[^\s"'<>]+$/i.test(s) || /^cid:[\w.@-]+$/i.test(s)) return s.slice(0, 1000);
    if (/^\/[\w./-]+$/.test(s) && !s.includes("..")) return (base || "") + s;
    return "";
  }

  // The text blocks' little HTML: bold, italic, underline, line breaks, links (http, https, mailto) and a colour on a
  // span. Every other tag is dropped (its text kept), every other attribute too, and text is escaped.
  const KEEP = { b: "b", strong: "b", i: "i", em: "i", u: "u", br: "br", a: "a", span: "span", p: "br", div: "br" };
  function cleanInline(html) {
    const src = String(html == null ? "" : html).slice(0, 20000);
    let out = "", last = 0;
    const open = [];
    const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^<>]*)>/g;
    let m;
    const text = (t) => esc(t.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
    while ((m = re.exec(src))) {
      out += text(src.slice(last, m.index));
      last = re.lastIndex;
      const closing = !!m[1], tag = KEEP[m[2].toLowerCase()];
      if (!tag) continue;
      if (tag === "br") { if (!closing && m[2].toLowerCase() !== "br" && out && !/<br>$/.test(out)) out += "<br>"; else if (m[2].toLowerCase() === "br") out += "<br>"; continue; }
      if (closing) {
        const at = open.lastIndexOf(tag);
        if (at >= 0) { while (open.length > at) out += "</" + open.pop() + ">"; }
        continue;
      }
      let attrs = "";
      if (tag === "a") {
        const h = /\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[3]);
        const url = h ? safeUrl((h[2] || h[3] || h[4] || "").replace(/&amp;/g, "&")) : "";
        if (!url) continue;
        attrs = ` href="${esc(url)}" style="color:inherit;text-decoration:underline"`;
      } else if (tag === "span") {
        // A colour as #hex, or as rgb(…) (how browsers write one picked in the editor).
        const c = /color\s*:\s*(#[0-9a-fA-F]{3,6})/.exec(m[3]), rgb = /color\s*:\s*rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)/.exec(m[3]);
        const hex = c && COLOR_RE.test(c[1]) ? c[1] : rgb ? "#" + rgb.slice(1, 4).map(v => Math.min(255, Number(v)).toString(16).padStart(2, "0")).join("") : "";
        if (!hex) continue;
        attrs = ` style="color:${hex}"`;
      }
      out += "<" + tag + attrs + ">";
      open.push(tag);
    }
    out += text(src.slice(last));
    while (open.length) out += "</" + open.pop() + ">";
    return out.replace(/(<br>)+$/, "");
  }
  // Raw HTML written on the HTML tab, or a whole page pasted there: the owner's own, kept as written, less what never
  // belongs in an email (scripts, frames, forms, event handlers, javascript: links, <style>). It is read tag by tag and
  // written out again with every tag closed and nothing closed that it didn't open, so whatever is pasted (a page's
  // <head>, a missing </div>, a comment never ended) can't hide or swallow what comes after it: the business's address
  // and the unsubscribe link. Only the tags in RAW_KEEP stay; any other goes and its words stay, except RAW_DROP's.
  const words = (s) => new Set(s.split(" "));
  const RAW_KEEP = words("a abbr address area article aside b bdo big blockquote body br caption center cite code col colgroup dd del dfn div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main map mark nav ol p pre q s samp section small span strike strong sub sup table tbody td tfoot th thead tr tt u ul var wbr");
  const RAW_DROP = words("script style title xmp iframe noembed noframes template object applet select textarea svg math audio video canvas xml");
  const RAW_VOID = words("area br col hr img wbr");
  const RAW_BLOCK = words("address article aside blockquote center div dl figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table ul dt dd");
  const RAW_CELLS = words("td th caption"), RAW_TABLE = words("caption colgroup col tbody td tfoot th thead tr");
  const RAW_URL = words("href src background srcset cite longdesc usemap xlink:href poster data action formaction ping dynsrc lowsrc");
  // Everything named that a browser turns into an ASCII character ("&colon;"); RAW_NO_SEMI are read without the ; too.
  const RAW_NAMED = { Tab: 9, NewLine: 10, excl: 33, quot: 34, QUOT: 34, num: 35, dollar: 36, percnt: 37, amp: 38, AMP: 38, apos: 39, lpar: 40, rpar: 41, ast: 42, midast: 42, plus: 43, comma: 44, period: 46, sol: 47,
    colon: 58, semi: 59, lt: 60, LT: 60, equals: 61, gt: 62, GT: 62, quest: 63, commat: 64, lsqb: 91, lbrack: 91, bsol: 92, rsqb: 93, rbrack: 93, Hat: 94, lowbar: 95, UnderBar: 95, grave: 96, DiacriticalGrave: 96,
    lcub: 123, lbrace: 123, verbar: 124, vert: 124, VerticalLine: 124, rcub: 125, rbrace: 125 };
  const RAW_NO_SEMI = words("quot QUOT amp AMP lt LT gt GT");
  const RAW_1252 = "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";
  const RAW_ESC = { 34: "&quot;", 38: "&amp;", 60: "&lt;", 62: "&gt;" };
  // An attribute's value as a browser reads it (`read`: any number of digits, the ; missing), and the same value written
  // so that every mail program reads it alike (`write`). `odd`: it has a named character not in the list above.
  function rawValue_(v) {
    let odd = false;
    const hit = (cp) => cp === 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF) ? "\ufffd" : cp >= 0x80 && cp <= 0x9f ? RAW_1252[cp - 0x80] : String.fromCodePoint(cp);
    const go = (write) => v.replace(/&(?:#(?:x([0-9a-f]+)|([0-9]+));?|([a-z][a-z0-9]*)(;?))/gi, (m0, hex, dec, name, semi, at) => {
      let cp;
      if (name) {
        if (!Object.prototype.hasOwnProperty.call(RAW_NAMED, name) || (!semi && (!RAW_NO_SEMI.has(name) || v[at + m0.length] === "="))) { if (semi) odd = true; return m0; }
        cp = RAW_NAMED[name];
      } else cp = hex ? parseInt(hex, 16) : Number(dec);
      const c = hit(cp);
      return !write || c.codePointAt(0) > 126 ? c : RAW_ESC[c.charCodeAt(0)] || "&#" + c.charCodeAt(0) + ";";
    });
    return { read: go(false), write: go(true).replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;"), odd };
  }
  const RAW_MOVES = "(?:-[a-z]+-)?(?:position|transform|translate|rotate|scale|offset|offset-path|offset-distance)";
  function rawAttrs_(src) {
    let out = "";
    const seen = new Set(), re = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let m;
    while ((m = re.exec(src))) {
      const name = m[1].toLowerCase();
      if (!/^[a-z][a-z0-9:_-]*$/.test(name) || seen.has(name) || /^on/.test(name) || name === "srcdoc") continue;
      const v = rawValue_(m[2] != null ? m[2] : m[3] != null ? m[3] : m[4] != null ? m[4] : "");
      let w = v.write;
      if (RAW_URL.has(name) || RAW_URL.has(name.slice(name.lastIndexOf(":") + 1))) {   // Outlook's o:href too
        // http(s), mailto, tel, sms, a cid: picture, or an address with no scheme; never one that starts with a fill-in,
        // or with a character that can't be told for certain.
        if (!["href", "src", "background", "usemap", "o:href"].includes(name)) continue;
        const u = v.read.replace(/[\u0000-\u0020\u007f-\u00a0]+/g, ""), scheme = /^([^\/?#]*?):/.exec(u);
        if (/^[^:\/?#]*[{}&]/.test(u) || (scheme && !/^(https?|mailto|tel|sms|cid)$/i.test(scheme[1]))) w = "#";
      } else if (name === "style") {
        if (v.odd) continue;
        // A * in a picture's address is written %2A, the same address, so that "/*" in it can't be taken for a comment.
        let css = v.read.replace(/(^|[:,\s])url\(\s*(["']?)(https?:\/\/[^\s"'()\\;]*)\2\s*\)/gi, (m0, before, q, u) => before + "url(" + q + u.replace(/\*/g, "%2A") + q + ")")
          .replace(/\/\*[\s\S]*?(\*\/|$)/g, "");
        if (/[\\{}\u0000]|expression\(|behaviou?r:|-moz-binding|(java|vb)script:/i.test(css.replace(/[\u0000-\u0020\u007f-\u00a0]+/g, ""))) continue;
        // Nothing may lie over the rest of the email.
        css = css.replace(new RegExp("(^|;)\\s*" + RAW_MOVES + "\\s*:[^;]*", "gi"), "$1");
        if (new RegExp("(^|;)" + RAW_MOVES + ":", "i").test(css.replace(/[\u0000-\u0020\u007f-\u00a0]+/g, ""))) continue;
        w = esc(css);
      }
      seen.add(name);
      out += " " + name + '="' + w + '"';
    }
    return out;
  }
  // Reads HTML piece by piece and hands each to `on`: text(t), open(name, attributes), close(name), comment(whole, inside),
  // mark(inside) for <!…> and <?…>. What RAW_DROP names is passed over with what is in it.
  function rawScan_(src, on) {
    const n = src.length, noEnd = new Set();
    let i = 0;
    while (i < n) {
      const lt = src.indexOf("<", i);
      if (lt < 0) { on.text(src.slice(i)); break; }
      if (lt > i) on.text(src.slice(i, lt));
      const next = src[lt + 1] || "";
      if (src.startsWith("<!--", lt)) {
        // <!--> and <!---> are whole (empty) comments. One that never ends: only its mark goes, so the words after it stay.
        const whole = /^<!--(-?)>/.exec(src.substr(lt, 6));
        const end = whole ? null : noEnd.has("!") ? null : /--!?>/g;
        if (end) end.lastIndex = lt + 4;
        const m = end && end.exec(src);
        if (!whole && !m) noEnd.add("!");
        if (m) on.comment(src.slice(lt + 4, m.index));
        i = whole ? lt + whole[0].length : m ? end.lastIndex : lt + 4;
        continue;
      }
      if (next === "!" || next === "?" || (next === "/" && !/[a-zA-Z]/.test(src[lt + 2] || ""))) {
        const gt = src.indexOf(">", lt);
        if (gt > 0 && next === "!") on.mark(src.slice(lt + 2, Math.min(gt, lt + 80)));
        i = gt < 0 ? n : gt + 1;
        continue;
      }
      if (!/[a-zA-Z\/]/.test(next)) { on.text("<"); i = lt + 1; continue; }
      const closing = next === "/", name = /^[^\s\/>]*/.exec(src.substr(lt + (closing ? 2 : 1), 60))[0].toLowerCase();
      // The tag's end: its first > outside quotes; when a quote never closes, its first > at all.
      const from = lt + (closing ? 2 : 1) + name.length;
      let gt = -1, q = "";
      if (!closing && !noEnd.has("quote")) for (let k = from; k < n; k++) {
        const ch = src[k];
        if (q) { if (ch === q) q = ""; continue; }
        if (ch === ">") { gt = k; break; }
        if ((ch === '"' || ch === "'") && /=\s*$/.test(src.slice(Math.max(from, k - 20), k))) q = ch;
      }
      if (gt < 0) { noEnd.add("quote"); gt = src.indexOf(">", from); }
      if (gt < 0) break;                       // cut off in the middle of a tag: nothing of it is shown
      const attrSrc = src.slice(from, gt);
      i = gt + 1;
      if (RAW_DROP.has(name)) {
        if (closing || /\/\s*$/.test(attrSrc) && (name === "svg" || name === "math")) continue;
        let end = -1;
        if (!noEnd.has(name)) { const re = new RegExp("</" + name + "(?=[\\s/>])[^>]*>", "gi"); re.lastIndex = i; if (re.exec(src)) end = re.lastIndex; else noEnd.add(name); }
        if (end >= 0) i = end;
        else if (name === "script" || name === "style") break;   // never closed: the rest is code, not words
        continue;
      }
      if (closing) on.close(name); else on.open(name, attrSrc);
    }
  }
  // Outlook's conditional comments, which templates use for its tables and buttons. `<!--[if mso]> … <![endif]-->` is a
  // comment to everyone else; `<!--[if !mso]><!--> … <!--<![endif]-->` (or <![if !mso]> … <![endif]>) is seen by everyone
  // else and hidden from Outlook. Kept when the condition is about Outlook or Internet Explorer, with what is inside
  // cleaned by the same rules, plus RAW_VML's drawing tags in the hidden kind. Both ways of reading the email, with them
  // and without, end every tag they open: a tag opened in one is closed in one, before what is around it closes.
  const RAW_IF = /^\s*\[if ((?:\s|[!()&|]|gte?|lte?|mso|ie|vml|true|false|\d+(?:\.\d+)?)+)\]>?/i;
  const RAW_VML = words("v:roundrect v:rect v:shape v:oval v:line v:image v:fill v:stroke v:textbox v:imagedata w:anchorlock center");
  let rawLast = null;   // the last HTML cleaned and what came of it: a campaign's is the same for everyone it goes to
  function cleanRaw(html) {
    const src = String(html == null ? "" : html).slice(0, RAW_MAX).replace(/\u0000/g, "");
    if (!rawLast || rawLast.src !== src) rawLast = { src, out: cleanRaw_(src) };
    return rawLast.out;
  }
  function cleanRaw_(src) {
    // Each open tag: { t: the tag to close, g: the condition of the comment it is in ("" for none) }. `at` has, for each tag
    // outside comments, where in `open` it is (the last one last); `boxes` where tables and cells are, comments' too.
    const open = [], at = new Map(), boxes = [];
    let out = "", part = -1, inPart = 0;   // `part`: where in `open` a part hidden from Outlook began; inPart: conditions inside it
    const text = (t) => { out += t.replace(/</g, "&lt;"); };
    const nearest = (tags) => { let k = -1; for (const h of tags) { const a = at.get(h); if (a && a.length) k = Math.max(k, a[a.length - 1]); } return k; };
    const pop = (to) => {
      while (open.length > to) {
        const o = open.pop(), k = open.length;
        if (boxes[boxes.length - 1] === k) boxes.pop();
        if (!o.g && !o.part) at.get(o.h).pop();
        if (o.part) { out += "<!--<![endif]-->"; part = -1; inPart = 0; }
        else if (o.g) {
          let s = "</" + o.t + ">";
          while (open.length > to && open[open.length - 1].g === o.g) { const p = open.pop(); if (boxes[boxes.length - 1] === open.length) boxes.pop(); s += "</" + p.t + ">"; }
          out += "<!--[if " + o.g + "]>" + s + "<![endif]-->";
        } else out += "</" + o.t + ">";
      }
    };
    const TABLE = ["table"], CELL_WALL = ["table", ...RAW_CELLS], BOX = new Set(CELL_WALL);
    // Closes the nearest open one of `tags`, looking no further out than a tag in `wall`, or than the part's beginning.
    const closeNear = (tags, wall) => { const k = nearest(tags); if (k < 0 || k < part || k < nearest(wall)) return false; pop(k); return true; };
    const push = (h, t, g) => { if (BOX.has(t)) boxes.push(open.length); if (!g) { if (!at.has(h)) at.set(h, []); at.get(h).push(open.length); } open.push({ h, t, g }); };
    const begin = (h, t, attrs) => {
      // A table straight inside another, not in a cell, ends it: closed here first (or left out, when it can't be).
      if (t === "table") for (let k; (k = boxes.length ? boxes[boxes.length - 1] : -1) >= 0 && open[k].t === "table";) { if (k < part) return; pop(k); }
      out += "<" + t + attrs + ">";
      if (!RAW_VOID.has(t)) push(h, t, "");
    };
    // What a comment only Outlook reads holds, written into it again. It can close only what such a comment opened.
    const hidden = (cond, inside) => {
      let s = "", loose = -1;   // a row or cell for a table outside the comment ends with the comment
      const top = () => open[open.length - 1] || { t: "", g: "" };
      const end = () => { const o = open.pop(); if (boxes[boxes.length - 1] === open.length) boxes.pop(); s += "</" + o.t + ">"; };
      const IN = { tr: ["table", "tbody", "thead", "tfoot"], td: ["tr"], th: ["tr"], tbody: TABLE, thead: TABLE, tfoot: TABLE, caption: TABLE, colgroup: TABLE, col: ["table", "colgroup"] };
      rawScan_(inside, {
        text: (t) => { s += t.replace(/</g, "&lt;").replace(/>/g, "&gt;"); }, comment() {}, mark() {},
        open(name, attrs) {
          const vml = RAW_VML.has(name) && name !== "center";
          if ((!RAW_KEEP.has(name) && !vml) || name === "body") return;
          if (IN[name]) {
            const fits = () => IN[name].includes(top().t) && (!top().g || top().g === cond);
            if (!fits() && top().g === cond && (top().t === name || (name === "td" && top().t === "th") || (name === "th" && top().t === "td"))) end();
            if (!fits()) return;
            if (top().g !== cond) loose = open.length;
          }
          if (name === "table") { const k = boxes.length ? boxes[boxes.length - 1] : -1; if (k >= 0 && open[k].t === "table") return; }
          const a = rawAttrs_(attrs), whole = RAW_VOID.has(name) || (vml && /\/\s*$/.test(attrs));
          s += "<" + name + a + (vml && whole ? " />" : ">");
          if (!whole) push(name, name, cond);
        },
        close(name) {
          let k = open.length - 1;
          while (k >= 0 && k > open.length - 100 && open[k].g === cond && open[k].t !== name && !(BOX.has(open[k].t) && name !== "table" && !RAW_TABLE.has(name)) && open[k].t !== "table") k--;
          if (k >= 0 && open[k].g === cond && open[k].t === name) while (open.length > k) end();
          if (loose >= open.length) loose = -1;
        },
      });
      while (loose >= 0 && open.length > loose) end();
      if (s.trim()) out += "<!--[if " + cond + "]>" + s + "<![endif]-->";
    };
    // The beginning and end of a part that is hidden from Outlook. A condition inside such a part is left out.
    const partBegin = (cond) => { if (part >= 0) { inPart++; return; } part = open.length; open.push({ part: true }); out += "<!--[if " + cond + "]><!-->"; };
    const partEnd = () => { if (part < 0) return; if (inPart) inPart--; else pop(part); };
    rawScan_(src, {
      text,
      mark(inside) { const c = RAW_IF.exec(inside); if (c) partBegin(c[1].trim()); else if (/^\s*\[endif\]/i.test(inside)) partEnd(); },
      comment(inside) {
        const c = RAW_IF.exec(inside), rest = c ? inside.slice(c[0].length) : "";
        if (!c) { if (/^\s*<!\[endif\]\s*$/i.test(inside)) partEnd(); return; }
        if (!c[0].endsWith(">")) return;
        if (/^\s*(<!(--[\s-]*)?)?$/.test(rest)) { partBegin(c[1].trim()); return; }
        const m = /^([\s\S]*)<!\[endif\]\s*$/i.exec(rest);
        if (m && part < 0 && !/<!--|<!\[/.test(m[1])) hidden(c[1].trim().replace(/\s+/g, " ").toLowerCase(), m[1]);
      },
      close(name) {
        if (!RAW_KEEP.has(name)) return;
        if (name === "br") { out += "<br>"; return; }
        if (RAW_VOID.has(name) || name === "body") return;
        closeNear([name], name === "table" ? [] : RAW_TABLE.has(name) ? TABLE : CELL_WALL);
      },
      open(name, attrSrc) {
        if (!RAW_KEEP.has(name)) return;
        if (name === "body") {
          // A page's own background and colours, kept on a block around the rest. A part that only the <body> began in ends.
          if (part === 0 && open.length === 1) { pop(0); part = -1; }
          if (open.length) return;
          const bg = /\bbgcolor\s*=\s*["']?\s*(#[0-9a-f]{3,6}|[a-z]{3,20})/i.exec(attrSrc);
          const st = /\sstyle="([^"]*)"/.exec(rawAttrs_(attrSrc));
          const css = (bg ? "background-color:" + bg[1] + ";" : "") + (st ? st[1] : "");
          if (css) begin("body", "div", ' style="' + css + '"');
          return;
        }
        // What a browser closes by itself before this tag.
        if (RAW_TABLE.has(name)) {
          if (nearest(TABLE) < 0) {   // rows pasted without their table
            closeNear(["p"], CELL_WALL);
            begin("table", "table", ' role="presentation" width="100%" cellpadding="0" cellspacing="0"');
            if (nearest(TABLE) < 0) return;
          }
          const parts = name === "td" || name === "th" ? ["td", "th", "caption", "colgroup"] : name === "tr" ? ["td", "th", "tr", "caption", "colgroup"] : [...RAW_TABLE].filter((x) => name !== "col" || !/^col/.test(x));
          while (closeNear(parts, TABLE));
          if (nearest(parts) > nearest(TABLE)) return;   // it would end a cell or row that this part is inside of
        } else if (RAW_BLOCK.has(name)) {
          closeNear(["p"], CELL_WALL);
          if (name === "li") closeNear(["li"], ["ul", "ol", ...CELL_WALL]);
          else if (name === "dt" || name === "dd") closeNear(["dt", "dd"], ["dl", ...CELL_WALL]);
        } else if (name === "a") closeNear(["a"], CELL_WALL);
        begin(name, name, rawAttrs_(attrSrc));
      },
    });
    pop(0);
    return out;
  }
  // Whether raw HTML has anything in it for a customer to see (words, or a picture) once it is cleaned.
  const rawHasWords = (html) => { const c = cleanRaw(html).replace(/<!--[\s\S]*?-->/g, ""); return /<img\b[^>]*\ssrc="[^"#]/i.test(c) || !!c.replace(/<[^>]*>/g, "").replace(/&nbsp;|&#160;|&zwnj;|&#8199;|\s/gi, ""); };

  // The merge fields, filled with this person's values (escaped). Unknown {words} are left as typed.
  function merge(html, vars, escape) {
    const v = vars || {};
    const first = String(v.firstName || (v.name ? String(v.name).trim().split(/\s+/)[0] : "") || "there");
    const map = { "first name": first, "name": v.name || "", "code": v.code || "", "shop": v.shop || v.business || "", "expires": v.expires || "", "business": v.business || "" };
    return String(html).replace(/\{(first name|name|code|shop|expires|business)\}/gi, (m0, k) => escape ? esc(map[k.toLowerCase()]) : String(map[k.toLowerCase()]));
  }

  // A design as stored, made safe and complete: known blocks only, at most MAX_BLOCKS, each field cleaned.
  function normalizeDesign(d) {
    const src = d && typeof d === "object" ? d : {};
    if (typeof src.html === "string" && src.html.trim()) return { html: String(src.html).slice(0, RAW_MAX) };
    const blocks = (Array.isArray(src.blocks) ? src.blocks : []).filter(b => b && BLOCK_TYPES.includes(b.t)).slice(0, MAX_BLOCKS).map((b) => {
      const s = (v, n) => String(v == null ? "" : v).slice(0, n);
      const o = { t: b.t };
      if (b.pad != null) o.pad = pad(b.pad, 14);
      if (b.t === "banner") Object.assign(o, { h: s(b.h, 120), s: s(b.s, 200), art: ["theme", "image", "none"].includes(b.art) ? b.art : "theme", img: s(b.img, 1000) });
      else if (b.t === "heading") Object.assign(o, { x: s(b.x, 300), align: align(b.align, "left") });
      else if (b.t === "text") Object.assign(o, { x: s(b.x, 20000), align: align(b.align, "left"), ...(COLOR_RE.test(b.color || "") ? { color: b.color } : {}) });
      else if (b.t === "code") Object.assign(o, { x: s(b.x, 200) });
      else if (b.t === "button") Object.assign(o, { x: s(b.x, 60), url: s(b.url, 1000) });
      else if (b.t === "products") o.items = (Array.isArray(b.items) ? b.items : []).slice(0, 4).map(p => ({ name: s(p && p.name, 120), price: s(p && p.price, 30), image: s(p && p.image, 1000), url: s(p && p.url, 1000) }));
      else if (b.t === "image") Object.assign(o, { src: s(b.src, 1000), alt: s(b.alt, 200), url: s(b.url, 1000) });
      else if (b.t === "spacer") o.h = pad(b.h, 24);
      return o;
    });
    return { blocks };
  }

  // A new design for a theme: its banner, a greeting with its sample text, the code box (when there is a discount),
  // its button and a short sign-off.
  function starterDesign(key, withCode) {
    const th = theme(key);
    return { blocks: [
      { t: "banner", h: th.h, s: th.s, art: "theme" },
      { t: "text", x: "Hi {first name},<br>" + esc(th.body), align: "left" },
      ...(withCode ? [{ t: "code", x: "YOUR CODE" }] : []),
      { t: "button", x: th.button, url: "" },
      { t: "divider" },
      { t: "text", x: "Questions? Just reply to this email.", align: "center" },
    ] };
  }

  // One block's table row. opts: { th, assetBase, shopUrl, vars }.
  function blockHtml(b, opts) {
    const th = opts.th, p = pad(b.pad, 14), x = (n) => merge(n, opts.vars, true);
    const row = (inner, style) => `<tr><td style="padding:${p}px 28px;${style || ""}">${inner}</td></tr>`;
    if (b.t === "banner") {
      const art = b.art === "image" ? safeImg(b.img, opts.assetBase) : b.art === "theme" ? safeImg(opts.artUrl ? opts.artUrl(opts.themeKey) : "/email-art/" + opts.themeKey + ".png", opts.assetBase) : "";
      return `<tr><td style="background:${th.bg};color:${th.fg};text-align:center;padding:0;">`
        + (art ? `<img src="${esc(art)}" width="600" alt="" style="display:block;width:100%;max-width:600px;height:auto;border:0;">` : "")
        + `<div style="padding:${art ? 18 : 34}px 24px ${art ? 24 : 34}px;">`
        + (b.h ? `<div style="font-family:Georgia,'Times New Roman',serif;font-size:32px;line-height:1.15;letter-spacing:.03em;color:${th.fg};">${x(esc(b.h))}</div>` : "")
        + (b.s ? `<div style="font-size:15px;line-height:1.5;margin-top:8px;color:${th.fg};">${x(esc(b.s))}</div>` : "")
        + `</div></td></tr>`;
    }
    if (b.t === "heading") return row(`<div style="font-family:Georgia,'Times New Roman',serif;font-size:24px;line-height:1.25;color:#232323;text-align:${align(b.align, "left")};">${x(esc(b.x))}</div>`);
    if (b.t === "text") return row(`<div style="font-size:15px;line-height:1.6;color:${color(b.color, "#232323")};text-align:${align(b.align, "left")};">${x(cleanInline(b.x))}</div>`);
    if (b.t === "code") {
      if (!opts.vars || !opts.vars.code) return opts.preview ? row(`<div style="border:2px dashed ${th.accent};padding:12px;text-align:center;color:#6b6558;font-size:13px;">The code box shows when the campaign has a discount (step 3).</div>`) : "";
      return row(`<div style="border:2px dashed ${th.accent};padding:14px;text-align:center;">`
        + (b.x ? `<div style="font-size:12px;letter-spacing:.06em;color:#6b6558;">${x(esc(b.x))}</div>` : "")
        + `<div style="font-family:'Courier New',monospace;font-size:24px;letter-spacing:.12em;color:#232323;margin-top:4px;">${esc(opts.vars.code)}</div>`
        + (opts.vars.codeLabel ? `<div style="font-size:12px;color:#6b6558;margin-top:4px;">${esc(opts.vars.codeLabel)}${opts.vars.expires ? " · until " + esc(opts.vars.expires) : ""}</div>` : "")
        + `</div>`);
    }
    if (b.t === "button") {
      const url = safeUrl(b.url) || safeUrl(opts.shopUrl) || "";
      const label = x(esc(b.x || "SHOP NOW"));
      const btn = `<span style="display:inline-block;background:${th.accent};color:${th.accentText};padding:12px 28px;border-radius:2px;font-size:14px;letter-spacing:.06em;text-decoration:none;">${label}</span>`;
      return row(`<div style="text-align:center;">${url ? `<a href="${esc(url)}" style="text-decoration:none;">${btn}</a>` : btn}</div>`);
    }
    if (b.t === "products") {
      const items = (b.items || []).slice(0, 4);
      if (!items.length) return opts.preview ? row(`<div style="border:1px dashed #ccc;padding:18px;text-align:center;color:#888;font-size:13px;">Pick products for this block.</div>`) : "";
      const w = Math.floor(100 / items.length);
      const cells = items.map((it) => {
        const img = safeImg(it.image, opts.assetBase), url = safeUrl(it.url) || safeUrl(opts.shopUrl);
        const inner = (img ? `<img src="${esc(img)}" alt="${esc(it.name)}" width="120" style="display:block;width:100%;max-width:160px;height:auto;margin:0 auto;border:0;">` : "")
          + `<div style="font-size:13px;color:#232323;margin-top:6px;">${esc(it.name)}</div>`
          + (it.price ? `<div style="font-size:13px;color:#6b6558;">${esc(it.price)}</div>` : "");
        return `<td width="${w}%" style="padding:0 6px;text-align:center;vertical-align:top;">${url ? `<a href="${esc(url)}" style="text-decoration:none;color:inherit;">${inner}</a>` : inner}</td>`;
      }).join("");
      return row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${cells}</tr></table>`);
    }
    if (b.t === "image") {
      const src = safeImg(b.src, opts.assetBase);
      if (!src) return opts.preview ? row(`<div style="border:1px dashed #ccc;padding:18px;text-align:center;color:#888;font-size:13px;">Add a picture's web address.</div>`) : "";
      const img = `<img src="${esc(src)}" alt="${esc(b.alt)}" width="544" style="display:block;width:100%;height:auto;border:0;">`;
      const url = safeUrl(b.url);
      return row(url ? `<a href="${esc(url)}">${img}</a>` : img);
    }
    if (b.t === "divider") return row(`<div style="border-top:1px solid #e5e1d8;height:1px;line-height:1px;font-size:1px;">&nbsp;</div>`);
    if (b.t === "spacer") return `<tr><td style="height:${pad(b.h, 24)}px;line-height:1px;font-size:1px;">&nbsp;</td></tr>`;
    return "";
  }

  // The whole email: { html, text }. opts: theme (key), design, vars (the person's merge values, code, codeLabel,
  // expires), preheader, shopUrl, assetBase (made absolute: "https://site"), artUrl(key) (a picture's address for the
  // theme's banner — the desktop's cid:), footerHtml / footerText (the business block and the unsubscribe line),
  // preview (true in the editor: empty blocks say what to add).
  function render(opts) {
    const o = opts || {};
    const themeKey = THEMES[o.theme] ? o.theme : "plain";
    const th = theme(themeKey);
    const design = normalizeDesign(o.design);
    const ctx = { th, themeKey, assetBase: o.assetBase || "", artUrl: o.artUrl, shopUrl: o.shopUrl || "", vars: o.vars || {}, preview: !!o.preview };
    const body = design.html != null
      ? `<tr><td style="padding:0;">${merge(cleanRaw(design.html), ctx.vars, true)}</td></tr>`
      : design.blocks.map(b => blockHtml(b, ctx)).join("");
    const pre = o.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(merge(o.preheader, ctx.vars, false))}</div>` : "";
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(o.subject || "")}</title></head>`
      + `<body style="margin:0;padding:0;background:#F6F3EC;">${pre}`
      + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F3EC;"><tr><td align="center" style="padding:20px 10px;">`
      + `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#FFFFFF;font-family:Helvetica,Arial,sans-serif;color:#232323;">`
      + body
      + `<tr><td style="padding:18px 28px 24px;border-top:1px solid #eee;font-size:12px;line-height:1.5;color:#6b6558;text-align:center;">${o.footerHtml || ""}</td></tr>`
      + `</table></td></tr></table></body></html>`;
    return { html, text: textOf(design, ctx) + (o.footerText ? "\n\n--\n" + o.footerText : "") };
  }

  // The editor's canvas: one table row of HTML per block (the same rows render() puts in the email), so a block can be
  // picked by clicking it. opts as for render().
  function blockRows(opts) {
    const o = opts || {};
    const themeKey = THEMES[o.theme] ? o.theme : "plain";
    const design = normalizeDesign(o.design);
    if (design.html != null) return null;
    const ctx = { th: theme(themeKey), themeKey, assetBase: o.assetBase || "", artUrl: o.artUrl, shopUrl: o.shopUrl || "", vars: o.vars || {}, preview: true };
    return design.blocks.map(b => blockHtml(b, ctx) || `<tr><td style="padding:6px 28px;color:#999;font-size:12px;">(empty)</td></tr>`);
  }

  // The plain-text part: each block's words, in order.
  function textOf(design, ctx) {
    const plain = (h) => String(h).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
    if (design.html != null) return merge(plain(cleanRaw(design.html).replace(/<!--[\s\S]*?-->/g, "").replace(/[ \t\r\n]+/g, " ").replace(/<\/(p|div|tr|li|table|h[1-6])>|<hr[^>]*>/gi, "\n")), ctx.vars, false)
      .replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    const out = [];
    for (const b of design.blocks) {
      if (b.t === "banner") out.push([b.h, b.s].filter(Boolean).join("\n"));
      else if (b.t === "heading") out.push(b.x);
      else if (b.t === "text") out.push(plain(cleanInline(b.x)));
      else if (b.t === "code" && ctx.vars.code) out.push((b.x ? b.x + ": " : "Your code: ") + ctx.vars.code + (ctx.vars.codeLabel ? " (" + ctx.vars.codeLabel + ")" : ""));
      else if (b.t === "button") { const u = safeUrl(b.url) || safeUrl(ctx.shopUrl); out.push((b.x || "Shop now") + (u ? ": " + u : "")); }
      else if (b.t === "products") out.push((b.items || []).map(p => "- " + p.name + (p.price ? " " + p.price : "")).join("\n"));
      else if (b.t === "image" && b.alt) out.push(b.alt);
      else if (b.t === "divider") out.push("----");
    }
    return merge(out.filter(Boolean).join("\n\n"), ctx.vars, false).trim();
  }

  root.OddCampaignRender = { THEMES, THEME_KEYS, BLOCK_TYPES, MAX_BLOCKS, theme, render, blockRows, normalizeDesign, starterDesign, cleanInline, cleanRaw, rawHasWords, RAW_MAX, merge, safeUrl, esc };
})(typeof globalThis !== "undefined" ? globalThis : this);
