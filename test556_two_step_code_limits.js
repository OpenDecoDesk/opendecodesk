const { makeAuth, totpNow } = require("./testlib/auth-harness");
const { ok } = require("./testlib/check");

// Codes typed on the two-step screen (turning it on or off, new recovery codes): five wrong ones a minute from one
// address, counted before a code is checked, so codes sent at the same moment are all counted. The real sign-in code
// with the real rate limiter on real SQL. The clock is the test's own. Invented data only.
const PW = "correct horse battery", SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const realNow = Date.now;
let NOW = Math.ceil(realNow() / 900000) * 900000;   // the start of a 15-minute window
Date.now = () => NOW;
const nextMinute = () => { NOW = (Math.floor(NOW / 60000) + 1) * 60000; };

(async () => {
  const A = await makeAuth({ realLimits: true });
  const me = await A.firstAdmin("Olive Owner", "olive@example.test", PW);
  const counted = () => Number(A.d1.q("SELECT COALESCE(SUM(count), 0) AS n FROM rate_limits WHERE key LIKE ?", "rl:admin_2fa_code:%:" + Math.floor(NOW / 60000))[0].n);
  const on = () => !!A.user("olive@example.test").totpSecret;
  const send = (action, code, ip = "198.51.100.5") => A.twoFactor({ action, code }, me, { headers: { "cf-connecting-ip": ip } });
  const burst = (n, one) => Promise.all(Array.from({ length: n }, (_, i) => one(i)));
  const count = (rs, status) => rs.filter(r => r.status === status).length;
  // Six digits that aren't a code the app could show now.
  const wrongCode = (i) => { const live = [-2, -1, 0, 1, 2].map(s => totpNow(SECRET, s)); let c = 100000 + i; while (live.includes(String(c))) c += 1000; return String(c); };

  console.log("=== Turning it on ===");
  nextMinute();
  let enrol = await A.enrolWith("olive@example.test", SECRET, PW);
  const activate = (code) => A.twoFactor({ action: "activate", ...enrol, code }, me, { headers: { "cf-connecting-ip": "198.51.100.5" } });
  let rs = await burst(9, (i) => activate(wrongCode(i)));
  ok("nine wrong codes at once: five are checked, four refused (429)", count(rs, 400) === 5 && count(rs, 429) === 4 && counted() === 5);
  ok("…and then the right one is refused too", (await activate(totpNow(SECRET))).status === 429 && !on());
  nextMinute();
  let r = await activate(totpNow(SECRET));
  ok("a minute later the right code turns it on, and isn't counted", r.status === 200 && on() && counted() === 0);
  let recovery = r.body.recoveryCodes;

  console.log("\n=== Codes from the app ===");
  nextMinute();
  rs = await burst(40, (i) => send("disable", wrongCode(i)));
  ok("40 wrong codes at once: five are checked, 35 refused (429)", count(rs, 400) === 5 && count(rs, 429) === 35);
  ok("…the address has used its five", counted() === 5);
  ok("…so the right code is refused, and two-step stays on", (await send("disable", totpNow(SECRET))).status === 429 && on());
  nextMinute();
  rs = await Promise.all([...Array.from({ length: 20 }, (_, i) => send("disable", wrongCode(i))), send("disable", totpNow(SECRET))]);
  ok("the right code sent last among 20 wrong ones isn't checked", count(rs, 400) === 5 && rs[20].status === 429 && on());
  nextMinute();
  r = await send("newRecoveryCodes", totpNow(SECRET));
  ok("a minute later the right code works, and isn't counted", r.status === 200 && r.body.recoveryCodes.length === 10 && counted() === 0);
  recovery = r.body.recoveryCodes;
  rs = await burst(8, () => send("newRecoveryCodes", totpNow(SECRET)));
  ok("a code already used isn't a wrong one: refused, not counted", rs.every(x => x.status === 400 || x.status === 429) && counted() === 0);

  console.log("\n=== Recovery codes ===");
  nextMinute();
  const flip = (c) => c.slice(0, -1) + (c.slice(-1) === "2" ? "3" : "2");
  const bad = flip(recovery[0]);
  rs = await burst(40, () => send("disable", bad));
  ok("40 wrong recovery codes at once: five are checked, 35 refused (429)", count(rs, 400) === 5 && rs.filter(x => x.status === 400).every(x => /recovery code/.test(x.body.message)) && count(rs, 429) === 35);
  ok("app codes and recovery codes share the five", (await send("disable", totpNow(SECRET))).status === 429 && on());
  ok("…and the right recovery code is refused without being spent", (await send("disable", recovery[0])).status === 429 && JSON.parse(A.user("olive@example.test").recoveryCodes).length === 10);
  nextMinute();
  r = await send("disable", recovery[0]);
  ok("a minute later that recovery code turns two-step off, and isn't counted", r.status === 200 && !on() && counted() === 0);

  Date.now = realNow;
})().catch(e => { console.log(e && e.stack); ok("test556 ran to its end", false); });
