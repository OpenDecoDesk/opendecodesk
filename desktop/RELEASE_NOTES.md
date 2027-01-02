OpenDecoDesk keeps orders, production, inventory and the books on your computer. You can run it on its own or pair it with a web shop.

**Back up before updating** with File → Back up…. If you use Website connection, back up the web database and files too. Update desktop first, then web, and update both before you start a new connection.

## Changes since 2027.01.01.01

**Tax packet**

- **Expenses go on the right Schedule C line for their year.** "Other expenses" is line **27b** from tax year 2025 and 27a
  before that; the packet used to say 27a for every year. Interest lines follow their year's form too. Your totals and
  saved categories don't change.
- **Cash or Accrual:** choose yours under Global settings → Bookkeeping → **Tax accounting method**. It decides what goes on
  Schedule C lines 1 and 2, and the packet and the accountant's files name the method. It starts on Accrual, which is how
  the packet has always counted. Years up to your last closed month keep the method they had, unless you tick a box to
  move them.
- The Revenue report's cash view no longer counts a gift card twice, and the packet's 1099-K table puts card refunds in
  your own time zone's months.

Check the method with your accountant before you file. What each one counts is in
[Cash or accrual](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/tax-packet.md#cash-or-accrual).

**Finding and counting stock**

- **Blanks and Count stock open on what was in stock at some point in the year,** including what is at 0 now. You can
  pick this year or last year. It starts on last year during January, to help with a year-end count. **Show all blanks** or
  **Show all sizes** brings back the rest, and an item that isn't listed is never counted or changed.
- Blanks also keeps listing what is set aside for orders, below its reorder point, or newly added.

**Stock recorded once**

- **A number typed while a count is being saved is kept.** Before, it could be lost without a word. The row now says what
  was saved and what wasn't.
- **Pressing again after a lost connection records it once.** This covers receiving blanks, transfer sheets and supplies,
  adjusting supplies, Make for stock, and write-offs. Before, pressing again could double the stock or mix two numbers.
- If you change the number before pressing again on a delivery, the page says what is already on file and asks whether this
  is another delivery.

Press the button again **before reloading the page**, because reloading makes it forget the first press. If you lost a
connection while receiving or counting stock on an earlier version, compare the item's History with what is on the shelf.

Finish or cancel any website migration before updating. The program makes its own copy, then applies database updates 0157,
0158 and 0159 when you open the new version.

## Changes since 2026.12.29.02

- **Home** reuses financial totals from earlier months. When an older order or payment changes, Home recalculates the affected history on the next refresh.
- **Payments** now look up payment status and the date paid for just the order you're working on.
- **Checkout** finds email addresses from merged customer records faster, especially in larger customer lists.

**Backups**

- **New backups are encrypted,** database and files together, both the ones you make and the daily ones. They open with
  your recovery key, so **save it under File → Recovery key… before you rely on them**. Earlier versions of the program
  can't open them. Older backups still restore.
- Every file is checked when a backup is made and again before a restore replaces anything.
- **Restoring an older backup keeps your current recovery key.** A key you had replaced no longer comes back. Keep each
  old key for the backups made with it.
- Daily backups no longer freeze the window while they copy, and can keep just the last seven.
- The program now makes its own copy before every database update, including one that fills in an earlier step.

**Security**

- If the computer's keychain can't be used, the program asks for a settings passphrase at each start instead of leaving
  saved passwords unprotected. If one of its two settings files is damaged, the other is used.

**Orders and books**

- **Design approval follows the newest proof,** and Orders includes older open orders by default.
- **Customers** opens a page at a time and searches by the start of a name, company, email or phone number.
- **Accountant files** download in parts, with progress and retry, and the QuickBooks page warns about overlapping exports.
- Expense imports look for duplicates across all your expenses, and Deposits shows pending payments for each payment method.
- **United Kingdom (USD)** in Region: postcode checks and A4 invoices. Amounts stay in US dollars, with no VAT returns.

**Website connection**

- Only the newest design proof on an order asks for a follow-up. Older payments with no account are grouped by method, and
  you choose where each group goes.
- Customer follow-ups, archived records and closed-month questions are kept in lists you can work through and download.
- A large website is checked before the move. If it looks too big for Cloudflare's Free plan, the move stops with sales
  still open.

Finish or cancel any website migration before updating. The program applies database updates 0149, 0150, 0151, 0153, 0154
and 0156 when you open the new version. With a long history, the first start can take longer.

## Changes since 2026.12.29.01

- **Website connection scrolls as one:** the whole card scrolls under one scroll bar and the window stays still, however
  many parts are open. Before, each long list had a small box of its own, and the page had to be scrolled too.
- When you compare records, the result stands over the differences it found, and both come into view.
- A sync that runs by itself no longer closes a part you are reading.

How connecting and syncing work hasn't changed, and this version works with a web shop on 2026.12.28.02 or later.

## Changes since 2026.12.28.02

- **Website connection can be read:** the words under Settings → Website connection were cream on a white card and could
  hardly be seen. They are now dark.
- **Long lists there scroll in their own box,** with a scroll bar that always shows, so **View details** no longer
  stretches the whole window and **Finish connection** stays below it. When you compare records, the result now stands
  under the list.
- "Loading…" and the messages shown when a page can't load are easier to read.

How connecting and syncing work hasn't changed, and this version works with a web shop on 2026.12.28.02 or later.

## Changes since 2026.12.28.01

- **Website connection** is the new name for Hybrid exchange, under Settings. Moving an existing web shop here now takes
  three steps: **Connect website**, **Approve connection** in the browser, and **Finish connection**. Sales stay open
  until you choose Finish, and reopen by themselves once the records match.
- **Backups are made for you,** on both sides. The website's pictures, receipts and designs are saved here too,
  encrypted with the web password you use to approve. Keep that password: the copy can't be opened without it. Allow
  disk space for them.
- **If something interrupts setup,** reopen the program on the same computer and it carries on. Until the shop is
  switched over, **Restore previous setup** puts this program back as it was.
- **The menu shows the connection,** and new connections sync every five minutes while the program is open.
- Exchanging files by hand is still there, under **Manual file exchange**.

To set up a new connection, update the web shop to 2026.12.28.02 as well. If yours are already connected, they keep
syncing. Finish or cancel a migration before updating either one.

## Changes since 2026.12.27.06

- **Guided migration:** Settings → Hybrid exchange now walks you through moving an existing web shop here. It backs up
  first, practices in a separate copy while the shop stays open, and shows any differences for you to review. Your
  original data stays untouched until you start the real transfer.
- **Restore protection:** after restoring a backup, sync pauses until you review it, and stops if the web and desktop
  histories no longer agree.
- **Daily backups:** choose **Set up daily backups…** and a folder on another drive. Each copy is checked.
- **Sync status** is on the dashboard, and sync also runs at startup, on wake and while minimized.
- **Moving to a new computer:** restore a backup there and choose **Request replacement**.

If you use hybrid exchange, pause scheduled sync, update this program, then update the web shop to 2026.12.28.01, and
resume. Both need the new version, and files made before the update can't be used after it.

## Changes since 2026.12.27.05

- **Hybrid sync:** scheduled sync and **Sync now** failed before reaching the web shop. Both work again. Update this
  program; your schedule and pairing carry over. Enter the web admin address directly, with no redirect or sign-in
  page in front of it.

## Changes since 2026.12.27.04

- **Net 30 from a hybrid web shop:** requests arrive here unpaid for review. Approve or refuse them, and the decision
  returns to the shop with the next return file or sync. Record payment when it arrives.
- **Staged migration:** fixed a readiness and start failure on the web's database, and failed steps now say which one.
- Card payments you recorded by hand before pairing keep their orders paid.

## Changes since 2026.12.27.03

- **Hybrid exchange, staged migration:** an existing web business can now move over, including payment on delivery and
  Net 30 sales, gift cards, ready stock, quotes and design proofs. Preview the readiness report, import each file and
  send back the final return to reopen the web shop. Try it on disposable copies first.
- Gift card requests from the web shop are applied here, under Hybrid exchange.

## Changes since 2026.12.27.02

- **Hybrid exchange:** a web shop with earlier Venmo, Zelle, check or cash payments can now be paired. Those payments
  import once, with their refunds and voids, so don't enter them again. Check the account assignments in the preview.
- When pairing is stopped, it says why, with an example record.

## Changes since 2026.12.27.01

- Pair a web shop without Stripe. New Pay later, Venmo, Zelle and check orders arrive unpaid. Verify deposits, record payments in Orders → Payments and match them in Reconcile. Venmo and Zelle do not confirm deposits automatically.
- Return paid status to the shop by file or automatic sync. Desktop recalculates paid status when a web cancellation reduces the amount due.
- If an older desktop rejects a file containing manual-payment orders, update and retry from the same position. Existing orders keep their original payment ownership.

Hybrid exchange remains experimental. Try it on disposable installations first. Pairing covers every shop and has no automatic undo. Read the [hybrid exchange guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md).

**New since 2026.12.26.01:**

- **Global products:** share a product's details, prices and pictures with all your shops, and keep or hide the
  copies when you stop.
- **Vendor pickup:** set a vendor's pickup fee in Manage vendors. Blanks to order shows it, receiving an order adds
  it once, and it is waived when the order earns free shipping.
- **Hybrid exchange (experimental):** take orders from a web shop into this program, and optionally send production
  and tracking back. Use compatible web and desktop releases. Test with disposable installations first:
  pairing has no undo. Read `docs/hybrid.md` in the repository before you start.

**New since 2026.12.16.01:**

- **Recovery key: your backups now open on another computer.** The program shows a key after your next
  backup, and under **File → Recovery key…**. Save or print it. On a new computer, restore a backup, type
  the key, and sign in with your usual password. Backups made before this release still open only on the
  computer they were made on, so make a new one.
- **A backup is checked before it is restored.** A damaged one, or one from a newer version of the program,
  is refused with your data untouched. If the program can't start on a restored backup, your data is put back,
  also when the restore was cut off partway.
- **The program's local server is closed to other programs** on your computer.
- **Orders:** the Orders page and the Orders board read much less to open and to stay current. A voided order
  is closed: nothing more can be put on it. An unpaid order holds no stock until you set some aside, and Home
  lists orders unpaid for over 7 days so you can void them together.
- **Quotes, local sales and Edit items** show the shipping surcharge in prices, and Edit items shows the
  price an order will be saved with.
- **Books and reports:** refunds, cancellations, voided orders and fees add up, monthly QuickBooks files
  add up to each other, closed months hold, and you can reconcile across months. If you import into
  QuickBooks, read the note at the top of the QuickBooks page first: earlier versions exported orders that
  weren't fully paid as paid.
- **Stock and suppliers:** changed orders buy only the difference, part deliveries leave the rest on order,
  stock promised to one order isn't given to another, and large supplier orders and case prices work.
- **Email:** receipts for payments recorded by hand, campaigns that miss nobody and mail nobody twice, and a
  roll-up that tries again. Campaigns now need the **Business postal address** (Global settings → Business
  profile).
- **Thread charts** can be imported from ELD .tdb files.
- **Who sees money:** amounts, costs and customer links now follow each role's permissions in more places.

**New since 2026.12.06.02:**

- **One Shop picker in the menu bar**, remembered, when you have more than one shop. Pages follow it in
  place of their own Shop dropdowns.
- **Stand-in blanks:** a blank can stand in for general ones, and **Choose garment** records what was
  actually used, showing stock for the chosen color and size.
- **Shipping surcharge** per item (Global settings → Pricing) and a **large order discount**, on local
  sales and quotes.
- **Shipping time per vendor** (Manage vendors).
- A line with nothing to digitize skips that step, and **Use blanks from stock** is the next step when
  an order's blanks are all on the shelf.
- **Scrolling over a number box** no longer changes the number typed in it.
- **Dates** east of UTC: today is no longer treated as a future date. A paid order's **Net 30 hold** now
  ends on newer installs too.
- **Mark made** asks for payment on an order with no blank and no design to wait for.
- Disabled buttons are greyed, report headings name the shop, and smaller fixes.

**New since 2026.12.06.01:**

- **Restoring a backup turns No login required off.** The restored data has its own users, so one of
  its Admins signs in and can turn it on again. Before, the setting carried over, so Reset sign-in
  could be used without signing in.
- **Closed months follow your business's time zone** when an order's dates are changed, a board step
  is undone, finished stock is used, and in a few other places. An order from the evening of the
  last day of a closed month can no longer be moved out of it.
- **Dates typed without a time** count on that day for businesses at UTC+12 and later.
- **A held Net 30 order's PDF** no longer shows a balance due or how to pay, and paying the order in
  full ends the hold.
- **A "right away" email that failed to send** is included in the next roll-up instead of being lost.

**New since 2026.12.01.01:**

- **Update button:** from this release on, when a newer one is out a **Click Here to Update to …**
  button appears under the menu (also **Help → Check for updates…**). It downloads the release, checks
  it, replaces the program and opens it again; your data is not touched. A copy older than
  2026.12.05.01 gets this release by hand.
- **Help → Check for updates when OpenDecoDesk opens:** a tick that turns the check at start-up off (on
  unless you untick it). If an update fails, keep antivirus protection on and check any security
  warning before trying again. On Windows, if the new files can't be moved in, the old version opens again and says so.
- **Start fresh…** on the sign-in screen, for anyone, starts the program over: for handing the
  computer on, or for getting back in when you're locked out of every Admin account. Choose
  **Back up and keep my passwords** (a whole backup in the program's data folder that, restored on
  this computer, signs in with the passwords it had) or **Delete everything, no backup** (asked
  twice, as it can't be undone).
- **Back up, Restore, Reset sign-in and Open the data folder** just run with No login required on.
  With logins on, they need an Admin signed in in the program's window; nobody signed in isn't enough
  any more. There are no Touch ID prompts.
- **Sizes and colors on lines** in the Capacity calendar, the Run order, the order design window and
  the printed job ticket.
- **Money on your business's own days:** reports go by its time zone, not UTC.
- **Supplies:** pieces made for stock use them up, and Blanks to order lists the ones running low.
- **QR cards and sheets** for your shops, to print.
- **Email settings** for what you're told about are together under Communications; the daily roll-up
  can be switched off, and some news can be sent right away.
- Dates that don't exist (30 February) are refused, and a round of security fixes and updated parts.

## Downloads

- **Windows:** `OpenDecoDesk-Windows.zip`. Unzip it to a folder of its own on the computer's own
  disk (say `C:\Users\<you>\OpenDecoDesk`) and run `OpenDecoDesk.exe` from there. There's no
  installer. Not a shared or network folder: the program can't open its window from one. In
  Parallels, Windows' Desktop, Documents and Downloads are often the Mac's own folders. The first
  time, Windows warns about an unknown publisher: choose *More info → Run anyway*.
- **Mac with Apple silicon (M1 or later):** `OpenDecoDesk-macOS-AppleSilicon.zip`.
- **Mac with an Intel processor:** `OpenDecoDesk-macOS-Intel.zip`.

On a Mac, unzip it and move OpenDecoDesk to Applications. The first time, macOS won't open it
because it isn't from an identified developer: open *System Settings → Privacy & Security* and
choose *Open Anyway*. If macOS asks whether OpenDecoDesk may use its keychain item, choose
*Always Allow*.

The downloads aren't signed yet, which is why Windows and macOS warn about them.

## What's in it

- **First start:** set up your account (name, email, password, or No login required), then the
  setup questions. A shop, "My shop", is ready for the orders you enter (Orders → + Local sale).
- **Back office:** production (Run order, digitizing, machines through the send-agent on the same
  computer), blanks and stock, cost of goods, expenses, accounts, reconciling, closing months and
  the accountant export.
- **Optional, each needing the internet** (Global settings → Features: tick one and its panel asks
  for what it needs):
  - **Shipping:** carrier rates, labels and tracking with your Shippo key. Without it, shipping is
    by hand: an order's address, carrier, charge and tracking number.
  - **Email:** from your own mailbox (Gmail, iCloud, Fastmail, Zoho or any SMTP server): order
    emails, invoices with a PDF of the invoice attached, and the morning roll-up.
    - **Design approval:** proofs emailed with the pictures attached, approved by reply.
    - **Email campaigns:** marketing emails to your customers, with discount codes.
  - **Supplier connections:** a supplier's live product data and prices (PromoStandards),
    ordering blanks, and shipment notices.
- **Save invoice PDF…** on any order, to print or send yourself.
- **Your data** is in `%APPDATA%\OpenDecoDesk` (Windows) or
  `~/Library/Application Support/OpenDecoDesk` (Mac), and **File → Open the data folder** opens
  it. A newer version keeps it.
- **Help → Open the log** for reporting a problem. **Help → Locked out? Reset sign-in…** (an Admin
  signed in, or No login required on) resets everyone's password; your data isn't touched. Locked
  out of every Admin account? **Start fresh** on the sign-in screen.

## Not in the desktop version

The web shop itself (see Website connection above to work alongside one), card payments (Stripe), payment links, and anything that sends a customer to a web
page. Import from PDF uses its layout reader only (Read with AI needs Cloudflare). Microsoft 365
and Outlook.com mailboxes aren't supported yet.

## Tested so far

The Mac Apple-silicon download on a real Mac, and the Windows download on Windows 11 for ARM in
Parallels. Not yet run: Windows on an Intel or AMD PC, and the Intel Mac download.

The full guide is in `docs/desktop.md` in the repository.
