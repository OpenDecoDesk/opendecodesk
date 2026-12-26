# OpenDecoDesk web 2026.12.26.01

What's new since 2026.12.16.01.

## Before you update

Back up your database and files. Follow the [upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version)
or the [Deploy button instructions](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates).
Deployment applies migrations 0136 through 0140. Allow time for the new indexes and
customer history on large databases. The built-in updater needs R2 for its backup
and checks the database identity before proceeding.

## Orders and customers

- The Orders board checks for changes before reloading. Filters can reach orders beyond the first page.
- Customers opens with fewer database reads. If quotes fail to load, the page explains what happened and offers a retry.
- Unpaid orders no longer hold stock. Full refunds release reserved stock, and voided orders stay closed.
- Quotes, Local sale and Edit items show shipping surcharges in prices. Refunds start at the overpayment.

## Reports and daily work

- Annual sales tax reports and accountant exports reuse the business's time zone formatter. For large exports, choose shorter date ranges if a download stalls.
- Orphaned images rechecks references before removal with fewer database writes. Start a fresh scan if an image was in use during a previous check.
- Import thread charts from ELD .tdb files. Product pages handle long choices and many photos on small screens.
- The shop news checkbox starts empty. Setup flags incomplete checkout settings and explains password-free sign-in.

## Optional backup protection

Nightly backups can include uploaded images, receipts and designs. File copies, retention
and late-backup alerts require configuration. Updating alone does not enable them.
Follow [Backup health and storage](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#backup-health-and-storage)
and the file backup instructions. If you copied the workflows into your own repository,
update the templates alongside the scripts. Verify a backup and test recovery before
enabling cleanup. Preview SQL and file retention separately before applying either.
