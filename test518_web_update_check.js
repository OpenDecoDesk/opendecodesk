const fs = require("fs");
const os = require("os");
const path = require("path");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { makeAuth } = require("./testlib/auth-harness");

// The web version's update check (owner's request, 2026-12-06): a version written into the code (functions/_lib/version.js,
// stamped by scripts/web-version.mjs, released by .github/workflows/web-release.yml), a daily check done by the Worker
// (functions/_lib/updateCheck.js, from src/worker.js's hourly cron), Global settings → Updates (the version and "Check for
// updates"), and a banner for Admins only (admin-users "me" → public/admin.js adminWebUpdateBanner_), whose ✕ is kept on
// the Admin's account. The desktop program never checks this way. GitHub is a stand-in; real SQL (sql.js). Invented people.
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const release = (tag, over = {}) => ({ tag_name: tag, html_url: "https://github.com/OpenDecoDesk/opendecodesk/releases/tag/" + tag, published_at: "2026-12-06T12:00:00Z", draft: false, prerelease: false, ...over });
const LIST = [release("desktop-v2026.12.09.01"), release("web-v2026.12.06.01"), release("web-v2026.12.08.02"), release("web-v2026.12.08.01"),
  release("web-v2026.12.30.01", { draft: true }), release("web-v2026.12.31.01", { prerelease: true }), release("web-vnonsense")];
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-12-10T05:00:00Z");

(async () => {
  const U = await import("./functions/_lib/updateCheck.js");
  const V = await import("./functions/_lib/version.js");

  console.log("=== Versions ===");
  ok("the code says dev, or the release stamped into it", V.WEB_VERSION === "dev" || U.parseWebVersion(V.WEB_VERSION) !== null);
  ok("YYYY.MM.DD.NN reads with or without web-v / v", JSON.stringify(U.parseWebVersion("2026.12.06.01")) === "[2026,12,6,1]" &&
    JSON.stringify(U.parseWebVersion("web-v2026.12.06.01")) === "[2026,12,6,1]" && JSON.stringify(U.parseWebVersion(" v2026.12.06.01 ")) === "[2026,12,6,1]");
  ok("dev, empty, a desktop tag, a short form, month 13, day 0 or build 00 is no version",
    ["dev", "", null, undefined, "desktop-v2026.12.06.01", "2026.12.6.1", "2026.13.01.01", "2026.12.00.01", "2026.12.06.00", "2026.12.06.01.01"].every(v => U.parseWebVersion(v) === null));
  ok("newer, older and the same compare as they should", U.compareWebVersions("2026.12.08.01", "2026.12.06.01") > 0 && U.compareWebVersions("2026.12.06.01", "2026.12.08.01") < 0 &&
    U.compareWebVersions("web-v2026.12.06.01", "2026.12.06.01") === 0 && U.compareWebVersions("2026.12.06.02", "2026.12.06.01") > 0 && U.compareWebVersions("2027.01.01.01", "2026.12.31.99") > 0);
  ok("…a second build the same day is newer than the first, and month 10 newer than month 9 (numbers, not text)", U.compareWebVersions("2026.10.01.01", "2026.09.30.99") > 0);
  ok("anything is newer than no version, and dev is older than every release", U.compareWebVersions("2026.12.06.01", "dev") > 0 && U.compareWebVersions("dev", "2026.12.06.01") < 0 && U.compareWebVersions("dev", "x") === 0);
  ok("the plain form", U.webVersionText("web-v2026.12.06.01") === "2026.12.06.01" && U.webVersionText("dev") === null);
  const newest = U.newestWebRelease(LIST);
  ok("the newest release is the newest published web-v one: drafts, pre-releases, desktop and broken tags don't count", newest && newest.version === "2026.12.08.02" &&
    newest.url === "https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.08.02" && newest.publishedAt === "2026-12-06T12:00:00Z");
  ok("…a link to anywhere else is replaced by the release's own page", U.newestWebRelease([release("web-v2026.12.08.02", { html_url: "https://example.com/x" })]).url === "https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.08.02");
  ok("…no web release, or not a list: none", U.newestWebRelease([release("desktop-v2026.12.09.01")]) === null && U.newestWebRelease(null) === null && U.newestWebRelease({}) === null);

  console.log("=== The daily check ===");
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  const env = { DB: d1 };
  const asked = [];
  const github = (answer = LIST, status = 200) => async (url, init) => { asked.push({ url, init }); return new Response(JSON.stringify(answer), { status }); };
  const quiet = async (fn) => { const w = console.warn, l = console.log, said = []; console.warn = console.log = (...a) => said.push(a.join(" ")); try { return { r: await fn(), said }; } finally { console.warn = w; console.log = l; } };
  let { r, said } = await quiet(() => U.runUpdateCheck(env, { now: T0, fetchImpl: github(), version: "dev" }));
  ok("a dev build asks nothing", r.ran === false && r.reason === "dev" && asked.length === 0);
  ({ r } = await quiet(() => U.runUpdateCheck({ DB: d1, EDITION: "desktop" }, { now: T0, fetchImpl: github(), version: "2026.12.06.01" })));
  ok("the desktop program asks nothing (it has its own updater)", r.ran === false && r.reason === "desktop" && asked.length === 0);
  ({ r, said } = await quiet(() => U.runUpdateCheck(env, { now: T0, fetchImpl: github(), version: "2026.12.06.01" })));
  ok("on (never saved = on): one request", r.ran === true && r.ok === true && asked.length === 1 && r.latest.version === "2026.12.08.02");
  ok("…a plain GET of the public releases list, with no body and nothing about the shop", asked[0].url === "https://api.github.com/repos/OpenDecoDesk/opendecodesk/releases?per_page=50" &&
    asked[0].init.method === "GET" && asked[0].init.body === undefined && JSON.stringify(Object.keys(asked[0].init.headers).sort()) === '["Accept","User-Agent"]' && asked[0].init.headers["User-Agent"] === "OpenDecoDesk");
  ok("…the answer is kept in the database", (() => { const v = JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'webUpdateCheck'")[0].value); return v.ok === true && v.latest.version === "2026.12.08.02" && v.checkedAt === new Date(T0).toISOString(); })());
  ok("…and the log says which version runs and what was found", said.some(l => /OpenDecoDesk web 2026\.12\.06\.01: the newest web release is 2026\.12\.08\.02 — an update is available\./.test(l)));
  ({ r } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 60 * 60 * 1000, fetchImpl: github(), version: "2026.12.06.01" })));
  ({ r } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 23 * 60 * 60 * 1000, fetchImpl: github(), version: "2026.12.06.01" })));
  ok("at most once a day: the hourly ticks after it ask nothing", r.ran === false && r.reason === "checked today" && asked.length === 1);
  ({ r } = await quiet(() => U.runUpdateCheck(env, { now: T0 + DAY, fetchImpl: github(), version: "2026.12.06.01" })));
  ok("…the tick a day later asks again", r.ran === true && asked.length === 2);
  ({ r, said } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 2 * DAY, fetchImpl: github(LIST, 503), version: "2026.12.06.01" })));
  const kept = JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'webUpdateCheck'")[0].value);
  ok("GitHub refusing: logged, nothing thrown, the release found before is kept, and no retry until a day later", r.ran === true && r.ok === false && /503/.test(r.error) &&
    said.some(l => /update check failed \(GitHub answered 503; the releases feed answered 503\); trying again tomorrow/.test(l)) && kept.ok === false && kept.latest.version === "2026.12.08.02");
  ({ r } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 2 * DAY + 60000, fetchImpl: github(), version: "2026.12.06.01" })));
  ok("…(the API and then the feed were asked, and that next hour asks nothing)", r.ran === false && asked.length === 4 && asked[3].url === "https://github.com/OpenDecoDesk/opendecodesk/releases.atom");
  const FEED = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Release notes</title>
  <entry><id>tag:github.com,2008:Repository/1/web-v2026.12.09.01</id><updated>2026-12-09T16:01:03Z</updated><link rel="alternate" type="text/html" href="https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.09.01"/><title>OpenDecoDesk web 2026.12.09.01</title></entry>
  <entry><id>x</id><updated>2026-12-09T14:01:26Z</updated><link rel="alternate" type="text/html" href="https://github.com/OpenDecoDesk/opendecodesk/releases/tag/desktop-v2026.12.10.01"/></entry>
  <entry><id>y</id><updated>2026-12-09T14:01:26Z</updated><link rel="alternate" type="text/html" href="https://example.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2027.01.01.01"/></entry>
  <entry><id>z</id><link type="text/html" href="https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.07.01" rel="alternate"/></entry></feed>`;
  const fromFeed = U.releasesFromFeed(FEED);
  ok("the releases feed reads as the same list: this repository's release pages only", fromFeed.map(r => r.tag_name).join() === "web-v2026.12.09.01,desktop-v2026.12.10.01,web-v2026.12.07.01" &&
    fromFeed[0].published_at === "2026-12-09T16:01:03Z" && fromFeed[2].published_at === null && U.releasesFromFeed("nonsense").length === 0 && U.releasesFromFeed(null).length === 0);
  const feedAsked = [];
  const limited = async (url, init) => { feedAsked.push({ url, init }); return /api\.github\.com/.test(url) ? new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 }) : new Response(FEED, { status: 200 }); };
  ({ r, said } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 2 * DAY + DAY, fetchImpl: limited, version: "2026.12.06.01" })));
  ok("the API refusing (403: its hourly limit, shared with other sites on Cloudflare's addresses): the public feed is asked, and its newest web release kept", r.ran === true && r.ok === true && r.latest.version === "2026.12.09.01" &&
    feedAsked.length === 2 && feedAsked[1].url === "https://github.com/OpenDecoDesk/opendecodesk/releases.atom" && feedAsked[1].init.headers.Accept === "application/atom+xml" && !feedAsked[1].init.headers.Authorization && feedAsked[1].init.body === undefined);
  const notFeed = async (url) => /api\.github\.com/.test(url) ? new Response("{}", { status: 403 }) : new Response("<html>sign in</html>", { status: 200 });
  ({ r } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 4 * DAY + DAY, fetchImpl: notFeed, version: "2026.12.06.01" })));
  ok("…a page that isn't a feed: a failed check", r.ok === false && /wasn't a feed/.test(r.error));
  const withToken = [];
  ({ r } = await quiet(() => U.runUpdateCheck(Object.assign({}, env, { GITHUB_UPDATE_TOKEN: "github_pat_abc" }), { now: T0 + 5 * DAY + DAY, fetchImpl: async (url, init) => { withToken.push(init.headers); return new Response(JSON.stringify(LIST), { status: 200 }); }, version: "2026.12.06.01" })));
  ok("with the one-click update's token connected, the API is asked with it (a limit of its own), and only the API", r.ok === true && withToken.length === 1 && withToken[0].Authorization === "Bearer github_pat_abc");
  d1.q("UPDATE global_settings SET value = ? WHERE key = 'webUpdateCheck'", JSON.stringify(kept));
  const started = Date.now();
  ({ r, said } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 3 * DAY, fetchImpl: (url, init) => new Promise((_, no) => { init.signal.addEventListener("abort", () => no(new Error("aborted"))); }), version: "2026.12.06.01", timeoutMs: 50 })));
  ok("GitHub not answering: given up after the time limit, logged", r.ran === true && r.ok === false && /no answer in/.test(r.error) && Date.now() - started < 2000);
  ({ r } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 4 * DAY, fetchImpl: async () => { throw new Error("offline"); }, version: "2026.12.06.01" })));
  ok("no network: logged", r.ran === true && r.ok === false && r.error === "offline");
  ({ r } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 5 * DAY, fetchImpl: github({ message: "rate limited" }), version: "2026.12.06.01" })));
  ok("an answer that isn't a list: logged", r.ran === true && r.ok === false && /wasn't a list/.test(r.error));
  ({ r } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 6 * DAY, fetchImpl: null, version: "2026.12.06.01" })));
  ok("no fetch at all: logged", r.ran === true && r.ok === false);
  const broken = { prepare: () => { throw new Error("database down"); } };
  ({ r } = await quiet(() => U.runUpdateCheck({ DB: broken }, { now: T0, fetchImpl: github(), version: "2026.12.06.01" })));
  ok("a database that refuses: nothing thrown", r && r.ran === true);
  ({ r } = await quiet(() => U.runUpdateCheck({}, { now: T0, fetchImpl: github(), version: "2026.12.06.01" })));
  ok("no database: nothing asked", r.ran === false && r.reason === "no database");

  console.log("=== Check now ===");
  const df = await createD1(); df._raw.exec(read("schema.sql"));
  const envNow = { DB: df }, nowAsked = [];
  const gh2 = async (url, init) => { nowAsked.push(url); return new Response(JSON.stringify(LIST), { status: 200 }); };
  ({ r } = await quiet(() => U.runUpdateCheck(envNow, { now: T0, fetchImpl: gh2, version: "2026.12.06.01" })));
  ({ r } = await quiet(() => U.runUpdateCheck(envNow, { now: T0 + 2 * 60 * 60 * 1000, fetchImpl: gh2, version: "2026.12.06.01", force: true })));
  ok("Check now asks even when today's check has run", r.ran === true && r.ok === true && nowAsked.length === 2 &&
    JSON.parse(df.q("SELECT value FROM global_settings WHERE key = 'webUpdateCheck'")[0].value).checkedAt === new Date(T0 + 2 * 60 * 60 * 1000).toISOString());
  ({ r } = await quiet(() => U.runUpdateCheck(envNow, { now: T0 + 2 * 60 * 60 * 1000 + 30000, fetchImpl: gh2, version: "2026.12.06.01", force: true })));
  ok("…but not twice within a minute", r.ran === false && r.reason === "just checked" && nowAsked.length === 2 && U.CHECK_NOW_GAP_MS === 60000);
  ({ r } = await quiet(() => U.runUpdateCheck(envNow, { now: T0 + DAY + 60 * 60 * 1000, fetchImpl: gh2, version: "2026.12.06.01" })));
  ok("…and the next daily check counts its day from it", r.ran === false && r.reason === "checked today" && nowAsked.length === 2);
  ({ r } = await quiet(() => U.runUpdateCheck(envNow, { now: T0 + DAY, fetchImpl: gh2, version: "dev", force: true })));
  ok("…a dev build still asks nothing", r.ran === false && r.reason === "dev" && nowAsked.length === 2);

  console.log("=== The switch ===");
  ok("on until it is turned off", (await U.getUpdateCheckSetting(d1)).on === true);
  let threw = ""; try { U.buildUpdateCheckSetting(d1, { on: "yes" }); } catch (e) { threw = e.userFacing ? e.message : ""; }
  ok("only true or false is saved", /on or off/.test(threw));
  for (const s of U.buildUpdateCheckSetting(d1, { on: false }).stmts) await s.run();
  const before = asked.length;
  ({ r } = await quiet(() => U.runUpdateCheck(env, { now: T0 + 30 * DAY, fetchImpl: github(), version: "2026.12.06.01" })));
  ok("off: nothing is asked", r.ran === false && r.reason === "off" && asked.length === before);
  ok("…and no banner", (await U.webUpdateNotice(env, {}, "2026.12.06.01")) === null);
  const st = await U.updateCheckStatus(env, "2026.12.06.01");
  ok("Global settings → Updates: the version, the switch and the last check", st.version === "2026.12.06.01" && st.dev === false && st.on === false && st.lastCheck && st.lastCheck.latest === "2026.12.08.02");
  for (const s of U.buildUpdateCheckSetting(d1, { on: true }).stmts) await s.run();
  const sd = await U.updateCheckStatus(env, "dev");
  ok("…a dev build says dev and has nothing available", sd.version === "dev" && sd.dev === true && !sd.available);
  ok("…the desktop program: no last check", (await U.updateCheckStatus({ DB: d1, EDITION: "desktop" }, "2026.12.06.01")).lastCheck === null);
  ok("…with no database: on, nothing checked", (await U.updateCheckStatus({}, "2026.12.06.01")).lastCheck === null);

  console.log("=== The notice ===");
  const n = await U.webUpdateNotice(env, {}, "2026.12.06.01");
  ok("an older install: version, release notes and how to update", n && n.version === "2026.12.08.02" && n.url === "https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.08.02" &&
    n.howTo === "https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version");
  ok("the newest or a newer one: nothing", (await U.webUpdateNotice(env, {}, "2026.12.08.02")) === null && (await U.webUpdateNotice(env, {}, "2026.12.09.01")) === null);
  ok("closed for that version (or a newer one): nothing", (await U.webUpdateNotice(env, { webUpdate: { dismissed: "2026.12.08.02" } }, "2026.12.06.01")) === null);
  ok("closed for an older one: shown again", !!(await U.webUpdateNotice(env, { webUpdate: { dismissed: "2026.12.08.01" } }, "2026.12.06.01")));
  ok("the desktop program or a dev build: nothing", (await U.webUpdateNotice({ DB: d1, EDITION: "desktop" }, {}, "2026.12.06.01")) === null && (await U.webUpdateNotice(env, {}, "dev")) === null);
  d1.q("UPDATE global_settings SET value = ? WHERE key = 'webUpdateCheck'", JSON.stringify({ checkedAt: "x", ok: true, latest: { version: "2026.12.08.02", url: "javascript:alert(1)" } }));
  ok("a stored link that isn't the release page is replaced", (await U.webUpdateNotice(env, {}, "2026.12.06.01")).url === "https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.08.02");

  console.log("=== Admins only, from the sign-in's own request ===");
  const A = await makeAuth({ webVersion: "2026.12.06.01" });
  const admin = await A.firstAdmin("Olive Owner", "olive@example.test");
  const second = await A.addUser(admin, "admin", "Ada Admin", "ada@example.test");
  const manager = await A.addUser(admin, "manager", "Max Manager", "max@example.test");
  const staff = await A.addUser(admin, "staff", "Sam Staff", "sam@example.test");
  let me = await A.users({ action: "me" }, admin);
  ok("nothing found yet: no banner", me.status === 200 && me.body.update === null);
  A.d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('webUpdateCheck', ?)", JSON.stringify({ checkedAt: new Date(T0).toISOString(), ok: true, latest: U.newestWebRelease(LIST) }));
  me = await A.users({ action: "me" }, admin);
  ok("a newer version found: an Admin's next page gets it", me.body.update && me.body.update.version === "2026.12.08.02" && /releases\/tag\/web-v2026\.12\.08\.02$/.test(me.body.update.url));
  ok("a Manager or Back office user gets nothing", (await A.users({ action: "me" }, manager)).body.update === null && (await A.users({ action: "me" }, staff)).body.update === null);
  let p = await A.users({ action: "savePrefs", prefs: { webUpdate: { dismissed: "2026.12.08.02" } } }, admin);
  ok("✕: kept on that Admin's account", p.status === 200 && p.body.prefs.webUpdate.dismissed === "2026.12.08.02" && JSON.parse(A.user("olive@example.test").prefs).webUpdate.dismissed === "2026.12.08.02");
  ok("…their next page has no banner, in any browser", (await A.users({ action: "me" }, admin)).body.update === null);
  ok("…another Admin still sees it", (await A.users({ action: "me" }, second)).body.update.version === "2026.12.08.02");
  p = await A.users({ action: "savePrefs", prefs: { webUpdate: { dismissed: "soon" } } }, admin);
  ok("…only a version can be saved", p.status === 400);
  p = await A.users({ action: "savePrefs", prefs: { home: { hidden: [] } } }, admin);
  ok("…saving other settings keeps it", JSON.parse(A.user("olive@example.test").prefs).webUpdate.dismissed === "2026.12.08.02");
  A.d1.q("UPDATE global_settings SET value = ? WHERE key = 'webUpdateCheck'", JSON.stringify({ checkedAt: new Date(T0).toISOString(), ok: true, latest: U.newestWebRelease([...LIST, release("web-v2026.12.20.01")]) }));
  ok("a still newer version: the banner is back for them", (await A.users({ action: "me" }, admin)).body.update.version === "2026.12.20.01");

  console.log("=== Global settings → Updates ===");
  let g = await A.orders({ action: "getUpdateCheck" }, admin);
  ok("the version and the switch", g.status === 200 && g.body.updates.version === "2026.12.06.01" && g.body.updates.on === true && g.body.updates.available === "2026.12.20.01");
  g = await A.orders({ action: "getUpdateCheck" }, staff);
  ok("…Back office (no Global settings) can't read it", g.status === 403);
  g = await A.orders({ action: "saveGlobalSettingsAll", settings: { updates: { on: false } } }, admin);
  ok("Save turns it off", g.status === 200 && g.body.settings.updates.on === false && (await U.getUpdateCheckSetting(A.d1)).on === false &&
    A.audit("settings.update_check_set").some(a => JSON.parse(a.detail).to === false));
  ok("…and then no Admin gets the banner", (await A.users({ action: "me" }, second)).body.update === null);
  g = await A.orders({ action: "saveGlobalSettingsAll", settings: { updates: { on: "maybe" } } }, admin);
  ok("…a value that isn't on or off is refused, naming the section", g.status === 400 && g.body.section === "Updates");
  g = await A.orders({ action: "updateUpdateCheck", on: true }, admin);
  ok("its own action turns it back on, audited", g.status === 200 && g.body.updates.on === true && A.audit("settings.update_check_set").length === 2);
  g = await A.orders({ action: "updateUpdateCheck" }, admin);
  ok("…and refuses no value", g.status === 400);
  g = await A.orders({ action: "updateUpdateCheck", on: false }, manager);
  ok("…a Manager (Global settings read only) can't change it", g.status === 403);
  const orders = read("functions/api/orders.js");
  ok("the desktop program refuses it (its own updater has the Help menu's tick)", /DESKTOP_REFUSED_ACTIONS = new Set\(\[[\s\S]*?"updateUpdateCheck"[\s\S]*?\]\);/.test(orders));
  g = await A.orders({ action: "checkUpdatesNow" }, manager);
  ok("Check now: a Manager (Global settings read only) can't", g.status === 403);
  g = await A.orders({ action: "checkUpdatesNow" }, staff);
  ok("…nor Back office", g.status === 403);
  const realFetch0 = globalThis.fetch, nowHits = [];
  globalThis.fetch = async (url) => { nowHits.push(String(url)); return new Response(JSON.stringify([...LIST, release("web-v2026.12.21.01")]), { status: 200 }); };
  try {
    g = await A.orders({ action: "checkUpdatesNow" }, admin);
    ok("…an Admin's asks GitHub at once and answers with what it found", g.status === 200 && g.body.ran === true && nowHits.length === 1 && g.body.updates.available === "2026.12.21.01" &&
      g.body.updates.lastCheck.ok === true);
    ok("…and an Admin's next page has the banner for it", (await A.users({ action: "me" }, second)).body.update.version === "2026.12.21.01");
    g = await A.orders({ action: "checkUpdatesNow" }, admin);
    ok("…pressed again at once: not asked again, said so", g.status === 200 && g.body.ran === false && g.body.reason === "just checked" && nowHits.length === 1);
    await A.orders({ action: "updateUpdateCheck", on: false }, admin);
    g = await A.orders({ action: "checkUpdatesNow" }, admin);
    ok("…with Check for updates off: refused, saying how to turn it on", g.status === 400 && /is off/.test(g.body.message) && nowHits.length === 1);
    await A.orders({ action: "updateUpdateCheck", on: true }, admin);
  } finally { globalThis.fetch = realFetch0; }
  ok("…refused in the desktop program, and touches no month's numbers", /DESKTOP_REFUSED_ACTIONS = new Set\(\[[\s\S]*?"checkUpdatesNow"[\s\S]*?\]\);/.test(orders) &&
    /NO_MONTH_ACTIONS = new Set\(\[[\s\S]*?"checkUpdatesNow"[\s\S]*?\]\);/.test(orders));

  console.log("=== The Worker runs it on the web only ===");
  const worker = read("src/worker.js");
  const iDesk = worker.indexOf("if (isDesktopEdition(env)) {", worker.indexOf("export async function handleScheduled")), iCheck = worker.indexOf("await runUpdateCheck(env");
  ok("the hourly cron calls it after the desktop program's own runs have returned", iDesk > 0 && iCheck > iDesk && /return out;\n  \}\n  const when = [^\n]*\n[\s\S]{0,300}await runUpdateCheck\(env, \{ now: when\.getTime\(\) \}\)/.test(worker));
  const w = await import("./src/worker.js");
  const realFetch = globalThis.fetch, hits = [];
  globalThis.fetch = async (url) => { hits.push(String(url)); return new Response("[]"); };
  const gh = () => hits.filter(u => /api\.github\.com/.test(u)).length;
  let desktopAsked, webAsked, sameDay;
  try {
    const dd = await createD1(); dd._raw.exec(read("schema.sql"));
    await quiet(() => w.handleScheduled({ cron: "0 * * * *", scheduledTime: T0 }, { DB: dd, EDITION: "desktop", SIGNING_SECRET: "s".repeat(40) }));
    desktopAsked = gh();
    await quiet(() => w.handleScheduled({ cron: "0 * * * *", scheduledTime: T0 }, { DB: dd, SIGNING_SECRET: "s".repeat(40) }));
    webAsked = gh();
    await quiet(() => w.handleScheduled({ cron: "0 * * * *", scheduledTime: T0 + 60 * 60 * 1000 }, { DB: dd, SIGNING_SECRET: "s".repeat(40) }));
    sameDay = gh();
  } finally { globalThis.fetch = realFetch; }
  ok("the desktop program's runs never ask GitHub", desktopAsked === 0);
  ok("the web's hourly run asks once (a dev build never), and not again the same day", webAsked === (V.WEB_VERSION === "dev" ? 0 : 1) && sameDay === webAsked);
  ok("no unit test reaches GitHub: the runner preloads testlib/no-github.js", /NODE_OPTIONS="\$\{NODE_OPTIONS:-\} --require \\"\$NO_GITHUB\\""/.test(read("run-tests.sh")) &&
    /api\.github\.com/.test(read("testlib/no-github.js")));
  ok("the housekeeping logs the version once a day", /console\.log\("OpenDecoDesk web " \+ WEB_VERSION/.test(worker));

  console.log("=== The banner (admin.js) ===");
  const { JSDOM } = require("jsdom");
  const adminJs = read("public/admin.js");
  const from = adminJs.indexOf("function adminWebUpdateBanner_"), to = adminJs.indexOf("// Desktop version: when a newer release is out");
  const page = (update, desktop = false) => {
    const dom = new JSDOM('<div id="adminNav"></div><div id="app"></div>');
    const sent = [];
    const fetchStub = async (url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({ status: "ok" }) }; };
    const make = new Function("window", "document", "fetch", "adminDesktop_", "escapeHtml", "__state",
      "let adminWebUpdate = __state.update, adminPrefs = __state.prefs, adminKey = 'cookie';\n" + adminJs.slice(from, to) + adminJs.match(/function oneAtATime_[\s\S]*?\n}\n/)[0] +
      "\nreturn { show: adminWebUpdateBanner_, state: () => ({ update: adminWebUpdate, prefs: adminPrefs }) };");
    const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    return { dom, sent, ...make(dom.window, dom.window.document, fetchStub, () => desktop, esc, { update, prefs: { home: { hidden: [] } } }) };
  };
  const up = { version: "2026.12.08.02", url: "https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.08.02", howTo: "https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version" };
  const b = page(up);
  b.show(); b.show();
  const bars = b.dom.window.document.querySelectorAll("#webUpdateNote");
  const links = [...b.dom.window.document.querySelectorAll("#webUpdateNote a")];
  ok("one line under the menu: Version X is available", bars.length === 1 && /Version 2026\.12\.08\.02 is available\./.test(bars[0].textContent) && b.dom.window.document.getElementById("adminNav").nextSibling === bars[0]);
  ok("…with its release notes and how to update, opening apart from the admin", links.length === 3 && links[0].href === up.url && /Release notes/.test(links[0].textContent) &&
    links[1].href === up.howTo && /How to update/.test(links[1].textContent) && links.slice(0, 2).every(a => a.target === "_blank" && /noopener/.test(a.rel)));
  ok("…and Update now, which opens Global settings → Updates in the admin itself", /Update now/.test(links[2].textContent) && /#settings$/.test(links[2].href) && !links[2].target);
  await b.dom.window.document.getElementById("webUpdateClose").onclick();
  ok("✕ hides it and saves the version on the account", !b.dom.window.document.getElementById("webUpdateNote") && b.sent.length === 1 && b.sent[0].url === "/api/admin-users" &&
    b.sent[0].body.action === "savePrefs" && b.sent[0].body.prefs.webUpdate.dismissed === "2026.12.08.02" && b.state().update === null && b.state().prefs.home && b.state().prefs.webUpdate.dismissed === "2026.12.08.02");
  b.show();
  ok("…and it stays hidden on this visit", !b.dom.window.document.getElementById("webUpdateNote"));
  const none = page(null); none.show();
  ok("nothing found (or not an Admin): no line", !none.dom.window.document.getElementById("webUpdateNote"));
  const desk = page(up, true); desk.show();
  ok("never in the desktop program", !desk.dom.window.document.getElementById("webUpdateNote"));
  const odd = page({ version: "2026.12.08.02<b>", url: "javascript:alert(1)", howTo: "https://example.com/" }); odd.show();
  ok("links that aren't the project's are left out, and the version is shown as text", [...odd.dom.window.document.querySelectorAll("#webUpdateNote a")].map(a => a.id).join() === "webUpdateNow" && !odd.dom.window.document.querySelector("#webUpdateNote b") && /2026\.12\.08\.02<b>/.test(odd.dom.window.document.getElementById("webUpdateNote").textContent));
  const failing = page(up); failing.show();
  const failFetch = new Function("window", "document", "fetch", "adminDesktop_", "escapeHtml", "let adminWebUpdate = " + JSON.stringify(up) + ", adminPrefs = null, adminKey = 'k';\n" + adminJs.slice(from, to) + adminJs.match(/function oneAtATime_[\s\S]*?\n}\n/)[0] + "\nreturn adminWebUpdateBanner_;");
  const fd = new JSDOM('<div id="adminNav"></div>');
  failFetch(fd.window, fd.window.document, async () => { throw new Error("offline"); }, () => false, String)();
  await fd.window.document.getElementById("webUpdateClose").onclick();
  ok("✕ with the server out of reach: hidden all the same", !fd.window.document.getElementById("webUpdateNote"));
  ok("the sign-in's request keeps it, and every page load draws it after the menu", /adminWebUpdate = data\.update && typeof data\.update === "object"/.test(adminJs) && /adminDesktopUpdateButton_\(\);\n    adminWebUpdateBanner_\(\);/.test(adminJs));

  console.log("=== Global settings page ===");
  const hFrom = adminJs.indexOf("// The last check's line under"), hTo = adminJs.indexOf("// Check now (orders.js checkUpdatesNow)");
  const html = new Function("escapeHtml", adminJs.slice(hFrom, hTo) + "\nupdatesSettingsHtml_.lastLine = updatesLastLine_; return updatesSettingsHtml_;")(String);
  const at = "2026-12-10T05:00:00.000Z";
  ok("the version and the switch, ticked when on", /OpenDecoDesk <strong id="gVersion">2026\.12\.06\.01<\/strong>\./.test(html({ version: "2026.12.06.01", on: true, lastCheck: null })) && /id="gUpdateCheck" checked/.test(html({ version: "2026.12.06.01", on: true, lastCheck: null })));
  ok("…what it sends, in plain words", /sends nothing about your shop/.test(html({ version: "2026.12.06.01", on: true, lastCheck: null })));
  ok("…not checked yet / found one / up to date / failed", /Not checked yet/.test(html({ version: "2026.12.06.01", on: true, lastCheck: null })) &&
    /version 2026\.12\.08\.02 is available/.test(html({ version: "2026.12.06.01", on: true, available: "2026.12.08.02", lastCheck: { checkedAt: at, ok: true, latest: "2026.12.08.02" } })) &&
    /this is the newest version\./.test(html({ version: "2026.12.08.02", on: true, lastCheck: { checkedAt: at, ok: true, latest: "2026.12.08.02" } })) &&
    /no web release has been published yet/.test(html({ version: "2026.12.08.02", on: true, lastCheck: { checkedAt: at, ok: true, latest: null } })) &&
    /didn't reach GitHub/.test(html({ version: "2026.12.06.01", on: true, lastCheck: { checkedAt: at, ok: false, latest: null } })));
  ok("…off: unticked, no last check line; a dev build says it never checks", !/id="gUpdateCheck" checked/.test(html({ version: "2026.12.06.01", on: false, lastCheck: { checkedAt: at, ok: true } })) &&
    !/gUpdateLast/.test(html({ version: "2026.12.06.01", on: false, lastCheck: { checkedAt: at, ok: true } })) && /never checks for updates/.test(html({ version: "dev", dev: true, on: true, lastCheck: null })));
  ok("Check now sits by the last check's line when the check is on, for a role that may change Global settings, outside the form",
    /<span id="gUpdateLast">[^<]*<\/span> <button type="button" class="admin-btn admin-btn-secondary" id="gUpdateCheckNow" data-no-dirty data-need="settings\.global:edit"[^>]*>Check now<\/button>/.test(html({ version: "2026.12.06.01", on: true, lastCheck: null })) &&
    !/gUpdateCheckNow/.test(html({ version: "2026.12.06.01", on: false, lastCheck: null })) && !/gUpdateCheckNow/.test(html({ version: "dev", dev: true, on: true, lastCheck: null })) &&
    !/gUpdateCheckNow/.test(html({ version: "2026.12.06.01", desktop: true, on: true, lastCheck: null })));
  const cFrom = adminJs.indexOf("// Check now (orders.js checkUpdatesNow)"), cTo = adminJs.indexOf("async function renderGlobalSettings");
  const press = async (answer) => {
    const dom = new JSDOM('<span id="gUpdateLast">old</span><button id="gUpdateCheckNow">Check now</button>');
    const calls = [], toasts = [];
    const fn = new Function("document", "hoopApi_", "refreshAdminMe_", "adminWebUpdateBanner_", "showToast", "updatesLastLine_", adminJs.slice(cFrom, cTo) + "\nreturn updatesCheckNow_;")(
      dom.window.document, async (b) => { calls.push(b.action); if (answer instanceof Error) throw answer; return answer; }, async () => calls.push("me"), () => calls.push("banner"),
      (m, bad) => toasts.push([m, bad]), html.lastLine);
    const btn = dom.window.document.getElementById("gUpdateCheckNow");
    await fn(btn);
    return { dom, calls, toasts, btn, line: dom.window.document.getElementById("gUpdateLast").innerHTML };
  };
  let pr = await press({ status: "ok", ran: true, updates: { version: "2026.12.06.01", on: true, available: "2026.12.08.02", lastCheck: { checkedAt: at, ok: true, latest: "2026.12.08.02" } } });
  ok("pressing it: the server checks, the line shows what was found, and the banner is brought up", pr.calls.join() === "checkUpdatesNow,me,banner" && /version 2026\.12\.08\.02 is available/.test(pr.line) &&
    pr.btn.disabled === false && pr.btn.textContent === "Check now" && pr.toasts.length === 0);
  pr = await press({ status: "ok", ran: false, reason: "just checked", updates: { version: "2026.12.08.02", on: true, lastCheck: { checkedAt: at, ok: true, latest: "2026.12.08.02" } } });
  ok("…pressed again within a minute: says to wait a minute", /newest version/.test(pr.line) && /try again in a minute/.test(pr.line));
  pr = await press(new Error("Check for updates is off. Tick it and save, then check."));
  ok("…refused: a message, the line left as it was, the button back", pr.toasts.length === 1 && pr.toasts[0][1] === true && /is off/.test(pr.toasts[0][0]) && pr.line === "old" && pr.btn.disabled === false);
  ok("…wired up when Global settings is drawn", /const cn = document\.getElementById\("gUpdateCheckNow"\); if \(cn\) cn\.onclick = \(\) => updatesCheckNow_\(cn\);/.test(adminJs));
  ok("Save sends the switch with the other sections, and the desktop program doesn't draw it", /if\(\$g\("gUpdateCheck"\) && adminCan_\("settings\.global", "edit"\)\) settings\.updates = \{ on: \$g\("gUpdateCheck"\)\.checked \};/.test(adminJs) &&
    /if\(!adminDesktop_\(\)\) try\{\n      const ur = await hoopApi_\(\{ action: "getUpdateCheck" \}\);/.test(adminJs));

  console.log("=== Stamping a release, and the workflow ===");
  const S = await import("./scripts/web-version.mjs");
  const now = new Date("2026-12-08T23:30:00Z");
  ok("the next version: today's UTC date and the day's next build", S.nextWebVersion(["web-v2026.12.06.01"], now) === "2026.12.08.01" &&
    S.nextWebVersion(["web-v2026.12.08.01", "web-v2026.12.08.02", "desktop-v2026.12.08.05", "web-v2026.12.08.xx"], now) === "2026.12.08.03");
  let e99 = ""; try { S.nextWebVersion(["web-v2026.12.08.99"], now); } catch (e) { e99 = e.message; }
  ok("…not past 99 a day", /99 web releases/.test(e99));
  ok("tag names from git ls-remote", JSON.stringify(S.tagNames("abc\trefs/tags/web-v2026.12.08.01\ndef\trefs/tags/desktop-v1\n\n")) === '["web-v2026.12.08.01","desktop-v1"]');
  const src = read("functions/_lib/version.js");
  ok("stamping changes only the version line", S.readStampedVersion(src) === V.WEB_VERSION && S.stampSource(src, "2026.12.08.01") === src.replace(/export const WEB_VERSION = "[^"]*";/, 'export const WEB_VERSION = "2026.12.08.01";'));
  let es = ""; try { S.stampSource(src, "soon"); } catch (e) { es = e.message; } let en = ""; try { S.stampSource("// nothing", "2026.12.08.01"); } catch (e) { en = e.message; }
  ok("…refuses a bad version, or a file without the line", /isn't a version/.test(es) && /no WEB_VERSION line/.test(en));
  const notes = "# OpenDecoDesk web 2026.12.08.02\n";
  ok("the release check: a dev build, a released or older version, or notes without it are refused",
    /not a release version/.test(S.releaseProblem("dev", [], notes)) && /already released/.test(S.releaseProblem("2026.12.08.02", ["web-v2026.12.08.02"], notes)) &&
    /is newer than/.test(S.releaseProblem("2026.12.08.02", ["web-v2026.12.09.01"], notes)) && /doesn't name/.test(S.releaseProblem("2026.12.08.02", [], "# notes\n")) &&
    S.releaseProblem("2026.12.08.02", ["web-v2026.12.08.01", "desktop-v2026.12.09.01"], notes) === "");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odd-webver-"));
  fs.mkdirSync(path.join(root, "functions/_lib"), { recursive: true });
  fs.writeFileSync(path.join(root, "functions/_lib/version.js"), src.replace(/WEB_VERSION = "[^"]*"/, 'WEB_VERSION = "dev"'));
  const out = [];
  let code = S.main(["check"], root, { stdin: () => "", log: (l) => out.push(l) });
  ok("`check` on a dev build fails with the reason", code === 1 && /::error::.*not a release version/.test(out.pop()));
  code = S.main(["stamp"], root, { lsRemote: () => "a\trefs/tags/web-v2026.12.08.01\n", now, log: (l) => out.push(l) });
  ok("`npm run web:version` stamps the next version into the file", code === 0 && S.readStampedVersion(fs.readFileSync(path.join(root, "functions/_lib/version.js"), "utf8")) === "2026.12.08.02" && /2026\.12\.08\.02/.test(out.pop()));
  fs.writeFileSync(path.join(root, "WEB_RELEASE_NOTES.md"), notes);
  code = S.main(["check"], root, { stdin: () => "a\trefs/tags/web-v2026.12.08.01\n", log: (l) => out.push(l) });
  ok("`check` then passes and gives the workflow the version", code === 0 && out.pop() === "version=2026.12.08.02");
  ok("anything else: how to use it", S.main(["what"], root, { log: (l) => out.push(l) }) === 2 && /Use:/.test(out.pop()));
  fs.rmSync(root, { recursive: true, force: true });
  ok("package.json has npm run web:version", JSON.parse(read("package.json")).scripts["web:version"] === "node scripts/web-version.mjs stamp");
  const wf = read(".github/workflows/web-release.yml");
  ok("the workflow: on main only, checks the stamped version, runs the whole suite, then tags and publishes with the notes",
    /refs\/heads\/main/.test(wf) && /node scripts\/web-version\.mjs check/.test(wf) && /uses: \.\/\.github\/workflows\/test\.yml/.test(wf) && /needs: \[version, tests\]/.test(wf) &&
    /gh release create "web-v\$VERSION"[\s\S]*--notes-file WEB_RELEASE_NOTES\.md/.test(wf));
  ok("…never as GitHub's latest release (the website's desktop downloads follow that one), and writing only in the release job",
    /--latest=false/.test(wf) && /^permissions:\n  contents: read/m.test(wf) && (wf.match(/contents: write/g) || []).length === 1);
  ok("the notes file is there", fs.existsSync(path.join(__dirname, "WEB_RELEASE_NOTES.md")));

  console.log("=== Docs ===");
  const ops = read("docs/operations.md"), one = read("docs/install-one-click.md"), contrib = read("CONTRIBUTING.md");
  ok("operations.md: what the check sends, turning it off, the banner", /### Which version you run, and the update check/.test(ops) && /What it sends/.test(ops) && /Turning it off/.test(ops) && /\*\*The banner\.\*\*/.test(ops));
  ok("operations.md and install-one-click.md: Check now", /\*\*Check now:\*\* the button beside the last check's line asks GitHub at once/.test(ops) && /press \*\*Check now\*\* in Global settings → Updates/.test(one));
  ok("install-one-click.md: the banner, Update now and the manual way", /Knowing there is one/.test(one) && /operations\.md#update-now/.test(one) && /by hand/.test(one));
  ok("CONTRIBUTING.md: how to make a web release", /## Releases/.test(contrib) && /npm run web:version/.test(contrib) && /Actions → Web release/.test(contrib));
})().catch((e) => { console.log("crashed:", false); console.error(e); process.exitCode = 1; });
