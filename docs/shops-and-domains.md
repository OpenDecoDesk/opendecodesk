# Shops and domains

## How addresses work

One install serves **one root domain**. Which page a visitor sees is decided by the address they
typed — the server reads the hostname of every request (`functions/_lib/hostConfig.js`).

| Address | What it is |
|---|---|
| `admin.myshop.com` | The admin panel. (`admin` is the default; `ADMIN_SUBDOMAIN` changes it.) |
| `league.myshop.com` | A shop — one per subdomain, each with its own products and settings. |
| `myshop.com`, `www.myshop.com` | The root domain: a generic page with your business name. No shop is shown here and no list of shops. |
| anything else | Refused. A mistyped subdomain is not quietly treated as the root. |

Three things follow from this:

- **A shop's customers can't discover your other shops.** The page they load contains no shop data
  at all; it asks the server "who am I?", and the server answers from the hostname with that one
  shop's name, products and prices. Nothing about any other shop is sent.
- **The admin only works on the admin address.** Admin requests are refused from a shop's address
  or the root domain, even with a valid sign-in.
- **Each hostname has to be attached to the Worker** before it loads. That is what the rest of this
  page is about.

The root domain does **not** have to point at OpenDecoDesk. If `myshop.com` is already your
business's website, leave it alone — only the admin and shop subdomains need to reach the Worker.

## The admin hostname

`npm run setup` adds your admin hostname to `wrangler.toml` as a **custom domain**:

```toml
routes = [
  { pattern = "admin.myshop.com", custom_domain = true },
]
```

With `custom_domain = true`, Cloudflare creates the DNS record and the certificate for that
hostname when the Worker is deployed. If the hostname **already has a DNS record**, or belongs to
another Worker, `npm run setup` and `npm run deploy` don't take it over. A shop's hostname is left
out: everything else is deployed, and the shop doesn't answer there until you change its subdomain,
or delete the old record in the Cloudflare dashboard, wait five minutes and run `npm run deploy`
again. For the admin's hostname they stop. (A bare `wrangler deploy` from a script replaces the
record without asking.)

## Adding a shop

In the admin: **Manage catalog → + New shop setup** (managers). A guided setup asks one question per
screen, with the steps down the side, and saves as it goes, so you can stop and resume (**Resume shop
setup**):

1. **Your shop:** its name — the shop ID and web address follow it — then decoration, delivery,
   payment, an order deadline and the shop's look. The web address is one word of lowercase letters
   and numbers; `www`, `api`, `images`, `mail`, `admin`, `all` and your own admin subdomain can't be
   used, nor one another shop has.
2. **Products:** pick blanks (or + Enter a blank), then for each product its colors, decoration,
   designs, sizes and prices, and name and details.
3. **Check everything**, then **Go live** — the shop is ready and published.

Every catalog screen has the **shop bar** at the top: ← Manage catalog, Shop setup, Shop settings (the shop's
own form), Products, Designs and Graphics, and Publish, for the shop chosen in the **Shop picker** of the menu
row (one picker for the whole admin, remembered in the browser; see [operations.md](operations.md#the-shop-picker)). Products can also be
added later with **+ New Product**, **Import CSV** or **Copy from another shop…**. Attach the shop's
hostname (below).

Nothing here needs a code change. Attaching the hostname needs one `npm run deploy`, unless
automatic hostnames are set up.

## Publish

Each shop is published on its own. What shoppers see — and what orders are priced from — is the shop
as it was when it was last published: its settings and its products' rows (names, prices, sizes,
visibility, pictures). Edits in the admin are a **draft** until you press **Publish** for that shop
(Manage catalog or the shop's Products page, managers), or **Publish all shops**. A shop that has
never been published since this arrived is served live, as before.

- **Unpublished changes** are marked on Manage catalog and the Products page, product by product.
  **Discard changes…** on the shop bar (managers) puts the shop back to what was last published: its
  settings and products as they were, and a product added since removed (or hidden, if an order, a
  stock movement, an approval or a customer's upload already refers to it).
- **Preview** opens the shop's page with the draft, on the shop's own address, through a link signed
  with `SIGNING_SECRET` that works for an hour. Ordering is off in a preview.
- **Graphics, transfers, decoration locations, blank links and tier prices aren't part of the
  snapshot** — they apply as soon as they're saved.
- **These don't need Publish either**: the business profile, Region, Sales tax and the Feature
  switches.
- A product can't be saved without a price, and a new product starts hidden.

## Attaching a shop's hostname

### Automatically

If **Automatic hostnames for new shops** is set up (`CF_API_TOKEN`, `CF_ACCOUNT_ID`, `CF_ZONE_ID`,
`CF_WORKER_NAME` — the installer asks), creating a shop attaches `<subdomain>.<root domain>` to the
Worker as a custom domain. Cloudflare creates the DNS record and certificate.

- The result is shown when the shop is created and is written to the audit log. A failure never
  stops the shop from being created.
- The shop's **Edit** page has a **Custom domain** box showing the current state, with buttons to
  set it up or check again.
- A hostname that **already has a DNS record** is refused rather than overwritten — remove the
  record first.
- Changing a shop's subdomain later does **not** remove the old hostname; set up the new one from
  the Edit page and remove the old one in the Cloudflare dashboard.

**The API token.** It needs permission to edit Workers scripts on the account, to edit Workers
routes on the zone, and to read the zone's DNS (this is what `functions/_lib/customDomain.js`
documents; the exact permission names are Cloudflare's and may change). It is the most powerful
secret the site holds: it is only used by the admin's create-shop and set-up-domain actions and is
never sent to a browser, but create it for this one zone, with nothing more than it needs.

### By hand

After creating the shop in the admin, run:

```bash
npm run deploy
```

It reads every shop from the database, adds a line for each to the hostnames block the installer
wrote in `wrangler.toml`, and deploys. Cloudflare then creates the DNS record and certificate; a
hostname attached for the first time can take a few minutes to start answering.

```toml
routes = [
  { pattern = "admin.myshop.com", custom_domain = true },
  { pattern = "league.myshop.com", custom_domain = true },
]
```

> **Always deploy with `npm run deploy`, not a bare `npx wrangler deploy`.** A deploy makes the
> Worker's hostnames exactly the ones listed in `wrangler.toml`. A hostname attached any other
> way — in the Cloudflare dashboard (the Worker → Settings → Domains & Routes), or by the admin
> when a shop was created — is **detached by the next deploy**, with its DNS record, and the shop
> stops loading. This was seen on a real install. `npm run deploy` lists every shop first, so
> nothing is dropped; `npm run setup` does the same when it is run again.
>
> If a shop went offline this way, run `npm run deploy`. The hostname is attached again; give it
> a few minutes, since the address was briefly gone and computers remember that for a while.

**Before it deploys, `npm run deploy` checks with Cloudflare.** It reads the Worker's Custom Domains
and refuses to deploy when one of them isn't listed in `wrangler.toml` (the deploy would detach it),
when a shop or the admin isn't listed, or when the sign-in can't see your domain's zone (usually the
wrong Cloudflare account). It names each hostname and says what to do. `npm run deploy -- --check`
does the same checks and also lists the database migrations still to run, changing nothing — run it
before a deploy you're unsure of. `--skip-hostname-check` deploys without asking Cloudflare, and
takes over any hostname in the file that something else uses.

**Hostnames that already have their own DNS records** (a site that was served some other way before it
moved to this Worker) can stay **zone routes** instead of custom domains — no DNS change, no gap while
a record is replaced. Put them in the hostnames block like this; the deploy keeps them as they are and
adds only shops that have no line of their own:

```toml
routes = [
  { pattern = "admin.myshop.com/*", zone_name = "myshop.com" },
  { pattern = "league.myshop.com/*", zone_name = "myshop.com" },
  { pattern = "club.myshop.com", custom_domain = true },
]
```

## Turning the storefront off

With **Global settings → Features → Storefront** off, every shop address and the root domain show
"Online ordering isn't available here." and the server takes no customer orders. Shops, products,
"ready", Publish and hostnames all still work in the admin, ready for when it is turned back on.
An invoice you've sent (below) still works: its link opens card payment and shipping rates for
that one order.

## A shop's own settings

Manage catalog → the shop → **Edit**:

- **Delivery & pickup** — the list customers choose from: local pickup, carrier shipping (US, with
  the Shipping feature and a working Shippo key: without one it isn't offered, and this form says so), and any number of your own options with a flat fee.
- **Payment methods** — a shop can turn off methods that are on site-wide; it can't turn on one
  that is off site-wide. That includes Net 30: while **Net 30 (with a PO)** is on in Global settings, the
  shop's list has its own **Net 30 (with a PO)** tick (see "Net 30 at checkout" below). Saving the shop
  keeps the methods its form doesn't list (Gift card) as they were.
- **Ship date and delivery** — **Show the soonest date in the cart**, offered while the Scheduling and
  capacity feature is on: the cart shows an estimated ship date worked out from the work already planned,
  with a note that a firmer date follows once the order is accepted ([operations.md](operations.md#the-ship-date-in-the-cart)).
  A shop for a group that meets on set days can choose **Delivered on set dates** instead: patterns such as
  the first Monday of the month, a minimum time to order before, and how the order gets there
  ([operations.md](operations.md#set-delivery-dates)).
- **Payment on delivery** — follows Global settings: a shop can turn it off, or limit it to the
  Local sale window on Orders, but can't turn it on when it's off site-wide.
- **Order deadline** — a date, a message for afterwards, and whether orders are still accepted
  after it. The shop closes at 11:59 pm on that date in the business's time zone (Global settings →
  Region), for every shopper wherever they are; the banner names that time, and the server refuses
  orders after it unless late orders are allowed.
- **Sales tax** — tax exemption (see [sales-tax.md](sales-tax.md)).
- **Rush orders** — use the global rush fee, don't offer rush, or a rule of the shop's own (see
  "Rush orders" below).
- **Fundraiser** — none, a percent of each item's price, or an amount per piece, for the group the
  shop raises money for (see "Fundraising" below).
- **Reorder QR code & option prices** — for configurable products.
- **Access code** — **Require an access code to see this shop** (see "A shop with an access code"
  below).

## A shop with an access code

A shop for one team, school or company can be closed to everyone who doesn't have its code. On the
shop's form, tick **Require an access code to see this shop**, type the code (6 to 64 characters) and,
if you like, a message for the locked page — "Ask your coach for the code" (up to 300 characters).

- **The code is never shown again.** It is stored only as a one-way hash; the form says "A code is set
  (changed Nov 28)" with **Replace** and **Remove**. If you forget it, replace it. The audit log records
  that a code was set or removed, never the code.
- **What a visitor sees.** Until they type the code, the shop's address shows only its name, colour,
  your message and a box for the code with **Open the shop**. No products and no prices are sent to the
  browser before the code is right; a wrong one says "That code isn't right.", and repeated wrong
  guesses are slowed down: after ten wrong codes in 15 minutes from one address, that address has to
  wait; after 100 wrong codes in 5 minutes from everyone together, new visitors wait up to 5 minutes.
  A right code never counts, and visitors who have already opened the shop aren't held up. A code of 4
  or 5 characters set before the minimum was 6 keeps working; **Replace** it with a longer one.
- **How long it lasts.** A right code sets a cookie for that shop, good for **30 days** on that browser;
  after that, or on another device, the code is asked for again.
- **Changing the code signs everyone out.** The cookie carries the time the code was set, so a new
  code (or removing and setting one again) makes every earlier unlock stop working at once. Removing
  the code opens the shop to everyone.
- **What is locked.** The catalog, placing an order, checking a discount code, a gift card or Net 30,
  the ship-date estimate, the large order discount, buying a gift card, shipping rates and customers' design uploads. **Not
  locked:** links you send — invoices, quotes, design proofs and download links work without the code,
  since the link itself is the customer's key. Your admin preview isn't locked either.
- **Caching.** A shop with a code is never cached for everyone: each visitor's catalog is fetched
  fresh, so one visitor's unlocked page can't be served to another.
- The root domain lists no shops (see [How addresses work](#how-addresses-work)), so a locked shop's
  name isn't shown anywhere but its own address.

This keeps casual visitors out; it is not an account system. Anyone you give the code to can pass it
on — replace it when that matters.

## Product categories

A product's category (Catalog → **Product categories**) decides which section of the shop's page it is
listed under, in the order set there, and what it packs like when a box is chosen for shipping (a
shirt, a sweatshirt, a cap, or "other" — no automatic box, the shipping is quoted by hand). The list
starts with Shirt, Sweatshirt, Cap, T Shirt, Hoodie, Patch and Other, and is yours to change. A category
in use by a product or a blank can't be deleted. Whether a product has sizes doesn't depend on its
category: it follows the product's pricing (by size, or one flat price).

On Manage catalog → the shop → **Products** the list is drawn the way the shop's page is, a section per
category, and ↑ ↓ move a product within its section (Publish to show the new order). On a configurable
product, the colors offered can be put in order too (↑ ↓ / First under the color boxes): that is the
order customers see the swatches in, and the first one is shown when the product opens.

## The product form

A product's page is a set of cards: Basics, **What does the customer choose?**, Blank & colors, On
every piece, The customer's pick, Customer's own design, Personalization, Prices & costs, and Pictures &
shop page. The first question has three answers: **Nothing** (every piece is the same), **A color**, or
**A color and a graphic** (the customer picks a graphic at one or more decoration locations). The page
then shows only the cards that kind of product uses.

The designs under **On every piece** are stitched on every piece, *as well as* the graphic the customer
picks, then the pick, then any personalization. Under the question, **What Run order will do** lists
those hoopings as last saved, worked out by the same code Run order uses, so a pick that can't be run
shows here first.

The **Decoration** box says how the product is decorated: one of the types switched on in Global
settings, or *Worked out from the design / transfers* (the default: a product with a design is
embroidered, one with fixed transfers is DTF). Blocks that only belong to a type that is switched off
and unused here (the designs and hoopings for embroidery, the fixed transfers for DTF) are hidden. For
screen print, vinyl, DTG and sublimation a **Suggested decoration price** shows what the type's prices
in Global settings come to; and when embroidery is priced by stitch count and the product's design has a
stitch count, **By stitch count** shows the price per piece with a **Use this** button that puts it in
the price box. Both are suggestions: the price box is still what the customer pays.
See [Decoration types](#decoration-types-and-the-run-order).

The catalog check also warns about settings that contradict each other:
- designs stitched on top of the customer's pick;
- a mockup graphic that repeats a pick, or that nothing stitches;
- **No embroidery design needed** or **No blank needed** ticked on a product that has designs or blank
  links;
- a pick list with personalization off;
- graphic options on a product that isn't configurable.

Each problem is outlined in the card that fixes it. An open order line placed before such a change is
marked **Check line — doesn't match catalog** on the Orders page; Edit items → **Update from catalog**
brings it up to date. It lists each change per line with a tick, so you can take some and leave others.
For a reorder QR or Printed transfer the catalog still has, it also offers (unticked) to remove it from a
line made without it. It works on made and completed orders too: only the order's record changes, so follow
it with **Use transfers for past orders** for the stock. On a line that already took its transfers out of
stock, every change starts unticked. With the Run order and production feature off, the stitching parts (designs, What
Run order will do, and their warnings) are left out.

## Versions of a product

A shirt sold in short and long sleeve is two products shown as **one card** on the shop page, with a
toggle between them. On the product form, **Versions** → **Add a version (e.g. long sleeve)…** makes
the second one: a new product, hidden until you tick Visible, with the first one's shared settings
(name, description, category, features, personalization, the customer's own design, No blank needed,
configurable locations, designs). Each version keeps its own sizes and prices, weight, colors,
pictures, overlay mockups and blank links, so give the new one its own blank. **Copy settings** brings
the shared settings across again after you change them on the other version; **Separate** makes them
two ordinary products.

Order lines are named with the version — "Club Tee (Long sleeve)". Both versions must be in the same
category (the card sits in one section); the catalog check warns when they aren't. The Products list
keeps them together, the second one indented.

## Quantity breaks

A product can cost less per piece in bulk. On the product form, **Quantity breaks** → add a row for
each step: from how many pieces, and how much comes off each piece — "from 12 pieces, $2.00 off
each; from 48, $3.50 off each". Up to six rows. Each row starts at more pieces than the one before
(from 2 up to 100,000) and takes more off, and no row can take a piece down to nothing: the amount
off has to be less than the product's lowest price. That holds when you lower a price, too: a
price at or under a break's amount is refused until the break is lowered.

- **What counts.** The pieces of that product in one order, across all its sizes and colors, added
  together. Other products don't count towards it, and neither do cancelled lines. A version of a
  product (short and long sleeve) is a product of its own, so its pieces are counted on their own.
- **What it takes off.** The deepest break the order reaches, from every piece of that product.
  It comes off the product's own price only: personalization and add-ons cost the same as ever.
- **Where it applies.** On the shop page, local sales and quotes. The shop page shows the breaks on
  the product ("12+ pieces: $2.00 off each"), and the cart shows each line at its price after the
  break, with the price it was. What the page shows is only a preview: the server works every price
  out again when the order is placed, as it does for a local sale when it is recorded.
- **Edit items** counts the order as it will be after the edit. Only the lines you change or add
  are priced again: a line already on the order keeps the price it was sold at, even if the edit
  takes the order past a break. The window shows the server's price for those lines before you save.
- **MAP.** The deepest break is a price like any other: a break that takes a piece under the
  blank's MAP is refused when you save, and one that falls under a MAP that rose later is flagged in
  Price analysis. Managers see the deepest break's price and what it leaves in the pricing panel
  ([Pricing](#pricing-what-an-item-costs-and-leaves)).
- Like prices, a change to the breaks reaches the shop page, and the orders priced from it, when the
  shop is published.

## Minimum order quantity

A product can need a minimum number of pieces per order — 12 shirts for a team order, say. On the
product form, **Minimum order (pieces)**, near the quantity breaks: from 2 to 1,000, or empty for no
minimum. It counts the way breaks do: the pieces of that product in the order, across all its sizes
and colours, so "12" can be eight mediums and four larges. (It can be more than 50, the most on one
line, because the sizes add up.) A quantity break below the minimum is allowed; the form notes it.

- **The shop page** shows "Minimum order: 12 pieces (any sizes)" on the product. The cart shows "Add 4
  more to reach the minimum of 12" under it, and **Place order** stays off, saying why, until every
  product's minimum is met.
- **The server checks it** when the order is placed and refuses one that falls short: "Club Tee has a
  minimum of 12 pieces; this order has 8."
- **Staff aren't refused.** A local sale, Edit items or a quote can go below the minimum; the window
  shows "Below the shop's minimum of 12" so it's a choice, not an accident.
- Like prices, a new minimum reaches the shop page when the shop is published.

## Copying products from another shop

Manage catalog → the shop → Products → **Copy from another shop…**: pick the shop, tick its products,
and set each copy's ID, name, subtitle, category, version name and whether it's visible. A copy takes
the product's prices and sizes, weight, features, personalization, colors, locations (with their upload
prices), settings and blank links, and its pictures if you tick that. It never takes overlay mockups or
ready-to-ship stock. Graphics and designs belong to a shop: each one is matched to this shop's graphic
or design of the same name, or left out, and the result lists which — except a **global** graphic or
design, which every shop can use, so the copy keeps it. Versions of a product are copied together. Nothing is copied unless every copy is valid. A new shop's "copy products from" does the
same.

## Global graphics

A graphic can be made **Global** (the graphic form's Global box): every shop can offer it, and it's kept
in one place with its home shop, like a global design. A global graphic can only link a global design
and a transfer open to every shop, and it can't be made shop-only again while another shop's products
use it. The Graphics list shows them under "🌐 Global — every shop", and graphic pickers mark them 🌐.

A printed graphic has a **Printed by** box: DTF transfer (the default), Screen print, Vinyl / heat
transfer, DTG or Sublimation, from the types switched on. It says which Run order cards an order using
it makes, and the Graphics list shows it. Embroidery graphics are only offered while embroidery is on.

## Products without a blank

Linking a product to a blank (Blank links on the product) is optional. Without one the product
saves and sells as usual; the catalog check marks it in amber, because its stock and cost of goods
aren't tracked. A configurable product's colors normally come from the blanks ticked for it — with
no blank, type the colors in by name instead.

A product that is made with **no blank at all** — a patch cut from twill on hand — gets **No blank
needed** on the product form. Its order lines then skip Blank ordered / received, go to Run order once
paid (and the design is ready), stay off Blanks to order, and the catalog check stops asking for a
blank link. Record its materials under Expenses as supplies.

## Customer-supplied garments

For contract work — the customer brings their own shirts and you decorate them — switch on **Customer-supplied
garments** in Global settings → Features. It is the one feature that **starts off**. Off, no line can be
marked as the customer's own ("Customer-supplied garments are switched off in Global settings"); lines
already marked stay as they are.

**Marking a line.** It is for staff only: the Local sale window, a quote's product and custom lines, and
an order's **Edit items** have a **Customer's own garment** tick on each line. The shop page never offers
it. The line is priced like any other — the price is the decoration — and is never filled from finished
stock. The customer's quote shows it as "(your garments)", and a quote's marked lines stay marked when it
becomes an order.

**No blanks, no blank cost.** A customer's own line never goes on Blanks to order, never takes blanks out of
stock (Mark manufactured, Use blanks from stock) and has no blank cost in cost of goods.

**Checking the garments in.** Instead of its blank, the line waits for the customer's garments. In the
order window each such line has **Check in garments…**: the line's size, how many were expected (the
line's quantity), how many came, their condition (Good, Damaged or Other) and a note. A count that isn't
what was expected, or a condition other than Good, needs the note ("Say what's different (a note) when the
count or condition isn't as expected."). **Save** records it; checking in again replaces the earlier count,
and **Undo** takes it back. Once a line has garments in, it counts as having its blank: when every line on
the order has its blank or its garments, the order moves on as it does when blanks are received. It needs
the same permission as moving an order through its steps, and each check-in is in the audit log.

**The check-in slip.** The window prints a slip — the order, the customer, the counts and condition — to
give the customer or keep with the garments. It can end with a waiver line, set in Global settings →
Features → Customer-supplied garments; to start: "Customer's garments are decorated at the customer's
risk; we're not responsible for garments damaged in normal production."

**On the Run order.** The line's card waits, like one waiting on its blank, until the garments are
checked in, and **Paid, not yet run** shows "Waiting on the customer's garments" or "Garments in".

## Blanks from stock

Blanks come out of stock when an order's pieces are made, not when they're received. An order whose
blanks are already on the shelf shows **In stock** on Run order's "Paid, not yet run" list, with **Use
from stock**; on the Orders page the stage menu has **Use blanks from stock**. Either marks the order's
blanks ordered and received from "In stock" in one go. Stock is offered to orders soonest due first,
and only when it covers the whole order; otherwise you're told what's short, and nothing changes.

**An unpaid order holds no stock**, blanks or finished pieces, so it can't keep them from an order that
can be made. To hold some for one anyway, choose **Set aside stock…** in the order's **⋯** menu: it sets
finished pieces aside where there are enough, and blanks for the rest (all of it, or nothing and you're
told what's short). They stay held until the order is made, cancelled or voided, or its blank dates are
cleared with **Dates…**. The order still can't be marked made before it's paid. An order counts as paid
here once its work can start: paid, on pay on delivery, or on Net 30 with its PO accepted.

The Blanks screen shows, next to what's on hand, how many are **set aside**: promised to orders whose
blanks are in but not made yet. The shop page and the Products list show how many of a product's blank
are on the shelf for the color and size picked ("N ready to decorate") — what's on hand less what's set
aside. It's only a count: nothing is held for the customer. Finished stock ("N in stock") is shown
instead when there is some.

**What the Blanks screen lists.** It opens with **Only items in stock at some point in** a year ticked, the same option as in
Count stock (below): of each blank, the sizes you had that year, also the ones used up by now, and not every
color and size a vendor makes. Pick this year or last year beside it. In January it starts on last year, by your shop's clock.

- Always listed as well: what is set aside for orders, what is below its reorder point (so **Below reorder point** misses nothing),
  anything below 0, which is a mistake to put right, blanks added since January 1 of that year, and whatever you just added or
  changed. A blank added that year that never had stock is listed without sizes.
- The note above the list says that it isn't everything and how many blanks aren't listed. **Show all blanks** lists them all.
  When a search finds nothing, **Search all blanks** looks through the rest.
- The stock and its value under the list are the full totals with or without the option, because everything that isn't at 0
  is listed. Archived blanks that still have stock aren't in them until you tick **Show archived**; the note says how many
  pieces they hold. Year-end inventory value comes from **Inventory & COGS**, which no filter here changes.
- **Edit** and the other buttons open the whole blank, with the sizes the list leaves out. **Receive order**, **Import**,
  **Connected vendor** and the photo tools always work with every blank. So do the lists of blanks on other screens.
- Untick it and it stays off until the page is reloaded, like the search and the other boxes.

The shorter list takes less reading from the database, most of all after a change: every blank is then read again only when
something needs them all.

**Run order's transfer cards** know what's on the shelf too: a line whose transfers were already used, were
marked received, or are covered by transfer stock is ready to press, and the card says which (or what's
short). Stock is shared out soonest due first, and the gang sheet counts only what still has to be
printed. An order that has shipped, been delivered or been completed drops off the run pages and stops
holding blanks, even if it was never marked made. Blanks are received with **Receive order** (or Import from PDF), so
every receipt is against a vendor order.

**The same invoice twice.** A receipt for an invoice that was already received (the same vendor and invoice
number, whatever its capitals, spaces or "#"), or for a supplier order that was, is refused with the first
one's date and pieces. If it really is another delivery, choose **It's another delivery** and it is recorded.
Blanks, transfer sheets and orders made from a bank-statement line all check this, and so does **Undo void**
when the invoice was received again since. Voided receipts don't count, and a receipt with no invoice number
can't be checked. A receipt is saved whole or not at all.

**Correcting a transfer sheet.** Each row of a received sheet sets a per-item price: its % of the sheet ÷ its
count. To fix a sheet, open it from **Accounts & money → Blanks & transfers bought** (filter to *Transfer
sheets*, then **Edit sheet…**) or from **Transfers → History → Open sheet**. The list also shows each
transfer's per-item price on its sheet, so a sheet can be checked without opening it. The edit form is the
Receive form, filled in. **Preview changes** shows each row's per-item price before → after, each transfer's
new average cost, and the order lines that will be re-costed; **Save changes** applies it in one step. The
sheet's old entries are voided ("Sheet edited", and can't be restored one by one) and the corrected ones are
recorded in their place. Its written-off expense and personal draw follow. Uses already recorded are re-costed
to the corrected average, with two exceptions: a use in a closed month keeps its cost, and so does a piece made
for stock (that cost is already in the finished piece). A sheet matched to a bank-statement line, or in a
reconciled month, can still have its rows changed as long as its total, date, paid-from and written-off /
personal amounts stay the same.

**Transfers for past orders.** A line takes its transfers out of stock when it's marked fully made, using
the transfers it saved when it was placed. A line placed before its product carried a transfer (say,
before the shop's reorder QR was turned on) saved none, so making it took nothing out. **Inventory & COGS →
Use transfers for past orders…** lists every made line whose transfers never left stock, grouped by shop. A
line whose saved options name its transfers is ticked. A line worked out from what its product carries
*today* is marked so and starts unticked, because it may have been made without one: tick the shop, or the
lines, you know used it. So does a Printed transfer the product has now that a line's saved options don't
name (it was set up after the order was placed), marked **added from the product**. Each transfer on a line
has its own tick, and the strip above the table ticks one transfer on every line, so you can take a shirt's
front and back prints and leave out a QR it was made without. Applying takes each one out dated the day
the order was made, at the transfer's
average cost that day, and adds it to the line's cost of goods sold. Because a use dated in the past
changes how many were on hand when later sheets came in, later uses whose average moved are re-costed too
(not in a closed month, and not pieces made for stock). A line in a closed month can't be applied.

**Counting stock.** **Blanks → Count stock…** and **Transfers → Count stock…** open one window for a
shelf count. Each row is a blank color and size, or a transfer. It shows the stock on record (read
only), a **Counted** box that starts at that number, and the difference. Type what you counted; a row
that's off shows how to settle it:

- **Past orders…** (when short): the Use blanks / transfers for past orders window, listing only that
  item's made lines that never took it out of stock. Try this first. Stock an order used is cost of
  goods, not a loss. A transfer line that also uses other transfers takes those out too.
- **Write off…** (when short): damaged, lost, used for testing or other, up to the shortfall, at the
  average cost.
- **Correct count** (short or over): records the difference as a correction (an `adjust` entry at the
  average cost, so the average doesn't move). It shows in History and under corrections in
  Inventory & COGS.
- **History**: the item's entries, where a use recorded by mistake can be voided. That's usually
  why a count comes out over.

**Correct all remaining differences** records a correction for every row still off, after listing
them. Everything is dated **When was it counted?**, so a count dated in a closed month is refused.
What you typed stays while the window is open. The numbers on record reload after each step, so a
settled row's difference drops to 0. A count belongs to the stock number it was typed against: if an
item's stock changes while you are counting (an order was made, a sheet received), the row says
**Count again** with the new number, and nothing corrects it until you do. Changes made from the
window itself don't do that. Finished stock and supplies refuse an out-of-date count the same way.
Corrections are audited as "Blank / Transfer stock count corrected". Writing off and correcting need
full access to Blanks or Transfers, like a plain write-off.

**Typing while a count is saved.** You can go on counting while a correction or a write-off is being saved. If you
change a number whose own row is being saved, the first number is recorded, and the row says which one was saved and
that the newer one isn't yet: choose **Correct count** again. One save runs at a time, and the window stays open until
it's answered. If a save fails, or its answer never arrives, the list is read again, so you see what was really
recorded. In **Correct all remaining differences**, a row you change before it's sent is left out, and the window says
how many. Finished stock and a supply's **Count** keep a newer number the same way.

If the stock changes for another reason after you type a number, the row asks you to count again, and the button does
nothing until you type it, even if it's the same number. This includes pieces you make for stock after typing a count in
Finished stock, and a number typed during a save whose answer never arrived.

**If an answer is lost.** When the connection drops after you press the button, the page can't know whether the change was
recorded. Receiving or adjusting a supply, **Make for stock** and the write-offs then say so: press the same button
again with the same number and it is recorded once, never twice. Do that before you reload the page: a reloaded page has
forgotten the first press, so look in History first. If the first press had worked, the page tells you, with the date it is
on file for and whether anything you entered this time wasn't saved. Another number counts as another change.

Receiving a blank order or a transfer sheet works the same way, also from a window you closed and opened again. If you
change something after a lost answer and the first press had worked, nothing is recorded: the page tells you what is on
file and asks whether this is another delivery. To correct what is on file instead, choose **Don't record it**. Then edit
the sheet in History; for a blank order, void the blanks in their History, delete its R&D expense and owner draw if it had
them (voiding blanks leaves those), and receive it again.

**What the count window lists.** It opens with **Only items in stock at some point in** a year ticked, so you see what
you had that year, including what is used up by now, and not every size a vendor makes. Pick the year beside it: this year
or last year. In January it starts on last year, because that is the year you're counting for, and from February on this
year, by your shop's clock.

- An item is listed when it isn't at 0 now, or when stock came in or went out since January 1 of that year. Entries that
  were voided don't count. Anything below 0, or set aside for orders, is always listed. So a few items too many can be
  listed, such as one that only came in this January.
- The others aren't counted or changed. **Correct all remaining differences** covers only what you typed in.
- What you typed stays when you change the year, untick the box or search, also in a row the new list would leave out.
- Found a box that isn't listed? Search for it, and choose **Search all sizes** (or **Search all transfers**) when nothing
  matches. **Show all sizes** lists everything on file.

Before you finish a year-end count, look for pieces on the shelf that aren't in the list: the system may have them as 0.
For blanks, the shorter list also takes far less reading from the database, each time the window opens and after each save.

**When less is left than orders hold.** A count, a write-off, a void or an edit that leaves fewer blanks
than are set aside is recorded, and tells you which orders are short. **Blanks to order** lists every
such size at the top, with its orders, until there is enough again. What is set aside isn't changed for
you: buy the missing pieces, or clear an order's blank dates with **Dates…**.

**Voiding a receipt whose pieces were used.** Voiding an entry in History that would leave less than
none is refused, naming the pieces and the orders that used them. It says what to do, in this order:

1. If the right receipt isn't entered yet, enter it, then void the wrong one. That is usually all it takes.
2. If more were used than the right receipt had, count what's on the shelf and add the pieces of the wrong
   entry, because they are still counted until it's voided. Enter that total in **Count stock**. With 3 on
   the shelf and a wrong entry of 10, enter 13.
3. Void the entry. Stock ends at what's on the shelf.

Orders already made keep the cost they were made with. When the wrong entry had another cost, Inventory &
COGS then says by how much the books don't add up, and why. The tax packet's cost of goods (line 42) is worked
out from purchases and the stock left, so it already includes the difference. **Re-work average cost** sets what the
next orders cost and doesn't change it. A transfer sheet entered at the wrong cost is better corrected with
**Open sheet** in its History, which does re-cost the orders made from it, except in a closed month. Correcting a sheet to
fewer than were used is refused like a void, and so is voiding a supply's receipt that has been used. An entry
of a blank or transfer that has since been deleted can't be corrected any more once its pieces were used: tell
your accountant by how much it was wrong.

**Pieces used before their receipt is entered.** Stock shows below zero until the receipt is in, and the order
keeps the cost it was made with. The blank's form leaves a size below zero alone unless you type a count for
it, and a count typed after the stock has changed is refused with the number there is now. Pieces taken out
with **Use blanks for past orders…** aren't taken again when the order is marked made.

**Deleting a blank or a transfer.** One with stock can't be deleted, because its value would stay in your
books with nothing left to take it out of. Write the stock off first. One that is on order, or needed by
an open order, can't be deleted either. A blank can be archived instead; a transfer can stay on file with
**Visible** unticked.

## Stand-in blanks: one listing, different garments

Some things you sell by description — a "black dress shirt" — and fill with whatever fits: a different maker each
time, or a few pieces you could only buy once. Keep the product linked to one general blank, and record the real
garment on the order.

1. On Blanks, open the general blank's ⋯ menu and choose **Add stand-in**. It starts with the same colors and sizes
   and nothing in stock. For garments already on Blanks, open the general blank's Edit window and tick them under
   **Stand-ins for this blank**, or open the garment's and tick the general blank under **Stands in for** (several, if it
   fills more than one). Both windows show and change the same list.
2. Receive the garments under the stand-in, as for any blank.
3. On the order's line, choose **Choose garment** and pick it. **Change garment** swaps it or goes back to the
   product's blank. The window shows how many are free only once a color and size is chosen, for that one.

The pick then counts for stock and cost, the blank's history, Blanks to order, Blanks from stock and Run order.
The product's price and blank link don't change. For a one-off with no stand-in, the order's ⋯ menu offers Choose
garment with any blank.

- Blanks to order shows "3 free in …" under a general blank when a stand-in has that size. Nothing is assigned until
  you pick it. With **Use stock on hand first**, a line the general blank's own stock covers stays listed (faded, 0
  to order) while a stand-in is free for it.
- One garment per line: to fill a quantity from two garments, put them on two lines.
- The garment can't be changed once a piece of the line has been made.
- One level only: a stand-in can't have stand-ins of its own.

**Which color fills which.** A stand-in fills a size in the color of the same name; capitals and spaces don't matter.
When it has no color of that name, another maker's name for the same color counts: “True Navy”, “Dark Navy” or “Navy Blue”
for “Navy”, “Jet Black” for “Black”, “Sport Red” for “True Red”. When it has both “Navy” and “True Navy”, “Navy” is filled
by “Navy”. Only words known to leave a color what it is are looked past (True, Sport, Team, Classic, Solid and the
like). “Light Blue” isn't “Blue”, “Hot Pink” isn't “Pink”, “Navy Heather” and “Navy/Gold” aren't “Navy”, and “Sport Grey”
isn't “Grey”. For two other names of one color, add the general blank's color by hand or rename one. A stand-in with one
color of a size fills every color. When two of a stand-in's colors would do (“True Navy” and “Dark Navy” for “Navy”), each
order gets one of them for all its sizes where one covers them; the order optimizer and Choose garment pick the same one.

**Colors, sizes, prices and weights from its stand-ins** is a box on the general blank's window, there while it has
stand-ins. Ticking it puts the colors and sizes all of them come in on the general blank, each at the highest vendor price
and MAP and the heaviest weight of theirs. They are only in the window until you save: take out any you don't want.

- A color counts when every stand-in in use has it, under the same or a similar name (see below). Two names for one color
  come in under the plain one, “True Navy” and “Dark Navy” as “Navy”, and the window says which it took as one, and which colors aren't in all.
- They are worked out again when you tick or untick a stand-in, and when you open a general blank that has none yet.
  Otherwise a color you took out stays out, and one a stand-in gets later isn't added: **Put in their shared colors and
  sizes** does that.

While it is ticked, each color and size of the general blank is kept at or above its stand-ins:

- The vendor price and MAP are at least the highest stand-in's, and the weight (used for shipping) at least the heaviest
  one's. One stand-in with that color and size is enough to count; sizes no stand-in has are left alone.
- Colors and sizes match as they do on the order pages: see **Which color fills which** below. A stand-in with no vendor
  price counts at its average cost. Archived ones don't count.
- It is checked when you tick the box, when a stand-in is added, and whenever a price, weight, size or color of either
  blank changes: typed, from a file or a vendor, by a receipt, or by a merge.
- Nothing is ever lowered. When a stand-in gets cheaper or stops standing in, lower the general blank yourself, down to
  its dearest stand-in.
- Products, orders and quotes keep their prices. Products using the general blank are flagged to price again, as after
  any vendor price change. One that is now below the blank's MAP can't be saved until its price is raised.
- Each raised price is in the blank's price history, and the Audit log has each raise, MAP and weights included.
- The box stays ticked if the last stand-in is taken off, for the next one added, unless you untick it first.

**Order optimizer** (Inventory → Blanks to order, for roles that see its prices) works out which garments fill the open
orders for the lowest landed price: the whole list at the vendors' prices, plus each vendor's shipping, before tax.
Shipping is nothing once an order reaches the vendor's free shipping, else the vendor's **Flat-rate** (Manage vendors).
A vendor with neither has a box to type what it charges, and until you do, its options are never shown as the lowest.

- It shows the five best options with their totals, what each costs over the lowest and against the list as it is now,
  and what to buy. Every combination considered is listed under them.
- It follows the page's **Use stock on hand first**, **Include unpaid orders** and **Include restock** boxes, and counts
  the blanks that have no stand-ins, since they help reach free shipping.
- One garment fills every size of a blank, unless you tick **Let each size use a different garment**, and every order
  for it. Picking a garment by hand for a single order (a few pieces on the shelf, say) can come out lower still.
- Lines with a garment already picked stay as they are, unless you tick **Reconsider garments already picked**. Lines
  partly made always keep their garment.
- A garment that doesn't come in a size, or that has to be bought and has no vendor or price, is left out, with the reason.
- Up to 5,000 combinations are priced. With more than that, the most promising ones are, and the window says so.
- It changes nothing. Pick the garments on the order lines with **Choose garment**.

## Blanks from vendors, and their prices

**Vendor prices** are kept apart from what your stock cost. On a blank's form each color and size has a
**Vendor price** (what the vendor charges now) beside a read-only average cost (what what's on the shelf
cost, landed). Typing a new vendor price never rewrites the average. **Same for all colors**, **Prices
are current**, **Price history…** and **Re-work average cost** are there too. When a vendor price
changes, every product priced on that blank is flagged (the catalog check, and on the product) until
you update its prices or click **Prices still OK**. Every 30 days the morning roll-up and Communications
list the blanks on products for sale whose prices haven't been checked.

**Blanks from a vendor's file:** Blanks → **Import → Vendor product file — new blanks…** (or **— update
prices…**) reads SanMar's product file (SDL CSV) or S&S's Data Library (Products + Styles .xlsx).
Pick the styles; each comes up for review — colors, sizes, prices per color, description, features and
photos (from a folder of the vendor's images on your computer, or downloaded from the vendor) — and
nothing changes until **Create / apply**. An update only takes what you tick, and never touches stock
or average cost. Prices are for one piece: a price per dozen is divided by 12, and one per case by the file's
pieces per case, when the file says the price is per case (**Price UOM**, or "100 / case"). A column that may say how the
item is sold (**UOM**, **Unit**) leaves a case's or a box's price as written, and the review shows the unit beside
it: check those. When how many pieces a price is for isn't certain, or there is no price (or a 0), the size
shows **no price** with the reason: nothing is saved for it, and a price the blank already has stays. The
same goes for a connected vendor and for the blanks CSV (an optional **uom** column says the unit). On a product, **Copy from blank** brings in the blank's description and features.

**Live from a vendor (PromoStandards):** Settings → **Vendor integrations** (admins) connects suppliers
that offer PromoStandards web services, with a login the vendor gives you, stored encrypted (it needs
the `VENDOR_CREDENTIALS_KEY` secret — see [accounts-and-keys.md](accounts-and-keys.md)). Then Blanks →
**Connected vendor → Refresh prices and colors…** and **Look up a style → new blank…** bring live data
into the same review. (The Connected vendor menu appears on Blanks only once a vendor is connected.)
A blank made or updated from a connection stays linked to it. Each connection's **Logs…** (admins) lists
every call to the vendor's web services — when, what, the answer or the vendor's error, how long — with
the full request (the password blanked) and response; logs are kept 30 days. A picture a vendor repeats on
every color (a catalog shot) isn't taken as any one color's, and SanMar's parts each bring their own color.

**Ordering blanks from a supplier** (admins): on Blanks to order, a supplier whose connection offers
PromoStandards Purchase Order gets **Order from <supplier>…**. The window checks each line's part and
the supplier's stock, then places the order, shipped to your ship-from address (Global settings →
Ship-from), and marks the order lines "blanks ordered" with the PO number. PO numbers start with the
Business profile's **Purchase order prefix** (blank = `PO`), then the date. The supplier's shipment
notices become blank shipments — in the morning roll-up and on **Check shipments** — and **Receive…**
fills in Receive order. An order can come in parts: a line is marked shipped once the supplier says all its
pieces are on their way, and the order shows how many of its pieces are. When a notice gives a tracking
number but not what is in the box, nothing is marked: the order says **part shipped, supplier didn't say
which**, and you can tick the lines yourself under **Blank shipped**. It says the same, with what the supplier
named, when that is none of your lines (a substitute, or a blank changed since). Such a box stays on every order
waiting for something from it until you tick its lines there, press **Remove** there, or the supplier says more. The
window only changes the orders it shows: a box shared with another order stays as it is there. When only some of a
line's pieces were reported and you know the rest are coming too, tick **All pieces … are on their way**.

What you say about a box on an order (ticked, unticked, removed) goes before what the supplier says, until the supplier
reports something new in that same box: a part it hadn't named there, or more pieces of one than it ever said (also when it
says fewer of another at the same time). The same report again, or one that says less, leaves your word as it is. When the supplier says the whole
order has shipped, every line is marked, except in a box you said it isn't in: remove one of two boxes and the lines stay
marked by the other, remove both and they aren't marked any more.

Each morning's check asks about every open order once. With a lot to look up, customers' deliveries and blanks on their way
each have their own share of every run and the suppliers get what is left, so it goes on for up to four more hours. It goes
round your suppliers, the orders longest without a look first, so one that can't be reached, or has no shipment service, doesn't
keep the others waiting. **Receive…** leaves the cost empty for a line with no price on
file: enter it from the invoice, or 0 if it was free. A line whose blank isn't linked to a connection is named under the table.
Suppliers turn ordering on separately (SanMar after a test order on its test service), and it charges
the payment method the supplier has on file for you — S&S needs an **integration payment method** (card
or bank) in your S&S account settings first. **A supplier's test service isn't a promise**: one has
placed a real order. On a test connection the PO number starts `TEST-` and the order says "TEST ORDER —
DO NOT PROCESS OR SHIP", but a supplier's system may ignore both, so check with the supplier. **Mark
cancelled…** records an order you cancelled with the supplier (it doesn't contact them): its lines that
haven't shipped or arrived go back on Blanks to order, and its shipments stop being checked.

**When the supplier gives no clear answer** (no reply, an error page, "already submitted"), the order is
shown as not known, and its lines stay on Blanks to order. Look it up with the supplier first. If they
have it, press **It went through**: the lines it covers are marked ordered. If they don't, send it again.
Only a plain refusal from the supplier is shown as refused.

**An order changed after its blanks were ordered or came in** goes back on Blanks to order for the
difference only: raise a line from 3 to 5 and 2 are to buy. Pieces an edit frees stay with the order
they are on, and cover the next line that needs them. An order already marked made that gets more
pieces is no longer marked made; the pieces already made stay made.

**Brand rules:** some brands may only be resold on the supplier's terms — most only decorated, and a
large order (100 pieces of one style by default) only after the supplier approves the logo. Catalog →
**Brand rules** (managers read it, admins change it) starts with the brands SanMar and S&S publish as
restricted — verify each with the supplier you buy it from — and per brand sets the large quantity,
whether it must be decorated (with categories that may be sold plain), whether a large order needs
approval, a note, and the logo concerns. A product on such a brand is flagged by the catalog check, an
order with a large quantity of one style gets a **Supplier review** pill, and Blanks to order marks it.
**Price rule:** Brand rules also sets a price over MAP — dollars or percent, generally and per brand.
The setup wizard and the product form's **Work out the prices from the blank's cost or MAP…** start a
blank with a MAP at that price, and a price under the rule (but not under MAP) is a warning on the
Pricing panel, Price analysis, the Products list and the catalog check. **Show price impact…** lists
every product price on a blank with a MAP, in every shop — before, after the rule, and the change — and
a manager can apply the ticked prices (then Publish each shop).
A manager records the supplier's approval on the product's form, with the supplier's reply attached;
**Order from <supplier>…** refuses a large quantity without one unless an admin gives a reason
(audited).

**The vendor list:** every vendor box — a blank, Receive order, Import from PDF, Mark blank ordered, a
transfer sheet, an expense — picks from one list (**Manage…** beside the box, for a manager), so one
supplier isn't spelled two ways. Each vendor can be **For blanks** (offered where a blank's vendor is
chosen and in Blanks to order), carry its free shipping, or be **Hidden** (no longer offered, kept on
its records). Records keep the vendor's name, so renaming a vendor renames every record that names it;
a vendor can be deleted only while nothing names it. A name that isn't on the list is refused (the
expense CSV import leaves it blank, the blank CSV import flags the row). The first upgrade builds the
list from the names already in use.

**Reorder points and free shipping:** a supplier charges marked-up freight on a small order, so keep
the blanks you sell most in stock and top each order up to the free-shipping amount. The blank form's
**Keep** column is a reorder point per color and size ("keep at least N" not set aside); Blanks shows
a chip and a **Below reorder point** filter, and Blanks to order adds the restock under each row's
count, with an **Include restock** box — change a row's restock or leave it out (✕), and ↺ puts the
suggestion back. Restock you've already ordered (from the Order window, or **Mark as ordered**) isn't
suggested again until it arrives. Each vendor's free shipping — a dollar amount ($0 = every order ships
free) or a piece count, or none — is set on the vendor in the vendor list (✎ on its Blanks to order
block, or **Manage…** beside any vendor box); SanMar and S&S start at their published $200. **Get me to free shipping** fills an order up to it: reorder
shortfalls first, then your best sellers (by the last 90 and 365 days), plus anything you add — then
Copy / CSV, Mark as ordered, or continue to the Order window.

**MAP (minimum advertised price):** S&S's files (`MAPPrice`; $0.01 means none) and SanMar's
(`MAP_PRICING`) carry each size's MAP, and it can be typed on the blank's form. A product's price for a
size can't be below the MAP of the blank sizes it's linked to (the highest across a color group's
colors): saving such a price is refused, and so is a link that would cause it. A product left below a
MAP that rose later is a catalog error, flagged in Price analysis, on the Products list (**⚠ Below
MAP**) and in the morning roll-up. PromoStandards has no MAP, so a refresh from it leaves MAP alone.
MAP is the vendor's public price, so staff see these warnings too.

**Color price groups:** a configurable product's colors can be grouped, each group with its own price
per size — heathers dearer, white cheaper (the product form's **Color price groups**, with **Suggest
from blank prices**). A color in no group keeps the product's own price.

**Weights:** each color and size of a blank can have a weight (the blank form's Weight column, filled
in from S&S's and SanMar's product files and from PromoStandards). Shipping quotes and package
weights use it for every product linked to that size; a weight typed on the product overrides it.

**The parcel:** a customer's quote and the order's shipping label start the same way: the smallest of the shop's own
**Package sizes** the items fit, and the items' weight plus the empty box's. A label goes by the order as it is now, so a
cancelled line isn't in it. A box saved in the order's **Shipping information**, or a weight someone typed there, comes
first, and both can still be changed in the label window. The two weights can differ where a product goes by its blanks'
weights and the sizes weigh differently: the quote isn't told which sizes are in the cart, so it takes the heaviest,
while the label takes the size ordered.

**Importing a vendor's invoice PDF:** a line for a color or size the blank doesn't have yet is added to
the blank (nothing in stock, no cost) instead of being left out.

**Embroidery files** in any format are accepted as a design's files; a known stitch format can't be the
editable design file and a known project format can't be the machine file. A design version needs its machine
file; the editable design file is optional (the versions list shows — where there's none). These machine files get needle
stops, a stitch count and a preview:

| Format | Machines | Thread colors in the file |
|---|---|---|
| `.dst` | Tajima | Only when the design software wrote `TC:` thread lines in its header |
| `.dsb`, `.u01` | Barudan | No (needle numbers only) |
| `.dsz` | ZSK | No (needle numbers only) |
| `.exp`, `.stx` | Melco, Bernina, Data Stitch | No |
| `.tap`, `.10o`, `.gt`, `.inb`, `.ksm`, `.max`, `.emd`, `.new` | Happy, Toyota, Gold Thread, Inbro, Pfaff, Elna, Ameco | No |
| `.pes` | Brother, Babylock | Yes — version 5 and later list each thread's brand, number, name and color; older ones a Brother chart color |
| `.pec`, `.phb`, `.phc` | Brother | Yes — a Brother chart color |
| `.jef` | Janome, Elna | Yes — a Janome chart color with Janome's thread number |
| `.sew` | Janome (older) | Yes — a Janome chart color |
| `.vp3` | Pfaff, Husqvarna Viking | Yes — each thread's brand, number, name and color |
| `.hus` | Husqvarna Viking | Yes — a Viking chart color with Viking's thread number |
| `.shv` | Husqvarna Viking | Yes — a Viking chart color (larger `.shv` files can't be read yet) |
| `.xxx`, `.pcs` | Singer, Pfaff | Yes — a color for each thread |
| `.pcm` | Pfaff | Yes — one of 16 plain colors |
| `.tbf` | Tajima | Yes — a color for each needle |

`.vip`, `.csd`, `.sst` and `.fdr` can be stored but not previewed (no public description of them exists), and
neither can design-software files such as `.emb`, `.jdx` or `.art`.

When the machine file names its threads, the preview starts in the file's own colors and each needle stop
the file names gets the matching thread from the thread catalog: the same brand and thread number first,
then the same name for a maker's chart color, then the exact same color. A stop whose color matches nothing
in the catalog is flagged red, **Not in thread catalog**, with the three closest catalog colors to pick from;
a picked thread with none on hand (when the shop keeps thread stock) is flagged amber, **None on hand**. Any
stop can still be given any thread: a match only fills a stop that's empty, never one picked by hand or
copied from the previous version.

## Digital products: selling files

A product can be sold as **files the customer downloads**: a digitized design in the formats people
ask for (DST, PES, JEF…), a PDF of instructions, or a zip with all of them. Tick **Digital product** on
the product's form. It then needs no blank, no design and no shipping, and has one price.

- **Files:** once the product is saved, upload its files on the form (any embroidery format, PDFs and
  zip files, up to 20 MB each, at most 20), or add a design from the Designs library (its latest
  version's file). They're kept in the private `DESIGNS` bucket.
- **In the shop:** it shows **Instant download**, but only once it has at least one file. Until then it
  isn't shown, and its product lists the problem. While Digital products is switched off, no digital
  product is shown. A cart of only digital products skips the delivery step. A mixed cart is delivered
  as usual for the rest, and the files add nothing to the parcel.
- **Once the order is paid** each file is granted to the order, with the limits as they are then:
  - Card payments are paid as soon as Stripe confirms them, and the customer lands straight on the
    order's **download page**.
  - For Venmo, Zelle or check, the files are granted when you record the payment (Mark paid or Add
    payment).
- **The email:** the customer gets one **"Your downloads"** email with the link. The files are attached
  too when they fit (10 MB in all by default: mailboxes refuse messages over about 25 MB, and attaching
  makes files a third bigger). Over that, the email says they're too large to attach and to use the link.
- **Limits:** the link works for a number of days, and each file can be downloaded a number of times
  (7 days and 5 downloads unless you change them in Global settings → Features → Digital products, or
  on the product). Blank means no limit. Emailed files don't use up downloads. A broken download can pick up where
  it stopped without using another: up to ten times in the day after a download, from the same network.
- **An order of only downloads** has no stages: there's nothing to make, pack or ship. It goes from
  received to paid to completed: once it's paid, its row offers **Mark completed**, with no stage list,
  shipping or rush. It isn't in Run order's backlog either. An order with downloads and other items
  goes through its stages as usual for the rest.
- **On the order:** once it's paid, **Resend downloads** on its row emails the customer a new link, with
  the files when they fit; the old link stops working. **Downloads…** shows each file's downloads and
  expiry, with the same **Resend link**. **Reset downloads** sets the counts back to 0 with a new expiry.
  **Revoke** stops the downloads; voiding the order does too. A refund doesn't revoke on its own: use
  Revoke if you want it to.

The download link is the customer's key: there's no sign-in. It's long, random, specific to the order,
and never cached or indexed. Every download is logged with the time and the customer's network, in case
of a dispute. Whether digital goods carry sales tax depends on the state: the product's **Taxable**
box decides it here, as for any product. The desktop version doesn't sell online, so it has no digital
products.

## Pricing: what an item costs and leaves

Managers see, on a product's form, what each item costs the shop under its price and what's left:
the blank (its vendor price, else the average cost), the card fee, sales tax, transfers (the reorder QR,
printed transfers and the product's own **DTF / transfer cost per item**) and **Shop supplies per
item**. Give it a **Run time** and it shows the hourly rate too (or the average of its timed runs on
Run order). When sales tax is added on top of your prices, the tax isn't a cost; the card fee is then
on the price plus the tax.

Global settings → **Pricing** sets the card fee, the default supplies cost and two optional targets —
**Target income per item** and **Target effective hourly rate**. Meeting either target is enough: a price
is below target only when it misses every one that applies (the hourly one needs a run time). Such a product is flagged
on its form, on the Products list, in **Price analysis** (on Manage catalog and the Products list) and
by the catalog check, and the morning roll-up lists products that slip below one (a blank's cost, a fee
or a target changed). Staff can edit products but don't see costs and margins.

Once a **shop rate** is saved (Finance → Shop rate, [operations.md](operations.md#shop-rate)), each item
also carries its share of the business's **overhead**: its run time × the overhead per hour, shown in an
**Overhead** column, and the income is what's left after it. The hourly target is then the rest of the
shop rate (your pay and profit per hour), unless you type your own **Target effective hourly rate**.

## Printed transfers and mockups

A product can carry **Printed transfers (DTF)** at fixed locations — a crest on the back of an
embroidered shirt. They're part of its price; the customer doesn't choose them. Every order line gets
them, so the Run order's transfer cards, transfer stock and cost of goods handle them like the reorder QR.

Mockups work for any product, not only configurable ones: the product form has a mockup table per
location, with the graphics offered there and its printed transfers. A plain product's embroidery comes
from its designs, which have no location, so **Embroidered graphics (for mockups)** names the
embroidery graphic to picture at each location — for pictures only, never the order or the price.

## Decoration types and the Run order

**Settings → Global settings → Decoration types** is where the shop says what kinds of work it does:
Embroidery, DTF transfer, Screen print, Vinyl / heat transfer, DTG and Sublimation. A new or existing
install starts with Embroidery and DTF ticked, as before, and at least one must stay ticked. Under each
ticked type are its prices ([configuration.md](configuration.md#global-settings-in-the-admin-stored-in-the-database)).
Product and graphic pickers, the new-product wizard, the Run order's buttons, the menus (Transfers
follows DTF; Machines, Threads, Hoops, Machine files and the stitch tools follow Embroidery, as well as
the Run order and production feature) and the shop page's "Embroidered / Printed (DTF) / Screen printed / Vinyl /
DTG printed / Sublimated" labels all follow what is ticked. A type switched off is hidden from choosing,
never from what already exists: an old product, order line or graphic still shows it, marked
"(switched off)".

**The Run order** (Run order in the menu; an old bookmark to the transfers page opens it with the DTF
button on) is one list of every piece of work still to do, each card tagged with its type:

- **Quick buttons** at the top: **All (n)** and one button per type with its count. A type switched off
  but with cards left still has a button, marked "(switched off)". The choice is remembered on your
  account, so it follows you to another computer.
- **Order by**: Due date (the default: soonest first, orders with no date last, then the order date),
  Order date, Customer / shop, Type, or Blank (the blank's type, then the blank, colour and size, with
  headings, as embroidery was always grouped). The choice is remembered. Cards still waiting on a blank
  or transfers come after the ready ones and are greyed, with what they are waiting on.
- **Embroidery** cards are the same job cards as before: piece by hooping, machine, needles, timed runs.
- **DTF** cards are the same transfer cards as before, with **Mark transfer received**, **Mark transfers
  applied** and **Mark made**; with the DTF or All button on and DTF cards to print, the toolbar shows
  **Gang sheet totals** and its CSV (**Download CSV** is greyed out when nothing is left to print).
- **Screen print, vinyl, DTG and sublimation** cards show the garment, blank, locations with pictures,
  quantity and due date. **Start** marks the work begun (with **Undo**) and **Mark made** marks every
  piece made, using up the blanks as Mark manufactured does. A line that is also embroidered says
  **Mark done** instead, and only records this part; the embroidery is finished on its own cards.
- **Paid, not yet run** above the list now has a Type column.
- Every card has **Open order** and **Print job ticket**, and a scanned job ticket shows that order's
  cards ([operations.md](operations.md#job-tickets-and-scanning)). With the Time clock on, Start and Mark
  made also record the job's time ([operations.md](operations.md#the-time-clock-and-timesheets)).

The page is part of the Run order and production feature, and a role needs the Run order or Transfer permission to
open it; it shows only the types that role can see. Start and Mark made need the Mark made permission.
Every one is in the audit log.

**Pricing by type.** *Embroidery by stitch count*: with **Price by stitch count** ticked, the price is
the stitches (at least the minimum) × the price per 1,000, never less than the minimum price. On a quote
line, **By stitches** asks for the count (filled in from the product's design when it has one) and sets
the price each. *Screen print*: colours × the price per colour × locations each, plus a screen setup for
every colour at every location (the lower reorder setup when it's a reorder). On a quote line **Screen
print price** adds the per-piece price to the line and adds a **Screen setup** fee line. *DTF, vinyl, DTG
and sublimation*: the price per location, once per location, and a setup fee. Cost per piece goes into
Pricing analysis, which shows the decoration cost with the type's name.

**Outside digitizing.** When a design is sent to a digitizing vendor, record it on the order (or, for a
saved quote, under its fee lines): **Send to digitizer** takes a name, the vendor (those ticked
**Digitizes designs** on the Vendors page come first), the date sent, the date it came back, the cost and
a note. Tick **Record the cost as an expense** and an expense in a "Digitizing" category is made for the
cost, tied to the order; that needs the Expenses permission and an open month. A record can be edited, and
deleted once its expense is gone. It needs the digitizing permission (Admin and Manager full, Back office
edit, Production read).

## Finished stock

Pieces made ahead — a shop's caps already embroidered and on the shelf — are **finished stock**. On
Manage catalog → the shop → Products, a product's **Stock** button opens its stock window:

- **Make for stock** takes the linked blanks out of blank stock — and the transfers each piece carries
  (its printed transfers, the reorder QR, a transfer graphic picked for it) out of transfer stock — and
  adds the finished pieces at their cost. It isn't cost of goods yet; that's counted when a piece is
  sold. Transfer stock isn't a limit: it can go below zero until the sheet is received, and the stock
  window says what's short.
- **Correct count** sets the number on hand after a count. A product made with no blank (a patch) has
  no blanks to take out, so its count is entered this way.
- **History** lists every change, and each can be voided (a Make for stock entry puts its blanks and
  transfers back).
  Entries in a closed month can't be changed.

An order from the shop page, or a local sale, for a size that's in stock is **filled from stock**
automatically, at the moment it's paid (or set to pay on delivery, or its Net 30 PO is accepted): it skips
the blank, design and making steps, and the order lines say "From stock". If the pieces have gone by then,
the order is made as usual. Until it's paid an order holds nothing, unless you choose **Set aside stock…**
(see [Blanks from stock](#blanks-from-stock)); if its payment is voided, pieces not yet pulled go back on
sale. The pieces are set aside until the order is marked made (a local sale is handed over, so at once), then
leave stock with their cost. Cancelling or voiding before it ships puts them back, and two orders can't
both get the last piece. A personalized line, or one with the customer's own design, is always made,
never taken from stock. Each version of a product has its own stock.

A product with color and graphic choices is stocked per **combination**: the garment color, the graphic
(and ink) at each spot, and the size — "Navy · Left chest: Crest (Gold) · M". The stock window lists
each combination you have and has **Add stock of a combination** to make or count a new one; it's
checked the way an order's choices are. An order is filled from stock only when its color, graphics,
ink and size all match, and the shop page shows "N in stock" once the customer's picks match.

Blanks bought for testing or shop use are marked **For testing / shop use** on the blank (TESTING on
the Blanks screen); they're used up with Write off → testing. Every write-off records why: testing,
damaged, lost or other. Reports → **Inventory & COGS** shows the three groups — blanks for sale, blanks
for testing, finished stock — with cost of goods split into blanks used on orders and finished stock
sold, write-offs by reason, and a roll-forward that says whether it adds up (transfers pressed onto
finished stock come into it from the Transfer sheets section, where they're shown as "Into finished
stock" rather than cost of goods). Periods & Export's
year-end files carry the same figures, with an "Inventory by group" file.

## Invoices

Orders → **Send invoice…** (on any order that still owes), or "Email the customer an invoice" on the
Local sale form, emails the customer a link to an invoice page on the shop's own address. On it they
see the lines and what's owed, choose how they'll get the order — the shop's pickup and delivery
options, or carrier rates for their address — and pay by card, or see how to pay by Venmo, Zelle or
check (from Global settings → Business profile). Their delivery choice is written to the order: the fee
comes from the shop's list or a signed carrier rate, never from the page, and the sales tax follows the
address. "Shipping — cost to follow" is only offered when no box fits the order. The choice can't be
changed once the order is paid, shipped or in a closed month, or when the invoice was sent with the
delivery fixed. Sending again keeps the same link and renews it for 60 days (tick **Make a new link** to
replace it, so a link that went to the wrong person stops working); the customer's choice is
in the morning roll-up. On a Net 30 order the page shows the terms and takes the customer's PO number
(see "Net 30 at checkout" below).

Each discount code on the invoice page has a **Remove** button while the codes can still change (the same
rule as adding one: not once the order is paid or locked); the page redraws with the new totals and says
"Code removed." A code that made shipping free shows as "Free shipping (code SHIPFREE)".

## Customers

**Customers**, next to Orders, keeps one record per customer: name, company, email, phone, address
and notes, with the customer's orders across every shop, how many there are, what they've spent
and what they still owe. (The amounts are shown to the roles that see order totals.) Each order
number opens that order.

- **Where they come from.** Every order with an email address is linked to the customer with that
  email, and a customer is made the first time an email is seen. Capitals and spaces around it
  don't matter. An order whose contact is a phone number, or empty, has no customer. Orders you
  already had were linked the same way when this was added. A test order joins a customer that
  exists but never makes one.
- **Net 30.** **Allow Net 30** on a customer's page lets them pick Net 30 at checkout, and **Terms
  (days)** gives them their own number of days (blank: the Global settings default). See "Net 30 at
  checkout" below.
- **The list** searches name, company, email and phone as you type. Archived customers are hidden
  until you tick **Show archived**.
- **+ New customer** needs a name or a company. Two customers can't have the same email.
- **On a local sale**, type in the **Customer** box and pick one: the name and contact are filled
  in and the sale is linked to that customer. Change the email afterwards, or press **Clear**, and
  it is linked by its email like any other order. **New sale for this customer**, on the
  customer's page, opens the form with them picked.
- **On an order**, the customer's name opens their page. **Link to a customer…** puts an order
  that has none (or the wrong one, after **Unlink customer**) on a customer you search for. Linking
  or unlinking changes only whose history the order is in; the order's own name, contact and tax
  stay as they were. A voided order keeps the customer it had.
- **Archive** hides a customer from the list and keeps everything. An archived customer's later
  orders are still linked to it. **Restore** brings it back.
- **Merge into another customer…** is for duplicates — the same person under two emails. Every
  order moves to the customer you choose, after a confirmation that says how many. Blanks on that
  customer (email, phone, company, address, notes) are filled from the one merged away, and
  nothing already there is overwritten. The merged record is archived, and a later order with its
  email goes to the customer you kept. A merge can't be undone. A tax exemption is not carried
  over ([sales-tax.md](sales-tax.md#tax-exempt-customers)).

There is no customer sign-in: the records are for the back office, and nothing about them is sent
to the storefront.

## Quotes

**Quotes**, next to Customers, is for an order you price before the customer says yes: a team's
shirts with a setup fee, say. A quote belongs to one customer (a customer record — make one first
if they're new) and one shop, and is numbered Q-00001, Q-00002 and on. **+ New quote** asks for
both; **New quote for this customer**, on a customer's page, starts one with them picked, and the
customer's page lists their quotes. The list filters by status and shop, and searches as you type.

A quote has a title, a **message** to the customer, an **internal note** they never see, an
**expiry date** (the last day it can be accepted; leave it empty for none) and up to 100 lines:

- **A product** from the shop — including a configurable one, with its colour and a graphic at each
  location as in a local sale, shown under the line and on the emailed quote — with its size, quantity (up to 5,000) and personalization, priced
  as a local sale would be: quantity breaks count every product line on the quote
  ([Quantity breaks](#quantity-breaks)), and the line shows the list price, the break and the price
  each. A price of your own for the line needs the payments permission (payments, discounts and
  refunds) at Edit. When embroidery is priced by stitch count, **By stitches** sets the price from a
  stitch count, and with Screen print on, **Screen print price** does it from colours and locations
  ([Decoration types](#decoration-types-and-the-run-order)).
- **A custom line**: a description, quantity, price each, and whether it is taxable.
- **A fee**: setup, digitizing, art or other, with a description and one amount, taxable or not. A
  fee is charged once, whatever the quantity. A saved quote also lists the **digitizing** sent out for
  it, with its vendor and cost.

The totals follow each **Save**.

**Send** emails the customer a link to the quote on the shop's own address, with your message: to
the customer's email, or another address you type. On it they see the shop, the lines and fees (a
line with a break shows the price it was), the totals and the expiry date, and can **Accept** it
(after a confirmation) or **Ask for changes** with a message. Each answer is emailed to you.
Sending fixes the prices: a product's price or break changed afterwards doesn't change the quote,
and neither does the tax rate ([sales-tax.md](sales-tax.md#quotes)).

- **Once sent, a quote can't be edited** (only its internal note) — until the customer asks for changes. Their message is
  shown on the quote; change it, **Revise** (which saves it), and send it again. Sending again
  keeps the same link; tick **Make a new link** to replace it, so the earlier one stops working. To change a sent quote they haven't answered, cancel it and make a new one.
- **Accepted** — the customer's yes makes the order straight away and, when the site sends email,
  emails them its invoice ([Invoices](#invoices)) to choose delivery and pay. **Convert to order**
  does the same from the back office (tick the box to email the invoice), when the customer says
  yes another way.
- **The order** is a local sale in the quote's shop, linked to the customer, at the prices and
  with the tax quoted ([sales-tax.md](sales-tax.md#quotes)). Each fee becomes a line of its own ("Setup fee — …").
  The order shows **From quote Q-…**, and the quote links to the order. A quote makes one order:
  converting it again only gives you the same order, and the customer's link, once accepted, names it.
  Staff can convert a quote whatever its expiry date; only a cancelled one can't be.
- **What can't be accepted:** a quote that has expired (from the day after its expiry date, in the
  business's time zone), was cancelled, or has already become an order. The link says which.
- **Cancel quote** (Manager and Admin by default): the customer's link then says it was cancelled
  and can't be accepted. A cancelled quote stays in the list.

Making a quote needs the Quotes permission, and converting one also needs to be allowed to enter
orders ([operations.md](operations.md#users-and-roles)). With the Quotes feature switched off, the
page is hidden and the links answer "Quotes aren't available."

A local sale takes as large an order as a quote: up to 5,000 pieces a line and 100 lines. The shop
page keeps its own limits — 50 of an item at a time and 20 lines in the cart, with a note to contact
the shop for more.

## Fundraising

A team, school or club shop often raises money for the group: part of every sale goes back to it. A
shop's settings (above) can say how much, so the admin works it out for you instead of you doing it
by hand:

- **None** — the default.
- **Percent** — a percentage of each item's price, from 0.01% to 50%.
- **Per piece** — an amount for every piece sold, from $0.01 to $1,000.

A fundraiser also needs **Supports** — who the money is for ("Example Boosters", up to 80
characters) — and has a **Show on the shop** tick box.

**It is inside your prices.** The customer pays the same; the amount is yours to give back to the
group. Nothing is added at checkout, and the tax doesn't change
([sales-tax.md](sales-tax.md#fundraisers)).

What each line of an order raises is worked out **when the line is priced**, and kept on the line:
an order from the shop page, a local sale, a quote turned into an order, an imported order, and a
line added or changed with Edit items. So changing the fundraiser, or turning it off, affects new
orders only; what earlier orders raised stays as it was.

- **Percent** is taken of the line's price before tax — with prices that include tax, the tax is
  taken out first — and personalization counts as part of the price.
- **Per piece** is the amount times the quantity, but never more than the line itself comes to
  before tax.
- A custom line and a fee (on a local sale or from a quote) raise nothing. A piece filled from
  finished stock raises like any other.

**Show on the shop** puts one line under the shop's name on its page: "$2.00 of every item supports
Example Boosters", or "10% of every purchase supports Example Boosters". Only that sentence reaches
the storefront, never the setting itself. Unlike the shop's other settings, the fundraiser doesn't
wait for [Publish](#publish): orders raise money by it, and the shop page shows its line, as soon as
it's saved. It is never one of the shop's "unpublished changes", and Discard changes doesn't undo it.

**Reports → Fundraising** shows what each shop raised, what you've paid the group, and what you
still owe it; recording a payout is on the same page. See
[operations.md](operations.md#fundraising-the-report-and-payouts).

## Discount codes at checkout

A shop's checkout shows a **Discount code** box, above the totals, only while some code can be used
there: switched on, not used up and not past its last day, made for that shop or for all shops — and the
Discount codes feature is on. With none, there is no box. This is worked out on every visit, so a new
code (or one switched off) shows at once, without [Publish](#publish).

The customer types the code and presses **Apply**; the totals show the discount ("Discount (SAVE10)
−$4.00") and the total less it. A code for one person needs the email typed first, and where the site sends email, the six-digit number emailed to
that address. Changing the cart
checks the code again. The order is checked once more when it is placed, and the confirmation and the
order-received email show the discount. With more than one code allowed (Global settings → Discount codes)
there is an **Add another code** link, each code has a ×, and a free-shipping code shows as "Free shipping
(CODE)". Making codes is on Leads → Discount codes ([operations.md](operations.md#discount-codes)).

## Gift cards at checkout

When the site's payment methods include Gift card (on to start) and the Gift cards feature is on, the
checkout shows **Have a gift card?**: the customer types the number, **Check** shows the balance, **Apply**
puts it on the order (up to three). The totals show "Gift card ••1234 −$x" and what is still to pay. Cards
come off after discounts, delivery and tax, and always work with a code. When they cover everything the card
step is skipped. If **Sell gift cards online** is on (Global settings → Gift cards), each shop page also has
a **Gift cards** button: pick $25, $50, $100 or a custom amount, say who it's for and write a message, and
pay by card; the card is emailed to the recipient once the payment goes through
([operations.md](operations.md#gift-cards)). The customer's invoice page also takes a discount code and a
gift card before they pay the balance.

## Net 30 at checkout

With **Net 30 (with a PO)** ticked in Global settings → Payment methods (and not turned off in the shop's
own), the checkout offers **Net 30 (approved accounts — we'll confirm by email)** to everyone, with an
optional **PO number** box ("Your PO number, if you have it — you can add it later from your invoice").
Nothing is checked as the email is typed, so the checkout can't be used to find out whose address is on an
approved account. Net 30 skips the card step.

**Held until confirmed.** Anyone can type someone else's email, so a Net 30 order from the storefront is
saved **held**: it is not on Net 30 yet, nothing is made, and it waits like any unpaid order (the order
shows **Net 30 — awaiting confirmation**, and **Confirm Net 30…**). The thank-you page and the order
email say the same thing for every address: Net 30 is for approved accounts and is confirmed first. Then:

- In a **hybrid shop**, staff review every request on desktop. No confirmation link goes out.
  Verify the customer, confirm or refuse terms, and record the payment separately when received.
- In a standalone web shop, if the email belongs to a customer whose record has **Allow Net 30** ticked and email is set up, the
  address on that record gets **Please confirm your Net 30 order** with a one-time link (`/?net30confirm=…`
  on the shop's address). The link opens a page with a **Confirm the order** button; only the button
  confirms (mail scanners open links). It works once, for 7 days, and only while the customer is still
  allowed Net 30 and the shop still takes it. Confirmed, the order is on Net 30 with the customer's days.
- Otherwise (an unknown email, a customer without Net 30, email not set up, the desktop edition) no link
  is sent. Staff with **Net 30 terms** permission open **Confirm Net 30…** on the order and either
  **Confirm Net 30** (after checking with the customer by a phone number or address you already have) or
  **Refuse Net 30**, which leaves an ordinary unpaid order. Both are recorded in the audit log.

A PO typed at checkout waits for staff to accept it ([operations.md](operations.md#net-30-terms-and-pos)).
The customer's invoice page shows "Net 30 — PO 1001 — due Dec 31, 2026", or, with no PO yet, "PO needed:
add your PO number below" and a box for it; afterwards it says "Thanks — we'll confirm your PO." Once a PO
is accepted it can't be changed there.

## Rush orders

A customer can ask for an order to be rushed. What it costs is a rule, set in Global settings → **Rush
orders** and followed by every shop unless the shop's own settings turn rush off or give it a rule of
its own (a shop's rule is part of what Publish snapshots; the global one takes effect at once):

- **Off** — rush isn't offered.
- **Fixed** — an amount.
- **% of the items** — a percentage of the merchandise.
- **The greater of the two** — the amount or the percentage, whichever is more.
- **Fee to follow** — for costs you can't know up front (overtime, expedited shipping): the customer
  asks for rush, you work out the fee and set it on the order afterwards. An optional estimate ("usually
  $15–$40") is shown at checkout.

The rule also has the words the customer ticks, an optional note, and optionally **Full payment due —
days before the needed-by date**.

At checkout, **Need it sooner?** offers the rule's fee and an optional **Needed by** date, which becomes
the order's due date (the run queues put it first). The fee is worked out on the server from the shop's
published rule; nothing about it comes from the browser. When the rule has a number of days, the order
gets a **full payment received by** date: the needed-by date less those days, never before today (in
the Region time zone).

On any order, **Rush…** turns rush on or off, sets or changes the fee (or marks it to follow), the due
date, and the full-payment date (which can't be after the due date). It works whether or not the shop
offers rush, and every change is in the audit log.

- The fee is part of what's owed. A fee still to follow never holds up paying for the rest; collect it
  afterwards, for example with Send invoice.
- **An unpaid rush fee doesn't hold up production.** An order paid for everything except the rush fee
  goes on to the Run order and Blanks to order; marking it completed still needs it paid
  in full.
- With a full-payment date, the invoice email (its subject too), the order-received email and the
  invoice page say plainly that without full payment by then the rush delivery date can't be
  guaranteed — and the invoice page says so in red once the date has passed with money still owed. The
  Orders page flags it too.
- Rush fees are on the receipts, the invoice page, the reports and exports, and the morning roll-up lists
  orders whose fee is still to set.
- A percentage fee is worked out when the order is placed; editing the items later doesn't change it
  (Rush… does).

## Customers' own designs

A product can let the customer upload their own artwork (Manage catalog → the product → **Customer's
own design**):

- **Embroidery** — you digitize the customer's image and upload the stitch file for that line (Orders
  → Edit items → Files → Order design) before Digitizing complete. The customer approves the proof
  as for a typed-in name, and Run order runs the stitch file you uploaded.
- **Transfer** — the line goes to the Run order as a DTF transfer card with the customer's image, printed as uploaded.
- **Add-on per piece** — added to the price, like a graphic's add-on. Blank means free. A
  configurable product can set its own add-on at each location (under the location, in the product's
  graphics); a location left blank uses the product's.

On an ordinary product with no design of its own the upload is **required** (and the catalog check
doesn't flag the product for having no design). On one with a design the customer can choose
**Use my own design instead**, which replaces that design on that item. A configurable product
offers **Custom — upload your own** at each location, and the customer can use it at as many
locations as they like. A configurable product that also has a design of its own offers **Use my own design
instead** too: the upload replaces the product's own design (not the graphic picked at a location), at the product's
add-on. This is a choice on the shop page; the Local sale window and Edit items offer the upload per location only.
Stitched, each of those locations gets its own order design: Files shows
an **Order design** slot per location, and each one's hooping on Run order waits for its stitch file.

What the shop page accepts: PNG, JPG or WebP, up to 10 MB, at least 500 px on the long side and at
most 10,000 px on either side. A transfer under 1,500 px gets a warning that it may print soft. The
server checks all of this again. Uploads go to the private `DESIGNS` bucket (see
[configuration.md](configuration.md)), so the setting needs file storage. An upload that never
made it onto an order is deleted after 48 hours.

The customer's file is on the order line under **Files**, with a picture; it can be downloaded but
not deleted. Adding a customer's design from the admin (Edit items, a local sale) isn't offered:
attach the file under Files instead.
