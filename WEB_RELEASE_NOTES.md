# OpenDecoDesk web 2026.12.28.02

What's new since 2026.12.28.01.

## Website connection

**Hybrid exchange** is now called **Website connection**, and setting it up takes three steps:

1. On the desktop, enter your shop's address and choose **Connect website**.
2. In the browser, check the matching code, sign in and choose **Approve connection**.
3. On the desktop, choose **Finish connection** when you're ready to pause sales for the transfer.

Sales stay open while the desktop prepares and checks a copy. They reopen by themselves once the records match, and
sync then runs every five minutes while the desktop program is open.

- **Backups are made for you.** You no longer look up a backup's date and size in Cloudflare. The site uses its own
  recent backup or makes a new one. A small site that can't make one sends an encrypted copy to the desktop instead.
- **Your site's files are saved too:** pictures, receipts and designs are copied to the desktop, encrypted with the web
  password you use to approve. Keep that password: a saved copy can't be opened without it.
- **Fewer questions:** you're only asked about what can't be matched, such as which cash account to use.
- **The menu shows the connection:** Connected, Syncing, Reconnecting, Sales paused or Sync needs attention.
- Exchanging files by hand is still there, under **Manual file exchange**.

## Before updating

Back up the database and files on each installation. **To set up a new connection, both the website and the desktop
program need this release.** If only one has it, setup stops and says which to update.

If yours are already connected, they keep syncing, and you can update them in either order. There is no new database
migration since 2026.12.28.01.

Don't update either installation in the middle of a migration. Finish or cancel it first.

This feature remains experimental. Try it on disposable copies first. It hasn't been measured on a hosted Cloudflare
Free site or with live Stripe payments. Connecting covers every shop and has no automatic undo.

**If you are updating from before 2026.12.28.01**, also read
[that release's notes](https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.28.01).

[Website connection guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Website recovery](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/website-recovery.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
