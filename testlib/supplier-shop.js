// A shop with blanks, orders and connected suppliers, for the supplier tests: the real modules against a database in
// memory, and a made-up supplier that answers PromoStandards calls. Every name and number is invented.
const fs = require("fs");
const path = require("path");
const { createD1 } = require("./d1-shim.js");
const { realModules } = require("./real-modules.js");

const X = (body) => `<?xml version="1.0"?><S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body>${body}</S:Body></S:Envelope>`;
// One Order Shipment Notification answer: boxes = [{ tn, id, date, items: [[partId, qty, line]] }].
const notice = (boxes, complete = false) => `<R><OrderShipmentNotificationArray><OrderShipmentNotification><purchaseOrderNumber>x</purchaseOrderNumber>${complete == null ? "" : `<complete>${complete}</complete>`}<SalesOrderArray><SalesOrder><complete>true</complete>
  <ShipmentLocationArray><ShipmentLocation><complete>true</complete><PackageArray>${boxes.map((b, i) => `<Package><id>${b.id || i + 1}</id><trackingNumber>${b.tn}</trackingNumber><shipmentDate>${b.date || "2026-12-10"}T00:00:00Z</shipmentDate><carrier>UPS</carrier><shipmentMethod>Ground</shipmentMethod>
  ${b.items ? `<ItemArray>${b.items.map(([part, qty, line]) => `<Item>${part ? `<supplierPartId>${part}</supplierPartId>` : ""}${line ? `<purchaseOrderLineNumber>${line}</purchaseOrderLineNumber>` : ""}${qty == null ? "" : `<quantity>${qty}</quantity>`}</Item>`).join("")}</ItemArray>` : ""}</Package>`).join("")}</PackageArray></ShipmentLocation></ShipmentLocationArray></SalesOrder></SalesOrderArray></OrderShipmentNotification></OrderShipmentNotificationArray></R>`;

async function supplierShop({ replace = {} } = {}) {
  const d1 = await createD1();
  d1._raw.exec(fs.readFileSync(path.join(__dirname, "../schema.sql"), "utf8"));
  const M = await realModules({ replace }), db = await M.load("functions/_lib/db.js"), so = await M.load("functions/_lib/supplierOrders.js");
  const { encryptVendorCredentials } = await M.load("functions/_lib/vendorCredentials.js");
  const env = { DB: d1, VENDOR_CREDENTIALS_KEY: "a-long-random-master-key-for-tests-0123456789" };
  const login = await encryptVendorCredentials(env, { id: "shop", password: "secret" });
  const S = { d1, M, db, so, env, asked: [], answers: {} };
  // answers[po] = the XML inside the Body, or a function that gives (or throws) it.
  globalThis.fetch = async (url, init = {}) => {
    const po = (String(init.body || "").match(/referenceNumber>([^<]*)</) || [])[1] || "";
    S.asked.push({ url: String(url), po });
    const a = S.answers[po];
    return new Response(X(typeof a === "function" ? a() : a || "<R/>"), { status: 200 });
  };
  S.one = (sql, ...v) => d1.q(sql, ...v)[0];
  S.connection = (id, name, services, { noLogin } = {}) => d1.q("INSERT INTO vendor_connections (id, companyCode, name, endpointsJson, credentialsEnc, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 't', 't')",
    id, "C" + id, name, JSON.stringify(Object.fromEntries(services.map(k => [k, `https://supplier${id}.example/${k}`]))), noLogin ? "" : login);
  // An order line of `qty` of a product linked to blank 1 in this color and size.
  let n = 0;
  S.line = (orderId, color, size, qty, { ordered = null, org = "club" } = {}) => {
    const at = `2026-12-01T10:0${Math.min(9, n)}:00.000Z`, product = "p-" + color + "-" + size;
    n++;
    d1._raw.exec(`INSERT OR IGNORE INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('${org}', '${org}', 'Example Club', 't', 't', 1);
      INSERT OR IGNORE INTO blanks (id, name, sku, vendor, createdAt, updatedAt) VALUES (1, 'Example tee', 'EX1', 'Sample Supply', 't', 't');
      INSERT OR IGNORE INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (1, '${color}', '${size}', 0, 400);
      INSERT OR IGNORE INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('${org}', '${product}', '', '${size}', 1, '${color}', '${size}');
      INSERT OR IGNORE INTO orders (orderId, orgId, customerName, contact, placedAt, paid, paidForWork) VALUES ('${orderId}', '${org}', 'Alex Sample', 'alex@example.com', '${at}', 1, 1);`);
    return Number(d1.q("INSERT INTO order_items (orderId, orgId, productId, name, type, size, qty, unitPriceCents, blankOrderedAt, blankVendor, blankVendorOrderId) VALUES (?, ?, ?, 'Tee', 'shirt', ?, ?, 1000, ?, ?, ?) RETURNING id",
      orderId, org, product, size, qty, ordered ? "2026-12-02T00:00:00.000Z" : null, ordered ? "Sample Supply" : "", ordered || "")[0].id);
  };
  S.po = (poNumber, lines, itemIds, { connection = 1, daysAgo = 1, checked = null, status = "placed" } = {}) => {
    const at = new Date(Date.now() - daysAgo * 86400000).toISOString();
    return Number(d1.q("INSERT INTO supplier_orders (connectionId, vendor, poNumber, status, linesJson, itemIdsJson, createdAt, placedAt, lastShipmentCheckAt) VALUES (?, 'Sample Supply', ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      connection, poNumber, status, JSON.stringify(lines.map(([color, size, qty]) => ({ blankId: 1, blank: "Example tee", style: "EX1", color, size, partId: `${color}-${size}`, qty, unitCents: 400, restockQty: 0 }))), JSON.stringify(itemIds), at, at, checked)[0].id);
  };
  return S;
}
// The admin page in jsdom; post(body) answers what it sends ({ status, body }), and `sent` keeps it.
async function adminWindow(post = async () => ({ status: 200, body: { status: "ok" } })) {
  const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
  const { storefrontPage } = require("./storefront-page");
  const js = fs.readFileSync(path.join(__dirname, "../public/admin.js")), sent = [];
  class L extends ResourceLoader { fetch(url) { return Promise.resolve(url.includes("/admin.js") ? js : Buffer.from("")); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(win) { win.fetch = async (url, init) => {
      if (!String(url).includes("/api/orders")) return { ok: true, status: 200, json: async () => ({ status: "admin" }) };
      const b = JSON.parse(init.body); sent.push(b);
      const r = await post(b);
      return { ok: r.status < 400, status: r.status, json: async () => r.body };
    }; } });
  for (let i = 0; i < 500 && !dom.window.hoopApi_; i++) await new Promise(r => setTimeout(r, 10));
  dom.window.eval("adminKey = 'x'");
  return { w: dom.window, d: dom.window.document, sent };
}
module.exports = { adminWindow, supplierShop, notice };
