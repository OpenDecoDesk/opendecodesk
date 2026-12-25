# Contributing

Thanks for looking. This codebase grew for a long time before it was opened up, so it
has habits. Following them matters more here than in most projects, because a lot of the safety
comes from doing the same thing the same way everywhere.

## Getting set up

```bash
npm ci
npm test                                 # every test; takes a few minutes
bash scripts/scan-private.sh --strict    # must exit 0
```

GitHub runs the same three on every pull request and every push to main, and the end-to-end browser tests too
(`npm run e2e`, see [e2e/README.md](e2e/README.md)), split into jobs that run side by side. `TEST_SHARD=2/4 npm test`
runs the same quarter of the test files as the job `test 2/4`. On Linux, so on GitHub, `npm test` stops any one test file
after 5 minutes and fails it as timed out (macOS has no `timeout` command, so a run there has no limit).

### Coverage: new lines need tests

```bash
npm run coverage                         # every test, then line coverage and the check on your new lines
```

A pull request needs at least **80% of its new and changed code lines run by the unit tests** (the `coverage` job).
The report names the lines that weren't run. It measures `functions/`, `src/`, the scripts at the top of `public/`,
`desktop/` and `scripts/`, uncommitted work included, against where your branch left `origin/main` (`--base` names
another). Only the `test*.js` files count: the browser tests don't. It measures lines that ran, not whether a check
would catch a mistake in them. Most tests paste source into `new Function`, which ordinary coverage tools can't see,
so `testlib/coverage/` matches what ran back to the files by their text; a changed line inside a block that appears
word for word in two places can be reported as not run.

After the suite finishes, `coverage-log.yml` puts the numbers in a comment on the pull request, and for each merge to
main adds a line to `coverage-history.csv` on the `coverage-log` branch.

You don't need a Cloudflare account to work on it. The tests run the real code against a real
SQLite database in memory (`sql.js`) and the real pages in `jsdom`.

To click around the admin on your own computer:

```bash
node scripts/admin-local.js     # then open http://localhost:8790
```

It runs the admin against a throwaway database built from the real migrations, with sign-in
stubbed out. Add `--sign-in` to get the real sign-in, users and roles instead (it prints the
passphrase for the first sign-in). One empty shop; uploads, Stripe, Shippo and email aren't wired; everything is gone
when you stop it. (The real site decides "am I the admin?" from the hostname, which is why
`wrangler dev` on localhost only ever shows the generic page.)

Run one test with `node test107_storefront_switch.js`.

After editing `public/admin.js`, check it still parses as a classic script:

```bash
node -e "new Function(require('fs').readFileSync('public/admin.js','utf8'))"
```

## How the tests work

There is no test framework. Each `test*.js` file is a plain Node script.

### A test passes or fails by what it prints

A check is a line `description: true` or `description: false`. In a new test, use
`testlib/check.js`, which always prints a boolean and also makes the file exit non-zero on a
false check:

```js
const { ok } = require("./testlib/check");
ok("a new install has it on", (await lib.getFeatures(d1)).storefront === true);
```

(Older tests define the same `ok` themselves, as `console.log(d + ":", !!c)`.)

`run-tests.sh` runs every `test*.js` and **fails if a file exits non-zero or prints a line ending
in `false` (with or without the colon), `: 0`, `: undefined`, `: null`, or a colon with nothing
after it.** The last four are what `console.log("desc:", a && b)` prints when `a` is 0, undefined,
null or an empty string — so a check written that way still fails — but print a boolean anyway:
`!!(a && b)`, or `ok(…)`. So:

- A check that prints `false` fails the build even though nothing threw.
- Never print a line in any of those shapes for any other reason (a log message, a dumped value,
  a heading ending in a colon). `test272` checks the runner's pattern.
- A check must be able to fail. Read the description as a sentence and make sure the condition
  really tests it. Avoid `|| true`, and avoid conditions that pass when the thing is missing.
- Write the description as the behaviour in plain words — the output of a test file should read
  like a specification.

### A new test loads the real modules

`testlib/real-modules.js` loads the server's files with their real imports, so a test needn't know which files they
are made of. Replace only what the test has to: who is signed in, and calls to the outside.

```js
const { realModules } = require("./testlib/real-modules");
const { signedInAs } = require("./testlib/roles");
const M = await realModules({ replace: {
  "functions/_lib/adminAuth.js": signedInAs("staff"),                     // Back office; the permissions are the real ones
  "functions/_lib/email.js": { sendInvoiceEmail: async () => true },      // every other name in email.js stays real
} });
const { onRequestPost } = await M.load("functions/api/orders.js");
const { insertOrder } = await M.load("functions/_lib/db.js");             // the same db.js that orders.js uses
```

Each `realModules()` starts with nothing remembered, as a new Worker does. A name the file doesn't export is refused.
Calls inside a replaced file still reach its own functions, so replace what the code under test imports. For a whole
request with the real sign-in, through the router, use `startWorker()` in `testlib/query-count.js`. `test299`,
`test331`, `test343` and `test466` were changed over to this as examples; the others can stay as they are.

### Older tests glue the source files together, with imports removed

Most tests were written before that and load the real source like this:

```js
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "")
                          .replace(/export (async function|function|const)/g, "$1");
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + stubs + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/api/orders.js")) +
  "\nreturn onRequestPost;")();
```

Every file's contents end up in **one scope**. That has consequences for the code you write in
`functions/`:

- **Use only `export function`, `export async function` and `export const`.** `export default`,
  `export { a, b }`, `export class` and `export let` are not stripped and will break every test
  that loads the file. Imports must be the `import { … } from "…"` form — a namespace import
  (`import * as x`) or a default import is not stripped. (`src/worker.js` is the exception: it is
  the real module entry point, and tests import it properly.)
- **Top-level names must be unique across files.** Two files that both declare
  `const MAX_BYTES` can't be loaded into the same test. Give module-level helpers distinctive
  names; the convention is a trailing underscore for private helpers (`cashoutNetCents_`).
- **A new import can break tests you didn't touch.** If `orders.js` starts calling a function from
  a new file, every test that glues `orders.js` together without that file gets a `ReferenceError`
  — but only when the new code path actually runs. If your new function is called on a common
  path, either put it in a file the harnesses already include (most include `db.js`,
  `hostConfig.js` and `http.js`) or update the harnesses. A small file with **no imports of its
  own** is the easiest thing for a test to add.
- **Some tests replace functions one at a time** (a stub declared before the real source, or the
  real source declared after a stub). Renaming or re-ordering a function can change which one wins.
- The regex only strips an import whose braces close before `from`. Keep imports in that shape.
- **Access checks fail closed in a harness, too.** A harness usually stubs the sign-in
  (`const requireAdmin = async () => null;`) and leaves `adminAuth.js` out. The permission checks in
  `orders.js` (costs and expenses shown, step changes, the extra checks inside an action) then find
  no `adminCan` and **refuse**, as they would for a request nobody signed in to — they never fall
  back to "allowed". Sign the harness in as a built-in role with `testlib/roles.js`, which declares
  `adminUser`, `adminLevel` and `adminCan` from the real role tables (`permissions.js`):

  ```js
  const { adminAs } = require("./testlib/roles");
  const api = new Function("const requireAdmin = async () => null; const adminActor = () => 'test';\n" +
    adminAs() + "\n" + /* … */ strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
  ```

  `adminAs("staff")` signs in as Back office; `adminAs({ roleFrom: "globalThis.__role" })` reads the
  role on every request. Don't add a branch to production code that only a harness takes; `test273`
  keeps `orders.js` free of "no `adminCan`, so allow".

`testlib/d1-shim.js` gives tests a database with the same interface as D1
(`prepare().bind().first()/all()/run()`, `batch()`), and it is strict about the things D1 is strict
about — binding `undefined` throws. `testlib/mail-mock.js` captures email.

### A test mustn't depend on when it runs

- **Limits and two-step codes.** The sign-in limits count per clock minute, 5 or 15 minutes, and a two-step code lasts
  30 seconds, so a test that uses a limit up fails now and then: whenever one of those ends half-way through it. Put
  `require("./testlib/steady-clock.js");` first. It starts the test's clock just after a quarter of an hour.
- **"The answer doesn't hold this price."** An answer holds time stamps, and `10:20:44.250Z` holds 4.25. Use an amount
  no time can look like: two digits of 60 or more before the point, such as 84.25.
- **Fixed dates next to "now".** A test that looks at "all of 2026" and also records something today stops finding it when
  the year is over. Give the record its own date, or start the test's clock on one:
  `require("./testlib/steady-clock.js").startAt("2026-12-15T15:00:01Z");`.

### What to test

Test behaviour through the real handler wherever you can: post the request an admin's browser
would send and look at the database afterwards. When you add an admin action, also add it to the
list in `test106_features.js` ("No action can be forgotten") — that test fails for any action that
is neither behind a feature switch nor on its always-on list.

## Moving actions out of `orders.js`

`functions/api/orders.js` answers nearly every admin action, one `if (body.action === …)` after another. An area can
move to a file of its own; `functions/_lib/boardViewActions.js` (the board's ⚙ Views) is the pattern. Move one area
at a time, and change nothing else in the same commit:

1. Pick actions that stand together and use few of the handler's own helpers.
2. Make `functions/_lib/<area>Actions.js` (keep that ending: the tests find the files by it; and never in
   `functions/api/`, which holds the addresses). It exports `<area>Action_(ctx)`, which starts by taking what it uses
   out of `ctx`, then holds the `if` blocks as they were, each still starting with its own `requireAdmin(…)`. It
   imports what it needs from `db.js` and the other `_lib` files itself.
3. In `orders.js`, at the same place, leave one line that names the actions:
   `if (["listThings", "saveThing"].includes(body.action)) return thingAction_(actionContext_());`. If the area uses a
   helper of the handler that `actionContext_` doesn't pass yet, add it there. Take the imports it no longer uses out.
4. `ACTION_PERM`, `FEATURE_ACTIONS`, `NO_MONTH_ACTIONS` and `periodGuard` stay where they are: they are checked by the
   action's name, before or apart from the action itself.
5. Tests that run a moved action from pasted source, or read every action's text, take `ordersSource()` from
   `testlib/orders-source.js` in place of `read("functions/api/orders.js")`; it joins `orders.js` and every
   `…Actions.js` file it imports. Tests that never reach a moved action need no change. `test602` checks each
   such file: no address of its own, shipped in both versions, every action behind its permission.
6. Write down what the actions answered before the move (as `test601` does: each role, no session, the number of
   queries, the audit entries) and check that it is the same after.

## The rules the code keeps

### Database changes are migrations — and `schema.sql` follows

- Every change to the database is a **new** file `migrations/NNNN_description.sql`. Never edit one
  that has been released.
- Make the **same** change in `schema.sql`, which builds a new install in one go. `test33` fails
  if `schema.sql` and "all the migrations applied" ever differ.
- Then run `node scripts/migration-list.mjs`. It rewrites `functions/_lib/migrationList.js`, the list
  of migrations the Worker ships so it can tell when its database hasn't had them all
  (`functions/_lib/migrationCheck.js`). `test225` fails while the list and the folder differ.
- Prefer additive changes (a new nullable column, a new table). A migration that rebuilds a table
  must rename the old tables first, parent last, so dropping them can't cascade — see the header
  of `migrations/0006_ledger_integrity.sql`.
- Code must tolerate running briefly against a database that hasn't had the newest migration
  (deploys and migrations aren't atomic). Several readers already catch "no such column".

### Money is whole cents, and `db.js` is the only converter

- Money is stored as INTEGER cents in columns named `…Cents`.
- Handlers and pages pass and receive dollars; **`functions/_lib/db.js` is the only place that
  converts** (`toCents` / `fromCents`). Don't multiply by 100 anywhere else.
- Add money in cents. Never sum floating-point dollars.
- "Is it paid?" is always computed from the payments ledger (`refreshPaidStatus`). Never set
  `orders.paid` directly. What an order comes to is `orderAmounts()` — don't re-derive it.
- Sales tax is worked out once per line, by `splitTaxInclusive` / `addTaxExclusive`. Don't write
  another formula.

### Dates

An unset date is `NULL`, never an empty string. Test with `IS NULL`.

### Nothing financial is hard-deleted

Orders, payments, expenses and stock movements are **voided** or soft-deleted, and every report
filters them out. If you add a report, exclude voided and test orders
(`o.isTest = 0 AND o.voidedAt IS NULL`).

### Destructive actions are audited first

For an action that removes or rewrites something that matters — a void, a refund, a discount, a
date change, a setting that takes features away — write the audit row **before** the change, with
the values being replaced, and **refuse the action if the audit row can't be written**:

```js
const auditErr = await auditStrict({ orgId, orderId, action: "order.voided", detail: { before } });
if (auditErr) return auditErr;       // 503 — nothing was changed
await voidOrder(env.DB, orderId, reason);
```

Routine changes use `audit(...)`, which is written alongside. Either way, record what changed
(`{ field: { from, to } }`), never a secret.

### Closed months

An admin write that could change a closed month's numbers must go through `periodGuard()` in
`orders.js`.

### A request makes at most 45 database queries

Cloudflare's Free plan stops a request at 50 D1 queries (paid: 1,000). A `db.batch()` counts as one, however many
statements it holds; the sign-in check, and work left to `waitUntil()`, count too. So the budget is **45** for any
request, whatever the size of the order or the selection:

- No query inside a loop over lines or orders. Read them all at once (`IN (SELECT value FROM json_each(?))`), and
  write them in one `db.batch()`.
- `src/worker.js` gives each request its own view of the database (`runDatabase` in `db.js`): the settings are read
  once, and reads asked for together (`Promise.all`) go as one batch. It is dropped with the request. An action that
  saves settings calls `forgetSettings()` first, so it builds on what is saved now.
- Work that can't fit takes what it can, answers with what is `left` (or `more: true`), and the page sends the rest
  or says there is more. `queriesLeft()` says how much room there is.

`testlib/query-count.js` counts one request through the real Worker, as a new isolate serves it, and
`testlib/budget-shop.js` is a shop with everything switched on. test566 to test568 hold the requests to the budget:
add yours there. When one goes over, print its `log` to see each query.

### Admin actions

- Check the caller with `requireAdmin(env, host, body.key, request, …)` before anything else.
- If the action belongs to an optional feature, add it to `FEATURE_ACTIONS` in `orders.js`.
- Validate on the server. The browser's checks are a convenience.
- Error messages a customer can see must be written for a customer. Internal error text is
  logged, not returned.

### In the page

- Escape everything that came from a person or the database with `escapeHtml()` before it goes
  into HTML.
- No inline `onclick="…"` (or any `on…=""`) and no inline `<script>`: the Content Security Policy
  runs neither. In the admin, give the element `data-admin-action="name"` (or `data-admin-change`,
  `-input`, `-submit`, `-keydown`), add `name` to `ADMIN_ACTIONS_` at the top of `admin.js`, and put
  the values it needs in `data-` attributes (read as `this.dataset`). `test249_no_inline_scripts.js`
  checks it.
- A pop-up closes from a button or Escape, never from a click outside it (a test guards this).
- `public/admin.js` and `public/storefront.js` (the page's script) are classic scripts sharing one global scope;
  there is no bundler.

## Style

Match what's around you.

- Plain JavaScript, no dependencies added without a very good reason, no build step.
- Comments explain **why**, and what would go wrong otherwise. Write them for the next person who
  has never seen this code before.
- Plain language in everything a user reads. The people using this run small shops.
- Keep business-specific things out: no real names, domains or addresses, not even in tests or
  comments. `scripts/scan-private.sh --strict` must stay clean. (It checks for keys and account ids;
  to have it check for your own private words too, see `scripts/scan-private.words.example`.)
- Small commits, each passing `npm test`.

## Documentation

If you change behaviour that `README.md` or `docs/` describes, change them in the same commit.
Only write down what the code does — if you haven't checked it, don't claim it.

## Releases

The desktop program's releases are described in [docs/desktop.md](docs/desktop.md#a-release).

**A web release** (the Cloudflare version; tags `web-v<version>`). Its version, `YYYY.MM.DD.NN` like the
desktop program's, is written into the code, in `functions/_lib/version.js`, so every copy knows what it
runs, including one made with the Deploy button (fresh history, no link back) — a build without a
version says `dev` and never checks for updates. Main only takes changes through a pull request, so the
version goes in with the release notes:

1. On a branch, run `npm run web:version`. It writes today's UTC date and the day's next build number
   (`01` unless a `web-v<today>.NN` tag exists) into `functions/_lib/version.js`.
2. Write what's new in `WEB_RELEASE_NOTES.md`, with that version in its heading, and anything a shop
   has to do by hand. Open the pull request and merge it once its checks pass.
3. On GitHub: **Actions → Web release → Run workflow**, on `main`, with **Publish a release** ticked.
   It checks the version is a real one, isn't released yet, is newer than every web release and is
   named in the notes, runs the whole test suite, then tags that commit `web-v<version>` and publishes
   the release **OpenDecoDesk web <version>** with the notes. Unticked, it only does the checks. A
   web release is never marked as GitHub's "latest" release: the website's desktop download buttons
   follow that one.

Installs on the web then see the new release within a day (Global settings → Updates;
[docs/operations.md](docs/operations.md#which-version-you-run-and-the-update-check)).

## Licence

Contributions are accepted under the project's licence, AGPL-3.0 (see `LICENSE`).
