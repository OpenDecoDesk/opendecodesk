# OpenDecoDesk web 2026.12.26.01

What's new since 2026.12.16.01. This is mostly a large round of fixes to orders, money, stock and email.

**How to update:** [Upgrading to a newer version](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version).
Back up first. For an install made with the Deploy button, see
[Updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates).
`npm run deploy` (or the Deploy-button build) applies the database changes (`migrations/0136` to `0140`).

**To do by hand after updating:**

- **If you take cards with Stripe:** open your webhook in Stripe and add the events `refund.failed` and
  `payout.failed`, or the books won't hear about a refund or payout that fails
  ([how](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/accounts-and-keys.md)).
- **If you send email campaigns:** fill in the **Business postal address** (Global settings → Business
  profile). Campaigns wait until there is one.
- **If you import files into QuickBooks:** read the note at the top of the QuickBooks page before your next
  import. Orders that weren't fully paid used to be exported as paid.

**Works differently now:**

- **An unpaid order no longer holds stock** until you set some aside for it. Home lists orders unpaid for
  more than 7 days, and you can void them together.
- **"Email me shop news and discounts" starts unticked** at checkout and on a Local sale. Someone who
  ordered before keeps the answer they gave.
- **A voided order is closed:** no payment, discount, step, date, item or shipping can be added to it.
- **A new shop access code** needs at least 6 characters.
- Some roles see less: order amounts, invoices and receipts need Payments at Read, and customer links for
  quotes and design approvals need Edit.

**New:**

- **Optional nightly backup of uploaded files**, with a checked restore and an optional clean-up of old
  copies. Off until you set it up.
- **Backup check:** a daily job on GitHub that fails when the nightly backup is missing or too old, and
  reports how much is stored. It runs only where nightly backups are on. Copies made with the Deploy
  button need its workflow file added once.
- **Stock set aside for an order can be released**, and a full refund frees it.
- **Thread charts** import from ELD `.tdb` files.
- **Orders board:** Next and Previous when there are more open orders than fit, and Shop and Due look
  through all of them.
- **Setup status** marks a bot check that blocks checkout as required.

**Faster and lighter:**

- The Orders page, the board, Customers and dated reports read much less from the database.
- Checkout, orders and the shop pages stay under 50 database queries a request.

**Fixed:**

- **Money:** refunds, cancelled lines, gift cards, failed payouts and closed months are booked properly, and
  monthly QuickBooks files add up. Reconcile works across months.
- **Edit items** shows the price the server will charge, and a refund starts at what was paid too much.
- **Local sale, quotes and Edit items** include the shipping surcharge in the prices shown.
- **Blanks and suppliers:** part shipments, prices per case, stock promised twice, and orders changed after
  their blanks were bought.
- **Email:** campaigns don't miss anyone or send twice, the downloads email is tried again if it didn't
  go, and pay-on-delivery customers are no longer told their order waits for payment.
- **Backups made earlier can be restored** with the script in this version, including ones with very long rows.
- **Update now and setup** check they have the right database and never take an address another Worker uses.
- **Phones:** shop pages no longer scroll sideways, and Edit items shows as cards.
- **Sign-in, design approvals and shop codes** count tries more carefully.
- Text on a shop's color is always readable, forms name the boxes you missed, and pages work better with a
  keyboard or screen reader.
