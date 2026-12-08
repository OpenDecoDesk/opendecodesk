process.env.TZ = "America/Chicago";   // nothing here may read the machine's zone; pinned to the business zone anyway
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");

// The shop floor's data (phase 9) on the branches the other tests never reach: answers with no rows or with blank
// fields, a lost race, a broken or older database, a decoration type added without a Scheduling default, and the pure
// planner (functions/_lib/capacity.js) given missing or unreadable parts. Real db.js on sql.js with the real
// migrations, invented data (Example Club, pat@example.com) and fixed times; nothing reads today's date except the
// two checks on "a time that isn't a date is taken as now", which compare against the clock around the call.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const GLUE = strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/permissions.js")) + "\n" + strip(read("functions/_lib/db.js"));
const NAMES = `{ listUsers, saveMachine, getMachine, getCapacitySettings, buildCapacitySettings, listCapacityResources, saveCapacityResource,
  setCapacityException, listCapacityExceptions, getCapacityJobs, getShipEstimateInputs, getOrderProfit, setFeatures, getFeatures,
  listSupplies, saveSupply, receiveSupply, adjustSupply, listSupplyMovements, voidSupplyMovement, listSupplyUsage, saveSupplyUsage,
  markItemPieceManufactured, myTimeStatus, clockIn, clockOut, startJobTime_, stopJobTime_, listTimeEntries, saveTimeEntry, getTimesheet,
  DECORATION_KEYS }`;
const L = new Function(GLUE + "\nreturn " + NAMES + ";")();
const C = new Function(strip(read("functions/_lib/days.js")) + "\n" + strip(read("functions/_lib/capacity.js")) + "\nreturn { planCapacity, estimateShipDate, jobOrder };")();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const T = "2026-11-02T15:00:00.000Z";
const at = (h) => new Date(Date.parse(T) + h * 3600000).toISOString();
const migrationFiles = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
async function freshDb() {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrationFiles) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','${T}','${T}',1);
    INSERT OR REPLACE INTO global_settings (key, value) VALUES ('locale', '{"timeZone":"America/Chicago"}');`);
  return d1;
}
const rows = (d1, sql) => { const r = d1._raw.exec(sql)[0]; return r ? r.values.map(v => Object.fromEntries(r.columns.map((c, i) => [c, v[i]]))) : []; };
const one = (d1, sql) => rows(d1, sql)[0];
// A database whose statements matching a rule answer through that rule: all (the { results } answer), first (the
// row), run (the run answer) or batch (the batch answer) — rows with blank fields, an answer with no rows, a race.
function tweak(db, rules, batch = null) {
  const wrap = (st, h) => ({ _sql: st._sql, _params: st._params,
    bind: (...a) => wrap(st.bind(...a), h),
    all: async () => (h.all ? h.all(await st.all()) : st.all()),
    first: async (c) => (h.first ? h.first(await st.first(c)) : st.first(c)),
    run: async () => (h.run ? h.run(await st.run()) : st.run()) });
  return new Proxy(db, { get(t, k) {
    if (k === "prepare") return (sql) => { const st = t.prepare(sql), r = rules.find(([re]) => re.test(sql)); return r ? wrap(st, r[1]) : st; };
    if (k === "batch" && batch) return async (stmts) => batch(await t.batch(stmts));
    const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
}
const noRows = { all: () => ({}) };
const mapRows = (fn) => ({ all: (res) => ({ ...res, results: res.results.map(fn) }) });
// A database that fails the statements matching `re`, and answers the rest as usual.
function failing(db, re, message) {
  const boom = () => { const s = { bind: () => s, run: async () => { throw new Error(message); }, all: async () => { throw new Error(message); }, first: async () => { throw new Error(message); } }; return s; };
  return new Proxy(db, { get(t, k) { if (k === "prepare") return (sql) => (re.test(sql) ? boom() : t.prepare(sql)); const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
}
// A time taken as "now": an ISO time between the clock just before and just after the call.
const nowish = (iso, before, after) => typeof iso === "string" && /^\d{4}-\d{2}-\d{2}T/.test(iso) && Date.parse(iso) >= before - 1000 && Date.parse(iso) <= after + 1000;

(async () => {
  console.log("=== People and machines with blank answers ===");
  {
    const d1 = await freshDb();
    d1._raw.exec(`INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (7,'pat@example.com','Pat Example','production','${T}','${T}',1800);`);
    ok("the users list reads the hourly rate where it exists", (await L.listUsers(d1)).find(u => u.id === 7).hourlyRateCents === 1800);
    ok("a users answer with no rows lists nobody (no error)", same(await L.listUsers(tweak(d1, [[/, hourlyRateCents FROM users ORDER BY/, noRows]])), []));
    const mid = await L.saveMachine(d1, { name: "Machine A" });
    const headless = tweak(d1, [[/^SELECT \* FROM machines WHERE id=\?$/, { first: (r) => r && { ...r, heads: 0 } }]]);
    ok("a machine whose heads read as 0 counts as one head", (await L.getMachine(headless, mid)).heads === 1);
    const blankHeads = tweak(d1, [[/^SELECT \* FROM machines WHERE id=\?$/, { first: (r) => r && { ...r, heads: null } }]]);
    ok("a machine with no heads on file counts as one head", (await L.getMachine(blankHeads, mid)).heads === 1);
  }

  console.log("=== A decoration type added without a Scheduling default ===");
  {
    const d1 = await freshDb();
    const L2 = new Function(GLUE + "\nreturn { DECORATION_KEYS, getCapacitySettings, buildCapacitySettings };")();
    L2.DECORATION_KEYS.push("laser");   // in the registry's key list, but with no label and no default minutes
    const s = await L2.getCapacitySettings(d1);
    ok("its minutes start at 0 setup and 0 per piece", same(s.typeMinutes.laser, { setup: 0, perPiece: 0 }));
    ok("the known types keep their defaults beside it", same(s.typeMinutes.dtf, { setup: 5, perPiece: 0.5 }));
    const e1 = await rejects(L2.buildCapacitySettings(d1, { typeMinutes: { laser: 5 } }));
    ok("unreadable minutes for it are refused under its key, as it has no label", e1 && e1.message === "laser: the minutes aren't readable.");
    const e2 = await rejects(L2.buildCapacitySettings(d1, { typeMinutes: { laser: { setup: 900 } } }));
    ok("a setup over 600 minutes for it is refused under its key", e2 && e2.message === "laser: setup must be 0 to 600 minutes");
    const b = await L2.buildCapacitySettings(d1, { typeMinutes: { laser: { setup: 12 } } });
    ok("a setup in range is taken, its per piece staying 0", same(b.value.typeMinutes.laser, { setup: 12, perPiece: 0 }));
    ok("the shared key list of the main test copy is untouched", !L.DECORATION_KEYS.includes("laser"));
  }

  console.log("=== Capacity resources and exceptions with blank answers ===");
  {
    const d1 = await freshDb();
    const mid = await L.saveMachine(d1, { name: "Machine A", heads: 4 });
    const pr = await L.saveCapacityResource(d1, { kind: "person", name: "Pat Example", week: { mon: 480 } });
    const mr = await L.saveCapacityResource(d1, { kind: "machine", name: "Machine A", machineId: mid, decorationTypes: ["embroidery"] });
    const RES = /FROM capacity_resources r LEFT JOIN users u ON u.id = r.userId LEFT JOIN machines m ON m.id = r.machineId\s+WHERE \? = 1/;
    ok("a resources answer with no rows lists none", same(await L.listCapacityResources(tweak(d1, [[RES, noRows]])), []));
    const blank = await L.listCapacityResources(tweak(d1, [[RES, mapRows(r => ({ ...r, name: null, sortOrder: null, createdAt: null, machineHeads: r.kind === "machine" ? 0 : r.machineHeads }))]]));
    const bp = blank.find(r => r.id === pr.id), bm = blank.find(r => r.id === mr.id);
    ok("a resource with no name, order or date reads as an empty name, order 0 and no date", bp && bp.name === "" && bp.sortOrder === 0 && bp.createdAt === "");
    ok("a person has no machine, so one head", bp.heads === 1 && bp.stitchesPerMinute === null);
    ok("a linked machine whose heads read as 0 counts as one head", bm && bm.heads === 1 && bm.machineId === mid);
    ok("with the real answer the machine has its 4 heads", (await L.listCapacityResources(d1)).find(r => r.id === mr.id).heads === 4);
    await L.setCapacityException(d1, { resourceId: pr.id, day: "2026-12-07", minutes: 120, note: "Dentist" });
    const EXC = /FROM capacity_exceptions WHERE day >= \? AND day <= \?/;
    ok("an exceptions answer with no rows lists none", same(await L.listCapacityExceptions(tweak(d1, [[EXC, noRows]])), []));
    const ex = await L.listCapacityExceptions(tweak(d1, [[EXC, mapRows(r => ({ ...r, minutes: null, note: null }))]]));
    ok("an exception with no minutes or note reads as 0 minutes (off that day) and no note", ex.length === 1 && ex[0].minutes === 0 && ex[0].note === "" && ex[0].day === "2026-12-07");
  }

  console.log("=== The open work with blank or missing answers ===");
  {
    const d1 = await freshDb();
    d1._raw.exec(`INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt) VALUES ('cap','club','Cap','Club cap','flat',2000,'${T}','${T}');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (1,'club','Club crest','${T}','${T}');
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (1,'2026-06-01T00:00:00Z','${T}',4000);
      INSERT INTO product_designs (orgId, productId, designId, isMain, sortOrder, createdAt) VALUES ('club','cap',1,1,0,'${T}');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate, rushRequested) VALUES ('CLUB-1','club','Example Club','pat@example.com','2026-11-02T12:00:00Z',1,'2026-12-04',1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (1,'CLUB-1','club','cap','Club cap','Cap','OS',5,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (2,'CLUB-1','club','cap','Club cap','Cap','OS',3,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (3,'CLUB-1','club','cap','Club cap','Cap','OS',2,'');`);
    const mid = await L.saveMachine(d1, { name: "Machine A", stitchesPerMinute: 800, heads: 2 });
    await L.saveCapacityResource(d1, { kind: "machine", name: "Machine A", machineId: mid, decorationTypes: ["embroidery"] });
    const real = await L.getCapacityJobs(d1);
    ok("the real answer: three embroidery jobs of 4,000 stitches on the 800-a-minute, two-head machine",
      real.length === 3 && real.every(j => j.type === "embroidery" && j.stitchCount === 4000 && j.machineSpm === 800 && j.heads === 2));
    const JOBS = /FROM order_items i\s+JOIN orders o ON o.orderId = i.orderId\s+LEFT JOIN products p/;
    ok("an open-work answer with no rows: no jobs", same(await L.getCapacityJobs(tweak(d1, [[JOBS, noRows]])), []));
    const odd = await L.getCapacityJobs(tweak(d1, [[JOBS, mapRows(r => r.itemId === 1 ? { ...r, qty: null }
      : r.itemId === 2 ? { ...r, made: null, dueDate: null, placedAt: null, rushRequested: null, customerName: null, productName: null, itemName: null, ownGarment: null, cleared: null }
      : { ...r, productName: null })]]));
    const j2 = odd.find(j => j.itemId === 2), j3 = odd.find(j => j.itemId === 3);
    ok("a line with no quantity has nothing left to make and is no job", !odd.some(j => j.itemId === 1) && odd.length === 2);
    ok("a line with nothing made on file has all of it left", j2 && j2.qty === 3);
    ok("no due date, order date, rush, customer or cleared flag reads as none", j2.dueDate === "" && j2.placedAt === "" && j2.rush === false && j2.customerName === "" && j2.cleared === false && j2.customerOwned === false);
    ok("a line whose product has no name is shown by the line's own name", j3 && j3.productName === "Club cap");
    ok("and a line with neither name shows none", j2.productName === "");
    const gone = await L.getCapacityJobs(tweak(d1, [[/FROM order_items oi LEFT JOIN products p ON p.orgId = oi.orgId AND p.productId = oi.productId\s+WHERE oi.id IN/,
      { all: (res) => ({ ...res, results: res.results.filter(r => Number(r.id) !== 1) }) }]]));
    ok("a line gone by the time its hoopings are read has no stitches; the others keep theirs",
      gone.find(j => j.itemId === 1).stitchCount === 0 && gone.find(j => j.itemId === 2).stitchCount === 4000);
    const VER = /SELECT id, stitchCount FROM design_versions WHERE id IN/;
    ok("a stitch-count answer with no rows: 0 stitches", (await L.getCapacityJobs(tweak(d1, [[VER, noRows]]))).every(j => j.stitchCount === 0));
    ok("a version with no stitch count on file: 0 stitches", (await L.getCapacityJobs(tweak(d1, [[VER, mapRows(r => ({ ...r, stitchCount: null }))]]))).every(j => j.stitchCount === 0));
    const MACH = /SELECT m.stitchesPerMinute AS spm, m.heads FROM capacity_resources r JOIN machines m/;
    const slow = await L.getCapacityJobs(tweak(d1, [[MACH, { first: () => ({ spm: null, heads: 0 }) }]]));
    ok("an embroidery machine with no speed and heads read as 0: the default speed and one head", slow.every(j => j.machineSpm === null && j.heads === 1));
    const none = await L.getCapacityJobs(tweak(d1, [[MACH, { first: () => null }]]));
    ok("no embroidery machine in the calendar: the default speed and one head", none.every(j => j.machineSpm === null && j.heads === 1));
  }

  console.log("=== The cart's ship-date inputs with blank or missing answers ===");
  {
    const d1 = await freshDb();
    d1._raw.exec(`INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt) VALUES ('cap','club','Cap','Club cap','flat',2000,'${T}','${T}');
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, configurable) VALUES ('hood','club','Hoodie','Club hoodie','flat',4000,'${T}','${T}',1);
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, noDesignNeeded, fixedTransfersJson) VALUES ('flag','club','Flag','Club flag','flat',900,'${T}','${T}',1,'null');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (1,'club','Club crest','${T}','${T}');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (4,'club','Mascot','${T}','${T}');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (5,'club','Not stitched yet','${T}','${T}');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (6,'club','Polo crest, no file yet','${T}','${T}');
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, designId) VALUES ('polo','club','Polo','Club polo','flat',3000,'${T}','${T}',6);
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (1,'2026-06-01T00:00:00Z','${T}',4000);
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (4,'2026-06-01T00:00:00Z','${T}',2500);
      INSERT INTO product_designs (orgId, productId, designId, isMain, sortOrder, createdAt) VALUES ('club','cap',1,1,0,'${T}');
      INSERT INTO blanks (id, name, createdAt, updatedAt) VALUES (1,'Example cap blank','${T}','${T}');
      INSERT INTO blank_sizes (blankId, color, size, quantity) VALUES (1,'','OS',20);
      INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('club','cap','','OS',1,'','OS');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('CLUB-1','club','Example Club','pat@example.com','2026-11-02T12:00:00Z',0);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, manufacturedQty, configJson) VALUES (1,'CLUB-1','club','cap','Club cap','Cap','OS',8,0,'');`);
    const est = (db, items) => L.getShipEstimateInputs(db, "club", items);
    ok("the real answer: a cap of 4,000 stitches; 20 on hand less 8 for an open order leaves 12",
      (await est(d1, [{ productId: "cap", qty: 12, size: "OS" }])).cartJobs[0].stitchCount === 4000 && (await est(d1, [{ productId: "cap", qty: 12, size: "OS" }])).needsBlanks === false &&
      (await est(d1, [{ productId: "cap", qty: 13, size: "OS" }])).needsBlanks === true);
    const PD = /FROM product_designs pd WHERE pd.orgId = \? GROUP BY pd.productId/;
    ok("a design-count answer with no rows: the cap has no stitches (no error)", (await est(tweak(d1, [[PD, noRows]]), [{ productId: "cap", qty: 1 }])).cartJobs[0].stitchCount === 0);
    const blankCount = await est(tweak(d1, [[PD, mapRows(r => ({ ...r, n: null, stitches: null }))]]), [{ productId: "cap", qty: 1 }]);
    ok("design counts with nothing on file: no stitches, still one embroidery job", blankCount.cartJobs.length === 1 && blankCount.cartJobs[0].stitchCount === 0 && blankCount.cartJobs[0].type === "embroidery");
    const flag = await est(d1, [{ productId: "flag", qty: 2 }]);
    ok("a product whose transfer list is stored as null reads as none: one DTF job", flag.cartJobs.length === 1 && flag.cartJobs[0].type === "dtf");
    const pick = (designId) => [{ productId: "hood", qty: 1, config: { locations: [{ location: "Front", kind: "embroidery", designId }] } }];
    ok("a customer's pick of a design with its file: its stitches", (await est(d1, pick(4))).cartJobs[0].stitchCount === 2500);
    ok("a customer's pick of a design with no file yet: no stitches", (await est(d1, pick(5))).cartJobs[0].stitchCount === 0);
    ok("an older database that can't add up the picks: no stitches, no error", (await est(failing(d1, /FROM json_each\(\?\) d$/, "D1_ERROR: no such column: stitchCount"), pick(4))).cartJobs[0].stitchCount === 0);
    ok("a product's own design with no file yet: no stitches", (await est(d1, [{ productId: "polo", qty: 1 }])).cartJobs[0].stitchCount === 0);
    d1._raw.exec(`INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (6,'2026-06-01T00:00:00Z','${T}',3000);`);
    ok("once it has one, its stitches", (await est(d1, [{ productId: "polo", qty: 1 }])).cartJobs[0].stitchCount === 3000);
    ok("an older database that can't read it: no stitches, no error",
      (await est(failing(d1, /SELECT stitchCount FROM design_versions WHERE designId = \?/, "D1_ERROR: no such column: stitchCount"), [{ productId: "polo", qty: 1 }])).cartJobs[0].stitchCount === 0);
    const LINKS = /SELECT productId, productColor, productSize, blankId, blankColor, blankSize FROM product_blank_links WHERE orgId = \?/;
    ok("a links answer with no rows: nothing linked, so blanks are bought", (await est(tweak(d1, [[LINKS, noRows]]), [{ productId: "cap", qty: 1, size: "OS" }])).needsBlanks === true);
    const nullColor = tweak(d1, [[LINKS, mapRows(l => ({ ...l, productColor: null, blankColor: null }))]]);
    ok("a link with no colors on file is the plain blank: 12 free covers 12, not 13",
      (await est(nullColor, [{ productId: "cap", qty: 12, size: "OS" }])).needsBlanks === false && (await est(nullColor, [{ productId: "cap", qty: 13, size: "OS" }])).needsBlanks === true);
    ok("a link with no product size on file matches no sized line: blanks are bought",
      (await est(tweak(d1, [[LINKS, mapRows(l => ({ ...l, productSize: null }))]]), [{ productId: "cap", qty: 1, size: "OS" }])).needsBlanks === true);
    ok("a link with no blank size on file finds no stock: blanks are bought",
      (await est(tweak(d1, [[LINKS, mapRows(l => ({ ...l, blankSize: null }))]]), [{ productId: "cap", qty: 1, size: "OS" }])).needsBlanks === true);
    const USED = /SUM\(MAX\(oi.qty - COALESCE\(oi.manufacturedQty, 0\), 0\)\) AS n/;
    ok("an open-orders answer with no rows: all 20 on hand are free", (await est(tweak(d1, [[USED, noRows]]), [{ productId: "cap", qty: 20, size: "OS" }])).needsBlanks === false);
    ok("an open order's use with no count on file takes none", (await est(tweak(d1, [[USED, mapRows(r => ({ ...r, n: null }))]]), [{ productId: "cap", qty: 20, size: "OS" }])).needsBlanks === false);
    const usedNull = tweak(d1, [[USED, mapRows(r => ({ ...r, blankColor: null }))]]);
    ok("an open order's use with no color on file still counts against the plain blank",
      (await est(usedNull, [{ productId: "cap", qty: 12, size: "OS" }])).needsBlanks === false && (await est(usedNull, [{ productId: "cap", qty: 13, size: "OS" }])).needsBlanks === true);
    ok("an open order's use with no size on file is not the cart's blank: all 20 are free",
      (await est(tweak(d1, [[USED, mapRows(r => ({ ...r, blankSize: null }))]]), [{ productId: "cap", qty: 20, size: "OS" }])).needsBlanks === false);
    const SZ = /SELECT quantity(, vendorPriceCents, purchasePriceCents)? FROM blank_sizes WHERE blankId = \? AND color = \? AND size = \?/;
    ok("a stock row with no quantity on file has none free: blanks are bought", (await est(tweak(d1, [[SZ, { first: (r) => r && { ...r, quantity: null } }]]), [{ productId: "cap", qty: 1, size: "OS" }])).needsBlanks === true);
  }

  console.log("=== Profit: supplies noted without a piece count, at no cost, and labor at no rate ===");
  {
    const d1 = await freshDb();
    d1._raw.exec(`INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, decorationType, suppliesCostCents) VALUES ('cap','club','Cap','Club cap','flat',2000,'${T}','${T}','embroidery',40);
      INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (7,'pat@example.com','Pat Example','production','${T}','${T}',1200);
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('PJ-1','club','Example Club','pat@example.com','${T}',1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson, manufacturedQty) VALUES (1,'PJ-1','club','cap','Club cap','Cap','OS',4,8000,'{}',2);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson, manufacturedQty) VALUES (2,'PJ-1','club','cap','Club cap','Cap','OS',2,4000,'{}',1);
      INSERT INTO supplies (id, name, kind, unit, quantity, avgCostCents, createdAt) VALUES (1,'Cutaway backing','backing','each',10,30,'${T}');
      INSERT INTO supplies (id, name, kind, unit, quantity, avgCostCents, createdAt) VALUES (2,'Free thread','thread','cone',10,0,'${T}');
      INSERT INTO supply_movements (supplyId, kind, qty, unitCostCents, orderId, itemId, note, at, by) VALUES (1,'consume',-2,30,'PJ-1',1,'','${at(1)}','');
      INSERT INTO supply_movements (supplyId, kind, qty, unitCostCents, orderId, itemId, note, at, by) VALUES (2,'consume',-1,0,'PJ-1',2,'Used for order PJ-1 (1 piece)','${at(2)}','');
      INSERT INTO time_entries (userId, kind, startedAt, endedAt, orderId, rateCents) VALUES (7,'job','${at(1)}','${at(1.5)}','PJ-1',0);
      INSERT INTO time_entries (userId, kind, startedAt, endedAt, orderId, rateCents) VALUES (7,'job','${at(2)}','${at(3)}','PJ-1',1200);`);
    await L.setFeatures(d1, { timeClock: true });
    const p = await L.getOrderProfit(d1, "PJ-1");
    ok("a line whose use was noted without a piece count: what it used (60¢) counts for its 2 made pieces, the estimate (40¢) for the 2 not made", p.costs.suppliesCents === 60 + 40 * 2 + 0 + 40 * 1);
    ok("a line that used a supply costing nothing: 0¢ for its made piece, the estimate for the one not made", p.costs.suppliesCents === 180);
    ok("job time at a rate of $0 adds no labor; the hour at $12 adds $12", p.costs.laborCents === 1200);
    d1._raw.exec(`UPDATE supply_movements SET note = 'Used for order PJ-1 (2 pieces)' WHERE itemId = 1`);
    ok("with the piece count noted the same use gives the same cost", (await L.getOrderProfit(d1, "PJ-1")).costs.suppliesCents === 180);
    d1._raw.exec(`UPDATE order_items SET manufacturedQty = 3 WHERE id = 1`);
    ok("a third piece made with no use noted (Supplies off): the counted pieces stay 2, the estimate covers the other 2",
      (await L.getOrderProfit(d1, "PJ-1")).costs.suppliesCents === 60 + 40 * 2 + 40);
    d1._raw.exec(`UPDATE supply_movements SET note = '' WHERE itemId = 1`);
    ok("without the count, the use counts for every made piece: the estimate covers only the 1 not made", (await L.getOrderProfit(d1, "PJ-1")).costs.suppliesCents === 60 + 40 * 1 + 40);
  }

  console.log("=== Supplies with blank answers, a lost race and a broken read ===");
  {
    const d1 = await freshDb();
    d1._raw.exec(`INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt) VALUES ('cap','club','Cap','Club cap','flat',2000,'${T}','${T}');
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, noDesignNeeded, fixedTransfersJson) VALUES ('flag','club','Flag','Club flag','flat',900,'${T}','${T}',1,'null');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (1,'club','Club crest','${T}','${T}');
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (1,'2026-06-01T00:00:00Z','${T}',4000);
      INSERT INTO product_designs (orgId, productId, designId, isMain, sortOrder, createdAt) VALUES ('club','cap',1,1,0,'${T}');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('SU-1','club','Example Club','pat@example.com','${T}',1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (1,'SU-1','club','cap','Club cap','Cap','OS',10,20000,'{}');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (2,'SU-1','club','flag','Club flag','Flag','OS',5,4500,'{}');`);
    const backing = (await L.saveSupply(d1, { name: "Cutaway backing", kind: "backing" })).supply;
    const thread = (await L.saveSupply(d1, { name: "Thread", kind: "thread", unit: "cone" })).supply;
    const film = (await L.saveSupply(d1, { name: "DTF film", kind: "film", unit: "sheet" })).supply;
    await L.receiveSupply(d1, { supplyId: backing.id, qty: 100, totalCostCents: 3000, at: T });
    await L.receiveSupply(d1, { supplyId: thread.id, qty: 100, totalCostCents: 1000, at: T });
    await L.receiveSupply(d1, { supplyId: film.id, qty: 100, totalCostCents: 5000, at: T });
    ok("a supplies answer with no rows lists none", same(await L.listSupplies(tweak(d1, [[/FROM supplies WHERE active = 1 ORDER BY/, noRows]])), { supplies: [] }));
    const MOV = /FROM supply_movements m LEFT JOIN supplies s ON s.id = m.supplyId/;
    ok("a history answer with no rows: no movements and no next page", same(await L.listSupplyMovements(tweak(d1, [[MOV, noRows]])), { movements: [], next: null }));
    const blankMov = (await L.listSupplyMovements(tweak(d1, [[MOV, mapRows(r => ({ ...r, supplyName: null, unit: null, unitCostCents: null, orderId: null, note: null, by: null, voidedAt: null }))]]))).movements[0];
    ok("a movement whose supply is gone and with nothing else on file reads as blanks, $0 and not voided",
      blankMov.supplyName === "" && blankMov.unit === "" && blankMov.unitCostCents === 0 && blankMov.orderId === null && blankMov.note === "" && blankMov.by === "" && blankMov.voidedAt === null);
    // Voiding a movement read with no quantity or cost changes no stock.
    await L.adjustSupply(d1, { supplyId: thread.id, qty: -4, note: "Spilled", at: at(1) });
    const adj = one(d1, `SELECT id FROM supply_movements WHERE supplyId = ${thread.id} AND kind = 'adjust'`).id;
    const VOIDREAD = /SELECT id, supplyId, kind, qty, unitCostCents, voidedAt FROM supply_movements WHERE id = \?/;
    const v0 = await L.voidSupplyMovement(tweak(d1, [[VOIDREAD, { first: (r) => r && { ...r, qty: null, unitCostCents: null } }]]), adj, "pat@example.com");
    ok("a movement read with no quantity is voided without changing the stock", v0.ok === true && v0.supply.quantity === 96 && !!one(d1, `SELECT voidedAt FROM supply_movements WHERE id = ${adj}`).voidedAt);
    // The race: two people void the same movement; the second read it before the first wrote.
    await L.adjustSupply(d1, { supplyId: thread.id, qty: -6, note: "Tangled", at: at(2) });
    const adj2 = one(d1, `SELECT id FROM supply_movements WHERE supplyId = ${thread.id} AND kind = 'adjust' AND voidedAt IS NULL`).id;
    const first = await L.voidSupplyMovement(d1, adj2, "pat@example.com");
    const late = await L.voidSupplyMovement(tweak(d1, [[VOIDREAD, { first: (r) => r && { ...r, voidedAt: null } }]]), adj2, "lee@example.com");
    ok("the first void puts the 6 back", first.ok === true && first.supply.quantity === 96);
    ok("the second, which read it before the first wrote, is told it is already voided", late.error === "That movement is already voided.");
    ok("and the 6 are not put back twice", one(d1, `SELECT quantity FROM supplies WHERE id = ${thread.id}`).quantity === 96);
    // Usage rules.
    const USAGE = /FROM supply_usage u LEFT JOIN supplies s ON s.id = u.supplyId ORDER BY/;
    await L.saveSupplyUsage(d1, [{ supplyId: thread.id, decorationType: "embroidery", per1000Stitches: 1 }]);
    ok("a usage answer with no rows lists none", same(await L.listSupplyUsage(tweak(d1, [[USAGE, noRows]])), { usage: [] }));
    const bu = (await L.listSupplyUsage(tweak(d1, [[USAGE, mapRows(r => ({ ...r, supplyName: null, unit: null, decorationType: null, productId: null }))]]))).usage[0];
    ok("a rule with nothing else on file reads as any type and any product, with blank names", bu.supplyName === "" && bu.unit === "" && bu.decorationType === "" && bu.productId === "" && bu.per1000Stitches === 1);
    ok("a supplies answer with no rows while saving rules: no supply is known, so the rule is refused",
      (await L.saveSupplyUsage(tweak(d1, [[/^SELECT id FROM supplies$/, noRows]]), [{ supplyId: thread.id, perPiece: 1 }])).error === "Rule 1: choose a supply.");
    // Making pieces.
    const used = (itemId) => rows(d1, `SELECT supplyId, qty FROM supply_movements WHERE kind = 'consume' AND itemId = ${itemId} AND voidedAt IS NULL ORDER BY id`);
    await L.markItemPieceManufactured(tweak(d1, [[/FROM supply_usage u JOIN supplies s ON s.id = u.supplyId WHERE s.active = 1/, noRows]]), "SU-1", 1, at(3));
    ok("a rules answer with no rows: the piece is made and uses nothing", one(d1, "SELECT manufacturedQty FROM order_items WHERE id = 1").manufacturedQty === 1 && used(1).length === 0);
    await L.markItemPieceManufactured(d1, "SU-1", 1, at(4));
    ok("with the rules read: 4,000 stitches use 4 of thread", same(used(1), [{ supplyId: thread.id, qty: -4 }]));
    await L.markItemPieceManufactured(failing(d1, /FROM order_item_designs d WHERE d.itemId = \?/, "D1_ERROR: no such column: stitchCount"), "SU-1", 1, at(5));
    ok("the line's own files unreadable: its product's designs' stitches are used instead", same(used(1).slice(-1), [{ supplyId: thread.id, qty: -4 }]));
    await L.markItemPieceManufactured(failing(failing(d1, /FROM order_item_designs d WHERE d.itemId = \?/, "D1_ERROR: boom"), /SELECT v.stitchCount FROM design_versions v WHERE v.designId = pd.designId/, "D1_ERROR: boom"),
      "SU-1", 1, at(6));
    ok("neither readable: no stitches, so the stitch rule uses nothing, and the piece is still made",
      used(1).length === 2 && one(d1, "SELECT manufacturedQty FROM order_items WHERE id = 1").manufacturedQty === 4);
    await L.saveSupplyUsage(d1, [{ supplyId: thread.id, decorationType: "embroidery", per1000Stitches: 1 }, { supplyId: backing.id, perPiece: 1 },
      { supplyId: film.id, decorationType: "dtf", perPiece: 2 }]);
    await L.markItemPieceManufactured(failing(d1, /AS designCount\s+FROM products p WHERE p.orgId = \? AND p.productId = \?/, "D1_ERROR: boom"), "SU-1", 1, at(7));
    ok("the product unreadable: the line has no type, so only the any-type rule is used (1 backing)", same(used(1).slice(2), [{ supplyId: backing.id, qty: -1 }]));
    await L.markItemPieceManufactured(d1, "SU-1", 2, at(8));
    ok("a product whose transfer list is stored as null is a DTF line: 2 film and 1 backing", same(used(2), [{ supplyId: backing.id, qty: -1 }, { supplyId: film.id, qty: -2 }]));
    const before = Date.now();
    await L.markItemPieceManufactured(d1, "SU-1", 2, "not a time");
    const after = Date.now();
    const lastAt = rows(d1, "SELECT at FROM supply_movements WHERE itemId = 2 ORDER BY id DESC LIMIT 1")[0].at;
    ok("a made time that isn't a date: the supplies it used are dated now", nowish(lastAt, before, after));
  }

  console.log("=== Staff time with blank answers, a time that isn't a date and a missing kind ===");
  {
    const d1 = await freshDb();
    d1._raw.exec(`INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (7,'pat@example.com','Pat Example','production','${T}','${T}',1800);
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('TM-1','club','Example Club','pat@example.com','${T}',1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents) VALUES (1,'TM-1','club','cap','Club cap','Cap','OS',2,4000);`);
    await L.clockIn(d1, { userId: 7, at: at(0) });
    await L.startJobTime_(d1, { userId: 7, orderId: "TM-1", itemId: 1, at: at(1) });
    const OPENJOBS = /FROM time_entries t WHERE t.userId = \? AND t.kind = 'job' AND t.endedAt IS NULL/;
    const st = await L.myTimeStatus(tweak(d1, [[OPENJOBS, noRows]]), 7);
    ok("an open-jobs answer with no rows: clocked in, no open jobs", st.clockedIn === true && same(st.openJobs, []));
    ok("the real answer has the open job", (await L.myTimeStatus(d1, 7)).openJobs.length === 1);
    const LIST = /FROM time_entries t LEFT JOIN users u ON u.id = t.userId\s+WHERE t.startedAt >= \?/;
    ok("an entries answer with no rows lists none", same(await L.listTimeEntries(tweak(d1, [[LIST, noRows]]), { from: "2026-11-02", to: "2026-11-02" }), { entries: [] }));
    const nameless = (await L.listTimeEntries(tweak(d1, [[LIST, mapRows(r => ({ ...r, userName: "", userEmail: null }))]]), { from: "2026-11-02", to: "2026-11-02" })).entries;
    ok("a person with neither a name nor an email on file is shown as blank", nameless.length === 2 && nameless.every(e => e.userName === ""));
    const SHEET = /FROM time_entries t LEFT JOIN users u ON u.id = t.userId\s+WHERE t.voidedAt IS NULL/;
    const sheet0 = await L.getTimesheet(tweak(d1, [[SHEET, noRows]]), { from: "2026-11-02", to: "2026-11-02" });
    ok("a timesheet answer with no rows: no days, no people, zero totals", same(sheet0.days, []) && same(sheet0.people, []) && sheet0.totals.shiftMinutes === 0);
    const sheetN = await L.getTimesheet(tweak(d1, [[SHEET, mapRows(r => ({ ...r, userName: null, userEmail: null }))]]), { from: "2026-11-02", to: "2026-11-02" });
    ok("on the timesheet such a person has a blank name, their two open entries counted", sheetN.people.length === 1 && sheetN.people[0].name === "" && sheetN.people[0].open === 2);
    // Closing: an open-jobs answer with no rows closes none; a batch answer with no counts closes 0.
    const CLOSEJOBS = /SELECT id, userId, startedAt, note FROM time_entries WHERE userId = \? AND kind = 'job'/;
    const out = await L.clockOut(tweak(d1, [[CLOSEJOBS, noRows]]), { userId: 7, at: at(2) });
    ok("clocking out with an open-jobs answer of no rows closes the shift and no job", out.shift && out.shift.endedAt === at(2) && out.closedJobs === 0 &&
      one(d1, "SELECT COUNT(*) AS n FROM time_entries WHERE kind = 'job' AND endedAt IS NULL").n === 1);
    const stopped = await L.stopJobTime_(tweak(d1, [], () => [{}]), { orderId: "TM-1", itemId: 1, at: at(3) });
    ok("a batch answer with no change counts closes 0 (the job is closed all the same)", stopped.closed === 0 && one(d1, "SELECT endedAt FROM time_entries WHERE kind = 'job'").endedAt === at(3));
    await L.startJobTime_(d1, { userId: 7, orderId: "TM-1", itemId: 1, at: at(4) });
    ok("a batch with no answer at all closes 0", (await L.stopJobTime_(tweak(d1, [], () => null), { orderId: "TM-1", itemId: 1, at: at(5) })).closed === 0);
    await L.startJobTime_(d1, { userId: 7, orderId: "TM-1", itemId: 1, at: at(6) });
    const v = await L.stopJobTime_(tweak(d1, [[/^UPDATE time_entries SET voidedAt = \?, editedBy = \?/, { run: () => ({}) }]]), { userId: 7, orderId: "TM-1", itemId: 1, at: at(7), voidIt: true });
    ok("an undone Start whose answer has no change count voids 0 by its count (the entry is voided all the same)", v.closed === 0 &&
      one(d1, "SELECT COUNT(*) AS n FROM time_entries WHERE kind = 'job' AND voidedAt IS NOT NULL").n === 1);
    // A time that isn't a date is taken as now.
    let b = Date.now();
    const started = await L.startJobTime_(d1, { userId: 7, orderId: "TM-1", itemId: 1, at: "not a time" });
    let a = Date.now();
    ok("a job started at a time that isn't a date starts now", started.entry && nowish(started.entry.startedAt, b, a));
    b = Date.now();
    const closed = await L.stopJobTime_(d1, { orderId: "TM-1", itemId: 1, at: "not a time" });
    a = Date.now();
    const ended = one(d1, `SELECT endedAt FROM time_entries WHERE id = ${started.entry.id}`).endedAt;
    ok("and stopped at a time that isn't a date it ends now", closed.closed === 1 && nowish(ended, b, a));
    ok("a missed entry added with no kind is refused", (await L.saveTimeEntry(d1, { userId: 7, startedAt: at(1), endedAt: at(2) }, "pat@example.com")).error === "Choose a shift or a job.");
    ok("and the same with a kind is added", (await L.saveTimeEntry(d1, { userId: 7, kind: "shift", startedAt: at(20), endedAt: at(21) }, "pat@example.com")).entry.kind === "shift");
  }

  console.log("=== The planner given missing or unreadable parts ===");
  {
    const MON = "2026-11-30", TUE = "2026-12-01";
    const S = { chunkMinutes: 15, defaultPeopleMinutes: 0, typeMinutes: { dtf: { setup: 15, perPiece: 0 } }, shipDays: ["mon", "tue", "wed", "thu", "fri"], planWeeks: 1 };
    const job = (o) => ({ qty: 1, type: "dtf", runMinutes: 0, ...o });
    const plan = (resources, jobs, exceptions = []) => C.planCapacity({ jobs, resources, exceptions, settings: S, today: MON, days: 2 });
    const avail = (p, id, d) => p.resources.find(r => r.id === id).byDay[d].availableChunks;
    const p1 = plan([{ id: 1, kind: "person", name: "Pat Example", weekJson: "null" }, { id: 2, kind: "person", weekJson: "{not json" },
      { id: 3, kind: "person", name: "Lee Example", week: { mon: 60 } }, { id: 4, kind: "person", name: "Sam Example" }], []);
    ok("a stored week of null or unreadable text has no time", avail(p1, 1, MON) === 0 && avail(p1, 2, MON) === 0);
    ok("a week passed as week (not weekJson) is read", avail(p1, 3, MON) === 4);
    ok("no week at all has no time", avail(p1, 4, MON) === 0);
    ok("a resource with no name is shown with an empty one", p1.resources.find(r => r.id === 2).name === "");
    const pM = C.planCapacity({ jobs: [{ id: "J", orderId: "EX-1", itemId: 1, qty: 1, type: "dtf", runMinutes: 0 }], resources: [{ id: 5, kind: "machine", name: "Press", weekJson: { mon: 60 }, decorationTypes: '{"dtf":1}' }, { id: 6, kind: "machine", name: "Press 2", weekJson: { mon: 60 }, decorationTypes: "[dtf" }],
      settings: { ...S, typeMinutes: { dtf: { setup: 0, perPiece: 15 } } }, today: MON, days: 2 });
    ok("so machine work of that type has no machine to go on", pM.warnings.includes("No machine set up for dtf") && pM.jobs[0].unplaceable === false && pM.jobs[0].machineChunks === 1 && pM.jobs[0].allocations.length === 0);
    const p3 = C.planCapacity({ jobs: null, resources: null, exceptions: null, settings: S, today: MON, days: 2 });
    ok("no jobs, resources or exceptions at all: an empty plan for the days", same(p3.jobs, []) && same(p3.resources, []) && same(p3.days, [MON, TUE]));
    const p4 = plan([null, { id: 1, kind: "person", name: "Pat Example", weekJson: { mon: 60, tue: 60 } }, { id: 9, kind: "person", name: "Gone", active: false, weekJson: { mon: 60 } }],
      [null, job({ id: "J2", orderId: "EX-1", itemId: 1 })], [null, { resourceId: 1, day: "someday", minutes: 0 }, { resourceId: 1, minutes: 0 }, { resourceId: 1, day: MON }]);
    ok("empty entries in every list are passed over, as are inactive people", p4.resources.length === 1 && p4.jobs.length === 1 && p4.jobs[0].id === "J2");
    ok("an exception on no real day, or with no day, is ignored; one with no minutes takes the day off", avail(p4, 1, MON) === 0 && p4.jobs[0].plannedDays[0] === TUE);
    const p5 = plan([{ id: 1, kind: "person", name: "Pat Example", weekJson: { mon: 60 } }], [job({ id: "Z", orderId: "EX-1", itemId: 1, qty: 0 })]);
    ok("a job with nothing to do finishes the day the plan starts, using no time", p5.jobs[0].finishDay === MON && p5.jobs[0].allocations.length === 0 && p5.jobs[0].unplaceable === false);
    // Order ties: no placed date or order id, then lines that aren't numbers.
    const order = (list) => list.slice().sort(C.jobOrder).map(j => j.k);
    ok("with the same due date, a job with no placed date goes before one placed", same(order([{ k: "b", dueDate: TUE, placedAt: "2026-11-01" }, { k: "a", dueDate: TUE }]), ["a", "b"]));
    ok("then by order id, a job with none first", same(order([{ k: "b", orderId: "EX-2" }, { k: "a" }]), ["a", "b"]));
    ok("lines that aren't numbers are compared as text", same(order([{ k: "b", orderId: "EX-1", itemId: "b" }, { k: "a", orderId: "EX-1", itemId: "a" }]), ["a", "b"]));
    ok("a line with no number goes before a numbered one", same(order([{ k: "b", orderId: "EX-1", itemId: 2 }, { k: "a", orderId: "EX-1" }]), ["a", "b"]));
    ok("numbered lines go by number, not text (2 before 10)", same(order([{ k: "b", orderId: "EX-1", itemId: 10 }, { k: "a", orderId: "EX-1", itemId: 2 }]), ["a", "b"]));
    const o2 = (a, b) => C.jobOrder(a, b) < 0 && C.jobOrder(b, a) > 0;
    ok("compared either way round: no placed date before a placed one", o2({ dueDate: TUE }, { dueDate: TUE, placedAt: "2026-11-01" }));
    ok("no order id before an order id", o2({ placedAt: "2026-11-01" }, { placedAt: "2026-11-01", orderId: "EX-1" }));
    ok("no line before a numbered line", o2({ orderId: "EX-1" }, { orderId: "EX-1", itemId: 2 }));
    ok("a line with no number before one that isn't a number", o2({ orderId: "EX-1", itemId: null }, { orderId: "EX-1", itemId: "b" }));
    ok("two jobs with nothing to tell them apart are equal", C.jobOrder({}, {}) === 0 && C.jobOrder({ orderId: "EX-1" }, { orderId: "EX-1" }) === 0);
    const sd = (o) => C.estimateShipDate({ settings: S, today: MON, ...o });
    ok("a ship estimate with no resources at all says so", same(sd({ resources: null, cartJobs: [job({})] }), { shipDay: "", reason: "No people or machines set up" }));
    ok("and with only empty or inactive ones", sd({ resources: [null, { id: 9, kind: "person", active: 0, weekJson: { mon: 60 } }] }).reason === "No people or machines set up");
    ok("no cart jobs at all: it ships the next ship day after today", same(sd({ resources: [{ id: 1, kind: "person", weekJson: { mon: 60 } }], cartJobs: null }), { shipDay: TUE, finishDay: MON }));
    ok("an empty entry among the cart jobs is passed over", same(sd({ resources: [{ id: 1, kind: "person", weekJson: { mon: 60, tue: 60 } }], cartJobs: [null, job({ id: "c" })] }), { shipDay: TUE, finishDay: MON }));
  }

  finished = true;
})();
