const fs = require("fs"), os = require("os"), path = require("path");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { realModules } = require("./testlib/real-modules.js");
const { signedInAs } = require("./testlib/roles.js");
const { JSDOM } = require("jsdom");

// Email campaigns: none goes out without the business's postal address (functions/_lib/campaigns.js NO_POSTAL_ADDRESS),
// and after a restored backup none goes on by itself (HELD_KEY; desktop/server.js holdCampaigns, scripts/prepare-restore.mjs).
// Invented people and addresses only.
const read = (f) => fs.readFileSync(path.join(__dirname, f), "utf8");
const ADDR = "12 Example Street, Springfield, NY 10001";
const NOW = new Date("2026-11-27T15:00:00Z"), later = (min) => new Date(NOW.getTime() + min * 60000);

(async () => {
  console.error = () => {};
  let role = "admin";
  const M = await realModules({ replace: { "functions/_lib/adminAuth.js": signedInAs(() => role) } });
  const O = await M.load("functions/api/orders.js"), C = await M.load("functions/_lib/campaigns.js");
  const R = globalThis.OddCampaignRender;
  const setAddr = (d1, a) => d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('business', ?)", JSON.stringify(a === undefined ? { name: "Sample Prints" } : { name: "Sample Prints", mailingAddress: a }));
  const site = async (n = 3, addr) => {
    const d1 = await createD1(); d1._raw.exec(read("schema.sql"));
    setAddr(d1, addr);
    for (let i = 0; i < n; i++) d1.q("INSERT INTO customers (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, 't0', 't0')", i + 1, "Person " + i, `p${i}@example.com`);
    const sent = [];
    globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); for (const m of [].concat(b)) sent.push({ to: [].concat(m.to)[0], text: m.text, html: m.html }); return new Response(JSON.stringify(Array.isArray(b) ? { data: b.map(() => ({ id: "x" })) } : { id: "x" }), { status: 200 }); };
    const env = { DB: d1, RESEND_API_KEY: "re_test", ROOT_DOMAIN: "shop.example", SIGNING_SECRET: "test-secret-0123456789" };
    const call = async (body) => {
      const waits = [], req = new Request("https://admin.shop.example/api/orders", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://admin.shop.example" }, body: JSON.stringify(body) });
      const res = await O.onRequestPost({ request: req, env, waitUntil: (p) => waits.push(p) });
      await Promise.allSettled(waits);
      return { status: res.status, ...(await res.json()), http: res.status };
    };
    const make = async (extra = {}) => (await C.saveCampaign(d1, { name: "Fall", subject: "Hi", design: R.starterDesign("plain", false), audience: {}, ...extra })).campaign.id;
    return { d1, env, sent, call, make, camp: (id) => C.getCampaign(d1, id), run: (min, o = {}) => C.runCampaignQueue(env, { now: later(min), ...o }), issues: () => d1.q("SELECT sample FROM system_issues WHERE kind = 'campaign_failed'").map(r => r.sample) };
  };

  console.log("=== No postal address ===");
  {
    const s = await site(3), id = await s.make();
    for (const a of [undefined, "", "  ", "-", "N/A", "TBD", "none.", "same as above?".slice(0, 6)]) {
      setAddr(s.d1, a);
      const now = await s.call({ action: "scheduleCampaign", id }), at = await s.call({ action: "scheduleCampaign", id, at: new Date(Date.now() + 3600000).toISOString() });
      ok(`address ${JSON.stringify(a)}: Send now and Schedule are refused, saying where to add it`, [now, at].every(r => r.http === 409 && /postal address first \(Global settings → Business profile\)/.test(r.message)) && s.sent.length === 0);
    }
    ok("the campaign is still a draft", (await s.camp(id)).status === "draft");
    const t = await s.call({ action: "sendCampaignTest", to: "me@example.com", campaign: await s.camp(id) });
    ok("a test to yourself still goes", t.http === 200 && s.sent.length === 1);
    s.d1.q("DELETE FROM global_settings WHERE key = 'business'");
    ok("no Business profile at all: refused too", (await s.call({ action: "scheduleCampaign", id })).http === 409);
    s.d1.q("INSERT INTO global_settings (key, value) VALUES ('business', 'not json')");
    ok("…or one that can't be read", (await s.call({ action: "scheduleCampaign", id })).http === 409);
    setAddr(s.d1, ADDR);
    const r = await s.call({ action: "scheduleCampaign", id });
    ok("with an address it goes, and the address and unsubscribe link are in both parts of the email", r.http === 200 && s.sent.length === 4 && s.sent.slice(1).every(m => m.text.includes("12 Example Street") && m.html.includes("12 Example Street") && /unsubscribe/i.test(m.text) && /unsubscribe/i.test(m.html)));
    ok("short addresses from elsewhere count", ["PO Box 12, Ames", "東京都千代田区丸の内1-1", "Rue 5, 1000 Bruxelles"].every(C.isPostalAddress));
  }

  console.log("=== The address goes missing later ===");
  {
    const s = await site(250, ADDR), id = await s.make(), wait = await s.make({ name: "Winter" });
    await C.scheduleCampaign(s.env, wait, later(90).toISOString(), { now: NOW });
    await C.scheduleCampaign(s.env, id, null, { now: NOW });
    await s.run(1);
    ok("one is sending (100 gone), one is scheduled", s.sent.length === 100 && (await s.camp(id)).status === "sending");
    setAddr(s.d1, "");
    const a = await s.run(120), b = await s.run(180);
    ok("the one sending waits, losing nobody", s.sent.length === 100 && a.paused === "address" && b.paused === "address" && (await s.camp(id)).counts.queued === 150);
    const w1 = await s.camp(wait);
    ok("the scheduled one waits too: still scheduled, with its time", w1.status === "scheduled" && w1.scheduledAt === later(90).toISOString() && !w1.startedAt && (await C.campaignOutlook(s.env, w1, later(180))).paused.why === "address");
    ok("the owner is told once, not every hour", s.issues().length === 1 && /campaigns are waiting.*postal address/.test(s.issues()[0]));
    ok("its page says why", (await C.campaignOutlook(s.env, await s.camp(id), later(180))).paused.why === "address");
    setAddr(s.d1, ADDR);
    ok("the page has nothing more to say about it then", await C.campaignOutlook(s.env, await s.camp(wait), later(230)) === null);
    for (const m of [240, 250, 260, 270, 280, 290]) await s.run(m);
    ok("both carry on once the address is back, each person once for each", (await s.camp(id)).status === "sent" && (await s.camp(wait)).status === "sent" && new Set(s.sent.map(m => m.to)).size === 250 && s.sent.length === 500);
    s.sent.length = 250;
    ok("…and would say so again another time", !s.d1.q("SELECT 1 FROM global_settings WHERE key = 'campaignAddressAsked'").length);
    // A database that can't answer isn't a missing address.
    const c2 = await s.make(); await C.scheduleCampaign(s.env, c2, later(400).toISOString(), { now: later(301) });
    const real = s.d1.prepare.bind(s.d1); let bad = true;
    const flaky = { ...s.env, DB: { prepare: (sql) => { if (bad && /global_settings/.test(sql) && !/email_campaigns/.test(sql)) throw new Error("D1 is busy"); return real(sql); }, batch: (l) => s.d1.batch(l) } };
    await C.runCampaignQueue(flaky, { now: later(410) }).catch(() => {});
    ok("the database can't be read for a moment: the scheduled campaign stays scheduled, nothing is sent", (await s.camp(c2)).status === "scheduled" && s.sent.length === 250);
    bad = false; await C.runCampaignQueue(flaky, { now: later(470) });
    ok("…and goes the next time", s.sent.length === 350);
  }

  console.log("=== Scheduled with no address, and there is one much later ===");
  {
    const s = await site(3, ADDR), at = (id, min) => s.d1.q("UPDATE email_campaigns SET status = 'scheduled', scheduledAt = ? WHERE id = ?", later(min).toISOString(), id);   // as an older version left it
    const old = await s.make({ name: "Old" }), recent = await s.make({ name: "Recent" }), next = await s.make({ name: "Next" });
    setAddr(s.d1, ""); at(old, 10); at(recent, 2000); at(next, 9000);
    for (const m of [60, 120, 2100]) await s.run(m);
    ok("nothing goes, and each keeps its time", s.sent.length === 0 && (await s.camp(old)).scheduledAt === later(10).toISOString() && (await s.camp(old)).status === "scheduled" && s.issues().length === 1);
    setAddr(s.d1, ADDR); await s.run(2200); await s.run(2260);
    const o = await s.camp(old), r = await s.camp(recent), n = await s.camp(next);
    ok("the one a few hours late is sent; the one more than a day late waits for Go on, saying why", r.status === "sent" && s.sent.length === 3 && o.status === "scheduled" && o.held && o.heldWhy === "late" && !n.held && n.status === "scheduled");
    ok("…and the owner is told", s.issues().length === 2 && /passed while your business postal address was missing.*Go on/.test(s.issues()[1]));
    const g = await s.call({ action: "resumeCampaign", id: old });
    ok("Go on sends it there and then", g.http === 200 && !!g.campaign.startedAt && !g.campaign.held && s.sent.length === 6);
    // The desktop program, closed for a week with an address all along: as before, it sends when it opens.
    const late = await s.make({ name: "Late" }); at(late, 100); await s.run(12000);
    ok("late for another reason, with an address all along: sent as before", (await s.camp(late)).status !== "scheduled" && !(await s.camp(late)).held);
  }

  console.log("=== Go on, when its time has passed ===");
  {
    const s = await site(3, ADDR), hold = (id) => s.d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES (?, '{}')", "campaignHeld:" + id), due = async (extra) => { const id = await s.make(extra); s.d1.q("UPDATE email_campaigns SET status = 'scheduled', scheduledAt = '2026-01-01T00:00:00Z' WHERE id = ?", id); hold(id); return id; };
    const id = await due();
    ok("(it waits, for a restored backup)", (await s.camp(id)).heldWhy === "restored");
    const [a, b] = await Promise.all([1, 2].map(() => s.call({ action: "resumeCampaign", id })));
    ok("it starts sending now, as the window says; pressed twice, each person once", [a, b].every(x => x.http === 200) && s.sent.length === 3 && new Set(s.sent.map(m => m.to)).size === 3 && !!(await s.camp(id)).startedAt);
    const none = await due({ audience: { onlyTyped: true, extra: "" } }), x = await s.call({ action: "resumeCampaign", id: none });
    ok("when it can't start, it says why, and nothing goes", x.http === 409 && x.message.length > 10 && s.sent.length === 3);
    const id2 = await due(), key = s.env.RESEND_API_KEY; delete s.env.RESEND_API_KEY; const y = await s.call({ action: "resumeCampaign", id: id2 }); s.env.RESEND_API_KEY = key;
    ok("no email set up: refused, and still paused", y.http === 409 && /isn't set up/.test(y.message) && (await s.camp(id2)).held);
  }

  console.log("=== After a restored backup ===");
  const server = require("./desktop/server.js");
  {
    const s = await site(150, ADDR);
    const sending = await s.make({ name: "Sending" }), ready = await s.make({ name: "Ready" }), soon = await s.make({ name: "Soon" }), future = await s.make({ name: "Future" }), draft = await s.make({ name: "Draft" });
    await C.scheduleCampaign(s.env, sending, null, { now: NOW }); await s.run(1);   // 100 of 150 gone
    s.d1.q("UPDATE email_campaigns SET status = 'scheduled', startedAt = ?, updatedAt = ? WHERE id = ?", NOW.toISOString(), NOW.toISOString(), ready);
    await C.scheduleCampaign(s.env, soon, later(30).toISOString(), { now: NOW }); await C.scheduleCampaign(s.env, future, later(5000).toISOString(), { now: NOW });
    // A few that were on their way out when the backup was made.
    s.d1.q("UPDATE email_campaign_recipients SET status = 'sending', sentAt = ?, error = 'x/1/1/zz' WHERE campaignId = ? AND id IN (SELECT id FROM email_campaign_recipients WHERE status = 'queued' LIMIT 3)", NOW.toISOString(), sending);
    ok("no restore, nothing is held", await server.holdCampaigns(s.d1, {}) === 0 && !(await s.camp(sending)).held);
    s.sent.length = 0;
    const cfg = { restoredAt: "2026-11-27T16:00:00.000Z" }, logged = [];
    const n = await server.holdCampaigns(s.d1, cfg, (m) => logged.push(m));
    ok("the first start after a restore pauses the four that would go by themselves", n === 4 && /paused after the restore: 4/.test(logged.join()));
    ok("…and tells the owner", s.issues().some(x => /backup was restored/.test(x)) && s.d1.q("SELECT n FROM system_issues WHERE sample LIKE 'Paused%'")[0].n === 4);
    for (let i = 1; i < 6; i++) await s.run(60 * i);
    await s.run(6000); await s.call({ action: "runCampaignQueue", id: sending });
    ok("nothing goes out, however long: the timer, the page, or a time that comes", s.sent.length === 0 && (await s.camp(soon)).status === "scheduled" && (await s.camp(sending)).counts.sending === 3 && (await s.camp(sending)).counts.unsure === 0);
    const list = (await s.call({ action: "listCampaigns" })).campaigns;
    ok("the list says which are held; the draft isn't", list.filter(c => c.held).length === 4 && !list.find(c => c.id === draft).held && !("design" in list[0]));
    role = "production"; const no = await s.call({ action: "resumeCampaign", id: sending }); role = "admin";
    ok("going on takes the right to send", no.http === 403 && (await s.camp(sending)).held);
    setAddr(s.d1, "");
    ok("…and a postal address", (await s.call({ action: "resumeCampaign", id: sending })).http === 409 && (await s.camp(sending)).held);
    setAddr(s.d1, ADDR);
    const [r1, r2] = await Promise.all([s.call({ action: "resumeCampaign", id: sending }), s.call({ action: "resumeCampaign", id: sending })]);
    ok("Go on, pressed twice: both say it's going", r1.http === 200 && r2.http === 200 && !r1.campaign.held && !!r1.campaign.outlook);
    await s.run(6100);
    const c = await s.camp(sending);
    ok("it finishes with those not sent yet, once each; the three under way are said to be unsure", c.status === "sent" && s.sent.length === 47 && c.counts.unsure === 3 && c.counts.sent === 147);
    ok("the others still wait", (await s.camp(ready)).held && (await s.camp(soon)).held && (await s.camp(future)).held);
    const again = await server.holdCampaigns(s.d1, cfg);
    ok("a start that repeats the same restore's step doesn't pause again what was let go", again === 0);
    // Every other way out of the pause.
    const e = await s.call({ action: "saveCampaign", campaign: { ...(await s.camp(soon)), subject: "New" } });
    ok("Unschedule and edit: a draft, not held; scheduling it again sends it as usual", e.campaign.status === "draft" && !e.campaign.held && !s.d1.q("SELECT 1 FROM global_settings WHERE key = ?", "campaignHeld:" + soon).length);
    ok("Cancel ends it", (await s.call({ action: "cancelCampaign", id: ready })).campaign.status === "canceled" && !s.d1.q("SELECT 1 FROM global_settings WHERE key = ?", "campaignHeld:" + ready).length);
    ok("Delete too", (await s.call({ action: "deleteCampaign", id: future })).http === 200 && !s.d1.q("SELECT 1 FROM global_settings WHERE key LIKE 'campaignHeld:%'").length);
    ok("Go on for one that's sent, or isn't there, is refused", (await s.call({ action: "resumeCampaign", id: sending })).http === 409 && (await s.call({ action: "resumeCampaign", id: 999 })).http === 404);
    ok("the audit log has it once", s.d1.q("SELECT 1 FROM audit_log WHERE action = 'campaign.resumed'").length === 1);
    // Another restore holds again; a new schedule or Send now lets it go.
    await C.scheduleCampaign(s.env, soon, later(8000).toISOString(), { now: later(6200) });
    ok("a second restore pauses it again", await server.holdCampaigns(s.d1, { restoredAt: "2026-11-28T16:00:00.000Z" }) === 1 && (await s.camp(soon)).held);
    await C.scheduleCampaign(s.env, soon, later(8100).toISOString(), { now: later(6200) });
    ok("choosing a time for it lets it go", !(await s.camp(soon)).held);
    await server.holdCampaigns(s.d1, { restoredAt: "2026-11-29T16:00:00.000Z" }); s.sent.length = 0;
    await C.scheduleCampaign(s.env, soon, null, { now: later(6200) }); await s.run(6201);
    ok("Send now as well", s.sent.length === 100);
    let threw = ""; try { await server.holdCampaigns({ prepare: s.d1.prepare.bind(s.d1), batch: async () => { throw new Error("locked"); } }, { restoredAt: "x" }); } catch (x) { threw = x.message; }
    ok("when it can't be written the program doesn't start on that data (main.js puts the old data back)", threw === "locked");
  }

  console.log("=== A web backup made loadable ===");
  {
    const P = await import("file://" + path.join(__dirname, "scripts/prepare-restore.mjs"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odd-g4-")), file = (n) => path.join(dir, n);
    const sql = `CREATE TABLE global_settings (key TEXT PRIMARY KEY, value TEXT);\nCREATE TABLE IF NOT EXISTS "email_campaigns" (id INTEGER PRIMARY KEY, status TEXT);
      INSERT INTO "email_campaigns" VALUES(1,'draft');INSERT INTO "email_campaigns" VALUES(2,'scheduled');INSERT INTO "email_campaigns" VALUES(3,'sending');INSERT INTO "email_campaigns" VALUES(4,'sent');`;
    fs.writeFileSync(file("a.sql"), sql); await P.prepareRestore(file("a.sql"), file("a.out"));
    const d = await createD1(); d.execFile(fs.readFileSync(file("a.out"), "utf8"));
    ok("the campaigns scheduled and sending in it are paused", d.q("SELECT key FROM global_settings ORDER BY key").map(r => r.key).join() === "campaignHeld:2,campaignHeld:3" && JSON.parse(d.q("SELECT value FROM global_settings")[0].value).why === "restored");
    fs.writeFileSync(file("b.sql"), "CREATE TABLE global_settings (key TEXT PRIMARY KEY, value TEXT);"); await P.prepareRestore(file("b.sql"), file("b.out"));
    const old = await createD1(); old.execFile(fs.readFileSync(file("b.out"), "utf8"));
    ok("a backup from before campaigns existed still loads", old.q("SELECT count(*) AS n FROM global_settings")[0].n === 0);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("=== The campaign's page ===");
  {
    const dom = new JSDOM(`<div id="app"></div>`, { runScripts: "dangerously", url: "https://admin.example.com/", pretendToBeVisual: true });
    const w = dom.window, d = w.document, sent = [], toasts = [], asked = [];
    let campaign = null, send = true, fail = "";
    Object.assign(w, { adminOrgs: [], _currentAdminHash: "", showToast: (m) => toasts.push(m), adminDesktop_: () => true, adminTitle_: (x) => x, adminPageHead_: () => "", adminDate_: (x) => x, adminCan_: (f, l) => l !== "full" || send,
      escapeHtml: (x) => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"), adminSetHash: (h) => { w._currentAdminHash = h; }, askConfirm_: async (m) => { asked.push(m); return true; },
      adminApi_: async (b) => { sent.push(b.action); if (fail && b.action === fail) throw new Error("no"); if (b.action === "resumeCampaign") campaign = { ...campaign, held: false }; return { status: "ok", campaign, campaigns: [campaign] }; } });
    w.eval(read("public/campaign-render.js")); w.eval(read("public/admin-campaigns.js"));
    const app = d.getElementById("app"), text = () => app.textContent.replace(/\s+/g, " ");
    const camp = (o) => ({ id: 7, name: "Fall", subject: "Hello", theme: "plain", design: w.OddCampaignRender.starterDesign("plain", false), audience: {}, discount: { mode: "none" }, counts: { total: 10, sent: 4, failed: 0, queued: 6, skipped: 0, sending: 0 }, held: true, unsure: [], updatedAt: "2026-11-27", ...o });
    campaign = camp({ status: "sending", startedAt: NOW.toISOString() }); await w.renderCampaigns(app, "7");
    ok("a held one says Paused and why, with Go on and Stop sending", /Paused: a backup was restored\. .*may already have got this email/.test(text()) && !!d.getElementById("cmpResume") && !!d.getElementById("cmpCancel") && !d.getElementById("cmpSendingNote"));
    d.getElementById("cmpResume").click(); await new Promise(r => setTimeout(r, 30));
    ok("Go on asks first, then shows it sending", /not sent yet are sent/.test(asked[0]) && sent.includes("resumeCampaign") && !d.getElementById("cmpResume") && !!d.getElementById("cmpSendingNote") && sent.includes("runCampaignQueue"));
    campaign = camp({ status: "scheduled", scheduledAt: "2026-01-01T00:00:00Z" }); await w.renderCampaigns(app, "7");
    d.getElementById("cmpResume").click(); await new Promise(r => setTimeout(r, 30));
    ok("one whose time has passed: says it starts now", /may already have gone out/.test(text()) === false && /Its time has passed/.test(asked[1]));
    campaign = camp({ status: "scheduled", scheduledAt: "2999-01-01T00:00:00Z" }); fail = "resumeCampaign"; await w.renderCampaigns(app, "7");
    d.getElementById("cmpResume").click(); await new Promise(r => setTimeout(r, 30));
    ok("a refusal is shown and it stays paused", toasts.includes("no") && !!d.getElementById("cmpResume"));
    send = false; await w.renderCampaigns(app, "7");
    ok("a role that can't send sees why, without the button", /Paused/.test(text()) && !d.getElementById("cmpResume"));
    await w.renderCampaigns(app, null);
    ok("the list shows Paused", /Paused after a restored backup/.test(text()));
    campaign = camp({ status: "sending", held: false, startedAt: NOW.toISOString(), outlook: { paused: { why: "address" }, sentToday: 0 } }); await w.renderCampaigns(app, "7");
    ok("waiting for an address: says so, and where to add it", /postal address is missing.*Business profile/.test(d.getElementById("cmpSendingNote").textContent));
    campaign = camp({ status: "scheduled", held: false, scheduledAt: "2026-01-01T00:00:00Z", outlook: { paused: { why: "address" }, sentToday: 0 } }); await w.renderCampaigns(app, "7");
    ok("scheduled, with no address: it says it waits, and why", /^Waiting: your business postal address is missing/.test((d.getElementById("cmpNoAddress") || {}).textContent) && /Was to be sent/.test(text()));
    campaign = camp({ status: "scheduled", heldWhy: "late", scheduledAt: "2026-01-01T00:00:00Z" }); send = true; await w.renderCampaigns(app, "7");
    ok("long late: paused, saying why, not about a backup", /Paused: it was to be sent .*postal address was missing/.test(text()) && !/backup/.test(text()) && !!d.getElementById("cmpResume"));
    await w.renderCampaigns(app, null); ok("…on the list as well", /Paused: its time has passed/.test(text()));
    dom.window.close();
  }
  ok("the Business profile's field says what it's for", /Business postal address \(checks are mailed here\)/.test(read("public/admin.js")) && /campaigns can't be sent without it/.test(read("public/admin.js")));
  process.exit(process.exitCode || 0);
})().catch((e) => { console.log(e); process.exit(1); });
