// The page after a card payment goes to its heading, as the order confirmation does; and an invoice or quote uses the shop's
// color when it was typed as a name or rgb(). The real shop page in jsdom, which stands in for the browser's color
// reading. Invented shops and orders only.
const { JSDOM, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const html = storefrontPage();
async function open(url, answers) {
  const seen = [];
  const dom = new JSDOM(html, { runScripts: "dangerously", url, pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      win.scrollTo = () => {};
      win.Element.prototype.scrollIntoView = function (o) { seen.push([this.id, o && o.block].join()); };
      win.fetch = async (u) => { const k = Object.keys(answers).find(x => String(u).startsWith(x)), body = k ? answers[k] : {};
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } }; };
    } });
  await new Promise(r => setTimeout(r, 200));
  return { d: dom.window.document, seen };
}
(async () => {
  console.log("=== After a card payment ===");
  const catalog = { status: "ok", orgId: "o1", catalog: { orgId: "o1", name: "Maple Club", ready: true, accent: "#123456", products: [], categories: [], enabledPayments: ["Card"] }, business: { name: "Example Prints" } };
  const p = await open("https://maple.example.com/?stripe=success&orderId=O1-AAA&org=o1", { "/api/catalog": catalog });
  const h = p.d.querySelector(".confirmation h2");
  ok("the heading has the focus, so it's read out", !!h && /your payment went through/.test(h.textContent) && p.d.activeElement === h && h.getAttribute("tabindex") === "-1");
  ok("…and is brought into view", p.seen.join("|") === "confirmationTitle,start");

  console.log("\n=== The shop's color on an invoice and a quote ===");
  const money = { subtotal: 20, total: 20, balance: 20 };
  const line = { productId: "tee", name: "Tee", size: "M", qty: 1, unitPrice: 20, lineTotal: 20 };
  const accentOf = async (kind, orgAccent) => {
    const doc = kind === "invoice" ? { invoice: { orderId: "O1-AAA", orgId: "o1", orgName: "Maple Club", orgAccent, paid: false, items: [line], ...money, payments: [], delivery: { options: [], quotable: false, chosen: true, locked: true } } }
      : { estimate: { number: "Q-1", orgId: "o1", orgName: "Maple Club", orgAccent, status: "sent", items: [line], lines: [line], ...money } };
    const q = await open(`https://maple.example.com/?${kind}=` + "a".repeat(32), { ["/api/" + kind]: { status: "ok", ...doc } });
    const el = q.d.querySelector(".inv");
    return el ? (/--inv-accent:([^;]*)/.exec(el.getAttribute("style")) || [])[1] : "no page";
  };
  for (const kind of ["invoice", "estimate"]) {
    ok(kind + ": a color name", (await accentOf(kind, "navy")) === "#000080");
    ok(kind + ": rgb()", (await accentOf(kind, "rgb(30, 122, 76)")) === "#1e7a4c");
    ok(kind + ": #hex as saved", (await accentOf(kind, "#FFD700")) === "#FFD700");
    ok(kind + ": not a color, the usual blue", (await accentOf(kind, "red;} x{")) === "#1d4ed8");
  }
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("ran to the end", false); process.exit(1); });
