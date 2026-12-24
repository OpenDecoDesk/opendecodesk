const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");

// Campaign emails that were on their way out when a run was cut off, and an email service that says no
// (functions/_lib/campaigns.js runCampaignQueue, email.js campaignMailer). Emails taken but never settled used to stay
// "sending" for good. Through Resend they are asked for again with the same key, which it sends only once; through any
// other service they are never sent again and the campaign says who may have missed out. A sending limit puts people back
// in the queue instead of failing them. The real modules on sql.js; Resend is a stand-in that keeps keys as it does.
const read = (f) => fs.readFileSync(__dirname + "/" + f, "utf8");

(async () => {
  const C = await import("./functions/_lib/campaigns.js");
  const R = globalThis.OddCampaignRender;
  const NOW = new Date("2026-11-27T15:00:00Z"), later = (min) => new Date(NOW.getTime() + min * 60000);
  console.error = () => {};
  const inbox = [], keys = new Map(), calls = [];
  let answer = null;    // (url, body, key) => a Response, or "sent-then-lost" (it went, but no answer came), or null
  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  globalThis.fetch = async (url, init) => {
    const u = String(url), body = JSON.parse(init.body), key = init.headers["Idempotency-Key"] || "";
    calls.push({ u, n: [].concat(body).length, key });
    const a = answer ? answer(u, body, key) : null;
    if (a && a !== "sent-then-lost") return a;
    if (/resend/.test(u)) {
      if (key && keys.has(key)) {
        return keys.get(key) === init.body ? reply(200, { id: "again", data: [] }) : reply(409, { name: "invalid_idempotent_request", message: "The key was used with other contents" });
      }
      if (key) keys.set(key, init.body);
      for (const m of [].concat(body)) inbox.push(m.to[0]);
    } else inbox.push(body.to);
    if (a) throw new Error("the connection was lost");
    return /resend/.test(u) ? reply(200, Array.isArray(body) ? { data: body.map((x, i) => ({ id: "m" + i })) } : { id: "m" }) : reply(200, { success: true, result: { permanent_bounces: [] } });
  };
  const RESEND = { RESEND_API_KEY: "re_test" }, CLOUDFLARE = { CF_EMAIL_API_TOKEN: "t", CF_ACCOUNT_ID: "a" };
  const site = async (n, provider) => {
    inbox.length = 0; calls.length = 0; keys.clear(); answer = null;
    const d1 = await createD1();
    d1._raw.exec(read("schema.sql"));
    d1._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('business', '{"mailingAddress":"12 Example Street, Springfield, NY 10001"}')`);   // campaigns need one
    const env = { DB: d1, ROOT_DOMAIN: "shop.example", SIGNING_SECRET: "test-secret-0123456789", ...provider };
    const list = Array.from({ length: n }, (_, i) => `p${i}@example.com`);
    const id = (await C.saveCampaign(d1, { name: "Fall", subject: "Hi", design: R.starterDesign("plain", false), audience: { onlyTyped: true, extra: list.join(" ") } })).campaign.id;
    await C.scheduleCampaign(env, id, null, { now: NOW });
    return { d1, env, id, camp: () => C.getCampaign(d1, id), run: (min, o = {}) => C.runCampaignQueue(o.env || env, { now: later(min), ...o }),
      issues: (kind) => d1.q("SELECT sample FROM system_issues WHERE kind = ?", kind).map(r => r.sample) };
  };
  // The same database, ending the run (every later statement fails) at the first statement that matches.
  const cutAt = (s, re) => { let dead = false; return { ...s.env, DB: { prepare: (q) => { if (dead || re.test(q)) { dead = true; throw new Error("the run is over"); } return s.d1.prepare(q); }, batch: (l) => s.d1.batch(l) } }; };
  const attempt = async (f) => { try { return await f(); } catch (e) { return { threw: e.message }; } };
  const SETTLE = /UPDATE email_campaign_recipients AS r SET\s+status = CASE/;

  console.log("=== Resend: 50 in one request, asked again with the same key ===");
  {
    const s = await site(60, RESEND);
    await attempt(() => s.run(0, { env: cutAt(s, SETTLE) }));
    let c = await s.camp();
    ok("50 went in one request, then the run ended before it was written down", calls.length === 1 && calls[0].n === 50 && inbox.length === 50 && c.counts.sending === 50 && c.status === "sending");
    await C.setMarketingChoice(s.d1, "p55@example.com", false, "unsubscribe");
    const r = await s.run(1);
    c = await s.camp();
    ok("a minute later those 50 are left alone; the other 10 go (one unsubscribed), and it isn't marked sent", r.sent === 9 && c.counts.skipped === 1 && c.status === "sending" && c.counts.sending === 50);
    const r2 = await s.run(60);
    c = await s.camp();
    ok("an hour later they're asked for with the same key: nobody gets it twice, and now it's sent", calls[2].key === calls[0].key && !!calls[0].key && r2.sent === 50 && inbox.length === 59 && new Set(inbox).size === 59 && c.status === "sent" && c.counts.sent === 59);
    ok("nothing is unsure and nothing is reported", c.counts.unsure === 0 && s.issues("campaign_failed").length === 0);
  }
  {
    const s = await site(10, RESEND);
    answer = () => "sent-then-lost";
    const r = await s.run(0);
    ok("no answer from Resend: neither sent nor failed yet", r.sent === 0 && r.failed === 0 && (await s.camp()).counts.sending === 10);
    answer = null;
    await C.setMarketingChoice(s.d1, "p2@example.com", false, "unsubscribe");
    await s.run(60);
    const c = await s.camp();
    ok("asked again after someone unsubscribed: they're left out, and Resend saying the key was used counts the rest as sent", c.status === "sent" && c.counts.sent === 9 && c.counts.skipped === 1 && inbox.length === 10);
  }
  {
    const s = await site(10, RESEND);
    answer = () => reply(503, { name: "service_unavailable", message: "Try later" });
    await s.run(0);
    answer = () => reply(429, { name: "rate_limit_exceeded", message: "Too many requests" });
    await s.run(60);
    const key = calls[0].key;
    ok("told to slow down while asking again: they keep their key (they may have gone the first time)", s.d1.q("SELECT count(*) AS n FROM email_campaign_recipients WHERE status = 'sending' AND error = ?", key)[0].n === 10);
    answer = null;
    await s.run(120);
    ok("…and go with it later", calls[2].key === key && inbox.length === 10 && (await s.camp()).status === "sent");
  }
  {
    const s = await site(10, RESEND);
    answer = () => "sent-then-lost";
    await s.run(0);
    answer = null;
    await s.run(24 * 60);
    const c = await s.camp();
    ok("a day later Resend has forgotten the key: not sent again, and shown as unsure", inbox.length === 10 && c.counts.unsure === 10 && c.unsure.length === 10 && c.status === "sent");
  }

  console.log("=== Other services: never sent twice, and said ===");
  {
    const s = await site(12, CLOUDFLARE);
    await attempt(() => s.run(0, { env: cutAt(s, SETTLE) }));
    ok("at most five are taken at a time", inbox.length === 5 && (await s.camp()).counts.sending === 5);
    const r = await s.run(60);
    const c = await s.camp();
    ok("later the other seven go, and the five aren't sent again", r.sent === 7 && inbox.length === 12 && new Set(inbox).size === 12);
    ok("the campaign is done and says who may have missed it", c.status === "sent" && c.counts.sent === 7 && c.counts.unsure === 5 && c.unsure.join() === inbox.slice(0, 5).join());
    ok("the roll-up hears about it once", s.issues("campaign_failed").length === 1 && /cut off for 5 people/.test(s.issues("campaign_failed")[0]) && s.issues("email_failed").length === 0);
    ok("one left “sending” by an earlier version (no time on it) is handled the same way", (s.d1._raw.run("UPDATE email_campaign_recipients SET status = 'sending', sentAt = NULL, error = '' WHERE id = 6"), (await s.run(61)).unsure === 1));
  }
  {
    const s = await site(3, CLOUDFLARE);
    answer = (u, b) => b.to === "p1@example.com" ? reply(200, { success: true, result: { permanent_bounces: ["p1@example.com"] } }) : b.to === "p2@example.com" ? "sent-then-lost" : null;
    const r = await s.run(0), c = await s.camp();
    ok("a bounce fails; no answer is unsure; the rest are sent", r.sent === 1 && r.failed === 2 && r.unsure === 1 && c.counts.failed === 2 && c.unsure.join() === "p2@example.com" && s.issues("email_failed").length === 1);
  }
  {
    // The run thought to be cut off finishes after all.
    const s = await site(1, CLOUDFLARE);
    let other = null;
    answer = () => { if (!other) { other = true; s.d1._raw.run("UPDATE email_campaign_recipients SET status = 'failed', error = ?", [C.UNSURE_SEND]); } return null; };
    await s.run(0);
    ok("a slow run that did send puts “unsure” right", (await s.camp()).counts.sent === 1 && (await s.camp()).counts.unsure === 0);
  }

  console.log("=== A limit, or a key that's refused ===");
  {
    const s = await site(60, RESEND);
    answer = () => reply(429, { name: "daily_quota_exceeded", message: "You have reached your daily email sending quota." });
    const r = await s.run(0);
    let c = await s.camp();
    ok("the daily limit: nobody is failed, everyone waits, and it stops asking", r.paused === "day" && r.failed === 0 && c.counts.queued === 60 && calls.length === 1);
    await s.run(1); await s.run(2, { page: true });
    ok("the open page doesn't keep asking", calls.length === 1);
    let o = await C.campaignOutlook(s.env, c, later(2));
    ok("the campaign says it's waiting for the day's limit", o.paused.why === "day" && o.finishAt === null);
    answer = null;
    await s.run(60);
    c = await s.camp();
    ok("the next hour it carries on and forgets the wait", c.status === "sent" && inbox.length === 60 && s.d1.q("SELECT count(*) AS n FROM global_settings WHERE key = 'campaignPause'")[0].n === 0);
    ok("a day's limit isn't reported as a problem", s.issues("campaign_failed").length === 0);
  }
  {
    const s = await site(60, RESEND);
    answer = () => reply(401, { name: "validation_error", message: "API key is invalid" });
    await s.run(0); await s.run(60); await s.run(120);
    ok("a refused key: everyone waits, tried once an hour, reported once", (await s.camp()).counts.queued === 60 && calls.length === 3 && s.issues("campaign_failed").length === 1 && /API key is invalid/.test(s.issues("campaign_failed")[0]));
    await C.cancelCampaign(s.d1, s.id);
    ok("it can still be stopped", (await s.camp()).status === "canceled" && (await s.camp()).counts.skipped === 60);
  }
  {
    const s = await site(12, CLOUDFLARE);
    answer = (u, b) => b.to === "p2@example.com" ? (s.d1._raw.run("UPDATE email_campaigns SET status = 'canceled'"), s.d1._raw.run("UPDATE email_campaign_recipients SET status = 'skipped' WHERE status = 'queued'"), reply(429, { success: false, errors: [{ code: 10004, message: "email.sending.error.throttled" }] })) : null;
    const r = await s.run(0), c = await s.camp();
    ok("told to slow down just as it's canceled: the ones put back are skipped, not left waiting", r.paused === "soon" && inbox.length === 2 && c.counts.queued === 0 && c.counts.sending === 0 && c.counts.skipped === 10);
  }
  {
    const s = await site(30, { EMAIL: { send: async () => { throw Object.assign(new Error("daily limit"), { code: "E_DAILY_LIMIT_EXCEEDED" }); } } });
    ok("Cloudflare's binding naming its daily limit: everyone waits", (await s.run(0)).paused === "day" && (await s.camp()).counts.queued === 30);
  }

  console.log("=== One address Resend won't take ===");
  {
    const s = await site(60, RESEND);
    const bad = (b) => [].concat(b).some(m => m.to[0] === "p7@example.com");
    answer = (u, b) => bad(b) ? reply(422, { name: "validation_error", message: "Invalid `to` field." }) : null;
    const r = await s.run(0);
    ok("it holds up the 50 it was with, so the first 20 of those go one at a time and only it fails", r.sent === 19 && r.failed === 1 && calls.length === 21 && calls.slice(1).every(c => c.n === 1 && /\/\d+$/.test(c.key)));
    await s.run(60);
    const c = await s.camp();
    ok("the rest go together the next time", calls.length === 22 && c.status === "sent" && c.counts.sent === 59 && c.counts.failed === 1 && inbox.length === 59);
  }
  {
    const s = await site(3, RESEND);
    s.d1._raw.run("UPDATE email_campaigns SET theme = 'plain', designJson = '{\"html\":\"<p>Hi</p>\"}'");
    const real = R.render; let n = 0;
    R.render = (...a) => { if (++n === 2) throw new Error("can't draw it"); return real(...a); };
    const r = await s.run(0);
    R.render = real;
    ok("an email that can't be made fails alone", r.sent === 2 && r.failed === 1);
  }
  ok("with no email set up nothing is started or sent", (await C.runCampaignQueue({ DB: await createD1() })).noEmail === true);
  ok("before the campaign tables exist, a run does nothing", (await C.runCampaignQueue({ DB: await createD1(), ...RESEND })).sent === 0);
})().catch((e) => { console.log(e); process.exitCode = 1; });
