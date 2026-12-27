# OpenDecoDesk web 2026.12.27.02

What's new since 2026.12.27.01.

## Hybrid payment history

- **Shops with earlier Venmo, Zelle, check or cash payments can now pair.** Those payments import to the desktop once,
  with their refunds and voids. Don't enter them again. Check the account assignments in the preview.
- When pairing is stopped, it now says why, with an example record. The guide links a read-only check you can run first.
- On orders the desktop collects, an invoice link sent before pairing no longer offers payment or shows an old balance.
  It asks the customer to contact the shop, and shows paid once the desktop sends that back.

## Before updating

Back up the database and files on each installation. If you use hybrid exchange, **update desktop first**, then the web
installation. An older desktop refuses files with payment history; update it and retry from the same position.

Hybrid exchange remains experimental. Try it on disposable installations first. Pairing covers every shop and has no
automatic undo.

**If you are updating from before 2026.12.26.01**, also read
[that release's notes](https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.26.01): you may need to
add Stripe webhook events, fill in a business postal address for campaigns, or check your QuickBooks imports.

[Hybrid exchange guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
