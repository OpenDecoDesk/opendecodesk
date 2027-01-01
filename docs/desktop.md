# The desktop version

To receive online sales in a separate desktop workspace, see [Website connection](hybrid.md).

The back office as a program on one computer, for a shop that doesn't sell online: no Cloudflare
account, no domain, no web shop. Email is optional, from your own mailbox ([Email](#email)). You download it, open it, and it asks for your
name, email and a password, then your business's details. After that you have orders entered by
hand, production, inventory and cost of goods, and the books.

**Status: early.** The code is the same as a cloud install's, and the desktop parts have been run on
Linux in testing (the program itself, a first start, backups, restoring one, getting back in after
being locked out). The Windows and Mac downloads are built by GitHub Actions
(`.github/workflows/desktop.yml`). Two of them have been run:

- **Mac, Apple silicon** (`mac-arm64`), on a real Mac: it opens, starts a new data folder, and
  restored a backup made by a copy run from the source.
- **Windows** (`windows-x64.zip`), on Windows 11 for ARM in Parallels on an Apple-silicon Mac,
  where Windows runs the x64 program through its own emulation: it opens and works.

Not yet run: Windows on an ordinary (Intel or AMD) PC, and the Intel Mac download (`mac-x64`).
Keep backups.

## What it is

The same Worker (`src/worker.js`) and the same pages (`public/`), run by
Miniflare, Cloudflare's own local runtime (the one `wrangler dev` uses), inside an Electron
window.
The database is SQLite and the files (pictures, receipts, design files) are kept on disk, both in
your user folder. Nothing is sent anywhere, unless you set up [email](#email), add a Shippo key for
carrier shipping ([Shipping](#shipping)) or turn on [supplier connections](#supplier-connections).
The one exception is the update check: an installed release asks GitHub for the project's latest
release when it opens, sending nothing about you or your data (**Updating** under [Getting it](#getting-it),
which also says how to turn it off).

| | Cloud install | Desktop version |
|---|---|---|
| Storefront (shops online) | optional | **off** (locked) |
| Email: order emails, invoices, the morning roll-up | Cloudflare or Resend | optional, from your own mailbox (SMTP) |
| Email with a link to a page: payment links, invoices to pay online | yes | **none** (no pages on the web) |
| Design approval: a proof emailed to the customer | they answer on a page | optional, with email: the pictures attached, they reply, you mark it approved |
| Card payments (Stripe) | optional | **none**: payments are recorded by hand |
| Shipping an order: address, carrier, charge, tracking number | yes | yes, typed in (Local sale → Ship this order) |
| Carrier rates, buying labels, tracking checks (Shippo) | optional | optional, with a Shippo key and the internet |
| Orders entered by hand (Local sale), production, inventory, cost of goods | yes | yes |
| Orders from Etsy, Shopify or a sheet (Orders → Import orders…, from the store's CSV export) | yes | yes |
| Expenses, accounts, reconciling, closing months, the accountant export | yes | yes |
| Pictures, receipts, design files | R2 buckets | ordinary files in the data folder |
| Several people signing in | yes | yes, on that one computer |
| Supplier files (CSV, PDF invoices, product files) | yes | yes |
| A supplier's live connection (PromoStandards), ordering from it, its shipment notices | yes | optional, once turned on (needs the internet) |
| Sending designs to machines | the send-agent | the send-agent on the same computer; no relay from a phone |

There is **one default shop**, "My shop", made on the first start; rename it under Manage catalog →
Edit. You can add more shops (to keep a team's or a school's orders apart, say). They're only for
grouping orders and products. There are no shop pages, and nothing is published.

### How the code knows

`desktop/server.js` runs the Worker with `EDITION=desktop` ([configuration.md](configuration.md)).
With it:

- `localhost` is the admin panel and no other name is anything (`functions/_lib/hostConfig.js`),
  so a web page that points a name of its own at this computer gets nothing.
- The storefront is saved off at every start and can't be turned on, and so are carrier shipping
  while the program has no Shippo key and design approval while email isn't set up
  (`functions/_lib/desktop.js`, `desktopLockedFeatures` in `hostConfig.js`, `updateFeatures` in
  `functions/api/orders.js`).
- Actions that need the internet are refused (`DESKTOP_REFUSED_ACTIONS` in `orders.js`), and the
  admin leaves out their pages and buttons. Supplier connections (`DESKTOP_SUPPLIER_ACTIONS`) are
  refused only until the owner turns them on, which sets `DESKTOP_SUPPLIERS=on`, and email
  (`DESKTOP_EMAIL_ACTIONS`) until the owner sets up a mailbox, which sets `DESKTOP_EMAIL=on`.
- Global settings → Setup status lists only the business profile, sales tax and time zone.

A cloud install never sets `EDITION`, so none of this changes it.

## Getting it

From the project's **Releases** page on GitHub (the website's download buttons point at the latest
one): `OpenDecoDesk-Windows.zip`,
`OpenDecoDesk-macOS-AppleSilicon.zip` or `OpenDecoDesk-macOS-Intel.zip`. Every build is also
under its **Desktop builds** workflow run → Artifacts, named with its version, as below. A release also has
`SHA256SUMS.txt`: compare a download with its line there (`shasum -a 256 <file>` on a Mac,
`certutil -hashfile <file> SHA256` on Windows) to know it is the file that was released.

**The version** is the date of the release and that day's build number, `YYYY.MM.DD.NN`
(`2026.11.01.01`, and `2026.11.01.02` for a second release that day; the date is UTC). The window's
title bar shows it (*OpenDecoDesk 2026.11.01.01*), and so does a small line above your business's
name at the top of the admin. A copy run from the source, or a build that wasn't a release, says
`dev`. In the file names below it is in the form npm needs (see [A release](#a-release)).

- **Windows**: `OpenDecoDesk-<version>-windows-x64.zip`. No installer: unzip it to a folder of its
  own on the computer's own disk (say `C:\Users\<you>\OpenDecoDesk`, not inside the zip) and run
  `OpenDecoDesk.exe` from there; pin it to Start or the taskbar if you like. Not a shared or network
  folder: Windows won't let the program open its window from one, so it says so and closes. In
  Parallels, Windows' Desktop, Documents and Downloads are often the Mac's own folders, shared that
  way (`\\Mac\Home\…`, or a drive letter); the home folder itself isn't. Windows warns about an unknown publisher the first time.
  Choose *More info → Run anyway*. (Earlier builds were one self-unpacking `.exe`, which unpacked
  itself into a temporary folder on every start; antivirus can remove files from that folder, and
  then the program can't start.)
- **Mac**: `OpenDecoDesk-<version>-mac-arm64.zip` (Apple silicon) or `-mac-x64.zip` (Intel).
  Unzip and move OpenDecoDesk to Applications. The first time, macOS refuses to open it because it
  isn't from an identified developer. Open *System Settings → Privacy & Security*, and choose
  *Open Anyway* next to the message about OpenDecoDesk.

The warnings go away once the builds are signed (an Apple Developer ID and a Windows code-signing
certificate, both paid). Signing can be added to the workflow later without changing the program.

**Updating.** When the installed program opens it asks GitHub for the project's latest release;
that is the only thing it sends, and nothing is downloaded yet. If there is a newer one, a **Click
Here to Update to …** button appears under the admin's menu, and **Help → Check for updates…** asks
again at any time. With logins on, an Admin has to be signed in to install it. The download is used
only if its size and SHA-256 match what GitHub lists for the release. Then the program closes and
opens as the new version:

- **Mac**: the new app takes the place of the one running. If that one can't be changed (it was
  never moved out of Downloads, or you can't write to its folder), the new one is saved in
  Downloads instead and you are shown where.
- **Windows**: once the program has closed, a short PowerShell script moves the new files into the
  program's folder and starts it. If a file can't be moved, the old version is put back and started,
  the log says why, and a message says the update couldn't be installed. If Windows doesn't let the
  script start at all (antivirus or a company policy can block it), the program notices within a few
  seconds, stays open as it was, and says so. This only happens in a folder of the program's own: if the folder also holds
  other things (it was unpacked onto the Desktop, say), or can't be written (Program Files), the new
  version is saved in Downloads instead and you are shown where.

Antivirus software may be blocking a failed update. Keep protection on. If you see a security
warning, stop until you can confirm the file is safe. Otherwise, close other copies of OpenDecoDesk and retry, or download
the update from the project's Releases page on GitHub.

**Help → Check for updates when OpenDecoDesk opens** turns the question at start-up off (it is on
unless you untick it, and kept in `updates.json` in the data folder); **Help → Check for updates…**
still asks whenever you choose it. A copy run from the source, or a build that isn't a release, doesn't check. Releases older than the
button are updated by downloading, as below.

**A newer download** uses the same data folder ([Where your data is](#where-your-data-is)), so
nothing needs moving. On a Mac, an unsigned copy can be asked by macOS whether it may use the
"OpenDecoDesk Safe Storage" item in the keychain, where the program's secrets are encrypted: choose
**Always Allow**. If it can't read them, the program says so and offers to reset sign-in (your data
is kept; you set up your account again).

**Coming from a copy run from the source** with `--data-dir=<folder>` (see
[Running it from the source](#running-it-from-the-source-and-building-it)): the download starts a
new, empty data folder of its own. To bring the earlier data in, choose **File → Restore a backup…**
in the download and pick that folder's `state` folder (the one with `d1` in it). You then set up
your account again, as the sign-in secret stays with the other copy, and re-enter what Global
settings → Features keeps in the program rather than the database: the Shippo key, the mailbox and
supplier connections (and each vendor's login). To keep your passwords and the vendors' logins, make
the copy with **File → Back up…** in the earlier program instead, and use its
[recovery key](#the-recovery-key).

## The first start

1. **Finish setting up**: your name, an email (you sign in with it) and a password of at least 12
   characters. You are then asked to sign in with them. Or tick **No login required**: there is no
   password to choose, and the program opens signed in as you from then on (see
   [No login required](#no-login-required)).
2. **The setup questions** open by themselves: your business, what you make, how you take payment
   and your sales tax (leave it at 0 if you don't collect any), then Apply. Everything they set can be
   changed later in **Global settings**.
3. Add products under Manage catalog (or Shop setup, which builds them from blanks), then take
   orders with **+ Local sale** on the Orders page.

## Features: what's on, and what each needs

**Settings → Global settings, email and shipping…** opens Global settings. Its **Features** list has
a box per part of the program: Production, Bookkeeping, Shipping, Email (with Design approval under
it) and Supplier connections. Ticking one opens its panel right under it, with what it needs;
every field in an open panel is required (marked `*`). **Save global settings** checks every open
panel first and saves nothing until they're complete; it names what's missing and outlines it, or
you untick the feature. Unticking closes the panel and keeps what's in it for next time.

Saving hands the program its part (the Shippo key, the mailbox, supplier connections) all at once:
it signs in to a new mailbox first, then restarts for a moment and the page reloads.

## Email

Off until you set it up; then the program sends from your own mailbox, as if you had sent the
emails yourself: order received, payment confirmed, shipped (with the tracking link), cancelled,
invoices, design proofs, and your morning roll-up. It needs the internet.

1. Global settings → Features: tick **Email**. Choose your mailbox (Gmail or Google Workspace,
   iCloud Mail, Fastmail, Zoho Mail, or another provider) and type its address and password. Gmail,
   iCloud and Fastmail want an **app password**, made in the account's security settings, not your
   normal one. For another provider (your web host's mail, say), open *Server settings* and type its
   outgoing (SMTP) server, port and security from its help pages.
2. **Save global settings**. The program signs in to the server first: a wrong password or server
   is reported then, and nothing is saved.
3. **Send a test email** in the Email panel (or Settings → Communications) shows what your mail server
   answered.

The password is kept with the program's other secrets in `desktop.json` (encrypted where the system
has a keychain), never in the database, and the Worker never sees it: it hands each message to the
program (`desktop/mailer.js`), which sends it over an encrypted connection (SSL/TLS, or STARTTLS;
never unencrypted). Gmail, iCloud and most others put a copy in the mailbox's Sent folder; for one
that doesn't, set a Receipts inbox under Business profile to get a copy of everything.

What's different from a cloud install:

- **Invoices are the email itself**: the order, what's owed, and how to pay from your Business
  profile (Venmo, with a link for the amount; Zelle; a check by mail), with the same invoice
  attached as a PDF (Letter paper in the US, A4 elsewhere). There's no page to pay on, so no
  "View & pay" button and no choosing delivery. The program makes the PDF itself with the window's
  own printing, from a page that runs nothing and loads nothing; if it ever can't, the email goes
  without it and the log says so.
- **The morning roll-up** goes out at the first check on or after 6 AM while the program is open
  (a minute after it opens, then every two hours), once a day. If it can't be sent (no internet, say), the next
  checks that day try again, up to 3 times in all. On a day the program isn't opened,
  there is none; the next one covers everything since.
  Communications (back once Email is turned on) has the settings for it: the roll-up on or off, the "nothing new" email,
  what it lists, and emails right away.
- **Design proofs are answered by reply** ([below](#design-approval)).
- Payment links and anything else that sends the customer to a page are still not in the desktop
  version.
- Microsoft 365 and Outlook.com mailboxes need "Sign in with Microsoft", which isn't supported yet.
- Gmail sends at most about 500 emails a day (Google Workspace 2,000).

Unticking **Email** (and saving) sends nothing more and switches Design approval off; the mailbox
and its password are kept for when you tick it again.

### Invoices on paper

Every order (not voided) has **Save invoice PDF…** on the Orders screen, with or without email: the
same PDF, saved where you choose, to print or send yourself. A paid order's says *Paid in full*.

### Design approval

**Design approval** sits under Email in Global settings → Features, and can be ticked once Email
is. Then, as on a
cloud install, orders with free-form personalization wait for the customer's approval before they
are made, and the Orders screen has **✉ Send verification** for the selected orders.

The customer can't open a page on this computer, so the proof works by email:

1. Select the orders, choose **✉ Send verification**, write the message and upload the pictures (at
   most 15 MB in all). They are attached to the email and shown in it.
2. The email asks the customer to reply: "approved", or what to change. Their reply comes to your
   mailbox (or the owner's inbox under Business profile).
3. When they approve, mark the order **Design approved** (its stage list, or **→ Design approved**
   for the selected orders). That also records the approval on the proof, which the order shows as
   *Approved* instead of *Awaiting reply*. For changes, send a new proof.

Pictures linked from another website (an https:// address) stay links in the email.

## Shipping

**By hand, offline.** In **+ Local sale**, tick **Ship this order**: the address, the carrier (USPS,
UPS, FedEx or other) and service, and the shipping charge. The charge is added to what the customer
pays (shipping isn't taxed), and the address decides the sales tax as on any order. Once it's sent,
select the order and use **Add tracking**: the tracking number links to the carrier's own page
(USPS, UPS or FedEx, from the carrier on the order), which opens in your browser. Mark it shipped
and delivered from the order's stage list. Mailing labels and packing slips print as always.

**With a Shippo key (optional).** Shippo is a shipping service that buys postage from the carriers.
With a key from your Shippo account, the program can get carrier rates, buy and print labels, and
follow tracking. This needs the internet, and labels are paid to Shippo.

1. Global settings → Features: tick **Shipping**. Its panel asks for the **Shippo key** (the API
   token from Shippo: its Settings → API) and the **Ship-from address**, every field of it, the
   sender printed on each label. **Save global settings**. Nothing is saved while the key or any
   of the address is missing. Region's country must be the US: carrier rates and labels are
   US-only, as on a cloud install. The key is kept with the program's other secrets in
   `desktop.json`, encrypted where the system has a keychain, and never in the database or shown
   again.
3. For a shop to offer it, add **Shipping** to the shop under Manage catalog → the shop's
   **Edit** → Delivery & pickup.
4. An order with an address then has a **Ship** button: it gets the rates and buys the label.

Tracking is checked a minute after the program opens and every two hours while it stays open
(there is no server running in between). Orders the carrier has picked up are marked shipped, and
delivered ones delivered. **Check tracking now** on the Orders page does it at once. With Email on,
the customer gets the "your order has shipped" email.

**Remove key** in the Shipping panel (with Shipping unticked) puts shipping back to by hand. Labels
already bought stay on their orders.

## Supplier connections

Importing a supplier's files always works: S&S or SanMar product files, CSV, and vendor PDF
invoices (Blanks → Import from PDF). Product photos that a file only links to aren't copied in
unless supplier connections are on. Import from PDF uses its layout reader only: **Read with AI**
(a Workers AI model, on Cloudflare) isn't in the desktop version, so a PDF the reader isn't sure of
is shown with why, to check against the PDF before saving.

**Vendor integrations** go further: a supplier's live product data and prices (PromoStandards),
ordering blanks from it from Blanks to order, and its shipment notices. They need the internet,
so they are off until you turn them on: Global settings → Features, tick **Supplier connections**
and **Save global settings**. The program restarts for a moment, and the panel then lists your
vendors, with **+ Connect a vendor** to add each supplier's login as on a cloud install (there is no
separate Vendor integrations page in the desktop version). The logins are saved in the database,
encrypted with a key only this program holds (`desktop.json`).

While the program is open, suppliers' shipment notices are checked a minute after it opens and
every two hours. Unticking Supplier connections stops anything going to your suppliers. Saved connections and orders already placed are kept for when
it's turned back on.

## Where your data is

| | |
|---|---|
| Windows | `%APPDATA%\OpenDecoDesk` |
| Mac | `~/Library/Application Support/OpenDecoDesk` |
| Linux | `~/.config/OpenDecoDesk` |

**File → Open the data folder** opens it (an Admin signed in, or No login required on: see below).
Inside:

- `state/files/`: pictures (`images/`), receipts (`receipts/`) and design files (`designs/`) as
  ordinary files, under the names the program gave them. A hidden `.meta/` folder beside them keeps
  each one's type, original name and upload time. The Worker uses them as its R2 buckets
  (`desktop/files.js`, `desktop/r2-files-binding.mjs`); they don't depend on Miniflare.
- `state/d1/`: the database, a SQLite file any SQLite tool can open.
- `state/do/`: the send-agent's mailbox.
- `desktop.json`: the port, the secrets the program signs links and passwords with (and the Shippo
  key and mailbox password, if set), the mailbox's server settings, and the last database update
  applied. `desktop-copy.json` is a second copy of it, used when the first is missing or damaged. The
  program then says so, and when that copy was written: an older version of the program doesn't keep it,
  so a Shippo key, mailbox or recovery key changed with one since then may be out of date.
- `logs/opendecodesk.log`: what the program and the Worker printed, each line with its time.
  **Help → Open the log** opens it. Send it along when reporting a problem. It never holds
  passwords or keys. For email it has each subject and the mail server's answer, not addresses. At 5 MB it becomes `opendecodesk.log.1` and a new one starts.
- `backups/` and `electron/` (the window's own storage).

Earlier test versions kept the files in Miniflare's own storage (`state/r2/`). The first start of
this version copies them into `state/files/` and moves the old folder to `backups/` for you to
delete once you're happy.

The installed app protects both settings files with your computer's keychain.
If the keychain cannot be used on first setup, choose a separate local settings passphrase
of at least 16 characters. Keep it in a password manager. Enter it on each launch until
the keychain is available again. The app then moves both settings copies into keychain
protection. **No login required** is disabled while using the passphrase.
If existing settings already depend on a locked keychain, unlock it and restart the program.
The settings passphrase cannot replace the backup recovery key. The database and files themselves are not encrypted. Your password keeps people out of
the program, but anyone who can read your user folder can read the files. Use the computer's own
account password and disk encryption (BitLocker, FileVault) for that.

If neither file can be used (both damaged, or a second copy that doesn't go with this data) and there is
data, the program doesn't open: with new secrets nobody's password would work. It says so and changes
nothing. Put an earlier `desktop.json` back in the data folder, from a backup of the computer (Time
Machine, File History), and open it again. Without one, choose **Reset sign-in and open**: every order,
book and file stays, and you set up your account again. Check the Shippo key, the mailbox and suppliers'
logins afterwards: they may be gone or out of date. Backups made before that then need their [recovery key](#the-recovery-key).

The program keeps its data out of its own folder, so replacing the program with a newer download
keeps everything.

## Backups

There is no cloud copy. **File → Back up…** asks for a private folder outside the data folder and
copies everything into `OpenDecoDesk backup <date and time>` there: the database, pictures, receipts
and design files. The program closes the database for the few seconds this takes. If the copy
can't finish (the disk is full, the drive was pulled out), it says the backup was not made and
leaves no folder behind: a folder with that name is always a whole backup.

It reminds you: once your last backup is a week old, or a day after you first used the program with
no backup yet, a note under the menu says so, with **Back up now**. **Later** hides it until the
program is next opened.

**File → Restore a backup…** puts one back. What was there is moved to `backups/before-restore-…`
in the data folder, not deleted. You sign in with the password that was in use when the backup was
made (see "After a restore" below).

Before anything is moved, the program checks the copy: that the database is the one that was backed
up, that it opens and has no errors, and that it isn't from a newer version of the program (update
this one first). If something is wrong, it says what, and nothing is changed. If the program then
can't start on the restored data, it puts your data back as it was, says so, and keeps the copy it
couldn't use as `backups/failed-restore-…`. If the computer goes off part-way, the program puts your
data back the next time it opens, and says so.

### The recovery key

Your passwords are protected with secrets that only this computer can read. To open a backup on
**another computer** (a new one, or after this one is lost), you need your **recovery key**: 25
letters and digits, the same for every backup until the program gets another key.

- The program shows it after your first backup, and any time from **File → Recovery key…** (an Admin
  must be signed in, as for a backup): save it as a PDF, print it, or copy it into a password manager.
- On the other computer, choose **File → Restore a backup…**. It asks for the key, and you then sign in
  with your usual password. Vendor logins come back too. The Shippo key, the mailbox and No login
  required don't: set them again in Global settings.
- If you changed your recovery key, use the old key to open an older encrypted backup.
  New backups still use the latest key saved here for that data. If this computer has never
  saved a key for that data, it uses the key you entered. Keep each key for its own backups.
  Check **File → Recovery key…** after restoring to see which key protects new backups.
- **New key…**, in the same window as the key, makes another one, for when somebody has the key who
  shouldn't. Backups made from then on need the new key. The ones already made keep the old one, so
  whoever has that key and one of those backups can still open it.
- **Keep the key apart from the backups.** Without it, nobody can sign in to a backup on another
  computer, and we can't get it back for you. Anyone who has a backup, the key and a password can sign
  in to its data.
- **Backups made before the program had a recovery key** open only on the computer they were made on.
  Make a new one.
- If `recovery.json` in a backup is damaged, the program refuses that backup and says what you can do.

The sign-in secrets are locked with the key (AES-256-GCM).
New manual and daily backups encrypt the database and all files with AES-256-GCM using a
key derived with scrypt. The encrypted inventory in `recovery.json` records file names, lengths
and SHA-256 digests. Keep the entire directory. The app verifies every file before publishing
a backup and before replacing live data during restore. The folder date, number of files and
their lengths remain visible. Someone with the recovery key and backup can read all the data.

Older copies and internal rollback folders in the data directory contain readable business
data. The restore window warns you when the complete attachment history cannot be proved.
Use disk encryption and private storage. Make an encrypted backup before moving data off the
computer. Test it on a spare computer offline with the key. Keep that copy disconnected until
you have checked the latest sync receipts.

If you lose a copy, rotate the recovery key and make a fresh backup. If the old key or device
might also be lost, retire the paired device on the website before reconnecting a replacement.
Rotate supplier credentials and review access. Changing the key cannot erase existing copies.

A newer version of the program updates the database on its first start (the same migrations as a
cloud install, `desktop/migrate.js`), and copies it to `backups/before-update-…` first. Each of
these is a whole copy of your data (the database and every stored file), so only the newest three
are kept: older ones are deleted once an update has gone through. If an update fails, the program tries
it again each time it opens, without another copy while the data is as the last try left it. If you use
the version before in between, the data is copied again at the next try. The copy from before the first
try is then kept too, with `-first` after its name, and neither is deleted before the update has gone
through. Of one update only those two stay, however often it is tried or cut off: once a newer copy is
whole, the one before it goes. Copies made before a restore, and your own backups, are never deleted by
the program.

**An older version of the program** doesn't open data that a newer one has updated: it says so, and
changes nothing. Install the newest version and open it again. To go back to an earlier backup instead,
close the program, rename the folder `state` in the data folder (to keep it), copy the backup there and
name the copy `state`. The newest `backups/before-update-…` is the data from just before the last update.

## No login required

The program can open signed in as one admin, with no password asked. Choose it at **Finish setting
up**, or later in **Global settings → Sign-in on this computer** (as that admin, with your current
password). Behind the scenes you are still an admin user with a password. The program keeps that
password in `desktop.json`, encrypted with the computer's keychain like its other secrets, and uses
it to sign in each time it opens. Neither the password nor the session reaches the page.

- Anyone who can use your computer account can open the program and everything in it. The computer's
  own sign-in is the only barrier. Use a separate account, lock the screen when you step away,
  and encrypt the drives holding your shop data and backups.
- Two-step sign-in can't be used with it: the program can't type the code.
- Other users still sign in with their own email and password. Signing out just signs you back in.
- To require a password again, use **Global settings → Sign-in on this computer → Require a
  password** and choose the password you will sign in with from now on.
- If you change that admin's password, the program can't sign in by itself any more: it asks for the
  password, and so do the menu items below. **Require a password** then keeps the password you
  changed to.
- **Help → Locked out? Reset sign-in…** turns it off too.
- **File → Restore a backup…** turns it off as well: the restored data has its own users, so an Admin
  of it signs in, and can turn No login required on again.

## Who can use Back up, Restore, Reset sign-in and the data folder

**File → Back up…** (and the reminder's **Back up now**), **File → Restore a backup…**, **File → Open
the data folder**, **File → Recovery key…** and **Help → Locked out? Reset sign-in…** each reach past the program's roles: a
backup or the data folder holds everything, and a reset or a restore can make whoever uses it the
Admin.

- With **No login required** on, they just run, after their own "are you sure?".
- With logins on, an Admin must be signed in in the program's window (with two-step sign-in, if
  they have it). Signed in as anyone else, or with nobody signed in, the program says "Sign in as an
  Admin first." and does nothing. Locked out of every Admin account? Use **Start fresh** on the
  sign-in screen.

A reset or a restore is written in the audit log, and in the morning roll-up's problems, at the next
start.

## Start fresh

The sign-in screen has **Start fresh…**, for anyone locked out of every Admin account, for handing
the computer on, or for starting again. Anyone at the computer can use it, signed in or not, in
either mode. It offers two choices, and **Cancel** does nothing:

- **Back up and keep my passwords.** A whole backup is made into
  `backups/before-wipe-<date and time>` in the data folder. Only once that copy is complete does it
  remove the data, every user, the saved Shippo key and mailbox, No login required, and the other
  copies in `backups/`. The backups Start fresh made, and the log, are kept. If the backup can't be
  made, nothing is wiped. What stays is the secrets the stored passwords are made with (and the key
  saved supplier logins are encrypted with): they stay in `desktop.json`, encrypted with the
  computer's keychain as before, and the backup has them only locked with your
  [recovery key](#the-recovery-key). So **File → Restore a backup…** of that backup on this computer
  signs in with the passwords it had. The new, empty program gets secrets and a recovery key of its
  own, so its new Admin can't open what was here before. After **Delete everything**, or on another
  computer, the backup needs the recovery key the program had when it was made. On this computer it
  is as good as the old program: anyone who can use your computer account and knows an old
  password can restore it and sign in. Keep it as safe as the computer.
- **Delete everything, no backup.** It asks again, with a box to tick, because it can't be undone.
  Then everything is removed: the data, every backup in `backups/` (Start fresh's too), every user
  and password, and `desktop.json` with every saved secret. The log is kept. A backup you saved
  elsewhere with **File → Back up…** isn't touched. Restoring it here afterwards needs the recovery
  key it was made with, so save the key first: the program makes itself a new one.

Either way the program then starts as new and asks you to set up your account (the first-run
setup). The last message says where the backup is, if one was made. Copy it off the computer if you
want to keep it.

## After a restore

Email campaigns that were scheduled or sending when the backup was made are paused, because some of their emails may have
gone out since. Open each on the Email campaigns page and press **Go on**, or cancel it
([operations.md](operations.md#email-campaigns)). Other emails can also repeat after a restore, since the program no
longer knows it sent them: the morning roll-up for that day, and a "your order has shipped" email when a tracking check
finds the shipment's first scan again.

Once a backup has been restored, the program never again signs in by itself to set up a new account
(the first-run setup), even if the restored database has no Admin who can sign in. Otherwise a
backup edited to remove the Admins' passwords would hand the program to whoever restored it. If no
Admin in the restored backup can sign in on this computer (you had no recovery key for a backup from
another computer, or for one made before **Reset sign-in** or **Start fresh → Delete everything**), the
sign-in screen says so and points to **Start fresh**. With **No login
required** on, **Help → Locked out? Reset sign-in…** still works and sets the account up again.
**Start fresh** makes the install new again, first-run setup included. (The mark is kept in
`desktop.json`, which isn't part of a backup.)

## Locked out

**Help → Locked out? Reset sign-in…** makes a new secret. Every password and two-step sign-in stops
working, and the program asks for your name, email and a new password again, as on the first start.
Other people then get a new password from you under Settings → Users. Orders, books and settings
are not touched. This is the desktop version of `npm run setup -- --new-passphrase`
([operations.md](operations.md)). With logins on it needs an Admin signed in, so it is for an Admin
who wants everyone's passwords reset. Locked out of every Admin account, use **Start fresh** on the
sign-in screen instead. Anyone who can read your user folder can still read the data itself; the
computer's own sign-in and disk encryption are the barrier against them.

## Running it from the source, and building it

This needs **Node.js 22.12 or newer** (`node -v`). Electron's installer fails on older 22.x
releases with `ERR_REQUIRE_ESM`; after updating Node, delete `desktop/node_modules` and run
`npm install` again.

```bash
cd desktop
npm install        # Electron, Miniflare and electron-builder
npm start          # the program, on the repository's own files
```

`npm start -- --data-dir=<folder>` keeps the data somewhere else (a test folder, say).

Without Electron, `node desktop/server.js <data folder>` runs the same server and prints an address
to open in a browser. The first sign-in then needs the passphrase from `desktop.json` (the program
fills it in itself).

Builds, on the system they're for (Windows builds on Windows, Mac builds on a Mac; the workflow does
both):

```bash
cd desktop
npx electron-builder --win zip --x64          # dist/OpenDecoDesk-<version>-windows-x64.zip
npx electron-builder --mac zip --arm64 --x64  # dist/OpenDecoDesk-<version>-mac-arm64.zip and -mac-x64.zip
```

(`desktop/package.json` has the same two as its `dist:win` and `dist:mac` scripts.) Built this way
the version is `0.0.0` in the file names, and the program says `dev`.

A built program can't be opened up for debugging from outside. The build sets Electron's fuses
(`build.electronFuses` in `desktop/package.json`): it can't be run as plain Node
(`ELECTRON_RUN_AS_NODE`), and it ignores `NODE_OPTIONS` and `--inspect`. `main.js` refuses to start
with Chromium's `--remote-debugging-port` or `--remote-debugging-pipe`, which have no fuse. Run from
the source (`npm start`), all of these still work. To check a build's fuses:
`npx @electron/fuses read --app <path to OpenDecoDesk.app or OpenDecoDesk.exe>`.

The program's icon is the brand mark, as on the website and the Facebook group: a navy tile, the
cream hoop and the orange D. It comes in two drawings: `public/images/icon-large.svg` (64 px and
up, the stitched D) and `public/images/icon.svg` (48 px and under, a solid D; also the admin's
browser-tab icon, the same as the website's favicon, and the mark beside the version in the
desktop admin's header). `desktop/icons/` has it in each system's format (`icon.icns` for the Mac,
`icon.ico` for Windows, `icon.png` for the window). After changing a drawing, run `npx electron icons/make-icons.js` in `desktop/` and commit what it writes. The
same script makes the Stitch Analyzer and Machine Files icons from their own drawings
(`--large=… --small=… --out=…`).

A build carries `src/`, `functions/`, `public/`, `migrations/`, `schema.sql`, `LICENSE` and
`NOTICE` next to the program, and runs them as they are. It has no build step of its own. On
Linux the packaged program is about 440 MB unpacked, nearly all of it Electron (about 280 MB) and
Cloudflare's `workerd` runtime (about 120 MB). The Windows and Mac downloads are compressed, but
their sizes haven't been measured yet.

### A release

Write what's new in `desktop/RELEASE_NOTES.md` (the release's notes) and merge it to `main`. Then,
on GitHub: **Actions → Desktop builds → Run workflow**, on `main`, with **Publish a release**
ticked. Nobody sets the version: the workflow's first job takes today's date (UTC) and the build
after the day's highest `desktop-v<date>.NN` tag, starting at `01` (older tags such as
`desktop-v0.1.1` don't count). It builds all three with that version and publishes the release
`desktop-v<version>`, titled `OpenDecoDesk Desktop <version>`, with the three files named as the
website links to them. Run without the tick, it only builds: the files are under the run's
Artifacts, and the program in them says `dev`. A release can only be made from `main`.

npm and electron-builder need a three-part version, so the build carries it as
year.month.(day × 100 + build): `2026.11.01.01` is `2026.11.101` in `desktop/package.json` and the
build files' names, and it is the Windows file version. The Mac's own version fields (Finder's Get
Info) are `2026.11.01` and `2026.11.0101`, as in the other OpenDecoDesk apps, and the About window
shows `2026.11.01.01`. `desktop/version.js` turns one into the other. The repository's own `desktop/package.json` keeps
`0.0.0`, which the program shows as `dev`; the workflow stamps the real one into its copy before
building.

## Licence

The desktop version is OpenDecoDesk, under the same AGPL-3.0 licence ([LICENSE](../LICENSE)). The
program carries the licence and NOTICE, and **Help → Source code and licence** links to the source.
