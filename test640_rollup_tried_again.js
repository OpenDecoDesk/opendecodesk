process.env.TZ = "UTC";
const fs = require("fs"), path = require("path");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock.js");

// A morning roll-up whose email can't be sent is tried again at the later runs of the same day, up to 3 tries, and never
// goes out twice in a day: in the desktop program too, and for the short "nothing new" email of a quiet morning. The real
// src/worker.js, daily-digest.js and email.js on a real database. Invented people only.
const read = (f) => fs.readFileSync(path.join(__dirname, f), "utf8");

(async () => {
  const w = await import("./src/worker.js"), db = await import("./functions/_lib/db.js"), dig = await import("./functions/api/daily-digest.js");
  const ORDER = { orderId: "A1", orgId: "club", customerName: "Pat Lee", contact: "pat@example.com", paymentMethod: "Check", placedAt: "2026-07-15T01:00:00Z" }, LINES = [{ productId: "", name: "Polo", type: "shirt", size: "L", qty: 1, unitPrice: 20 }];
  const RealDate = Date;
  let mailOk = true, asked = [], sent = [];
  globalThis.fetch = async (url, init) => { const box = []; if (!captureMail(url, init, box)) return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    asked.push(...box); if (mailOk) { sent.push(...box); return MAIL_OK; } return { ok: false, status: 429, json: async () => ({ success: false, errors: [{ message: "quota" }] }) }; };
  const MAILER = { fetch: async (u, init) => { const m = JSON.parse(init.body); asked.push(m); if (mailOk) sent.push(m); return new Response(JSON.stringify({ ok: mailOk, message: mailOk ? "" : "no connection" }), { status: mailOk ? 200 : 502 }); } };
  const quiet = async (fn) => { const e = console.error, l = console.log; console.error = console.log = () => {}; try { return await fn(); } finally { console.error = e; console.log = l; } };
  // The clock is the run's own time, so the records it leaves are dated as they would be.
  const at = async (iso, fn) => { const t = RealDate.parse(iso); globalThis.Date = class extends RealDate { constructor(...a) { a.length ? super(...a) : super(t); } static now() { return t; } }; try { return await quiet(fn); } finally { globalThis.Date = RealDate; } };
  const site = async (desktop, withOrder = true) => {
    const d1 = await createD1(); d1._raw.exec(read("schema.sql")); mailOk = true; asked = []; sent = [];
    d1.q("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t')");
    if (withOrder) await db.insertOrder(d1, ORDER, LINES);
    let failOn = null;
    const DB = new Proxy(d1, { get(t, k) { if (k === "prepare") return (sql) => { if (failOn && failOn.test(sql)) throw new Error("the database refused it"); return t.prepare(sql); }; const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
    const env = desktop ? { DB, EDITION: "desktop", DESKTOP_EMAIL: "on", EMAIL_FROM: "shop@shop.example", OWNER_EMAIL: "owner@shop.example", MAILER }
      : { DB, OWNER_EMAIL: "owner@shop.example", EMAIL_FROM: "shop@shop.example", SIGNING_SECRET: "s", ...MAIL_ENV };
    const run = (time, day = "2026-07-15") => at(`${day}T${time}:00Z`, () => w.handleScheduled({ scheduledTime: RealDate.parse(`${day}T${time}:00Z`), cron: desktop ? "desktop" : "0 * * * *" }, env));
    const get = (key) => { const r = d1.q("SELECT value FROM global_settings WHERE key = ?", key)[0]; return r ? JSON.parse(r.value) : null; };
    const put = (key, v) => d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES (?, ?)", key, typeof v === "string" ? v : JSON.stringify(v));
    return { d1, env, run, get, put, fail: (re) => { failOn = re; }, byHand: (time) => at(`2026-07-15T${time}:00Z`, () => dig.runDailyDigest(env, "manual")) };
  };
  const words = (m) => String(m.text || m.body || "");
  const rollUps = (list) => list.filter(m => /^Daily roll-up/.test(m.subject)).length;

  console.log("=== The desktop program ===");
  let s = await site(true);
  await s.run("05:30"); ok("before the hour: nothing", asked.length === 0);
  mailOk = false; await s.run("08:10"); mailOk = true; let r = await s.run("10:10");
  ok("the email couldn't be sent at 8:10: tried again at 10:10, and sent", !!r.rollUp && r.rollUp.sent === true && rollUps(sent) === 1 && /A1/.test(sent[0].text));
  ok("…which says the first one failed", /PROBLEMS SINCE THE LAST ROLL-UP/.test(sent[0].text));
  r = await s.run("12:10"); await s.run("23:50"); ok("…and no second one that day", !r.rollUp && rollUps(sent) === 1);
  await s.run("06:20", "2026-07-16"); ok("the next morning has its own", rollUps(sent) === 2);
  s = await site(true, false); await s.run("06:10", "2026-07-14"); await db.insertOrder(s.env.DB, ORDER, LINES); asked = []; sent = [];
  mailOk = false; for (const t of ["06:10", "08:10", "10:10", "12:10", "14:10"]) await s.run(t);
  ok("three tries a day, then it waits", rollUps(asked) === 3 && s.d1.q("SELECT count(*) AS n FROM system_issues WHERE kind = 'digest_failed'")[0].n === 3);
  mailOk = true; await s.run("06:10", "2026-07-16"); ok("…and the next day's has everything", rollUps(sent) === 1 && /A1/.test(sent[0].text));
  s = await site(true, false); mailOk = false; await s.run("08:10"); mailOk = true; await s.run("10:10"); await s.run("12:10");
  ok("a quiet morning's short email that failed is tried again too, once it goes no more", rollUps(asked) === 2 && rollUps(sent) === 1);
  s = await site(true); await s.run("08:10"); await s.byHand("09:00"); await s.run("10:10");
  ok("one run by hand in between doesn't make a second one go out", rollUps(sent) === 1);
  s = await site(true); s.fail(/VALUES \('dailyDigest', \?\)/); await s.run("08:10"); s.fail(null); await s.run("10:10");
  ok("sent, then saving how far it got fails: not sent again", rollUps(sent) === 1);
  s = await site(true); s.fail(/FROM owner_notices/); await s.run("08:10"); s.fail(null); await s.run("10:10");
  ok("a run that crashed before the email is tried again", rollUps(asked) === 1 && rollUps(sent) === 1);
  s = await site(true); s.put("dailyDigestScheduled", { day: "2026-07-15", attempts: 1, ok: false }); await s.run("10:10");
  ok("closed in the middle of a try (it counted): tried again", rollUps(sent) === 1 && s.get("dailyDigestScheduled").attempts === 2);
  const old = { at: "2026-07-15T07:00:00.000Z", trigger: "scheduled", heartbeat: "" };
  s = await site(true); s.put("dailyDigestRun", { ...old, ok: true, sent: true }); await s.run("10:10");
  ok("updated from an older version the same day, already sent: not again", asked.length === 0);
  s = await site(true); s.put("dailyDigestRun", { ...old, ok: false, sent: false }); mailOk = false; await s.run("10:10"); await s.run("12:10"); await s.run("14:10");
  ok("…and one the older version failed to send is tried again, its try counted", rollUps(asked) === 2);
  s = await site(true); s.put("dailyDigestScheduled", "not json"); await s.run("08:10"); await s.run("10:10");
  ok("a record that can't be read: sent once", rollUps(sent) === 1);
  s = await site(true); s.put("ownerEmailSettings", { sendQuiet: false }); s.d1.q("DELETE FROM orders"); await s.run("08:10"); await s.run("10:10");
  ok("the quiet email switched off: nothing goes, and the day is done", asked.length === 0 && s.get("dailyDigestScheduled").ok === true && s.get("dailyDigestScheduled").attempts === 1);
  s = await site(true); s.put("locale", { timezone: "America/Chicago" }); s.put("dailyDigestScheduled", { day: "2026-07-14", attempts: 3, ok: false }); await s.run("04:30"); await s.run("11:30");
  ok("the day is the shop's own", rollUps(sent) === 1);

  console.log("=== A shop's first roll-up can't be sent all day ===");
  s = await site(false); mailOk = false; for (const t of ["06:00", "07:00", "08:00"]) await s.run(t);
  const put = (o) => at("2026-07-15T22:00:00Z", () => db.insertOrder(s.env.DB, { ...ORDER, ...o }, LINES));
  await put({ orderId: "B2", placedAt: "2026-07-15T22:00:00Z" }); await put({ orderId: "C3", placedAt: "2026-07-01T12:00:00Z" });
  s.d1.q("UPDATE orders SET insertedAt = CASE orderId WHEN 'A1' THEN '2026-07-15T01:00:00.000Z' ELSE '2026-07-15T22:00:00.000Z' END");
  mailOk = true; await s.run("06:00", "2026-07-16");
  ok("the next morning's has the orders of both days, one written down late too", rollUps(sent) === 1 && ["A1", "B2", "C3"].every(x => words(sent[0]).includes(x)));
  sent = []; await s.run("06:00", "2026-07-17"); ok("…and the one after, none of them again", !sent.some(m => /A1|B2|C3/.test(words(m))));
  s = await site(false); s.fail(/FROM owner_notices/); await s.run("06:00"); s.fail(null); await s.run("06:00", "2026-07-16");
  ok("the same when the run itself failed", rollUps(sent) === 1 && /A1/.test(words(sent[0])));
  s = await site(false, false);
  s.d1._raw.exec("BEGIN"); for (let i = 0; i < 250; i++) await db.insertOrder(s.env.DB, { ...ORDER, orderId: "N" + (1000 + i) }, LINES).catch(() => {}); s.d1._raw.exec("COMMIT");
  s.d1.q("UPDATE orders SET insertedAt = '2026-07-15T01:00:00.000Z'");
  const first = await db.getOrdersForDigest(s.d1, { firstFrom: "2026-07-14T06:00:00.000Z" }, new RealDate("2026-07-15T06:00:00Z")), rest = await db.getOrdersForDigest(s.d1, first.cursor);
  ok("a great many: 200 at a time, the rest in the next", first.orders.length === 200 && first.more === 50 && rest.orders.length === 50 && !rest.orders.some(o => first.orders.some(f => f.orderId === o.orderId)));

  console.log("=== The web ===");
  s = await site(false, false); mailOk = false; r = await s.run("06:00");
  ok("a quiet morning's short email that couldn't be sent leaves the day open", rollUps(asked) === 1 && r.ok === false && s.get("dailyDigestScheduled").ok === false);
  mailOk = true; r = await s.run("07:00"); await s.run("08:00"); await s.run("09:00");
  ok("…it is tried again an hour later, and goes once", r.ok === true && rollUps(sent) === 1);
  s = await site(false, false); mailOk = false; for (const t of ["06:00", "07:00", "08:00", "09:00", "10:00"]) await s.run(t);
  ok("…three tries at most", rollUps(asked) === 3);
  s = await site(false, false); await s.run("06:00"); await s.run("07:00");
  ok("one that went is not sent again", rollUps(sent) === 1);
})().catch((e) => { console.error(e); console.log("test640 crashed: false"); process.exit(1); });
