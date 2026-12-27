# OpenDecoDesk web 2026.12.27.01

## Hybrid payments

Stripe is now optional for hybrid shops. Customers can choose **Pay later** or use Venmo, Zelle or check when enabled. Card checkout requires both Stripe checkout and the webhook.

New non-card orders start unpaid. Verify funds and record payments on desktop. Venmo and Zelle do not confirm deposits automatically. A return file or automatic sync updates the shop’s paid status. If a cancellation reduces the balance, desktop checks it against the payments already received.

Pairing errors now appear beside the button. You can correct the problem and retry without reselecting the pairing file.

## Before updating

Back up the database and files on each installation. If you use hybrid exchange, **update desktop first**, then update the web installation. Both need migration 0146 before you take new manual-payment orders. Older desktops refuse files containing these orders. After updating, retry from the same position. Existing orders keep their original payment ownership.

Hybrid exchange remains experimental. Try it on disposable installations first. Pairing covers every shop and has no automatic undo.

[Hybrid exchange guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
