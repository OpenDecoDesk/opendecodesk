# Guided migration pilot

Use a disposable web installation and a separate desktop data folder with invented data. Run one migration per log window. Keep the normal Worker entry point on production. The pilot records metrics only. Its extra code and log calls consume some CPU.

## Prepare the test

1. In a separate checkout, use the [setup guide](../docs/setup.md) to configure a dedicated Worker, D1 database, domain and storage buckets on a test account. Verify the account and resource IDs before deploying. Keep real payment, supplier, shipping and mail credentials out of this environment. Use the processor's test mode for payment events.
2. In that checkout only, set `main = "perf/hybrid-pilot-worker.mjs"` in `wrangler.toml`. Enable Workers Logs and invocation logs. Use full sampling during the short pilot. Keep the time window short enough to stay within the account's logging allowance. Check the build locally with `npx wrangler deploy --dry-run`. Deploy the disposable site through the repository's normal setup or deploy command.
3. Record the plan, code revision, D1 usage and remaining daily allowance. Use the same release on desktop and web. Before starting, create and verify independent recovery copies, including files. Record order count, attachment count and sizes, payment totals, fees, tax, balances, stock and gift liabilities using the owner's reports.
4. Run a baseline of at least 20 orders with no artwork. Repeat on fresh installations with valid test artwork around 1 MiB, 8 MiB and the largest file the business accepts. Include both a single large attachment and several small ones. Run a realistic year of orders separately. Preserve at least one full log window per scenario.

## Exercise the connection

1. Approve the desktop. During practice, create another order. Check affected quote and proof links, account choices, estimated pause and automatic recovery archives. Verify the storefront still accepts orders before approval of the pause.
2. Choose **Finish connection**. Independently record the time at which the storefront first refuses orders. Simulate an interrupted transfer and retry from the saved position. Change an attachment between rehearsal and transfer to exercise the cache check. Queue a test refund or payout during the pause.
3. Compare the final reconciliation against the recorded figures and the new transactions. Verify artwork on disk. Confirm that activation follows a successful comparison automatically. Record when a shopper can place an order again. Verify each delayed processor event arrives exactly once and that the original approval has expired. Run a separate cancellation drill both before and after delivery of a batch. Retest offline exchange.
4. Save a separate log export for each run and review Cloudflare's invocation failures, including CPU stops before the first application log. Compare account usage before and after the run. Rehearse again under realistic sales load and with an interrupted activation response.

## Produce the local report

Export structured [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) for the pilot Worker and time window. Include both console events and invocation records, joined by `$metadata.requestId`. The reporter reads a JSON array or one JSON object per line. It accepts structured console fields at the top level or under `source` or `message`. Preserve `$workers.cpuTimeMs`, `$workers.wallTimeMs` and `$workers.outcome` on invocation records. If an export flattens these, map them back to the nested fields first. Keep raw exports private and outside the checkout. They can contain request metadata from the platform.

```sh
node perf/hybrid-pilot-report.mjs /path/to/console.jsonl /path/to/invocations.jsonl
```

The output groups actual invocation CPU and wall time by phase and page type. Check `backup`, `inspect`, `practice/order`, `practice/artwork`, `transfer/order`, `transfer/artwork`, `transfer/finish` and `pull/activated` where present. Artwork may travel with an order. The artwork metric counts original bytes examined, including those checked against the desktop cache. Response bytes are reported only when a Content-Length header exists. The interruption estimate runs from the first successful stage request's start through the first successful activation receipt. Compare with the observed shopper interruption. Retries, lost replies and time between measurements can make these values differ.

The [D1 counters](https://developers.cloudflare.com/d1/worker-api/return-object/) include each statement in a batch. To get metadata, the pilot takes the first row from `all()` for a `first()` query. It measures guided transport and pull work through response creation. Later background jobs, ordinary sales, login and unrelated traffic require separate account-level accounting. CPU times are rounded down by the provider. A small sample's p95 can simply be its largest measurement.

Exit 1 means unreadable input. Exit 2 calls for review of the reported issues. A baseline without artwork intentionally gets this flag. Exit 0 means those automated checks found no flags. Still compare observed CPU and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), daily [D1 usage](https://developers.cloudflare.com/d1/platform/pricing/), retries and normal shop traffic. A rehearsal on a laptop alone cannot establish hosted capacity. If results leave little headroom, reduce page size and repeat. Record any need for a paid plan before scheduling the real move.

After the drill, revoke test approvals, remove the disposable resources, and keep only the aggregate report and test notes. Run `node test680_pilot.js` to check the reporting code locally with synthetic measurements.
