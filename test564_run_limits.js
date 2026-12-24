const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");

// Cloudflare's Free plan lets one run make 50 outside requests and 50 database queries (a batch counts as one). The real
// Worker is run here hour by hour with both counted as Cloudflare counts them, on an empty shop and on a busy one with a
// campaign going out: every kind of run, and the campaign page's requests, has to stay inside 50 of each. Campaigns
// send only on hours without the roll-up or the housekeeping.
const read = (f) => fs.readFileSync(__dirname + "/" + f, "utf8");
const MAX = 50;

(async () => {
  const w = await import("./src/worker.js");
  const db = await import("./functions/_lib/db.js");
  const C = await import("./functions/_lib/campaigns.js");
  const R = globalThis.OddCampaignRender;
  globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
  let lookups = 0, queries = 0, requests = 0, mails = 0, digests = 0;
  const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
  globalThis.fetch = async (url, init) => {
    requests++;
    const u = String(url);
    if (/releases/.test(u)) return new Response("[]");
    if (/goshippo/.test(u) && ++lookups) return new Response(JSON.stringify({ tracking_status: { status: /D94/.test(u) ? "DELIVERED" : /L94/.test(u) ? "PRE_TRANSIT" : "TRANSIT", status_date: ago(1) }, tracking_history: /L94/.test(u) ? [] : [{ status: "TRANSIT", status_date: ago(2) }] }));
    if (/resend/.test(u)) { const b = JSON.parse(init.body); if (Array.isArray(b)) mails += b.length; else if (/owner@/.test(JSON.stringify(b.to))) digests++; return new Response(JSON.stringify(Array.isArray(b) ? { data: b.map(() => ({ id: "x" })) } : { id: "x" })); }
    return new Response(JSON.stringify({ success: true, result: { permanent_bounces: [] } }));
  };
  const counted = (d) => {
    const wrap = (s) => ({ _sql: s._sql, _params: s._params, bind: (...a) => wrap(s.bind(...a)), first: (c) => { queries++; return s.first(c); }, all: () => { queries++; return s.all(); }, run: () => { queries++; return s.run(); } });
    return { prepare: (q) => wrap(d.prepare(q)), batch: (l) => { queries++; return d.batch(l); } };
  };
  const site = async (busy) => {
    const d1 = await createD1();
    d1._raw.exec(read("schema.sql"));
    d1._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('business', '{"mailingAddress":"12 Example Street, Springfield, NY 10001"}')`);   // campaigns need one
    d1._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('shop','shop','Example Shop','t','t')");
    // 45 orders placed today: 20 on their way, 5 delivered, 3 newly picked up, 4 labels not picked up yet.
    for (let i = 0; i < (busy ? 45 : 0); i++) {
      await db.insertOrder(d1, { orderId: "A" + i, orgId: "shop", customerName: "Pat Example", contact: `pat${i}@example.com`, paymentMethod: "Check", placedAt: ago(1) }, [{ productId: "", name: "Polo", type: "shirt", size: "L", qty: 1, unitPrice: 20 }]);
      if (i < 32) d1._raw.run("UPDATE orders SET shippedAt = ?, trackingNumber = ? WHERE orderId = ?", [i < 25 ? ago(200) : null, (i < 20 ? "T" : i < 25 ? "D" : i < 28 ? "P" : "L") + "94" + i, "A" + i]);
    }
    if (busy) {
      for (let i = 0; i < 1000; i++) d1._raw.run("INSERT INTO customers (id, name, email, createdAt, updatedAt) VALUES (?, 'Pat', ?, 't', 't')", [1000 + i, `c${i}@example.com`]);
      for (let i = 0; i < 12; i++) await db.recordSystemIssue(d1, "email_failed", "x" + i);
    }
    return { d1, env: { DB: counted(d1), OWNER_EMAIL: "owner@example.com", EMAIL_FROM: "shop@example.com", SIGNING_SECRET: "test-secret-0123456789", RESEND_API_KEY: "re_test", ROOT_DOMAIN: "shop.example", SHIPPO_API_KEY: "test", PROXY_ADMIN_PASSPHRASE: "abcd-efgh-jkmn-pqrs-tuvw-xyz2" } };
  };
  const quiet = async (f) => { const c = [console.log, console.error, console.warn]; console.log = console.error = console.warn = () => {}; try { return await f(); } finally { [console.log, console.error, console.warn] = c; } };
  const DAY = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  const tick = async (env, h) => { queries = 0; requests = 0; mails = 0; digests = 0; const r = await quiet(() => w.handleScheduled({ cron: "0 * * * *", scheduledTime: DAY + h * 3600000 }, env)); return { h, r, queries, requests, mails, digests }; };
  const inside = (t) => t.queries <= MAX && t.requests <= MAX;
  const say = (t) => console.log(`  ${String(t.h % 24).padStart(2, "0")}:00  ${t.queries} queries, ${t.requests} requests, ${t.mails} campaign emails`);

  console.log("=== An empty shop, a whole day ===");
  {
    const s = await site(false), day = [];
    for (let h = 0; h < 24; h++) day.push(await tick(s.env, h));
    say(day[5]); say(day[6]); say(day[7]);
    ok("every hour is inside 50 and 50", day.every(inside));
    ok("the roll-up went out at 6 and the housekeeping ran at 5", day[6].r.ok === true && day[6].digests === 1 && !!day[5].r.housekeeping);
  }

  console.log("=== A busy shop with a campaign to 1,000 people, each with a code ===");
  {
    const s = await site(true), day = [];
    const id = (await C.saveCampaign(s.d1, { name: "Fall", subject: "Hi {first name}", design: R.starterDesign("plain", true), audience: {}, discount: { mode: "unique", kind: "percent", percent: 10 } })).campaign.id;
    s.d1._raw.run("UPDATE email_campaigns SET status = 'scheduled', scheduledAt = ? WHERE id = ?", [ago(1), id]);   // an hour ago: the queue goes by the real clock, whatever hour a tick stands for
    for (let h = 3; h < 20; h++) { day.push(await tick(s.env, h)); say(day[day.length - 1]); }
    const at = (h) => day.find(t => t.h === h), c = await C.getCampaign(s.d1, id);
    ok("every hour is inside 50 and 50", day.every(inside));
    ok("no campaign email on the housekeeping's hour or the roll-up's", at(5).mails === 0 && at(6).mails === 0 && !!at(5).r.housekeeping && at(6).digests === 1);
    ok("up to 100 go on the others", at(4).mails === 100 && day.every(t => t.mails <= 100));
    ok("the campaign finished the same day, everyone once", c.status === "sent" && c.counts.sent === c.counts.total && c.counts.total >= 1000 && day.reduce((n, t) => n + t.mails, 0) === c.counts.total);
    const one = (q) => s.d1.q(q)[0].n;
    ok("tracking the roll-up had no room for was looked up in the next hours: all five deliveries and all three pickups are in",
      !!at(7).r.checks && one("SELECT count(*) AS n FROM orders WHERE deliveredAt IS NOT NULL") === 5 && one("SELECT count(*) AS n FROM orders WHERE trackingNumber LIKE 'P94%' AND shippedAt IS NOT NULL") === 3);
    ok("labels the carrier hasn't scanned are looked up and left alone", one("SELECT count(*) AS n FROM orders WHERE trackingNumber LIKE 'L94%' AND shippedAt IS NULL AND trackingCheckedAt IS NOT NULL") === 4);
    ok("at most four hours a day go to that", day.filter(t => t.r.checks).length <= 4);
  }
  {
    // More blanks on their way than those hours can look up: they get turns, and the campaign still goes.
    const s = await site(false);
    await db.insertOrder(s.d1, { orderId: "B1", orgId: "shop", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: ago(1) }, [{ productId: "", name: "Polo", type: "shirt", size: "L", qty: 1, unitPrice: 20 }]);
    for (let i = 1; i <= 180; i++) s.d1._raw.exec(`INSERT INTO blank_shipments (id, carrier, trackingNumber, createdAt, updatedAt) VALUES (${i}, 'ups', 'T94${i}', 't', 't'); INSERT INTO blank_shipment_items (shipmentId, itemId) SELECT ${i}, id FROM order_items LIMIT 1;`);
    const day = []; lookups = 0;
    for (let h = 5; h < 13; h++) day.push(await tick(s.env, h));
    ok("180 blank shipments: inside 50 and 50, four hours of it, then campaigns get their turn", day.every(inside) && day.filter(t => t.r.checks).length === 4 && !!day[6].r.campaigns && !!day[7].r.campaigns);
    ok("…and no shipment was looked up twice while others waited", s.d1.q("SELECT count(*) AS n FROM blank_shipments WHERE lastCheckedAt IS NOT NULL")[0].n === lookups && lookups > 40);
  }

  console.log("=== The campaign page's requests ===");
  {
    const s = await site(true);
    const call = async (path, body, cookie) => {
      queries = 0; requests = 0; mails = 0;
      const waits = [], req = new Request("https://admin.shop.example" + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://admin.shop.example", "CF-Connecting-IP": "203.0.113.9", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
      const res = await quiet(async () => { const x = await w.default.fetch(req, s.env, { waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})), passThroughOnException() {} }); await Promise.all(waits); return x; });
      return { status: res.status, cookie: (res.headers.get("Set-Cookie") || "").split(";")[0], body: await res.json().catch(() => ({})), queries, requests, mails };
    };
    const show = (what, r) => console.log(`  ${what}  ${r.status}, ${r.queries} queries, ${r.requests} requests`);
    let r = await call("/api/admin-session", { email: "", key: s.env.PROXY_ADMIN_PASSPHRASE });
    await call("/api/admin-password", { action: "account", name: "Olive Owner", email: "olive@example.com", next: "correct horse battery" }, r.cookie);
    const cookie = (await call("/api/admin-session", { email: "olive@example.com", key: "correct horse battery" })).cookie;
    const make = async (extra) => (await C.saveCampaign(s.d1, { name: "Fall", subject: "Hi", design: R.starterDesign("plain", true), audience: {}, ...extra })).campaign.id;
    const id = await make({ discount: { mode: "unique", kind: "percent", percent: 10 } });
    r = await call("/api/orders", { action: "scheduleCampaign", id }, cookie); show("send now", r);
    ok("Send now to 1,000 people with a code each: inside 50 and 50, and it says when it should finish", r.status === 200 && inside(r) && r.body.campaign.counts.total >= 1000 && !!r.body.campaign.outlook.finishAt);
    r = await call("/api/orders", { action: "runCampaignQueue", id }, cookie); show("the open page", r);
    ok("the open page's next 50: inside 50 and 50", r.status === 200 && inside(r) && r.mails === 50 && r.body.campaign.outlook.pageFaster === true);
    r = await call("/api/orders", { action: "getCampaign", id }, cookie); show("looking", r);
    ok("looking at it sends nothing", r.status === 200 && inside(r) && r.requests === 0 && r.body.campaign.outlook.perRun === 100);
    delete s.env.RESEND_API_KEY; Object.assign(s.env, { CF_EMAIL_API_TOKEN: "t", CF_ACCOUNT_ID: "a" });
    r = await call("/api/orders", { action: "runCampaignQueue", id }, cookie); show("the open page, through Cloudflare", r);
    ok("through Cloudflare, one request an email: inside 50 and 50", r.status === 200 && inside(r) && r.body.sent > 0);
    const t = await tick(s.env, 28); say(t);
    ok("…and so is an hour's run", inside(t) && t.requests >= 30);
  }
  process.exit(process.exitCode || 0);
})().catch((e) => { console.log(e); process.exitCode = 1; });
