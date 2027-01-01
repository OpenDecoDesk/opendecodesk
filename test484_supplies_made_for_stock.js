process.env.TZ = "America/Chicago";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");

// Supplies on "Made for stock" (phase 13, migrations/0126), the real db.js on sql.js with invented data:
//   - making pieces for stock (makeForStock) takes their supplies off the count by the usage rules, at the supply's
//     average cost, each movement tied to the Made for stock entry (finishedMovementId) and carrying no order;
//   - never while the Supplies feature is off, never when the make itself is refused;
//   - voiding that entry (voidFinishedGoodsMovement) voids those movements and gives the quantity back, once only,
//     and only that entry's (another make's stay used; one already voided on the Supplies page isn't given back twice);
//   - an order's pieces still use supplies as before (no link), and there is still no un-make for them;
//   - the Supplies history lists the use with its link, and the migration, schema.sql and the list agree.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const L = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" +
  strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/db.js")) +
  "\nreturn { listSupplies, saveSupply, receiveSupply, listSupplyMovements, voidSupplyMovement, saveSupplyUsage, makeForStock, voidFinishedGoodsMovement," +
  " markItemPieceManufactured, setFeatures };")();

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const T0 = "2026-11-02T15:00:00.000Z";

async function freshDb(beforeMigration = null) {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006" && (!beforeMigration || f < beforeMigration)).sort())
    d1.execFile(read("migrations/" + f));
  return d1;
}
const rows = (d1, sql) => { const r = d1._raw.exec(sql)[0]; return r ? r.values.map(v => Object.fromEntries(r.columns.map((c, i) => [c, v[i]]))) : []; };
const one = (d1, sql) => rows(d1, sql)[0];

function seedShop(d1) {
  const t = T0;
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','${t}','${t}',1);
    INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, decorationType) VALUES ('cap','club','cap','Club cap','flat',2000,'${t}','${t}','embroidery');
    INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, decorationType) VALUES ('tee','club','shirt','Club tee','flat',1500,'${t}','${t}','screenprint');
    INSERT INTO blanks (id, name, productType, createdAt, updatedAt) VALUES (1,'Cap blank','cap','${t}','${t}'), (2,'Tee blank','shirt','${t}','${t}');
    INSERT INTO blank_sizes (blankId, color, size, purchasePriceCents, quantity) VALUES (1,'Navy','OSFA',300,20), (2,'White','OSFA',250,20);
    INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('club','cap','','OSFA',1,'Navy','OSFA'), ('club','tee','','OSFA',2,'White','OSFA');
    INSERT INTO inventory_movements (blankId, blankName, color, size, qtyDelta, unitCostCents, kind, note, occurredAt, createdAt) VALUES
      (1,'Cap blank','Navy','OSFA',20,300,'purchase','Received','2026-11-01T15:00:00.000Z','${t}'), (2,'Tee blank','White','OSFA',20,250,'purchase','Received','2026-11-01T15:00:00.000Z','${t}');`);
}
const qtyOf = async (d1, id) => (await L.listSupplies(d1, { includeInactive: true })).supplies.find(s => s.id === id).quantity;

(async () => {
  const d1 = await freshDb();
  seedShop(d1);
  const backing = (await L.saveSupply(d1, { name: "Cutaway backing", kind: "backing", unit: "sheet" })).supply;
  const ink = (await L.saveSupply(d1, { name: "White ink", kind: "ink", unit: "oz" })).supply;
  await L.receiveSupply(d1, { supplyId: backing.id, qty: 10, totalCostCents: 500, at: T0 });   // 50¢ a sheet
  await L.receiveSupply(d1, { supplyId: ink.id, qty: 20, totalCostCents: 2000, at: T0 });       // $1 an oz
  await L.saveSupplyUsage(d1, [
    { supplyId: backing.id, decorationType: "embroidery", perPiece: 1 },
    { supplyId: ink.id, decorationType: "screenprint", perPiece: 0.5 },
  ]);
  const consumes = () => rows(d1, "SELECT * FROM supply_movements WHERE kind = 'consume' ORDER BY id");
  const makeId = () => one(d1, "SELECT max(id) AS id FROM finished_goods_movements WHERE kind = 'make'").id;

  console.log("=== Made for stock uses supplies ===");
  {
    const r = await L.makeForStock(d1, { orgId: "club", productId: "cap", size: "", qty: 3, occurredAt: "2026-11-03T16:00:00.000Z" });
    ok("3 caps made for stock", r.claimed === true && one(d1, "SELECT quantity FROM ready_to_ship WHERE productId = 'cap'").quantity === 3);
    const id = makeId(), c = consumes();
    ok("the caps (embroidery) take 3 sheets of backing off the count (10 → 7)", (await qtyOf(d1, backing.id)) === 7);
    ok("…and no ink: the ink rule is for screen print", (await qtyOf(d1, ink.id)) === 20 && c.length === 1);
    ok("the use is one consume movement of −3 at the supply's average cost (50¢)", c[0].supplyId === backing.id && c[0].qty === -3 && c[0].unitCostCents === 50);
    ok("…tied to the Made for stock entry, with no order or line", c[0].finishedMovementId === id && c[0].orderId === null && c[0].itemId === null);
    ok("…noted as made for stock, with how many pieces", c[0].note === "Made for stock — Club cap (3 pieces)");
    ok("…when the pieces were made", c[0].at === "2026-11-03T16:00:00.000Z");
    const h = (await L.listSupplyMovements(d1, { supplyId: backing.id })).movements;
    ok("the Supplies history lists it with the entry it was for", h[0].kind === "consume" && h[0].qty === -3 && h[0].finishedMovementId === id && h[0].orderId === null);
    ok("…and other movements have none", h[1].kind === "purchase" && h[1].finishedMovementId === null);

    const t = await L.makeForStock(d1, { orgId: "club", productId: "tee", size: "", qty: 4 });
    ok("4 tees (screen print) use 2 oz of ink and no backing", t.claimed === true && (await qtyOf(d1, ink.id)) === 18 && (await qtyOf(d1, backing.id)) === 7);
    ok("…their movement points at the tees' entry", consumes().at(-1).finishedMovementId === makeId() && consumes().at(-1).note === "Made for stock — Club tee (4 pieces)");

    console.log("\n=== Voiding the entry gives them back ===");
    const before = consumes().length;
    await L.voidFinishedGoodsMovement(d1, id, "entered twice");
    ok("voiding the caps' entry puts the 3 sheets back (7 → 10)", (await qtyOf(d1, backing.id)) === 10);
    const back = one(d1, `SELECT * FROM supply_movements WHERE finishedMovementId = ${id}`);
    ok("…the use is voided, not deleted, and says it was given back", !!back.voidedAt && back.note === "Made for stock — Club cap (3 pieces) — given back: the Made for stock entry was voided" && consumes().length === before);
    ok("…its blanks are back too, as before", one(d1, "SELECT quantity FROM blank_sizes WHERE blankId = 1").quantity === 20);
    ok("…and the tees' ink stays used", (await qtyOf(d1, ink.id)) === 18 && !one(d1, `SELECT voidedAt FROM supply_movements WHERE finishedMovementId = ${makeId()}`).voidedAt);
    const h2 = (await L.listSupplyMovements(d1, { supplyId: backing.id })).movements;
    ok("the history still shows the use, now voided, with its entry", h2[0].finishedMovementId === id && !!h2[0].voidedAt);
    let again = ""; try { await L.voidFinishedGoodsMovement(d1, id, "again"); } catch (e) { again = e.message; }
    ok("voiding the entry again is refused and gives nothing back twice", again === "That entry isn't there or is already voided." && (await qtyOf(d1, backing.id)) === 10);
  }

  console.log("\n=== A use voided on the Supplies page first ===");
  {
    await L.makeForStock(d1, { orgId: "club", productId: "cap", size: "", qty: 2 });
    const id = makeId(), use = consumes().at(-1);
    ok("2 caps use 2 sheets (10 → 8)", (await qtyOf(d1, backing.id)) === 8 && use.finishedMovementId === id);
    await L.voidSupplyMovement(d1, use.id, "pat@example.com");
    ok("voiding the use itself puts them back (8 → 10)", (await qtyOf(d1, backing.id)) === 10);
    await L.voidFinishedGoodsMovement(d1, id, "wrong product");
    ok("voiding the entry afterwards doesn't give them back a second time", (await qtyOf(d1, backing.id)) === 10);
  }

  console.log("\n=== Two makes, one voided ===");
  {
    await L.makeForStock(d1, { orgId: "club", productId: "cap", size: "", qty: 1 });
    const first = makeId();
    await L.makeForStock(d1, { orgId: "club", productId: "cap", size: "", qty: 2 });
    const second = makeId();
    ok("1 then 2 caps use 3 sheets (10 → 7), each tied to its own entry", (await qtyOf(d1, backing.id)) === 7 && first !== second &&
      one(d1, `SELECT qty FROM supply_movements WHERE finishedMovementId = ${first}`).qty === -1 && one(d1, `SELECT qty FROM supply_movements WHERE finishedMovementId = ${second}`).qty === -2);
    await L.voidFinishedGoodsMovement(d1, second, "made one too many runs");
    ok("voiding the second gives back only its 2 (7 → 9)", (await qtyOf(d1, backing.id)) === 9 && !one(d1, `SELECT voidedAt FROM supply_movements WHERE finishedMovementId = ${first}`).voidedAt);
  }

  console.log("\n=== When no supplies are used ===");
  {
    const n0 = consumes().length, b0 = await qtyOf(d1, backing.id);
    let refused = ""; try { await L.makeForStock(d1, { orgId: "club", productId: "cap", size: "", qty: 500 }); } catch (e) { refused = e.message; }
    ok("a make refused for want of blanks uses no supplies", /free/.test(refused) && consumes().length === n0 && (await qtyOf(d1, backing.id)) === b0);
    await L.setFeatures(d1, { supplies: false });
    const r = await L.makeForStock(d1, { orgId: "club", productId: "cap", size: "", qty: 2 });
    ok("with Supplies switched off, caps are still made for stock", r.claimed === true);
    ok("…but use no supplies", consumes().length === n0 && (await qtyOf(d1, backing.id)) === b0);
    await L.voidFinishedGoodsMovement(d1, makeId(), "test");
    ok("…and voiding that entry gives nothing back", (await qtyOf(d1, backing.id)) === b0);
    await L.setFeatures(d1, { supplies: true });
    await L.saveSupplyUsage(d1, []);
    await L.makeForStock(d1, { orgId: "club", productId: "cap", size: "", qty: 1 });
    ok("with no usage rules, nothing is used", consumes().length === n0 && (await qtyOf(d1, backing.id)) === b0);
    await L.saveSupplyUsage(d1, [{ supplyId: backing.id, decorationType: "embroidery", perPiece: 1 }]);
  }

  console.log("\n=== An order's pieces, as before ===");
  {
    d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('EX-1','club','Example Club','pat@example.com','${T0}',1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (11,'EX-1','club','cap','Club cap','Item','',1,2000,'{}');`);
    const b0 = await qtyOf(d1, backing.id);
    await L.markItemPieceManufactured(d1, "EX-1", 11, "2026-11-04T16:00:00.000Z");
    const use = one(d1, "SELECT * FROM supply_movements WHERE itemId = 11");
    ok("a made order piece still uses its supply, noted for its order, with no Made for stock entry",
      use.qty === -1 && use.orderId === "EX-1" && use.note === "Used for order EX-1 (1 piece)" && use.finishedMovementId === null && (await qtyOf(d1, backing.id)) === b0 - 1);
  }

  console.log("\n=== The migration ===");
  {
    const mig = read("migrations/0126_supply_finished_link.sql"), schema = read("schema.sql");
    ok("0126 only adds a column and its index", !/\b(DROP|RENAME|UPDATE|DELETE)\b/i.test(mig.replace(/^--.*$/gm, "")) &&
      /ALTER TABLE supply_movements ADD COLUMN finishedMovementId INTEGER;/.test(mig) && /CREATE INDEX IF NOT EXISTS idx_supply_movements_finished ON supply_movements\(finishedMovementId\) WHERE finishedMovementId IS NOT NULL;/.test(mig));
    ok("schema.sql has the same column and index", /voidedAt\s+TEXT,\s*finishedMovementId INTEGER,\s*requestKey TEXT\s*\);/.test(schema) &&
      /CREATE INDEX IF NOT EXISTS idx_supply_movements_finished ON supply_movements\(finishedMovementId\) WHERE finishedMovementId IS NOT NULL;/.test(schema));
    ok("the migration list ships it", /"0125_board_unpaid_label\.sql",\s*"0126_supply_finished_link\.sql",/.test(read("functions/_lib/migrationList.js")));
    const old = await freshDb("0126");
    ok("before it, supply movements have no link", !rows(old, "PRAGMA table_info(supply_movements)").some(c => c.name === "finishedMovementId"));
    old._raw.exec(`INSERT INTO supplies (name, kind, unit, quantity, createdAt) VALUES ('Backing','backing','sheet',4,'${T0}');
      INSERT INTO supply_movements (supplyId, kind, qty, at) VALUES (1, 'purchase', 4, '${T0}');`);
    old.execFile(mig);
    ok("after it, an existing movement has none (NULL)", one(old, "SELECT finishedMovementId FROM supply_movements").finishedMovementId === null);
  }

  console.log("\n=== The Supplies page ===");
  {
    const page = read("public/admin-supplies.js");
    ok("a use from Made for stock shows “Made for stock” where an order's use shows the order",
      /m\.orderId \? `<span class="mono">\$\{escapeHtml\(m\.orderId\)\}<\/span>` : m\.finishedMovementId \? "Made for stock" : "—"/.test(page));
    ok("…and once its entry is voided it is marked “Given back” rather than “Void”", /m\.voidedAt \? ` <span class="cust-tag">\$\{m\.finishedMovementId \? "Given back" : "Void"\}<\/span>` : ""/.test(page));
  }

  finished = true;
})();
