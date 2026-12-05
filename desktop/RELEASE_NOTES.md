OpenDecoDesk's back office as a program on one computer, for a shop that doesn't sell online. You
don't need a Cloudflare account, a domain or a web shop. Orders entered by hand, production,
inventory and cost of goods, and the books, with everything kept on your own computer.

**This is an early release.** Make backups (File → Back up…).

**New since 2026.11.27.01** (2026.11.30.01 shipped these too, under the earlier notes):

- **Update button:** from this release on, when a newer one is out a **Click Here to Update to …**
  button appears under the menu (also **Help → Check for updates…**). It downloads the release, checks
  it, replaces the program and opens it again; your data is not touched. Updating *to* this release is
  still a download by hand.
- **Setup questions on first open:** a new install asks about your business, what you make, how you
  take payment and your sales tax, then turns on just the features your shop needs. Run them again
  any time (Settings → Setup questions); every answer can be changed later in Global settings.
- **No login required** (at first setup, or Global settings → Sign-in on this computer): the
  program opens signed in as you, with no password to type. Anyone who can use your computer
  account can then open it. **Start fresh…** on the sign-in screen, for anyone, starts the program
  over: for handing the computer on, or for getting back in when you're locked out of every Admin
  account. Choose **Back up and keep my passwords** (a whole backup in the program's data folder
  that, restored on this computer, signs in with the passwords it had) or
  **Delete everything, no backup** (asked twice, as it can't be undone).
- **Back up, Restore, Reset sign-in and Open the data folder** just run with No login required on.
  With logins on, they need an Admin signed in in the program's window; nobody signed in isn't
  enough any more. There are no Touch ID prompts. After a restore, the program never offers the
  first-run setup again: if no Admin in the backup can sign in on this computer, the sign-in screen
  points to Start fresh.
- **The orders board** (Sales → Orders → Board): every order as a card in its step, dragged from one
  step to the next, with views per role, swim lanes and a limit per step.
- **Shop floor:** a **Capacity calendar** that plans the work in 10-, 15- or 20-minute chunks for
  your people and machines and flags late jobs; printed **job tickets** with a barcode to scan on
  the Run order (one, or every ticked order at once); a **time clock** with time per job;
  **supplies** (backing, needles, ink, film) used up as pieces are made, with reorder levels; and
  machine maintenance by stitch count or run time.
- **Every decoration type** in one Run order: screen print, vinyl, DTG and sublimation beside
  embroidery and DTF.
- **Gift cards:** issue them and take them as payment on a Local sale, with a Gift card liability
  report.
- **Money:** Net 30 terms with a PO number and an **Unpaid POs** report; **Profit per job**;
  **Sales by…** customer, product, shop or decoration; a **QuickBooks export** (Online as CSV, or
  Desktop as .iif) with account mapping; designs sent to an outside digitizer, tracked with their
  cost.
- **Easier to use:** the Orders list is one row per order with its Key dates and what's next, and
  one action button plus the board's ⋯ menu; with orders ticked, one **Move to step ▾** and a
  **More ▾** menu instead of a row of buttons; search on every long list; windows ask before
  throwing away what you typed; the quote editor saves like the other pages; messages read as
  plain sentences.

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

The web shop, card payments (Stripe), payment links, and anything that sends a customer to a web
page. Import from PDF uses its layout reader only (Read with AI needs Cloudflare). Microsoft 365
and Outlook.com mailboxes aren't supported yet.

## Tested so far

The Mac Apple-silicon download on a real Mac, and the Windows download on Windows 11 for ARM in
Parallels. Not yet run: Windows on an Intel or AMD PC, and the Intel Mac download.

The full guide is in `docs/desktop.md` in the repository.
