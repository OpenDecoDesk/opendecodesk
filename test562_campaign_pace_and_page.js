const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { JSDOM } = require("jsdom");

// How fast a campaign goes and what its page says about it: functions/_lib/campaigns.js campaignPace and campaignOutlook
// (the finish time comes from what a run really sends, on the hours that send), and public/admin-campaigns.js.
const read = (f) => fs.readFileSync(__dirname + "/" + f, "utf8");

(async () => {
  const C = await import("./functions/_lib/campaigns.js");
  const NOW = new Date("2026-11-27T15:20:00Z");
  const calls = [];
  globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); calls.push([].concat(b).length); return new Response(JSON.stringify(Array.isArray(b) ? { data: b.map(() => ({ id: "x" })) } : { success: true, result: {} }), { status: 200 }); };
  const RESEND = { RESEND_API_KEY: "re_test" }, CLOUDFLARE = { CF_EMAIL_API_TOKEN: "t", CF_ACCOUNT_ID: "a" };
  const site = async (n, env) => {
    const d1 = await createD1();
    d1._raw.exec(read("schema.sql"));
    d1._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('business', '{"mailingAddress":"12 Example Street, Springfield, NY 10001"}')`);   // campaigns need one
    d1._raw.run("INSERT INTO email_campaigns (id, name, subject, status, startedAt, createdAt, updatedAt) VALUES (1, 'Fall', 'Hi', 'sending', ?, 't', 't')", [NOW.toISOString()]);
    d1._raw.run("WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?) INSERT INTO email_campaign_recipients (campaignId, email, status) SELECT 1, 'p' || i || '@example.com', 'queued' FROM k", [n]);
    return { d1, env: { DB: d1, ROOT_DOMAIN: "shop.example", SIGNING_SECRET: "test-secret-0123456789", ...env } };
  };

  console.log("=== How many a run sends ===");
  const pace = (e, via) => C.campaignPace(e, via);
  ok("an hour: 100 through Resend, 40 through Cloudflare, 20 through a mailbox", pace({}, "resend").perRun === 100 && pace({}, "cloudflare").perRun === 40 && pace({}, "smtp").perRun === 20 && pace({}, "resend").everyMinutes === 60);
  ok("more only when WORKERS_PLAN says paid", pace({ WORKERS_PLAN: "paid" }, "resend").perRun === 500 && pace({ WORKERS_PLAN: "paid" }, "cloudflare").perRun === 200 && pace({ WORKERS_PLAN: "maybe" }, "resend").perRun === 100);
  ok("the desktop program: 20 a minute", pace({ EDITION: "desktop" }, "mailbox").perRun === 20 && pace({ EDITION: "desktop" }, "mailbox").everyMinutes === 1);
  {
    const s = await site(1000, RESEND);
    const r = await C.runCampaignQueue(s.env, { now: NOW });
    ok("1,000 people through Resend: a run really sends 100, in two requests", r.sent === 100 && calls.join() === "50,50");
    calls.length = 0;
    ok("the open page asks for 50 at a time", (await C.runCampaignQueue(s.env, { now: NOW, page: true })).sent === 50 && calls.join() === "50");
    const paid = await site(1000, { ...RESEND, WORKERS_PLAN: "paid" });
    ok("on the paid plan, 500", (await C.runCampaignQueue(paid.env, { now: NOW })).sent === 500);
    const cf = await site(100, CLOUDFLARE);
    ok("through Cloudflare, 40", (await C.runCampaignQueue(cf.env, { now: NOW })).sent === 40);
  }

  console.log("=== When it should finish ===");
  {
    const s = await site(1000, RESEND);
    const look = async (env = s.env, at = NOW) => C.campaignOutlook(env, await C.getCampaign(s.d1, 1), at);
    let o = await look();
    ok("1,000 at 100 an hour from 15:20: the tenth run, at 1:00", o.finishAt === "2026-11-28T01:00:00.000Z" && o.pageFaster === true && o.resendDays === 10);
    // The same thing done for real: hourly runs of the Worker's queue until it's sent.
    let t = Date.parse("2026-11-27T15:00:00Z"), c;
    do { t += 3600000; await C.runCampaignQueue(s.env, { now: new Date(t) }); c = await C.getCampaign(s.d1, 1); } while (c.status === "sending");
    ok("…and hourly runs do finish then", new Date(t).toISOString() === o.finishAt && c.counts.sent === 1000);
    ok("nothing to say once it's sent", await look() === null);
    const n = await site(1000, RESEND);
    const night = await C.campaignOutlook(n.env, await C.getCampaign(n.d1, 1), new Date("2026-11-27T23:20:00Z"));
    ok("overnight, the housekeeping's and the roll-up's hours are left out", night.finishAt === "2026-11-28T11:00:00.000Z");
    const d = await C.campaignOutlook({ DB: n.d1, EDITION: "desktop", DESKTOP_EMAIL: "on", MAILER: { fetch: async () => new Response("{}") } }, await C.getCampaign(n.d1, 1), NOW);
    ok("the desktop program: 50 minutes", d.everyMinutes === 1 && d.finishAt === new Date(NOW.getTime() + 50 * 60000).toISOString());
    ok("with no email set up there's no guess", await C.campaignOutlook({ DB: n.d1 }, await C.getCampaign(n.d1, 1), NOW) === null);
  }

  console.log("=== The campaign's page ===");
  {
    const src = read("public/admin-campaigns.js");
    const dom = new JSDOM(`<div id="app"></div>`, { runScripts: "dangerously", url: "https://admin.example.com/", pretendToBeVisual: true });
    const w = dom.window, d = w.document, asked = [], sent = [];
    let campaign = null, edit = true;
    Object.assign(w, { adminOrgs: [], _currentAdminHash: "", showToast: () => {}, adminDesktop_: () => false, adminTitle_: (s) => s, adminPageHead_: () => "", adminCan_: () => edit,
      escapeHtml: (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
      adminSetHash: (h) => { w._currentAdminHash = h; }, askConfirm_: async (m) => { asked.push(m); return false; },
      adminApi_: async (b) => { sent.push(b.action); return { status: "ok", campaign, campaigns: [campaign] }; } });
    w.eval(read("public/campaign-render.js"));
    w.eval(src);
    const counts = (o) => ({ total: 0, sent: 0, failed: 0, queued: 0, skipped: 0, sending: 0, unsure: 0, ...o });
    const camp = (o) => ({ id: 7, name: "Fall", subject: "Hello", preheader: "", theme: "plain", design: w.OddCampaignRender.starterDesign("plain", false), audience: {}, discount: { mode: "none" }, startedAt: NOW.toISOString(), updatedAt: NOW.toISOString(), unsure: [], ...o });
    const app = d.getElementById("app"), text = (id) => { const e = d.getElementById(id); return e ? e.textContent.replace(/\s+/g, " ").trim() : ""; };
    const show = async (o) => { campaign = camp(o); await w.renderCampaigns(app, "7"); };
    const outlook = (o) => ({ perRun: 100, everyMinutes: 60, pageFaster: true, paused: null, finishAt: "2026-11-28T01:00:00.000Z", sentToday: 0, resendDays: 0, ...o });
    const going = counts({ total: 1000, sent: 300, queued: 650, sending: 50 });

    await show({ status: "sending", counts: going, outlook: outlook({ resendDays: 7 }) });
    ok("sending: when it finishes with the page closed, the rate, and that the open page is faster", /With this page closed it should finish around .+\(up to 100 emails an hour\)/.test(text("cmpSendingNote")) && /Keeping this page open is faster\./.test(text("cmpSendingNote")));
    ok("…and what Resend's free plan means for it", /On Resend's free plan \(100 emails a day\) it takes about 7 days either way\./.test(text("cmpSendingNote")));
    edit = false;
    await show({ status: "sending", counts: going, outlook: outlook() });
    ok("someone who can only look isn't told that (their page sends nothing)", !/faster/.test(text("cmpSendingNote")) && /should finish/.test(text("cmpSendingNote")));
    edit = true;
    await show({ status: "sending", counts: going, outlook: outlook({ finishAt: null, sentToday: 100, paused: { why: "day", until: "x" } }) });
    ok("the day's limit: it's waiting, and about how long", /limit for today is reached/.test(text("cmpSendingNote")) && /At the 100 sent in the last day, that takes about 7 more days\./.test(text("cmpSendingNote")) && !/faster/.test(text("cmpSendingNote")));
    await show({ status: "sending", counts: going, outlook: outlook({ finishAt: null, paused: { why: "month", until: "x" } }) });
    const month = text("cmpSendingNote");
    await show({ status: "sending", counts: going, outlook: outlook({ finishAt: null, paused: { why: "refused", until: "x" } }) });
    ok("the month's limit, and a service that refuses: each says what to do", /limit for the month/.test(month) && /Check the email settings/.test(text("cmpSendingNote")));
    await show({ status: "sending", counts: going });
    ok("an answer without the finish time (an older server): the plain sentence", text("cmpSendingNote") === "Sending a few at a time. You can leave this page; it carries on.");
    w.adminDesktop_ = () => true;
    await show({ status: "sending", counts: going, outlook: outlook({ perRun: 20, everyMinutes: 1 }) });
    ok("the desktop program: while it is open, 20 a minute", /while the program is open/.test(text("cmpSendingNote")) && /It should finish around .+\(up to 20 emails a minute\)/.test(text("cmpSendingNote")));
    w.adminDesktop_ = () => false;

    await show({ status: "scheduled", scheduledAt: null, preparing: true, counts: counts({ total: 500, queued: 500 }), outlook: outlook({ finishAt: null }) });
    ok("getting ready: said so, with Stop sending and no Unschedule or Delete", /Getting ready/.test(app.textContent) && /Getting the list of people ready/.test(text("cmpSendingNote")) && text("cmpCancel") === "Stop sending" && !d.getElementById("cmpUnschedule") && !d.getElementById("cmpDelete"));
    d.getElementById("cmpCancel").click();
    await new Promise(r => setTimeout(r, 10));
    ok("…stopping it asks the right question", asked[0] === "Stop sending this campaign? The emails not sent yet won't go.");
    sent.length = 0;
    campaign = camp({ status: "sending", counts: going, outlook: outlook() });
    await new Promise(r => setTimeout(r, 1700));
    ok("…and the open page keeps it going, then shows it sending", sent.length > 0 && sent.every(a => a === "runCampaignQueue") && /300 sent/.test(app.textContent));

    await show({ status: "sent", counts: counts({ total: 20, sent: 18, failed: 2, unsure: 2 }), unsure: ["a@example.com", "b<x>@example.com"] });
    ok("people who may have missed it are named, with why they weren't emailed again", /cut off for 2 people/.test(text("cmpUnsure")) && /emailing anyone twice/.test(text("cmpUnsure")) && /a@example\.com, b<x>@example\.com$/.test(text("cmpUnsure")));
    campaign = camp({ status: "scheduled", scheduledAt: null, preparing: true, counts: counts({}) });
    await w.renderCampaigns(app);
    await new Promise(r => setTimeout(r, 20));
    ok("the list says Getting ready too", /Getting the list ready/.test(app.textContent));
    process.exit(process.exitCode || 0);
  }
})().catch((e) => { console.log(e); process.exitCode = 1; });
