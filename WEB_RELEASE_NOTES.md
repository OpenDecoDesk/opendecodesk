# OpenDecoDesk web 2026.12.26.03

What's new since 2026.12.26.02.

## Before you update

Back up your database and files. Follow the [upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version)
or the [Deploy button instructions](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates).
Deployment applies migrations 0142 through 0145, and any earlier ones your install hasn't had.

**If you are updating from before 2026.12.26.01**, also read
[that release's notes](https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v2026.12.26.01): you may need to do
some things by hand.

## Global products

Tick **Global product** to share a product's details, prices and pictures with every shop, including shops you add
later. Each shop still has its own publishing, artwork, stock and order of products. Saving shows where the product is
visible now and where it will be. When you stop sharing, choose to keep independent copies or to hide them. Your
existing products stay as they are until you share them.

## Vendor pickup

In **Manage vendors**, give a vendor a pickup name and a fee per order. **Blanks to order** then shows the total with
pickup, and receiving an order or reconciling it adds the fee once. The fee is waived when the order meets the vendor's
free shipping amount or piece count. Choose the pickup location with the vendor as you order. Pickup is off until you
set it up.

## Hybrid exchange (experimental)

Sell on your web shop and keep production and the books in the desktop program, moving orders between them in
encrypted files, by hand or on a schedule. It is off unless you pair the two, and you need the desktop release that
came out with this one.

**Try it only with test installations first.** Pairing covers all your shops and their whole history, has no undo, and
only fits some shops. It hasn't yet been proven against live Stripe reconciliation or a recovery drill. Read the
[Hybrid exchange guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) before you start.
