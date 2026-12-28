# OpenDecoDesk web 2026.12.28.01

What's new since 2026.12.27.04.

## Hybrid exchange

- **Guided migration:** move an existing web shop to the desktop program with a step-by-step wizard. You approve the
  computer here, in the browser, with your password. A practice run copies the records while sales stay open, and you
  review any differences before anything pauses. The real transfer must match exactly before sales reopen.
- **While a transfer is running,** the shop shows customers when you expect to reopen. Stripe deliveries wait and are
  retried afterwards. You can cancel from the web if the computer is lost.
- **Restore protection:** if a restored backup leaves the web and desktop with different histories, sync stops and says
  so instead of hiding the difference.
- **Republish verified stock** updates web availability from the desktop once restored orders have caught up.
- **Warnings:** the dashboard and the morning email say when the desktop hasn't been in touch for 24 hours.
- **Replace a computer** by approving the new one here.

## Before updating

Back up the database and files on each installation. If you use hybrid exchange, pause scheduled sync, **update desktop
first**, then the web installation, and resume. Both need this release: older versions can't exchange files with it, so
make fresh files after updating. Existing pairs keep their positions. There is no new database migration since
2026.12.27.04.

Don't update either installation in the middle of a migration.

Hybrid exchange remains experimental. Try it on disposable copies first. Pairing covers every shop and has no
automatic undo.

**If you are updating from before 2026.12.27.04**, also read
[that release's notes](https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.27.04).

[Hybrid exchange guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
