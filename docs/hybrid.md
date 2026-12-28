# Hybrid exchange

Experimental. Test with disposable installations before using real sales. Leave both installations unpaired to keep their usual behavior. You need the same release on both sides and an administrator on each.

## Before pairing

* Use one web installation and one desktop workspace. Pairing includes **all shops and their entire non-test history**. Use USD shops. Stripe is optional. For an established business use **staged migration**. Quick pairing activates immediately and has [additional restrictions](hybrid-pairing-check.sql).
* Back up **both** databases and file stores. Protect those backups like credentials. They include the device keys. Test recovery separately. Pairing changes ownership and has no undo button.
* Set the same time zone on both installations. If importing Stripe payments or payouts, check the active Stripe balance and default payout account on desktop. Start with no overlapping online sales. Local work stays in place. Conflicting order IDs and closed periods block import.
* Plan customer follow-up. Staged migration keeps open quotes and proofs, including pending approvals, customer notes and image URLs. Customer links for quotes, proofs and revision uploads stop working. Keep externally hosted pictures accessible, retain a copy of the original files and use email for further approvals.
* Finish or document outstanding jobs before cutover. Existing online order milestones seed new desktop orders. Review blank mappings, costs, artwork, work in progress and opening inventory on desktop. This exchange does not migrate an existing production system, expenses, accounting settings or a customer mailing list.

## Guided migration from the desktop

Use a disposable shop for a [hosted pilot](../perf/hybrid-pilot.md) first. Local timings do not establish that a particular shop fits Cloudflare Free. Check the cost of retries, normal traffic, large artwork and final reconciliation with room to spare. Stop before production if the account lacks capacity. The wizard never changes the Cloudflare plan.

1. **Connect.** Open **Settings → Hybrid exchange** in the installed desktop app. Enter the direct HTTPS web admin address and a recognizable computer name. A redirect, blocked address, incompatible exchange version or clock skew of more than two minutes can prevent setup. Keep access controls enabled. Use the offline steps below if a gateway blocks unattended requests.
2. **Approve in a browser.** Choose **Open web approval**. Sign in as a web administrator. Verify the business, every shop, the computer name and the matching code. Re-enter the web password in the browser only. Confirm the timestamp, size and coverage of a verified Cloudflare backup made within the last 24 hours. Desktop receives the evidence only. The approval link lasts ten minutes. Choose **Check approval** on desktop.
3. **Rehearse.** Finish desktop work and keep the recovery key safe. Choose **Back up and open practice workspace**. Allow room for the untouched original, recovery copy, temporary workspace and incoming artwork. The desktop restarts its local service and checks the backup under `backups/before-hybrid-…`. Choose stock availability and gift requests. If the web backup omits files, describe the separate file recovery plan. Run the practice import and match source accounts to active desktop accounts. Sales remain open. Practice compares records while sales continue. Orders, tracking, stock and payments can change during practice. Practice skips a sale, quote or gift card ledger entry if its linked customer, order, payment or card has not been copied yet. The paused transfer requires those links. Review each page of differences between the website and the practice copy. Confirm each page to continue, or discard the copy and investigate unexpected changes. Confirmation does not change any records. The clean transfer checks records and totals again and requires an exact match.
4. **Decide whether to pause.** Review the practice duration, data volume, accounts, financial totals, warnings and customers needing follow-up. The estimate excludes owner review time and may change with demand. Discard the practice records and prepare a clean transfer. Recheck both backups. Confirm the pause only when ready for all online shops to stop taking orders. The displayed two-hour reopening time is a target. Sales stay closed until activation or confirmed cancellation.
5. **Transfer and verify.** Keep the wizard open. It imports batches in order, checks previously copied artwork against fresh hashes, downloads changes and saves receipts. After an interruption use **Refresh migration status** and **Resume from last receipt**. A version change stops the transfer. Do not update either installation mid-move. Review named differences with **Compare records without making changes**. Do not force an incorrect total through.
6. **Activate.** Review sales, tax, payments, refunds, fees, unpaid balances, transfers, stock and gift liabilities. Confirm **Activate and reopen sales**. Web acceptance retires the migration permission. If the reply is interrupted, choose **Verify activation**. Keep the isolated copy until acceptance is confirmed. Choose **Finish migration** and make a fresh backup. The normal exchange channel takes over at a five-minute interval.

### Interrupted transfers

* **Before activation**, choose **Discard migration workspace** and return to the untouched original desktop. Send the authenticated rollback receipt there. The web can then reopen without activating the discarded copy. If the receipt response is lost, send it again. An old migration package cannot be imported as an ordinary offline file.
* **If the computer is unavailable**, a web administrator can review the pending migration, check for duplicates, authenticate again and revoke the device to cancel. No remote action erases a disconnected computer. Secure the old device and keep all stray copies offline. If a desktop awaiting activation returns, use **Check for emergency cancellation** before discarding its copy.
* **If progress stops**, check the web admin dashboard. The hourly scheduler checks for a 30-minute stall and can send a warning, repeated daily while stalled. Email requires the site's mail configuration. After 48 hours the web administrator must review the migration and renew permission for the same desktop or cancel. Elapsed time never reopens sales.
* **Stripe deliveries** during the pause receive a retry response. Compare the outstanding event IDs on the web Hybrid exchange page with processor records. After activation or rollback, verify refunds, fees, disputes and payouts against the ledger. Resend missing events from Stripe and confirm each reference appears once. The outstanding list cannot include events the site never received.

## Migrating an existing business with files

Install builds with exchange version 5 on both devices first. Perform a trial on disposable copies. Pause normal work on both installations during cutover. Use one desktop workspace. A new workspace is best if sales or accounting periods overlap.

1. In **Settings → Hybrid exchange**, choose **Analyze this installation** on each device. Compare time zones, terms, payment totals and stock. On the web, run **Check order attachments** and restore missing objects. Resolve pending Stripe checkouts and confirm recent webhook activity before pausing sales.
2. On desktop confirm backups, prepare and save the pairing file. On the web select that file, compare the desktop code, confirm backups and choose **Prepare readiness report for desktop**. Take the encrypted report and its one-time code to desktop. Preview it like an import. This checks for conflicts without pausing web sales or posting transactions. It cannot be imported.
3. Resolve overlapping orders, quotes, payment references, transfers, cards and closed months before continuing. Review customer profiles that share an email but differ in name or company. Correct stock with a missing shop or a negative count before starting. Do not delete historical transactions or change dates. Use a separate desktop workspace when the books overlap. Set the same terms start rule on both devices. Activate the required account types.
4. On the web, confirm customer follow-up and choose whether to share stock or accept gift card requests. Select **Pause web sales and start migration**. The shop pauses new orders and writes to the records being copied. Before preparing the first export, **Cancel before export** reopens the shop. Once a file has been issued, resume from the last committed position or restore the two matched backups together. Protect or destroy unused exports.
5. Export from zero. Preview on desktop using the **new web pairing code**, select the receiving accounts and import the first file. Check the shop and business totals. Linked accounts must be active and of the same type. Use a separate destination for each named source account.
6. Continue manually from each desktop receipt position, or turn on automatic exchange. Some pages contain only setup records, stock, quotes or card history. Review each warning. Leave normal desktop work paused. A stopped import can be retried at the same position. Do not add together the totals on different pages.
7. The last page checks the imported books against the paused source, including sales, tax, receipts, adjustments, fees, outstanding balances, transfers, stock cost, pieces, quotes, proofs and gift card liability. A discrepancy blocks completion. Import that page and **send a return file to the web**. Automatic exchange sends it on the next check. Only the verified return activates the web pairing. Check that the web has resumed, then review orders, outstanding customer contacts and recent processor activity before resuming normal work.

### Record ownership after migration

Test orders and their payments stay out of the desktop books. A quote linked to a test sale keeps its original status without that order link. Gift card ledger movements still affect the card balance even when the payment was on a test sale. Those movements transfer without the test payment and order links. Check the import warnings for affected records.

* **Payment on delivery and Net 30** retain production permissions, PO details, held requests, invoice dates, terms days and prior receipts. Review held requests on desktop. Existing card transactions and pending processor checkouts stay under processor control. Enable Net 30 in Payment methods and leave it enabled for the shop to take new requests. Enable it on desktop to approve them. The shop sends no automatic approval link. Verify the customer and review the PO on desktop. Approving terms or accepting a PO leaves the invoice unpaid until you record payment. Refusing terms leaves an ordinary unpaid order. The next return file or connected sync updates the shop with the decision and PO status.
* **Quotes and approvals** transfer with customer details, quote lines and status. Pending proofs stay pending. Follow up with customers directly. Existing profiles with identical email, name and business retain their desktop credit settings.
* **Finished inventory** transfers by product, size and variant with opening cost and line reservations. Source on-hand quantities become zero at activation. Historical manufacturing movements stay in the source backup. Optional availability snapshots show the last known free quantity. Stock is reserved against actual desktop availability when a sale clears. Orders without sufficient stock remain made to order. A displayed quantity is never a guarantee of immediate fulfillment.
* **Gift cards** and their liability ledger move to desktop. Online gift card sales stay disabled. If enabled during migration, customers can submit a gift card number with **Pay later**. The request travels encrypted. On desktop open Hybrid exchange, check the order, confirm and choose **Apply gift card**, or dismiss the request. Desktop takes up to the balance owed and the card balance. Tell the customer what remains due. Only payment status returns to the web. Avoid collecting separately while a request is pending.

## Collecting payments

Update both installations through migration 0147 before taking new orders. Pairing still checks for incompatible history. Update both apps before pairing. A desktop without historical payment support rejects version 3 packages. Update it and retry from the same position.

### Importing payment history

* Pairing captures existing non-test Venmo, Zelle, check, cash and other manual order payments, including partial payments, fees, refunds and voids. Don't enter them again. Desktop can collect the remaining balance on orders with manual history and no card entries or checkout sessions. Mixed orders and orders with checkout sessions stay under web payment control. Earlier orders without payments keep their existing ownership.
* Preview the first files manually before enabling automatic pulls. Check the account assignments. Desktop matches active accounts by name and type, or warns when substituting the only active account of that type. For a payment without an account it uses the first active account for the method. If a match is missing or ambiguous, configure a matching account and retry. Local account IDs are independent.
* Compare the ledger and outstanding balances with your original books. Bank reconciliation, manual transfers, cashout links and receipt attachments are not copied. Stripe payouts still transfer separately. Keep the original records for reference. Later snapshots skip already imported manual payments, preserving desktop corrections.

### New payments

Update desktop first when possible. An older desktop refuses a file or automatic transfer that includes a desktop collection order. Update it and retry from the same position. No new pairing is needed. If an earlier preview build already imported an order without collection rights, the next export containing that order restores the link only when the desktop has no payment history for it. Review any ownership conflict before proceeding.

* **Pay later** lets a customer order without paying at checkout. Agree on payment directly with the customer. It does not grant Net 30 terms or automatically release the order for production.
* **Venmo, Zelle and check** follow the global and shop payment switches. Venmo and Zelle provide no automatic confirmation. Verify the funds in the receiving account. The customer's choice of payment method is not proof of payment.
* On desktop, open **Orders → Payments** for the imported order. Record each payment once with the actual amount, date, method, account and reference. Match the entry to the bank statement in **Reconcile**. A partial payment leaves the remainder due.
* Automatic exchange or a manual return file updates the web shop's paid status without copying the payment ledger. Until the return arrives, the web status can be out of date. Check the desktop balance before contacting a customer about payment or cancelling an order.
* **Card** is available only when Stripe checkout and the webhook are configured and the shop and global settings allow cards. A pending card order stays with Stripe. Do not record a second payment for it on desktop.

## Quick pairing for a new shop

1. On desktop open **Settings → Hybrid exchange**, confirm your backups, prepare the pairing and save the public `.oddpair` file. Take it to the website by removable drive.
2. On the web open the same page. Select that file, enter the code displayed on the original desktop and confirm. Compare codes directly on the devices. Keep the web pairing code for step 4.
3. Choose **Prepare export** from position 0 and download the encrypted `.oddexchange` file. Each page includes up to 50 changed records plus related records. A download alone never advances the confirmed position.
4. On desktop choose the file, enter the web code, preview and review the totals. **Import and record receipt** posts the page. Reload to see new shops. Repeat from the last desktop position until caught up. Never restore a backup to apply an exchange.
5. Compare the desktop books against processor activity, including fees, refunds, disputes and transfers. Receipts show snapshot totals. A changed order can include older payments again. Never add receipt totals together. Review corrections before continuing production. Issue Stripe refunds through Stripe. Wait for the webhook and import before treating a refund as posted.

## After cutover

* Void abandoned online orders or cancel lines on the web. The usual role, payment, checkout and confirmation checks still apply. Desktop imports the cancellation and flags it for review. Check work in progress, reserved stock and supplier orders before proceeding. A cancellation does not issue a card refund.
* Manage parcel weight, method, delivery details and production milestones on desktop. Later online payments leave these changes intact.
* The web morning email still reports new orders, security and system issues, owner notices and pricing alerts. Tracking, supplier checks and recurring expenses belong on desktop.

## Choose how to continue

**Fully offline desktop.** Repeat steps 3 and 4. Leave the schedule at zero. A lost file can be regenerated from the last committed desktop position. A repeat import changes nothing. Without a return, communicate fulfillment to customers manually.

**Returns after activation.** Enter the web return position on desktop and save a `.oddreturn` file. Apply it on the web to acknowledge receipt and publish desktop collection status, production, pickup, shipping, tracking, delivery and completion fields. Repeat if more remain. Returns do not include ledger details, initiate mail or allocate stock. A web administrator can queue an order change request. It appears on desktop for review and does not edit the sale.

**Connected desktop.** Guided setup starts at five minutes. After a manual import enter the direct HTTPS web admin address and choose 5, 15, 30 or 60 minutes. The native app checks at startup, on wake and reconnect, then on schedule, including while minimized. Quitting stops checks. Automatic work uses the same lock as **Sync now**. **Pause sync** keeps the address. Resume when ready. **Revoke device** is permanent. USB exchange remains available.

The dashboard shows the last verified sync, next check and unresolved requests. Web contact is recorded at most hourly. Check desktop after 24 hours of silence, including when the web admin or morning email warns about it. An intentionally offline installation can also produce this warning.

**Daily recovery copies.** On desktop, choose **Set up daily backups…** and a private folder on another drive or a synced folder. When idle or minimized, the app pauses briefly to check a complete copy every 24 hours. The dashboard shows the last verified local copy. Confirm upload with your sync provider separately. Keep the recovery key elsewhere and manage space as older copies are retained. A restore turns this schedule off.

**Replacing a computer.** Stop the old desktop. Restore a verified current backup on the new computer and compare receipts before continuing. Choose **Request replacement**, verify the new code in the browser, approve and collect the signed receipt within 48 hours. This retires the old pairing keys. Resolve conflicting histories or pending gift requests before attempting replacement. Make a fresh backup and configure daily copies again.

## Restore protection

Use exchange version 5 on both installations before exchanging records. Pause scheduled sync during the upgrade. Generate fresh files after updating. Existing pairs keep their positions. Check pre-update records against your backups, since earlier transfers have no checkpoint identities.

Each side saves a unique checkpoint for every batch it sends. The other side records that identity in the same database transaction as the imported records. Before accepting new work, both sides compare the last shared position and its identity. A reused position after a restore can otherwise hide a different order or tracking update. A lost network reply can be retried without reimporting the batch.

A native restore pauses automatic exchange even if both installations were restored together. Choose **Compare records without making changes** to review linked orders, receipts and fulfillment, then check independent backups for records missing on both sides. For a same-computer restore, choose **Complete restore review** only after checking. Acknowledging the review cannot bypass history checks.

If you see **Sync stopped**, scheduled retries pause. Stop edits and back up both installations and their files separately. Compare receipts, order IDs, payments, stock and fulfillment changes. Try recovery on isolated copies first. Do not run two copies against the live partner.

1. **Desktop lost incoming orders only.** If desktop sent no changes since the backup, read its **Last imported position**. On web, enter that number under **Export for desktop**, even if the default is higher. Download the file. On desktop, preview and import it. Repeat from each new desktop position until caught up.
2. **Web lost incoming updates only.** If web lost no outgoing changes, read its **Return position**. Enter it on desktop under **Return receipts and fulfillment** and choose **Save return file**. On web, use **Apply receipt and status**. Repeat from the updated return position while pages remain.
3. **The restored side lost outgoing checkpoints.** Re-entering identical records cannot recreate those identities. Recover that side from its pre-restore database or a backup containing the last accepted outgoing checkpoint and all earlier records. Keep the other installation intact, including new orders. Compare the recovered copy with the backups made before recovery. Preserve and reconcile later work, then catch up missing incoming pages as above. If no copy contains the checkpoint, keep exchange stopped and seek assisted database recovery. There is no automatic reset. Never delete receipts, change positions in the database or re-pair to bypass the warning.

**Shops sharing finished stock** can have a separate stock warning even when nobody edited inventory. Orders change available quantities. Pause sales, import all missing orders and choose **Sync now** on the connected desktop. If the stock warning appears, check physical inventory, reservations and desktop quantities. Correct discrepancies before continuing. An administrator can then check the confirmation box and choose **Republish verified stock** to replace web availability with the full desktop snapshot. If a new order arrives or the web revision changes, import outstanding pages and check again. This action requires a connection and cannot override an order or status history conflict.

After checking totals and receipts, choose **Sync now** for a connected pair. A successful check clears the warning. For file-only exchange, verify the next import and return receipt. If a file says **out of date**, generate a fresh file from the receiving side’s current position.

The check cannot detect two copies rolled back to the same shared state or recover records that were never transferred. Always verify the latest receipts against independent backups after restoring either installation.

## Recovery and limits

* On missing artwork restore the original web object. Manual and automatic exports send extra attachments ahead of their order. Customer uploads up to 10 MiB and existing staff attachments up to 20 MiB are supported. Small attachments can share a transfer. Large staff attachments travel encrypted in the same exchange file as their metadata. An artwork-only receipt advances the position. Continue from that position until the order arrives. The order appears on desktop only when its attachments are present.
* The website cannot see closed desktop months. If an online void or cancellation affects a closed period, the import stops. Have the bookkeeper review the change. If authorized, reopen the affected month on desktop, import the pending file, reconcile the revised totals and close the month again.
* If a file is rejected, check the pairing, version, last positions and accounting periods. Never change dates or delete ledger entries just to pass validation. Review conflicts with the bookkeeper. A failed batch leaves the desktop receipt position unchanged. Interrupted file writes may leave unreferenced objects.
* After restoring either installation, pause exchange and reconcile the last receipts and both positions before resuming. Do not run two restored copies of one device. **Revoke device** on the web permanently blocks pulls, returns and new exports for that pairing. It cannot recall downloaded files. Replacing a lost device requires a planned recovery and a fresh cutover.
* A hosted pilot, measured Cloudflare usage, live Stripe reconciliation (if used) and recovery drills remain prerequisites for production rollout.
