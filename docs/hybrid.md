# Hybrid exchange

Experimental. Test with disposable installations before using real sales. Leave both installations unpaired to keep their usual behavior. You need the same release on both sides and an administrator on each.

## Before pairing

* Use one web installation and one desktop workspace. Pairing includes **all shops and their entire non-test history**. Use made-to-order USD shops. Stripe is optional. Existing gift cards, ready stock, payment on delivery, and Net 30 orders can block pairing. See [read-only pairing checks](hybrid-pairing-check.sql) for a breakdown. Do not promise inventory or reserve capacity across installations.
* Back up **both** databases and file stores. Protect those backups like credentials. They include the device keys. Test recovery separately. Pairing changes ownership and has no undo button.
* Set the same time zone on both installations. If importing Stripe payments or payouts, check the active Stripe balance and default payout account on desktop. Start with no overlapping online sales. Local work stays in place. Conflicting order IDs and closed periods block import.
* Finish pending design approvals and convert or cancel every open quote, including drafts. Pairing checks for these records. Hybrid mode disables customer proof, revision upload and quote links. Arrange any future approvals directly with the customer.
* Finish or document outstanding jobs before cutover. Existing online order milestones seed new desktop orders. Review blank mappings, costs, artwork, work in progress and opening inventory on desktop. This exchange does not migrate an existing production system, expenses, accounting settings or a customer mailing list.

## Collecting payments

Update both installations through migration 0146 before taking new orders. Pairing still checks for incompatible history. Update both apps before pairing. A desktop without historical payment support rejects version 3 packages. Update it and retry from the same position.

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

## First transfer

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

**Optional return.** Enter the web return position on desktop and save a `.oddreturn` file. Apply it on the web to acknowledge receipt and publish desktop collection status, production, pickup, shipping, tracking, delivery and completion fields. Repeat if more remain. Returns do not include ledger details, initiate mail or allocate stock. A web administrator can queue an order change request. It appears on desktop for review and does not edit the sale.

**Connected desktop.** After the first manual import enter the HTTPS web admin origin and choose 5, 15, 30 or 60 minutes. Saving starts a check. Checks also start on desktop administrator sign-in and repeat while the admin page is open. Each check sends returns and imports new pages automatically. Keep the screen open to catch up. Review warnings under Latest receipts. Use **Sync now** after reconnecting or wait for the five-minute retry. Set minutes to 0 to stop future checks. USB remains available. No inbound desktop connection is needed.

## Recovery and limits

* On missing artwork restore the original web object. Manual and automatic exports send extra attachments ahead of their order. Customer uploads up to 10 MiB and existing staff attachments up to 20 MiB are supported. Small attachments can share a transfer. Large staff attachments travel encrypted in the same exchange file as their metadata. An artwork-only receipt advances the position. Continue from that position until the order arrives. The order appears on desktop only when its attachments are present.
* The website cannot see closed desktop months. If an online void or cancellation affects a closed period, the import stops. Have the bookkeeper review the change. If authorized, reopen the affected month on desktop, import the pending file, reconcile the revised totals and close the month again.
* If a file is rejected, check the pairing, version, last positions and accounting periods. Never change dates or delete ledger entries just to pass validation. Review conflicts with the bookkeeper. A failed batch leaves the desktop receipt position unchanged. Interrupted file writes may leave unreferenced objects.
* After restoring either installation, pause exchange and reconcile the last receipts and both positions before resuming. Do not run two restored copies of one device. **Revoke device** on the web permanently blocks pulls, returns and new exports for that pairing. It cannot recall downloaded files. Replacing a lost device requires a planned recovery and a fresh cutover.
* A hosted pilot, measured Cloudflare usage, live Stripe reconciliation (if used) and recovery drills remain prerequisites for production rollout.
