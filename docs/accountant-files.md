# Large exports and QuickBooks receipts

Under **Reports → Periods & export**, close the relevant months before sending
final numbers. Sales lines and Payments ledger now read only the selected dataset.
The page retrieves 500 rows at a time and saves up to 5,000 rows per CSV. Save
each numbered part once. Keep the page open and use Retry if a request fails.
The counter is cumulative. A fresh start creates a new set, so keep it separate.

Each set excludes inserted rows beyond its initial ID limit. Changing which
months are closed or changing the time boundaries invalidates a continuation.
Open months can still change during the export. If an existing order or payment
is corrected, restart that set and reconcile it against Monthly summary.
Sales lines include flagged records and use placement dates. Ledger dates
follow payment activity. Include adjustments and fees when comparing totals.
The tax packet and full summary use the original report calculations.
Monthly summary ends with Schedule C lines 1 and 2 by your
[tax accounting method](tax-packet.md#cash-or-accrual), and the summary, sales,
ledger, postage, expenses and income files name the method for each row's year.
Use desktop for large reports when it holds the complete books.

**Reports → QuickBooks export** displays a content-based export ID. Record it
alongside the imported files and company name. Existing account mappings still
apply. If the audit log contains a previous export with any matching category
and dates, the app asks before downloading. This includes overlapping Online
and Desktop exports. Choose Cancel unless you need another copy, then check
which records have already posted in QuickBooks. Reusing a downloaded file
can duplicate postings. Receipts prove only that files were generated. They
cannot confirm a third-party import or detect a cleared or missing audit log.
