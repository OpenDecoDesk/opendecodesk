process.env.TZ = "America/Chicago";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");

// Supplies stock (phase 9, migrations/0122), the real db.js on sql.js with invented data and fixed times:
//   - the supplies list (low flag, inactive ones), a supply's own form, and every refusal;
//   - receiving at average cost (first receipt, later ones, rounding, from below zero), counting, adjusting with a note;
//   - the history (paging, an order's use) and voiding a movement, which puts the quantity back;
//   - the usage rules (save and list, every refusal) and what one piece uses (a product's rules beat a type's,
//     "any type", per 1,000 stitches only for embroidery);
//   - pieces made taking supplies out of stock while the Supplies feature is on (never while it's off, never held
//     up by stock going below zero), and profit per job counting what the pieces really used instead of the estimate.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const L = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" +
  strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/db.js")) +
  "\nreturn { listSupplies, saveSupply, receiveSupply, countSupply, adjustSupply, listSupplyMovements, voidSupplyMovement, listSupplyUsage," +
  " saveSupplyUsage, supplyUseFor_, makeItemPieces_, markItemPieceManufactured, consumeBlanksForOrder, getOrderProfit, setFeatures, getFeatures, SUPPLY_KINDS };")();

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const T0 = "2026-11-02T15:00:00.000Z";
const T = (h) => new Date(Date.parse(T0) + h * 3600000).toISOString();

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
    INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, decorationType, suppliesCostCents) VALUES ('cap','club','Cap','Club cap','flat',2000,'${t}','${t}','embroidery',40);
    INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, decorationType) VALUES ('tee','club','Tee','Club tee','flat',1500,'${t}','${t}','screenprint');
    INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, decorationType) VALUES ('polo','club','Polo','Club polo','flat',3000,'${t}','${t}','embroidery');
    INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, digital, noDesignNeeded, suppliesCostCents) VALUES ('guide','club','Guide','Club guide','flat',500,'${t}','${t}',1,1,40);
    INSERT INTO global_settings (key, value) VALUES ('pricing', '{"suppliesCents":15}');`);
}
function addOrder(d1, orderId, lines) {
  d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('${orderId}','club','Example Club','pat@example.com','${T0}',1);`);
  for (const l of lines) d1._raw.exec(`INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson${l.fromStock ? ", fromStock" : ""})
    VALUES (${l.id},'${orderId}','club','${l.productId}','${l.productId}','Item','M',${l.qty},${l.qty * 1000},'${l.config ? JSON.stringify(l.config) : "{}"}'${l.fromStock ? ", 1" : ""});`);
}
const qtyOf = async (d1, id) => (await L.listSupplies(d1, { includeInactive: true })).supplies.find(s => s.id === id).quantity;
const supOf = async (d1, id) => (await L.listSupplies(d1, { includeInactive: true })).supplies.find(s => s.id === id);

(async () => {
  const d1 = await freshDb();
  seedShop(d1);

  console.log("=== A supply's own form ===");
  ok("there are eight kinds of supply: backing, bobbin, needle, thread, ink, film, powder and other",
    L.SUPPLY_KINDS.join(",") === "backing,bobbin,needle,thread,ink,film,powder,other");
  ok("a supply needs a name", (await L.saveSupply(d1, { name: "   " })).error === "Give the supply a name.");
  ok("a supply sent as nothing at all is refused the same way", (await L.saveSupply(d1)).error === "Give the supply a name.");
  ok("a name longer than 80 characters is refused", (await L.saveSupply(d1, { name: "x".repeat(81) })).error === "A supply's name is 80 characters at most.");
  ok("a unit longer than 20 characters is refused", (await L.saveSupply(d1, { name: "Backing", unit: "y".repeat(21) })).error === "The unit is 20 characters at most (each, yard, cone…).");
  ok("a note longer than 300 characters is refused", (await L.saveSupply(d1, { name: "Backing", note: "n".repeat(301) })).error === "The note is 300 characters at most.");
  ok("a kind that isn't on the list is refused", (await L.saveSupply(d1, { name: "Backing", kind: "glitter" })).error === "Choose what kind of supply it is.");
  for (const bad of [-1, "lots", 1000001])
    ok(`a reorder level of ${JSON.stringify(bad)} is refused`, (await L.saveSupply(d1, { name: "Backing", reorderLevel: bad })).error === "The reorder level is a number from 0 up, or blank for none.");
  ok("changing a supply that isn't on file is refused", (await L.saveSupply(d1, { id: 999, name: "Backing" })).error === "That supply isn't on file any more.");
  ok("nothing refused was saved", one(d1, "SELECT COUNT(*) AS n FROM supplies").n === 0);

  const plain = (await L.saveSupply(d1, { name: "  Machine oil  " })).supply;
  ok("a new supply with only a name is kind other, counted each, with none on hand and no cost yet",
    plain.name === "Machine oil" && plain.kind === "other" && plain.unit === "each" && plain.quantity === 0 && plain.avgCostCents === 0);
  ok("it is active, has no reorder level and so is never low", plain.active === true && plain.reorderLevel === null && plain.low === false);
  ok("it is dated when it was made", typeof plain.createdAt === "string" && Number.isFinite(Date.parse(plain.createdAt)));
  const backing = (await L.saveSupply(d1, { name: "Cutaway backing", kind: "backing", unit: "sheet", reorderLevel: "2.123456", note: "Medium weight" })).supply;
  ok("a reorder level is kept to 4 decimal places", backing.reorderLevel === 2.1235);
  ok("a supply with none on hand at or under its reorder level is low", backing.low === true);
  const thread = (await L.saveSupply(d1, { name: "black thread", kind: "thread", unit: "cone", reorderLevel: 0 })).supply;
  ok("a reorder level of 0 is a level, so 0 on hand is low", thread.reorderLevel === 0 && thread.low === true);
  const bobbin = (await L.saveSupply(d1, { name: "Bobbins", kind: "bobbin", reorderLevel: "" })).supply;
  ok("a blank reorder level means none", bobbin.reorderLevel === null && bobbin.low === false);
  const old = (await L.saveSupply(d1, { name: "Aerosol adhesive", kind: "other", active: false })).supply;
  ok("a supply can be saved as not in use", old.active === false);

  const edited = (await L.saveSupply(d1, { id: plain.id, name: "Machine oil", kind: "other", unit: "oz", reorderLevel: 5, note: "Sewing machine oil" })).supply;
  ok("an edit changes the unit, reorder level and note", edited.unit === "oz" && edited.reorderLevel === 5 && edited.note === "Sewing machine oil");
  ok("an edit that doesn't say active keeps it in use", edited.active === true);
  d1._raw.exec(`UPDATE supplies SET quantity = 7, avgCostCents = 300 WHERE id = ${plain.id}`);
  const edited2 = (await L.saveSupply(d1, { id: String(plain.id), name: "Machine oil", unit: "oz", reorderLevel: "" })).supply;
  ok("an edit never changes the quantity or the average cost", edited2.quantity === 7 && edited2.avgCostCents === 300);
  ok("an edit with a blank reorder level clears it", edited2.reorderLevel === null);

  console.log("=== The supplies list ===");
  {
    const list = (await L.listSupplies(d1)).supplies;
    ok("the list shows supplies in use only, by name whatever the case", list.map(s => s.name).join("|") === "black thread|Bobbins|Cutaway backing|Machine oil");
    const all = (await L.listSupplies(d1, { includeInactive: true })).supplies;
    ok("asked for, supplies not in use are listed too, after the ones in use", all.length === 5 && all[4].name === "Aerosol adhesive" && all[4].active === false);
    ok("the list says which are low", list.filter(s => s.low).map(s => s.name).join("|") === "black thread|Cutaway backing");
    await L.saveSupply(d1, { id: old.id, name: "Aerosol adhesive", active: true });
    ok("a supply put back in use shows in the list again", (await L.listSupplies(d1)).supplies.some(s => s.id === old.id));
    await L.saveSupply(d1, { id: old.id, name: "Aerosol adhesive", active: 0 });
  }

  console.log("=== Receiving at average cost ===");
  {
    ok("receiving for a supply not on file is refused", (await L.receiveSupply(d1, { supplyId: 999, qty: 1 })).error === "That supply isn't on file any more.");
    ok("receiving without saying which supply is refused", (await L.receiveSupply(d1, { qty: 1 })).error === "That supply isn't on file any more.");
    ok("a time that isn't a time is refused", (await L.receiveSupply(d1, { supplyId: backing.id, qty: 1, at: "someday" })).error === "That isn't a date and time.");
    ok("a note longer than 300 characters is refused", (await L.receiveSupply(d1, { supplyId: backing.id, qty: 1, note: "n".repeat(301) })).error === "The note is 300 characters at most.");
    for (const q of [0, -2, "ten", 1000001])
      ok(`receiving a quantity of ${JSON.stringify(q)} is refused`, (await L.receiveSupply(d1, { supplyId: backing.id, qty: q })).error === "Say how many came in (more than 0).");
    for (const c of [-1, 12.5, "lots", 100000001])
      ok(`a total cost of ${JSON.stringify(c)} cents is refused`, (await L.receiveSupply(d1, { supplyId: backing.id, qty: 1, totalCostCents: c })).error === "The total cost is an amount from $0 up.");
    ok("nothing refused was received", one(d1, "SELECT COUNT(*) AS n FROM supply_movements").n === 0 && (await qtyOf(d1, backing.id)) === 0);

    const r1 = await L.receiveSupply(d1, { supplyId: backing.id, qty: 10, totalCostCents: 1000, note: "Box of 10", by: "pat@example.com", at: "2026-11-02T09:00:00-06:00" });
    ok("the first receipt sets the average cost to its cost each (1000 ÷ 10 = 100)", r1.supply.quantity === 10 && r1.supply.avgCostCents === 100);
    ok("with 10 on hand it is no longer low", r1.supply.low === false);
    const m1 = one(d1, "SELECT * FROM supply_movements ORDER BY id DESC LIMIT 1");
    ok("it is written as a purchase of +10 at 100 each, with its note, who and when (kept as UTC)",
      m1.kind === "purchase" && m1.qty === 10 && m1.unitCostCents === 100 && m1.note === "Box of 10" && m1.by === "pat@example.com" && m1.at === "2026-11-02T15:00:00.000Z");
    const r2 = await L.receiveSupply(d1, { supplyId: backing.id, qty: "10", totalCostCents: "3000", at: T(1) });
    ok("a later receipt averages what was on hand with what came in ((10 × 100 + 3000) ÷ 20 = 200)", r2.supply.quantity === 20 && r2.supply.avgCostCents === 200);
    const r3 = await L.receiveSupply(d1, { supplyId: backing.id, qty: 3, totalCostCents: 100, at: T(2) });
    ok("the average is rounded to the cent ((20 × 200 + 100) ÷ 23 = 178.26 → 178)", r3.supply.quantity === 23 && r3.supply.avgCostCents === 178);
    ok("the purchase's own cost each is rounded too (100 ÷ 3 → 33)", one(d1, "SELECT unitCostCents FROM supply_movements ORDER BY id DESC LIMIT 1").unitCostCents === 33);

    const oil = plain.id;   // 7 on hand at 300
    d1._raw.exec(`UPDATE supplies SET quantity = 1, avgCostCents = 100 WHERE id = ${oil}`);
    const half = await L.receiveSupply(d1, { supplyId: oil, qty: 1, totalCostCents: 101, at: T(3) });
    ok("half a cent rounds up ((1 × 100 + 101) ÷ 2 = 100.5 → 101)", half.supply.avgCostCents === 101);
    const free = await L.receiveSupply(d1, { supplyId: oil, qty: 2, at: T(4) });
    ok("a receipt with no cost given brings stock in free, so the average comes down ((2 × 101 + 0) ÷ 4 → 51)", free.supply.quantity === 4 && free.supply.avgCostCents === 51);
    const blankCost = await L.receiveSupply(d1, { supplyId: oil, qty: 4, totalCostCents: "", at: T(4) });
    ok("a blank total cost counts as $0", blankCost.supply.quantity === 8 && blankCost.supply.avgCostCents === 26);
    const frac = await L.receiveSupply(d1, { supplyId: thread.id, qty: 1.23456, totalCostCents: 1235, at: T(5) });
    ok("a quantity is kept to 4 decimal places", frac.supply.quantity === 1.2346 && frac.supply.avgCostCents === 1000);

    d1._raw.exec(`UPDATE supplies SET quantity = -3, avgCostCents = 999 WHERE id = ${bobbin.id}`);
    const fromBelow = await L.receiveSupply(d1, { supplyId: bobbin.id, qty: 10, totalCostCents: 500, at: T(6) });
    ok("receiving into stock that went below zero starts the average afresh from this cost (500 ÷ 10 = 50)", fromBelow.supply.avgCostCents === 50 && fromBelow.supply.quantity === 7);
    d1._raw.exec(`UPDATE supplies SET quantity = 0, avgCostCents = 999 WHERE id = ${old.id}`);
    const fromZero = await L.receiveSupply(d1, { supplyId: old.id, qty: 4, totalCostCents: 1000, at: T(6) });
    ok("receiving into none on hand (even a supply not in use) does too (1000 ÷ 4 = 250)", fromZero.supply.avgCostCents === 250 && fromZero.supply.quantity === 4);

    const before = Date.now();
    await L.receiveSupply(d1, { supplyId: oil, qty: 1, totalCostCents: 26 });
    const stamped = Date.parse(one(d1, "SELECT at FROM supply_movements ORDER BY id DESC LIMIT 1").at);
    ok("a receipt with no time given is dated now", stamped >= before - 1000 && stamped <= Date.now() + 1000);
  }

  console.log("=== Counting ===");
  {
    ok("a count for a supply not on file is refused", (await L.countSupply(d1, { supplyId: 999, counted: 1 })).error === "That supply isn't on file any more.");
    for (const c of [undefined, "", -1, "a few", 1000001])
      ok(`a count of ${JSON.stringify(c)} is refused`, (await L.countSupply(d1, { supplyId: backing.id, counted: c })).error === "Say how many you counted (0 or more).");
    const c1 = await L.countSupply(d1, { supplyId: backing.id, counted: 20, note: "Shelf count", by: "pat@example.com", at: T(7) });
    ok("a count sets the quantity to what was counted", c1.supply.quantity === 20);
    const m = one(d1, "SELECT * FROM supply_movements ORDER BY id DESC LIMIT 1");
    ok("it is written as a count of the difference (20 − 23 = −3) at the average cost", m.kind === "count" && m.qty === -3 && m.unitCostCents === 178 && m.note === "Shelf count");
    ok("a count never changes the average cost", c1.supply.avgCostCents === 178);
    const c2 = await L.countSupply(d1, { supplyId: backing.id, counted: "25.5", at: T(8) });
    ok("a count above what was on file writes the difference as more (+5.5)", c2.supply.quantity === 25.5 && one(d1, "SELECT qty FROM supply_movements ORDER BY id DESC LIMIT 1").qty === 5.5);
    const c0 = await L.countSupply(d1, { supplyId: thread.id, counted: 0, at: T(8) });
    ok("a count of 0 is allowed and makes the supply low", c0.supply.quantity === 0 && c0.supply.low === true);
  }

  console.log("=== Adjusting by hand ===");
  {
    ok("an adjustment needs a note saying why", (await L.adjustSupply(d1, { supplyId: backing.id, qty: -1 })).error === "Say why (a note) — it's kept with the change.");
    ok("a note of only spaces doesn't count", (await L.adjustSupply(d1, { supplyId: backing.id, qty: -1, note: "   " })).error === "Say why (a note) — it's kept with the change.");
    ok("an adjustment for a supply not on file is refused first", (await L.adjustSupply(d1, { supplyId: 999, qty: -1, note: "x" })).error === "That supply isn't on file any more.");
    for (const q of [undefined, "", 0, "some", 1000001, -1000001])
      ok(`an adjustment of ${JSON.stringify(q)} is refused`, (await L.adjustSupply(d1, { supplyId: backing.id, qty: q, note: "Damaged" })).error === "Say how many to add (+) or take off (−).");
    const a1 = await L.adjustSupply(d1, { supplyId: backing.id, qty: -2.5, note: "Water damaged", by: "pat@example.com", at: T(9) });
    ok("taking 2.5 off leaves 23", a1.supply.quantity === 23);
    const m = one(d1, "SELECT * FROM supply_movements ORDER BY id DESC LIMIT 1");
    ok("it is written as an adjustment of −2.5 at the average cost, with its note", m.kind === "adjust" && m.qty === -2.5 && m.unitCostCents === 178 && m.note === "Water damaged" && m.by === "pat@example.com");
    const a2 = await L.adjustSupply(d1, { supplyId: backing.id, qty: "4", note: "Found a box", at: T(10) });
    ok("adding 4 makes 27 and leaves the average cost alone", a2.supply.quantity === 27 && a2.supply.avgCostCents === 178);
  }

  console.log("=== The history, a page at a time ===");
  let backingMoves;
  {
    const all = await L.listSupplyMovements(d1, { supplyId: backing.id });
    backingMoves = all.movements;
    ok("one supply's history lists only its movements, newest first", all.movements.length === 7 && all.movements.every(m => m.supplyId === backing.id) &&
      all.movements.every((m, i, a) => i === 0 || a[i - 1].id > m.id));
    ok("each shows the supply's name and unit", all.movements[0].supplyName === "Cutaway backing" && all.movements[0].unit === "sheet");
    ok("and its kind, quantity, cost each, note, who, when and whether it is voided",
      all.movements[0].kind === "adjust" && all.movements[0].qty === 4 && all.movements[0].unitCostCents === 178 && all.movements[0].note === "Found a box" &&
      all.movements[0].at === T(10) && all.movements[0].by === "" && all.movements[0].voidedAt === null && all.movements[0].orderId === null && all.movements[0].itemId === null);
    ok("with nothing more to show there is no next page", all.next === null);
    const p1 = await L.listSupplyMovements(d1, { supplyId: backing.id, limit: 3 });
    ok("a page of 3 shows the 3 newest and points to the next page", p1.movements.length === 3 && p1.next === p1.movements[2].id && p1.movements[0].id === backingMoves[0].id);
    const p2 = await L.listSupplyMovements(d1, { supplyId: backing.id, limit: 3, before: p1.next });
    ok("the next page carries on where the first ended", p2.movements.map(m => m.id).join() === backingMoves.slice(3, 6).map(m => m.id).join() && p2.next === p2.movements[2].id);
    const p3 = await L.listSupplyMovements(d1, { supplyId: backing.id, limit: 3, before: String(p2.next) });
    ok("the last page has what is left and no next page", p3.movements.length === 1 && p3.movements[0].id === backingMoves[6].id && p3.next === null);
    const exact = await L.listSupplyMovements(d1, { supplyId: backing.id, limit: 7 });
    ok("a page that ends exactly at the last movement has no next page", exact.movements.length === 7 && exact.next === null);
    const every = await L.listSupplyMovements(d1, {});
    ok("with no supply given, every supply's movements are listed", every.movements.some(m => m.supplyId === thread.id) && every.movements.some(m => m.supplyId === backing.id));
    ok("a page size that isn't a number shows 50", (await L.listSupplyMovements(d1, { limit: "many" })).movements.length === Math.min(50, every.movements.length));
    ok("a page is at least one movement", (await L.listSupplyMovements(d1, { limit: -5 })).movements.length === 1);
    ok("a 'before' that isn't a number is ignored", (await L.listSupplyMovements(d1, { supplyId: backing.id, before: "abc" })).movements.length === 7);
    for (let i = 0; i < 205; i++) d1._raw.exec(`INSERT INTO supply_movements (supplyId, kind, qty, unitCostCents, note, at) VALUES (${old.id}, 'adjust', 1, 0, 'Bulk', '${T(11)}')`);
    const capped = await L.listSupplyMovements(d1, { supplyId: old.id, limit: 1000 });
    ok("a page is at most 200 movements", capped.movements.length === 200 && capped.next === capped.movements[199].id);
    d1._raw.exec(`DELETE FROM supply_movements WHERE note = 'Bulk'`);
  }

  let glue;
  console.log("=== Voiding a movement puts the quantity back ===");
  {
    ok("voiding a movement that isn't on file is refused", (await L.voidSupplyMovement(d1, 99999)).error === "That movement isn't on file.");
    const adj = backingMoves[0];   // +4, "Found a box"
    const v1 = await L.voidSupplyMovement(d1, adj.id, "pat@example.com");
    ok("voiding the +4 adjustment takes the 4 back off (27 → 23)", v1.ok === true && v1.supply.quantity === 23);
    const after = one(d1, `SELECT note, voidedAt FROM supply_movements WHERE id = ${adj.id}`);
    ok("the movement is marked voided, noting who voided it", !!after.voidedAt && after.note === "Found a box (voided by pat@example.com)");
    ok("voiding it again is refused and changes nothing", (await L.voidSupplyMovement(d1, adj.id, "pat@example.com")).error === "That movement is already voided." && (await qtyOf(d1, backing.id)) === 23);
    const minus = backingMoves[1];   // −2.5
    const v2 = await L.voidSupplyMovement(d1, minus.id);
    ok("voiding the −2.5 adjustment puts the 2.5 back (23 → 25.5)", v2.supply.quantity === 25.5);
    ok("voided with nobody named, its note is left as it was", one(d1, `SELECT note FROM supply_movements WHERE id = ${minus.id}`).note === "Water damaged");
    const count = backingMoves[3];   // count −3 (23 → 20)
    const v3 = await L.voidSupplyMovement(d1, count.id);
    ok("voiding a count undoes the difference it wrote (−3 back on: 25.5 → 28.5)", v3.supply.quantity === 28.5 && v3.supply.avgCostCents === 178);

    // A purchase: 28.5 on hand at 178; the 3 bought at 33 each leave → (28.5 × 178 − 3 × 33) ÷ 25.5 = 195.06 → 195.
    const buy3 = backingMoves[4];
    const v4 = await L.voidSupplyMovement(d1, buy3.id);
    ok("voiding a purchase takes its quantity off (28.5 → 25.5)", v4.supply.quantity === 25.5);
    ok("and takes its cost out of the average while stock remains ((28.5 × 178 − 3 × 33) ÷ 25.5 → 195)", v4.supply.avgCostCents === 195);
    // A purchase bigger than what is left: the average stays as it was.
    const oneBuy = await L.receiveSupply(d1, { supplyId: thread.id, qty: 5, totalCostCents: 5000, at: T(12) });   // 0 on hand → 5 at 1000
    await L.adjustSupply(d1, { supplyId: thread.id, qty: -3, note: "Used for samples", at: T(12) });
    const buyId = one(d1, `SELECT id FROM supply_movements WHERE supplyId = ${thread.id} AND kind = 'purchase' ORDER BY id DESC LIMIT 1`).id;
    ok("voiding a purchase when some of it is used is refused, saying what would be left (test628)", (await L.voidSupplyMovement(d1, buyId)).code === "alreadyUsed" && (await qtyOf(d1, thread.id)) === 2);
    await L.countSupply(d1, { supplyId: thread.id, counted: 5, onHand: 2 });   // none on the shelf, plus the 5 it is about to take off
    const v5 = await L.voidSupplyMovement(d1, buyId, "");
    ok("…and once it's counted, it voids to 0 and keeps the average", oneBuy.supply.avgCostCents === 1000 && v5.supply.quantity === 0 && v5.supply.avgCostCents === 1000);
    // A purchase whose cost was more than everything on hand is worth: the average never goes below 0.
    glue = (await L.saveSupply(d1, { name: "Spray glue", kind: "other" })).supply;
    await L.receiveSupply(d1, { supplyId: glue.id, qty: 1, totalCostCents: 10000, at: T(13) });
    await L.receiveSupply(d1, { supplyId: glue.id, qty: 9, totalCostCents: 0, at: T(13) });   // 10 at 1000
    d1._raw.exec(`UPDATE supplies SET avgCostCents = 10 WHERE id = ${glue.id}`);
    const glueBuy = one(d1, `SELECT id FROM supply_movements WHERE supplyId = ${glue.id} ORDER BY id LIMIT 1`).id;
    const v6 = await L.voidSupplyMovement(d1, glueBuy);
    ok("voiding a purchase never leaves a negative average cost", v6.supply.quantity === 9 && v6.supply.avgCostCents === 0);
    const voidedList = await L.listSupplyMovements(d1, { supplyId: backing.id });
    ok("the history shows when a movement was voided", voidedList.movements.filter(m => m.voidedAt).length === 4);
  }

  console.log("=== The usage rules ===");
  {
    const E = (r) => r && r.error;
    ok("the rules must be a list", E(await L.saveSupplyUsage(d1, { supplyId: backing.id })) === "The usage rules must be a list.");
    ok("more than 500 rules are refused", E(await L.saveSupplyUsage(d1, Array.from({ length: 501 }, () => ({ supplyId: backing.id, perPiece: 1 })))) === "Up to 500 usage rules.");
    ok("a rule that isn't an object is refused, naming its place", E(await L.saveSupplyUsage(d1, [{ supplyId: backing.id, perPiece: 1 }, null])) === "Rule 2: isn't a rule.");
    ok("a rule for a supply not on file is refused", E(await L.saveSupplyUsage(d1, [{ supplyId: 999, perPiece: 1 }])) === "Rule 1: choose a supply.");
    ok("a decoration type that isn't one we know is refused", E(await L.saveSupplyUsage(d1, [{ supplyId: backing.id, decorationType: "knitting", perPiece: 1 }])) === "Rule 1: choose a decoration type, or Any.");
    ok("a product name too long to be one is refused", E(await L.saveSupplyUsage(d1, [{ supplyId: backing.id, productId: "p".repeat(65), perPiece: 1 }])) === "Rule 1: that product isn't one we know.");
    for (const v of [-1, "lots", 10001])
      ok(`an amount per piece of ${JSON.stringify(v)} is refused`, E(await L.saveSupplyUsage(d1, [{ supplyId: backing.id, perPiece: v }])) === "Rule 1: the amount per piece is a number from 0 up.");
    for (const v of [-0.5, "x", 10001])
      ok(`an amount per 1,000 stitches of ${JSON.stringify(v)} is refused`, E(await L.saveSupplyUsage(d1, [{ supplyId: thread.id, decorationType: "embroidery", per1000Stitches: v }])) === "Rule 1: the amount per 1,000 stitches is a number from 0 up.");
    ok("a per-1,000-stitches amount on a type that isn't embroidery is refused",
      E(await L.saveSupplyUsage(d1, [{ supplyId: thread.id, decorationType: "screenprint", per1000Stitches: 1 }])) === "Rule 1: only embroidery has stitches — use per piece.");
    ok("the same supply, type and product twice is refused",
      E(await L.saveSupplyUsage(d1, [{ supplyId: backing.id, decorationType: "embroidery", perPiece: 1 }, { supplyId: backing.id, decorationType: "embroidery", perPiece: 2 }])) === "Rule 2: that supply already has a rule for this type and product.");
    ok("nothing refused was saved", one(d1, "SELECT COUNT(*) AS n FROM supply_usage").n === 0);

    const saved = await L.saveSupplyUsage(d1, [
      { supplyId: backing.id, decorationType: "embroidery", perPiece: 1 },
      { supplyId: backing.id, productId: "cap", perPiece: "2" },
      { supplyId: thread.id, decorationType: "", per1000Stitches: 0.5 },
      { supplyId: bobbin.id, decorationType: "embroidery", perPiece: 0.25 },
      { supplyId: plain.id, perPiece: 0, per1000Stitches: "" },   // uses nothing: dropped
      { supplyId: glue.id, decorationType: "screenprint", perPiece: 0.123456 },
    ]);
    ok("a list of rules is saved and the saved list comes back", Array.isArray(saved.usage) && saved.usage.length === 5);
    ok("a rule that uses nothing is dropped", !saved.usage.some(u => u.supplyId === plain.id));
    ok("the rules are listed by supply name, each with its name and unit", saved.usage.map(u => u.supplyName).join("|") === "black thread|Bobbins|Cutaway backing|Cutaway backing|Spray glue" &&
      saved.usage[0].unit === "cone");
    ok("a rule for any type and any product is kept with both blank", saved.usage[0].decorationType === "" && saved.usage[0].productId === "" && saved.usage[0].per1000Stitches === 0.5 && saved.usage[0].perPiece === 0);
    ok("the amounts are kept to 4 decimal places", saved.usage[4].perPiece === 0.1235);
    const listed = await L.listSupplyUsage(d1);
    ok("listing the rules gives the same list", JSON.stringify(listed.usage) === JSON.stringify(saved.usage));
    const replaced = await L.saveSupplyUsage(d1, [{ supplyId: glue.id, decorationType: "screenprint", perPiece: 1 }]);
    ok("saving replaces every rule", replaced.usage.length === 1 && one(d1, "SELECT COUNT(*) AS n FROM supply_usage").n === 1);
    ok("an empty list clears them all", (await L.saveSupplyUsage(d1, [])).usage.length === 0);
  }

  console.log("=== What one piece uses ===");
  {
    const U = L.supplyUseFor_;
    const rules = [
      { supplyId: 1, decorationType: "embroidery", productId: "", perPiece: 1, per1000Stitches: 0 },
      { supplyId: 1, decorationType: "", productId: "cap", perPiece: 2, per1000Stitches: 0 },
      { supplyId: 2, decorationType: "", productId: "", perPiece: 0, per1000Stitches: 0.5 },
      { supplyId: 3, decorationType: "", productId: "", perPiece: 0.1, per1000Stitches: 0 },
      { supplyId: 3, decorationType: "screenprint", productId: "", perPiece: 0.3, per1000Stitches: 0 },
      { supplyId: 4, decorationType: "embroidery", productId: "", perPiece: 0, per1000Stitches: 1 },
      { supplyId: 5, decorationType: "dtf", productId: "", perPiece: 1, per1000Stitches: 0 },
      { supplyId: 6, decorationType: "", productId: "hat", perPiece: 1, per1000Stitches: 0 },
    ];
    const fmt = (use) => use.map(u => u.supplyId + "=" + u.qty).join(" ");
    ok("a cap's own rule for a supply beats the embroidery rule for it (2, not 1 or 3)", U(rules, { productId: "cap", types: ["embroidery"], stitchCount: 0 }).find(u => u.supplyId === 1).qty === 2);
    ok("another embroidered product uses the embroidery rule", U(rules, { productId: "polo", types: ["embroidery"], stitchCount: 0 }).find(u => u.supplyId === 1).qty === 1);
    ok("a product's rule names only that product: another product's rule is never used", !U(rules, { productId: "polo", types: ["embroidery"] }).some(u => u.supplyId === 6));
    ok("a rule for one type is ignored on a line without that type", !U(rules, { productId: "tee", types: ["screenprint"] }).some(u => u.supplyId === 1 || u.supplyId === 5));
    ok("a rule for the line's own type beats the any-type rule for the same supply (0.3, not 0.1)", U(rules, { productId: "tee", types: ["screenprint"] }).find(u => u.supplyId === 3).qty === 0.3);
    ok("an any-type rule is used when the line's types have none for that supply", U(rules, { productId: "polo", types: ["embroidery"], stitchCount: 0 }).find(u => u.supplyId === 3).qty === 0.1);
    ok("per 1,000 stitches counts on embroidery (8,000 stitches × 0.5 per 1,000 = 4 from an any-type rule, 8 from an embroidery rule)",
      fmt(U(rules, { productId: "polo", types: ["embroidery"], stitchCount: 8000 })) === "1=1 2=4 3=0.1 4=8");
    ok("per 1,000 stitches never counts on a line that isn't embroidered, even with stitches given",
      fmt(U(rules, { productId: "tee", types: ["screenprint"], stitchCount: 8000 })) === "3=0.3");
    ok("a line with two types uses the rules of each, so per piece amounts add up and stitches count once per rule",
      fmt(U(rules, { productId: "polo", types: ["embroidery", "dtf"], stitchCount: 1000 })) === "1=1 2=0.5 3=0.1 4=1 5=1");
    ok("both the type's and its stitches' amounts add in one rule",
      fmt(U([{ supplyId: 9, decorationType: "embroidery", perPiece: 0.5, per1000Stitches: 0.25 }], { productId: "x", types: ["embroidery"], stitchCount: 2000 })) === "9=1");
    ok("a supply a piece uses none of is left out", U(rules, { productId: "polo", types: ["embroidery"], stitchCount: 0 }).every(u => u.qty > 0) &&
      !U(rules, { productId: "polo", types: ["embroidery"], stitchCount: 0 }).some(u => u.supplyId === 2 || u.supplyId === 4));
    ok("what a piece uses is kept to 4 decimal places (1,234 stitches × 0.5 per 1,000 = 0.617)", U(rules, { productId: "polo", types: ["embroidery"], stitchCount: 1234 }).find(u => u.supplyId === 2).qty === 0.617);
    ok("a stitch count below zero or not a number counts as none", fmt(U(rules, { productId: "polo", types: ["embroidery"], stitchCount: -500 })) === "1=1 3=0.1" &&
      fmt(U(rules, { productId: "polo", types: ["embroidery"], stitchCount: "many" })) === "1=1 3=0.1");
    ok("the result is in supply order", U([...rules].reverse(), { productId: "polo", types: ["embroidery"], stitchCount: 1000 }).map(u => u.supplyId).join() === "1,2,3,4");
    ok("no rules, no line or a line without types gives what any-type rules say, and nothing breaks",
      U(null, { productId: "x", types: ["dtf"] }).length === 0 && fmt(U(rules, null)) === "3=0.1" && fmt(U(rules, { productId: "tee", types: "dtf" })) === "3=0.1");
  }

  console.log("=== Making pieces takes supplies out of stock ===");
  // Stock: backing 25.5 at 195; thread −3 at 1000; bobbins 7 at 50. Rules: backing 1 per embroidered piece, the cap's
  // own 2; thread 0.5 per 1,000 stitches; bobbins 0.25 per embroidered piece; spray glue 1 per screen printed piece.
  await L.saveSupplyUsage(d1, [
    { supplyId: backing.id, decorationType: "embroidery", perPiece: 1 },
    { supplyId: backing.id, productId: "cap", perPiece: 2 },
    { supplyId: thread.id, per1000Stitches: 0.5 },
    { supplyId: bobbin.id, decorationType: "embroidery", perPiece: 0.25 },
    { supplyId: glue.id, decorationType: "screenprint", perPiece: 1 },
    { supplyId: old.id, decorationType: "embroidery", perPiece: 1 },   // a supply not in use: never taken
  ]);
  d1._raw.exec(`INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (1, 'club', 'Club crest', '${T0}', '${T0}');
    INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (1, '${T0}', '${T0}', 4000);
    INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (1, '${T0}', '${T0}', 6000);
    INSERT INTO product_designs (orgId, productId, designId, createdAt) VALUES ('club', 'polo', 1, '${T0}');`);
  addOrder(d1, "EX-1", [
    { id: 11, productId: "cap", qty: 3 },
    { id: 12, productId: "polo", qty: 2 },
    { id: 13, productId: "tee", qty: 4 },
    { id: 14, productId: "guide", qty: 1 },
  ]);
  // The cap's own machine files: Front had two uploads (the later one counts), plus a Back.
  d1._raw.exec(`INSERT INTO order_item_designs (itemId, uploadedAt, createdAt, location, stitchCount) VALUES (11, '${T0}', '${T0}', 'Front', 9000);
    INSERT INTO order_item_designs (itemId, uploadedAt, createdAt, location, stitchCount) VALUES (11, '${T0}', '${T0}', 'Front', 3000);
    INSERT INTO order_item_designs (itemId, uploadedAt, createdAt, location, stitchCount) VALUES (11, '${T0}', '${T0}', 'Back', 1000);`);
  {
    const backing0 = await qtyOf(d1, backing.id), thread0 = await qtyOf(d1, thread.id), bobbin0 = await qtyOf(d1, bobbin.id), old0 = await qtyOf(d1, old.id);
    const r = await L.markItemPieceManufactured(d1, "EX-1", 11, "2026-11-03T05:30:00.000Z");
    ok("a cap piece is made", r.pieceMarked === true);
    const used = rows(d1, "SELECT * FROM supply_movements WHERE itemId = 11 ORDER BY supplyId");
    ok("it writes one 'used' movement per supply, for the order and its line", used.length === 3 && used.every(m => m.kind === "consume" && m.orderId === "EX-1" && m.itemId === 11));
    ok("noted 'Used for order EX-1' and dated when the piece was made (just before midnight in Chicago)", used.every(m => m.note === "Used for order EX-1 (1 piece)" && m.at === "2026-11-03T05:30:00.000Z" && m.by === ""));
    const bySupply = Object.fromEntries(used.map(m => [m.supplyId, m]));
    ok("the cap's own backing rule beats the embroidery one: 2 sheets at the average cost then (195)", bySupply[backing.id].qty === -2 && bySupply[backing.id].unitCostCents === 195);
    ok("thread follows the line's own stitches: latest Front 3,000 + Back 1,000 = 4,000 → 2 cones", bySupply[thread.id].qty === -2 && bySupply[thread.id].unitCostCents === 1000);
    ok("bobbins: 0.25 per embroidered piece at 50", bySupply[bobbin.id].qty === -0.25 && bySupply[bobbin.id].unitCostCents === 50);
    ok("stock comes down by what was used", (await qtyOf(d1, backing.id)) === backing0 - 2 && (await qtyOf(d1, bobbin.id)) === bobbin0 - 0.25);
    ok("thread there is none of goes below zero — making the piece was never held up", thread0 === 0 && (await qtyOf(d1, thread.id)) === -2);
    ok("a supply not in use is never taken", (await qtyOf(d1, old.id)) === old0 && !used.some(m => m.supplyId === old.id));
    ok("the history for the order lists what its pieces used", (await L.listSupplyMovements(d1, { orderId: "EX-1" })).movements.length === 3);

    // A lost race: a second request that read the same count makes nothing and uses nothing.
    const item = { id: 11, orderId: "EX-1", orgId: "club", productId: "cap", size: "M", qty: 3, configJson: "{}", color: "" };
    const stale = await L.makeItemPieces_(d1, item, 0, 1, T(20));
    ok("a request that lost the race to make the same piece claims nothing and uses no supplies", stale.claimed === false && one(d1, "SELECT COUNT(*) AS n FROM supply_movements WHERE itemId = 11").n === 3);
    ok("making no pieces does nothing", (await L.makeItemPieces_(d1, item, 1, 1, T(20))).claimed === false);

    // The polo has no machine files of its own: its design's latest version (6,000 stitches) counts.
    await L.markItemPieceManufactured(d1, "EX-1", 12, T(21));
    const polo = Object.fromEntries(rows(d1, "SELECT * FROM supply_movements WHERE itemId = 12").map(m => [m.supplyId, m.qty]));
    ok("a line with no machine files of its own uses its product's designs' latest stitch count (6,000 → 3 cones)", polo[thread.id] === -3);
    ok("and the embroidery backing rule, as it has no rule of its own (1 sheet)", polo[backing.id] === -1);

    // The tee (screen print): glue 1 each; whole order made at once takes the rest of every line.
    const glue0 = await qtyOf(d1, glue.id);
    await L.consumeBlanksForOrder(d1, "EX-1", T(22));
    const tee = rows(d1, "SELECT * FROM supply_movements WHERE itemId = 13");
    ok("making the whole order at once takes a line's supplies for all its pieces in one movement (4 tees → 4 glue)", tee.length === 1 && tee[0].supplyId === glue.id && tee[0].qty === -4);
    ok("and stock goes below zero rather than hold the order up", glue0 === 9 && (await qtyOf(d1, glue.id)) === 5);
    ok("the caps' 2 pieces left use 4 sheets, the polo's 1 left uses 1", one(d1, `SELECT qty FROM supply_movements WHERE itemId = 11 AND supplyId = ${backing.id} ORDER BY id DESC LIMIT 1`).qty === -4 &&
      one(d1, `SELECT qty FROM supply_movements WHERE itemId = 12 AND supplyId = ${backing.id} ORDER BY id DESC LIMIT 1`).qty === -1);
    ok("a download uses no supplies", one(d1, "SELECT COUNT(*) AS n FROM supply_movements WHERE itemId = 14").n === 0 &&
      one(d1, "SELECT manufacturedQty FROM order_items WHERE id = 14").manufacturedQty === 1);

    // Voiding a use puts it back in stock.
    const glueUse = tee[0].id, gq = await qtyOf(d1, glue.id);
    const v = await L.voidSupplyMovement(d1, glueUse, "pat@example.com");
    ok("voiding what a line used puts it back in stock", v.supply.quantity === gq + 4);
    await L.voidSupplyMovement(d1, glueUse);
  }

  console.log("=== Lines that use no supplies ===");
  {
    addOrder(d1, "EX-2", [{ id: 21, productId: "tee", qty: 2, fromStock: true }, { id: 22, productId: "polo", qty: 2 }]);
    await L.markItemPieceManufactured(d1, "EX-2", 21, T(30));
    ok("a line filled from finished stock is pulled, not made, and uses no supplies", one(d1, "SELECT manufacturedQty FROM order_items WHERE id = 21").manufacturedQty === 1 &&
      one(d1, "SELECT COUNT(*) AS n FROM supply_movements WHERE itemId = 21").n === 0);
    await L.setFeatures(d1, { supplies: false });
    ok("the Supplies feature can be switched off", (await L.getFeatures(d1)).supplies === false);
    const b0 = await qtyOf(d1, backing.id), count0 = one(d1, "SELECT COUNT(*) AS n FROM supply_movements").n;
    const r = await L.markItemPieceManufactured(d1, "EX-2", 22, T(31));
    ok("with Supplies switched off a piece is still made", r.pieceMarked === true && one(d1, "SELECT manufacturedQty FROM order_items WHERE id = 22").manufacturedQty === 1);
    ok("but uses no supplies: no movement and no stock taken", one(d1, "SELECT COUNT(*) AS n FROM supply_movements").n === count0 && (await qtyOf(d1, backing.id)) === b0);
    await L.setFeatures(d1, { supplies: true });
    await L.markItemPieceManufactured(d1, "EX-2", 22, T(32));
    ok("switched back on, the next piece uses its supplies again", one(d1, "SELECT COUNT(*) AS n FROM supply_movements WHERE itemId = 22").n === 3);
    await L.saveSupplyUsage(d1, []);
    addOrder(d1, "EX-3", [{ id: 31, productId: "polo", qty: 1 }]);
    const n0 = one(d1, "SELECT COUNT(*) AS n FROM supply_movements").n;
    await L.markItemPieceManufactured(d1, "EX-3", 31, T(33));
    ok("with no usage rules a piece is made and uses nothing", one(d1, "SELECT manufacturedQty FROM order_items WHERE id = 31").manufacturedQty === 1 && one(d1, "SELECT COUNT(*) AS n FROM supply_movements").n === n0);
  }

  console.log("=== Profit per job counts what was really used ===");
  {
    // A fresh shop keeps the money easy to follow. Pricing default supplies 15¢ a piece; the cap's own estimate 40¢.
    const p = await freshDb();
    seedShop(p);
    const s1 = (await L.saveSupply(p, { name: "Cutaway backing", kind: "backing" })).supply;
    await L.receiveSupply(p, { supplyId: s1.id, qty: 10, totalCostCents: 300, at: T0 });   // 30¢ a sheet
    await L.saveSupplyUsage(p, [{ supplyId: s1.id, decorationType: "embroidery", perPiece: 1.5 }]);
    addOrder(p, "PJ-1", [{ id: 1, productId: "cap", qty: 4 }, { id: 2, productId: "tee", qty: 3 }, { id: 3, productId: "guide", qty: 2 }, { id: 4, productId: "__custom__", qty: 1 }]);
    const sup = async () => (await L.getOrderProfit(p, "PJ-1")).costs.suppliesCents;
    ok("before anything is made, supplies are the estimate: the cap's own 40¢ × 4 + the Pricing default 15¢ × 3 tees (a download and a custom line add none)", (await sup()) === 4 * 40 + 3 * 15);
    await L.markItemPieceManufactured(p, "PJ-1", 1, T(1));
    ok("one cap made: what it used (1.5 × 30¢ = 45¢) plus the estimate for the 3 caps left", (await sup()) === 45 + 3 * 40 + 45);
    await L.markItemPieceManufactured(p, "PJ-1", 1, T(2));
    await L.receiveSupply(p, { supplyId: s1.id, qty: 10, totalCostCents: 900, at: T(3) });   // average now (7 × 30 + 900) ÷ 17 → 65
    await L.markItemPieceManufactured(p, "PJ-1", 1, T(4));
    await L.markItemPieceManufactured(p, "PJ-1", 1, T(5));
    const avg2 = (await supOf(p, s1.id)).avgCostCents;
    ok("all four caps made: what they used at the cost each time (2 × 45¢ + 2 × 1.5 × 65¢, rounded once for the line), no estimate left", avg2 === 65 && (await sup()) === 90 + 195 + 45);
    const cap = await L.getOrderProfit(p, "PJ-1");
    ok("the profit's total cost includes those supplies", cap.costCents === Object.values(cap.costs).reduce((a, b) => a + b, 0));
    for (const m of rows(p, "SELECT id FROM supply_movements WHERE itemId = 1 AND kind = 'consume'")) await L.voidSupplyMovement(p, m.id);
    ok("when everything a line used is voided, its supplies go back to the estimate", (await sup()) === 4 * 40 + 45);
    await L.setFeatures(p, { supplies: false });
    await L.markItemPieceManufactured(p, "PJ-1", 2, T(6));
    ok("a line made while Supplies is off keeps its estimate", (await sup()) === 4 * 40 + 45);
    // Part made while Supplies was off, the rest after: the pieces with no movements count the estimate, not $0.
    addOrder(p, "PJ-2", [{ id: 5, productId: "cap", qty: 4 }]);
    await L.markItemPieceManufactured(p, "PJ-2", 5, T(7));   // Supplies still off: no movement
    await L.setFeatures(p, { supplies: true });
    await L.markItemPieceManufactured(p, "PJ-2", 5, T(8));
    const avg3 = (await supOf(p, s1.id)).avgCostCents, sup2 = (await L.getOrderProfit(p, "PJ-2")).costs.suppliesCents;
    ok("one cap made with Supplies off, one after: what the second used plus the estimate for the first and the 2 not made (40¢ × 3)", sup2 === Math.round(1.5 * avg3) + 3 * 40);
    await L.consumeBlanksForOrder(p, "PJ-2", T(9));
    ok("the rest made in one go (noted as 2 pieces): only the piece made while Supplies was off keeps the estimate", one(p, "SELECT note FROM supply_movements WHERE itemId = 5 ORDER BY id DESC LIMIT 1").note === "Used for order PJ-2 (2 pieces)" &&
      (await L.getOrderProfit(p, "PJ-2")).costs.suppliesCents === Math.round(1.5 * avg3 + 3 * avg3) + 40);
    ok("an order not on file has no profit", (await L.getOrderProfit(p, "PJ-404")) === null);
  }

  console.log("=== A database from before the update ===");
  {
    const pre = await freshDb("0122");
    seedShop(pre);
    addOrder(pre, "OLD-1", [{ id: 1, productId: "cap", qty: 2 }]);
    let threw = null;
    try { await L.markItemPieceManufactured(pre, "OLD-1", 1, T(1)); } catch (e) { threw = e; }
    ok("without the supplies tables a piece is still made", !threw && one(pre, "SELECT manufacturedQty FROM order_items WHERE id = 1").manufacturedQty === 1);
    const prof = await L.getOrderProfit(pre, "OLD-1");
    ok("and profit per job counts the old estimate for supplies (40¢ × 2)", prof && prof.costs.suppliesCents === 80);
    // A broken query other than a missing table is not hidden.
    const broken = await freshDb();
    seedShop(broken);
    addOrder(broken, "BRK-1", [{ id: 1, productId: "cap", qty: 1 }]);
    const s = (await L.saveSupply(broken, { name: "Backing" })).supply;
    await L.saveSupplyUsage(broken, [{ supplyId: s.id, perPiece: 1 }]);
    const realPrepare = broken.prepare.bind(broken);
    broken.prepare = (sql) => { if (/FROM supply_usage u JOIN supplies/.test(sql)) throw new Error("disk I/O error"); return realPrepare(sql); };
    let err = null;
    try { await L.markItemPieceManufactured(broken, "BRK-1", 1, T(1)); } catch (e) { err = e; }
    ok("any other database error while reading the rules stops the make instead of quietly using nothing", !!err && /disk I\/O/.test(err.message) &&
      one(broken, "SELECT manufacturedQty FROM order_items WHERE id = 1").manufacturedQty === 0);
  }

  finished = true;
})();
