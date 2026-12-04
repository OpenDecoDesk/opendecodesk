const { makeAuth, request, answer } = require("./testlib/auth-harness");
const { ok } = require("./testlib/check");

// Sign-in budgets for one account (adminAuth.js signInBudgetBlocked). A stranger who knows an email can use up that
// account's ten failures; an address that has signed in to that account in the last 30 days has its own ten, so its
// owner still gets in from where they usually are. And an owner with no email yet is one account, whatever is typed.
// The real sign-in code (testlib/auth-harness.js) with the real rate limiter on real SQL. Invented data only.

(async () => {
  // The budgets are counted in 15-minute windows by the clock: don't start in a window's last few seconds.
  const left = 900 - (Math.floor(Date.now() / 1000) % 900);
  if (left < 15) await new Promise(r => setTimeout(r, (left + 1) * 1000));
  let S = await makeAuth({ realLimits: true });
  await S.firstAdmin("Olive Owner", "olive@example.test", "correct horse battery");
  const admin = (await S.signIn("olive@example.test", "correct horse battery")).cookie;
  await S.addUser(admin, "staff", "Sam Staff", "sam@example.test", "sams own password");
  const clear = async () => { S.d1._raw.run("DELETE FROM rate_limits"); S = await makeAuth({ d1: S.d1, realLimits: true }); };
  const nextMinute = () => S.d1._raw.run("DELETE FROM rate_limits WHERE key LIKE 'rl:admin_auth:%'");
  const post = async (ip, email, key) => { nextMinute(); return answer(await S.raw["/api/admin-session"].POST({ env: S.env,
    request: request("/api/admin-session", { email, key }, { headers: { "cf-connecting-ip": ip } }) })); };
  const count = (like) => Number((S.d1.q("SELECT sum(count) n FROM rate_limits WHERE key LIKE ?", like)[0] || {}).n || 0);
  const HOME = "203.0.113.20", elsewhere = (i) => "198.51.100." + i;
  const flood = async (email, from = 1) => { for (let i = 0; i < 10; i++) await post(elsewhere(from + i), email, "a stranger's guess " + i); };

  console.log("=== A stranger uses up the owner's budget ===");
  await clear();
  ok("the owner signs in from home", (await post(HOME, "olive@example.test", "correct horse battery")).status === 200);
  await flood("olive@example.test");
  ok("ten failures from ten other addresses hold the account up from a new address", (await post(elsewhere(60), "olive@example.test", "correct horse battery")).status === 429);
  let r = await post(HOME, "olive@example.test", "correct horse battery");
  ok("the owner still signs in from home", r.status === 200 && !!r.cookie);
  ok("home is trusted for that account only: another account held up the same way stays held up there",
    (await flood("sam@example.test", 100), (await post(HOME, "sam@example.test", "sams own password")).status === 429));
  const mine = [];
  for (let i = 0; i < 10; i++) mine.push((await post(HOME, "olive@example.test", "wrong from home " + i)).status);
  ok("the trusted address has ten failures of its own, each checked", mine.every(s => s === 401) && count("rl:admin_auth_trusted:%") === 10);
  ok("…and is then held up too", (await post(HOME, "olive@example.test", "correct horse battery")).status === 429);
  ok("its failures weren't added to the strangers' count", count("rl:admin_auth_acct:%") === 20);

  console.log("\n=== An owner with no email yet ===");
  await clear();
  S.d1._raw.run("UPDATE users SET email = '' WHERE email = 'olive@example.test'");
  const statuses = [];
  for (let i = 0; i < 10; i++) statuses.push((await post(elsewhere(i + 1), "made-up-" + i + "@example.test", "guess " + i)).status);
  ok("ten guesses with ten made-up emails are checked", statuses.every(s => s === 401));
  ok("…all counted against the one account", S.d1.q("SELECT count(*) n FROM rate_limits WHERE key LIKE 'rl:admin_auth_acct:%'")[0].n === 1 && count("rl:admin_auth_acct:%") === 10);
  ok("an eleventh made-up email isn't a fresh budget", (await post(elsewhere(40), "another@example.test", "guess")).status === 429);
  ok("…nor is no email at all", (await post(elsewhere(41), "", "guess")).status === 429);
  ok("someone with an email of their own is counted as themselves", (await post(elsewhere(42), "sam@example.test", "sams own password")).status === 200);
  await clear();
  ok("the owner signs in with no email", (await post(HOME, "", "correct horse battery")).status === 200);
  for (let i = 0; i < 10; i++) await post(elsewhere(i + 1), "made-up-" + i + "@example.test", "guess " + i);
  ok("…and still does from there after strangers use the budget up", (await post(HOME, "", "correct horse battery")).status === 200);
})().catch(e => { console.error(e); console.log("test504 ran to the end without crashing: false"); process.exitCode = 1; });
