# OpenDecoDesk web 2026.12.16.01

What's new since 2026.12.07.01.

**How to update:** [Upgrading to a newer version](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version).
Back up first. For an install made with the Deploy button, see
[Updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates).
Nothing in this release has to be done by hand: `npm run deploy` (or the Deploy-button build) applies the
database changes (`migrations/0131` to `0135`).

**New:**

- **One Shop picker in the menu bar**, remembered in the browser. Orders, the board, Quotes, Unpaid POs,
  Sales by, Profit per job, Discount codes, the Fundraising report and the catalog pages follow it, in
  place of their own Shop dropdowns. It is hidden when you see only one shop. A new browser starts on
  the first shop; **All shops** only if you pick it.
- **Set delivery dates:** a shop can promise dates (the first Monday of the month, say) instead of a ship
  date. The cart shows the first date the order can make, and it is saved on the order.
- **Shipping time per vendor** (Manage vendors). The slowest vendor whose blanks must be bought sets the
  cart's wait.
- **Shipping surcharge** per item inside every price (Global settings → Pricing), and a **large order
  discount** that takes it off when the blanks reach free shipping at every vendor they come from.
- **Stand-in blanks:** a blank can stand in for general ones, and **Choose garment** records what was
  actually used.
- **Versions of a product** can each have their own category, and the shop filter finds each.
- **Products → Apply a design** can add a graphic as a customer's choice at a location.
- **Move pictures:** mockup pictures saved under a location a product no longer uses can be moved.
- **Use my own design instead** on a product with decoration locations.
- The cart's **gift card box** shows without a link to click.
- Shop QR cards read **"Scan to order from our custom website"**.

**Changed:**

- A line with nothing to digitize skips that step, and **Use blanks from stock** is the next step when
  an order's blanks are all on the shelf.
- **Choose garment** shows stock for the chosen color and size only.
- Home says **All shops**; the Sales by and Profit per job headings name the shop.
- Disabled buttons are greyed. **Download CSV** on Gang sheet totals stays, greyed, when there is
  nothing to print.
- A line covered by stock stays on Blanks to order while a stand-in is free for it.

**Fixed:**

- Scrolling over a number box no longer changes the number typed in it.
- A paid order's Net 30 hold now ends on newer installs too.
- **Mark made** asks for payment on an order with no blank and no design to wait for.
- Today is no longer treated as a future date east of UTC.
- A dated report no longer uses UTC days just after a restart when the time zone comes from the
  `TIMEZONE` variable.
- **Update now**'s Cancel button says what it really does, and a run left part-way offers Keep going.
- The product form warns when a design is ticked at a location its graphic doesn't allow.
- Smaller ones: Send design proof… waits for the upload, the Fundraising report keeps your dates, the
  Designs heading and the empty Discount codes list are worded properly.
