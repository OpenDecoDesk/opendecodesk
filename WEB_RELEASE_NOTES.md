# OpenDecoDesk web 2027.01.01.01

What's new since 2026.12.30.01.

## Before updating

1. Back up the web database and files.
2. If you use Website connection, finish or cancel any migration in progress. Then update desktop first and web second.
   Update both before you start a new connection.
3. This release adds migrations **0149**, **0150**, **0151** and **0153**. **Update now** and the Deploy button apply them
   for you. If you deploy by hand, apply pending migrations before the new code. With a long order or customer history,
   allow extra time while the new indexes are built.

**If you run the backup scripts or your own copies of the workflows,** two things need doing by hand:

- Uploading a backup now needs a `CLOUDFLARE_API_TOKEN` that can also read the backup bucket's domain settings. The script
  won't upload to a bucket it can't confirm is private.
- Automatic cleanup of old backups waits until you have recorded a restore test. Update your copies of the workflows too.
  See [Owner status and restore drills](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/file-retention.md#owner-status-and-restore-drills).

## Shop and checkout

- **Prices:** the "from" price now includes personalization and design extras as soon as they are ticked, before a size
  is chosen.
- **Checkout remembers details** and payment instructions for up to 30 minutes in the same tab. Discounts are checked
  again, and gift card and verification numbers are never kept.
- Payment choices and discount codes are checked against what is in the cart before an order is placed.
- **Confirmation pages** give the order number and how to contact the shop, and no longer promise an email that might not
  arrive. Repeated automatic receipts to one address are limited. Every order is still saved, and staff can resend.
- **United Kingdom (USD):** choose it in Region for postcode checks, pickup, flat-fee delivery and A4 invoices. Amounts
  stay in US dollars. It has no VAT returns, carrier rates or labels.

## Orders and production

- **Design approval follows the newest proof.** An older link can no longer approve a design that has been replaced.
- Orders includes older open orders by default, so unfinished work isn't hidden by the dates.
- **Unpaid orders holding a discount code** for a long time are listed for you to review and void.
- **Branch jobs** (Production → Branch jobs): a read-only list of a shop's unfinished jobs for the staff you assign. It
  shows no prices or customer contacts.
- Quotes say whether the email was accepted, failed, or only a link was made.

## Customers and books

- **Customers** opens a page at a time and finds people by the start of a name, company, email or phone number, which
  stays quick with a very long list.
- **Accountant files** download in parts, with progress and retry. The QuickBooks page warns when an export overlaps one
  you already made.
- Expense imports look for duplicates across all your expenses, and Deposits shows pending payments for each payment
  method.

## Setup, backups and security

- Setup shows three separate checks: **Preview**, **Ready to sell** and **Recoverable**. Recoverable needs backup
  monitoring, which is optional and off until you configure it.
- **A restored website stays closed until you review it.** Restoring signs everyone out, turns off staff accounts and
  stops syncing until an owner is approved again. Read
  [Review web access before reopening](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#review-web-access-before-reopening)
  before you need it.
- You can require a fresh two-step code before a computer is approved or replaced (`HYBRID_DEVICE_2FA`).

## Website connection

- **Large histories:** the site estimates the work first and stops, with sales still open, if the move looks too big for
  Cloudflare's Free plan. A long transfer can carry on the next day.
- Older payments with no account are grouped by method, and you choose where each group goes.
- Archived records, customer follow-ups and closed-month questions are kept in lists you can work through and download.
- Only the newest design proof on an order can block pairing or ask for a follow-up. Test orders don't count. The
  read-only check in the guide follows the same rule.
- Invoice terms are protected after pairing, and an invoice changed earlier can be reviewed and corrected.

Website connection remains experimental. Try it on disposable copies first. It hasn't been measured on a hosted
Cloudflare Free site or with live Stripe payments. Connecting covers every shop and has no automatic undo.

## Faster with a long history

The Orders board, Home, pricing reports, the audit log, stock, discount codes and email campaigns read much less of the
database. Image cleanup spreads its work over several days to stay within a daily limit.

[Website connection guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Website recovery](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/website-recovery.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
