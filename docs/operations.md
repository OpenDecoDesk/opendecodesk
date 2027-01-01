# Running it

## The morning roll-up

Only emails to customers go out immediately. Everything addressed to **you** is collected into one
email a day — unless you choose otherwise on **Communications → Email settings** (below): you can switch
the roll-up off, have some kinds of news emailed right away as well, and choose what the roll-up lists.

**How it runs.** The Worker has a cron trigger that wakes it **every hour** (`wrangler.toml`,
`crons = ["0 * * * *"]`). Cron runs on UTC, so each hour the Worker checks whether it is now the
roll-up's hour in **your** time zone — `DIGEST_HOUR` (default 6) in the zone set under Global
settings → Region (else the `TIMEZONE` variable, else UTC). Two ticks a day do something: the
roll-up's, and the daily housekeeping an hour before it; the other 22 do a few small database reads, send
the next [campaign emails](#email-campaigns) if there are any, and stop. This keeps the roll-up at the same local hour through daylight-saving changes.

**Downloads emails that never went.** If the email service was down when a customer paid for a digital product,
every second hour's run tries that email again, for orders paid in the last 7 days: up to 5 times each,
about a day and a half in all. One that still can't go is listed in the roll-up (use **Resend** on the order).
Refunded and disputed orders are left out.

**The housekeeping tick** (an hour before the roll-up) runs on its own, so its requests never come out
of the roll-up's allowance (Cloudflare limits how many outside requests one run can make: 50 on the
Free plan). A clean-up that fails is recorded and reported in the roll-up an hour later.

**Request budgets.** On Free, [Workers](https://developers.cloudflare.com/workers/platform/limits/)
allows 50 external subrequests and 1,000 internal subrequests per invocation.
[D1](https://developers.cloudflare.com/d1/platform/limits/) allows 1,000 queries per invocation on Free
and 10,000 by default on Paid (checked 2026-12-25). OpenDecoDesk uses smaller database budgets of
50 calls on Free and 1,000 on Paid for jobs that can continue later. These budgets count a batch as one
call and are separate from daily rows read and written.

When a busy morning has more tracking to look up than fits, the roll-up goes
out on time with what it has, and the next hours look up the rest; what they find is in the next roll-up. On the
Workers Paid plan, set `WORKERS_PLAN` to `paid` ([configuration.md](configuration.md)) and more is done at once.

- Fills in Stripe fees that weren't available when a card payment was first recorded.
- Deletes vendor web-service logs older than 30 days.
- Deletes customers' design uploads (see [shops-and-domains.md](shops-and-domains.md#customers-own-designs))
  that are older than 48 hours and on no order — up to 200 a day, in one go; any more wait for the next day.
- Deletes receipts and design, order and digital-product files uploaded more than 30 days ago that nothing in
  the database names (their form was never saved) — up to 1,000 a day, looking through at most 8,000 files a run
  (and 20 seconds); the next day carries on where it stopped. A storage bucket that isn't set up is skipped.
  The 30 days are there for a restored database: see [Restoring](#restoring).

**What the roll-up's tick does**, in order:

1. With the Shipping feature on: checks tracking on labels waiting for pickup and orders in transit,
   oldest first. An order whose label has been scanned is marked shipped and its customer is emailed;
   one that was delivered is marked delivered. It also checks suppliers' shipment notices and
   shipments of blanks you're waiting on. All of these share one limit of 40 outside requests a run
   (each lookup, each "your order has shipped" email and each supplier call counts, with room kept
   for the roll-up email itself). Up to 8 go to blanks, the rest to customers' packages, and the suppliers get
   what is left. What wasn't reached is done in the next hours, up to four of them, each looking only at what
   hasn't been looked at yet that morning: up to 10 for blanks, 20 for customers' packages, and what is
   left for the suppliers; what nobody needs of that goes to customers' packages. Anything still over waits for tomorrow, longest without a look first.
2. Collects what is new since the last roll-up: orders (not test or voided ones), payments, refunds
   and disputes, gift cards sold online, customers' answers to design proofs, deliveries and pickups, failed admin sign-ins,
   and problems (an email that couldn't be sent, a Stripe webhook that failed, a roll-up that
   failed). A customer's answer to a quote shows as **Quote** (not Invoice). With the Run order and production feature on, it also lists machine maintenance that's due (never a
   reason to send on its own). An **Unpaid POs** section lists POs waiting to be accepted and Net 30
   orders that have become late, with totals, or a line saying it is watching when there are none
   (never a reason to send on its own either; see [Net 30 terms and POs](#net-30-terms-and-pos)). In the
   new-orders table a Net 30 order's Payment reads "Net 30 · PO needed" or "Net 30 · PO 1001".
3. Sends one email. If there is **nothing new**, the scheduled run sends a short "nothing new"
   email instead, so a quiet morning can't be mistaken for "it didn't run" (switch that off on
   Communications if you'd rather hear nothing).

**Recurring expenses** recorded by the run are listed once, in the roll-up the **morning after** they were
recorded — not on every quiet morning until the next full roll-up. They are listed whenever an email goes out
that morning, and by default a recurring expense alone is enough to send a roll-up (an option on Communications).

**Email settings** (Communications, at the top; Back office can read them, Manager and Admin change them):

- **Daily roll-up**: send it or not; send the short "nothing new" email on a quiet morning or not; whether a
  recurring expense alone sends a roll-up.
- **As it happens** — new orders, payments, refunds, disputes and card payments that need a look, design
  responses, quote responses, invoice delivery choices, gift cards sold. Each has two ticks:
  **Right away** (an email when it happens; off to start) and **Daily roll-up** (listed in the morning email; on
  to start). A kind emailed right away that the roll-up doesn't list is marked handled at once; if that email
  can't be sent it stays for the roll-up. Disputes and card payments that need a look are always listed.
- **Checked once a day** — delivered, picked up by the carrier, labels waiting, shipped and waiting on delivery,
  blanks in transit, blank prices to check, products below a pricing target, recurring expenses, machine
  maintenance, rush fees to set, unpaid POs — each only has the **Daily roll-up** tick.
- **Roll-ups off**: the morning checks still run (tracking, vendor shipments, recurring expenses). You are still
  emailed **problems** — a failed email or webhook, 5 or more failed admin sign-ins, a dispute or card payment that
  needs a look — in one short email named "Problems to look at". Everything else stays on Communications, and
  the day is closed: turning the roll-up back on never sends a backlog.
- Whatever the roll-up doesn't list is still shown on Communications until that morning's run.

A new order emailed right away is for orders placed on a shop's storefront (not test orders, orders staff type
in, imports or gift-card purchases, which have their own "gift cards sold" tick).

**If the email can't be sent**, or the run itself fails, it is tried again at the next runs the same day — an hour
apart on the web, two hours apart in the desktop version — up to 3 times in all, and stops as soon as one goes out:
one roll-up a day. That goes for the short "nothing new" email too. Progress is only saved after the email is sent, so
after 3 failures the next morning's roll-up has everything, with the failures among its problems. A shop's
very first roll-up covers the 24 hours before it; if it can't be sent, the next one still begins there.

**The subject** counts what needs you first, by name: "1 dispute filed" is a chargeback; "1 payment on an order already
paid", "1 payment on a voided order" and "1 payment of more than was owed" are card payments Stripe took that weren't
owed — look at the order, and refund them in Stripe if they shouldn't have been paid.

**In the admin:** Settings → **Communications** shows what the next roll-up will contain, when the
last one ran and what it found, and has a **Check now** button for the tracking checks.
With many shipments on the way, one press checks as many as a request can on Cloudflare's Free plan and says there are
more; press it again to carry on.

**By hand:** `POST https://admin.<your domain>/api/daily-digest` with the JSON body
`{"key": "<CRON_SECRET>"}` runs it immediately. A manual run sends nothing when there is nothing new.
The installer generates `CRON_SECRET` and never shows it, so to use this call first set it to a
value you know: `npx wrangler secret put CRON_SECRET`. With Cloudflare Access in front of the
admin hostname, send the call to one of your shop hostnames instead, since Access stops it at
the admin's (not tried with Access on).

**Needs email.** With no email provider set up, the roll-up has nowhere to go — see
[email.md](email.md).

## Backups

Your orders, customers and books live in one D1 database. Back it up somewhere you control.

### The backup script

`scripts/d1-backup.sh` exports the whole database as SQL, compresses it, and uploads it to a
**private** R2 bucket as `<database>/daily/<UTC timestamp>.sql.gz`. When the month (UTC) has no
`<database>/monthly/<YYYY-MM>.sql.gz` yet, it also uploads the same file under that name, so the
first run of the month that works makes the month's copy (a failed or missed run on the 1st doesn't
leave the month without one). If it can't tell whether the month's copy is there, it uploads it
again. It refuses to upload an export that has no tables or no data in it.

One-time setup: the bucket, and a rule that deletes each daily copy after 35 days (so a nightly
backup doesn't pile up forever). There is no rule for `monthly/`: one copy a month is kept
indefinitely, for the records that need years.

```bash
npx wrangler r2 bucket create opendecodesk-db-backups
npx wrangler r2 bucket lifecycle add opendecodesk-db-backups expire-daily-backups "opendecodesk-db/daily/" --expire-days 35
```

(With another bucket or database name, use those names; the rule's prefix is `<database>/daily/`.
`npx wrangler r2 bucket lifecycle list opendecodesk-db-backups` shows the rules.)

Keep that bucket **private**: the files contain your customers' names, emails and addresses.

**Backups from before this layout** sit directly under `<database>/` (`<database>/<UTC timestamp>.sql.gz`).
The rule doesn't touch them, because they aren't under `daily/`. Keep one from the start of each
month you want kept and delete the rest by hand in the dashboard (R2 → the bucket), or leave them;
nothing new is written there.

Run it by hand:

```bash
CLOUDFLARE_ACCOUNT_ID=<your account id> npm run db:backup:now
```

Set `CLOUDFLARE_API_TOKEN` in your environment with D1 read and R2 edit permissions, including access to both bucket domain settings. A Wrangler login alone cannot verify privacy. Disable r2.dev and remove all custom domains from the backup bucket. If privacy cannot be confirmed, the script reports the local SQL copy and skips upload. Protect that file and retry. A different bucket name can be given with `BACKUP_BUCKET=…`, and a
different database name as the script's first argument.

### Nightly, from GitHub Actions

`.github/workflows/d1-backup.yml` runs the same script every night — **but only in a repository
where you have switched it on.** In a fresh fork or copy it does nothing, so it can't fail every
night (or run against the wrong account) just because the repository was copied.

To switch it on, in your own (private) repository's settings:

1. **Secrets** (Settings → Secrets and variables → Actions → Secrets):
   - `CLOUDFLARE_API_TOKEN` — a Cloudflare API token that can read D1 and write to R2, and nothing
     else.
   - `CLOUDFLARE_ACCOUNT_ID` — your account id.
2. **Variable** (same page → Variables): `D1_BACKUP_ENABLED` = `true`.

It can also be started by hand from the Actions tab (it still needs the variable and the secrets).
Check the first run's log, and check that a file really appeared in the bucket.

GitHub pauses scheduled workflows in a repository that has had no activity for a while; if you
rely on this, look at the bucket now and then.

### Backup health and storage

In **Actions → Backup health and storage**, open a run’s **Summary** to see the latest
daily export, latest file inventory and last matching set in UTC. The report counts objects
and bytes in daily, monthly, pre-update, file and other storage. Set `D1_BACKUP_DATABASE_ID`
to the UUID of the Worker’s D1 binding to separate this installation’s pre-update copies.
The report covers the configured bucket and database prefix. It excludes live uploads.
If your updater writes to a different bucket, check that bucket separately.

The monitor uses the same private repository, credentials, bucket, database, source list,
enable switch and concurrency group as the backup job. If missing, copy
[the monitor template](../scripts/backup-monitor.yml) into
`.github/workflows/backup-monitor.yml` alongside the backup workflow. Keep both scripts
and workflows on the same release. Run the backup first, then run the monitor manually.

The separate 11:17 UTC check fails when daily SQL is missing or over 30 hours old, or
when the latest daily export lacks a matching inventory for the configured source buckets.
It checks archived object names and sizes. Only a restore verifies file contents. Rehearse a restore before relying on a copy.
If the export is over 30 hours old, first open **Actions → Nightly D1 backup**.
GitHub can delay the scheduled 03:00 UTC start. If today's job is queued or running,
let it finish and rerun **Backup health and storage**. If the job failed, never started,
or the alert persists, check the schedule, credentials and backup log. The 30-hour
threshold catches a missed night at the next scheduled check.

Enable GitHub Actions failure notifications for the responsible owner. If both workflows
are disabled or GitHub scheduling stops, neither can alert you. For independent monitoring,
schedule `node scripts/backup-monitor.mjs` on another machine with Node 22, the same
credentials, `DATABASE`, `BACKUP_BUCKET` and `R2_BACKUP_BUCKETS`, and alert on nonzero exit.
Leave retention off on that machine.

**SQL retention is off by default.** Choose the following repository Actions variables
only after checking your records policy and testing a restore.

| Variable | Effect |
|---|---|
| `D1_RETENTION` | `off` reports storage only. `preview` lists eligible keys and bytes. Only `apply` removes SQL copies. |
| `D1_KEEP_DAILY_DAYS` | Daily SQL window. A bucket lifecycle rule still expires objects independently, even during preview. |
| `D1_KEEP_MONTHLY_DAYS` | Monthly SQL window. Leave unset to keep monthly records indefinitely. |
| `D1_KEEP_UPDATES_DAYS` | Pre-update SQL window. Requires `D1_BACKUP_DATABASE_ID` and a matching D1 database name and ID. |

Each window is independent. Use whole days from 35 to 99999. An unset window never
authorizes deletion. Run `preview` first and review the keys before selecting `apply`.
The monitor preserves the newest copy per class, objects modified within the window,
unrecognized names and all file backups. Copies made while approving a desktop migration
(`…-before-hybrid.sql`) are counted as unrecognized, so delete those yourself when you no longer need them. It rechecks the listing and processes at most
50 eligible SQL copies per check, oldest first. A failed deletion stops the batch.
After a failure, review the log and preview the remaining copies before resuming.
[File retention](#automatic-file-retention) has its own settings.

### Include uploaded files

The nightly job and `npm run db:backup:now` save only D1 by default. To include uploads, set
the **Actions variable** `R2_BACKUP_BUCKETS` to a comma-separated list of your actual source
bucket names. A standard install with all three enabled uses
`opendecodesk-images,opendecodesk-receipts,opendecodesk-designs`. Include only buckets you
have attached to this site. For a local run, set the same environment variable and supply
both Cloudflare credentials above. The file script needs Node 22 and an API token even
if you have signed in to Wrangler.

Keep the destination separate and private. The file option stops before exporting SQL if
the backup bucket has r2.dev enabled or any custom domains. Do not serve the bucket through
a Worker either. Use a different database name per installation. Set `D1_BACKUP_DATABASE`
and `D1_BACKUP_BUCKET` in Actions if your names differ from the defaults.

Before scheduling, run `node scripts/file-backup.mjs check` with the same token, account,
bucket and source settings as the job. This read-only check asks Cloudflare about both
r2.dev and custom domains and checks the source names. If access is refused, confirm the
account and token permissions before relying on file backups.

A typo in a file source fails the file step after the SQL backup is saved. If the domain
checks are unavailable, the script exports D1 and retries the privacy check before uploading.
If it still cannot confirm privacy, it stops with an error and prints the path to the
compressed SQL file on that machine. A GitHub-hosted runner is temporary, so rerun the job
as soon as possible. There is no remote copy from that run.

Run the job by hand first. Look for both the daily SQL file and
`<database>/files/snapshots/<same timestamp>.json.gz`. This inventory is written last.
A failed file copy can leave a usable SQL backup without an inventory. Run the job again.
It reuses files already copied, including on a large first run that exceeds the job timeout.
File transfers retry temporary failures up to three times with increasing delays. A requested
wait over two minutes ends the run. Empty folder markers are skipped. Files over 300 MB and
unsupported paths stop the file backup and the error identifies the bucket and key.
The two backups are taken in sequence. Pick a quiet time because changes during the run
can leave files and database records out of sync.

**Storage costs.** The first copy needs roughly the size of the source files again.
Later runs list the buckets and copy only new or changed file versions. Inventories and
old file versions stay indefinitely by default, including uploads deleted from the site.
Watch R2 usage and account for this when deleting customer data. Never apply the daily
SQL expiry rule to `files/objects/`. Multiple inventories can share a file. These copies
are in the same Cloudflare account and do not protect against losing access to the account.

### Automatic file retention

With file backups enabled, set the Actions variable `R2_FILE_RETENTION` in the repository
running the nightly job. If you copied an older workflow, update it from
[the current template](../scripts/nightly-backup.yml) so it passes this variable to the script.

| Value | After a successful file backup |
|---|---|
| Unset or `off` | Keep everything. |
| `preview` | Report inventories kept and expired, unused file versions and their total bytes. Delete nothing. |
| `apply` | Automatically remove expired inventories and unused versions each run. |

Start with `preview`. Review the counts in the job log and test a recovery before choosing
`apply`. Both modes read the inventories and list the archived files, adding R2 requests.
The normal backup still runs in preview mode.

Keep all inventories from the past 35 days and the first successful file inventory of each
UTC month indefinitely. Monthly files can therefore include uploads deleted long ago.
A version is eligible for deletion only when it is older than 35 days and no kept inventory
uses it. This includes unused copies left by interrupted runs. Cleanup is confined to
`<database>/files/`. The SQL lifecycle rule, update backups and live uploads are separate.

Use only one backup job per database and bucket. The workflow serializes runs in its own
repository. Do not run a second job or manual backup against the same location while it
runs. If a file needed by a kept inventory is missing or the inventory list changes during
checks, cleanup stops. Investigate the job log before retrying. A partially completed cleanup
can resume on the next successful backup.

See [troubleshooting nightly file retention](file-retention.md) for missing monthly files,
unfinished cleanup and repeated failures. In `apply` mode a small status file records the
first interruption. If cleanup is still interrupted seven days later, the job fails even
though the new backup was saved.

### Recover uploaded files

On a trusted computer, set the same Cloudflare credentials and `BACKUP_BUCKET` if needed.
Choose the inventory that matches the SQL backup and a folder that doesn't exist yet.

```bash
node scripts/file-backup.mjs restore opendecodesk-db/files/snapshots/2026-12-11T030000Z.json.gz recovered
```

If recovery stops, rerun the same command with the same folder. Keep the hidden
`.recovering` file in place. The script verifies the inventory identity and rechecks the size
and SHA-256 of each existing file. It downloads only missing or damaged files and refuses
a folder from another snapshot or a completed recovery.

Only a completed recovery writes `recovered/inventory.json`. Each entry gives the original
bucket (`source`), object name (`key`), metadata (`http` and `custom`) and local filename
(`version`). The script checks each file's size and SHA-256 before saving it. It never
writes to the live site. Keep the recovery folder private.

**Optional bulk upload.** To put files back without matching each hash by hand, install
a current AWS CLI v2 on the recovery computer. Set `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` to R2 S3 credentials for that account, in addition to the Cloudflare
credentials above. Keep these credentials local. This command needs permission to create a
bucket and write objects. Run it once per source with a new destination name.

```bash
node scripts/upload-recovery.mjs recovered opendecodesk-images recovered-images-20261211
```

The command checks the recovered files, creates a private bucket, checks its domains,
then uploads the original keys and recorded metadata. It refuses existing buckets and
uses conditional writes to prevent overwrites. If interrupted, check the partial bucket
and use another new name to retry. Check the files against the restored database before
switching bindings. No bindings are changed for you.

### Restoring

Restore into a **new, isolated** database first. Keep the public Worker on its existing database until cutover. Set the Worker variable `RESTORE_MAINTENANCE=1` before switching databases or rewinding in place. Verify the Worker returns HTTP 503 and scheduled jobs are paused. Keep external writers and other routes to the database offline too. Never attach a partially imported copy.

```bash
# 1. Get a backup and unpack it
npx wrangler r2 object get opendecodesk-db-backups/opendecodesk-db/daily/<file>.sql.gz --remote --file backup.sql.gz
# (or …/opendecodesk-db/monthly/<YYYY-MM>.sql.gz for an older one)
gunzip backup.sql.gz

# 2. Make it loadable (writes backup.restore.sql)
node scripts/prepare-restore.mjs backup.sql

# 3. Load that into a new database
npx wrangler d1 create opendecodesk-db-restore
npx wrangler d1 execute opendecodesk-db-restore --remote --file backup.restore.sql
```

Step 2 is needed: a backup doesn't load as D1 writes it. D1 puts each table's rows before the next table, so a shop's row
stops the load with `no such table: main.transfers`; and it refuses any SQL statement over 100 KB, so a row with a long
value (a published catalog, a large campaign email) stops it with `statement too long: SQLITE_TOOBIG`. The script makes
every table first and splits the long rows. It works on every backup, old ones and the ones **Update now** saves included,
and leaves the backup file as it is.

#### Review web access before reopening

The current SQL preparation and website recovery tools expire sessions, disable restored users, remove their login and two-step credentials, retire device approvals and revoke web sync. They preserve accounting data, staff attribution and exchange checkpoints. Protect both SQL files as secrets. For an in-place Time Travel restore, generate `node scripts/restore-access.mjs --quarantine > hold.sql` and run that file on the restored database while still offline. For older schemas, migrate the isolated copy before applying these current-schema steps.

1. Compare users and roles with current staff. Query `SELECT id,email,role,status FROM users` and verify no users are active. Check `admin_sessions` is empty and any `exchange_pair` is revoked. If `exchange_stage` contains a pending transfer, stop and use a matching pre-pause copy. Do not clear checkpoints.
2. Rotate the Worker's `PROXY_ADMIN_PASSPHRASE` to a fresh secret. Retire any legacy `TOTP_SECRET`. Verify the current owner's identity independently. Generate `node scripts/restore-access.mjs --authorize-admin 42 > owner.sql`, substituting the verified administrator's numeric ID. Review the SQL and execute it against the isolated database with `npx wrangler d1 execute opendecodesk-db-restore --remote --file owner.sql`. Check exactly one approved administrator is active. A never-configured database with no users uses first-time setup.
3. Check all sales, payments, refunds, files and inventory since the backup and hold outstanding campaigns before lifting maintenance. Use a restricted route for initial login. Sign in with the fresh setup secret, set a new personal password and enroll two-step sign-in. Reset credentials and reactivate staff individually after review. Verify removed staff are still disabled.
4. Keep sync revoked until both sides agree on their last accepted receipts. Use the verified replacement computer workflow to approve fresh keys for a matching desktop. If history differs, keep both copies and reconcile before continuing.

**One-click installs.** Pause ordering and keep the original database. In your private GitHub
copy, edit the production branch’s `wrangler.toml` to set the `DB` binding’s `database_id`
and `database_name` to the restored database. Commit only that configuration change.
Keep the SQL and secrets private. Wait for Cloudflare to rebuild, confirm the deployed
Worker’s binding points to the restored ID and check a known order before reopening.
A local deployment alone can revert on the next build. Check the backup schedule also
targets the restored database.

For a manually deployed site, put its id in `database_id` (and its name in
`database_name`) in `wrangler.toml` and run `npm run deploy`. Keep the old database until you
are sure. Remove `RESTORE_MAINTENANCE` only when ready for the restricted recovery login, then restore public access after verification.

For a mistake made recently, D1 also has a point-in-time restore of its own
(`npx wrangler d1 time-travel restore <database> --timestamp=<time>`), which rewinds the database in
place. How far back it reaches depends on your Cloudflare plan — see Cloudflare's D1 documentation.
It is not a substitute for backups you hold yourself.

**Email campaigns after a restore.** A campaign that was scheduled or sending at the restore point would send again what has
gone out since. `prepare-restore.mjs` pauses those campaigns; after a **point-in-time** restore, pause them yourself
straight away:

```bash
npx wrangler d1 execute <database> --remote --command "INSERT OR REPLACE INTO global_settings (key, value) SELECT 'campaignHeld:' || id, json_object('why', 'restored') FROM email_campaigns WHERE status IN ('scheduled', 'sending')"
```

Each then shows as **Paused** on the Email campaigns page, with a **Go on** button.

**Files are not in the database.** Restore them separately from a matching
[file inventory](#recover-uploaded-files) if you enabled file backups. **Update now**
still backs up only the database.

**After a restore, re-enter what was lost within 30 days.** A restored database no longer names the
receipts and design, order and digital-product files that were saved after the restore point. The
files themselves are still in the buckets, and the daily housekeeping leaves each one alone until
30 days after it was uploaded. Re-enter those records within that time, uploading each file again
(`npx wrangler r2 object get <bucket>/<file> --remote --file <name>` fetches one from a bucket if you
no longer have it). After the 30 days, the housekeeping deletes any file the database still doesn't
name, for good.

## Migrations

The database's structure changes only through the files in `migrations/`, applied in order. Each
is applied once; `wrangler` keeps the list of applied ones in the database (table `d1_migrations`).

```bash
npm run db:pending    # which migrations has this database not had yet?
npm run db:migrate    # apply them
```

- A **new** database is not built by running the migrations (the earliest ones change tables that
  must already exist). It is built from `schema.sql`, with every migration recorded as already
  applied — `npm run setup` does this. See [setup.md](setup.md).
- `schema.sql` always equals "every migration applied"; a test fails if they drift apart.
- Apply migrations **before** deploying code that needs them. If code runs without them (a bare
  `wrangler deploy`, or a migration that failed partway), some pages can show $0 or empty lists. The
  app checks for this: Global settings → Setup status marks the **Database** line as not ready and
  names the updates it hasn't had, and the morning roll-up reports it until they are applied.
- According to `wrangler`'s own help, a migration that fails is rolled back and the ones before it
  stay applied. Back up first anyway.

### A database without a migration record

If a database has its tables but `d1_migrations` is empty or missing, `wrangler` would try to apply
every migration from the first and fail. `npm run setup` fixes this by itself for an **empty**
database (no orders). For a database **with orders** it stops, because it can't know which
migrations that database has really had.

If you are certain the database's structure matches a particular version of this repository, check
out that version, and record its migrations as applied:

```bash
node -e 'import("./scripts/setup.mjs").then(S => console.log(S.migrationRecordSql(require("fs").readdirSync("migrations"))))' > record.sql
npx wrangler d1 execute DB --remote --file record.sql
```

Then return to the current version and run `npm run db:migrate`. Take a backup first.

### A database from an earlier copy

A database made by an earlier copy of this code — an install from before OpenDecoDesk, or a private fork —
has had the same migrations under **other numbers** (`0056_users_and_roles.sql` where this repository has
`0053_users_and_roles.sql`), and `wrangler` decides what to run by file name, so `npm run db:migrate` would
try to run them again. `scripts/adopt-db.mjs` matches them by their description (the part after the number)
and records this repository's names for the ones already applied; the old rows stay, so the old code still
works against the same database. It only prints SQL — read it before running it:

```bash
npm run db:backup:now
npx wrangler d1 execute DB --remote --json --command "SELECT name FROM d1_migrations ORDER BY id" > applied.json
node scripts/adopt-db.mjs applied.json                 # what it matched, what's still to run, what it doesn't know
node scripts/adopt-db.mjs applied.json --sql > adopt.sql
npx wrangler d1 execute DB --remote --file adopt.sql
npm run db:pending                                     # only this repository's own additions should be listed
npm run db:migrate
```

`--undo-sql` writes the SQL that removes the names it recorded. Migrations the database has that this
repository doesn't (a data fix only that install needed) are listed and left alone — check each one.

That copy also signed passwords, sessions and links under its own name: set `LEGACY_LABEL_PREFIX`
([configuration.md](configuration.md)) before the first deploy, or every password stops working. Its
business details (name, payment instructions, inboxes) were part of its code; fill them in under
Global settings → Business profile before opening the shops. Pictures it kept under `public/images/`
aren't here: copy them to your pictures bucket and point the products at them.

## Upgrading to a newer version

1. **Back up** (above).
2. Get the new code: `git pull` (or merge the new release into your copy), then `npm ci`.
   Your `wrangler.toml` has your own database id, hostnames and settings in it. Keep those changes
   — commit them on a branch of your own, or set them aside and put them back — and don't publish
   that file. A fork of a public repository on GitHub is public too, so keep your own copy in a
   private repository or a branch that only exists on your computer.
3. Read the release notes for anything to do by hand.
4. `npm run deploy` — it applies new migrations, lists every shop's hostname in `wrangler.toml`,
   checks with Cloudflare that no hostname the Worker has would be dropped, and then deploys, in that
   order, stopping at the first failure (`npm run deploy -- --check` does the checks and lists the
   migrations still to run, changing nothing). Don't use a bare
   `npx wrangler deploy` on an installed site: it detaches any shop hostname that isn't listed in
   `wrangler.toml` ([shops-and-domains.md](shops-and-domains.md#by-hand)), and code deployed
   before its migration has run refuses sign-in until the migration is applied.

   **A restore point before migrations.** When the database has migrations to apply, `npm run deploy`
   first asks D1 Time Travel for a bookmark of the database as it is, and prints it with the command
   that puts the database back:

   ```bash
   npx wrangler d1 time-travel restore opendecodesk-db --bookmark=<bookmark>
   ```

   If the bookmark can't be had, it stops before changing anything. `npm run deploy -- --no-backup`
   applies the migrations without one (the nightly backup above is then what you go back to). In
   Cloudflare's build (an install made with the Deploy button, deploying on each push) a missing
   bookmark is only a warning, since nobody is there to add the flag: the migrations go ahead, and
   Time Travel can still restore to a time before the deploy. If the
   deploy itself fails after the migrations ran, the message names the migrations that were applied,
   gives that restore command, and says whether `wrangler.toml` was updated. Restoring also undoes
   anything written to the database after the bookmark, so use it only when the old version can't run
   on the new tables; usually it is enough to fix the problem and run `npm run deploy` again.
5. Open the admin, look at Settings → Global settings → Setup status, and check a shop's page loads.

**Coming from a version with one shared admin password:** nothing is lost. Everyone is signed
out once. Sign in with the password you had and any email (or none); with two-step sign-in on,
it asks for your code as before. You are then asked once for your name and email, and from then
on you sign in with that email. You are the first admin; add the others under Settings → Users.

`npm run setup` is also safe to run again at any time: it changes nothing you don't re-enter.

Web releases are tagged `web-v<version>` on GitHub, with notes saying what changed and anything to do
by hand ([the releases](https://github.com/OpenDecoDesk/opendecodesk/releases); the `desktop-v…` ones
are the desktop program's). Upgrading an install made from this repository has not been done by anyone
yet, so treat the first upgrade with care.

### Which version you run, and the update check

**Settings → Global settings → Updates** shows the version the site runs, like `2026.12.06.01` (the
date of its release and that day's build number). Code that isn't a release says `dev`. The Worker's
log (Cloudflare dashboard → the Worker → Logs) has it too, once a day, with the daily housekeeping
and with each update check.

**Check for updates** (on unless you turn it off, on the same page) has the Worker ask GitHub once a
day, on its hourly scheduled run, whether a newer web release is out:

- **What it sends:** a plain `GET https://api.github.com/repos/OpenDecoDesk/opendecodesk/releases`,
  the public list of releases. Nothing about your shop, your address, your users or your orders goes
  with it, and nothing is sent to the OpenDecoDesk project. GitHub sees the request come from
  Cloudflare, as it would for any visitor. GitHub answers at most 60 such requests an hour from one
  address, and Cloudflare's addresses are shared with other sites, so the API often refuses (403).
  The check then reads the same list from GitHub's public releases feed,
  `https://github.com/OpenDecoDesk/opendecodesk/releases.atom`, with a plain `GET` too. When a GitHub
  token is connected for [Update now](#update-now), the API request carries that token, which has a
  limit of its own.
- **What it keeps:** the newest `web-v…` release's version, link and date, and when it checked, in
  the database (`global_settings`, key `webUpdateCheck`).
- **When it fails** (GitHub slow, down or refusing): it gives up after 5 seconds, writes a line in the
  Worker's log and tries again a day later. No page waits for it, and nothing else is affected.
- **Check now:** the button beside the last check's line asks GitHub at once, the same request, instead
  of waiting for the next day's check. The line then shows what it found, and when a newer version is
  out the banner below appears without reloading. The next daily check counts its day from this one.
  Pressed again within a minute, it doesn't ask again. It needs Global settings at **Edit** (the Admin
  role by default), and it isn't there while **Check for updates** is off.
- **Turning it off:** untick **Check for updates** and save. Nothing is asked from then on, and the
  banner below doesn't show. A `dev` build never checks. The desktop program doesn't use this: it has
  its own (Help → Check for updates when OpenDecoDesk opens; [desktop.md](desktop.md)).

**The banner.** When a newer version has been found, every **Admin** (the Admin role, not a role with
Global settings) sees a line under the menu on their next page: **Version X is available**, with
**Release notes** (the release's page on GitHub) and **How to update** (this section). Other roles
and shop visitors never see it, and no page anyone opens asks GitHub anything. The **✕** hides it for
that Admin until a still newer version comes out. It is kept on their account, not in the browser,
so it stays hidden on every computer they sign in from, while the other Admins still see it until
they close it themselves. The banner's **Update now** opens Global settings → Updates; updating is
either the steps above or, for an install made with the Deploy button, Update now (below).

### Update now

An install made with the Deploy button can update itself from **Global settings → Updates → Update
now**. Like saving service keys, it needs Global settings at **Full**, which only the Admin role has
unless you give it to another. It isn't in the desktop program, and not on a `dev` build.
It works on the copy of OpenDecoDesk in your GitHub account that Cloudflare builds the site from: it
commits the new release into that copy, and Cloudflare's build then applies the database changes (with
its own Time Travel restore point) and deploys it, as after any change you push there yourself.

**What it needs, once:**

- **Your Cloudflare account connected** (Settings → Setup questions → Connect Cloudflare), with a key made by the current
  button: it now also asks for **Account → D1 → Edit**, for the backup. A key made before this
  version doesn't have it. When the update says so, make the key again with the button and save it.
- **A GitHub token for your copy.** Updates has a link that opens GitHub's form for a fine-grained
  token, already named and with **Contents: Read and write**. Under **Repository access**, choose
  **Only select repositories** and pick your copy. GitHub can't pick it for you. Paste the token in
  Updates and type your password. It is checked against the copy and saved as the Worker secret
  `GITHUB_UPDATE_TOKEN`, through the Cloudflare key, beside your other keys. It is never shown again
  or written to the database or the log; only the copy's name and the token's last four characters
  are. The site has it within a few seconds; an update started at once waits for that. **Disconnect** removes it. The token expires after a year: then make a new one and connect again.

**What Update now does**, after asking for your password again. Each step is its own request, and the
page carries on from where it got to if you come back to it:

0. **A copy that is ahead.** First it checks that your copy doesn't already run code newer than the
   release. That happens when you bring OpenDecoDesk's `main` branch into your copy yourself, between
   releases. Update now would then put older versions of those files back, so it stops before doing
   anything and says so. Keep updating such a copy the way you have been: merge in `main`, then deploy.
   A copy made with the Deploy button, and one only ever updated with Update now, never stops here.
1. **Backup.** It makes the R2 bucket `opendecodesk-db-backups` if it isn't there, asks D1 for a Time
   Travel restore point, and has D1 export the whole database as SQL into that bucket, named
   `opendecodesk-db-<database-id>-<time>-before-<version>.sql`. If **R2 isn't switched on** for your Cloudflare account,
   it stops here and changes nothing. To switch it on, open **R2** in Cloudflare's menu and switch it
   on (it asks for a payment method; a shop's backups fit in the free allowance), then press Update
   now again. While the export runs (seconds for most shops), D1 answers other requests a little later.
   The updater reads the Worker's D1 binding called `DB` and checks that the database contains
   this update's ID. If it can't confirm the match, it stops. Check the Worker name and the
   `DB` binding in Cloudflare before starting a new update.
2. **Plan.** It compares three lists of files: the release this site runs, the new release, and your
   copy. Only files the release changed are touched. It always leaves alone:
   - `wrangler.toml`, which holds your site's own settings;
   - `.github/`;
   - files only your copy has.

   It stops for you to decide when:
   - **Files you changed** are also changed by the release. It lists them, and **Replace them and go
     on** puts the release's version in their place (yours stay in the copy's history on GitHub).
     **Cancel** stops with nothing changed. A copy made with the Deploy button between two releases
     has a few such files too. Replacing them is right then.
   - **The release changes `wrangler.toml`.** That release has to be done by hand (its release notes
     say what to change), and nothing is committed.
   - **Your copy isn't at the version the site runs.** A build may have failed or not run yet, and
     nothing is committed.
3. **Copy and commit.** It copies those files from the release into your copy, a few at a time (up to
   about 1 MB of files a request, so big files stay within the free plan's time per request), and
   commits them in one commit, "OpenDecoDesk web &lt;version&gt;", on top of your branch. The commit
   message names the backup and the restore point. If anything was pushed to the branch while it ran,
   the commit doesn't go in, and you press Update now again.
4. **Build.** Cloudflare builds and deploys the commit. The page waits for the site to report the new
   version, usually a few minutes. If it doesn't within 20 minutes, open Cloudflare → Workers &
   Pages → your Worker → **Deployments** (or **Builds**) to see why. The site keeps running the old
   version until a build succeeds.

**Stopping, and picking up again.** While it runs, the page shows **Cancel the update**. Pressed during
a step, the step finishes first and the update then stops as cancelled; the page says so meanwhile and
nothing in your copy changes. The commit step can't be cancelled once it has started. If the page was
closed, or a step stopped answering, **Keep going** carries on from where it got to, within 15 minutes.
After that the update has stopped, and you start it again. While Cloudflare builds the commit, **Stop
waiting** closes the update (the commit stays) so another can be started.

**If Cloudflare is temporarily unavailable.** The site saves progress and retries the database
check up to three times, normally after 15, 30 and 60 seconds. If Cloudflare asks for a longer
wait, the site waits up to five minutes per retry. For a longer delay or a continuing outage,
the update stops and you can try again later. Keep the page open or press **Keep going** when
you return. A missing or mismatched database binding stops the update immediately.

**When GitHub asks for a wait.** GitHub limits how many requests an account may make in an hour, and how
many close together. An update that meets a limit isn't ended, and nothing is wrong with the token: the page
says until when it waits (at most about an hour) and goes on by itself then, from where it was, while the
page is open. Closed meanwhile, it offers **Keep going**. While connecting a copy, it says to try again later. When the
commit comes more than an hour and a half after the backup, a new backup and restore point are made
first, so they hold what was saved meanwhile. The files already copied aren't copied again. That is done
once. If the limits go on for hours more, the update ends and says so, with nothing changed: start it
again later.

**Going back.** Under **If you need to go back**, the page shows the backup's name and the restore
command. In your site's project folder, verify that the `DB` binding in `wrangler.toml`
has the database ID shown on the page before running the command.

```bash
npx wrangler d1 time-travel restore DB --bookmark=<bookmark>
```

Restoring also undoes everything saved after it, so use it only when the new version can't run on the
database. The restored database remembers the update as part-way. It doesn't go on by itself: if the page
offers **Keep going**, press **Cancel the update**. To go back to the old code, revert the update's commit in your copy on GitHub, and Cloudflare
deploys that too. The export in R2 is a full SQL file that loads into a new database once
`scripts/prepare-restore.mjs` has been run on it ([Restoring](#restoring)). Old backups
stay in the bucket until you delete them (Cloudflare → R2 → `opendecodesk-db-backups`).

An install run from a clone with `npm run deploy` is updated by hand (the steps above), and a site
that says `dev` has to be updated by hand once to a release before Update now can be used.

## Users and roles

People sign in with their own email and password. An admin manages them under
**Settings → Users**.

| Role | Shown as | Can use |
|---|---|---|
| `staff` | Back office | Orders, payments and refunds, shipping labels, production, inventory, catalog content, equipment lists, expenses, reports, design files |
| `manager` | Manager | All of that, plus creating and editing shops, custom domains, Publish, package sizes, the books (accounts and money, reconciling, expense categories, closing periods, the accountant's export) |
| `admin` | Admin | Everything, plus Users, the "Require two-step sign-in" switch, the audit log and Global settings |

What a role can't use isn't shown: no menu entry, link or button for it.

**Customers** is a permission of its own, "Customer records". Each role starts with the same level
there as it has for order details, so Back office can open, add and edit customers and archive
them, and Production can look at them. Changing a customer's tax exemption and merging two
customers need the full level, which Manager and Admin have. A role without the permission sees
no Customers button, no customer search on a local sale, and no link from an order to its
customer. A role you made yourself, or a built-in one whose permissions you have changed, starts
without it: set it under Settings → Users → Roles and permissions. What a customer's orders come to
(each order's total, paid and balance, and the customer's totals) shows only to a role with "Payments,
discounts and refunds" at the read level: Production sees which orders they are and how many. The **Edit
items** window and **Communications** leave order amounts out for a role without it too.

**Invoices and receipts** show every price and payment, so opening, saving or emailing one (**Invoice
PDF**, **Receipt PDF**, **Send invoice…**, **Resend email**, and the invoice a quote or a local sale can
send) needs two permissions: "Invoices and receipts", and "Payments, discounts and refunds" at the read
level. Production, as it comes, doesn't have the second, so it isn't offered them; nor is a role you made
yourself until you give it both. Customers open their own invoice from their link as before. The
suppliers' invoices kept with expenses and stock are something else, and follow the permissions of
those pages.

**A design approval's link** opens the customer's own page, where the design is approved. Only a role with
the edit level of order details is given it on the Orders page; other roles see the dates, the answer and
what the customer wrote. A quote's link is the same: the server gives it only to a role with the edit level
of "Quotes".

**Your own price on a local sale** (Override price) needs the edit level of "Payments, discounts and
refunds". Without it a product sells at the shop's price. A custom item has no price of its own, so
whoever records the sale types it.

**Quotes** is a permission of its own too, "Quotes". Back office can open, make, edit, send and
convert quotes; Manager and Admin can also cancel one (the full level); Production can't open them.
Converting a quote makes an order, so it also needs the edit level of order details, and a price of
your own on a quote's product line needs the edit level of payments, discounts and refunds, as on a
local sale. A role without the permission sees no Quotes button and no quotes on a customer's page.
As with Customers, a role you made yourself, or a built-in one you have changed, starts without it.
The page also needs the **Quotes** feature (Global settings → Features), on unless you turned it off:
off, the page is hidden for everyone and a quote link a customer already has answers "Quotes aren't
available." Turning it back on brings every quote back as it was.

**Fundraising** is a permission of its own under Reports, "Fundraising report". Manager and Admin
have it in full and Back office can read the report; Production can't open it. Recording a payout to
the group is an expense, so it needs the edit level of Expenses too (Manager and Admin) and the
Bookkeeping feature; setting up a shop's fundraiser needs the edit level of the shop's settings. As
with Customers, a role you made yourself, or a built-in one you have changed, starts without it
([Fundraising](#fundraising-the-report-and-payouts) below).

**Discount codes** is a permission of its own, "Discount codes". Manager and Admin can make, change,
switch off and delete codes; Back office can look at them and the orders that used them; Production
can't open the page. As with Customers, a role you made yourself, or a built-in one you have changed,
starts without it ([Discount codes](#discount-codes) below). On the Roles screen it is listed under **Leads**,
with Email campaigns, as in the menu.

**Capacity calendar**, **Supplies** and **Timesheets** are permissions of their own: on the Roles screen
Capacity calendar is under Production, Supplies under Inventory, and Timesheets under **Staff time**, with
**Time clock — my own time**. Capacity calendar: Admin and Manager in full, Back office and Production
can look at it (changing who is available needs the edit level). Supplies: Admin and Manager in full, Back
office and Production edit, so they can receive and count on the floor. Timesheets: Admin and Manager in
full, nobody else. Time clock — my own time (clocking yourself in and out) is every built-in role's. Supply costs,
hourly rates and labor are only sent to a role with "Money, costs and margins (everywhere)". As with
Customers, a role you made yourself, or a built-in one you have changed, starts without them ([Scheduling
and capacity](#scheduling-and-capacity), [Supplies](#supplies), [The time clock and
timesheets](#the-time-clock-and-timesheets) below).

**Gift cards** is a permission of its own, "Gift cards": Admin and Manager in full (including adjusting and
voiding), Back office can look, issue and resend, Production can't open the page. As with Customers, a
role you made yourself, or a built-in one you have changed, starts without it ([Gift
cards](#gift-cards) below).

**Net 30 terms** — putting an order on Net 30 and accepting its PO — is a permission of its own in the
Orders area: Admin and Manager in full, Back office edit, Production none. The **Unpaid POs** report is
one of its own under Reports: Admin and Manager in full, Back office can read it, Production can't open
it ([Net 30 terms and POs](#net-30-terms-and-pos) below).

**Board views** — "Board views: create, edit and assign", in the Orders area — decides who changes the
views of the orders board. Admin and Manager have it in full (make, change, delete, reset, and give views
to roles); Back office and Production read, which lets them switch among the views given to their role.
Using the board itself needs only order details at the read level. Order totals and balances, on the
board and on the Orders list, show only with "Payments, discounts and refunds" at the read level, so
Production doesn't see them. As with Customers, a role you made yourself, or a built-in one you have
changed, starts without it ([The orders board](#the-orders-board) below).

**Sales by…**, **Profit per job** and **QuickBooks export** are permissions of their own under Reports.
Sales by… and Profit per job: Admin and Manager, nobody else; Profit per job, and the Profit box on an
order, also need "Money, costs and margins (everywhere)". QuickBooks export: Admin and Manager in full, Back office can
download, Production can't open it. The **Gift card liability** report goes with the Gift cards
permission. As with Customers, a role you made yourself, or a built-in one you have changed, starts
without them ([Sales and profit reports](#sales-and-profit-reports), [QuickBooks
export](#quickbooks-export) below).

- **Adding someone:** name, email, role. You are shown a temporary password once; give it to
  them. They must choose their own the first time they sign in.
- **Someone leaves:** disable them. They are signed out at once and can't sign in. Users are
  never deleted, so the audit log keeps their name; enable them again if they come back.
- **Forgotten password, or a lost phone:** Reset password or Reset two-step in the list. Both
  sign that person out.
- **Changing a role** signs that person out; they sign in again as what they now are.
- **There is always an active admin.** The last one can't be demoted or disabled, and nobody
  changes their own role.
- **Require two-step sign-in** (the checkbox under the list): nobody is signed out. At their
  next sign-in, anyone without an authenticator app must set one up before anything else opens,
  and is given ten recovery codes. Turn your own on first.
- **A lost or shared computer:** Settings → **Sign out everywhere** ends every session you have, on
  every device, this one included. Turning your two-step sign-in on or off also signs your other
  devices out.
- **Failed sign-ins are limited:** 10 a minute from one address (an IPv6 address counts by its /64),
  10 every 15 minutes for one account, and 100 every 15 minutes across the whole site from anywhere
  (`ADMIN_AUTH_ACCOUNT_LIMIT`, `ADMIN_AUTH_GLOBAL_LIMIT`, see [configuration.md](configuration.md)).
  One address may use no more than a fifth of the site-wide budget (20 failures in 15 minutes)
  before it is refused on its own. Past the site's budget or an account's, a sign-in is asked for a
  Turnstile check first — when the Turnstile keys are set; without them it waits for the window to
  end. An address that signed in here in the last 30 days is let past the site's budget, so the
  people who work here keep signing in during a flood. And an address that signed in to an account
  in the last 30 days has its own 10 tries for that account, so someone failing on your email from
  elsewhere doesn't lock you out. An owner account with no email counts every try as one account.
  Someone already signed in is never locked out by them. Against a flood from many addresses, add
  a Cloudflare rate-limiting rule (WAF → Rate limiting rules; the free plan includes one) for the
  path `/api/admin-session`.
- **Everything above is in the audit log** (Reports → Audit Log → Security & users).

### Locked out

If the only admin has lost their password, or their phone and their recovery codes, run this on
the computer the site was installed from:

```bash
npm run setup -- --new-passphrase
```

It prints a new passphrase. Sign in with it (any email, or none): you are the first admin again,
your two-step sign-in is cleared, and you choose a new password. **Every other user's password
stops working too** — the list under Settings → Users marks them "password needs a reset", and
you reset each one. That is the price of passwords that a stolen database backup can't be used
to guess.

### Resetting a demo or test site

There is no reset script in this repository. If you write one that wipes and reseeds the
business data of a demo site, leave these alone so the people testing it keep their sign-in:
the `users` table, `admin_sessions`, `audit_log`, and in `global_settings` the keys `require2fa`
and `adminSecretMark` (plus `adminPassword`, `totpSecret` and `totpLastCounter` on an install
that hasn't been signed in to since it gained users). `global_settings` also holds the shop's
own settings, so reset it key by key, not as a whole table.

## Keeping an eye on it

- **Settings → Communications** — problems since the last roll-up (emails that failed, webhooks that
  failed), and when the roll-up last ran.
- **Reports → Audit Log** — who changed what: prices, settings, voids, refunds, sign-in changes.
- **Settings → Global settings → Setup status** — anything not configured.
- **The Worker's logs in the Cloudflare dashboard** — errors the code logged (`wrangler.toml` turns
  on `[observability]`).

## When things happened (order dates)

Every step recorded on an order — paid, manufactured, shipped, delivered, completed, a cancelled line, a
payment or refund, a local sale, a stock count correction or a transfer write-off — asks when it happened,
with the date and time defaulting to now, so a step entered later still carries its real date. A date in
the future, or one out of order (shipped before it was made), is refused. An order's **Dates…** window
changes or clears any of its dates at once — an order still waiting for payment has the **Dates…**
button too, beside its other buttons on the Orders page, so a placed date can be corrected before it is
paid. A date in a closed period (Periods & Export) is refused, both
into and out of it, so a filed month never changes.

Every date the app takes — these, due and needed-by dates, report ranges, expenses, blanks received,
expiry dates — has to be a day that exists. February 30 or April 31 is refused with the same message as a
badly typed date; it is never quietly moved into the next month.

### Pickup orders: Ready for pickup

An order with no shipping address and no tracking number is a **pickup order** (one going out by your
own delivery option, with an address, isn't). After QA/packed it gets a **Ready for pickup** button on
Orders, and its delivered button reads **Picked up**. Ready for pickup is a stage like the others: it
asks when, can be undone or changed in **Dates…**, works on several orders at once, and needs the same
permission as the late stages (shipped, delivered). The first time it is set, the customer gets the
"ready for pickup" email, unless it is switched off on Communications; **Send the
pickup email again** resends it ([email.md](email.md#what-gets-sent)).

## Minimum order quantity

A product can need a minimum number of pieces per order (the product form's **Minimum order
(pieces)**, counted across all its sizes and colours). The shop's cart won't place an order below it
and the server refuses one; a local sale, Edit items or a quote isn't refused but shows "Below the
shop's minimum of 12". Details in
[shops-and-domains.md](shops-and-domains.md#minimum-order-quantity).

## The menu

The row across the top of the admin, left to right: **Home**, **Run order** (always right after Home),
**Sales ▾** (Orders, Gift cards, Customers), **Leads ▾** (Quotes, Discount codes, Email campaigns),
**Manage catalog**, then the menus Catalog, Production, Inventory, Finance, Reports and Settings. Each
menu with ▾ opens a list; on a phone the menu button opens a sheet with Home and Run order first, then the
Sales and Leads lists, then the others. A role sees only what it can open, and a list with nothing in it
for that role isn't shown at all (Production, for example, has no Leads menu).

**Discount codes** and **Email campaigns** are pages of their own (the Marketing page and its tabs are
gone). Old bookmarks still work: `#discounts/campaigns…` opens the same campaign at `#campaigns…`, and
`#orders`, `#quotes`, `#giftcards`, `#customers` and `#runtransfer` open as before.

### The shop picker

At the right of the menu row (on a phone, beside the **☰ Menu** button) is one **Shop** picker, shown whenever
the signed-in person can see more than one shop. It holds the **working shop**: one shop, or **All shops** if
you chose it. It is never All shops until you pick it: the first time on a browser it is the first shop in the
list. The choice is kept in that browser (it is not per user), so a reload, a new tab or tomorrow opens on the
same shop. A shop the person can no longer see is replaced by the first shop they can.

The pages that list or total by shop follow it: Orders (list and board), Quotes, Unpaid POs, Sales by…, Profit
per job, Discount codes and the Fundraising report. They have no Shop dropdown of their own any more. A form
that says where a *new* record goes (a new quote, a new discount code, a local sale, sending a design to a
machine) still asks for the shop, starting on the working shop. Email campaign audiences, the board's saved
views with several shops, and the Audit log's own filters are unchanged. Home is always every shop: there the
picker reads **All shops** and is greyed out, and the other pages go back to the shop you had. The Sales by… and
Profit per job headers name the shop they cover, or All shops.

Pages that need one shop (a shop's Products, Designs, Graphics, Shop setup and settings) use the working shop,
or the last single shop while All shops is picked, and show that shop in the picker without an All shops choice.
A link with a shop in it (`#orders/<shop>`, `#catalog/orgs/<shop>/products`) opens that shop and makes it the
working shop; `#orders/all` is All shops. Picking a shop in the picker opens the same page for it.

## The orders board

**Sales → Orders** starts its filter bar with a **List | Board** switch. **Board** (`#orders/board`) shows
the open orders as cards, one column per step, left to right: the shop in the [Shop picker](#the-shop-picker), or
every shop with **All shops** picked there (a browser that has never picked opens on one shop, which keeps the
board quick). It is another way of looking at
the same orders: nothing is stored for the board, and each card's place is worked out from the order's own
dates and payments every time the board loads, so it agrees with the Orders list, Home and the Run order.
It refreshes every 90 seconds while it is on screen, and after anything you do on it. It needs "Order
details, items and notes" at the read level; a role without that has no board.

**Steps.** Each open order is at one step, in this order: not paid (or, for Net 30, PO needed or PO to
check) → design (digitizing, proof to send, proof out, changes requested) → blanks to order → blanks ordered
or waiting on the customer's garments → ready to run → in production → made → packed (to ship, for pickup,
Ready for pickup) → shipped → delivered → completed. A downloads-only order goes from paid straight to
"Digital, to close". **In production** means a piece started or made, or transfers applied, on the Run
order. A switched-off feature skips its steps: no proof steps without Design approval, no digitizing
without Run order and production, no garments step without Customer-supplied garments. A column whose
steps can't happen is hidden. An order also skips digitizing when nothing on it is left to digitize: each product has
a design of its own, the graphics picked on the line have theirs (or are printed), or the product is ticked **No
embroidery design needed**. A typed-in name, a customer's uploaded design or a picked graphic with no design still
asks for it.

**Views.** A view sets the columns (each a list of steps, optionally only for some orders: rush, late,
pay on delivery, Net 30, a balance due…), rows (by shop, due date, decoration, rush, payment or customer),
the card's fields, the sort inside a column and starting filters. An order goes in the first column that
takes it; one that no column takes is counted at the foot of the board ("3 open orders aren't on this
view", with a list). A column can have a limit: over it, its heading shows "12 / 10" in amber, as a
warning only. A card turns amber after a few days in the same step (3 unless the view says otherwise) and
red at twice that. Completed orders show for the last 14 days, in a folded column; cancelled and voided
orders show only with **Show cancelled** ticked. The built-in views:

| View | Columns | Roles that have it |
|---|---|---|
| All steps | Not paid, Design, Blanks to order, Blanks ordered, Ready to run, In production, Made · to QA, Packed (one column; each card says Ship, Pickup or Digital), Shipped, Delivered · to close, Completed (14 days, folded) | Admin and Manager, who open on it |
| Payments to chase | Not paid, no work; PO needed; PO to check; Working, pay on delivery; Delivered, balance due; Net 30 delivered, owed | Admin, Manager, Back office |
| Back office | Not paid, PO to check, Proofs, Paid · order blanks, Blanks ordered, Garments to check in, In the shop, Ready to ship, Ready for pickup, Shipped · to close, Completed (7 days, folded) | Back office, which opens on it |
| Production | Ready to run, In production, Made, QA'd and packed; rows by due date; no money | Production, which opens on it |
| Coming up | Design, Blanks to order, Blanks ordered, Garments to check in (all folded) | Production |
| Ship & pick up | Ready to ship, Packed for pickup, Ready for pickup, Shipped, Delivered | Production |

The board opens on the view in the address (`#orders/board/<view>`), else the one you used last, else
your role's. Your last view and the columns and rows you folded are kept with your account. **Production
opens on the board**, in its Production view, after signing in; every other role opens on Home as before.

**Moving a card.** Dragging a card to another column — or ⋯, a right-click or a long press, then **Move
to…** — runs the same button as on the Orders list, with the same window, the same "when did it happen?"
question and the same checks on the server. A drop up to three steps ahead runs each step in turn (asking
first), and when there is more than one way there (Mark as paid or Pay on delivery, say) a **How?** window
asks which. A column you can't drop on says why ("Blanks haven't been received yet"). The ⋯ menu has the Orders list's buttons for that order, as far as your role has them.
Some things are never done by dragging: voids, cancelling a line, refunds, payments other than Mark as
paid, rush, and moving a card into **In production** (start it on the Run order). If someone else
changed the order since the board drew it, the move stops with "Changed by someone else" and the card is
redrawn where it really is; the server also refuses a step that is already done ("Already QA'd and packed
(Nov 28, 2026, 1:59 PM)."), on the Orders list too.

**Who else has an order open.** While someone has an order's **Edit items** window open, its card on
everyone else's board says "Sam is editing"; with its **Dates…** window open, "Sam is looking" (with "+1" and
so on when more than one person has it open; point at it to see them all). You never see your own. The
window tells the server when it opens, again every minute while it stays open, and when it closes, so a
card shows it until the board's next refresh (every 90 seconds) and drops it two minutes after a window
stops saying so (a browser closed mid-edit, say). Moving a card someone is editing, or **Mark as paid** from
its menu, asks first ("Sam is editing this order. Move it anyway?"); looking doesn't. Any role that can read orders sends and sees it,
and what's kept is only who, which order and when: the hourly scheduled job deletes anything a day old.

**Two people changing the same thing.** When you save an order's items, shipping information, customer info,
dates, rush fee, Net 30 or discount, or a product, and someone changed the same part after you opened it,
nothing is saved. You're told who changed what and when, if that's known, and choose: **Back to my changes** (what you typed is
still there), **Load theirs**, or **Save mine anyway**, which replaces only the change you were shown: one made since is
asked about too. Editing several orders' customer info together names every order that changed. A product's blank links
are compared one by one. The name is of whoever changed the part you're shown; where that isn't known, or it was more
than one person, it says "Someone else".

If the answer to a Save is lost on the way ("Couldn't reach the server"), press Save again: each window is known by an id of
its own, so a save that did go through isn't made twice, and Edit items says whether the customer was asked to pay. If you
changed something in between, you're told that the first save went through; for Edit items you then open the order as it is
now and make the rest of your changes there; that is so even when someone has put the order back since. If your last save of the
items is still being written, you're asked to wait a minute. Another person adding the same item is never taken for that: they are asked. If a save of the items was cut off once its lines were in, the order's
tax, discount and total are worked out first and only then are you told it was saved. If nobody presses Save
again, the order can keep its old total until it is next edited.
A window that couldn't be saved comes back with what you typed; if you have another one open by then, a message says so and
it comes back once you close that one. Changes to another part, such as a payment coming in or a step
being marked, never ask. A window opened while the order's last save is still on its way waits for it, up to six seconds,
then opens with a note that it may show the order from before it. Press Escape, open another window or go to another page, and it
doesn't open. Two saves within the same moment can still both go through, the later one last.

**What can't be undone.** **Made** uses up the blanks and transfers and can never be taken back; the
board, the Orders list and Run order all say so before you confirm.
**Shipped** and **Ready for pickup** email the customer, so the board offers no Undo for them (Dates…
still clears the date, but not the email). A bought label is
paid for. Payments are changed in 💰 Payments, not on the board. Otherwise, **a step you set yourself
can be taken back for 15 minutes** (the Undo after a move), as long as nobody has changed the order's
steps since and no later step is done. That works for Production too, which can't otherwise clear a date
(Dates… needs the edit level of order details). A completed order is put back with **Reopen**. Every
undo is in the audit log.

**Money.** Column totals, a card's total and "Balance due" show only to a role with "Payments, discounts
and refunds" at the read level (not Production, as it comes). **The Orders list follows the same rule:**
without that permission it shows no order money — the summary line above the list counts orders only,
the Line Total, Discount and Balance Due columns show "—", and a phone's order card has no prices, total
or balance due. Home's order lists do the same. The server never sends that role the amounts (line and
order totals, payments, discounts, tax, the rush fee, what's owed); the shipping rate stays, for Edit
shipping.

**On the board from Home.** Each Home order tile has a small "on the board" link that opens the board on
the first column holding that tile's orders. **Open in Run order** on a card opens the Run order showing
just that order ("Showing order … · Show all").

**Changing the views.** **⚙ Views** on the board (with "Board views: create, edit and assign" at the
edit level) opens the views window: the views on the left, with **New** and **Copy**; on the right the
view's name and rows, its columns (steps, "only some orders", limit, amber after, days of closed orders,
folded at first), card fields and starting filters, with a live count per column and warnings (a step on
no column, a column hidden because its steps are switched off, a column an earlier one leaves empty). The edit level saves views. The full level also deletes a
view someone made, puts a built-in view back as it came (**Reset to default**) and, on the **Roles** tab,
gives views to roles: **Has this view** and **Opens first** (one per role). Built-in views can be changed
and reset but never deleted. A role's own **Board views…** button under Settings → Users → Roles and
permissions opens the same window on that role. Someone who can't assign views gets the view they make
for their own role. Views for one person rather than a role are not built yet.

**Home's counts** changed with the board: design now comes **before** blanks. An order that is paid but
still waiting on digitizing or the customer's approval counts under Home's **Paid** tile until the design
is done, then moves on to blanks; before, it counted under **Ready to run**. So Ready to run now counts
only orders whose design is done and whose blanks are in hand. An order already made, shipped or delivered
isn't moved back. Each Home tile is the sum of some of the board's steps, so the two always add up.

## Orders left unpaid

When orders have been unpaid for more than 7 days, Home says how many, in a yellow line under the order
steps. **See them** opens the list: every shop's, oldest first. Orders on Net 30 or pay on delivery aren't
in it, nor test, voided or completed ones. An order whose customer asked for Net 30 at checkout and hasn't
confirmed it is listed once the last confirm link sent is over 7 days old.

Tick orders, or **Select all**, then **Void … orders…**. You're asked once for a reason and once for your
password. Voiding can't be undone. It does what voiding one order does: the order stays on record but out
of every report, a card page still open for it is closed, a discount code it used can be used again, the
audit log gets an entry for each order, and no customer is emailed. Nothing is ever voided by itself.

Some orders are left out, and the page says why: one with any payment on it (a gift card's too, or one
since refunded), one with pieces already made or handed over, one the customer has just paid by card, and
one placed in a closed month. Open such an order to deal with it by itself.

The count, the list and the button are only for roles that may void an order (**Order details, items and notes** at Full).

Home’s lists hold up to 1,000 open orders. The board shows up to 1,500 open orders per page.
Use **Next** and **Previous** to see more. Shop and Due apply across pages. Search and the remaining
card filters apply to the current page. Recent closed orders appear alongside each page of open orders.

## Setup questions

**Settings → Setup questions** asks what kind of shop this is and sets the
admin up to match: it turns off the parts you don't use, so the menus stay short, and fills in
the settings you'd otherwise find on Global settings. It looks and works like New shop setup: a
list of steps on the left (a drop-down on a phone), a progress bar, Back, **Save & continue** and
**Save & exit**.

**When it opens.** On a new install (no orders, no settings saved yet) it opens by itself after
the first sign-in, for anyone who can change Global settings. **Skip — I'll set things up myself**
on its first screen goes to Global settings instead, and it doesn't open by itself again. An
install that already had orders or settings never gets it by itself; Global settings shows a card
about it once, which can be closed. If the questions were started but not applied, Home shows a
line with the step you stopped on, and **Continue** opens it there. Open it any time from
Settings → Setup questions, or **Run the setup questions again** at the top of Global settings.

**Who can use it.** Anyone whose role can change Global settings (Admin to start with) can answer
and apply. A role that can only look at Global settings sees the questions and the current answers,
with no Apply button. Fees and targets are shown only to a role that can see costs. Setting
service keys needs **Set service keys** as well (below).

**The four steps.**

1. **What you make.** Tick every kind of decoration you do: Embroidery, DTF transfers, Screen
   print, Vinyl / heat transfer, DTG, Sublimation (at least one). Under the cards, **Start from a
   common setup?** offers starting points that fit what you ticked — Home embroidery shop, DTF +
   screen print shop, School and team stores with fundraising, Craft and online seller, Contract
   decorator. A starting point only fills in the answers; you can change each one.
2. **How you work.** Short yes-or-no questions: one per screen on a phone, two or three together
   on a bigger screen. Each says what changes. Each also has **Not sure — leave it as it is**,
   which changes nothing.
3. **The details.** One page for each part you use: your business and region, how customers pay,
   sales tax, shipping, email, prices for each decoration type, your embroidery machines, shop
   hours and capacity, supplies to track, the time clock, your books, fees and targets, extras
   (rush fees, discount codes, gift cards, Net 30, downloads, the garment waiver), your team and
   your first shop. Each page has **Skip for now** (that part is left as it is) and **Open the
   full settings**.
4. **Review and apply.** Every change, as **Was → Will be**, grouped by section, with warnings
   for anything that holds data (below). Nothing is saved before **Apply these settings**.

**What each question changes.**

| Question | Sets | "No" means |
|---|---|---|
| Do customers order from you online? | Storefront | Shop addresses say online ordering isn't available. The admin works as before. |
| Do you sell files people download? | Digital products | No download page or download emails. |
| How do orders get to customers? | Shipping, and the ship-from address | Pickup or your own delivery only: no rate quotes, labels or tracking emails. |
| Do you want to track each job on a Run order? | Run order and production | Orders move along by hand on the Orders page. Covers every decoration type, not only embroidery. |
| Do customers approve a proof first? | Design approval | No order waits for approval. |
| Do you send price quotes? | Quotes | No Quotes page. |
| Do you give discount codes? | Discount codes | No Discount codes page or code box at checkout. |
| Do you sell gift cards? | Gift cards, and the gift card payment | No Gift cards page or gift card box. |
| Do you send marketing emails? | Email campaigns | No Email campaigns page or "shop news" box. |
| Do customers pay later on a purchase order? | Net 30 payment | No Net 30 choice for new orders. |
| Can customers pay at pickup or delivery? | Pay on pickup/delivery (any order, or local sales only) | No such choice. |
| Do customers bring their own garments? | Customer-supplied garments | No "customer's own garment" tick. |
| Do you want to keep your books here? | Bookkeeping | No Expenses, Accounts & money, Reconcile, Periods & export or Shop rate. Payments on orders and the Revenue and Sales tax reports stay. |
| Do you plan the week against people's and machines' hours? | Scheduling and capacity | No Capacity calendar or soonest ship date. |
| Do you count supplies? | Supplies stock | No Supplies page. |
| Do people clock in and out? | Time clock | No clock button or Timesheets. |
| Do you charge extra for rush orders? | The rush fee rule | No rush fee. |

The decoration types you tick decide which types show in pickers, filters and the shop page, and
which detail pages appear: the machines page only with embroidery, a prices page for each type.

**Applying.** The settings are saved together, all or nothing, like **Save** on Global settings:
if one part is refused (for example Shipping without a Shippo key), nothing is saved and the review
page shows which part and links to its page. Payment methods and the business profile are merged
with what is already saved, so fields the questions don't show are kept. Then the records you added
are made one by one: machines, people's and machines' hours, and starter supplies (each with a
quantity of 0). If one of those fails, the settings stay saved and the page offers **Retry**; a retry
or a later run never makes the same record twice. The **Done** page lists what was applied and what is
**Still to do** (from Setup status), with buttons to make your first shop, add your team, or go Home.

**Nothing is deleted.** Turning something off hides it. Every table and row stays, and turning it
back on brings everything back. The review warns when something you turn off still holds data, with
counts: gift cards that still have a balance, quotes waiting for an answer, scheduled campaigns,
unpaid Net 30 orders, products of a decoration type you untick.

**Running it again.** Every answer starts from the settings as they are now, including changes made
on Global settings since. The review shows only real differences; with none, it says "Nothing to
change." Progress is saved on every Back and Next, so closing the tab loses at most the screen you
were on. Only one set of answers is kept: a second admin who opens it sees who started it and when,
and can continue those answers or start over. Applying is written to the audit log.

**Service keys.** The detail pages for payments, shipping and email can also store the Stripe,
Shippo and Resend keys, the bot check and file storage, once the site has a Cloudflare API token
(the **Connect your Cloudflare account** page asks for one when it hasn't). Each key asks for your
password again, is checked with its service before it is saved, and is kept only as a secret on the
Worker — never in the database, the page or the audit log, which records only the service, test or
live, and the last four characters. This needs the role function **Set service keys**, which only
Admin has to start with. How each check works is in
[accounts-and-keys.md](accounts-and-keys.md#setting-keys-from-the-app).

The desktop version has no online shop: those questions are left out, and its Shippo key and
mailbox stay on its own pages ([desktop.md](desktop.md)).

## Machine maintenance

Each run adds to its machine's stitch count and run time: the design's stitch count comes from its
machine file when Designs can read it (see the formats under Shops and domains → Embroidery files), or type it
on the design version, and a run stopped
part-way can say how many stitches it got through. On **Machines**, type a reading from the
machine's own counter to set it straight.

Production → **Machine maintenance** keeps a list of jobs per machine — oil the hook every 8 run hours,
change the needles every 2 million stitches — and a log of when each was done. Run order warns when
a job on the machine is due, the morning roll-up and Communications list what's due, and the Run
Times report shows stitches per run. It's part of the Run order and production feature.

## Job tickets and scanning

**A job ticket** is the printed work order that travels with the garments. **Print job ticket** is on an
order's row on the Orders page and on every Run order card, for a role that can see order details
(Production included). It prints one page per order, black on white: the shop, the customer, when it was
placed, the due date and **RUSH** when it is one, with the order number as a barcode. Then each line: its
name, size and colour ("Club Tee · M · Navy", leaving out a part the line doesn't have; a line split into
several sizes keeps them in its sizes table instead), the sizes and how many of each, the decorations by
location — design name, stitch count and thread colours when they are known — "customer's own garment" for
contract work, any personalization, a barcode for that line, and boxes to tick by hand: Blanks, Decorated,
QA, Packed. The Run order's cards (embroidery, DTF and the other types) and the Capacity calendar's jobs name
a line the same way.

**Many tickets at once.** On the Orders page, tick the orders (or Select all) and click **Print job
tickets (N)** in the bar that appears; N counts the ticked orders that have something to make, and orders
that are downloads only are left out (the window says how many). Choose **One ticket per page** or
**Several per page** — several per page puts the tickets one after another with no ticket split across two
pages, to save paper — and click Print. The choice is remembered in that browser for next time. Up to 100
tickets print at a time; a big batch shows "Reading 12 of 40…" while the tickets are read. If one order's
ticket can't be read, the window names that order and nothing is printed, so you can untick it and try
again. Each ticket (and the garment check-in slip) prints on its own, never the page behind it.

**The barcodes** are Code 128 with the text printed under them: the order number (`A1B2C3`) for the order,
and the order number, a slash and the line (`A1B2C3/2`) for a line.

**Scanning.** Any ordinary USB or Bluetooth barcode scanner works — the kind sold as a "keyboard wedge",
which types what it reads followed by Enter, as if typed very quickly; there is nothing to install and no
setting to change, as long as it reads Code 128 (nearly all do) and sends Enter after each scan (the
usual setting). On the **Run order**:

- Scan while the page is open, without clicking anywhere first: the page notices keys arriving faster than
  anyone types (under 50 ms apart, three characters or more, ending in Enter) and takes them as a scan. It
  doesn't do this while you are typing in a box.
- Or click **Scan** (or press `/`) and scan or type into the box.

A scanned order shows just that order's cards, the line highlighted for a line barcode, with "Showing order
A1B2C3 · Show all" above them. An order with nothing on the Run order (not paid yet, or already made) opens
on the Orders page instead, and a number that isn't an order says "No order A1B2C3". Every Run order card
also has an **Open order** link.

## Scheduling and capacity

The **Capacity calendar** (Production → Capacity calendar) shows, a week at a time, how much people time
and machine time the shop has, how much of it the open orders need, and when each job is likely to be
done. It is worked out fresh every time the page opens, from the orders and the availability below —
nothing on it is stored, so it is never out of date and there is nothing to undo. It is part of the
**Scheduling and capacity** feature (Global settings → Features, on to start).

**Chunks.** Time is planned in chunks of 10, 15 or 20 minutes (Global settings → Scheduling; 15 to
start), and every job is **rounded up** to whole chunks, its people time and its machine time separately:
with 15-minute chunks, a job of 31 minutes takes 3 chunks (45 minutes), and one of 1 minute takes 1. A
day's available time is rounded down to whole chunks. The page says "1 chunk = 15 min".

**Availability.** In the **Availability** panel, add:

- **People** — a name, the user it is (optional: someone without a sign-in can be planned too) and the
  hours they work on each day of the week (`8`, `7:30`, or 0 for a day off).
- **Machines** — a name, the machine from Production → Machines it is (optional: a press or printer that
  isn't in that list is fine), the decoration types it does, and its hours on each day of the week.

**Exceptions** change one day: click a cell in the grid to set that person's or machine's hours for that
day only, with a note ("Holiday", "Machine A in for service", "Saturday overtime"); **Clear** goes back to
their usual hours. Read-only roles see the grid but can't change it.

**What a job needs.** Each order line still to make is a job (a line with two decoration types is one job
per type), for the pieces not yet made:

- **People time** = minutes per piece × pieces, plus the type's setup minutes. Minutes per piece is the
  product's own run minutes when it has them, else the average measured on the Run order for that
  product, else the default handling minutes (2 to start).
- **Machine time, embroidery** = the stitches per piece ÷ the machine's stitches per minute × the rounds
  it takes (pieces ÷ heads, rounded up). Stitches come from the line's designs; a machine's stitches per
  minute and heads are on its form under Production → Machines (blank: the default, 700 stitches a minute,
  1 head).
- **Machine time, other types** = the type's minutes per piece × pieces.

**How jobs are placed.** Jobs are planned in order of due date (no due date last), then when the order was
placed. Each job's people chunks go to the earliest free time of any person, and its machine chunks to the
earliest free time of a machine that does its type; a job may be split across days, people and machines.
Nothing is planned before today. Its **planned days** are the days it uses, and it is done on the last of
them.

**What the page shows.** A grid of people, then machines, by day (Monday to Sunday, with the previous and
next week), each cell "booked / available" chunks with a bar — red when more is booked than there is.
Below it, the jobs in plan order: the order (click to open it), customer, product (with the line's size and
garment colour, "Club Tee · M · Navy"), type, pieces, people
and machine time in chunks and minutes, the planned days and the due date. A job that finishes after its
due date is flagged **LATE**. One that doesn't fit says "Not enough time in the next 6 weeks", and a type
no machine does gives a warning ("No machine set up for" that type) while its people time is still
planned.

**Unpaid orders.** Only work cleared to start (paid, or Net 30 with an accepted PO) is planned to start;
tick **Include unpaid orders** to see the plan with orders still waiting for payment as well.

### Scheduling settings

Settings → Global settings → **Scheduling** (Admin):

- **Chunk size** — 10, 15 or 20 minutes.
- **Per type** (for each decoration type that is on): **setup minutes** per job and **minutes per piece**
  of machine time. To start: embroidery 10 / 0 (its machine time comes from the stitches), DTF 5 / 0.5,
  screen print 30 / 0.5, vinyl 5 / 2, DTG 5 / 2, sublimation 5 / 1.5.
- **Handling minutes per piece** — people time for a product with no run minutes and no measured average
  (2 to start).
- **Stitches per minute** — for a machine that hasn't said (700 to start).
- **Default vendor shipping time** — added before the work when a cart needs blanks you don't have, for a
  vendor without a time of its own (5 business days to start). Each vendor can have its own **Shipping
  time** (Inventory → any vendor picker → Manage… → Edit); the slowest vendor in a cart sets the wait.
- **Ship days** — the days you ship (Monday to Friday to start).
- **Weeks to plan** — how far ahead the plan looks, 1 to 12 (6 to start).

### The ship date in the cart

A shop can show its customers the soonest it could ship: tick **Show the soonest date in the cart**
in the shop's settings (Manage catalog → the shop → Edit; offered while the Scheduling and capacity
feature is on). The cart then shows "Soonest ship date: Tue, Dec 9" under the items, with the note "This
is an estimate — you'll get a firmer date once we accept your order."

The date is worked out on the server: the cart's lines are planned **after** all the work already
planned, on the time that is left — after the days to get blanks when the cart needs blanks that aren't in
stock — and the date is the first ship day after the work would be done. It never shows anything about
other orders, it never stops a checkout, and when it can't be worked out (or for a cart of only downloads
or gift cards) the line just isn't shown. It is not on the order confirmation: the firmer date comes from
you once the order is accepted.

### Shipping surcharge and large order discount

Global settings → **Pricing** → **Surcharge per item** adds a set amount (for example $3.00) inside every
item's price, to pay for getting blanks shipped to you. It is added in every shop and in local sales,
quotes and order edits, but not to downloads or to items priced at nothing. Customers see only the total:
a $22.00 cap shows as $25.00 on the shop page, in the cart and on the order. Products keep your own price
on their forms. Saving shows the new prices on every shop at once; orders already placed keep theirs.
The order's profit (Reports → Profit per job) counts the surcharge as shipping income, not as the product's.

With **Give a large order discount** ticked, a shop order gets its surcharge back when its blanks are
bought in bulk. The cart works out the blanks the order would have to buy (what isn't free in stock,
by size and color, at each blank's vendor price) and groups them by vendor. If **every** vendor in that
list reaches its own free shipping (Manage vendors: **Free shipping over** an amount or a number of
pieces), the cart shows "Large order discount −$X" — the surcharge on every item in the order — and the
order books it with its discount ("Large order discount" first in the discount's note). Discount codes come
off after it, on what is left, so a percent code takes no share of the surcharge given back. Adding or
removing a code on the order keeps the large order discount. Items the shop's finished stock covers need
no blanks. A blank with no vendor, a vendor without free shipping, or an order whose blanks are all in
stock never gets it. Editing an order that has it works it out again from the order's lines (cutting a
large order down, or cancelling its lines, can take it away). An edit never adds it to an order that
doesn't have it, even one that has grown large: type a discount on the order instead. Orders you enter yourself don't get it automatically; type a discount
on the order instead. Quotes record the surcharge in their prices, and the order a quote becomes keeps it.
A percentage fundraiser is worked out on the price without the surcharge.

### Set delivery dates

A shop for a group that meets on set days (a club that meets on the first Monday of each month, say) can promise those
days instead of a ship date. In the shop's settings, under **Ship date and delivery**, choose **Delivered on
set dates** and fill in:

- **Delivery dates** — one or more patterns: the first, second, third, fourth or last weekday of each month,
  or every week on a day. **One-off dates** add special days. **Skip these months** leaves out months the
  group doesn't meet (one-off dates are always kept).
- **Name shown to customers** — "meeting" makes the cart say "At the meeting: Mon, Jan 4".
- **Order at least … before a date** — your promise, in days or business days: "order 2 weeks before a
  meeting and it'll be there". Leave it empty to go by the schedule alone.
- **How the order gets there** — you bring it, ready a number of business days before; or it is shipped to
  the group, taking a number of business days (it then leaves on a ship day early enough).
- **Also let customers choose shipping instead** — the cart offers both dates and the customer picks.

**Next dates** under the form shows the next three dates and their order-by days. The settings reach the
shop when you Publish.

The cart picks the first date the order is still in time for **and** the work can be ready by: it plans the
cart the same way as the ship date (the work already booked, each vendor's shipping time), so a full schedule
or slow blanks move the order to the next date, and the cart says why. Under the date it says "Order by Mon,
Dec 21 to have it at this meeting. Orders after that arrive at the Mon, Feb 1 meeting." The date the customer
picks is saved on the order (the order shows "Meeting · Jan 4"; the email says which meeting), and the order's
**due date** becomes the day it must be ready by, so it comes first on the run screens. The server checks the
date again when the order is placed. It refuses a date that has passed its order-by day, and a date earlier
than the first one the cart's work can be ready for (the same plan the cart shows; a cart too big for the
weeks the schedule plans gets no date at all).

An order for a delivery date is brought there: the cart's Delivery says "At the meeting, Mon, Jan 4 — no
shipping to pay", and the order has no shipping charge, no delivery option's fee and no ship-to address
(sales tax is the shop's own, as for pickup). A customer who picks **Shipped** instead pays for shipping
as usual. A shop that doesn't let customers choose shipping takes no order without a date: the cart says
so, and the server refuses it too. These dates apply while the shop shows its ship date (**Show the
soonest ship date**) and the Scheduling feature is on.

## Supplies

Inventory → **Supplies** keeps count of what is used up making pieces — backing, bobbins, needles, thread,
ink, film, powder or anything else — each with its unit (each, yard, sheet, oz, cone), the quantity on
hand and a **reorder level**. A supply at or under its reorder level is marked **Low**. It is part of the
**Supplies stock** feature (Global settings → Features, on to start).

- **Receive** — the quantity that came in and what it all cost. The **average cost** per unit is worked
  out again: what was on hand at its average cost plus what you paid, over the new quantity.
- **Count** — type what is on the shelf; the difference is recorded as a count.
- **Adjust** — add or take away, with a note saying why.
- **History** — every movement of a supply, with who and when. A movement entered by mistake is
  **voided**, which puts the quantity back.

**How supplies are used.** The table under the list says how much of each supply one piece uses: a
supply, a decoration type (or **Any**), a product (or **Any**), how much **per piece** and, for
embroidery, how much **per 1,000 stitches** (bobbin thread, say). A rule for a product wins over a rule
for its type for the same supply.

**When pieces are made** — Mark made on the Run order, or Mark manufactured on Orders — each piece takes
its supplies off the count, at their average cost. A count may go below zero: making a piece is never
stopped because the supplies say there isn't enough (count them and put it right). The order's **Profit
per job** uses those supplies at what they cost, in place of the product's supplies estimate.

**Made for stock** (a product's Stock window) uses supplies the same way: the pieces made for stock take
what the rules say off the count. In History these show **Made for stock** where an order's would show the
order. Voiding that Made for stock entry gives them back: the quantity returns to the supply and the use
stays in History marked **Given back**. Pieces made for an order can't be un-made; cancelling a made line
doesn't give its supplies back (count them, or Adjust).

Costs (average cost, what a delivery cost) are only shown to a role with "Money, costs and margins
(everywhere)"; Back office and Production can still receive and count.

**Supplies running low on Blanks to order.** Inventory → Blanks to order ends with a **Supplies running
low** table: every active supply at or under its reorder level, with its kind, what is on hand, its
reorder level and how much to buy to get back up to it (never less than 0), and a link to Supplies. It is
there only while Supplies stock is on, only for a role that can see Supplies, and only when something is
low.

## The time clock and timesheets

The **Time clock** feature (Global settings → Features) is **off to start**. Turned on:

- **Clocking in and out.** A **Clock in** button sits at the right of the menu bar for everyone who signs
  in. While you are in it reads "Clocked in 2:05 · Clock out". Clocking out also stops any job time you
  left running.
- **Job time** is recorded from the Run order by itself: **Start** on a card starts timing that job for
  the person who pressed it, and **Mark made** (or finishing or stopping an embroidery run) stops it.
  Undoing a Start removes its time. Starting a job when you forgot to clock in still records the job. Time
  tracking never stops a run: if it fails, the run goes ahead.
- **Hourly rates.** Each user's **Hourly rate ($)** is in their window under Settings → Users (set by an
  admin; seen only with "Money, costs and margins (everywhere)"). A job entry takes the person's rate when
  it closes, so changing a rate later doesn't change past jobs.
- **Timesheets** (Settings → Timesheets; Admin and Manager): for a range of dates (this week to start) and
  one person or everyone, each person's shift minutes, job minutes and labor cost per day, and the
  entries themselves. An entry can be corrected (start, end, note; a job up to 24 hours, a shift up to 16)
  or voided. **Download CSV** downloads them. Two kinds of entry are marked **Check** for a manager to
  correct: a job left running more than 12 hours when it was stopped (it is closed at the end of the
  person's shift, or 12 hours after it started, and noted "Closed automatically — check the time"), and a
  shift over 16 hours (clocking out always works, however long ago you clocked in).
- **Labor in profit.** Profit per job counts **labor**: each closed job entry's minutes × its rate. With the
  Time clock off, labor stays at nothing and the report says "Labor is counted when the Time clock is on."

## Cleaning up images

- **Blanks → More → Find duplicate photos** looks through each color's photos for copies of the same picture
  (the same address, the same file, or one that looks the same) and lets you remove the extras. A
  garment's front and back are never called duplicates, and a color always keeps at least one photo.
  **More → Repair photo thumbnails** remakes missing small copies.
- **Settings → Orphaned images** (admins) lists files in the image store that nothing points to any more —
  a photo replaced or removed, an upload whose form was never saved. **Scan the image store**, then
  **Download selected (.zip)** to keep a copy and **Remove selected from storage**. Anything uploaded in
  the last day is left alone, and each file is checked again just before it's removed. The scan works
  through the database in steps and shows how far it is. A mention in the audit log (or another record of
  the past) doesn't count as a use, so a photo you replaced is listed; a picture on an order still counts.

Admin screens keep your place after a change: the scroll position, open sections, ticked boxes and
search stay as they were, and what changed is briefly highlighted.

## The books: the Account viewer and receipts

**Finance → Account viewer** shows one account's register: pick the account and dates (the last 32 days
to start), then Search. Newest first, with the date, category, description, amount and the running
balance, so it ends on the balance Accounts & money shows. Every row has a receipt button: view it, or
attach or replace one with **+ Receipt** / **Replace** (allowed in a closed month — it doesn't change
the books).

A stock purchase is **one row**, as it is on the card or bank statement, even though Receive order wrote
a line per blank and size (plus any R&D or personal part); open it to see the parts. Reconcile treats it
the same way: one item to match, and auto-match tries the whole receipt against a statement line.

Paid it from the wrong account? Accounts & money → Blanks & transfers bought → **Change account…** moves
the whole receipt — every stock line, its R&D / written-off expense and its personal-items draw — in one
step. It's refused when the receipt is matched to a statement line, falls in a reconciled or closed month,
or would move to Personal funds while a personal draw exists. These are managers' pages, and part of
Bookkeeping.

## Recurring expenses

A subscription, phone bill, insurance premium or rent that costs the same every period is set up once:
Finance → Expenses → Add expense → **Repeats** (weekly, every 2 weeks, monthly, every 3 months, every
6 months, yearly), with an optional **Ends** date. It's **recorded automatically** on each date it comes
due, as an ordinary expense with a 🔁 tag — at the start of the morning roll-up, whenever the Expenses
screen opens, and straight away for a first date in the past. Dates count from the first date, so a
monthly one on the 31st lands on the last day of shorter months and comes back to the 31st.

The **🔁 Recurring expenses** section on the Expenses screen lists them: **Edit…** changes only what's
still to come (the first date is locked once one has been recorded), **Stop** ends it today, **Delete**
removes it and keeps what it recorded. Each recorded expense can be edited, deleted or given a receipt
like any other; a deleted one isn't recorded again. Refused: a Depreciation category, a refund, a first
date more than a year ahead, and anything that would land in a closed month. A rule paid from an account
that was made inactive is skipped and reported as a problem in the roll-up until the account is active
again. The roll-up and Communications list what was recorded. Part of Bookkeeping: nothing is recorded
while it's switched off.

## Shop rate

Finance → **Shop rate** (admins) works out what an hour of production costs, from your expenses:

- **Running costs:** each expense category's total over the period (the last 12 months, or a calendar
  year), at its business-use share. Change any figure, untick a category to leave it out, or add a cost
  that isn't in the expenses (a share of the household electricity). Shop supplies start left out, since
  each product already carries a supplies cost.
- **Equipment** (the Depreciation categories) is spread over its life: 7 years for MACRS 7, otherwise 5,
  and you can change any item's life. An item counts in full every year until its life is used up, also
  when it was bought before the period.
- **Equipment you add here:** a machine you bought before you used OpenDecoDesk, or one you never
  recorded as an expense. Add a row with its name, cost, the date it went into service and how many
  years to spread it over (1 to 40); its yearly share is the cost ÷ the years, while it is in service.
  Tick **Already in expenses** for an item that is also among your expenses: it's listed for your
  reference but not added again.
- **People and pay:** one row per person — a name (optionally linked to a user), their annual pay, and
  the hours a week and weeks a year they work in production (the shop's hours to start). Type the annual
  pay and the hourly rate follows, or type the hourly rate and the annual pay follows: hourly = annual ÷
  (hours a week × weeks a year). The pay of everyone listed is what the rate covers. (A shop rate saved
  before people could be listed shows its "your pay" figure as one person, "You".)
- **Profit:** a profit % on top. Optional.
- **Hours:** production hours a week × weeks a year. The machine time actually timed on Run order over the
  same period is shown beside them as a guide.

The result is the **overhead per hour**, your pay and profit per hour, and the **shop rate**. **Save shop
rate** keeps the figures and your changes, and price analysis then uses them (see Pricing in
[shops-and-domains.md](shops-and-domains.md#pricing-what-an-item-costs-and-leaves)). The page works the
numbers out again as you type; nothing is used until it's saved. Part of Bookkeeping.

### Home office

For a business run from home, the **Home office** panel works out the business share of the house:

- **Square footage:** the home's total and the part used only for the business → "Business share: 25%".
- **Two ways to count it:**
  - **Actual costs × share** — list the home's costs: the mortgage (the whole payment, the same way as
    rent), rent, shared utilities, maintenance, insurance, property tax, HOA and any line of your own,
    each per month or per year. Utilities used only by the business (a separate line for the shop) aren't
    listed here; they are an ordinary expense. The panel adds them up for a year, adds the shared home
    expenses below, and takes the business share.
  - **IRS simplified method** — $5 per business square foot, up to 300 square feet. It ignores the actual
    costs, and the panel says so.

  Which suits you is a question for your tax preparer; the page doesn't advise.
- **Shared home expenses.** An expense category can be marked **Shared home cost (less than 100%
  business use)** (Finance → Expenses, the category's form) — the house's electricity bill, say. Expenses
  in such a category are **not** counted in the running costs; the Expenses page tags them "Shared home",
  and the Home office panel lists the ones in the period (read-only, with a link to Expenses). Only their
  business share counts, inside the home office figure, so nothing is counted twice. A category called
  "Shared home costs" is there to start.
- **The result** is one running-cost line, "Home office (business share)", with the totals per year and
  per month.
- **Include in the tax packet.** Unticked to start: the panel then says "This is for working out your shop
  rate only. It isn't added to your tax packet." Tick it to add a Home office section to the tax packet
  ([tax-packet.md](tax-packet.md#home-office)).

## Fundraising: the report and payouts

A shop can raise money for its group: a percent of each item's price, or an amount per piece, inside
the prices (set up in the shop's settings, see
[shops-and-domains.md](shops-and-domains.md#fundraising)). Each order line keeps what it raised,
worked out when it was priced.

**Reports → Fundraising** shows, for a range of dates (with presets, as on the Revenue report) and one
shop or all of them:

- **Per shop:** the orders, pieces and sales, what they **raised**, what was **paid out** to the group,
  and what is still **owed** — with totals across the shops. A shop is listed when it has a
  fundraiser now, or raised or paid out something in the range.
- **Per order**, below it: each order with its date, customer, pieces, sales and what it raised.
  **Download CSV** downloads these rows.

What counts:

- **Only paid orders raise money.** An order still owing raises nothing until it is paid in full; test
  and voided orders never do.
- A **cancelled line** raises nothing, and a **refunded** one raises less in proportion to the share of
  the line refunded (never below nothing).
- Orders are dated as the Revenue report dates them — when they ship or are delivered, or when they were
  placed, as Global settings → Bookkeeping says.
- **Paid out** is the payouts dated in the range. **Owed** is everything raised up to the end of the
  range less everything paid out up to then — not only the range's — so it is what you owe the group as
  of that date.

**Record payout…** on a shop's row records money you gave the group: the amount (it starts at what is
owed), the date, the account it was paid from and a note. It is an expense in the built-in category
**Fundraiser payouts**, tied to the shop, so it shows wherever expenses do — Expenses, the Account
viewer, Reconcile and the accountant's export — and the report lists each shop's payouts. Like any
expense it can't be dated in a closed month, and it is in the audit log. Deleting it in Expenses takes
it off the report. Recording a payout needs the Bookkeeping feature and the edit level of Expenses; the
report itself works without Bookkeeping ([Users and roles](#users-and-roles)).

The built-in category (named "Fundraiser payouts (built in)" if you already had a category called
"Fundraiser payouts") can be renamed but not deleted. Nothing is paid to the group automatically: the report tells
you what is owed, and you pay it the way you always have.

## Money on your business days

The reports and checks below use the time zone under Global settings → Region, then the `TIMEZONE` variable, then UTC. Stored UTC timestamps remain unchanged. A payment taken at 11:30 PM on March 31 in Los Angeles is already
April 1 in UTC, but it is March's:

- **Reports.** The Revenue report (accrual and cash), Sales tax (its months, refunds and the return), Inventory &
  COGS, the accountant export and tax packet, and Fundraising run from the first moment of the first day to the last
  moment of the last day, on your clock (clock changes allowed for), and put each sale, payment, refund and stock
  movement in your month.
- **Home.** The year's and the month's money, and Money in and out month by month.
- **Reconcile across months.** A check written in March that the bank shows in April is still waiting at the end of March,
  and an entry you dated April that the bank shows in March counts on March's statement. Match a line to the entry it is,
  whatever its date.
- **Accounts & money.** Balances, an account's register, Reconcile's moves and stock bought date each payment, fee,
  stock purchase and postage label on your day.
- **Closed periods and shipping.** When orders count as sold when they ship (Global settings → Bookkeeping), marking one
  **Shipped**, **Delivered** or **Completed** can move its sale, so a date in a closed month is refused, and so is a mark
  that would take a sale out of one. A carrier's scan dated in a closed month is recorded as today instead.
- **Closed periods.** A month is your month: with March closed, a payment dated 11:30 PM on March 31 is refused,
  and "only a month that has ended" means ended where you are.

With no time zone set, all of this is UTC, as before. Expenses, other income and owner money are plain dates and
stay as entered.

## Sales and profit reports

Two reports under **Reports** look at the same orders in the same way:

- **Which orders.** Not test orders, not voided ones, and not an order that is only a gift card. An order
  is dated by its **sale date**, as the Revenue report dates it — when it shipped or was delivered (or
  completed), or when it was placed, as Global settings → Bookkeeping says; the page says which.
- **Business days.** The dates are your days, in the business time zone (Global settings → Region): "to
  Jan 31" runs to midnight at the end of Jan 31 where you are, not in UTC. Months are your months too.
- **Gift cards are never sales.** A gift card line is left out of both: selling a card is a liability
  (see [Gift card liability](#gift-card-liability)); the sale counts when the card pays for an order. Only
  the tax packet on the [cash method](tax-packet.md#cash-or-accrual) counts a card when it is sold.
- Cancelled lines are left out.

### Sales by customer, product, shop and decoration

The **Sales by…** report (in the Reports menu) groups the goods sold in a range of dates (this month to date to start, with
quarter and year presets), for one shop or all, by **Customer**, **Product**, **Shop** or
**Decoration**. Each row: the orders, pieces, **gross** (the lines before any discount), **discount**
(the order's discount — codes and a discount typed by staff alike — shared across its lines by their
amount), **refunds** (line refunds), **net** (gross less discount less refunds) and its share of the
total net, largest first.

- **Customer:** the customer record; an order without one is grouped by its email, as "No customer
  record: <email>".
- **Product:** the product; a custom line is grouped by its own name.
- **Decoration:** the line's decoration type. A line decorated two ways (embroidered and printed) counts
  its pieces under each and splits its money evenly between them; a line with none is "No decoration".

Shipping, rush and sales tax aren't sales of goods: they are shown as totals under the table, not in the
rows. **Download CSV** downloads the rows.

### Profit per job

**Reports → Profit per job** shows, for each order in the range, what it brought in, what it cost and
what it left, lowest margin first to start (or highest profit, most revenue, newest). When orders are counted on
the day they ship or are delivered (Global settings → Bookkeeping), an order not there yet isn't listed. The strip at the top
totals them and says how many use estimates; a row opens to show its costs part by part, and **Export
CSV** has each part as a column. The order window shows the same figures in a **Profit** box under its
money table.

**Revenue** is the goods after discounts and refunds, plus the shipping charged (after any free-shipping
code or shipping refund) and the rush fee. Sales tax is never revenue, and a gift card line is left out.

**Costs:**

- **Blanks** — the blanks and finished stock used for the order's lines, at what they cost. A line that
  hasn't been made yet (and needs a blank — not a customer's own garment) is **estimated** from the
  blank's purchase price for the pieces still to make.
- **Transfers** — the transfers used; for a line not yet made, the product's transfer cost for the pieces
  still to make (an estimate).
- **Decoration** — each line's decoration cost from Global settings → Decoration types, **at today's
  settings** (embroidery has none here).
- **Supplies** — the supplies a line actually used when its pieces were made ([Supplies](#supplies)), at
  their average cost; for a line with none recorded, the product's supplies cost per piece, or the default
  from the pricing settings when the product has none.
- **Outside digitizing** — the digitizing jobs recorded for the order.
- **Card fees** — the processor's fees on the order's payments.
- **Postage** — the shipping labels bought for it.
- **Labor** — the job time recorded for the order on the Run order, each entry's minutes at the person's
  hourly rate ([The time clock and timesheets](#the-time-clock-and-timesheets)). With the Time clock off
  it is nothing, and the report says "Labor is counted when the Time clock is on."

**Margin** is profit as a percent of revenue (none when there is no revenue). An order using an estimate
is marked **est.** and its notes say which part.

**Who can.** Both reports are permissions of their own under Reports, "Sales by customer, product, shop and
decoration" and "Profit per job": Admin and Manager, nobody else to start. Profit also needs **Money, costs
and margins (everywhere)**: without it there is no Profit per job report and no Profit box on an
order, and the server never sends the figures ([Users and roles](#users-and-roles)).

## Gift card liability

**Reports → Gift card liability** is the gift cards' money month by month, for a range of dates (this
year to start), in your business time zone. For each month:

- **Opening** — what was on cards at the start of the month.
- **Sold** — cards bought (online, as an order).
- **Given** — cards staff issued, not paid for.
- **Spent** — what cards paid for orders.
- **Put back** — refunds and voided gift card payments that went back onto cards.
- **Adjusted** — Adjust… on a card, up or down, and what came off a card because its own payment was refunded or
  lost to a dispute.
- **Voided** — balances taken off by Void….
- **Closing** — opening plus the month's changes.

Every month in the range is listed, even an empty one, with totals below, and **On cards right now**
(every active card's balance today). The closing figure as of today is that same amount. **Download CSV**
downloads the months. It needs the Gift cards feature and the Gift cards permission.

## QuickBooks export

The **QuickBooks export** page turns a range of dates into files QuickBooks imports, in either form:

- **QuickBooks Online** — CSV files: the sales as sales receipts or invoices (QuickBooks Online's own
  import columns, one row per line, with **Shipping**, **Rush**, **Discount** and **Gift card** as lines of
  their own), and payments, expenses and deposits as bank files (Date, Description, Amount) — **one file
  per bank account**.
- **QuickBooks Desktop** — one IIF file with every part ticked in it.

Pick the dates (this month, last month, this quarter or last year to start), the form, and the parts. The
page shows what each part holds (how many, and the total) before **Download**. The form you pick last is
remembered.

**What each part holds** (dates are your business days):

- **Sales** — the same orders as the sales report, dated by their sale date, **with** gift-card-only
  orders: each line, shipping, rush, the discount, sales tax, and any gift card sold, which goes to the
  **gift card liability** account, never to sales. A Net 30 order is always an invoice, with its due
  date and PO. So is an order that wasn't paid in full by its sale date: it is money owed, and only
  what had come in by then counts as received. Each order goes in **as it stood on its sale date**. A
  line cancelled after that is an entry of its own on the day it was cancelled: a credit on the
  customer's account (Accounts Receivable), which the refund then uses up. So exporting month by month
  and exporting the year come to the same. Desktop: a journal entry in the same file. Online: a file of
  its own, `odd-qbo-credits-….csv`. An order made smaller some other way after its sale (a discount, less
  shipping, fewer pieces) gets the same kind of entry on the day the difference is refunded. One changed
  after its sale and **not** refunded, or made bigger, isn't adjusted: if that month is already in
  QuickBooks, change it there too.
- **Payments** — every payment and refund by the day it was received (refunds negative). A gift card
  payment moves money off the gift card liability account; it isn't money in a bank. Card (Stripe)
  fees go to the card fees account with the payment, since a Stripe payout is already net of them. A
  payment recorded straight into a bank account (a check) goes to that account, not to Undeposited
  Funds. In the Desktop file a refund comes off sales, shipping income and sales tax payable, in the
  shares it had in the order. A refund for a line already cancelled, or for a bill paid twice, comes off the
  customer's credit instead, because no sale counts that money. Each refund is judged by the order as
  it was that day: money given back first and the line cancelled later come out right too.
- **Expenses** — by expense date, from the account they were paid from to the expense account their
  category maps to. A vendor refund is the reverse. Shipping labels go in here too, to the postage
  account, from the account each label was paid from.
- **Deposits** — Stripe payouts and cashouts into your accounts: money moved from Undeposited Funds to
  the bank account. A Venmo or cash cash-out carries its fees to the card fees account.

**Account mapping**, on the same page, says which QuickBooks account each kind of money goes to. It starts
with QuickBooks' usual names — Sales, Shipping Income, Discounts Given, Sales Tax Payable, Gift Cards
Outstanding, Undeposited Funds, Merchant Fees, Postage and Delivery, Accounts Receivable (rush goes to
Sales) — and each of your accounts and expense categories under its own name. Type the names exactly as
they are in your QuickBooks chart of accounts. Also: **Sales go in as** sales receipts (paid at once) or
invoices, and **Customer name** — the customer, or the shop (one customer per shop in QuickBooks). A name
is 1 to 100 characters, without tabs or line breaks. Saved in the `quickbooks` setting.

**Importing.** **Make a backup of your company file first.**

- **QuickBooks Online:** the sales file through Settings ▸ Import data (Invoices); each bank file
  through Banking ▸ Upload, picking the matching bank account. Refunds arrive as bank lines, and each says which account to put it to
  ("put to Accounts Receivable" for a cancelled line, "put to Sales" for money off something the customer
  kept). The credits file goes through Settings ▸ Import data ▸ Journal entries; if QuickBooks won't take
  it, enter each as a credit memo.
- **QuickBooks Desktop:** File ▸ Utilities ▸ Import ▸ IIF Files. A sale is a cash sale into Undeposited
  Funds, or an invoice into Accounts Receivable; an expense is a check, or a credit card charge for a
  credit card account; a deposit moves Undeposited Funds to the bank. **Every transaction in the file
  balances to the cent**: the page refuses to make a file where one doesn't, rather than hand QuickBooks
  something it would import wrong.

**Files exported before this version.** Web version 2026.12.16.01 and earlier sent an order that wasn't
fully paid over as a paid cash sale, and took a cancelled line's refund off sales a second time. If you
imported such files: for each order that still had a balance on its sale date, change the cash sale in
QuickBooks into an invoice with the payments it had had by then, before you import its later payments (or
leave those payments out: the old file already counted them). For each cancelled line that was refunded,
check that its amount came off sales once. Months you haven't exported yet need nothing.

Check the mapping before the first import: a name that doesn't match an account in your QuickBooks
won't land where you expect. The importing steps have not been tried against a
real QuickBooks company file. Each download is in the audit log (`report.quickbooks_export`), and so is
a change to the mapping (`settings.quickbooks`).

**Who can.** "QuickBooks export" is a permission of its own under Reports: Admin and Manager in full
(they can change the mapping), Back office can download, Production can't open it. It needs the
Bookkeeping feature ([Users and roles](#users-and-roles)).

## Discount codes

Codes a customer types at checkout on a shop's page, made on the **Discount codes** page (Leads → Discount
codes). Each code is either:

- **For one person** — tied to one email address. It works once, and only on an order placed with that
  email (spaces and capitals don't matter). Anyone else typing it, or typing no email, is told the code isn't
  valid; the address is never shown. At checkout, where the site sends email, **Apply** also emails that address a
  six-digit number to type back before the discount applies. Without email set up, the code works as typed and the
  order's discount note says the email wasn't confirmed.
- **For anyone** — it works a set number of times in all (1 to 100,000), by whoever has it. Tick
  **Once per email address** to stop the same email using it twice (an address with a `+tag` counts as the same
  one).

Either kind takes a **percent off** (0.01% to 100%) — with an optional **max discount**, the most it
takes off one order (20% off, up to $25) — or an **amount off** ($0.01 to $10,000), or is a **Free
shipping only** code (no percent or amount: it just makes delivery free). Any percent or amount code
can also tick **Free shipping**, to take its discount off the goods and make delivery free. A code can
have a **minimum order** ($0.01 to $100,000, counted on the goods): below it, the customer is told "This code
needs an order of at least $X." A code works at **all shops or one**, and can have a **last day** (it works through the end of that day, in the
business's time zone — Global settings → Region), and a private note. Leave the code blank and one is
made for you; codes are letters, digits, `-` and `_`, 3 to 32 characters, and read the same in any case.

**What it takes off.** The discount is off the order's goods — the lines as priced, quantity breaks and
personalization included — never the rush fee. A percent is rounded to the cent; an
amount is never more than the goods. It is stored as the order's discount, like one you type on an
order (its note says "Code SAVE10", or "Codes SAVE10, TEAM5"), so the balance, card checkout, the reports and the Fundraising
report treat it the same. The Orders page shows "Code SAVE10" next to it. A free-shipping code takes the
delivery charge off as well; the order keeps what it took off delivery, and the balance, the tax on
delivery (if delivery is taxed) and the reports all use the lower delivery.

**One code or more.** **Global settings → Discount codes** has the rule, **Allow more than one code on an
order**, off to start. Off: one code per order ("Only one discount code can be used on an order.").
On: a customer can add up to five. **Percent codes add up** (10% and 15% is 25%, never more than 100%
of the goods — each code's own max discount still limits its share), then **amount codes** come off what
is left, and a free-shipping code makes delivery free once. The same code twice is refused ("That code
is already applied."). The rule is read fresh each time, so changing it needs no Publish; orders that
already have several codes keep them. A **gift card is not a code** — see [Gift cards](#gift-cards): it
pays, it doesn't discount, so a customer can use a code and a gift card together even when only one
code is allowed.

**At checkout.** The shop page shows a **Discount code** box only while the shop has a code that can be
used — switched on, not used up and not past its last day, for that shop or all shops. **Apply** checks
the code (with the email typed so far) and shows the discount in the totals; changing the cart checks it
again. With more than one code allowed, an **Add another code** link shows each code with a ×, the total
discount, and "Free shipping (CODE)". A second code that is refused shows the reason. The server checks
them once more when the order is placed and decides the discount; two orders racing for a code's last
use can't both get it. An order the codes cover in full has nothing to pay and skips the card step.

**Codes for a list of emails…** makes one single-use code per address for up to 500 pasted emails (one
per line or separated by commas), all with the same discount, shop, last day and note, and an optional
prefix. Duplicates and addresses that aren't emails are skipped and listed. **Copy as CSV** and
**Download CSV** give you `email,code` to send — the app doesn't email codes; you send them.

**Uses.** The list shows each code's uses ("3 of 50") and its status: active, switched off, expired or
used up. Opening a code lists the orders that used it. **Voiding or deleting an order gives its use
back**, so a customer whose order never went ahead can use the code again; the code's list still shows
that order, marked "given back".

**Changing a code.** Until it is used, anything can change. Once it has been used, only its last day,
its number of uses (never below the uses so far), its note and whether it is switched on — so the
orders that used it keep meaning what they did. **Switch it off** to stop it working; switch it on again
later. A code can be **deleted only while it has never been used**.

**Who can.** The **Discount codes** permission: Admin and Manager can make and change codes, Back office
can see them, Production has no access ([Users and roles](#users-and-roles)). Making, changing,
switching and deleting codes are in the audit log (for a list of emails, only how many were made). The
page also needs the **Discount codes** feature (Global settings → Features), on unless you turned it
off: off, the page is hidden, the checkout has no code box and an order sent with a code is refused.

**On a Local sale.** The Local sale window has a **Discount code** box (web and desktop): **Apply**
checks the code against the items, the shop and the customer (a code for one person must be the
picked customer's, or the email typed under Customer info) and shows the discount in the price line.
**Record sale** checks it again and books it exactly as at checkout. With more than one code allowed the
box takes several (**Add another code**, each with a ×). The same window has a **Gift card** box.

**On an order.** The order window's discount area has **Add code**, beside the typed discount, and lists the
codes on the order with a × to take one off. The code is checked against the order's goods, shop and
email like any other, and the order's discount, tax and balance are worked out again from all its codes.
A code can't go on an order that has a typed discount ("take the discount off first"), and a typed
discount can't go on an order with a code ("This order has a discount code; take the code off first.").
Not on an order that is void, completed or fully refunded ("This order can't take a code now."). It needs the
same permission as typing a discount, the Discount codes feature, and an open month; both are in the audit
log (`order.discount_code_applied`, `order.discount_code_removed`).

**On the customer's invoice page.** Before paying the balance, a customer can type a discount code (only
while the order has no typed discount and the rules allow it) and/or a gift card. The server applies them
only to that invoice's order, only while it has a balance and isn't paid, and answers the same refusals;
wrong tries are limited, and a wrong code never says whom it belongs to.

**On a quote.** The quote editor has a **Discount codes** box under the lines (one, or several when the rule
allows). It checks them against the quote's goods, shop and customer email, and the quote's totals, the
quote page and the quote email show each code's discount and free shipping. Sending the quote checks the
codes again, and a refused code stops the send with its reason. A code is claimed only when the quote
becomes an order.

## Gift cards

A gift card is a **payment, not a discount**: tax is worked out on the goods after any codes, then gift
cards pay part or all of what is owed. So a code and a gift card always work together, even when only one
code is allowed. Cards are on the **Gift cards** page (in the menu), and the **Gift cards** feature
(Global settings → Features) is on unless you turned it off: off, the page is hidden and a card can't be
bought, issued or spent.

**Making one.** **Issue gift card** takes an amount ($1 to $1,000,000), the recipient's name and email, a
message, a private note, and **Email it now**. The full code is shown once, with **Copy**. A code is 16
letters and digits without look-alikes, shown in four groups (`XXXX-XXXX-XXXX-XXXX`). Afterwards the page
shows it masked (`••••-••••-••••-1234`); **Show** reveals it and is audited (`giftcard.code_shown`).

**Selling them online.** **Global settings → Gift cards**: **Customers can buy gift cards on the shop** (off
to start), the amount buttons (to start $25, $50 and $100) and the lowest and highest custom amount (to
start $5 and $500). Gift cards are paid by card, so selling them needs **card payments set up and on**: your
Stripe keys added (see Setup) and **Card** ticked under Global settings → Payment methods. Until then the
tick is greyed out with a note saying so (the amounts can still be changed), and a save that ticks it — or
that unticks Card while it is ticked — is refused ("Set up card payments before selling gift cards on a
shop."). A shop also needs **Card** on in its own payment methods: a shop without card payments shows no
gift cards. With all of that on, the shop page has a **Gift cards** button by its name, and a **Gift card**
tile first in its product list (in a small "Gift cards" section of its own when the shop's products are in
category sections) showing the price range, like "$25 – $500", and "Emailed to the person you choose." The
tile is not a product — it never goes in the cart — and it and the button open the same form: amount, recipient
name and email, the buyer's name and email, and a message (up to 300 characters). Neither shows on a shop
preview. It is an ordinary card
order with one line, "Gift card for <recipient>". The card is made and emailed to the recipient once the
card payment is confirmed — a repeated confirmation makes no second card or email — and the buyer's receipt
says so. The gift card line is never taxed, raises nothing for a fundraiser and isn't made or packed.

**Spending one.** At checkout ("Have a gift card?": the number, **Check** shows the balance, **Apply**;
up to three cards), on a Local sale, in the order window's payment form (method **Gift card**) and on the
customer's invoice page. A card pays up to its balance or what is owed, whichever is less; the balance
carries over to the next order. When cards cover everything the order is paid and the card step is
skipped. At checkout a card that is refused doesn't fail the order — the rest is paid the usual way. A
wrong number just says "That gift card number isn't right." (never whether a card exists), and tries are
limited to 10 a minute for each address. The Gift card payment method has a tick in Global settings →
Payment methods, on to start.

**Refunds and voids.** Voiding a gift-card payment, or refunding it, puts the money **back on the card**; it
is never paid out in cash. The card's history lists every sale, use, refund and adjustment.

**When the payment for a card goes back.** Refund the order that bought a card (in Stripe, or **Record refund** on
the order) and the same amount comes off the card, as much of it as the card still has. If some of that had been
spent already, the morning roll-up says how much. While the buyer's bank is **disputing** the payment, the card is
**On hold** and can't be spent; if you win it works again, and if you lose, what was paid comes off it. Voiding the
refund entry puts the money back on the card. A card whose payment was refunded before this was added keeps its
balance: take it off with **Adjust…** or **Void…**.

**Never expire, never cashed out.** A card has no last day and can't be turned into money. **Adjust…**
adds or takes off a balance (a note is required, and the balance can't go below nothing); **Void…** takes
the balance to nothing and the card stops working. Both need full access and are in the audit log.

**In the books.** A card is a **liability** until it is spent, not revenue: selling one is not a sale, and the
gift card line is left out of Revenue, Sales tax, Fundraising, cost and pricing reports and the Home
page's money. The sale is revenue when the card pays for an order. A gift card payment is not money in
a bank account, so it is never on the deposits list or in an account's balance. The page's top strip shows
what is **outstanding** (all active balances), and what was sold and spent this month; the
[Gift card liability](#gift-card-liability) report has it month by month.

**Who can.** The **Gift cards** permission: Admin and Manager have it in full, Back office can look and
issue or resend, Production has no access ([Users and roles](#users-and-roles)). Taking a card as payment
on an order needs the same permission as any payment; refunding to a card needs the refund permission.
Issuing, showing a code, adjusting, voiding and resending are in the audit log. The morning roll-up has a
**Gift cards sold** line for each card bought online ("Gift card $50 for Pat — order X").

## Net 30 terms and POs

Net 30 lets a customer — a school district, a club — have the order now and pay by invoice within a set
number of days, against their purchase order (PO). It is a payment method, not a feature switch: tick
**Net 30 (with a PO)** in Global settings → Payment methods (off to start). Each shop can turn it off in
its own payment methods.

**The terms.** Global settings → **Net 30 terms**: the default days (30 to start, 1 to 365) and **Terms
start** — when the invoice is sent (the default; an order whose invoice was never sent counts from its
order date), the order date, or when the order is completed (shipped or picked up; until then it isn't
due yet). Only the **first** invoice sent counts: sending it again doesn't move the date. A customer can
have days of their own (**Terms (days)** on their page, for Net 45; blank uses the default), and putting
one of their orders on Net 30 copies them to the order, which can also be given its own. The due date is
worked out whenever it is read, from today's setting; it is never stored.

**Who can use it.** Staff can put any order on Net 30: the order window's Terms area (a **Net 30** tick,
the days, the PO box and the due date), or the Local sale window's Payment choice, with a PO box and the
days. At checkout an order on Net 30 is held until it is confirmed — by the customer from a link emailed to
the address on their record (only when it has **Allow Net 30** ticked), or by you with **Confirm Net 30…**
on the order ([shops-and-domains.md](shops-and-domains.md#net-30-at-checkout)).

**A PO typed by staff or by the customer.** A PO you type counts at once. A PO the customer types — at
checkout or on their invoice page — shows as **PO to check** until someone presses **Accept PO** (in the
order window, or on the report below). Without one the order shows **PO needed**. Clearing the PO clears
its acceptance. A PO is up to 60 characters. A voided order's terms can't be changed.

**An accepted PO clears the work, not the money.** A Net 30 order with an accepted PO counts as paid for
the **work**: it goes ahead through blanks, the run, packing and delivery, its digital downloads are
released, it counts in the Fundraising report, and it can be completed while money is still owed — a
Local sale on Net 30 with a PO goes ahead at once. Until its PO is accepted it waits like any unpaid
order, and Home shows it under **New**. The money is unchanged: revenue and the books count only payments
that arrive, and the order stays on the Unpaid POs report until its balance is nothing. Record the payment
when it comes, as any other.

**On the Orders page** the payment tag says "Net 30 — PO needed", "PO to check" or "PO 1001 · due Dec 31".

**Invoices and emails.** The invoice email and its PDF say "Terms: Net 30 · PO 1001 · Due Dec 31, 2026".
Their how-to-pay part says "Payment is due within N days of the invoice (PO 1001)", or asks for the PO
number while there is none, and the order-received email for a Net 30 order says no payment is needed
now. The customer's invoice page shows the terms and, while there is no PO, a box to type it in
([shops-and-domains.md](shops-and-domains.md#net-30-at-checkout)).

**The Unpaid POs report** (Reports → Unpaid POs) lists every Net 30 order that still owes money — not
voided, not a test order — as of a date (today to start), for one shop or all and one customer or all.
What is owed is worked out as on the order, gift card lines included. A strip at the top groups the
orders — **No PO yet**, **PO to check**, **Not yet due** (with completion as the start, that includes
orders not yet completed), then **1–30**, **31–60**, **61–90** and **90+** days late — with each group's
count and what it owes; an order due today isn't late. Below are a table per customer and the orders
themselves: order, customer, PO, status, invoiced, due, days late and owed. A "PO to check" row has
**Accept PO** (for a role that can set terms). **Download CSV** downloads the rows. With Net 30 off and no
Net 30 orders, the page says so.

**On Home**, the **Unpaid POs** block (after the totals) shows how many orders are owed, what they owe,
what is late and how many POs are waiting to be checked, with a link to the report; the money figures
only for roles that see revenue. The **New** tile counts POs to check too.

**In the morning roll-up**, see [The morning roll-up](#the-morning-roll-up).

**Who can.** See [Users and roles](#users-and-roles). No money moves when terms are set or a PO is
accepted, so a closed month doesn't stop either. Both are in the audit log (`order.terms_set`, with what
changed, and `order.po_accepted`).

## Reorder

The order window and each past order on a customer's page have a **Reorder** button (for anyone who can
see the order and make a Local sale). It opens the Local sale window filled with the same customer and
the same lines — size, quantity, personalization, design and price for a custom line — leaving out
cancelled lines, gift cards and fees. **Prices are today's**: a note lists any that changed since the
original order, and you can edit it before **Record sale**. The new order remembers which it was a
reorder of.

### Shop QR cards

**Manage catalog → Print shop QR cards…** prints business-card-sized cards (3.5" × 2") for the shops you
pick, ten to a letter sheet (8.5" × 11", two across and five down). A prompt lists only the **live** shops
(open for orders), each with a number of cards, so one sheet can mix shops; it shows the total and the
sheets as you type. Each card has what a branded label's top half has, only bigger — the shop's name, "by"
your business, **Scan to order from our custom website** and a QR code to the shop's page — plus the shop's full web address and
your email (Global settings → Business → Support email; left off when that's blank). There's no customer or
order on it. A faint dotted line runs along every card's edge to cut by. At most 100 cards of a shop, and
300 in one go; print the rest in a second go. The QR codes are drawn by the app itself, not by another
website. Anyone who can open Manage catalog can print them. A site with no domain yet says so instead of
printing.

## Email campaigns

Marketing emails to your customers, on the **Email campaigns** page (Leads → Email campaigns). The page
is in the menu once email is set up (Global settings → Email on the website; the mailbox in the desktop
program), for a role with the **Email campaigns** permission (Admin and Manager by default: read sees
campaigns, edit writes them and sends tests, full sends, schedules, cancels and deletes). The feature
switch is **Email campaigns** (Global settings → Features).

**Who gets it.** Any mix of: the **shops** they ordered from; when they **last ordered** (more than or
less than N days or months ago, or before a date); **how many orders** (at least, at most, exactly);
and addresses you **type** (tick **Only these addresses** to send to just those). Test and voided
orders don't count. The count updates as you change it; **See the list** shows who. Anyone who
unsubscribed is always left out, and one campaign goes to at most 5,000 people.

**The email.** Pick a **theme** (Black Friday, Cyber Monday, Christmas, Hanukkah, New Year,
Valentine's Day, Halloween, Thanksgiving, Back to school, Summer or Plain): it fills in a banner
picture, sample words, colours and a button. Then add, move, copy or remove **blocks** — banner,
heading, text (bold, italic, underline, links, colours), discount code, button, up to four products,
a picture, a divider, space — and see it as on a desktop or a phone. Fill-ins: {first name}, {name},
{code}, {shop}, {expires}. The **HTML** tab shows the email as HTML; change it there and it is
edited as HTML from then on. A whole page made elsewhere can be pasted there: the styles in its `<style>`
sections are put on the tags themselves, scripts, forms, frames and links that aren't web, email or phone addresses are taken out, and tags left
open are closed, so your address and the unsubscribe line always follow it. At most 200,000 characters. Undo and redo go
back 50 steps. A draft saves itself as you go.

**The discount.** None; **one code for everyone** (an existing, usable code); or **a code for each
person** — single use, tied to their email, made when the campaign starts (with a percent and an
optional max, or an amount, an expiry, a shop and a prefix). The campaign's codes appear on the Discount codes
page, and the campaign list shows how many were used. **Email this code** on a code starts a campaign
with it.

**Your postal address.** Marketing emails have to show where the sender is (in the US, the CAN-SPAM
law). Every campaign ends with the **Business postal address** from Global settings → Business profile, and without one a
campaign can't be sent, scheduled or gone on with (a test to yourself can). If the address is taken out while a
campaign is sending, the campaign waits, says so on its page and in the morning roll-up, and carries on once it's back.
A scheduled one whose time comes meanwhile waits too, and is sent once there is an address; if that is more than a day
late, it shows as **Paused** instead and asks you to press **Go on** (send it now) or cancel it.

**Sending.** **Send me a test** first. Then **Send now**, or **Schedule** a time. Emails go a few at a
time: the website sends with its hourly run and while the campaign's page is open; the desktop program
sends every minute while it's open (a time that passes while it's closed sends when it next opens). A
campaign that is sending can be stopped; the emails not yet sent are skipped. A sent campaign can be
copied to start a new one.

**How long it takes.** The campaign's page says when it should finish. Keeping that page open is always
faster than leaving it. With the page closed, the website's hourly run sends:

| Email goes through | Emails an hour | With `WORKERS_PLAN` set to `paid` |
|---|---|---|
| Resend | up to 100 | up to 500 |
| Cloudflare Email Service | up to 40 | up to 200 |
| Your own mailbox | up to 20 | up to 20 |

So 1,000 people take about half a day through Resend. The limits keep each run inside what Cloudflare's
Free plan allows; on the Workers Paid plan, set `WORKERS_PLAN` ([configuration.md](configuration.md)).
Campaigns wait during the roll-up's hour and the housekeeping's, and an hour spent finishing the
morning's tracking lookups or sending a missed downloads email. If you changed the cron trigger to run only at those hours, campaigns send
only while their page is open. Your email service has limits of its own: Resend's free plan sends 100
emails a day, order emails included. When a limit is reached the campaign waits, says so on its page, and
carries on by itself.

**Your own HTML.** An email can be pasted in as HTML (**HTML** on its page). Many mail programs drop
`<style>` blocks, so saving puts their styles on the tags themselves; rules only for phones (`@media`) or hovering can't be moved and are left
out, as are scripts and forms. Links can go to web, email, phone and text-message addresses; any
other kind of link leads nowhere. Outlook's conditional comments (`<!--[if mso]> … <![endif]-->`) are kept, and what is
in them follows the same rules.

**If sending is cut off.** A campaign says **Getting ready** until its whole list of people is written
down, and is only marked sent once everyone on it is dealt with; a run that stops partway is carried on by
a later one. Emails that were on their way out at that moment are the exception. Resend can be asked again
without sending twice, so they are. Other services can't, so those people (at most five at a time) are not
emailed again: the campaign's page lists them as **may or may not have got it**, and the roll-up mentions it.

**After a restored backup.** A backup doesn't know which emails went out after it was made. So when one is restored
in the desktop program (File → Restore a backup…), or made loadable with `scripts/prepare-restore.mjs`, every campaign that was
scheduled, getting ready or sending in it shows as **Paused** and sends nothing. Open it, check whether it has gone out
since, then press **Go on** (it carries on with the people the backup lists as not sent yet; one that was only scheduled is
sent at its time, or now if that has passed) or cancel it. A
point-in-time restore of the website's database can't do this by itself: see [Restoring](#restoring).

**Saying yes, and unsubscribing.** The checkout and the Local sale window have a box, empty to start
with, **Email me shop news and discounts**, with the note that the customer's information is never
sold or shared. Nobody new gets campaigns unless they tick it: left empty, the address goes on the
no-marketing list, and ticked later at checkout takes it off again (but never undoes an unsubscribe).
Someone who ticked it on an earlier order and leaves the box alone keeps getting email; ticking and then
unticking it is a no. (Until December 2026 the box started ticked. Customers from then stay subscribed
until they unsubscribe, or order again and leave the box empty.) Every campaign email says how to stop: a one-click
**Unsubscribe** link on the website; in the desktop program, "reply with UNSUBSCRIBE" — then press
**Stop marketing email** on the customer's page. The customer page shows whether they're subscribed,
and **Subscribe again** if they ask. Receipts, invoices and other order emails always go.

**Audit log.** Campaigns made, started, scheduled, canceled and deleted (with how many people, never
the addresses), and marketing choices changed from the admin.
