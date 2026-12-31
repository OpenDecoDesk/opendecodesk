# Troubleshooting nightly file retention

See [automatic file retention](operations.md#automatic-file-retention) for setup and the retention schedule.

## Cleanup skipped

The backup was saved. Check the value of `R2_FILE_RETENTION` printed in the warning.
Use exactly `off`, `preview` or `apply`. Capital letters and trailing spaces matter.
Unrecognized values skip cleanup. Only `apply` enables deletion.

## Cleanup unfinished

The backup was saved. A temporary R2 error interrupted a listing, inventory read or
deletion. An initial listing or read failure leaves everything untouched. If a later check
or deletion failed, some older items may already have been removed. The next successful backup checks the inventories again before
planning deletions. Avoid deleting archived objects by hand because several inventories
can share the same file.

## Retention failed

A missing file, an inconsistent size or a permission error still fails the job. If
the log says the file backup was saved, it gives the new inventory path. Check the
reported problem before relying on the affected recovery points.

For missing files the error gives the total and up to three examples. Each example
identifies the archived object, a retained inventory that needs it and the entry
number (starting at 1). Open a private copy of the decompressed inventory and look
up that entry in `entries` to find the original bucket and file name.

### If a monthly file is permanently missing

1. Set the repository Actions variable `R2_FILE_RETENTION` to `off`. Keep
   `R2_BACKUP_BUCKETS` configured. Run the nightly job and verify the new inventory.
   This keeps new backups running and pauses all retention checks and deletions.
2. Record the affected inventory and object key. Mark every recovery point referencing
   that key as incomplete. Monthly inventories never expire, so waiting will not fix them.
   Keep the inventory and remaining files. Check storage growth while cleanup is off.
3. Look for the exact bytes in another trusted copy. Verify the size and SHA-256 digest
   against the inventory before restoring the archived object at its original key.
   If no copy exists, leave cleanup off and test a newer recovery point separately.
4. Once repaired, run `preview`, verify the affected restore and review the proposed
   deletions before returning to `apply`.

## Repeated interruptions

In `apply` mode, `<database>/files/cleanup-status.json` records the first temporary
interruption in UTC. A further interruption at least seven days later fails the job.
The next successful apply clears the timer. Preview and off leave it unchanged.
A job that cannot read or save this status also fails so an outage cannot hide a backlog.
Check R2 service availability, rate limits and bucket permissions, then rerun the job.
The timer only controls reporting. It never authorizes deletion.

## Owner status and restore drills

Home and Global settings show separate checks for Preview, Ready to sell and Recoverable. The sale check looks for a recent recorded test or live order in an open shop. It does not certify other shops, tax rates, delivery or processor settlement. Test each shop and review the payment in its corresponding account.

Enable both [scheduled jobs](operations.md#backups) in your own private repository. The monitor checks the latest daily SQL object, matching file inventory, and the presence and sizes of archived files. A separate recovery drill verifies the bytes. A receipt over 30 hours old is stale. A one-click install without schedules or a receipt remains incomplete.

1. Restore a matching SQL export and files into an isolated installation. Check a sample order, its associated payment, a receipt and a design against the originals. Verify the files open. Never enable automated removal before this succeeds.
2. Record the successful drill in the environment of **both** jobs with `D1_RESTORE_DRILL` set to the database name, `@` and the actual UTC date in YYYY-MM-DD form. This is an owner attestation. Missing, invalid, future or mismatched values block SQL cleanup. Use `npm run db:backup:now` for the nightly job and local backups. If your private nightly workflow uses the older template, replace `bash scripts/d1-backup.sh "$DATABASE"` with `node scripts/restore-drill.mjs "$DATABASE"`. This wrapper still saves new backups but switches file cleanup to preview until the drill is recorded. **Existing workflows and direct low-level shell calls do not gain this file safeguard automatically.** Keep file retention off until you have switched the job. Check any Cloudflare lifecycle rules separately. Preview still works without a drill.
3. For dashboard reporting, create a **separate private R2 bucket per installation**. Disable public domains. Bind only that status bucket as `BACKUP_HEALTH` on the website. Set `D1_HEALTH_BUCKET` to its name in the **monitor** job. Give the monitor permission to check its domains and write status. Never bind the backup bucket to the storefront.
4. The included templates pass the following repository variables to the jobs. For older private workflows, add the entries under the relevant step's `env`. Run both jobs once and open the dashboard to verify the dates.

```yaml
D1_RESTORE_DRILL: ${{ vars.D1_RESTORE_DRILL }}
# Monitor only
D1_HEALTH_BUCKET: ${{ vars.D1_HEALTH_BUCKET }}
```

The monitor writes only check times, configured state and success flags in `website-backup-health.json`. Without this opt-in, the monitor still reports in Actions and the website shows no evidence. A failed or stopped monitor cannot produce a new positive report.
