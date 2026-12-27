# OpenDecoDesk web 2026.12.27.03

What's new since 2026.12.27.02.

## Moving an existing business to hybrid exchange

- **Staged migration:** a shop with payment on delivery or Net 30 sales, gift cards, ready stock, open quotes or design
  proofs can now move to hybrid exchange, under **Settings → Hybrid exchange**. Quick pairing is still there for a new
  shop.
- A readiness report lists conflicts before anything changes. Web sales then pause while the records transfer, and
  resume once the desktop's totals match.
- Customer links for quotes, proofs and revision uploads stop working after the move. Plan to follow up by email.
- Afterwards you can choose to show desktop stock in the shop, and to take gift card requests with Pay later that you
  approve on the desktop.

## Before updating

Back up the database and files on each installation. If you use hybrid exchange, **update desktop first**, then the web
installation. Both need migration 0147. For a staged migration, schedule downtime: once the first file is exported, the
only way back is restoring both backups together.

Hybrid exchange remains experimental. Try the migration on disposable copies first. Pairing covers every shop and has no
automatic undo.

**If you are updating from before 2026.12.26.01**, also read
[that release's notes](https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.26.01): you may need to
add Stripe webhook events, fill in a business postal address for campaigns, or check your QuickBooks imports.

[Hybrid exchange guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
