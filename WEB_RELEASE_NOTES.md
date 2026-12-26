# OpenDecoDesk web 2026.12.26.02

What's new since 2026.12.26.01.

## Before you update

Back up your database and files. Follow the [upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version)
or the [Deploy button instructions](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates).
Deployment applies migration 0141 (and 0136 through 0140 if you are coming from a release before 2026.12.26.01).

**If you are updating from before 2026.12.26.01**, also read
[that release's notes](https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.26.01). Three things may need
doing by hand:

- **You take cards with Stripe:** open your webhook in Stripe and add the events `refund.failed` and `payout.failed`
  ([the full list](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/accounts-and-keys.md)). Without them,
  your books won't show a refund or payout that fails.
- **You send email campaigns:** fill in the **Business postal address** (Global settings → Business profile).
  Campaigns wait until there is one.
- **You import files into QuickBooks:** read the note at the top of the QuickBooks page before your next import.
  Earlier versions exported orders that weren't fully paid as paid.

## Orders board

An open board now reads only the orders that changed, instead of every card after any change. This uses much less
of Cloudflare's daily database allowance, which matters most on the Free plan. Every card is still read at least
once an hour, on a new day, when you press Refresh, and after changes such as editing a product.
