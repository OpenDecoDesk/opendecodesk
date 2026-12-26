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
