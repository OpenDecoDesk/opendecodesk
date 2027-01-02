# OpenDecoDesk web 2027.01.02.01

What's new since 2027.01.01.01.

## Before updating

1. Back up the web database and files.
2. If you use Website connection, finish or cancel any migration in progress. Then update desktop first and web second.
   Update both before you start a new connection.
3. This release adds migrations **0157**, **0158** and **0159**. **Update now** and the Deploy button apply them for you. If
   you deploy by hand, apply pending migrations before the new code.

## Tax packet

- **Expenses go on the right Schedule C line for their year.** "Other expenses" is line **27b** from tax year 2025 and 27a
  before that; the packet used to say 27a for every year. Interest lines follow their year's form too. Your totals and
  saved categories don't change.
- **Cash or Accrual:** choose yours under Global settings → Bookkeeping → **Tax accounting method**. It decides what goes on
  Schedule C lines 1 and 2, and the packet and the accountant's files name the method. It starts on Accrual, which is how
  the packet has always counted. Years up to your last closed month keep the method they had, unless you tick a box to
  move them.
- The Revenue report's cash view no longer counts a gift card twice, and the packet's 1099-K table puts card refunds in
  your own time zone's months.

Check the method with your accountant before you file. What each one counts, and what the records can't tell, is in
[Cash or accrual](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/tax-packet.md#cash-or-accrual).

## Finding and counting stock

- **Blanks and Count stock open on what was in stock at some point in the year,** including what is at 0 now. You can
  pick this year or last year. It starts on last year during January, to help with a year-end count. **Show all blanks** or
  **Show all sizes** brings back the rest, and an item that isn't listed is never counted or changed.
- Blanks also keeps listing what is set aside for orders, below its reorder point, or newly added.

## Stock recorded once

- **A number typed while a count is being saved is kept.** Before, it could be lost without a word. The row now says what
  was saved and what wasn't.
- **Pressing again after a lost connection records it once.** This covers receiving blanks, transfer sheets and supplies,
  adjusting supplies, Make for stock, and write-offs. Before, pressing again could double the stock or mix two numbers.
- If you change the number before pressing again on a delivery, the page says what is already on file and asks whether this
  is another delivery.

Press the button again **before reloading the page**, because reloading makes it forget the first press. If you lost a
connection while receiving or counting stock on an earlier version, compare the item's History with what is on the shelf.

## Faster with a large catalog

Blanks, Count stock and other screens that list blanks read much less of the database, most of all after each save.

Website connection remains experimental. Try it on disposable copies first. Connecting covers every shop and has no
automatic undo.

[Website connection guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Website recovery](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/website-recovery.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
