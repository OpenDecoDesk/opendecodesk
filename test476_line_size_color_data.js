process.env.TZ = "UTC";
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");

// Phase 13, sizes and colors on lines — the data side (functions/_lib/db.js), on real SQL (sql.js), invented data only:
//   getCapacityJobs     every job carries its line's size (order_items.size) and garment color (the line's
//                       configJson garmentColor), "" for each when the line has none; a line with two decoration types
//                       gives both of its jobs the same size and color
//   getProductionQueue  every Run order embroidery job carries the line's garmentColor ("" for a classic one-color line)
//                       next to the itemSize it already had
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const lib = new Function(strip(read("functions/_lib/db.js")) + `\nreturn { insertOrder, createProduct, createBlank, setBlankLink, createHoop, saveDesign, addDesignVersion,
  setProductDesign, getCapacityJobs, getProductionQueue };`)();
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const migrationFiles = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const T = "2026-11-02T15:00:00.000Z";
async function freshDb() {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrationFiles) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','${T}','${T}');`);
  return d1;
}

(async () => {
  console.log("=== getCapacityJobs: each job's size and garment color ===");
  {
    const d1 = await freshDb();
    const SP = (color) => JSON.stringify(Object.assign(color ? { garmentColor: color } : {}, { locations: [{ location: "Front", kind: "transfer", decoration: "screenprint" }] }));
    const TWO = JSON.stringify({ garmentColor: "Forest Green", locations: [{ location: "Left chest", kind: "embroidery" }, { location: "Back", kind: "transfer", decoration: "screenprint" }] });
    d1._raw.exec(`
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, decorationType) VALUES ('tee','club','Tee','Club tee','flat',1500,'${T}','${T}','screenprint');
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt) VALUES ('polo','club','Polo','Club polo','flat',3000,'${T}','${T}');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate) VALUES ('CLUB-1','club','Example Club','pat@example.com','2026-11-01T12:00:00Z',1,'2026-12-04');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (1,'CLUB-1','club','tee','Club tee','Tee','M',5,'${SP("Navy")}');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (2,'CLUB-1','club','tee','Club tee','Tee','',2,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (3,'CLUB-1','club','tee','Club tee','Tee','XL',1,'${SP("")}');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (4,'CLUB-1','club','polo','Club polo','Polo','L',3,'${TWO}');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (5,'CLUB-1','club','tee','Club tee','Tee','S',1,'not json');`);
    const jobs = await lib.getCapacityJobs(d1);
    const J = (id) => jobs.find(j => j.id === id) || {};
    ok("a line with a size and a chosen color: the job has size M and color Navy", J("CLUB-1#1").size === "M" && J("CLUB-1#1").garmentColor === "Navy");
    ok("a classic line with no size and no options: both are empty strings, not missing", J("CLUB-1#2").size === "" && J("CLUB-1#2").garmentColor === "");
    ok("a line whose options have no color: its size only", J("CLUB-1#3").size === "XL" && J("CLUB-1#3").garmentColor === "");
    ok("a line with two decoration types: both of its jobs have its size and color",
      J("CLUB-1#4:embroidery").size === "L" && J("CLUB-1#4:embroidery").garmentColor === "Forest Green" &&
      J("CLUB-1#4:screenprint").size === "L" && J("CLUB-1#4:screenprint").garmentColor === "Forest Green");
    ok("options that can't be read give no color (and the job is still there)", jobs.some(j => j.itemId === 5) && J("CLUB-1#5").garmentColor === "" && J("CLUB-1#5").size === "S");
    ok("every job carries both fields as strings", jobs.length >= 5 && jobs.every(j => typeof j.size === "string" && typeof j.garmentColor === "string"));
  }

  console.log("\n=== getProductionQueue: the Run order embroidery job's garment color ===");
  {
    const d1 = await freshDb();
    const hoop = await lib.createHoop(d1, { name: "Cap Frame", isCapFrame: true });
    const designId = await lib.saveDesign(d1, "club", { name: "Club Logo", stabilizer: "cutaway", hoopId: hoop });
    await lib.addDesignVersion(d1, designId, { designFileKey: "d/a.emb", designFileName: "a.emb", designFileExt: "emb", machineFileKey: "d/a.dst", machineFileName: "a.dst", machineFileExt: "dst", threadColors: [] });
    await lib.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
    await lib.setProductDesign(d1, "club", "cap", designId);
    const blank = (await lib.createBlank(d1, { name: "Cap 112", brand: "Example", color: "Navy", productType: "cap" })).id;
    await lib.setBlankLink(d1, "club", "cap", "", "OSFA", blank, "Navy", "OSFA");
    await lib.setBlankLink(d1, "club", "cap", "Navy", "OSFA", blank, "Navy", "OSFA");
    const mk = async (id, cfg) => {
      await lib.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Cust " + id, contact: id.toLowerCase() + "@example.com", placedAt: "2026-10-01T00:00:00Z" },
        [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 1, unitPrice: 20 }]);
      d1._raw.run("UPDATE order_items SET configJson=? WHERE orderId=?", [cfg, id]);
      d1._raw.run("UPDATE orders SET paid=1, blankReceivedAt='2026-10-02T00:00:00Z', designApprovedAt='2026-10-02T00:00:00Z', digitizingCompleteAt='2026-10-02T00:00:00Z' WHERE orderId=?", [id]);
    };
    await mk("NAVY", JSON.stringify({ garmentColor: "Navy", locations: [{ location: "front", label: "Cap front", kind: "embroidery", decoration: "embroidery", designId }] }));
    await mk("PLAIN", "");
    const queue = await lib.getProductionQueue(d1);
    const of = (id) => queue.find(j => j.orderId === id) || null;
    ok("both caps are on the embroidery queue", !!of("NAVY") && !!of("PLAIN"));
    ok("a line with a chosen color: garmentColor Navy, next to its size", of("NAVY") && of("NAVY").garmentColor === "Navy" && of("NAVY").itemSize === "OSFA");
    ok("a classic one-color line: garmentColor is an empty string", of("PLAIN") && of("PLAIN").garmentColor === "");
  }
  finished = true;
})();
