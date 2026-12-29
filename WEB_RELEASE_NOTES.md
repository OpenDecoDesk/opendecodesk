# OpenDecoDesk web 2026.12.29.02

What's new since 2026.12.29.01.

## Website connection

- **The whole card scrolls, and the page stays still.** Each long list on **Settings → Website connection** scrolled in a
  small box of its own, so with several parts open, or the one at the bottom, the page had to be scrolled too. Everything
  in the card now scrolls together under one scroll bar that always shows, however many parts are open. In a very low
  window the card has its full length and the page scrolls.
- **Comparing records:** the result stands over the differences it found, and both come into view.
- **A sync that runs by itself** no longer closes a part you are reading.

How connecting and syncing work hasn't changed.

## Before updating

Back up the database and files first. There is no new database migration since 2026.12.29.01.

If you use Website connection, update the website and the desktop program in either order; this release still works with
desktop 2026.12.28.02 and 2026.12.29.01. Don't update either one in the middle of a migration. Finish or cancel it first.

Website connection remains experimental. Try it on disposable copies first. It hasn't been measured on a hosted
Cloudflare Free site or with live Stripe payments. Connecting covers every shop and has no automatic undo.

**If you are updating from an older version**, also read the notes of
[2026.12.29.01](https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.29.01) and
[2026.12.28.02](https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.28.02).

[Website connection guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Website recovery](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/website-recovery.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
