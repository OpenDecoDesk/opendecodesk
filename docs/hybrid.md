# Website connection

Take orders online and manage production, inventory and the books on one computer. All shops connect together. Stripe is optional. This feature is experimental. Try it with a disposable business first.

## Require a second factor for device changes

First enroll the web administrators in two-step sign-in and store recovery codes offline. Set the website Worker variable `HYBRID_DEVICE_2FA` to `required` and redeploy. The default keeps existing approval behavior. This setting is independent of the site-wide sign-in rule. A browser session alone cannot turn it off.

Approving, replacing, resuming or performing emergency recovery on a computer now needs a fresh code. Manual pairing, planning and starting a transfer also require verification. Review the business and computer before entering a code. The verification expires in five minutes and is tied to this browser session and action. An unused recovery code works once and leaves an audit entry. Revocation, ordinary cancellation and ongoing sync need no extra prompt.

## Connect from the desktop app

1. In **Settings → Website connection**, enter the shop or admin address and select **Connect website**.
2. In your browser, check the business, computer and matching code. Sign in as a web administrator and choose **Approve connection**.
3. Leave the app open while it prepares both copies. Review the estimated pause and any affected customer links. Choose **Finish connection** when you are ready to pause all shops.

Sales stay open during preparation. If the app needs a decision, such as which cash account to use, it asks here. It backs up your data, checks a temporary copy, then transfers and verifies the records during the pause. Ordering reopens automatically after verification. Keep the computer running until it shows **Connected**.

Sync runs when the app opens, wakes up or reconnects, then every five minutes while open. **Sync now** checks immediately. Change the interval in **Connection settings**. Open **Advanced** for recovery and diagnostics. For a computer without internet, choose [Manual file exchange](#migrating-an-existing-business-with-files) instead.

## If the connection is interrupted

Reopen the app on the same computer. Temporary errors retry automatically. If an issue persists, follow the message in **Website connection**. Until the website confirms reopening, check its status before taking orders. Avoid updating either installation mid-transfer.

* Before activation, **Restore previous setup** returns to the original desktop and confirms cancellation with the website. Keep the app online until the website acknowledges cancellation. If activation might already have succeeded, the app checks the result before allowing recovery.
* If the computer is unavailable, a web administrator can review the pending connection and revoke its permission. Keep any stray copies offline. After 48 hours, renew permission for the same computer or cancel. Expiry alone never reopens sales.
* If Stripe deliveries were delayed, check **Stripe events to verify** against the processor. Confirm refunds, fees, disputes and payouts appear once. The website cannot list events it never received.

## Backups and testing

Keep the desktop recovery key and the web password used at approval safe. Local copies are under `backups/before-hybrid-…` and `backups/after-hybrid-…`. See [website recovery](website-recovery.md) for the database and files. Allow space for the original data, backups, a working copy and incoming artwork. Protect all copies like credentials.

Use matching releases and administrator accounts. A [hosted pilot](../perf/hybrid-pilot.md) checks whether Cloudflare Free has room for the transfer, retries and normal activity. The app does not change your plan.

**If setup stops for capacity**, keep selling online and keep your history. The website assumes Free by default. It estimates preparation and cutover work from bounded record counts before starting and checks again in the transaction that pauses sales. The safety thresholds are 3 million reads and 60,000 writes. They leave room for other activity but cannot measure remaining account quota, file sizes, CPU time or retries.

For larger histories, defer the move or verify capacity and costs on Workers Paid. Set the website variable `WORKERS_PLAN=paid` if needed, redeploy and retry. An optional `HYBRID_MIGRATION_PLAN` overrides that setting for migration only. Both accept mixed case and surrounding spaces. This skips the estimate for all shops on that installation. It does not increase package limits or skip reconciliation. Remove the setting before returning to Free. Finish or cancel an existing migration on the same release before updating.

## Business requirements

* Use one web installation and one desktop workspace. Pairing includes **all shops and their entire non-test history**. Use USD shops. Stripe is optional. For an established business use **staged migration**. Quick pairing activates immediately and has [additional restrictions](hybrid-pairing-check.sql).
* For manual setup, back up **both** databases and file stores. Protect those backups like credentials. They include the device keys. Test recovery separately. Pairing changes ownership and has no undo button.
* Set the same time zone on both installations. If importing Stripe payments or payouts, check the active Stripe balance and default payout account on desktop. Start with no overlapping online sales. Local work stays in place. Conflicting order IDs and closed periods block import.
* Plan customer follow-up. Staged migration keeps open quotes and proofs, including pending approvals, customer notes and image URLs. Customer links for quotes, proofs and revision uploads stop working. Keep externally hosted pictures accessible, retain a copy of the original files and use email for further approvals.
* Finish or document outstanding jobs before cutover. Existing online order milestones seed new desktop orders. Review blank mappings, costs, artwork, work in progress and opening inventory on desktop. This exchange does not migrate an existing production system, expenses, accounting settings or a customer mailing list.

## Migrating an existing business with files

Install builds with exchange version 5 on both devices first. Perform a trial on disposable copies. Pause normal work on both installations during cutover. Use one desktop workspace. A new workspace is best if sales or accounting periods overlap.

1. In **Settings → Website connection**, open **Manual file exchange** and choose **Analyze this installation** on each device. Compare time zones, terms, payment totals and stock. On the web, run **Check order attachments** and restore missing objects. Resolve pending Stripe checkouts and confirm recent webhook activity before pausing sales.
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
* **Gift cards** and their liability ledger move to desktop. Online gift card sales stay disabled. If enabled during migration, customers can submit a gift card number with **Pay later**. The request travels encrypted. On desktop open **Settings → Website connection**, check the order, confirm and choose **Apply gift card**, or dismiss the request. Desktop takes up to the balance owed and the card balance. Tell the customer what remains due. Only payment status returns to the web. Avoid collecting separately while a request is pending.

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

1. On desktop open **Settings → Website connection**, open **Manual file exchange**, confirm your backups, prepare the pairing and save the public `.oddpair` file. Take it to the website by removable drive.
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

**Connected desktop.** Use **Connection settings** to change the five-minute interval. After a manual import enter the direct HTTPS web admin address and choose 5, 15, 30 or 60 minutes. The native app checks at startup, on wake and reconnect, then on schedule, including while minimized. Quitting stops checks. Automatic work uses the same lock as **Sync now**. **Pause sync** keeps the address. Resume when ready. **Revoke device** is permanent. USB exchange remains available.

The connection screen shows the last verified sync. **Advanced** includes diagnostics and the next check. Web contact is recorded at most hourly. Check desktop after 24 hours of silence, including when the web admin or morning email warns about it. An intentionally offline installation can also produce this warning.

**Daily recovery copies.** On desktop, open **Advanced** and choose **Set up daily backups…** and a private folder on another drive or a synced folder. When idle or minimized, the app pauses briefly to check a complete copy every 24 hours. The dashboard shows the last verified local copy. Confirm upload with your sync provider separately. Keep the recovery key elsewhere. All copies stay by default. In the folder confirmation you can choose to keep the last seven verified copies. Only unchanged daily copies made by this schedule are eligible for cleanup. Check free space regularly, especially after changing folders. A restore turns this schedule off.

**Replacing a computer.** Stop the old desktop. Restore a verified current backup on the new computer and compare receipts before continuing. In **Advanced**, choose **Request replacement**, verify the new code in the browser, approve and collect the signed receipt within 48 hours. This retires the old pairing keys. Resolve conflicting histories or pending gift requests before attempting replacement. Make a fresh backup and configure daily copies again.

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

### Older invoice links

After connection, existing invoice links can show and collect eligible online card balances. Customers must contact the shop for delivery, discounts or other order changes. If sync reports a changed invoice from before this protection, pause scheduled sync and retain both backups. In **Manual file exchange**, export a fresh package from the website starting at the desktop's last accepted position. Preview it on the paired desktop. Compare the listed orders with the original invoices, including shipping addresses, discounts, tax, payments and shipping status. Import only if correct and confirm the invoice correction. Check the receipt and totals before resuming sync. If the details disagree, keep both backups and investigate. Never advance past the conflicting order manually.
