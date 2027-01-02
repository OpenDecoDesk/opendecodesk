# How it's built

A description of the code as it is, for someone who wants to change it or judge it. File names are
given so each statement can be checked.

## The pieces

OpenDecoDesk is **one Cloudflare Worker** (`src/worker.js`, configured by `wrangler.toml`) with:

- **Static assets** — everything in `public/`: one page (`index.html`, its script `storefront.js`) that
  is the storefront, and `admin.js`, the admin panel, loaded only on the admin address. Plain JavaScript, no framework and
  no build step. Only `public/` is ever served; nothing else in the repository is reachable.
- **An API** — `/api/<name>`, each one a file in `functions/api/`. The Worker only runs for
  `/api/*`; pages and pictures are served without it.
- **A D1 database** (SQLite) — the system of record for everything.
- **Three R2 buckets** — public pictures, private receipts, private design files.
- **A Durable Object** — a mailbox for the optional send-agent relay.
- **A cron trigger** — hourly, for the morning roll-up ([operations.md](operations.md)).

There is no other server, queue or cache service.

## How a request flows

1. A browser opens `https://league.myshop.com/`. Cloudflare serves `public/index.html` directly.
2. The page calls `GET /api/catalog` with **no shop named in the request**.
3. The Worker's router (`src/worker.js`, `ROUTES`) hands it to `functions/api/catalog.js`.
4. `catalog.js` loads the cached catalog (`functions/_lib/catalogCache.js`) and classifies the request's
   **hostname** (`functions/_lib/hostConfig.js`, `classifyHost`): the admin host, a shop
   (`locked` to one shop id), the root domain, or unknown.
5. It answers with that one shop's name, products and prices — or "admin", or an error for an
   address that isn't a shop. The page draws what it was told.
6. When the customer orders, the page posts to `/api/orders`. The server prices every line from
   the database itself, saves the order, and emails the confirmation after responding.

The admin works the same way on the admin host: `index.html` learns it is the admin, loads
`admin.js`, and every admin screen is a POST to `/api/orders` with an `action` name (the larger
upload and sign-in flows have their own endpoints).

`orders.js` checks the request (its host, the feature switches) and then answers the action itself or, for an area
that has moved to a file of its own, hands it on to `functions/_lib/<area>Actions.js` with one object holding the
request and the helpers the actions share (`actionContext_`): the sign-in check, the permission check and the audit log.
Such a file has no address: only what `ROUTES` lists does. So far that is the board's views (`boardViewActions.js`);
[CONTRIBUTING.md](../CONTRIBUTING.md#moving-actions-out-of-ordersjs) says how to move the next.

### The catalog cache

Reading shops and products from the database on every page view would be wasteful, so the public
catalog is cached with the Cache API, in two kinds of entry: `getCatalogData(env)` gives the small
**meta** entry (each shop's published address, the settings, the feature switches — what nearly every
request needs) and `getCatalogShop(env, orgId)` gives **one shop** with its products, built from that
shop alone the first time it's asked for. Every key contains a **version number** kept in the
database. **Publish** adds one to the version, so every later request uses new keys — nothing has to
be purged. The version itself is held in memory for 30 seconds, and a cached entry expires after 5
minutes regardless. If the database can't be read, the last cached copy of that entry is served.

Settings that the storefront needs (business profile, region, sales tax, feature switches) travel
in the cached meta entry, and saving them bumps the version, which is why they don't need Publish.

Orders are **not** priced from the cache's prices as shown in a browser: `priceItem()` in
`functions/_lib/db.js` prices each line on the server when the order is placed.

### The Orders list

The Orders page draws 300 orders at a time, so it loads 300 in full. Every other order in the chosen dates (up to the
newest 2,000) comes as a **summary**: only what the page's search, counts, totals and blanks breakdown read
(`getOrdersPage` in `db.js`, `summariesOf_` in `orders.js`). The page keeps the summaries apart from the loaded orders
(`window._ordersRest` and `window._ordersCache`), so a window that opens an order never meets half of one. Anything that
needs a summary's order in full — drawing it, the export, a label sheet — asks for it first (`ordersLoadFull_` in
`admin.js`, `getOrdersByIds` with `lean`). Dates with 300 orders or fewer load whole, with no summaries. A new field the
list totals or searches by has to be added to the summary too; `test604_orders_page_summaries.js` compares the page
with one that loads everything.

## The files

```
public/index.html         the storefront page, and the shell the admin loads into
public/storefront.js      the storefront page's script
public/admin.js           the admin panel (loaded only on the admin host)
public/admin-customers.js the admin's Customers page (loaded by admin.js the first time it is opened)
public/admin-quotes.js    the admin's Quotes page (loaded the same way)
public/admin-digitizing.js  the outside-digitizing records on an order and a quote (loaded the same way)
public/admin-receivables.js the Unpaid POs report (loaded the same way)
public/admin-salesreports.js the Sales by…, Profit per job and Gift card liability reports (loaded the same way)
public/admin-quickbooks.js the QuickBooks export page and its account mapping (loaded the same way)
public/admin-garments.js  the check-in window and slip for a customer's own garments (loaded the same way)
public/admin-capacity.js  the Capacity calendar: the week's grid, the planned jobs and the Availability panel (loaded the same way)
public/admin-supplies.js  the Supplies page: stock, receiving, counting, history and the usage rules (loaded the same way)
public/admin-timeclock.js the Timesheets page and the menu bar's Clock in / Clock out button (loaded the same way)
public/admin-jobticket.js the printed job ticket and its Code 128 barcodes (`code128Svg`, pure) (loaded the same way)
public/admin-board.js     the Orders board (`#orders/board`): columns, rows, cards, filters, the phone layout (loaded the same way)
public/admin-board-views.js the board's views window, from the board's ⚙ Views and a role's Board views… (loaded the same way)
public/admin.css          the admin panel's styles (loaded with admin.js)
public/_headers           security headers and cache rules for every response
public/vendor/pdfjs-6.5.438/  Mozilla's pdf.js, vendored, for reading vendor invoices
public/vendor/fonts-1/    the page's fonts (a folder's name changes with its files: cached for a year)

src/worker.js             the Worker: routes /api/<name>, runs the hourly cron

functions/api/            one file per endpoint
  catalog.js                who am I, and what do I sell
  orders.js                 placing an order, and every admin action (some in _lib/<area>Actions.js)
  checkout.js               starts a Stripe Checkout for an order's balance
  stripe-webhook.js         payments, refunds, disputes and payouts from Stripe
  shipping.js               carrier rate quotes (signed)
  shippo-label.js           buying and reprinting shipping labels
  admin-session.js          sign-in and sign-out
  admin-2fa.js              setting up two-step sign-in
  upload.js                 picture uploads (admin)
  customer-design.js        a customer's own design, uploaded from the shop page
  invoice.js                a customer's invoice page: choosing delivery, paying (token-gated)
  estimate.js               a customer's quote page: seeing it, accepting it or asking for changes (token-gated)
  receipt.js, design.js     private file uploads and signed download links
  verify.js, upload-verify.js   the customer's design-approval page
  image-proxy.js            fetches a stored picture for the admin's mockup editor
  daily-digest.js           the morning roll-up
  agent.js                  the send-agent relay

functions/_lib/           shared code
  db.js                     every database query, and all money arithmetic
  (db.js also holds)        the decoration types (the registry), their price rules, and what a graphic or
                            order line is decorated with: pure, no database
  hostConfig.js             which host is this (admin / shop / root / unknown)
  catalogCache.js           the cached catalog
  adminAuth.js, access.js, totp.js   sign-in, sessions, Cloudflare Access, two-step codes
  rateLimit.js              rate limiting
  quoteToken.js             signed shipping quotes
  email.js                  every email
  catalogValidation.js      checks on shop and product fields
  fileUpload.js             size-capped reading and file-type checks
  imageInfo.js              an image's pixel size, read from its header
  customDomain.js           attaching a shop's hostname
  deliveryCheck.js          tracking lookups
  setupStatus.js            what is configured
  desktop.js                the desktop version's start-up step (locked features, the default shop)
  quickbooks.js             the QuickBooks files: Online CSV and Desktop IIF, built from plain rows (pure:
                            no database, no imports), and the check that every IIF transaction balances
  capacity.js               the capacity planner and the ship-date estimate (pure: no database, no imports;
                            orders.js and catalog.js hand it plain rows from db.js)
  board.js                  the Orders board's steps, facts and the checks on a saved view (pure: no imports)
  boardViews.js             the built-in board views and their seed (pure: no imports)
  boardViewActions.js       the admin actions on the board's views, moved out of orders.js (below)
  …

migrations/               every change to the database, in order
schema.sql                the whole database for a new install
scripts/setup.mjs         the installer
scripts/admin-local.js    the admin on your own computer against a throwaway database (`--sign-in` for the real sign-in)
desktop/                  the desktop version (docs/desktop.md): the Electron window (main.js),
                          the Worker run by Miniflare (server.js), the database set-up (migrate.js),
                          the R2 buckets as plain files (files.js, r2-files-binding.mjs),
                          the version (version.js)
test*.js, testlib/        the tests
```

## The data, in outline

About fifty tables (`schema.sql`). The main groups:

- **Shops and catalog** — `orgs`, `products`, `graphics`, `locations`, and the links from products
  to blanks and designs.
- **Orders** — `orders`, `order_items` (each line keeps the name, price and tax it was sold at),
  `order_payments` (the payments ledger), `shipping_labels`, `design_verifications`.
- **Customers** — `customers` (name, company, email, phone, address, notes, a tax exemption). An
  order points at its customer with `orders.customerId`, which is empty for an order that has none;
  the order still keeps the name and contact it was placed with.
- **Quotes** — `estimates` (one quote: its customer and shop, status, message, expiry, the emailed
  link's token, and the tax as it was when sent) and `estimate_items` (its lines: products, custom
  lines and fees, each with the price it was quoted at). A converted quote points at its order
  (`estimates.orderId`). In the code a quote is an **estimate** — tables, functions, actions and the
  `?estimate=` link — because "quote" already means a signed shipping-rate quote
  (`functions/_lib/quoteToken.js`); only the words people read say "quote". A product's quantity
  breaks are a column of `products` (`qtyBreaksJson`).
- **Fundraising** — no tables of its own. A shop's fundraiser is a column of `orgs`
  (`fundraiserJson`: empty for none, else the mode — a percent in basis points or an amount per
  piece in cents —, who it supports and whether the shop page says so). Each order line keeps what
  it raised in `order_items.fundraiserCents`. A payout to the group is an ordinary expense tied to
  the shop (`expenses.fundraiserOrgId`), in the built-in category whose `systemKey` is
  `fundraiser_payout` (Schedule C other expenses: line 27b from the 2025 form, 27a before), as `sales_tax_paid` is the built-in
  category for sales tax paid.
- **Discount codes** — `discount_codes` (the code, upper-case and unique; percent in basis points or an
  amount in cents; the shop, or none for every shop; the one email it is for, or empty for anyone; its
  number of uses, once-per-email, last day, on/off and note) and `discount_code_uses` (one row per order
  that used a code: the order, email and amount). A void or delete sets the use's `releasedAt` rather
  than removing it, and a released use no longer counts. The order itself keeps the discount in
  `orders.discountCents` / `discountNote` like any other discount. `maxDiscountCents` (migrations/0116)
  is the most a percent code takes off. Migration 0120 lets an order have several uses (unique on order and
  code), and adds `minOrderCents`, `freeShipping` and `goodsOff` to a code. A free-shipping-only code is
  stored as a 100% code with `goodsOff = 0` and `freeShipping = 1`, which `db.js` hides: it reads and saves as
  kind "shipping". What a code took off delivery is kept in `orders.shippingDiscountCents`, and every
  owed/balance calculation (JavaScript and the SQL twins) subtracts it from shipping. `combineDiscounts_`
  works out several codes at once: percent codes add (capped at 100%, each with its own max), then amount
  codes, then free shipping once. The setting `discountRules` `{ multiple }` allows more than one.
- **Gift cards** (migration 0120) — `gift_cards` (the code, last four, the amount it started with and its
  balance, who it's for, who bought it, the order that sold it online, active or void) and `gift_card_ledger`
  (every issue, redeem, refund, adjust and void, with its amount and order; the history). A card spent on an
  order is an ordinary `order_payments` row with method `other` and `giftCardId` set, with no account, so it
  is never on the deposits list or in an account's balance. The setting `giftCards` holds the online-sale
  options. A card sold online is an order line with productId `__giftcard__`, which is left out of revenue,
  tax, fundraising, cost and production.
- **Net 30 terms** (migration 0121) — no table of its own. `customers.allowNet30` (may pick Net 30 at
  checkout) and `customers.termsDays` (their days; NULL means the default). On `orders`: `net30`, `poNumber`
  (empty for none), `poTypedAt` (when the customer typed it), `poAcceptedAt` / `poAcceptedBy` (staff accepted
  it, or typed it themselves), `termsDays` (NULL means the default) and `invoicedAt` — the **first** invoice
  send, which a resend never moves (`order_invoices.sentAt` is the last send, so the migration filled
  `invoicedAt` only for invoices sent exactly once). The setting `terms` `{ defaultDays, startsAt }` holds the
  default days and when they start (`invoice`, `order` or `completed`). The due date is never stored:
  `net30DueDate_` in `db.js` works it out when an order is read. `getUnpaidPoReport` answers the Unpaid POs
  report, its late-bucket groups and per-customer totals, from the same owed and received figures as the
  order; Home's Unpaid POs block and the morning roll-up use its totals.
- **Reports and QuickBooks** (no migration) — `getSalesReport`, `getOrderProfit` / `getProfitReport` and
  `getGiftCardLiability` in `db.js` read the existing tables; all of them take their dates as business days
  (`businessRange_`: the start of the first day to the end of the last, in the business time zone) and
  months as business months. Sales and profit use the same orders and the same sale date (`saleDateSql_`),
  and leave the `__giftcard__` lines out; costs and profit are only sent to a caller with the
  `costs.view` permission. The profit costs come from the stock, finished-goods and transfer movements of
  the order's lines (an estimate for a line not yet made), today's decoration prices, the products' supplies
  cost (or the supplies actually used, `supply_movements`), `digitizing_jobs`, the payments' `feeCents`, the
  shipping labels and labor (closed job `time_entries` × their `rateCents`, with the Time clock on). The
  liability report sums `gift_card_ledger` by month. The setting `quickbooks` holds the export's form
  (`online` or `desktop`), the QuickBooks account names (`accounts`, `bankAccounts` by account id,
  `expenseAccounts` by category id), `salesAs` (`receipts` or `invoices`) and `customerName` (`customer` or
  `shop`). `getQuickBooksData` gathers plain rows — sales (gift-card-only orders included, so a sold card
  reaches the liability account), payments, expenses, deposits — and `functions/_lib/quickbooks.js` turns
  them into files; it refuses to build an IIF file in which any transaction doesn't sum to zero.
- **Customer-supplied garments** (migration 0121) — `order_items.customerOwned` and
  `estimate_items.customerOwned` mark a line as the customer's own garment; `order_items.ownReceivedAt` is set
  once some of its garments are checked in. `garment_checkins` has one row per size counted: expected and
  received, the condition (`good`, `damaged` or `other`), a note, who and when. A re-count sets the earlier
  rows' `voidedAt` and writes new ones. `noBlankLine_` / `noBlankLineSql_` treat such a line as needing no
  blank, so it is never in blanks to order, blank stock or blank cost, and the production queues take
  `ownReceivedAt` as its "blank received". The switch is the feature `ownGarments` (the one feature that is
  off when the setting is missing), and `ownGarmentsWaiver` in the same setting is the slip's waiver line.
- **The shop floor** (migration 0122) — scheduling, supplies and staff time, each behind a feature
  (`scheduling` and `supplies` on to start, `timeClock` off to start, in `FEATURES_OFF_UNLESS_ON_`).
  *Scheduling:* `capacity_resources` (a person or a machine, optionally tied to a user or a `machines` row,
  the decoration types a machine does, and its usual minutes per weekday in `weekJson`) and
  `capacity_exceptions` (one resource's minutes on one day, replacing the usual); `machines.stitchesPerMinute`
  and `machines.heads`; the setting `capacity` (chunk size, per-type setup and per-piece minutes, the
  defaults, blank lead days, ship days, weeks to plan); `orgs.showShipEstimate`. **The plan is never
  stored**: `getCapacityJobs` in `db.js` reads the open lines as plain jobs and `planCapacity` in
  `functions/_lib/capacity.js` places them on every call; `estimateShipDate` plans a cart after them for the
  storefront's public `estimateShipDate` action (rate-limited, answers only a date). Migration 0131 adds `vendors.leadDays`
  (a vendor's own shipping time; `getShipEstimateInputs` lists the vendor time of each blank to buy and the
  slowest wins), `orgs.deliveryJson` (a shop's set delivery dates: patterns, one-off dates, skipped months,
  minimum lead time and hand-off, read by `normalizeDeliverySettings`; `estimateDeliveryDate` picks the first
  date both open by its order-by day and reachable by the cart's planned finish) and `orders.deliveryDate` /
  `deliveryLabel` (the date picked at checkout; the order's `dueDate` becomes its ready-by day). The cart sends each
  line's size, so in-stock blanks are matched by size and color. Migration 0132 adds `order_items.surchargeCents` (the
  shipping surcharge inside a line's price, from the `pricing` setting's `shipSurchargeCents`, added by `priceItem` and by
  `catalog.js` `toClientProduct` alike) and `orders.largeOrderCents` (the part of the discount that's the large order
  discount). `getShipEstimateInputs` also returns `buys` — the blanks to buy by vendor with pieces and cost — and
  `largeOrderQualifies` says whether every vendor in it reaches its free shipping; the storefront's public
  `largeOrderDiscount` action and checkout both use it. Lines the shop's finished stock covers are left out
  (`opts.excludeOrderId` counts an edited order's own set-aside stock and blank needs as free; `orderLargeOrderCentsNow`
  and `setOrderLargeDiscount` work an edited order's discount out again). Codes are combined on the goods less
  `largeOrderCents` (checkout, `checkDiscountCode`'s `goodsCents`, `applyCodesToOrder_`). 0132 also adds
  `estimate_items.surchargeCents`, carried to the order line; `fundraiserLineCents_` leaves the surcharge out. *Supplies:*
  `supplies` (quantity and average cost per unit), `supply_usage` (per piece and per 1,000 stitches, by
  decoration type and/or product) and `supply_movements` (purchase, consume, adjust, count; voided, never
  deleted). What adds to stock or takes from it by hand carries the page's key (`requestKey`, 0107 and 0158; `recordOnce_`
  in `admin.js`), so the same request again is answered with `already` and writes nothing (`recordedOnce_` in `orders.js`), and its audit entry is in the same batch (`auditOfChange_`). A received blank order or sheet is one receive per key: `writeReceipt_` compares what is on file under its receipt group, answers the same one with `already` and refuses anything else (`earlierReceive`), inside the transaction too; the page keeps one key per kind of receive until an answer says what is on file (`receiveKeyed_`). Count stock reads its own list (`getBlankStockCount`, `getTransferStockCount`): what was in stock at some point in a year, plus `keys`, the rows the window has in hand. The sizes not at 0 come from a partial index (0159) and the movements are stepped through one size at a time, because a plain "moved since January 1" reads the whole history. A row that was asked for and doesn't come back isn't on file any more; one that wasn't asked for may only not belong in the list. Its saves send `noList`, so the cached blanks list is neither sent nor built again until a screen asks for it. The Blanks screen's list for a year (`getBlanksInStock`) is worked out the same way, from the cached list when that is current. It has only part of each blank, so the page keeps it apart (`blanksShown_`): `_blanksAll` is every blank, whole, or null; what needs them all asks `everyBlank_`, and a blank is opened from the list by reading it whole (`getBlank`, `withBlank_`). While that list is on the screen, changes to blanks send `noList` too (`leaveList_`). `makeItemPieces_` adds the consume movements in the same batch that uses the blanks; stock may
  go below zero. *Staff time:* `time_entries` (a `shift` from clock in to clock out, or a `job` tied to an
  order line or an embroidery run, with the person's `rateCents` fixed when it closes; one open shift per
  user, by a unique index) and `users.hourlyRateCents`. The Run order prefs (`runorder: { type, sort }`) are
  kept on the user with the Home prefs.
- **Shops, tax and the home office** (migration 0123) — additive only. `orders.readyForPickupAt` (the
  Ready for pickup stage, for a pickup order — `isPickupOrder_`: no shipping address and no tracking
  number — after QA/packed) and `orders.readyEmailAt` (when the pickup email last went). `orgs.accessCodeHash`
  (NULL = the shop is open; only a keyed hash of the code, never the code), `orgs.accessCodeSetAt` and
  `orgs.accessMessage`: the public `unlockShop` action sets an HttpOnly cookie `odd_shop_<orgId>` holding a
  token signed with `SIGNING_SECRET` over the shop, `accessCodeSetAt` and an expiry (30 days), so a new code
  invalidates every earlier unlock; `shopUnlocked_` gates the catalog (a locked shop gets no products or
  prices, and a coded shop's catalog answers are `private, no-store`) and the shop's public actions, not the
  token pages (invoice, quote, proof, downloads). `products.minQty` (NULL or 2–1000, counted with
  `orderBreakQty_` and enforced on storefront submit only). `expense_categories.sharedHome` (with one
  built-in "Shared home costs" category): left out of the Shop rate's running costs and counted only as the
  business share in its home office line. Settings, no schema: `salesTax.states` (`[{ state, rateBps }]`,
  the other states collected in; `taxRateForState_` picks the rate), `emailSettings` (`paymentReceived`, `readyForPickup`,
  `shipped`), and `shopRate.equipment`, `.people` and `.home` (`includeInTaxPacket` decides whether
  `getTaxPacketExtras` returns `homeOffice`).
- **The Orders board** (migration 0124) — `board_views` (a view: its name and its definition as JSON —
  columns, each a list of order steps optionally narrowed by facts, rows, filters, card fields, sort; `key`
  names a built-in and is NULL for a view someone made; built-ins can be changed and reset, never deleted)
  and `board_view_roles` (which roles have a view, and at most one default per role, by a unique partial
  index; deleting a view or a role takes its rows). The built-ins are in `functions/_lib/boardViews.js` and
  seeded by key, so an edited one keeps its edits. **Nothing about an order is stored for the board**:
  `getBoardOrders` in `db.js` reads the open orders (at most 1,500, plus the last few days of closed ones
  a view asks for) in a fixed number of queries and works out each one's step with `orderStep`, in the same
  order as `homeOrderStage` — payment, then design, then blanks — so `HOME_OF_STEP[orderStep(o)]` in
  `functions/_lib/board.js` is always Home's stage. Moves on the board call the same actions as the Orders
  list; the one new one, `undoFulfillmentStage`, takes back a person's own step within 15 minutes (never
  manufactured), checked against the audit log. Order totals go to the board only with `orders.payments`
  read. The user's board prefs (last view, folded columns and rows) are kept on the user under `board`.
  Every 90 seconds a visible, idle board asks what has changed. Triggers (migration 0141) note the number of each
  changed order in `board_changes`, once between two board reads that found changes (a `gen`), and only while
  `board_state` has its row. The answer is "nothing", the changed orders' cards and the ones that left, or every card.
  A change that could touch any card (products and their designs, blank links, stand-ins, four settings) deletes the
  row: its token goes with it, and every board reads in full. **When a new table supplies card data, add its triggers**:
  test666 names a table without them. One order's change can take the blanks another was told are in stock, so those
  notes are worked out again with every set of changes. D1 includes trigger writes in `meta.changes`: use `RETURNING`
  if an exact count is needed.
  Every card is also read after a new business day, a shop's change, when more than 100 distinct orders changed, when a cancelled
  or voided order ages out (a completed one is only taken off), when there is more than one page of open orders, at least hourly while polling, and on manual
  refresh. Access is checked on every request, and each answer has the current viewers by order. A full
  read periodically drops expired notes (`dropOldBoardChanges_`). Creating a replacement token also
  removes the previous token's notes. A failed stock check clears the hints and forces a full retry
  on the next poll. Reading selected orders before a
  move always fetches the current data. Before migration 0141 every read is full.
- **Email campaigns** (migrations/0117) — `marketing_optouts` (one row per address that asked for no
  marketing email, and why: checkout, unsubscribe, reply or admin), `marketing_yes` (0138, who ticked the
  box: only they keep getting email when they leave it empty on a later order), `email_campaigns` (subject, theme,
  the design as blocks or HTML, who it's for, its discount, and draft → scheduled → sending → sent or
  canceled) and `email_campaign_recipients` (who it went to, each person's own code, and whether it was
  sent). `functions/_lib/campaigns.js` does the work; `public/campaign-render.js` makes the email for
  both the editor's preview and the send. While its recipient list is being written a campaign is
  `scheduled` with `startedAt` set, and becomes `sending` only once the list is complete, so a start that
  was cut off is resumed. Recipient rows are taken in groups by one conditional UPDATE before their emails
  go, so two runners never send one twice; while a row is `sending`, `sentAt` is when it was taken and
  `error` its group's send key. Resend gets 50 emails in one request with that key as its idempotency key,
  so a group left behind can be asked for again; through other services it is marked as unsure instead.
  The hourly cron (on hours with no roll-up or housekeeping), the desktop program's one-minute timer and
  the admin page (while it shows a sending campaign) each send the next few. `runDatabase` in `db.js`
  counts a run's queries, reads the settings once and sends reads asked for together as one batch, which
  helps jobs stay within our [50-call Free plan budget](operations.md). `src/worker.js` gives every web request one too.
- **Inventory** — `blanks`, `blank_colors`, `blank_sizes`, `inventory_movements`; `transfers`,
  `transfer_movements`.
- **Production** — `threads`, `hoops`, `designs`, `design_versions`, `machines`, `production_runs`.
- **Decoration types** (migration 0118) — which types the shop does and their prices are two
  `global_settings` values, `decorationTypes` (a list of keys) and `decorationPricing` (an object); the
  types themselves are in code, not a table (`functions/_lib/db.js`: embroidery, dtf,
  screenprint, vinyl, dtg, sublimation). `graphics.decoration` says what a transfer graphic is printed
  by (empty means DTF), `products.decorationType` is a product's choice (empty means worked out from its
  design and transfers: `productDecoration_` in `db.js`), and each location of an order line's saved
  `config` carries its `decoration` (`locationDecoration_` reads old lines that have none).
  `order_items.decStartedAt` and `decMadeAt` are the Start and Mark made of a screen print, vinyl, DTG or
  sublimation line (embroidered lines use the run's own tracking, DTF lines `transfersAppliedAt`).
  **The Run order** is one call, `getRunQueue` in `db.js`: the embroidery queue and the DTF transfer queue
  exactly as `getProductionQueue` and `getTransferQueue` answer them, plus an `other` list of cards for
  the remaining types and a count per type. The page sorts and filters those lists in the browser.
  A card is shown while its line is cleared for work and still to do; a switched-off type's cards stay
  until the work is done. Prices come from `priceDecoration` (pure, whole cents), which the
  `priceDecoration` admin action serves to the quote editor and the product form.
- **Outside digitizing** (migration 0118) — `digitizing_jobs` (what was sent, to which vendor, sent and
  returned dates, the cost in cents, the order, line, design or quote it is for, and the expense recorded
  for its cost). Deleting one sets `deletedAt`; a job whose expense still exists can't be deleted until
  that expense is. `vendors.forDigitizing` marks the vendors offered first, and `expenses.orderId` ties
  an expense to the order it was for.
- **Bookkeeping** — `expenses`, `expense_categories`, `accounts`, `account_transfers`,
  `other_income`, `owner_transactions`, `statement_lines`, `statement_matches`, `reconciliations`,
  `closed_periods`.
- **Platform** — `global_settings`, `admin_sessions`, `rate_limits`, `audit_log`, `stripe_events`,
  `owner_notices` (its `kind` list includes `quote`, which the morning roll-up shows as "Quote";
  migration 0119).

Rules the data keeps (see [CONTRIBUTING.md](../CONTRIBUTING.md) for how the code keeps them):

- **Money is whole cents**, in columns named `…Cents`. `db.js` is the only place that converts to
  and from dollars.
- **The payments ledger is the truth about "paid".** `orders.paid` is a cached answer, recomputed
  from the ledger after anything that changes what is owed or received. Refunds and lost disputes
  are negative rows.
- **Nothing financial is deleted.** An order, a payment or a stock movement entered by mistake is
  **voided** — kept, marked, and left out of every total.
- **A voided order is closed.** The server refuses anything that goes on with it (a payment entered by hand, a
  discount, a step, a date, an item, shipping: `voidedNo_` in `functions/api/orders.js`), several orders at once leave
  the voided ones out, and the admin doesn't offer it. What sets its money right (a refund, voiding an entry) still
  works, and money that arrives from Stripe is still recorded. test660 fails for a new order action that hasn't chosen.
- **A closed month is locked.** Once a month is closed, the admin can't make a change that would
  alter that month's numbers. `periodGuard` in `functions/api/orders.js` works out the months an action
  touches; an action that touches none is named in `NO_MONTH_ACTIONS`, and test242 fails for one in
  neither. When orders count as sold when they ship, that includes the steps that date a sale (shipped,
  delivered, completed), for the month it moves into and the one it leaves.
- **A statement line decides the month Reconcile counts an entry in.** `getReconciliationData` takes
  entries matched to a later statement's line as not cleared yet, and adds the ones this statement has
  but the books date outside it (`reconcileMoves_`), so the expected balance can be met whatever month
  the books date an entry in.
- **A payout the bank sends back leaves the books.** `payout.failed` deletes the transfer `payout.paid`
  made, or records one back when it is already on a statement or in a closed month (`failStripePayout`).
- **So does a refund that never reached the customer.** `refund.failed` voids the entry `charge.refunded`
  made, with what it did to the gift card, the shipping paid and the order's Refunded mark
  (`failStripeRefund`); in a closed or reconciled month it stays and the owner is told.
- **Only an order cleared to start holds stock.** `stockHeldSql_` in `db.js` is the one rule for what
  counts as set aside: the order is cleared (`workClearedSql_`), or staff set stock aside for it
  (`useBlanksFromStock`, let go with `releaseSetAsideStock`), or its pieces are pulled. An order whose
  payments were all given back before it was made claims none either (`claimsStockSql_`): the refund's
  batch releases what was set aside. A partial refund changes nothing. Whatever clears an order runs `stockOnClearing_`'s
  statements in the same batch, so finished pieces are taken then, once, and only while they're free.
- **Stock changes are movements.** The quantity on hand is the sum of a blank's movements; the
  count stored on the blank is a cache of that sum. A deleted blank or transfer keeps its movements, so one is
  deleted only when they come to none (`deleteBlank`, `deleteTransfer`). A receipt whose pieces were used can't be
  voided or corrected below them (`usedVoidRefusal_`). Entering, voiding, counting or
  merging stock never changes the cost of an order already made; the inventory report shows what that leaves as
  `check`. Only a person's own correction re-costs: Edit sheet, voiding an order's transfer, and Use blanks /
  transfers for past orders.
- **One customer per email.** Placing an order (`insertOrder` in `db.js`) links it to the customer
  with the order's email, lower-cased and trimmed, and makes that customer if there isn't one. An
  order whose contact is a phone number, or empty, is left unlinked. A customer is never deleted:
  it is archived, or merged into another — its orders move, and the merged record stays behind,
  archived, pointing at the one that took its place (`mergedIntoId`).
- **A sent quote's prices are fixed.** Sending it (`markEstimateSent` in `db.js`) keeps each line's
  price and the tax settings as they were; nothing prices it again. Accepting it on the customer's
  page and **Convert to order** in the admin both go through one function,
  `convertEstimateToOrder_` in `functions/api/orders.js`, which makes the order the way a local sale
  is made, at those prices and the quote's frozen tax rate (`insertOrder`'s `taxRateBps` option) —
  and makes it once: a second call answers the order already made.
- **What a line raises is kept, not worked out again.** `insertOrder` (and Edit items, for the lines
  it changes or adds) writes each line's `fundraiserCents` from the shop's fundraiser at that moment
  (`fundraiserLineCents_` in `db.js`), so changing a shop's fundraiser never changes past orders. The
  Fundraising report (`getFundraisingReport`) sums those lines for paid orders only, less cancelled
  lines and refunded shares; the storefront only ever gets the sentence the shop page shows
  (`functions/api/catalog.js`), never the setting.
- **A code's last use goes to one order.** Placing an order with a code claims a use with one
  conditional insert (`claimDiscountCode` in `db.js`): it is written only while the code is switched on,
  has uses left and (when it is once per email) hasn't been used by that email — checked in the same
  statement, so two orders racing for the last use can't both win. The claim is made just before the
  order is inserted; if the insert fails, the use is released. The discount is worked out on the server
  from the order's priced lines; the storefront only shows it. Whether a shop's checkout shows the code
  box is read fresh on each catalog request (`functions/api/catalog.js`), not cached, so a new code needs
  no Publish.
- **A gift card's balance moves with one conditional update.** Spending a card is
  `UPDATE gift_cards SET balanceCents = balanceCents - ? WHERE id = ? AND status = 'active' AND balanceCents >= ?`,
  batched with the ledger row, the payment row and the paid refresh; if it changes nothing, nothing else is
  written, so two orders can't spend the same money. A request key makes a double click harmless. A card
  sold online is made when the payment is confirmed, with a unique index on the selling order, so a repeated
  Stripe confirmation makes no second card (and no second email). It follows that payment: a refund or a lost
  dispute comes off the card in the same batch that records it, once per payment row
  (`giftCardTakeBackStmts_`), and a card whose payment is disputed can't be spent (`giftHeldSql_`, checked in
  the spending update itself). The full code is never in a list or a
  reading: only `revealGiftCardCode` returns it, and it is audited. Checking a card is limited to 10 a
  minute for each address, and a wrong number never says whether a card exists.
- **Net 30 at checkout is held until confirmed** (migration 0128). Typing an email proves nothing, so a
  storefront order that picks Net 30 is saved with `orders.net30HeldAt` and `net30` still 0 — every Net 30
  rule ignores it and it waits like any unpaid order. `checkNet30` answers only whether the shop takes Net 30
  (never per email). For an email whose customer allows Net 30, a one-time link goes to the record's address:
  the token is `<orderId>.<secret>` (256 random bits); only its SHA-256 is stored (`net30ConfirmHash`,
  `net30ConfirmSentAt`), compared in constant time, valid 7 days, and `confirmNet30Hold` is a conditional
  UPDATE naming that hash, so it works once. Staff confirm or refuse with `confirmNet30Hold` /
  `refuseNet30Hold` (`orders.terms`, audited).
- **Net 30 clears the work, never the money.** `net30Cleared` in `db.js` is the one rule: a Net 30 order
  with a PO that staff accepted. `workCleared` includes it (beside paid and pay on delivery), and
  `workClearedSql_` has the same rule in SQL (`NET30_CLEARED_SQL_`); the two forms must agree. Such an order
  goes to production, can be completed, gets its downloads and counts in the Fundraising report while still
  owed. `orders.paid`, revenue and the books still follow the payments ledger, and the order stays on the
  Unpaid POs report until its balance is nothing.
- **The capacity plan is worked out, never stored.** Every job rounds **up** to whole chunks (people and
  machine time separately) and a day's time rounds down; reading the plan changes nothing. All its date
  arithmetic is on `YYYY-MM-DD` strings, never the server's clock.
- **The shop floor never blocks the work.** Making a piece is never refused for want of supplies, and a
  run action never fails because its time couldn't be recorded. Supply costs, hourly rates and labor go
  only to a caller with `costs.view`.
- **A built-in expense category can't be deleted.** A category with a `systemKey` (`sales_tax_paid`,
  `fundraiser_payout`) is one the code looks up; it can be renamed, never removed.

## The security model

### Who can see what: the hostname decides

- The page ships **no shop data**. It asks the server who it is, and the server answers from the
  request's hostname — never from a shop id the browser sends. A visitor to one shop receives
  nothing about any other.
- The root domain serves no shop and ignores a `?org=` parameter, so shop ids can't be guessed
  there. An unrecognised hostname is refused, not treated as the root.
- Hostnames are matched exactly as `<label>.<root domain>`; a look-alike such as
  `admin.something-else.example` is "unknown".
- **Admin actions are only answered on the admin host** (`requireAdmin` in
  `functions/_lib/adminAuth.js`) — a valid sign-in sent to a shop's address is refused.

### Admin sign-in

- **Users.** Each person has their own account in the `users` table and signs in with an email
  and a password. A user is disabled, never deleted, so the audit log keeps their name; a
  disabled user's sessions stop working at once.
- **Three roles**, each including the one below: `staff` (shown as "Back office": orders,
  production, inventory, catalog content, expenses, reports), `manager` (also shops, publishing
  and the books) and `admin` (also users, the audit log and Global settings — a manager's
  requests may still read some of its values, but the page is an admin's). **One function enforces them**: `requireAdmin` in
  `functions/_lib/adminAuth.js` takes the lowest role allowed, and anything it isn't told is
  admin-only. `ACTION_ROLE` in `functions/api/orders.js` gives each of that endpoint's actions
  its role; a test fails if an action or an API file has none. The menu hides what a role can't
  use, but that is a convenience: the server is what refuses.
- **Passwords** are kept as salted hashes keyed with `PROXY_ADMIN_PASSPHRASE`, so a copy of the
  database alone can't be used to guess them. The stretching is light on purpose (a Worker gets
  very little CPU per request); the key is what protects them.
- **The installer's passphrase** (`PROXY_ADMIN_PASSPHRASE`) opens the admin only while no active
  admin has a usable password: on a new install, where it creates the first admin, and after the
  secret has been replaced to recover a locked-out install, which voids every stored password. It
  works only on the sign-in page, which gives a session that must set up the account first; sent
  with an API request it opens nothing.
- **A session cookie.** Sign-in sets `__Host-odd_admin`: HttpOnly, Secure, SameSite=Strict, 24
  hours. The token is never returned to page JavaScript; the database stores only its SHA-256,
  with the user it belongs to. Requests using the cookie must also carry a same-origin `Origin`
  header.
- **Steps that come first.** A session can be *pending*: the user must finish setting up their
  account, replace a temporary password, or enrol in two-step sign-in. Until they have, the
  server answers nothing but the request that finishes that step.
- **Two-step sign-in (TOTP)** is each user's own, set up from Settings → Two-step sign-in, with ten
  single-use recovery codes shown once. Turning it on asks for the password again (except in the
  step owed at sign-in, where it was just typed) and takes only a setup key the server issued in
  the last 15 minutes. A code can't be used twice. While it is on it can't be
  replaced — it has to be turned off first, which needs a current code. An admin can require it
  for everyone (Users → Require two-step sign-in): nobody is signed out, and anyone without it
  must enrol at their next sign-in.
- **Optional Cloudflare Access** in front: when configured, every admin request must carry a valid
  Access token as well. It is an outer gate; who you are inside the app is still your own user.
- **It fails closed.** If the database can't be read, sign-in answers "unavailable" rather than
  letting anyone in or silently dropping the second step.
- **Failed sign-ins are counted** with their IP addresses and reported in the morning roll-up.
  Being refused for your role is not a failed sign-in and is not counted.

### What the server won't trust from a browser

- **Prices, names and weights** come from the database, not the request.
- **The order's time** is the server's.
- **Shipping cost** is only accepted as a **signed quote**: `/api/shipping` signs each rate (HMAC
  with `SIGNING_SECRET`) together with the shop, the ZIP, the cart contents and an expiry (two
  hours), and the order must present that token. A custom delivery option's fee is looked up in
  the shop's own list.
- **A line's quantity** on the shop page is a whole number from 1 to 50 (a local sale or a quote,
  entered by staff, takes up to 5,000), read by one rule for both the rate quote and the order, so the parcel that was weighed is the cart that is ordered. Anything else is
  refused, never rounded. A quoted cart is rebuilt from the catalog — the product's own weight
  and type — and a line the catalog doesn't have isn't quoted at all.
- **"Shipping — quote to follow"** is the server's decision: only a cart that fits no box may be
  placed without a carrier rate. That order reads "Quote pending" and can't go through card
  checkout until the shop has set its shipping.
- **A ship-to address** is kept for carrier shipping and UK flat-fee delivery. In US shops,
  select **Require a delivery address** on each custom option that needs one. The storefront and
  invoices then require a US destination. Pickup and unchecked US options discard any address.
- **The amount charged by card** is the order's balance as the database has it.
- **The shop** on a shop's address is the hostname's shop, whatever the request says.
- **A US ship-to state must agree with the ZIP Code**, because the state decides sales tax.
- **A quote's link** is a token made by the server when it is first sent, as an invoice's is. The
  quote page (`/api/estimate`) shows only that one quote, never its internal note or costs, and the
  customer's answer can only accept it or ask for changes. Whether it can still be accepted (sent,
  not expired, cancelled or already an order) is decided on the server.
- An order id must match a strict pattern, and a shop must exist, be marked ready, and not be past
  a hard deadline.

### Stripe

- A webhook is verified (HMAC-SHA256 with `STRIPE_WEBHOOK_SECRET`) before anything is recorded,
  and its timestamp must be within five minutes.
- It is safe to receive twice: processed event ids are remembered, and a Stripe payment's
  reference is unique in the ledger.
- Error details from Stripe are logged; a raw Stripe response object is never returned to a browser.

### Files

- **Pictures** (public bucket): admin only, the type checked against the file's first bytes, the
  size capped *while reading* (a large upload is cut off, not buffered), and the stored name
  generated by the server — a caller can't choose or overwrite one.
- **Receipts and design files** (private buckets): admin only. They are opened through a link that
  is signed and valid for 60 seconds. Receipts are type-checked; embroidery file formats have no
  reliable signature, so those rely on the size cap and on being admin-only.
- **Customer uploads on a design-approval page**: limited in number per link, type-checked, and
  the link itself expires 60 days after it was sent.
- **A customer's own design** (the shop page, before ordering): only on a shop's own address, for a
  product that takes one, behind the bot check. PNG, JPG or WebP checked against the first bytes,
  at most 10 MB, and a pixel size read from the header without decoding the image (at least 500 px
  on the long side, at most 10,000 px on a side). At most 2 GB is uploaded across the whole site in
  48 hours. Stored in the private bucket under a name the server generates; placing the order checks
  the upload belongs to that shop and product and is under 24 hours old.

### Rate limiting

`functions/_lib/rateLimit.js` counts requests per IP address per minute in the database: order
submission, card checkout and shipping quotes (20 a minute each), customers' design uploads (10),
sign-in attempts (10), and a customer's invoice and quote pages (each with a limit of its own). For
admin actions only **failed** credentials count, so a signed-in admin is never throttled. If the
database errors, counting falls back to memory rather than switching off.

### The audit log

Admin changes are written to `audit_log` with who did it (the user's email, never the session
token) and from which IP address. Security entries — sign-ins with the installer's passphrase,
password and two-step changes, everything done under Users, and the require-two-step switch —
also carry the ids of the user who did it and the user it was done to, and are written before
the change happens. Routine changes are logged
alongside the change. **Destructive or money-changing actions are logged first** — with the values
being replaced — **and refused if the log can't be written** (voiding an order or payment, a
refund, a discount, changing dates, voiding or restoring a stock movement, switching a feature,
changing a customer's tax exemption, merging two customers, cancelling a quote).

### In the browser

- Everything a customer or admin typed is escaped before it is put into a page, and buttons carry
  their data in `data-` attributes rather than inside inline script.
- Image addresses are restricted to `https://` or a path on the site, when saved and again when
  served.
- Spreadsheet exports neutralise cells that start like a formula.
- `public/_headers` sets a Content Security Policy, `X-Frame-Options: DENY`, `nosniff`, a referrer
  policy, a permissions policy and HSTS on every response. Its `script-src` runs only script files
  from the site itself (and Cloudflare's analytics and bot check): no inline `<script>` and no
  `on…=""` attribute runs. The pages have none — an admin button names its action in a
  `data-admin-action` attribute and one listener runs it from a fixed list (the top of `admin.js`),
  and `test249_no_inline_scripts.js` keeps it that way. Inline *styles* are still allowed
  (`style-src 'unsafe-inline'`). The HttpOnly session cookie remains what keeps an injected script
  from stealing a reusable sign-in.
- The one page the API writes itself, a paid order's downloads (`/api/download`), sends its own
  stricter policy, with its one small script allowed by a nonce made for that response.
- The policy also lets the admin page talk to `http://127.0.0.1:8787`, for a send-agent running on
  the same computer.

### Secrets

Keys live in Cloudflare's secret store, never in the repository. `bash scripts/scan-private.sh`
looks for the common key formats and Cloudflare ids in the tracked files (not in history). The Setup status screen reports only whether a
secret is set.
