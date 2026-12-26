# Install with one click

The **Deploy to Cloudflare** button installs OpenDecoDesk without a terminal, Node.js or git. You need
a Cloudflare account and a free GitHub account; the button puts a copy of the code in your GitHub
account and runs it on your Cloudflare account.

**Before installing** — You can sign in and preview a shop without Cloudflare R2.
File uploads, nightly backups to R2 and **Update now** need R2. Cloudflare may ask for a
payment method when you enable it. Without R2, export D1 locally before updating by hand.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/OpenDecoDesk/opendecodesk)

> **Status: early.** Here is what has been done on real Cloudflare accounts, and what hasn't.
>
> **Tested:** the button on a brand-new, free Cloudflare account with no domain and nothing else
> switched on. The copy in GitHub, the database, the build and the deploy all worked, and nothing
> asked for a card. The first sign-in on the `workers.dev` address with the setup password chosen
> on Cloudflare's page worked, as did making your own account and opening the back office's pages.
> A rebuild (a change committed to the copy) kept the account and everything made. Shops can be
> built and previewed there before the site has a domain.
>
> **Not yet tested on a real account:** connecting your domain (step 5 below). It has been run only
> against a stand-in for Cloudflare's API, and not yet on a paid plan. Workers AI (used by Blanks →
> Import from PDF) was added to the code after the button test. Expect rough edges and tell us what
> you hit.
>
> **Not yet tested on a real account either:** setting up card payments, shipping labels, email, the
> bot check and file storage from the app (see [After the domain](#after-the-domain)). It has been run
> only against stand-ins for Cloudflare's, Stripe's, Shippo's and Resend's APIs.
>
> **Not yet tested on a real install:** updating to a newer version from the app with **Update now** (see
> [Updates](#updates)). It has been run only against stand-ins for GitHub and Cloudflare.

The command-line installer ([setup.md](setup.md)) is still the way to get every service set up in
one go, and the path for anyone comfortable with a terminal.

## What it creates

- A copy of this code in your GitHub account.
- In your Cloudflare account: a Worker (the app), a D1 database (`opendecodesk-db`) and a Durable
  Object. File storage (R2) is left out, because switching it on asks for a payment method; product
  pictures, receipts and design files can't be uploaded until it is added.

Nothing is sent to the OpenDecoDesk project: the app runs entirely in your account.

## 1. Press the button

Use the button above. Sign in to Cloudflare and GitHub when asked. Don't use Cloudflare's own
**Create an application → Import a repository** instead: that route deploys with a bare
`wrangler deploy` and skips the step that builds the database.

## 2. Fill in Cloudflare's page

Change these three and leave the rest as they are:

- **Create private Git repository**: tick it, so the copy in your GitHub account isn't public.
- **PROXY_ADMIN_PASSPHRASE** (your setup password): the box shows dots, but it holds example text.
  Click into it, delete everything, and type a password of **12 characters or more** that you make
  up. It isn't your Cloudflare or GitHub password. Write it down for step 4. The site refuses the
  example text and anything shorter.
- **Enable Preview builds**: switch it off. This app doesn't use them.

Then click **Deploy**. Cloudflare builds and deploys the app, which takes a few minutes. When it
finishes it shows an address ending in **`workers.dev`**: that is your back office for now.

## 3. If the build fails

In the Cloudflare dashboard open **Workers & Pages**, then the Worker (`opendecodesk` or similar),
then **Deployments** or **Builds**, and the latest build's log. The build prints a short "What this
build sees" section first; nothing in it is secret.

## 4. Sign in for the first time

Open the `workers.dev` address.

1. Leave **email empty**, type the **setup password** from step 2, and sign in.
2. It asks for your name, email and a new password. These become your own sign-in, and the setup
   password stops working.
3. Sign in again with your email and password. The setup questions open (**Get started — Set up
   OpenDecoDesk for your shop**): what you make, how you work, then your business, payments, tax and
   prices. Nothing is saved until you check the list of changes and apply it. **Skip — I'll set things
   up myself** opens Global settings instead, listing what is still to set up. See
   [operations.md](operations.md#setup-questions).

**Forgot your password later?** Another admin can give you a new one under Settings → Users. If you
are the only admin, give the site a new setup password: in Cloudflare open the Worker, then
**Settings → Variables and Secrets**, and change `PROXY_ADMIN_PASSPHRASE` (12 characters or more).
Then sign in with the email empty and that setup password, and set your email and password again.
This signs everyone out and every user needs a new password; shops, orders and settings are kept.

Until the site has a domain you can build shops with **New shop setup** and look at them with
**Preview**, but none can take orders: each shop's address is part of your domain
(`<shop>.<your domain>`).

## 5. Connect your domain

Not yet tested on a real account (see the status above).

You need a domain that is on the same Cloudflare account and shows as **Active** there. To add one:
in Cloudflare, **Domains → Add a domain**. Cloudflare walks you through it; the last step is changing
the domain's nameservers at the company where you bought it, which can take up to a day. The app
uses `admin.<your domain>` and one address per shop; the domain itself and `www` are left alone.

Then, in the back office, open **Settings → Global settings**. The **Your domain** box is at the top:

1. **Make the key on Cloudflare** opens Cloudflare's API token page with the permissions filled in:
   Workers Scripts and Workers Routes (edit), Zone (read), DNS (edit), R2 (edit, to create the file
   storage buckets) and Turnstile (edit, to create the bot check). Scroll down, click **Continue to summary**, then **Create Token**, and copy the key.
2. Paste it into the box and click **Connect**. If there is more than one domain on the account it
   asks which one.
3. The app attaches `admin.<your domain>` to the Worker and keeps the key as a secret on the Worker
   (it is never shown again and isn't stored in the database). Shops you built already get their
   addresses too.
4. Open `https://admin.<your domain>` (its certificate can take a few minutes) and sign in with the
   same email and password. Once you have, the `workers.dev` address is switched off.

What the key can do: change this Cloudflare account's Workers, their web addresses and the
domain's DNS records, create R2 buckets and create Turnstile widgets. The app uses it to attach each
new shop's address, and to save the keys you set from the app (below). Deleting it (Cloudflare →
My Profile → API Tokens) stops that; keys already saved keep working and nothing else breaks.

You can also connect the key without a domain: the setup questions' **Connect your Cloudflare
account** page saves it on its own, so the other keys can be set before the domain is ready. The
domain is attached later, from this box.

What the step refuses, with a message saying what to do: a domain still waiting for its nameservers,
a domain on a different account from the site, and an `admin.` address that already has a DNS record
(it is never overwritten).

## After the domain

Card payments, shipping labels, email, the bot check on orders and file storage are set up from the
app, on the setup questions' detail pages (Settings → Setup questions). You create each account and
copy its key ([accounts-and-keys.md](accounts-and-keys.md) says where); the app does the rest:

- **Stripe** (How customers pay): paste the secret key. The app checks it with Stripe, shows the
  account and whether it is a test or a live key, makes the webhook at
  `https://admin.<your domain>/api/stripe-webhook` itself (or uses the one already there), and saves
  both values. There is no signing secret to copy.
- **Shippo** (Shipping): paste the API token. The app checks it with Shippo and says whether it is a
  test or a live token.
- **Email**: paste a Resend key (the app checks it and says which of your domains are verified), or
  use your own mailbox on Global settings → Email (the app makes the key that mailbox password is
  stored under, if the site has none).
- **Bot check**: the app creates the Turnstile widget with the key from step 5, or you paste the
  widget's two keys.
- **File storage**: once R2 is switched on for the account, the app creates the three buckets. Attaching
  them to the Worker comes from `wrangler.toml` in your GitHub copy; the page says what is left to do.

Each key asks for your password again, is checked before it is saved, and is kept only as a secret on
the Worker: never in the database, never shown again. Saving one starts a new version of the Worker,
which takes a few seconds; the page then shows **Ready**. Only Admin can do this to start with. The full
detail is in [accounts-and-keys.md](accounts-and-keys.md#setting-keys-from-the-app).

Without the key from step 5, the pages show the manual way instead: in Cloudflare open the Worker,
then **Settings → Variables and Secrets → Add**, type **Secret**, using the names in
[configuration.md](configuration.md). Global settings → Setup status shows which ones the site sees.

## Nightly backups

The Deploy button can leave out GitHub workflows. Check your private copy for
`.github/workflows/d1-backup.yml`. If it is missing, open
[the backup template](../scripts/nightly-backup.yml), copy the raw text, then select
**Add file → Create new file** in your copy. Name it `.github/workflows/d1-backup.yml`,
paste the text and commit it to the default branch. This can trigger a Cloudflare rebuild.
The template and both backup scripts must come from the same release. If the template
is missing too, update your copy first. **Update now** leaves existing workflows alone.

The schedule is off until you enable it. Follow [the backup instructions](operations.md#backups)
to create a private R2 bucket, set the two GitHub secrets and enable `D1_BACKUP_ENABLED`.
Check the database name against this site's Worker binding first. For pictures, receipts
and designs, also [include uploaded files](operations.md#include-uploaded-files).
Run **Nightly D1 backup** manually in Actions and check that the expected files appear.
For [backup dates, missed-run alerts and storage reports](operations.md#backup-health-and-storage),
also install [the monitor template](../scripts/backup-monitor.yml) as
`.github/workflows/backup-monitor.yml` if missing. Run **Backup health and storage** after
the first successful backup. Leave SQL retention off until you have tested recovery.

## Updates

The button's copy has no link back to this repository, so a newer version doesn't reach it by
itself. Cloudflare rebuilds the site whenever the copy in your GitHub account changes, and every
build applies new database changes before it deploys, keeping your data.

**Knowing there is one.** A one-click install checks for updates like any other: once a day it asks
GitHub for the list of releases (it sends nothing about your shop), and when a newer web version is
out, Admins see **Version X is available** under the menu, with its release notes, **How to update**
and **Update now** ([operations.md](operations.md#which-version-you-run-and-the-update-check)). To ask
at once instead of waiting a day, press **Check now** in Global settings → Updates.

**Updating it.** **Global settings → Updates → Update now** does it for you
([operations.md](operations.md#update-now)). Connect your copy on GitHub once, with a token for that one
repository; your Cloudflare key needs D1 permission. Then Update now:

1. saves a full backup of the database to R2, switching nothing else on (R2 has to be on for your
   Cloudflare account; it says how if it isn't);
2. commits the new release into your copy, leaving your `wrangler.toml` and files you changed alone
   unless you say to replace them;
3. lets Cloudflare's build apply the database changes and deploy.

### Manual updates without R2

Pause order entry. On a trusted machine with Node.js and your copy of the project,
confirm the database name and ID against this Worker's `DB` binding. Use a private
folder outside the repository for the export. For the default database name, run
the following in that folder with Wrangler installed.

```bash
npx wrangler login
npx wrangler d1 export opendecodesk-db --remote --output backup.sql
```

Follow [restore steps 2 and 3](operations.md#restoring) using your copy of
`scripts/prepare-restore.mjs` and a new test database. Compare recent orders and totals
with the original. Stop if export or restore fails. Keep the backup until you have
verified the update. Never commit these files to GitHub.

Download the release and commit its files over yours in the copy,
keeping your `wrangler.toml`, and Cloudflare rebuilds and deploys it. Global settings → Updates also
shows the version you run and turns the check off. This has been tested against a stand-in for
GitHub and Cloudflare, not yet on a real install.

## Removing it

In Cloudflare: **Workers & Pages** → delete the Worker; **D1** → delete `opendecodesk-db`; if you
connected a domain, delete the **OpenDecoDesk** key under My Profile → API Tokens and check the
domain's DNS page for `admin.` or shop records left over. In GitHub: open your copy, then
**Settings → Delete this repository**.
