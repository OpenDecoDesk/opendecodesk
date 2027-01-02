# OpenDecoDesk
Free, open-source shop software for embroidery and garment decoration businesses. Online ordering, order and production tracking, inventory, expenses with receipts, and accountant-ready year-end reports. Use the storefront or just the back office. Runs on your own Cloudflare account (free or $5/mo plan), deployed in a few clicks.

[Website connection guide](docs/hybrid.md) — take orders online and run production and financial reports on desktop, offline or connected. Experimental, for test workspaces.

**Status: pre-release.** Everything specific to one shop is a setting. The installer (`npm run setup`) has
completed **one install on a real Cloudflare account, in its smallest form**: no file storage and
every optional service skipped. Its other paths (R2 buckets, Stripe, Shippo, email, Turnstile, Access,
automatic hostnames) have run only against a simulated `wrangler`. If you try it now you are an early tester: expect rough edges, start with
`npm run setup -- --dry-run`, and keep your own backups.

**Or install with one click** (early): [docs/install-one-click.md](docs/install-one-click.md) says what has
been tested. It has deployed into a brand-new free Cloudflare account and been signed into on its
`workers.dev` address; connecting a domain from the app hasn't been tried on a real account yet.

**Before installing** — You can sign in and preview a shop without Cloudflare R2.
File uploads, nightly backups to R2 and **Update now** need R2. Cloudflare may ask for a
payment method when you enable it. Without R2, export D1 locally before updating by hand.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/OpenDecoDesk/opendecodesk)

## What it is, and who it's for

OpenDecoDesk is for a small business that embroiders or prints garments — for clubs, teams, leagues,
schools, companies — and wants one place to take the orders and run the work, on an account it owns.

- **You sell to groups.** Each group ("shop") gets its own ordering page on its own address
  (`theirname.yourdomain.com`), with its own products, prices, deadline and delivery options. A visitor
  to one shop can't see that any other shop exists.
- **Or you don't sell online at all.** Turn the storefront off and use it as a back office: enter orders
  yourself, track them through production, keep the books.
- **You run it yourself.** It is one Cloudflare Worker with a database and file storage on your own
  Cloudflare account. There is no hosted version and nobody else holds your data.

It is not a general web-shop builder: there is no theme system, one currency (US dollars), English only,
and the tax and shipping features are built around a US business (see [Region](#region)).

## What it does

**Storefront**
- A storefront per shop, each on its own subdomain; a generic page everywhere else.
- Products with per-size or flat prices, colors, pictures, optional personalization, and configurable
  products (a graphic per location, priced in tiers).
- Customers can upload their own design for a product, printed as a transfer or digitized for
  embroidery, with an optional add-on price.
- Checkout by card (Stripe), Venmo, Zelle or check; local pickup, flat-fee delivery options, or carrier
  rates by ZIP (Shippo). Customers you allow can pick Net 30 and pay by invoice, with their PO number.
- Product categories you manage (the shop's sections and what each packs like), and products made
  with no blank.
- Versions of a product — short and long sleeve on one card with a toggle, each with its own sizes,
  prices, colors and blank — and copying products from one shop to another.
- An order deadline per shop, an optional bot check (Cloudflare Turnstile), and emailed confirmations.
- An optional access code per shop: a team or company shop shows nothing — no products, no prices —
  until the visitor types its code.
- Publish per shop: edits stay a draft (with a signed preview link) until that shop is published.
- A guided setup for a new shop — one question per screen, products built from blanks — and a shop bar
  on every catalog screen.

**Orders and production**
- An Orders page per shop, and one across all shops: payments, discounts, refunds, line edits, stages
  from blanks ordered to delivered, packing and mailing labels, shipping labels and tracking.
- Customers: a record for each customer, made from the email on their orders, with their order
  history, what they've spent and what they owe. Search, edit, archive and merge duplicates; pick a
  customer on a local sale; link an order to a customer by hand.
- Local sales and orders entered by hand, up to 5,000 pieces a line and 100 lines for a bulk order;
  payment links and invoices emailed to a customer (the invoice page lets them choose delivery and pay).
- Quotes: build one for a customer from the shop's products, custom lines and one-time fees (setup,
  digitizing, art), with a note and an expiry date, and email it. The customer accepts it or asks for
  changes from a link; an accepted quote becomes an order at the prices quoted, and its invoice can
  go out straight away.
- Quantity breaks: a product can cost less per piece from a number of pieces up ("12+ pieces: $2.00
  off each"), on the shop page, local sales and quotes. A product can also need a minimum number of
  pieces per online order, any sizes together.
- Pickup orders get a Ready for pickup stage and an email telling the customer where to collect it.
- An Orders board: every open order as a card in a column for its step, from not paid through design,
  blanks, the run, packed and shipped to completed. Drag a card to the next step, or right-click it for the
  Orders list's buttons; each role gets its own views (Production opens on what's ready to run, running,
  made and packed), and managers can change the views and give them to roles. Order totals show only to
  roles that see payments, on the board and on the Orders list.
- Orders from another store: **Import orders…** on Orders reads an Etsy "Order Items" file, a Shopify
  orders export or a sheet of your own, matches each item to a product by SKU, and skips orders
  already imported.
- Design approval: email a customer a proof, they approve or ask for changes from a link.
- Embroidery production: threads, hoops, designs and their stitch files, machines, timed runs and a
  run-time report; stitch counts per run and machine maintenance by stitches or run hours.
- Decoration types: Global settings picks which kinds of work the shop does (embroidery, DTF transfer,
  screen print, vinyl / heat transfer, DTG, sublimation) and prices each. One **Run order** page lists
  every kind of work, soonest due first, with quick buttons to show one type and an **Order by** choice;
  each card has its own Start and Mark made. Embroidery can be priced by stitch count, and screen print by
  ink colour, on a quote or in the product form's price helper.
- Shop floor: a printed job ticket per order with Code 128 barcodes, read on the Run order by any USB
  barcode scanner; a capacity calendar of people and machine time, planned in 10-, 15- or 20-minute chunks,
  with each job's planned days and late flags; an optional soonest-ship-date estimate in a shop's cart;
  supplies (backing, bobbins, needles, thread, ink) counted, received at average cost and used up as pieces
  are made; and a time clock whose job time puts labor into profit per job.
- Outside digitizing: record a design sent to a digitizing vendor, when it went and came back, and what it
  cost, on an order or a quote, and the cost can be filed as an expense.
- Customer-supplied garments (contract work): a line on a local sale, a quote or an order can be the
  customer's own garment. It never orders or uses a blank and has no blank cost; its garments are checked
  in by size, with their count and condition, on a printable slip, and the Run order waits for them.
- A morning email to the owner with new orders, payments, deliveries and anything that went wrong.

**Inventory and money**
- Blank garments and transfer sheets: receiving (with landed cost), stock by size and color, write-offs,
  and cost of goods sold worked out as orders are made. Blanks already on the shelf can be used for an
  order in one click, and the Blanks screen shows what's set aside for orders. That screen and the
  stock count open on what you had in stock at some point in the year, with everything else one click away. A transfer sheet can be
  reopened and corrected later (its items, counts and % of the sheet, which set each per-item price), and
  the orders that already used those transfers are re-costed to match. Orders made before stock was
  tracked, or before their product carried a transfer, can have their blanks and transfers taken out
  afterwards, priced as of the day each was made.
- Inventory in three groups: blanks for sale, blanks for testing or shop use, and finished stock —
  pieces made ahead for a shop, which fill its orders automatically once they're paid. The Inventory &
  COGS report and the year-end export show each group, cost of goods by source and write-offs by reason.
- Accounts & money lists every blank and transfer-sheet purchase of the year, with its receipt.
- A "blanks to order" list by supplier, with reorder points and each vendor's free-shipping amount ("Get
  me to free shipping") and brand rules (restricted brands, the supplier's logo approval); CSV import for blanks and products; vendor-invoice PDF import.
- Blanks straight from a vendor: import complete blanks (colors, sizes, prices, photos) from SanMar's or
  S&S's product files, or live through PromoStandards; vendor prices kept apart from the average cost,
  with history and a 30-day reminder to check them; prices by color group (heathers, white); the
  vendor's minimum advertised price (MAP) read from its files and enforced on product prices; ordering
  blanks from a supplier through PromoStandards, with its shipment notices tracked.
- Embroidery files in any format, with previews of Tajima .dst and Barudan .dsb.
- Pricing awareness: under each price, what an item costs (blank, card fee, tax, transfers, supplies) and
  what it leaves, the hourly rate from its run time, and targets that flag products priced too low.
- Products that are embroidered and printed (fixed DTF transfers in the price), and mockups for any
  product, configurable or not.
- Expenses with receipts and tax categories (recurring ones recorded automatically), accounts and transfers, bank-statement import and
  reconciliation, closed months, and a year-end export for an accountant.
- An account viewer: one account's register with a running balance and a receipt on every row. A stock
  purchase shows as one charge, as on the statement, and its paying account can be changed for the whole
  receipt at once.
- Sales tax: a home state and rate, plus any other states you collect in at rates you type, prices
  that include tax or tax added at checkout, exempt shops and exempt customers, and a sales-tax report
  with a return for each state.
- A shop rate: what an hour of production costs, from your expenses, equipment, the pay of each person
  and an optional home office share.
- Fundraising for team, school and club shops: part of every sale goes back to the group — a percent of
  the price or an amount per piece, inside the prices, optionally said on the shop page ("$2.00 of every
  item supports Example Boosters"). A Fundraising report shows what each shop raised, what was paid out
  to the group and what is still owed, and a payout is recorded as an expense.
- Discount codes customers type at checkout: a percent or an amount off the goods, for every shop or
  one, with an optional last day. A code for one person (tied to their email, used once), or one for
  anyone that works a set number of times; codes for a pasted list of emails in one go. A code can have a
  minimum order or make delivery free (or be a free-shipping-only code). One code per order to start;
  a Global setting lets customers use more than one (percent codes add up). Codes also work on the
  order page, the customer's invoice page and quotes. A voided order gives its use back.
- Gift cards, as a payment and not a discount: staff issue them, customers can buy them online (emailed
  to the recipient once paid), and a balance is spent across orders at checkout, on a Local sale, on an
  order or on an invoice. They never expire, can't be cashed out, count as a liability rather than
  revenue, and a refund goes back onto the card.
- Net 30 terms with a PO: staff can put any order on terms, and customers whose record allows it can
  pick it at checkout. Once a PO is accepted the order goes ahead and can be completed while still owed;
  the due date counts from the invoice, the order or its completion (a Global setting), and an Unpaid POs
  report, a Home block and the morning roll-up show what is still owed and what is late.
- Reorder: a button that copies a past order into a new Local sale at today's prices.
- Reports: sales by customer, product, shop or decoration type; profit per job (on the order and as a
  report sorted by margin: revenue less blanks, transfers, decoration, supplies, outside digitizing, card
  fees and postage, with estimates for lines not yet made); and gift card liability month by month (sold,
  spent, outstanding).
- QuickBooks export, for QuickBooks Online (CSV files) or QuickBooks Desktop (an IIF file): sales,
  payments, expenses and deposits, with a screen to map each kind of money to your QuickBooks accounts.

**Running it**
- An admin panel on its own address, with a sign-in for each person, three roles (back office, manager, admin), two-step sign-in that can be required, and an audit log.
- [Feature switches](#feature-switches), so the parts you don't use are out of the way.
- Setup questions ("Get started") that open on a new install: what you make and how you work, in plain
  questions with starting points for common shops, then your business, payments, tax and prices. They
  turn off what you don't use and show every change before saving it; run them again any time from
  Settings → Setup questions.
- Stripe, Shippo and Resend keys, the bot check and file storage set from the admin: each key is checked
  with its service first (the Stripe webhook is made for you) and kept only as a secret on the Worker.

## The desktop version

**Choosing for multiple locations?** Desktop and connected installations use one production
computer. [Branch jobs](docs/branch-jobs.md) provides read-only lists by shop. Separate
warehouse balances, automatic routing and simultaneous offline writers are unsupported.

For a shop that doesn't sell online: the back office as a program on one computer, for Windows and
Mac, with no Cloudflare account, no domain and no web shop. Email is optional, through your own
mailbox (Gmail, iCloud, your web host's mail). It is the same code, run by
Cloudflare's local runtime inside a desktop window, with the database and files in your user
folder. On first start it asks for your account, then opens Global settings for your business's
details; a default shop is there for the orders you enter. Backups, restoring one and getting back
in when locked out are in its menu. Early: see [docs/desktop.md](docs/desktop.md).

## Install with one click

The **Deploy to Cloudflare** button above needs no terminal, Node.js or git: a Cloudflare account and
a free GitHub account. It copies the code into your GitHub account, makes the database, and deploys.
You sign in on the `workers.dev` address it gives with a setup password you choose on Cloudflare's
page, then connect your domain from **Global settings → Your domain** with one Cloudflare key.
Card payments, shipping, email, the bot check and file storage are then set up from the app with that
key (not yet tried on a real account). Newer versions install from the app too, with **Update now** (not
yet tried on a real install). Step by
step, with what has and hasn't been tested: [docs/install-one-click.md](docs/install-one-click.md).

## Requirements

For the command-line installer (the Quickstart below):

- A **Cloudflare account**. R2 (file storage) is optional: without it the installer carries on,
  and product pictures, receipts and design files can't be uploaded until you switch it on.
  Expect R2's checkout to ask for a payment method.
- A **domain whose DNS is on that Cloudflare account**.
- **Node.js 22 or newer** and git, on macOS or Linux (Windows is untried).
- Optional, each with its own account: Stripe (cards), Shippo (US shipping), Resend (email, if you
  don't use Cloudflare's). [docs/accounts-and-keys.md](docs/accounts-and-keys.md) walks through
  creating each account and finding each key.

## Quickstart

Contributors working from a fork should use their fork’s URL in the clone command.

```bash
git clone https://github.com/OpenDecoDesk/opendecodesk.git
cd opendecodesk
npm ci
npx wrangler login
npm run setup -- --dry-run     # see what it would do — changes nothing
npm run setup
```

Then follow the list it prints. The whole process, and the same steps by hand, are in
[docs/setup.md](docs/setup.md).

## What it costs

The software is free. What you pay for is Cloudflare, and whichever of Stripe, Shippo and Resend you use
(each has its own pricing; Stripe and Shippo charge per payment and per label).

- **It has been run on Cloudflare's paid Workers plan.** That is the only setup this code has actually
  been operated on. (The one-line description at the top of this page names the goal — a free or
  low-cost plan — not something that has been confirmed yet.)
- **Cloudflare's own email sending needs the paid Workers plan.** If you are not on it, use Resend for
  email instead ([docs/email.md](docs/email.md)).
- **Expect R2's checkout to ask for a payment method.** On the one account this was looked at,
  on the free Workers plan, the screen showed a free monthly allowance, nothing due up front, and
  charges only beyond the allowance. Cloudflare shows the current terms there before you agree.
  You can install without R2 and add it later.
- **A one-click install has been deployed on a brand-new free account** (no domain, no file
  storage) and signed into, and nothing asked for a card. That is not yet a whole shop run on the
  free plan.
- **Running it on Cloudflare's free plan is being evaluated and is not yet a supported claim.** Parts of
  the code were written with the free plan's limits in mind, but nobody has confirmed a whole install
  works within them. Don't plan a business around it until this section says otherwise.

For what the plans include and cost, see Cloudflare's pricing pages for Workers, D1 and R2 — this
README deliberately doesn't repeat numbers that change.

## Talking to embroidery machines

Sending designs to a machine, listing its files, copying files off it (Machine files → Download, saved as
.DSB, several as a .zip) and finding machines on the network are done by a small
program that runs on a computer in the shop: the
[OpenDecoDesk Machine Agent](https://github.com/OpenDecoDesk/opendecodesk-machine-agent) (the send-agent).
It is a separate project, because machine protocols differ by maker and are kept out of this repository;
its README says how to install it. This code only contains the admin screens and the relay that talk to
it, and the admin links to the agent's install page when it can't reach one. Everything else works
without it.

## Feature switches

Fourteen parts of the site are optional. Each has a switch in the admin under Settings → Global settings →
Features. **All are on by default except Customer-supplied garments and the Time clock**, which start off. Turning one off hides its pages in the admin menu (opening one
of them directly shows a "this feature is turned off" page), and the server refuses its actions. Nothing
is deleted — every table and row stays — so turning it back on brings everything back as it was. Each
change is written to the audit log. The setup questions (Settings → Setup questions) set these
switches from plain answers about how the shop works ([docs/operations.md](docs/operations.md#setup-questions)).

- **Storefront** — customers can browse shops and place orders online. Off: the install is back office
  only. Every shop address and the root domain show a short "Online ordering isn't available here." page
  (with the business name and contact email from the business profile, if set) — no products, no cart —
  and the server refuses a customer's order, card checkout and shipping-rate quote. Nothing in the admin
  is hidden: orders are entered there (Local sale), payment links and design proofs you email still work,
  and Publish, a shop's "ready" box and custom-domain setup keep working for when it is turned back on.
- **Run order and production** — the Run order (and its Start / Mark made on every type of work, not
  only embroidery), and embroidery production: Threads (and needle settings), Hoops, Designs and their
  stitch files, Machines, Machine maintenance, Machine files, digitizing records, Abort reasons, the Run times report and the send-agent relay.
  Off: orders are still moved through their stages by hand on the Orders page — including Mark
  manufactured, which uses up the blanks — no digitizing step or order-design upload is asked for, and the
  catalog health check stops flagging missing designs, hoops and stitch files.
- **Bookkeeping** — Expenses and receipts, Accounts & money (other income, owner money, transfers),
  Reconcile, the Account viewer, and Periods & Export (closing months, the accountant export). Off: the payments ledger on
  orders, the Revenue and Sales Tax reports and Stripe fee tracking stay. No month can be closed or
  reopened, but **months closed earlier stay locked**. Receiving blanks or a transfer sheet no longer asks
  what it was paid from, and can't record an R&D, written-off or personal part (those are an expense or an
  owner draw).
- **Shipping** — carrier shipping through Shippo: rate quotes at checkout, buying and reprinting labels,
  Package sizes, the ship-from address, the tracking checks in the morning roll-up and the "your order has
  shipped" email. Off: a shop's "Shipping" delivery option isn't offered (local pickup and the shop's own
  flat-fee options still are), and an order can still be marked shipped by hand. Carrier shipping also
  needs the country in Region to be `US`; either one being off turns it off. It can only be saved on
  with a Shippo key (`SHIPPO_API_KEY`) and a complete ship-from address (every field): in Global
  settings each feature opens to show what it needs when ticked, and nothing saves until it's there.
- **Design approval** — emailing a customer a design proof to approve, and the "Design approved" stage.
  Off: no order waits for an approval, the stage can't be set, and a link already emailed tells the
  customer that approval isn't available.
- **Digital products** — selling files customers download (digitized designs, PDFs): once the order is
  paid, a download page for the order (straight after paying by card) and an email with the link and the
  files, within a time and download limit (see docs/shops-and-domains.md). Off: digital products can't
  be ordered and their download links don't open.
- **Quotes** — building quotes for customers, emailing them, and the page where a customer accepts one
  or asks for changes (see docs/shops-and-domains.md). Off: the Quotes page is hidden, and a quote link
  already emailed says "Quotes aren't available." Orders made from quotes stay as they are.
- **Discount codes** — codes customers type at checkout, and the Discount codes page (Leads menu) where you make
  them (see docs/operations.md). Off: the page is hidden, the checkout shows no code box, and an order
  sent with a code is refused ("Discount codes aren't available right now."). Orders that already used
  a code keep their discount.
- **Gift cards** — the Gift cards page, selling cards online and paying with one. Off: the page is hidden
  and cards can't be bought, issued or spent (see docs/operations.md). Cards that exist keep their balance.
- **Email campaigns** — marketing emails to your customers, on the Email campaigns page (Leads menu,
  shown once email is set up), and the box at checkout and on a Local sale where customers say yes
  to shop news and discounts (see docs/operations.md). Off: the page and the box are hidden, and nothing
  scheduled is sent.
- **Customer-supplied garments** — contract work: a line on a local sale, a quote or an order marked as
  the customer's own garment, with no blank and no blank cost, and its garments checked in before it is
  run (see docs/shops-and-domains.md). **Off to start.** Off: no line can be marked ("Customer-supplied
  garments are switched off in Global settings"); lines already marked stay as they are.
- **Scheduling and capacity** — the Capacity calendar (people and machine hours by week, every job rounded
  up to 10-, 15- or 20-minute chunks, late jobs flagged), Global settings → Scheduling, and a shop's
  soonest-ship-date line in the cart (see docs/operations.md). Off: the page, the settings and the cart's
  ship date are hidden. Availability already entered is kept.
- **Supplies stock** — the Supplies page (backing, bobbins, needles, thread, ink…) and supplies used up as
  pieces are made (see docs/operations.md). Off: the page is hidden and making a piece no longer counts
  supplies; profit goes back to the products' supplies estimate for new work.
- **Time clock** — clocking in and out, job time from the Run order, Timesheets and labor in Profit per job
  (see docs/operations.md). **Off to start.** Off: no clock button, no job time recorded, and labor isn't
  counted; entries already recorded are kept.

**Inventory is always on.** Stock of blanks and transfers, and cost of goods, are part of making an order
(marking it manufactured uses the blanks), so there is no switch for them in this release.

A change reaches every part of the site within about half a minute (the switches travel with the cached
catalog).

## Region

Set in the admin under Settings → Global settings → Region.

- **Time zone** — an IANA name such as `Europe/London` or `America/Chicago`. It decides the local hour
  the daily roll-up email arrives (`DIGEST_HOUR`, default 6) and the dates and times printed in emails.
  If it isn't set there, the `TIMEZONE` variable is used; if that isn't set either, UTC. The Worker's
  cron runs every hour and only the tick that is the roll-up's local hour does anything.
- **Country** — `US` (the default), `GB` or `OTHER`.
  - `US`: 5-digit ZIP (or ZIP+4), 2-letter state, a check that the ZIP belongs to the state, carrier
    rate quotes by ZIP and shipping labels.
  - `GB` (United Kingdom, USD) checks postcode format and prints A4 invoices. Select
    `Europe/London` separately for UK time. Offer pickup for collections. Every custom delivery
    option asks for a UK address at checkout, even when its fee is zero. Review existing custom
    options before switching. No address lookup, carrier rates or labels are provided.
    Amounts remain in USD across orders, payments, refunds and exports. This setting does
    not provide GBP accounting, VAT returns or UK tax forms.
  - `OTHER`: postal code and state / region are free text (trimmed and length-capped, not checked
    against each other), on the storefront, in the admin and for the ship-from address. Phone numbers
    are free text everywhere. **Not supported:** carrier rate quotes and shipping labels — a shop's
    "Shipping" delivery option is refused and hidden, so shops offer local pickup and their own
    flat-fee delivery options. Nothing else is localised: prices are in dollars, text is in English,
    dates are written the US way, and the tax reports keep their US layout.
- **Month-end follows the business calendar.** Revenue, sales tax, the accountant export and closed
  periods use the time zone saved in Region, then `TIMEZONE`, then UTC. A payment at 11:30 pm on
  December 31 in Los Angeles belongs to December even though its stored timestamp is January 1 UTC.
  Expenses and other date-only entries stay on the day entered. See [report timing](docs/operations.md).

## ZIP Codes and states

For a US install the site checks that a ship-to state agrees with its ZIP Code, from the ZIP's first
three digits. The table comes from USPS's "ZIP Locale Detail" list (the file dated 2026-10-01) and is
written into the code by `scripts/zip-prefix-table.py`; download the current file from
https://postalpro.usps.com/ZIP_Locale_Detail and run the script with `--write` to refresh it. The list
gives the state of the post office serving each ZIP, so the script adds the address states it can't show
(military AE / AA / AP, and a few towns served from across a state line). Any state listed for a prefix is
accepted, so the check catches a clearly wrong state, not every possible mismatch.

## Documentation

| | |
|---|---|
| [docs/install-one-click.md](docs/install-one-click.md) | Installing with the Deploy to Cloudflare button: no terminal; what has been tested |
| [docs/setup.md](docs/setup.md) | Installing: the installer step by step, and the same steps by hand |
| [docs/accounts-and-keys.md](docs/accounts-and-keys.md) | Which accounts you need (Cloudflare, Stripe, Shippo, Resend, GitHub), creating each one, and where to find every key the installer asks for |
| [docs/configuration.md](docs/configuration.md) | Every setting, variable, secret and binding |
| [docs/shops-and-domains.md](docs/shops-and-domains.md) | The admin address, a shop per subdomain, adding a shop, Publish |
| [docs/email.md](docs/email.md) | Cloudflare email or Resend, verifying your domain, which inbox gets what |
| [docs/sales-tax.md](docs/sales-tax.md) | The rate and home state, prices with or without tax, what is taxed, the reports |
| [docs/tax-packet.md](docs/tax-packet.md) | The printable packet for your accountant: expenses by Schedule C line, sales & use tax, revenue, cost of goods, first-year decisions |
| [docs/operations.md](docs/operations.md) | The setup questions, the morning roll-up, backups and restoring, migrations, upgrading, users and roles, the reports and the QuickBooks export |
| [docs/desktop.md](docs/desktop.md) | The desktop version: what it leaves out, where its data is, backups, building it |
| [docs/architecture.md](docs/architecture.md) | How a request flows, the files, the data, the security model |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Running the tests, how they're written, the rules the code keeps |
| [SECURITY.md](SECURITY.md) | Reporting a vulnerability |

## Working on it

```bash
npm ci
npm test                               # every test file; a test fails if it prints "...: false"
bash scripts/scan-private.sh --strict  # no keys or account ids in the tree (nor your own private words, if you keep a list)
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

GNU Affero General Public License v3.0 — see [LICENSE](LICENSE). The bundled PDF reader in
`public/vendor/pdfjs-6.5.438/` is Mozilla's pdf.js, under the Apache License 2.0, and `public/admin-qr.js` is
Kazuhiko Arase's QR Code Generator, under the MIT license; the stitch-file readers in `public/admin-stitch.js`
are ported from pyembroidery, under the MIT license (see [NOTICE](NOTICE)).
