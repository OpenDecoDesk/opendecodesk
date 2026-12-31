# Configuration reference

OpenDecoDesk is configured in three places:

1. **`wrangler.toml`** — the things the Worker is attached to (database, buckets, hostnames) and
   the plain, non-secret settings (`[vars]`).
2. **Secrets** — keys and passwords, stored encrypted by Cloudflare. They are never written in a
   file in this repository.
3. **Global settings** — everything about the business itself, edited in the admin under
   **Settings → Global settings** and stored in the database.

`npm run setup` fills in 1 and 2 for you (see [setup.md](setup.md)). Most of the keys in 2 can also
be set from the admin, once the site has a Cloudflare API token
([accounts-and-keys.md](accounts-and-keys.md#setting-keys-from-the-app)). The setup questions
(**Settings → Setup questions**) fill in much of 3 from a few plain answers
([operations.md](operations.md#setup-questions)). The admin's
**Settings → Global settings → Setup status** list shows which of these are set on a running install —
only whether each is set, never its value.

Everything below was read from the code (`env.NAME` in `functions/` and `src/`); the file named in
each row is where to look.

## Bindings (`wrangler.toml`)

| Binding | Kind | Required | What it is |
|---|---|---|---|
| `DB` | D1 database | yes | Everything: orders, shops, products, payments, inventory, settings, admin sessions, rate-limit counters. |
| `IMAGES` | R2 bucket, **public** | for picture uploads | Product and shop pictures, and pictures customers attach to a design approval. Needs `R2_PUBLIC_BASE` too. |
| `RECEIPTS` | R2 bucket, **private** | for receipts | Expense receipts and vendor invoices attached to stock received. Opened only through short-lived signed links. |
| `DESIGNS` | R2 bucket, **private** | for design files and digital products | Embroidery design files, files attached to order lines, and the files digital products sell. Opened only through short-lived signed links, or a paid order's own download link. |
| `AI` | Workers AI | no | Reads a vendor PDF with a model when Blanks → Import from PDF's own reader can't (see [AI reading of vendor PDFs](#ai-reading-of-vendor-pdfs)). Without it, the import uses its own reader only. |
| `AGENT_MAILBOX` | Durable Object | for the send-agent relay | Holds jobs for the send-agent while a phone or tablet waits for the answer (`functions/_lib/agentMailbox.js`). |
| `ASSETS` | static assets | yes | Serves `public/` (the storefront and admin pages). |
| `EMAIL` | `send_email` binding | no | An alternative way to reach Cloudflare Email Service. Not declared in the shipped `wrangler.toml`; the installer uses the API-token route instead. |

Also in `wrangler.toml`: the **hostnames** the Worker serves (`routes`), and the **cron trigger**
(hourly — see [operations.md](operations.md)).

### AI reading of vendor PDFs

Blanks → Import from PDF first reads the PDF itself, by its layout (tuned to S&S and SanMar invoices).
When that finds nothing, a line has no price or total, or the lines don't add up to the subtotal printed
on the PDF, the PDF's text is sent to a Workers AI model (named at the top of
`functions/_lib/invoiceAi.js`). The preview's **Read with AI** button does the same for any PDF. Only the text goes:
the PDF is read in the browser, and the model runs in your own Cloudflare account. Nothing is saved
until you check the lines and save Receive order. Each quantity, price and total the model returns is
checked against the PDF's text and the subtotal, and any that don't match are listed above the preview.

**Cost.** Workers AI is billed in neurons. Every account gets **10,000 neurons a day** at no charge, on
the free plan and the $5 plan alike. A 1–2 page invoice uses about **150–350 neurons**, and a 5-page one
about 900, on the default model (Llama 3.3 70B). On the $5 plan, use past 10,000 a day is
**$0.011 per 1,000 neurons**, so about $0.002–0.004 an invoice. On the free plan the AI reader stops for
the rest of the day (it resets at 00:00 UTC) and says so. PDFs the layout reader handles cost nothing.
Usage shows in the Cloudflare dashboard under **AI → Workers AI**.

To switch it off, remove the `[ai]` block from `wrangler.toml`.

## Plain settings (`[vars]` in `wrangler.toml`)

| Name | Required | Default | What it does |
|---|---|---|---|
| `ROOT_DOMAIN` | **yes** | `example.com` (a placeholder nobody can use) | Your domain, without `www.`. The admin is `<admin>.<root>`, each shop `<shop>.<root>`. Also used for links in emails and the default sender address. (`functions/_lib/hostConfig.js`) |
| `ADMIN_SUBDOMAIN` | no | `admin` | The admin panel's subdomain. Several may be given, comma-separated; the first is used in emailed links. |
| `TIMEZONE` | no | `UTC` | The install's time zone (an IANA name such as `Europe/London`). **Global settings → Region overrides it** when a zone is saved there. |
| `DIGEST_HOUR` | no | `6` | The local hour (0–23) the morning roll-up goes out. |
| `HYBRID_MIGRATION_PLAN` | no | — | Optional migration override for `WORKERS_PLAN`. Local snapshots are limited to 2 MiB by default and 8 MiB for `paid`. Both settings ignore case and surrounding spaces. |
| `WORKERS_PLAN` | no | — | Set to `paid` if your Cloudflare account is on the Workers Paid plan: scheduled runs, order imports and tracking checks then do more at a time (campaign emails go up to five times faster with their page closed). Left out, every run keeps to the Free plan's limits. Can be set in the Cloudflare dashboard. |
| `IMAGE_CLEANUP_DAILY_WRITES` | no | — | Daily scratch write allowance per website for image cleanup. Defaults to 40,000 and accepts positive integers up to 60,000. |
| `R2_PUBLIC_BASE` | for picture uploads | — | The public address of the `IMAGES` bucket (`https://…`). Without it, uploads are refused. |
| `EMAIL_FROM` | no | `orders@<root domain>` | The address emails are sent from. Must be on a domain verified with your email provider. |
| `EMAIL_BCC` | no | — | An inbox that gets a hidden copy of every email. Overrides the "Receipts inbox" in the business profile. |
| `OWNER_EMAIL` | no | `owner@<root domain>` | Where notices to the owner go, **if** no inbox is saved in the business profile. |
| `EMAIL_SUBJECT_TAG` | no | — | Text put in front of every email subject (for telling a test install's emails from the real one's). |
| `CF_ACCOUNT_ID` | with Cloudflare email or automatic hostnames | — | Your Cloudflare account id. |
| `CF_ZONE_ID` | with automatic hostnames | — | The zone id of your domain. |
| `CF_WORKER_NAME` | with automatic hostnames | — | This Worker's name (the `name` in `wrangler.toml`). |
| `GITHUB_UPDATE_TOKEN` | for Update now | — | A fine-grained GitHub token that can write to this site's own copy on GitHub. Saved by Global settings → Updates → Update now (a Worker secret, through the Cloudflare key), not by hand ([operations.md](operations.md#update-now)). The daily update check also uses it, when set. |
| `TURNSTILE_SITE_KEY` | with Turnstile | — | The public half of a Turnstile widget; sent to the storefront, and to the admin's sign-in page when it asks for the check. |
| `ADMIN_AUTH_GLOBAL_LIMIT` | no | `100` | Failed sign-ins allowed across the whole site, from any address, per 15 minutes. Past it, a sign-in from an address that hasn't signed in here in the last 30 days must pass a Turnstile check first; on a site without the Turnstile keys it waits for the window to end (people already signed in aren't affected). `0` turns it off, with the per-account limit. Each address also has its own limit of 10 a minute, and may use no more than a fifth of this budget (20 by default) before it is refused on its own, so one address can't lock everyone else out. |
| `ADMIN_AUTH_ACCOUNT_LIMIT` | no | `10` | Failed sign-ins allowed for one account (one email), from any address, per 15 minutes; past it, that account's sign-ins are held up the same way (a Turnstile check, or a wait), from every address, including one that signed in here lately. Counted under a hash of the email. |
| `PASSWORD_ITERATIONS` | no | `10000` | PBKDF2 rounds for each stored password: more makes a stolen copy of the database slower to guess from, and each sign-in use more CPU. The default fits the Workers Free plan's CPU limit per request; on a paid plan it can go up to `100000` (the most allowed; a bigger number is taken as that, a smaller one as `10000`). A password stored with fewer rounds is remade with the new number the next time its user signs in. The desktop edition always uses `100000`. |
| `BACKUP_HEALTH` | no | — | Optional private R2 binding for the independent monitor’s status receipt only. Never bind the backup archive itself. See [backup monitoring](file-retention.md#owner-status-and-restore-drills). |
| `LEGACY_LABEL_PREFIX` | no | — | Only for a database made by an earlier copy of this code under another name. That copy signed passwords, admin sessions, shipping quotes, card-checkout tokens and draft previews with labels starting with its own name (e.g. `myshop-…`) instead of `odd-…`; set this to that name (letters and digits) and they keep working: nobody's password is voided and nobody is signed out. New ones are made with `odd-…`, and each password is re-marked the first time it's typed, so the setting can be removed once everyone has signed in. See [operations.md](operations.md), "A database from an earlier copy". |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | with Cloudflare Access | — | Turn on Cloudflare Access checking for the admin. See the warning below. |
| `EDITION` | no | — | Set to `desktop` **only by the desktop program** ([desktop.md](desktop.md)), never on a cloud install: `localhost` becomes the admin, the storefront, carrier shipping and design approval are locked off, and actions that need the internet are refused. There, `SHIPPO_API_KEY` is set by the program when the owner saves a Shippo key, and unlocks carrier shipping, `DESKTOP_SUPPLIERS` is `on` when the owner has turned on supplier connections (Vendor integrations), and `DESKTOP_EMAIL` is `on` when the owner has set up their mailbox (Global settings → Email): email then goes out through the `MAILER` binding, which the program answers by sending over SMTP (`desktop/mailer.js`), from `EMAIL_FROM`, the mailbox's address. `DESKTOP_VERSION` is the program's version (the release's date and build number, or `dev`), shown in the admin's header. (`functions/_lib/hostConfig.js`) |
| `HYBRID_DEVICE_2FA` | no | — | Set to `required` on the website to require recent action-specific two-step approval for manual and connected pairing, replacement, resume and emergency recovery. See [Website connection](hybrid.md#require-a-second-factor-for-device-changes). |
| `HYBRID_RECOVERY` | no | — | Private desktop file storage for the encrypted website recovery archive during setup. The desktop provides it automatically. Never set it on Cloudflare. |
| `HYBRID_WORKSPACE` | no | — | Set only by the desktop program while a guided migration uses an isolated copy. It identifies the workspace and the time, size, coverage and verification of its recovery copy. Never set it on Cloudflare. |

Older names the code still reads, for installs that already use them — don't set these on a new
install: `CF_PAGES_PROJECT` (custom domains for a Cloudflare Pages deployment),
`SHIP_FROM_NAME` / `_STREET1` / `_CITY` / `_STATE` / `_ZIP` / `_PHONE` / `_EMAIL` (the ship-from
address, now a Global setting; a saved value wins).

## Secrets

Set by `npm run setup`, or one at a time with `npx wrangler secret put NAME`. `STRIPE_SECRET_KEY`,
`STRIPE_WEBHOOK_SECRET`, `SHIPPO_API_KEY`, `RESEND_API_KEY`, the two Turnstile keys and
`VENDOR_CREDENTIALS_KEY` can also be saved from the admin's setup questions, which check each key
first and write it as a Worker secret through `CF_API_TOKEN`
([accounts-and-keys.md](accounts-and-keys.md#setting-keys-from-the-app)).

| Name | Required | What it does |
|---|---|---|
| `PROXY_ADMIN_PASSPHRASE` | **yes** | The way in to a new install, and the key every user's password (without `PASSWORD_PEPPER`) and two-step secret is stored under. Without it nobody can sign in. The installer generates one and shows it once; the first sign-in with it creates the first admin, and from then on it opens nothing. Replacing it (`npm run setup -- --new-passphrase`) gets a locked-out admin back in, and voids **every** user's password and two-step sign-in (an admin resets each user's: Users → Reset two-step). |
| `PASSWORD_PEPPER` | no | A random secret of its own that stored passwords are keyed with instead of the passphrase. The installer (and the desktop program) makes one when there is none and never replaces it: a new one would void every password made under the old. Added to an install that didn't have one, nobody's password stops working: each is remade under it the next time its user signs in. |
| `SIGNING_SECRET` | **yes** | Signs carrier shipping quotes (so a customer can't change the price) the short-lived links that open receipts and design files, and a shop's draft preview link. Any long random string. A site installed with the Deploy button has none at first: it makes one and keeps it in the database until **Your domain** (Global settings) saves it as this Worker secret, after which the database copy is deleted. Meanwhile Setup status warns about it (the Worker marks that case with `SIGNING_SECRET_FROM_DB` for itself; never set that by hand). |
| `CRON_SECRET` | no | Only for starting the morning roll-up by hand (`POST /api/daily-digest` with `{"key": …}`). The scheduled roll-up doesn't use it. |
| `STRIPE_SECRET_KEY` | for card payments | Your Stripe secret key. Without it "Card" isn't offered at checkout. |
| `STRIPE_WEBHOOK_SECRET` | with Stripe | The signing secret of the Stripe webhook endpoint. **Without it, card payments are taken but never recorded on their orders** — the webhook is refused. |
| `SHIPPO_API_KEY` | for carrier shipping | Your Shippo API token: rate quotes, labels, tracking checks. |
| `RESEND_API_KEY` | one email provider | Send email through Resend. When set, Resend is used for everything. |
| `CF_EMAIL_API_TOKEN` | one email provider | A Cloudflare API token with only the Email Sending permission (used with `CF_ACCOUNT_ID`). |
| `TURNSTILE_SECRET_KEY` | with Turnstile | The secret half of the Turnstile widget. **Set it together with `TURNSTILE_SITE_KEY`** — the secret alone refuses every order. |
| `CF_API_TOKEN` | with automatic hostnames | A Cloudflare API token that can attach hostnames to this Worker. It can change your account, so give it the narrowest permissions that work (see [shops-and-domains.md](shops-and-domains.md)). |
| `VENDOR_CREDENTIALS_KEY` | with vendor connections, or email through your own mailbox | Encrypts the logins saved under Settings → Vendor integrations (PromoStandards), and the mailbox password saved under Global settings → Email (docs/email.md). Any long random string, set once: changing it makes the saved logins and password unreadable (enter them again). Without it vendors can't be connected and your own mailbox can't be used; everything else works. |
| `AGENT_TOKEN` | with the send-agent relay | Shared with the send-agent program; at least 32 characters, or the relay stays off. |

Older names still read as fallbacks: `QUOTE_SIGNING_SECRET` and `LINK_SIGNING_SECRET` (used when
`SIGNING_SECRET` isn't set; `STRIPE_SECRET_KEY` is no longer used as a signing key — an install
that relied on it runs `npm run setup`, which makes a `SIGNING_SECRET`), and
`TOTP_SECRET` (a two-step sign-in secret set by hand on the oldest installs; it is read once,
when that install's owner becomes its first user, and each user's own secret is used after that).

### Two settings that lock things when half-set

- **Cloudflare Access** (`ACCESS_TEAM_DOMAIN` + `ACCESS_AUD`): once both are set, every admin
  request must carry a valid Access sign-in or it is refused. Create the Access application for your
  admin hostname *first*, then set them. If you take card payments, Stripe's webhook address on
  that hostname needs its own exemption, and the send-agent relay can't sign in through Access
  either — see [accounts-and-keys.md](accounts-and-keys.md).
- **Turnstile**: `TURNSTILE_SECRET_KEY` turns the check on. Without `TURNSTILE_SITE_KEY` the
  storefront can't show the widget, so no order can pass. With both set, the admin's sign-in page
  also asks for the check once failed sign-ins have used up the site's budget (instead of refusing
  everyone until it runs out).

## Global settings (in the admin, stored in the database)

**Settings → Global settings.** All of these take effect without a deploy. The setup questions
(**Settings → Setup questions**, [operations.md](operations.md#setup-questions)) set most of them
from plain answers, and save them the same way, all or nothing; **Run the setup questions again**
is at the top of the page.

| Section | What it holds | Default | Notes |
|---|---|---|---|
| **Setup status** | Read-only: which of the things on this page are set. | — | |
| **Business profile** | Business name, one-line description, footer line, contact email shown to customers, phone, website, your own inbox, a receipts inbox, Venmo username, Zelle contact, "checks payable to", the **business postal address** (checks are mailed there; it is printed on customers' emails, invoices and receipts, and email campaigns can't be sent without it), a payment note (e.g. "Cash is fine at pickup"), the purchase order prefix for orders placed with suppliers. The order emails and their PDFs print the contact details and how to pay from here ([email.md](email.md)). | all blank ("Our shop" stands in for a missing name) | Live as soon as saved. |
| **Customer emails** | A pointer only: the settings for the emails customers get (PDF on order emails, Payment received, Ready for pickup, Shipped, and **Preview emails…** / **View sample PDF receipt…**) are on the **Communications** page, with the emails you get — the daily roll-up and emails right away ([email.md](email.md#emails-to-you)). | PDF attached; both emails on | Live as soon as saved. |
| **Region** | Time zone; country (`US` or `OTHER`). | time zone from `TIMEZONE`, else UTC; country `US` | Country `OTHER` makes addresses free text and turns carrier shipping off. |
| **Features** | Fourteen switches: Storefront, Run order and production, Bookkeeping, Shipping, Design approval, Digital products, Quotes, Discount codes, Gift cards, Email campaigns, Customer-supplied garments, Scheduling and capacity, Supplies stock, Time clock. A ticked one opens a panel with its settings (Run order and production: Machine files — and the Run order for every decoration type; Shipping: the Shippo key and the ship-from address; Digital products: the download limits and email; Customer-supplied garments: the waiver line printed on the garment check-in slip). | all on except Customer-supplied garments and Time clock (off); the waiver starts as "Customer's garments are decorated at the customer's risk; we're not responsible for garments damaged in normal production." | See the README. Live within about half a minute. |
| **Decoration types** | Which kinds of work the shop does: Embroidery, DTF transfer, Screen print, Vinyl / heat transfer, DTG, Sublimation (at least one). Under each ticked type, its prices, in dollars. Embroidery: **Price by stitch count**, the price per 1,000 stitches, the fewest stitches charged and the lowest price. Screen print: the price per ink colour (per location), the screen setup per colour, the reorder setup per colour, the cost per colour per piece and the most colours. DTF, Vinyl, DTG and Sublimation: the cost and the price per location, and a setup fee. | Embroidery and DTF ticked, every price 0, stitch pricing off | Saved with the other sections by **Save**, all or nothing. A type that is switched off disappears from pickers, the Run order's buttons and the shop page, but not from records that already use it: those still show, marked "(switched off)". The shop page follows within about half a minute. |
| **Payment methods** | Which of Card, Venmo, Zelle, Check, Gift card and **Net 30 (with a PO)** are offered, site-wide (a gift card is spent wherever payments are taken; Net 30 is offered at checkout only to customers whose record allows it — see [operations.md](operations.md#net-30-terms-and-pos)). Each shop can turn more off, never back on. | all on except Net 30 (off) (Card also needs Stripe) | **The one section that needs Publish** (Manage catalog → Publish) to reach the storefront. |
| **Discount codes** | **Allow more than one code on an order** (percent codes add up, capped at 100%; amount codes come off what is left; a gift card is never a code). | off (one code) | Live as soon as saved; no Publish needed. |
| **Gift cards** | **Sell gift cards online**, the amount buttons (1 to 6 amounts) and the lowest and highest custom amount. Staff can always issue cards on the Gift cards page. | off; $25, $50, $100; $5 to $500 | Live as soon as saved; no Publish needed. |
| **Payment on delivery** (under Payment methods) | Whether orders may be set to pay on delivery: their steps (blanks, digitizing, the run, packing, delivery) go ahead before they're paid, and they're completed once paid in full. **Only for local sales** limits it to the Local sale window on Orders. Each shop can turn it off or limit it to local sales, never turn it on when it's off here. Setting an order to it needs the role function **Set orders to pay on delivery** (Manager and Admin by default). | off | Live as soon as saved; no Publish needed. |
| **Net 30 terms** | The default number of days a Net 30 order has to pay (1 to 365; a customer or an order can have its own), and **Terms start**: when the invoice is sent (an order whose invoice was never sent counts from its order date), the order date, or when the order is completed (shipped or picked up). | 30 days, from the invoice | Live as soon as saved. Due dates are worked out whenever they're read, never stored, so a change moves the due dates of Net 30 orders already placed (the days only for orders without days of their own). |
| **Sales tax** | Rate, home state (or region), whether prices include the tax or it is added at checkout, and the other states you collect in, each with its own rate. | no rate: nothing is taxed; no other states | Applies to new orders. See [sales-tax.md](sales-tax.md). |
| **Ship-from address** | The sender's name, address, phone and email for shipping quotes and labels. | blank | In the Shipping feature's panel. Every field is required while Shipping is on: nothing saves until it's complete. |
| **Shipping surcharge** (under Pricing) | **Surcharge per item**: a set amount added inside every item's price, in every shop and in local sales, quotes and order edits (not on downloads or items priced at nothing). Customers only see the total price. **Give a large order discount**: when the blanks a shop order must buy reach free shipping at every vendor they come from (Manage vendors), the order's whole surcharge comes off as "Large order discount". See [operations.md](operations.md#shipping-surcharge-and-large-order-discount). | $0 (off); the discount ticked | Shop prices change as soon as it's saved — no Publish. Orders already placed keep their prices. |
| **Machine files** | Whether delete buttons are shown on the Machine files page. | off | In the Run order and production feature's panel. |
| **Scheduling** | The chunk size work is planned in (10, 15 or 20 minutes; every job rounds up to whole chunks); for each decoration type that is on, the setup minutes per job and the machine minutes per piece; the handling minutes per piece for a product with no run time; the stitches per minute for a machine that hasn't said; the default vendor shipping time (each vendor can have its own, in Manage vendors); the ship days; and how many weeks to plan (1 to 12). See [operations.md](operations.md#scheduling-settings). | 15-minute chunks; embroidery 10 setup / 0 per piece, DTF 5 / 0.5, screen print 30 / 0.5, vinyl 5 / 2, DTG 5 / 2, sublimation 5 / 1.5; 2 handling minutes; 700 stitches a minute; 5 business days for a vendor's blanks; Monday to Friday; 6 weeks | Shown with the Scheduling and capacity feature. Live as soon as saved; the plan is worked out again each time it is read. |

Settings kept elsewhere in the admin: **package sizes** (Catalog → Package sizes), the **accounts
that postage is paid from and Stripe pays out to** (Finance → Accounts & money), and each shop's
own settings (Manage catalog → Edit) — delivery options, payment methods (with the shop's own Net 30
tick), the soonest-date line in the cart and any set delivery dates (a group's meetings, see
[operations.md](operations.md#set-delivery-dates)), order deadline, tax exemption. Each vendor's own
shipping time is in Manage vendors. People's and machines'
hours for planning are on the Capacity calendar (Production → Capacity calendar), a machine's stitches
per minute and heads on its form (Production → Machines), and each user's hourly rate in their window
(Settings → Users).

The database also keeps a few values the site maintains itself in the same table
(`global_settings`): the catalog version, the roll-up's progress and last run, counted failed
sign-ins, problems waiting for the next roll-up, and the two-step sign-in secret. They aren't
edited by hand.
