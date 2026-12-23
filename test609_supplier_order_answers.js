// Ordering from a supplier (review 2026-12-22). (1) Only a clear "no" is a refusal: a 502, a time-out while reading, half an
// answer may all mean the supplier has the order, so they are "unknown", never "refused". (2) An order for fewer pieces
// than are needed takes only the lines it covers off Blanks to order. (3) An invoice PDF with one color and size on two
// lines adds them up.
const fs = require("fs");
const { JSDOM } = require("jsdom");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
let failed = 0;
const ok = (label, cond, got) => { if (!cond) failed++; console.log(label + ": " + !!cond); if (!cond && got !== undefined) console.log("   got " + JSON.stringify(got)); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
(async () => {
  const ps = new Function(strip(read("functions/_lib/promostandards.js")) + "\nreturn { psSendPO };")();
  const { supplierOrderCovers } = new Function(strip(read("functions/_lib/supplierOrders.js")) + "\nreturn { supplierOrderCovers };")();
  const env = (body) => `<?xml version="1.0"?><S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body>${body}</S:Body></S:Envelope>`;
  const po = { poNumber: "PO-1", orderDate: "2026-12-01T00:00:00Z", carrier: "UPS", service: "GROUND", comments: "", shipTo: { company: "Example Shop", street1: "1 Main St", city: "Springfield", state: "OH", zip: "45503" },
    lines: [{ partId: "1001", qty: 1, unitCents: 500, description: "x" }] };
  const send = async (answer, endpoints = { po: "https://supplier.example/po" }) => {
    try { return { id: (await ps.psSendPO({ endpoints, credentials: { id: "a", password: "b" } }, po, answer)).transactionId }; }
    catch (e) { return { certain: !!(e.refused || e.notSent), message: e.message }; }
  };
  const res = (text, status = 200) => async () => new Response(text, { status });
  const fault = (s) => env(`<S:Fault><faultcode>S:Server</faultcode><faultstring>${s}</faultstring></S:Fault>`);
  const message = (d) => env(`<SendPOResponse><ServiceMessageArray><ServiceMessage><code>999</code><description>${d}</description><severity>Error</severity></ServiceMessage></ServiceMessageArray></SendPOResponse>`);

  console.log("=== What an answer means ===");
  ok("a transaction id: placed", (await send(res(env("<SendPOResponse><transactionId>TX-1</transactionId></SendPOResponse>")))).id === "TX-1");
  for (const [what, answer] of [["the supplier's own error message", res(message("Payment method on file declined"))], ["a fault with a reason", res(fault("Invalid part 1001"), 500)],
    ["401", res("", 401)], ["404", res("", 404)]]) ok(what + ": refused", (await send(answer)).certain === true, await send(answer));
  ok("no Purchase Order service set up: nothing was sent, so that's certain too", (await send(res(""), {})).certain === true);
  for (const [what, answer] of [["502", res("<html>Bad gateway</html>", 502)], ["503", res("", 503)], ["504", res("", 504)], ["408", res("", 408)],
    ["no connection", async () => { throw new Error("fetch failed"); }], ["a connection lost while the answer was arriving", async () => ({ ok: true, status: 200, text: async () => { throw new Error("aborted"); } })],
    ["half an answer", res('<?xml version="1.0"?><S:Envelope><S:Body><SendPOResponse><transac')], ["an empty answer", res("")], ["an answer with no transaction id", res(env("<SendPOResponse/>"))],
    ["a program's own error", res(fault("System.Web.Services.Protocols.SoapException: Server was unable to process request. ---&gt; System.NullReferenceException: Object reference not set to an instance of an object."), 500)],
    ["a database error", res(fault("Invalid object name 'dbo.Orders'"), 500)], ["an error nobody can place", res(message("System Error"))],
    ["an error that comes with a transaction id", res(env("<SendPOResponse><transactionId>TX-9</transactionId><ServiceMessageArray><ServiceMessage><code>125</code><description>Ship method not supported, UPS used</description><severity>Error</severity></ServiceMessage></ServiceMessageArray></SendPOResponse>"))],
    ["a fault that is a time-out", res(fault("Timeout expired"), 500)], ["a fault that is a breakdown", res(fault("Server was unable to process request."), 500)], ["an \"Internal error\" message", res(message("Internal error"))]]) {
    const got = await send(answer);
    ok(what + ": not known", got.certain === false, got);
  }
  ok("the API goes by that, not by the wording", /const certain = !!\(e && \(e\.refused \|\| e\.notSent\)\);\s*result = \{ status: certain \? "failed" : "unknown"/.test(read("functions/api/orders.js")));

  console.log("\n=== Which lines an order covers ===");
  const row = (x) => ({ blankId: 1, color: "Navy", size: "L", onHand: 0, reserved: 0, items: [11, 12, 13], itemQtys: [1, 5, 2], ...x });
  const covers = (r, qty, want = [11, 12, 13]) => { const c = supplierOrderCovers([r], [{ blankId: 1, color: "Navy", size: "L", qty }], new Set(want)); return [c.itemIds, c.short, c.spareOf({ blankId: 1, color: "Navy", size: "L", qty })]; };
  ok("8 needed, 8 ordered: all of them", same(covers(row(), 8), [[11, 12, 13], 0, 0]));
  ok("1 ordered: the first line only, 2 stay", same(covers(row(), 1), [[11], 2, 0]), covers(row(), 1));
  ok("3 ordered: the lines of 1 and 2; the line of 5 stays whole", same(covers(row(), 3), [[11, 13], 1, 0]), covers(row(), 3));
  ok("4 ordered: the same, and the spare piece is remembered as on its way", same(covers(row(), 4), [[11, 13], 1, 1]), covers(row(), 4));
  ok("free stock counts: 5 on the shelf, 3 ordered covers 8, and the 5 are taken then", same(covers(row({ onHand: 6, reserved: 1 }), 3), [[11, 12, 13], 0, -5]));
  ok("…and so do pieces already on order", same(covers(row({ restockOnOrder: 3 }), 5), [[11, 12, 13], 0, -3]));
  ok("…but not the ones other lines already ordered count on", same(covers(row({ onHand: 5, restockOnOrder: -5 }), 3), [[11, 13], 1, 0]));
  ok("lines the order wasn't placed for aren't touched", same(covers(row(), 8, [12]), [[12], 0, 3]));
  ok("another blank's line isn't either", same(supplierOrderCovers([row({ blankId: 2 })], [{ blankId: 1, color: "Navy", size: "L", qty: 9 }], new Set([11])).itemIds, []));

  console.log("\n=== An invoice with a color and size on two lines ===");
  const src = read("public/admin.js"), i = src.indexOf("      if (b && preset) {"), body = src.slice(i, src.indexOf("\n      }\n      total();", i) + 8);
  const g = new JSDOM(`<div><input class="rcc-qty" data-i="0" data-color="Navy" data-size="L"><input class="rcc-cost" data-i="0"><input class="rcc-qty" data-i="1" data-color="Navy" data-size="XL"><input class="rcc-cost" data-i="1"></div>`).window.document.querySelector("div");
  new Function("b", "preset", "g", "each", "sizeKey_", body)({}, { lines: [{ color: "Navy", size: "L", qty: 24, total: 120 }, { color: "navy", size: "L", qty: 6, total: 30.5 }, { color: "Navy", size: "XL", qty: 2, total: 12 }] }, g, () => {}, (s) => String(s).toUpperCase());
  const v = (s) => g.querySelector(s).value;
  ok("24 and 6 of Navy L fill in as 30, at the two totals together", v('.rcc-qty[data-i="0"]') === "30" && v('.rcc-cost[data-i="0"]') === "150.50", [v('.rcc-qty[data-i="0"]'), v('.rcc-cost[data-i="0"]')]);
  ok("…another size on its own", v('.rcc-qty[data-i="1"]') === "2" && v('.rcc-cost[data-i="1"]') === "12.00");
  console.log(failed ? "\nFAILED " + failed : "\nall passed");
  process.exit(failed ? 1 : 0);
})();
