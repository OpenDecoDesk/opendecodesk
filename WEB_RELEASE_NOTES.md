# OpenDecoDesk web 2026.12.27.04

What's new since 2026.12.27.03.

## Hybrid exchange

- **Net 30:** a hybrid web shop can now accept Net 30 requests when the shop has it enabled. You review and approve
  them on the desktop, and the decision returns to the web. Approving terms leaves the invoice unpaid.
- **Staged migration fix:** the readiness check and the start of a migration no longer fail on Cloudflare D1. If a
  step fails, the message now names the step.
- A card order stays unpaid until a card payment is recorded for it, including ones you recorded by hand before
  pairing.

## Before updating

Back up the database and files on each installation. If you use hybrid exchange, **update desktop first**, then the web
installation. Both need migration 0148. Existing pairing files keep working.

Hybrid exchange remains experimental. Try it on disposable copies first. Pairing covers every shop and has no
automatic undo.

**If you are updating from before 2026.12.27.03**, also read
[that release's notes](https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.27.03), which cover the
staged migration.

[Hybrid exchange guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
