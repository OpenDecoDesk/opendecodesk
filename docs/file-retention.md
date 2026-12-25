# Troubleshooting nightly file retention

See [automatic file retention](operations.md#automatic-file-retention) for setup and the retention schedule.

## Cleanup skipped

The backup was saved. Check the value of `R2_FILE_RETENTION` printed in the warning.
Use exactly `off`, `preview` or `apply`. Capital letters and trailing spaces matter.
Unrecognized values skip cleanup. Only `apply` enables deletion.

## Cleanup unfinished

The backup was saved. A temporary error interrupted a deletion. Some older items may
already have been removed. The next successful backup checks the inventories again before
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
