# End-to-end tests (Playwright)

These tests drive the real app in a real browser (Playwright's Chromium) against a **fresh local install**
that the suite builds on every run. They complement the jsdom/unit tests (`npm test`): those check the code
piece by piece, these check that the pieces work together as a person uses them.

Nothing here talks to Cloudflare. Every `wrangler` command the suite runs is `--local`, and no Stripe,
Shippo or email keys are used.

## Setting up (once)

```bash
npm ci
npx playwright install chromium      # the browser Playwright drives (about 150 MB, kept in your user cache)
```

## Running

| Command | What it does |
|---|---|
| `npm run e2e` | The whole suite, from scratch, headless. |
| `npm run e2e:headed` | The same, with the browser windows visible. |
| `npm run e2e -- e2e/specs/orders.spec.mjs` | One spec (the setup project runs first, because every spec needs its users). |
| `npm run e2e -- -g "Local sale"` | Only the tests whose title matches. |
| `npm run e2e:spec -- e2e/specs/orders.spec.mjs` | Same as one spec, limited to the `chromium` project's file list. |
| `npm run e2e:report` | Opens the HTML report of the last run (traces and screenshots of failures). |

Useful variables:

- `E2E_WORKERS=1` runs one test file at a time (default 3).
- `E2E_REUSE=1` keeps the install: the first run builds it and leaves it running, later runs reuse it (no rebuild,
  no first-run setup again) and never stop it. Handy while writing a test. Stop it with a normal run, which
  stops and rebuilds it, or by killing the `wrangler dev` on port 8897.
- `E2E_KEEP=1` builds from scratch as usual but leaves the server running afterwards, to look around by hand
  at http://admin.localhost:8897 (the sign-in details are in `e2e/.auth/credentials.json`).
- `E2E_PORT` changes the port (default 8897).

A full run takes a little over two minutes on a recent Mac.

GitHub runs the whole suite on every pull request and every push to main, as the `e2e` jobs of the test workflow
(`.github/workflows/test.yml`), each with an install of its own and one file at a time (with two workers the
runner's one local server fell behind); a desktop release waits for them too. `e2e main 1/3` to `3/3` split the specs
that can share an install; `e2e alone 1/2` and `2/2` split the ones that need it to themselves (`ALONE` in
`playwright.config.mjs`). To run one job's tests here:

```bash
npm run e2e -- --project=chromium --shard=2/3
```

```bash
E2E_ALONE=1 npm run e2e -- "--project=alone-*" --shard=1/2
```

When a job fails, the run's Artifacts hold its `e2e-report-…`: the HTML report, the traces and screenshots of the
failed tests, and the local server's log.

## What a run does

1. **Builds a new install** (`e2e/global-setup.mjs`, `e2e/lib/install.mjs`):
   - `e2e/wrangler.e2e.toml` is generated from `wrangler.toml` for this computer only: no Workers AI binding,
     no cron trigger, the three R2 buckets switched on (wrangler simulates them), `ROOT_DOMAIN = "localhost"`,
     so `admin.localhost` is the admin and `<shop>.localhost` each shop. Chromium sends `*.localhost` to
     127.0.0.1 by itself.
   - `e2e/.dev.vars` gets freshly generated test secrets: the setup passphrase (`PROXY_ADMIN_PASSPHRASE`),
     `SIGNING_SECRET`, `LINK_SIGNING_SECRET`, `CRON_SECRET`, `VENDOR_CREDENTIALS_KEY`. Never real keys.
   - The state directory (`$TMPDIR/opendecodesk-e2e-8897`, outside the iCloud-synced Documents folder) is
     wiped, the database is built the way `npm run setup` builds a new one (`schema.sql` plus the record that
     every migration is in it), and `wrangler d1 migrations apply --local` must then find nothing to apply.
   - `wrangler dev` starts on 127.0.0.1:8897. The suite waits until it answers, and stops it at the end
     (`e2e/global-teardown.mjs`).
2. **First run, through the pages** (`e2e/setup/first-run.setup.mjs`, the `setup` project): a wrong setup
   passphrase is refused; the real one opens *Finish setting up*; the owner chooses a name, email and password;
   the passphrase stops working; the owner signs in, adds a *Read only* role, and adds a Manager, a Back office
   user, a Production user, a Read only user and a second manager. Each of them replaces their temporary
   password at the first sign-in. The last one turns on two-step sign-in, and the test computes the
   authenticator's codes itself (`e2e/lib/totp.mjs`, RFC 6238 with node's crypto). Every user's signed-in
   browser is saved in `e2e/.auth/<role>.json`, and the generated passwords, TOTP key and recovery codes in
   `e2e/.auth/credentials.json`. Both are git-ignored and only belong to the install they were made on.
   The `shop` project (`e2e/setup/first-shop.mjs`) creates a sample shop if no shop ID starts with `zzsetup`.
   Retries and reused installs keep that shop. The Shop picker appears when a spec adds its own shop.
3. **The specs** (`e2e/specs/`, the `chromium` project) run as the owner by default. `as("staff")` etc. open
   another user's browser, `as(null)` a signed-out one. The data a test needs before it opens a page (a shop,
   products, an order) is made with the owner's signed-in session, through the same `/api/orders` requests the
   admin pages send (`e2e/lib/data.mjs`), never with the setup passphrase. The thing a test is about is done
   through the page.
   A spec that changes a setting for the whole install — the sales tax rate or mode, a feature switch — is listed
   in `ALONE` in `playwright.config.mjs` instead: each gets its own project and runs by itself, one after another,
   once every other spec has finished, so no other test reads that setting while it is changed. So is a spec that
   writes to the database from a second process (`wrangler d1 execute --local`): that process and the server share
   one SQLite file, and a write in either while the other writes fails with "database is locked".

### Things the fixtures do for every test (`e2e/fixtures.mjs`)

- **A client address per test.** The app limits sign-ins (10 a minute) and orders (20 a minute) per client
  address, which Cloudflare gives it in the `CF-Connecting-IP` header. Locally that header passes through, so
  each browser and API client says it comes from an address of its own (10.x.y.z). On the real site every
  person has their own address too. One test checks the limit itself.
- **Pictures.** Uploads go to the local R2 bucket, and their public address is
  `https://images.example.test/…` (`R2_PUBLIC_BASE`). Nothing answers there, so every browser context serves
  those addresses from the app's own `/api/image-proxy`, which reads the same bucket.
- **Links to shops.** The app writes shop links (invoice, preview, design approval) as
  `https://<shop>.localhost/…`, correct for a real install. The specs that follow them reopen them on the
  local port.

## The specs

| File | Tests | Covers |
|---|---|---|
| `setup/first-run.setup.mjs` | 8 | Setup passphrase, Finish setting up, the passphrase stops working, owner sign-in, a custom Read only role (made through the owner's session), users of every role with temporary passwords, the first sign-in password change, turning on two-step sign-in. |
| `setup/first-shop.mjs` | 1 | Checks that exactly one shop ID starts with `zzsetup`, creating the sample shop if needed. |
| `specs/auth.spec.mjs` | 17 | + Add role under Roles and permissions; Wrong password and unknown email, sign out (the server forgets the session), two-step sign-in with a wrong and a right code, a recovery code works once, the sign-in rate limit, a session ended elsewhere (the next save asks to sign in and still goes through), reload after the session ended, Sign out everywhere, Change password, what Production, Back office, Manager and Read only see and what the server refuses them, no changing your own role, a role change, disabling and enabling a user, resetting a password. |
| `specs/shops.spec.mjs` | 9 | The New shop setup wizard (name, decoration, delivery, payment, deadline, look), turning a quick blank into a product with an uploaded graphic, Go live and Publish, the shop at its own address, Shop settings as a draft with Preview, the Live / Coming soon switch, Back office has no shop setup or Publish. |
| `specs/catalog.spec.mjs` | 10 | Product categories, the product form (validation, a flat-price product, an uploaded picture that loads back, a personalised product), drafts until Publish, personalisation in the cart, a price change stays a draft until Publish, hiding a product, Read only can't change products. |
| `specs/storefront.spec.mjs` | 14 | Categories and products with prices (no card without Stripe), the cart (add, quantity, + and −, remove, survives a reload), what Place order asks for, delivery fees vs pickup, checkout by Check, Venmo and Zelle with the confirmation, a closed shop, an unknown address, the customer's invoice page (delivery choice, what's owed), a broken invoice link, design approval (approve, request changes) and a broken approval link. |
| `specs/orders.spec.mjs` | 17 | A new order on the Orders page and on Home (opened from the keyboard), every fulfillment step to completed and Include completed, payments (partial Venmo, Zelle, cash refund), Mark as paid and a discount, Edit items, cancelling a line, Local sale (and a double click makes one order), bulk due date and stage, filters, what Production and Read only may do, the invoice PDF, Void with the password asked again, Ship without Shippo. |
| `specs/inventory.spec.mjs` | 12 | A blank with colour, sizes, price and stock; stock adjustments; Receive order at landed cost; write-off; Count stock; In stock only; a count typed again during a slow save; reorder point and Blanks to order; a transfer sheet received and counted; ready-to-ship stock count; Read only vs Back office buttons. |
| `specs/production.spec.mjs` | 10 | Threads and search, a thread without a brand, spool sizes and spools in stock, hoops and decoration locations, a machine's needles threaded with the searchable thread picker (keyboard), machine maintenance, abort reasons, a design with an uploaded generated `.dst` (needle stops read and threaded), a piece run on Run Order from start to done, Production can't change threads. |
| `specs/money.spec.mjs` | 8 | Home's order cards, accounts and money entries, expenses (and Home's expenses), Revenue, Sales tax and Inventory & COGS reports, closing and reopening a month (last year's) with a payment refused while closed, downloading the accountant's CSV export. |
| `specs/settings.spec.mjs` | 9 | Business profile (admin titles, shop page, Setup status), region and time zone, the Digital products and Shipping feature switches, sales tax rate, rush fee (in a shop's cart), pricing settings, the audit log listing those changes. |
| `specs/accessibility.spec.mjs` | 41 | Every page of the admin menu reached with the keyboard only (Tab, Enter) with its own title, the menu closed and no console errors or uncaught exceptions; a visible focus ring on the menu; the storefront cart operated by keyboard without console errors. |
| `specs/gap-sales-profit.spec.mjs` | 10 | Reports → Sales by… (dates and quick ranges, shop, each Group by with every column, totals with shipping, rush and tax, the sale-date note on shipped and placed, Export CSV, the empty state, a load error, an older answer arriving last), Profit per job (lowest margin first, totals, est. marks, cost parts, sorts, Export CSV, opening the order) and the order window's Profit box, Gift card liability by business month, sales counted on business days in Chicago without gift cards, what Manager, Back office and Production may see, and the server's refusals. In `ALONE` (it sets the time zone and sale date). |
| `specs/gap-quickbooks.spec.mjs` | 7 | Reports → QuickBooks export: the account mapping (defaults, names saved through the page and kept, the page's and the server's refusals), QuickBooks Online files (sales receipts, Net 30 invoices, a bank file per account) and the Desktop .iif for two business days, presets, part ticks, bad and empty ranges and errors, Back office read-only, Production nothing, and Bookkeeping switched off. In `ALONE`. |
| `specs/gap-giftcard-tile.spec.mjs` | 4 | Global settings → Gift cards' sell-online tick without card payments (disabled with its note, Save sends it off while the amounts save, the server refuses selling online) and with card payments answered ready (the tick works, this Stripe-less server still refuses); the shop's Gift card tile (first in Products or its own section, the price range, opened by click and keyboard, never in the cart, none when off, without Stripe or in preview). In `ALONE`. |
| `specs/gap-capacity.spec.mjs` | 8 | The capacity calendar: Global settings → Scheduling (the page's refusal, the chunk at 20 then 15, the other times and plan weeks, jobs rounded up to whole chunks), the calendar with nothing set up, people and a machine added through Availability with their weekday hours (the window's refusals, Edit, the grid of booked and available chunks, "off"), a one-day exception and Back to usual hours, paid orders as jobs in due-date order with a LATE flag and unpaid ones only when included, a shop's "Show the soonest date in the cart" tick and the cart's soonest ship date, Production read-only (the server refuses its changes), and removing the people and machine. In `ALONE` (it changes Scheduling, the time zone and the decoration types). |
| `specs/gap-supplies-timeclock.spec.mjs` | 9 | Inventory → Supplies (a new supply and its checks, Receive at a cost with the average following, Count, Adjust with a reason, the history and Void, the usage rules with a product's own rule beating the type's), the Time clock switched on and Production's hourly rate, clocking in and out from the menu bar with job time opening and closing on the Run order (and a running job stopped on clock out), Production and Back office on Supplies without costs, Settings → Timesheets in Chicago (the sheet, labor at the rate, the checks, Void, CSV), Labor and Supplies in the order window's Profit box, and both features switched off. In `ALONE` (it changes the features, the time zone, the usage rules and a rate). |
| `specs/gap-job-ticket-menu.spec.mjs` | 12 | Print job ticket on an order's row (the header, each line's sizes, decorations and barcode, no money, the barcodes decoded as Code 128), scanning on the Run order (the Scan box, "/", a scanner's fast keys anywhere, any case, Show all, unknown and malformed scans, an order not on the Run order opened on Orders), Open order and Print job ticket on the cards, Dates… on an unpaid order, the menu for Admin and Production (Sales and Leads dropdowns, the phone sheet at 375 px), Discount codes and Email campaigns pages and the old links, the shop's per-shop Net 30 tick, and Transfers in the Inventory menu straight after sign-in. In `ALONE` (it changes the time zone, the decoration types, Global Net 30 and the Email campaigns switch). |
| `specs/gap-click-after-typing.spec.mjs` | 5 | A button pressed straight after typing still counts, once, when the window redraws as the field is left: Edit items (Save changes, the next line's quantity, Remove, Cancel) at desktop width, at 375 px and by touch, a quote's Save; sliding off the button does nothing, and a window the change opens comes first. |
| `specs/gap-two-people-editing.spec.mjs` | 3 | Two people editing the same order or product: one's own saves in a row never ask; someone else's change is told, with Back to my changes, Load theirs and Save mine anyway, in Edit items (also at 375 px), Shipping information, Edit customer info, Rush, Dates and the product form. |
| `specs/gap-long-words-fit.spec.mjs` | 4 | One long word in every name: the shop page, cart, confirmation, quote, invoice and design approval never scroll sideways, nothing leaves its card or column, amounts stay on one line and every text has enough contrast, at 375 px and desktop width, with three shop colours; staff's quote page at 375 px. |
| `specs/gap-orders-readable.spec.mjs` | 2 | Every word on the Orders page (list, all shops, board, an empty search) has at least 4.5:1 against what is behind it, at desktop width and at 375 px. |
| `specs/gap-connection-readable.spec.mjs` | 12 | Every word on Settings → Website connection has at least 4.5:1 against what is behind it, at desktop width and at 375 px: 31 screens of the desktop program and the website, with made-up answers; the connection's warning under the menu (on paper too) and its state on the menu; and what the admin and Get started say while they load or when they can't. The card scrolls, its bar in view, and never the page: with several parts open, with only the last one open, at both widths; under the notice bars, on a small phone and in a very low window the wheel still reaches everything, and on paper the whole card prints. |

None is marked as an expected failure: every test checks behaviour that works.

Tests in a file run in order; files run side by side (3 workers) on the same install. Every test makes its own
data with unique names, so a file passes on its own as well as with the others, and tests never assert
install-wide totals that another file changes. A test that changes an install-wide setting (sales tax rate,
rush fee, pricing, a feature switch) sets it back in a `finally`, and picks values that can't disturb the others
(shops made by `makeShop` are tax-exempt; only the Digital products switch is toggled; the time zone stays UTC).
Nothing is retried on your computer: a flaky test is a bug to fix. On GitHub a failed test runs once more, as its
slower runner shows timing faults a fast machine hides; a test that passes the second time is listed as "flaky" in
the run's summary and report, to be fixed, and one that fails twice fails the run.

## Bugs the suite found, now fixed

The first version of the suite found these and pinned each with a test of the correct behaviour (marked as an
expected failure). They are fixed, and those tests now pass like any other:

1. **Users → Roles and permissions → Add role always answered "No such role."** The page sends its credential as
   `key` with every request, and `saveRole` read `key` as the role to change. The role to change is now `roleKey`.
   (`specs/auth.spec.mjs`)
2. **Shop setup, Designs and Graphics broke when chosen from the menu while a shop existed:** `adminRoute`
   assigned to `const raw`. (`specs/accessibility.spec.mjs`)
3. **A new install without a Shippo key couldn't save Global settings,** because Shipping starts switched on.
   Only switching Shipping on now needs the key and the ship-from address. (`specs/settings.spec.mjs`)
4. **Paying in full from 💰 Payments left the order row "Unpaid"** until a reload. Money actions now return the
   order's paid state, and the row follows it. (`specs/orders.spec.mjs`)
5. **On a published shop, the Live switch only changed the draft.** It now changes the published copy too, so
   "Show coming soon" stops orders at once. (`specs/shops.spec.mjs`)
6. **A new shop answered 404 at its own address** for up to 5 minutes. Creating a shop now refreshes the catalog.
   (`specs/shops.spec.mjs`)
7. **The order confirmation promised an email** even on an install that can't send one. It now says so only when
   email is set up. (`specs/storefront.spec.mjs`)
8. **The shop bar's Publish button stayed "✓ Published"** for up to 15 seconds after a product was saved. It now
   follows the page's own publish state. (`specs/catalog.spec.mjs`)

Also seen, not marked: Edit items' "+ Add item" can miss a click straight after typing a quantity (the
quantity's `change` redraws the rows between mouse-down and mouse-up); Run Order and Machine files log console
errors when no send-agent is running (a CORS error for `127.0.0.1:8787/ping` and a 503 from
`/api/agent?op=status`), which the accessibility spec allows on those two pages only.

## Not covered, and why

- **Card payments, carrier rates and labels, email** need Stripe, Shippo or an email provider. The suite checks
  that card isn't offered, that Ship says carrier shipping isn't set up, and that the invoice window shows its
  link when it can't email. Card checkout, webhooks, labels and sent mail are not tested.
- **The install-wide Storefront, Production, Bookkeeping, Shipping and Design approval switches** are not
  toggled. Other files use those pages at the same time. Only Digital products is toggled, and Shipping's refusal
  is checked.
- **Saving Global settings with its Save button** (bug 3). The settings spec sends the request the button sends
  and checks what the pages then show.
- **Require two-step sign-in for everyone** would change every later sign-in of the shared users.
- **Configurable products** (customer picks from options) and **pick-list personalisation** need graphics,
  tier prices and a stitch file per word. Only typed-in personalisation is tested.
- **Embroidery machines and the send-agent** (machine scan, stitch counts, Send to machine) need hardware.
- **Vendor connections, PDF/CSV imports, AI invoice reading** need outside services or vendor files.
- **Reconcile, Account viewer, Shop rate, recurring expenses, receipt uploads, Copy from another shop, mockup
  dragging, run abort and the run-times report, order import, rush on an order, packing labels.** Left out to
  keep the suite to a couple of minutes. They are the next candidates.
- **The desktop edition** (`desktop/`) runs the same pages in another shell; not driven here.
- **axe-core** is not used: it would be a new dependency. The accessibility spec checks keyboard reach, focus
  and console errors instead.

## Writing a test

- `import { test, expect, openAdmin, … } from "../fixtures.mjs"`. Make data with `api(action, body)`,
  `makeShop(api, …)` and `placeOrder(page, shop, …)` from `../lib/data.mjs`, and do the thing under test
  through the page.
- Use unique names (`uniq("Sample Tee")`, `slug("shop")`). Other files run against the same install at the same
  time, and with `E2E_REUSE=1` earlier runs' data is still there.
- Prefer roles, labels, ids and `data-*` attributes. When only text works, say so in a comment.
- No fixed sleeps; `expect(...)` waits. `openAdmin(page, hash)` always loads the page afresh.
- Customer pages: use `as(null)`, not `browser.newPage()`, so the customer gets their own client address.
- Invented data only: Example Club, Sample Tee, Test Thread Co, `@example.test`.
- Never commit `e2e/.auth/`, `e2e/.results/`, `e2e/.report/`, `e2e/wrangler.e2e.toml` or `e2e/.dev.vars`;
  `.gitignore` already keeps them out.
