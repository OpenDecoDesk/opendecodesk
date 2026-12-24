const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");

// Starting an email campaign that is cut off partway (functions/_lib/campaigns.js startCampaign_). A campaign used to
// become "sending" before its list of people was written, and any run that found nobody waiting marked it sent. Now it
// is "getting ready" (still 'scheduled', with startedAt set) until the whole list is there, and a start that was cut off
// is carried on by a later run without doubling anyone or their code. The real modules on sql.js; invented people only.
const read = (f) => fs.readFileSync(__dirname + "/" + f, "utf8");

(async () => {
  const db = await import("./functions/_lib/db.js");
  const C = await import("./functions/_lib/campaigns.js");
  const R = globalThis.OddCampaignRender;
  const NOW = new Date("2026-11-27T15:00:00Z"), later = (min) => new Date(NOW.getTime() + min * 60000);
  console.error = () => {};

  // A site with `n` customers, sending through Resend (a stand-in that takes everything). `cut(re)` makes the database
  // fail for good at the first statement matching `re`, as a run stopped there would; `mend()` brings it back.
  const site = async (n = 1200) => {
    const d1 = await createD1();
    d1._raw.exec(read("schema.sql"));
    d1._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('business', '{"mailingAddress":"12 Example Street, Springfield, NY 10001"}')`);   // campaigns need one
    for (let i = 0; i < n; i++) d1._raw.run("INSERT INTO customers (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, 't0', 't0')", [i + 1, "Person " + i, `p${String(i).padStart(4, "0")}@example.com`]);
    let re = null, skip = 0, dead = false;
    const check = (sql) => { if (dead) throw new Error("the run is over"); if (re && re.test(sql) && skip-- <= 0) { dead = true; throw new Error("the run is over"); } };
    const DB = { prepare: (sql) => { check(sql); return d1.prepare(sql); }, batch: (l) => { for (const s of l) check(s._sql); return d1.batch(l); } };
    const sent = [];
    globalThis.fetch = async (url, init) => {
      const b = JSON.parse(init.body);
      for (const m of [].concat(b)) sent.push(m.to[0]);
      return new Response(JSON.stringify(Array.isArray(b) ? { data: b.map(() => ({ id: "x" })) } : { id: "x" }), { status: 200 });
    };
    const env = { DB, RESEND_API_KEY: "re_test", ROOT_DOMAIN: "shop.example", SIGNING_SECRET: "test-secret-0123456789" };
    const make = async (extra = {}) => (await C.saveCampaign(d1, { name: "Fall", subject: "Hi", design: R.starterDesign("plain", true), audience: {}, ...extra })).campaign.id;
    return { d1, env, sent, make, cut: (x, after = 0) => { re = x; skip = after; }, mend: () => { re = null; dead = false; },
      rows: (id) => d1.q("SELECT email, code, status FROM email_campaign_recipients WHERE campaignId = ?", id),
      camp: (id) => C.getCampaign(d1, id) };
  };
  const attempt = async (f) => { try { return await f(); } catch (e) { return { threw: e.message }; } };
  const drain = async (s, from) => { for (let i = 0; i < 40; i++) await C.runCampaignQueue(s.env, { now: later(from + i * 60) }); };

  console.log("=== A start cut off while the list is being written ===");
  {
    const s = await site(1200), id = await s.make();
    s.cut(/INSERT OR IGNORE INTO email_campaign_recipients/, 1);   // the first 1,000 are written, then the run ends
    await attempt(() => C.scheduleCampaign(s.env, id, null, { now: NOW }));
    s.mend();
    let c = await s.camp(id);
    ok("part of the list is there and the campaign says it's getting ready, not sending", s.rows(id).length === 1000 && c.preparing === true && c.status === "scheduled");
    const soon = await C.runCampaignQueue(s.env, { now: later(1) });
    ok("a run a minute later leaves it alone (the first may still be at it), and sends nothing", soon.started === 0 && s.sent.length === 0 && (await s.camp(id)).preparing);
    ok("it can't be changed, sent again or deleted meanwhile", /can't change/.test((await C.saveCampaign(s.d1, { id, subject: "x" })).error || "") &&
      /already/.test((await C.scheduleCampaign(s.env, id, null, { now: later(1) })).error || "") && !!(await C.deleteCampaign(s.d1, id)).error);
    const r = await C.runCampaignQueue(s.env, { now: later(60) });
    c = await s.camp(id);
    ok("the next hour's run writes the rest and starts sending", r.started === 1 && c.status === "sending" && s.rows(id).length === 1200 && r.sent === 100);
    await drain(s, 120);
    c = await s.camp(id);
    ok("everyone got it, once, and only then is it marked sent", c.status === "sent" && c.counts.sent === 1200 && s.sent.length === 1200 && new Set(s.sent).size === 1200);
  }

  console.log("=== Cut off before anyone was written down ===");
  {
    const s = await site(30), id = await s.make();
    s.cut(/INSERT OR IGNORE INTO email_campaign_recipients/);
    await attempt(() => C.scheduleCampaign(s.env, id, null, { now: NOW }));
    s.mend();
    ok("nobody is on the list yet, and it isn't marked sent", s.rows(id).length === 0 && (await C.runCampaignQueue(s.env, { now: later(2) })).finished === 0 && (await s.camp(id)).preparing);
    await C.runCampaignQueue(s.env, { now: later(60) });
    ok("the next hour it goes to all 30", (await s.camp(id)).status === "sent" && s.sent.length === 30);
    // As an earlier version left it: 'sending' with no one on the list.
    const old = await s.make();
    s.d1._raw.run("UPDATE email_campaigns SET status = 'sending', startedAt = ?, updatedAt = ? WHERE id = ?", [NOW.toISOString(), NOW.toISOString(), old]);
    const a = await C.runCampaignQueue(s.env, { now: later(120) });
    ok("one an earlier version left “sending” with an empty list is got ready again, not called sent", a.finished === 0 && (await s.camp(old)).preparing);
    await C.runCampaignQueue(s.env, { now: later(180) });
    ok("…and then goes to everyone", (await s.camp(old)).status === "sent" && s.sent.length === 60);
  }

  console.log("=== A code for each person ===");
  {
    const s = await site(1200), unique = { discount: { mode: "unique", kind: "percent", percent: 10, prefix: "FALL-" } }, id = await s.make(unique);
    s.cut(/SET code = json_extract/, 2);   // (each is looked at twice: made, then sent in a batch) the second 500 codes are made, but not yet put on the list
    await attempt(() => C.scheduleCampaign(s.env, id, null, { now: NOW }));
    s.mend();
    ok("cut off with 1,000 codes made and 500 on the list", s.d1.q("SELECT count(*) AS n FROM discount_codes")[0].n === 1000 && s.rows(id).filter(r => r.code).length === 500);
    await C.runCampaignQueue(s.env, { now: later(60) });
    const rows = s.rows(id);
    ok("carried on: a code each, none made twice", rows.length === 1200 && new Set(rows.map(r => r.code)).size === 1200 && rows.every(r => /^FALL-/.test(r.code)) &&
      s.d1.q("SELECT count(*) AS n FROM discount_codes")[0].n === 1200);
    ok("each code is the person's own", s.d1.q("SELECT count(*) AS n FROM email_campaign_recipients r JOIN discount_codes d ON d.code = r.code AND d.email = r.email")[0].n === 1200);

    const bad = await s.make({ discount: { mode: "unique", kind: "percent", percent: 10, orgId: "gone" } });
    const e = await C.scheduleCampaign(s.env, bad, null, { now: later(61) });
    ok("codes that can't be made: a draft again with an empty list, and why", /The codes weren't made/.test(e.error || "") && (await s.camp(bad)).status === "draft" && !(await s.camp(bad)).startedAt && s.rows(bad).length === 0);
  }
  {
    const s = await site(1200), id = await s.make({ discount: { mode: "unique", kind: "amount", amount: 5 } });
    const few = { ...s.env, DB: db.runDatabase(s.env.DB, { max: 16 }) };   // room for some of the codes only
    const r = await C.scheduleCampaign(few, id, null, { now: NOW });
    ok("a run with few queries left stops in time, still getting ready", r.campaign.preparing && [500, 1000].includes(s.rows(id).filter(x => x.code).length));
    const next = await C.runCampaignQueue(s.env, { now: later(1) });
    ok("…and the next run carries on at once", next.started === 1 && s.rows(id).every(x => x.code));
  }

  console.log("=== Things that change in between ===");
  {
    const s = await site(40), id = await s.make();
    s.cut(/SET status = 'sending', updatedAt/);
    await attempt(() => C.scheduleCampaign(s.env, id, null, { now: NOW }));
    s.mend();
    await C.setMarketingChoice(s.d1, "p0003@example.com", false, "unsubscribe");
    await C.runCampaignQueue(s.env, { now: later(60) });
    const c = await s.camp(id);
    ok("someone who unsubscribed while it was cut off isn't emailed", c.status === "sent" && c.counts.sent === 39 && c.counts.skipped === 1 && !s.sent.includes("p0003@example.com"));

    const id2 = await s.make({ audience: { onlyTyped: true, extra: "a@example.com b@example.com" } });
    s.cut(/SET status = 'sending', updatedAt/);
    await attempt(() => C.scheduleCampaign(s.env, id2, null, { now: later(61) }));
    s.mend();
    for (const e of ["a@example.com", "b@example.com"]) await C.setMarketingChoice(s.d1, e, false, "reply");
    await C.runCampaignQueue(s.env, { now: later(120) });
    ok("everyone on it unsubscribed: all skipped, and it's done", (await s.camp(id2)).counts.skipped === 2 && (await s.camp(id2)).status === "sent");

    const id3 = await s.make();
    s.cut(/SET status = 'sending', updatedAt/);
    await attempt(() => C.scheduleCampaign(s.env, id3, null, { now: later(121) }));
    s.mend();
    const n = s.sent.length, stop = await C.cancelCampaign(s.d1, id3);
    await C.runCampaignQueue(s.env, { now: later(180) });
    ok("canceled while getting ready: nobody is emailed", stop.campaign.status === "canceled" && s.sent.length === n && (await s.camp(id3)).counts.skipped === 39 && (await s.camp(id3)).status === "canceled");

    const id4 = await s.make({ audience: { onlyTyped: true, extra: "c@example.com" } });
    s.cut(/INSERT OR IGNORE INTO email_campaign_recipients/);
    await attempt(() => C.scheduleCampaign(s.env, id4, null, { now: later(181) }));
    s.mend();
    await C.setMarketingChoice(s.d1, "c@example.com", false, "reply");
    await C.runCampaignQueue(s.env, { now: later(240) });
    ok("nobody left to write down: back to a draft, and the roll-up says why", (await s.camp(id4)).status === "draft" && !(await s.camp(id4)).startedAt &&
      s.d1.q("SELECT count(*) AS n FROM system_issues WHERE kind = 'campaign_failed' AND sample LIKE '%No one matches%'")[0].n === 1);
  }
  {
    // Canceled by someone else at the very moment the list is complete.
    const s = await site(5), id = await s.make();
    const DB = { prepare: (sql) => { if (/SET status = 'sending', updatedAt/.test(sql)) s.d1._raw.run("UPDATE email_campaigns SET status = 'canceled' WHERE id = ?", [id]); return s.d1.prepare(sql); }, batch: (l) => s.d1.batch(l) };
    s.d1._raw.run("UPDATE email_campaigns SET status = 'scheduled', scheduledAt = ? WHERE id = ?", [NOW.toISOString(), id]);
    const r = await C.runCampaignQueue({ ...s.env, DB }, { now: later(1) });
    ok("canceled just as the list is complete: it stays canceled, with no problem reported", r.started === 0 && s.sent.length === 0 && (await s.camp(id)).status === "canceled" && s.d1.q("SELECT count(*) AS n FROM system_issues")[0].n === 0);
    const id2 = await s.make();
    s.cut(/INSERT OR IGNORE INTO email_campaign_recipients/);
    await attempt(() => C.scheduleCampaign(s.env, id2, null, { now: NOW }));
    s.mend();
    const both = await Promise.all([C.runCampaignQueue(s.env, { now: later(60) }), C.runCampaignQueue(s.env, { now: later(60) })]);
    ok("two runs pick it up at once: one carries it on, and each person gets one email", both[0].started + both[1].started === 1 && s.sent.length === new Set(s.sent).size && s.rows(id2).length === 5);
  }
})().catch((e) => { console.log(e); process.exitCode = 1; });
