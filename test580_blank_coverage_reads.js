process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const V = require("./testlib/varied-orders");

// Whether waiting orders' blanks are on the shelf (db.js getBlankStockCoverage, behind the order screens and Run order):
// only the waiting lines' own links, blanks, stand-ins and stock are read, and the answers are the same as when every
// link, blank and size was. Real SQL (sql.js) and the real db.js; invented data.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// How it was read before: every link, blank and size, and every order's lines.
const before = (src) => {
  const at = src.indexOf("async function getBlankStockCoverage("), end = src.indexOf("  const blankName = new Map(", at);
  return src.slice(0, at) + `async function getBlankStockCoverage(db, orderIds) {
  const want = [...new Set((orderIds || []).map(String))];
  if (!want.length) return {};
  const nb = await noBlankLine_(db), lb = await lineBlankSql_(db);
  const lines = (await db.prepare(\`SELECT oi.id, oi.orderId, oi.orgId, oi.productId, oi.name, oi.size, oi.qty, COALESCE(oi.manufacturedQty, 0) AS made, oi.configJson, \${lb.cols("oi")}
       FROM order_items oi JOIN orders o ON o.orderId = oi.orderId
       WHERE oi.cancelDate IS NULL AND o.voidedAt IS NULL AND o.isTest = 0 AND o.completedAt IS NULL AND o.shippedAt IS NULL AND o.deliveredAt IS NULL AND o.manufacturedAt IS NULL
         AND COALESCE(oi.blankOrderedAt, o.blankOrderedAt) IS NULL AND COALESCE(oi.blankReceivedAt, o.blankReceivedAt) IS NULL
         AND NOT \${nb("oi")} ORDER BY oi.id\`).all()).results.filter(ln => (Number(ln.qty) || 0) - (Number(ln.made) || 0) > 0);
  const links = (await db.prepare("SELECT * FROM product_blank_links").all()).results;
  const blanks = (await generalIdsSql_(db).then(g => db.prepare(\`SELECT *\${g} FROM blanks\`).all())).results;
  const sizes = (await db.prepare("SELECT blankId, color, size, quantity FROM blank_sizes").all()).results;
  const reserved = await getBlankReservations(db);
  const linkAt = new Map(links.map(l => [[l.orgId, l.productId, l.productColor || "", l.productSize || ""].join("\\u0001"), l]));
` + src.slice(end);
};
const NAMES = ["getBlankStockCoverage", "markBlanksInStock", "useBlanksFromStock"];

(async () => {
  const L = V.loadDb(NAMES), old = V.loadDb(NAMES, before);
  const d1 = await V.migrated();
  await V.seedVaried(d1, { orders: 260 });
  const ids = d1.q("SELECT orderId FROM orders ORDER BY placedAt").map(o => o.orderId);

  console.log("=== The same answers ===");
  const a = await L.getBlankStockCoverage(d1, ids), b = await old.getBlankStockCoverage(d1, ids);
  const all = Object.values(b), lines = all.flatMap(o => o.lines);
  ok("the data has orders covered, orders short, lines with no blank, and lines with stand-ins", all.some(o => o.covered) && all.some(o => !o.covered && !o.unlinked)
    && all.some(o => o.unlinked) && lines.some(l => l.standIns.length) && all.length > 30);
  ok("every waiting order gets the same answer as before", same(a, b));
  ok("…in another serving order too", same(await L.getBlankStockCoverage(d1, [...ids].reverse()), await old.getBlankStockCoverage(d1, [...ids].reverse())));
  let one = true;
  for (const id of Object.keys(b)) if (!same(await L.getBlankStockCoverage(d1, [id]), await old.getBlankStockCoverage(d1, [id]))) one = false;
  ok("…and for each order asked about alone", one);
  ok("nothing asked, an unknown order, and an order with nothing waiting: an empty answer", same(await L.getBlankStockCoverage(d1, []), {}) && same(await L.getBlankStockCoverage(d1, ["NOPE"]), {})
    && same(await L.getBlankStockCoverage(d1, ids.filter(i => !b[i])), {}));
  const shown = () => d1.q("SELECT orderId FROM orders").map(o => ({ orderId: o.orderId }));
  const marked = await L.markBlanksInStock(d1, shown(), () => true);
  ok("the order screens' \"blanks in stock\" mark is on the same orders", marked.some(o => o.blanksInStock) && same(marked, await old.markBlanksInStock(d1, shown(), () => true)));

  console.log("=== What is read ===");
  const waiting = Object.keys(b).find(id => b[id].covered && b[id].lines.length === 1);
  const w = V.watch(d1);
  await L.getBlankStockCoverage(w, [waiting]);
  const rowsOf = (re) => { const x = w.log.filter(l => re.test(l.sql.replace(/\s+/g, " "))); return x.length === 1 ? x[0].rows : -1; };
  const nLinks = d1.q("SELECT count(*) AS n FROM product_blank_links")[0].n;
  // Both the requested line and existing reservations now look up exact link keys. The requested
  // line is resolved before the blank sizes and the reservations using those blanks.
  const lookups = w.log.filter(l => /CROSS JOIN product_blank_links/.test(l.sql));
  ok(`one line reads its own link, not all ${nLinks}`, nLinks > 500 && lookups[0]?.rows === 1 &&
    lookups.every(l => l.rows <= JSON.parse(l.params[0]).length && l.rows < nLinks));
  ok("…its blank and that blank's stand-ins, not all 30", rowsOf(/FROM blanks WHERE id IN/) >= 1 && rowsOf(/FROM blanks WHERE id IN/) <= 3);
  ok("…and the sizes of those", rowsOf(/FROM blank_sizes WHERE blankId IN/) <= 24);
  const plans = w.log.filter(l => /product_blank_links l |FROM blanks |FROM blank_sizes|FROM order_items oi/.test(l.sql)).map(l => V.planOf(d1, l.sql, l.params));
  ok("no read walks a whole table of links, blanks, sizes, orders or lines", plans.length >= 5 && plans.flat().every(p => !/^SCAN (l|bl|blanks|blank_sizes|oi|o)\b/.test(p)));
  // (Two more than it was: supplier and restock orders, for what is promised to orders waiting for the rest.)
  ok("it takes no more statements than it needs", w.log.filter(l => !/LIMIT 0/.test(l.sql)).length <= 8);

  console.log("=== Use blanks from stock ===");
  const r = await L.useBlanksFromStock(d1, waiting);
  ok("takes the order's blanks from stock", r.lines.length === 1 && !!d1.q("SELECT blankReceivedAt FROM order_items WHERE id = ?", r.lines[0].itemId)[0].blankReceivedAt);
  ok("the pieces taken count against the next orders, as before", same(await L.getBlankStockCoverage(d1, ids), await old.getBlankStockCoverage(d1, ids)));

  console.log("=== A database without stand-ins yet ===");
  const e1 = await V.migrated("0134");
  e1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','t','t',1);
    INSERT INTO products (orgId, productId, type, name, createdAt, updatedAt) VALUES ('club','tee','shirt','Tee','t','t');
    INSERT INTO blanks (id, name, createdAt, updatedAt) VALUES (1,'Blank tee','t','t'),(2,'Other','t','t');
    INSERT INTO blank_sizes (blankId, color, size, quantity) VALUES (1,'White','M',5),(2,'White','M',5);
    INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('club','tee','','M',1,'White','M');
    INSERT INTO orders (orderId, orgId, customerName, contact, placedAt) VALUES ('O-1','club','Pat','pat@example.com','2026-12-01T00:00:00.000Z');
    INSERT INTO order_items (orderId, orgId, productId, name, type, size, qty) VALUES ('O-1','club','tee','Tee','shirt','M',2);`);
  const x = (await V.loadDb(NAMES).getBlankStockCoverage(e1, ["O-1"]))["O-1"];
  ok("still answers", x.covered && x.lines[0].blank === "Blank tee" && x.lines[0].free === 5 && same(x.lines[0].standIns, []));
})().catch((e) => { console.error(e); process.exit(1); });
