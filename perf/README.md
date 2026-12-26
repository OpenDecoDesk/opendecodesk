# Scale test

## Board and customer D1 row counts

Run `node perf/board-reads.js` after `npm ci`. For comparison, pass the path to a second
checkout with its dependencies installed. Use the same driver for both runs. Add `--shift`
to send 320 requests to an unchanged board over eight simulated hours, starting with a full
load. The script advances the Worker clock and executes each request against disposable local
Miniflare D1. No live deployment or existing database is used.

The output is one JSON object per case. Board cases have 5,000 older completed orders, one
shop and 50, 100 or 360 open orders with one to four items each. `full`, `poll` and `afterEdit`
are rows read for the All steps view on initial load, unchanged check and refresh after changing
one order, with every card read (a page from before migration 0141 still asks this way). `changedOnly` is the same change as
the page now asks for it: that order's card alone (`cards`). The shift uses 360 open orders with four items each. Customer cases use the resulting
5,360 orders distributed across 1,000 customers. The second set adds 50 names without orders at
the start of the list. The page shows 50 records and the search picker shows nine. Measurements
include the Worker route, session checks and background work. Hosted results can differ.

## Desktop response times

How the admin's order operations slow down as a shop's order history grows. It runs against the
**desktop program**: the real server from `desktop/server.js` (Miniflare → workerd → the Worker),
its SQLite file, and no Electron window. Nothing is sent to Cloudflare, so a run costs nothing.

```bash
npm run perf                                   # 1k → 5k → 25k → 100k → 250k orders, about 15–40 minutes
npm run perf -- --max 25000 --runs 2           # a quicker ladder
npm run perf -- --tiers 1000,5000 --only open-orders,orders-30d
npm run perf -- --max 1000000                  # adds 500k and 1M steps (hours, several GB)
npm run perf -- --keep-data                    # keep the database, for the profiler
npm run perf:profile -- --data <folder>        # where the time goes, query by query
PERF_D1_RTT_MS=25 npm run perf:profile -- --data <folder>   # …with D1 round trips modeled at 25 ms
npm run perf -- --compare perf/results/<run>/results.json    # after a fix: this run ÷ that one
```

The output goes to `perf/results/<date>-<commit>/`:
- `report.html`: charts, findings and every timing
- `results.json`: the raw numbers

That folder is git-ignored. The databases go to `~/Library/Caches/opendecodesk-perf` on a Mac, or to the temp folder elsewhere, and are deleted at the end unless you pass `--keep-data`. Change the location with `--data-root`, but **never use a synced folder** such as iCloud's `~/Documents`. A synced SQLite file gets "database is locked" errors, and the sync uploads gigabytes.

`npm test` does not run this; it takes too long. `test188_perf_cloner.js` does run there and checks the part most likely to break: the cloner, after a migration.

## How the data is made

1. **Templates.** Through the real admin API, the run creates 3 invented shops, two blanks, 60 products, and 42 orders. It takes those orders through what a working shop does to them:
   - paid in full or in part, or left unpaid
   - each stage, from blank ordered to delivered
   - completed, refunded or voided
   - PDFs, invoices and customer edits
2. **Copies.** `perf/lib/clone.js` copies template orders straight into the SQLite file, with the server stopped. Every row that hangs off an order is copied with it:
   - **What's copied:** lines, payments, stock movements, audit entries, and so on.
   - **What changes:** each copy gets a new order ID and an invented customer at example.com. Every date moves by the same amount, so a copy keeps the shape of its template at a new date.
   - **How columns are found:** from the schema itself, so new columns and order-linked tables are picked up.
3. **Growth.** Orders arrive at a steady 25 a day across the 3 shops, and each step extends the history further back:
   - Recent orders are still being worked on; older ones are finished.
   - About 4% are refunded or voided, and 1% are test sales.
   - The last 30 days and the open orders therefore stay about the same size at every step.
   - The catalog grows too (up to 700 products per shop), since some screens read it whole.
4. **Checks at each step.** `PRAGMA quick_check`, `PRAGMA foreign_key_check`, and three copies read back through `getOrders` must match their templates' totals, lines and states.

## What is timed

Every operation is the same request `public/admin.js` sends to `/api/orders`. Each is run once to warm up and then 5 times; the report keeps the median, p95, answer size and row count. The list and the limits are in `perf/lib/ops.js`:

- **A screen that sends several requests at once is timed as one.** `orders-page` is the Orders page of one shop as `renderAdminOrders` loads it: `getOrders` with the three requests it sends alongside (`getBlanks` with `stockOnly`, `getBlankLinks`, `listDesignVerifications`), all sent together and timed by the wall clock from the first sent to the last answered, which is when the page is drawn. An operation does this by giving `bodies(ctx, i)` (a list) instead of `body(ctx, i)`. Each companion is also timed alone: `blanks-stock`, `blank-links`, `design-verifications`.

| Group | Limit (p95) | Judged up to |
|---|---|---|
| Screens people wait on: order lists, open orders, queues, PDFs, audit log | 1 s | 25k orders |
| Single changes: new sale, payment, stage, customer edit | 1 s | 25k orders |
| Bulk changes: stage on 100 orders; complete or reopen 500 | 10 s | 25k orders |
| Reports: revenue, sales tax, accountant export | 5 s | 100k orders |
| Whole history: order list with no dates, all-time revenue | none | |

**How writes are kept separate.** Writes run on a work pool of recent orders, cloned in just for them. The database is copied aside first, which is the same copy File → Back up makes, and that copy is timed. Afterwards the database is put back, so the writes don't change the next step.

**Program-level numbers.** Each step also records:
- the time to start the program on that database
- the database file size
- peak memory of the workerd process

## Reading the report

- **Growth** is the slope of log(time) against log(orders): about 0 is flat, 1 grows in step with the history, and above 1.2 is flagged.
- **A fixed window that slows down** is the clearest kind of problem. This is a 30-day list, open orders or a queue whose answer stays the same size while it takes longer: it reads more than its window.
- **Modeled D1 time.** The desktop program's SQLite answers a statement in microseconds; on Cloudflare every statement (and every batch) is a round trip from the Worker to D1. The profile counts each operation's round trips and shows **modeled D1 time = trips × `PERF_D1_RTT_MS`** (default 10 ms). For requests sent at once it uses the longest of them, since they overlap. That is a floor the scale timings don't include: an operation with 200 trips is 2 s on Cloudflare however fast its queries are.
- **Where the time goes** comes from `npm run perf:profile`. It runs the same requests through the app's handler code on Node's own SQLite against a copy of the kept database, timing every statement, and shows each statement's call count and query plan. A full table scan is marked. Migrations added since the data was kept (a new index, say) are applied to the copy first, so a fix can be profiled on the old data.

## Orders page coverage

The default fixture enables design approval with a simulated mailbox and seeds up to 25 approval
records per step. Email delivery is disabled. The Orders page timing includes the orders, stock,
blank links and approvals fetched together. Use `--no-design-verification` to omit both the approval
request and its standalone timing. The runner exits with an error if a selected operation fails,
gets skipped or produces fewer samples than requested. Check the saved report for the affected step.
