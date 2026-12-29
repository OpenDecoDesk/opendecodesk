# OpenDecoDesk web 2026.12.29.01

What's new since 2026.12.28.02.

## Website connection

- **The text can be read.** The words on **Settings → Website connection**, including the page where you approve a
  computer, were cream on a white card and could hardly be seen. They are now dark.
- **Long lists scroll in their own box.** Opening a long list, such as the online shops or the Stripe events to verify,
  stretched the page. It now has a scroll bar of its own that always shows, and the buttons stay below it.
- **The sync warning under the menu** was dark gray on the dark page. It is now cream, and still prints dark on paper.

How connecting and syncing work hasn't changed.

## Elsewhere in the admin

- "Loading…" and the messages shown when the admin or **Get started** can't load were hard to read on the dark page.
  They are now cream.

## Before updating

Back up the database and files first. There is no new database migration since 2026.12.28.02.

If you use Website connection, update the website and the desktop program in either order; this release still works with
desktop 2026.12.28.02. Don't update either one in the middle of a migration. Finish or cancel it first.

Website connection remains experimental. Try it on disposable copies first. It hasn't been measured on a hosted
Cloudflare Free site or with live Stripe payments. Connecting covers every shop and has no automatic undo.

**If you are updating from before 2026.12.28.02**, also read
[that release's notes](https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.28.02).

[Website connection guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Website recovery](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/website-recovery.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
