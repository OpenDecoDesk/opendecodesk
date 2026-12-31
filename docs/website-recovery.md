# Recover website data from a desktop connection

Keep the web administrator **password used when approving the connection** in your password manager. Changing the password later leaves older archives protected by that original password. The desktop recovery key unlocks the desktop backup separately.

### What gets saved

* When possible the website reuses its own database export from the past four hours. It checks the live Worker and database identity and compares the R2 object's size with the saved export size. Otherwise it requests a new export. Keep that private SQL object in Cloudflare storage.
* If that export is unavailable, a small site can send an encrypted database snapshot to the desktop in a single consistent read. An 8 MiB limit on database size and snapshot size protects Worker memory. Connect Cloudflare for larger sites. Active administrator sessions and temporary migration credentials are omitted from the local snapshot.
* Setup counts file sizes and requests before copying. At 5,000 file requests or more, it asks you to check your available Cloudflare allowance before continuing. The estimate excludes database checks, retries and live traffic. File parts are 48 KiB or smaller. The desktop keeps the encrypted copy position so the website does not write a database row for each part.
* The desktop saves encrypted copies of the website's bound image, receipt and design buckets, including digital downloads. The app checks private file references, reads back each encrypted part and verifies its digest before confirming receipt. Files are read while shops remain open. A database export and a file listing can represent slightly different times. Check any later changes separately. Files hosted outside the app's buckets and Worker secrets require separate protection.

Look under `backups/website-recovery/recovery/` inside the desktop data directory. Each approval has its own folder. Keep the whole folder together, including the final part. Copy it to a protected second drive. No cleanup runs automatically on these recovery folders. Allow room for encryption and encoding overhead.

### Test a restore

Use a trusted copy of this release and Node.js 22 or later. Run this command locally from the repository root with the approval folder and a **new** destination on a private disk.

```sh
node scripts/website-recovery.mjs "/path/to/approval-folder" "/path/to/new-restore-folder"
```

Enter the original web password at the hidden prompt. The utility authenticates the encrypted parts and their order and rejects incomplete archives. It writes plaintext records only to the new folder. Protect the extracted data like credentials.

1. Check `manifest.json` for the website, date and database source. For `desktop` the output includes `database.sql`. For `cloudflare` use the corresponding `opendecodesk-db-<database-id>-…sql` export in the site's private `opendecodesk-db-backups` bucket, matching the recorded time and byte count. If setup renewed the database export, the original folder also has a separate `renewal.json` with the newer time and size. This hint is outside the authenticated archive. Verify it against the website backup and Cloudflare before using the newer export.
2. Load the SQL into a **new, isolated database** with compatible migrations. Follow the [web access quarantine and owner review](operations.md#review-web-access-before-reopening) before using the restored copy. Verify the database integrity and foreign keys. Check recent sales, payments, stock, outstanding balances and gift cards against your records.
3. Restore each numbered file into a separate test bucket using its `binding`, original `key`, `httpMetadata` and `customMetadata` from the manifest. Keep receipts and designs private. Verify representative artwork, downloads and receipts.
4. Keep email, payment callbacks and synchronization disabled on the restored copy. Review any later activity and the current paired computer before replacing a live installation. See [website connection recovery](hybrid.md#if-the-connection-is-interrupted).

Recovery checks during setup do not perform a production restore. Keep regular backups running after connecting.
