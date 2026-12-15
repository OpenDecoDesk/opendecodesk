const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");

// A product with no design of its own needs no "digitizing complete" step when nothing on the order line is left to
// digitize: the graphics picked on it already have designs (or are printed), or the product is ticked "No embroidery
// design needed". A pick with no design, a personalized line and an untouched product still need it.

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src
  .replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "")
  .replace(/export (async function|function|const)/g, "$1");
const lib = new Function(strip(read("functions/_lib/db.js")) + "\nreturn { insertOrder, getOrderById, createProduct, stagePrereqError };")();
const ok = (label, cond) => console.log(label + ":", !!cond);

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t');");
  for (const [productId, extra] of [["logo", {}], ["plain", { noDesignNeeded: true }], ["bare", {}]])
    await lib.createProduct(d1, "club", { productId, type: "shirt", name: productId, pricingMode: "flat", flatPrice: 20, visible: true, ...extra });

  const pick = (location, kind, designId) => ({ location, label: location, graphicId: 1, graphicName: "Logo", kind, designId });
  let n = 0;
  const needs = async (productId, locations, extra = {}) => {
    const orderId = "D-" + (++n);
    await lib.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-05-01T12:00:00.000Z" },
      [{ productId, name: productId, type: "shirt", size: "M", qty: 2, unitPrice: 20, ...extra }]);
    // As the storefront saves it: the line's copy of its picks (order_items.configJson).
    if (locations) d1._raw.run("UPDATE order_items SET configJson=? WHERE orderId=?", [JSON.stringify({ locations }), orderId]);
    return (await lib.getOrderById(d1, orderId)).needsDigitizing;
  };

  ok("a logo picked from the graphic options, with its design: no digitizing", await needs("logo", [pick("chest", "embroidery", 7)]) === false);
  ok("…also beside a printed pick and the reorder QR", await needs("logo", [pick("chest", "embroidery", 7), pick("back", "transfer", null), { location: "reorderqr", kind: "transfer", auto: true }]) === false);
  ok("only printed picks: nothing to digitize", await needs("logo", [pick("back", "transfer", null)]) === false);
  ok("a picked graphic with no design yet: digitizing", await needs("logo", [pick("chest", "embroidery", null)]) === true);
  ok("…even when the product is ticked No embroidery design needed", await needs("plain", [pick("chest", "embroidery", null)]) === true);
  ok("ticked No embroidery design needed, nothing picked: no digitizing", await needs("plain", null) === false);
  ok("not ticked, nothing picked: digitizing, as before", await needs("bare", null) === true && await needs("logo", []) === true);
  ok("…the reorder QR alone isn't a pick", await needs("bare", [{ location: "reorderqr", kind: "transfer", auto: true }]) === true);
  ok("a typed-in name still needs digitizing", await needs("logo", [pick("chest", "embroidery", 7)], { personalized: true, persName: "SAM" }) === true &&
    await needs("plain", null, { personalized: true, persName: "SAM" }) === true);

  // With neither a blank nor digitizing to wait for, payment is what holds Mark made.
  await lib.createProduct(d1, "club", { productId: "own", type: "shirt", name: "own", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true, noBlankNeeded: true });
  await lib.insertOrder(d1, { orderId: "U-1", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-05-01T12:00:00.000Z" },
    [{ productId: "own", name: "own", type: "shirt", size: "M", qty: 1, unitPrice: 20 }]);
  const unpaid = await lib.getOrderById(d1, "U-1");
  ok("an unpaid order with no blank and no design can't be marked made", lib.stagePrereqError(unpaid, "manufactured") === "the order isn't paid yet");
  ok("…and can once it's paid", lib.stagePrereqError({ ...unpaid, paid: true }, "manufactured") === "");
})().catch((e) => { console.log("crashed: " + (e && e.stack || e) + ":", false); process.exit(1); });
