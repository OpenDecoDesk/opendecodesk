# Tax packet

**Reports → Tax packet** (Bookkeeping feature) prints one document for your accountant, for any
date range: this year so far, a whole year, or last year. Tick the parts you want, then use
**Print / Save as PDF**. The print window can save it as a PDF. In the desktop program,
**Download PDF** saves it directly. Your ticks are remembered on that computer.

Every figure comes from a report the admin already has: Expenses, Sales tax, Revenue, Inventory
and COGS, and the accountant's export (Periods & export). So the packet always agrees with those
screens. Test orders are left out everywhere, and so are voided ones (on the cash method, money that was
really received for an order voided later still shows, and so does giving it back).

The packet is bookkeeping, not tax advice.

## The parts

| Part | What it shows |
|------|---------------|
| Cover page | Totals at a glance for the parts you ticked, how the figures are counted, and a checklist of other papers to bring |
| Expenses | Spending by Schedule C line (from each expense category's setup), then by category, then equipment to depreciate with its placed-in-service date, business use and the method you noted |
| Sales & use tax | The annual figures laid out like a state return — one for each state you collect in, your home state first — a table by month, purchases that owe use tax, and a **for review** list (below) |
| Revenue | Proposed Schedule C lines 1, 2 and 6 on your [accounting method](#cash-or-accrual), a table by month, and the other method's view for comparison |
| Cost of goods sold | Schedule C Part III (lines 35–42) from the inventory roll-forward, inventory by group, a table by month, and warnings for estimated or missing costs |
| First-year decisions | A checklist of choices made on the first return (accounting method, start-up costs, depreciation, vehicle, home office, estimated tax and others), with space to write each decision |
| Owner money & start-up costs | Money the owner put in and took out by month, and expenses dated before the first sale (possible start-up costs, §195) |
| Money owed & 1099-K | Orders that still had a balance owing on the end date, and card payments, refunds and fees by month, to check against the 1099-K |
| Exempt sales & by state | Sales to tax-exempt customers, flagging any without a certificate on file (or with one that has expired), and sales by ship-to state |
| Home office | Only when the Shop rate's Home office panel has **Include in the tax packet** ticked (below) |

## "Proposed"

Anything marked **proposed** is a suggestion for where an amount goes on the return. The
accountant decides where it actually goes:

- Card processing fees go on line 10 (commissions and fees), and postage bought in the app goes with
  other expenses ([line 27a or 27b](#schedule-c-lines-by-tax-year)). Neither is entered as an expense, so neither is in the Expenses report.
- Meals appear on line 24b at the 50% limit.
- On the accrual method, line 1 gross receipts is sales before tax plus shipping charged. Line 2 is refunds of
  money counted in line 1, less the sales tax in them. What was refunded for a cancelled item, or for
  a bill paid twice, was never in line 1, so it isn't taken off again; a note under the lines says how
  much that was.
- Line 39 holds the stock-count corrections of blanks and transfer sheets. The table by month is blanks and
  finished stock only.
- An order keeps the cost it was made with, so a receipt entered or corrected later leaves the inventory records
  out of balance. The packet says by how much under Part III. Line 42 (purchases less the inventory left) already
  includes it.

## Cash or accrual

**Global settings → Bookkeeping → Tax accounting method** is **Cash** or **Accrual**. Use the method on your tax
return. Until you choose, it is Accrual, which is how the packet counted before there was a setting. The method is
named on the cover, at the top of every part, on the Tax packet page and in the accountant's CSV files.

It decides only what the packet and the accountant's monthly summary put on Schedule C lines 1 and 2:

| | Accrual: when it is earned | Cash: when the money moves |
|---|---|---|
| A paid order | On its sale date (the day it ships or is delivered, or the day it is placed, as the **Count a sale** setting beside it says) | On the day each payment was received |
| Unpaid and Net 30 orders | On the sale date, paid or not | Nothing until it is paid |
| Deposits and part payments | Not income by themselves; the whole order counts on its sale date | Each one counts on the day it was received, even before the work is done |
| Refunds and lost disputes | Line 2, on the day of the refund, for money that was counted on line 1 | Line 2, on the day of the refund, all of it less its sales tax |
| A cancelled item, or an order voided after it was paid | Never counted, so its refund isn't either | Line 1 when it was paid and line 2 when it was given back |
| Gift cards | Count when they are **spent** on an order | Count when they are **sold**. Spending one brings no money in. A card staff issued has no payment on record: the packet lists it, so add the money if it was sold |
| Sales tax you collect | Never income | Never income: each payment's share of its order's tax comes off, and goes back with a refund |
| Card fees, postage, expenses | On their date | The same |
| Blanks and cost of goods sold | With the order they were used for, from the inventory records | The same |

Dates are your days in the business time zone (Global settings → Region): a payment at 10 pm on December 31 is that
year's. An order that is paid for, or paid and given back, comes to the same income on both methods in the end. Only the
year differs. (An order never paid, or paid with a card the shop gave away, is income on the accrual method only. Some
orders with several refunds, or a refund and then a cancelled item, end a little apart: the two methods share the sales
tax over shipping and a discount differently.)

**What the records can't tell:**

- An expense has one date. The app doesn't keep the date of a bill apart from the date it was paid, so expenses are the
  same on either method. Check bills from around the year end.
- Cost of goods sold stays on the inventory records on the cash method too. Some small businesses may deduct blanks
  sooner (§471(c)). The packet doesn't work that out. Ask your accountant.
- Sales tax inside a payment is its share of the order's tax. A line cancelled later still counts until the day it is
  cancelled; any difference in the tax is put right in that month. A refund goes with a line cancelled, or an order
  voided, by the end of the same business day. One cancelled the next day is the next day's, so a cancellation on
  January 1 never changes December, whatever date its refund is noted with. An edit isn't dated (a price, a quantity,
  a discount, shipping, a rush fee, an item added later, or a large order discount worked out again when an item is
  taken off): the order is read as it is today, so such an edit can move the tax part of an earlier payment. Closing
  the month the order is in stops those edits.
- Card payments on an order voided later are in line 1 on the cash method (and the refund in line 2). The 1099-K table
  leaves them out and says how much they were.
- A check counts on the day entered for its payment. If you had it in hand in December, enter that day.
- A card payment counts on the day the customer paid, not the day the processor paid it out to your bank.

**Changing the method changes no record.** Orders, payments, expenses, the sales tax reports, the Revenue report and the
QuickBooks export stay as they are. The change is for every year, except that years up to the last one with a
closed month (Reports → Periods & export) stay on the method they had. A box then offers to move those too. Leave it unticked if you have filed a
return for any of them. Years after the last one with a closed month follow the new method, so close the months of a
year you have filed before you change it. To start this year on a new method when some of its months are closed already,
reopen those months, save the change, then close them again. The year after a change gets a warning on the cover: money can count twice or not at all
where the two methods meet, and the IRS generally wants Form 3115 and an adjustment (§481(a)). A range that covers years
on different methods gets a warning too: its totals follow the last year's method, so print one year at a time.

## Schedule C lines by tax year

The IRS has renumbered some lines. A category keeps what you set it to, and each expense is shown on the line of the form
for **its own year**, wherever lines are shown: the packet, the Expenses report, the CSV files and the category window
(which shows the newest form).

| Kind of expense | 2018–2024 | 2025 | 2026 |
|---|---|---|---|
| Other expenses | 27a | **27b** | **27b** |
| Energy efficient commercial buildings deduction (Form 7205) | 27b from 2023 | 27a | 27a |
| Interest, vehicle loan | with 16b | with 16b | **16b** |
| Interest, other | 16b | 16b | **16c** |

Checked against the IRS's own forms for 2018 to 2026 (irs.gov). The energy deduction is worked out on Form 7205, so no
category goes there. If you have a vehicle loan, set its category to **Interest — vehicle loan**: up to 2025 it is still
on 16b with other interest. A range that crosses a change shows both lines, each with its years. Nothing moves in the
totals. For a year after the newest form the program knows, the packet says to check the numbers.

*For developers:* `expense_categories.scheduleCLine` holds a key, not the printed line (other expenses is still stored as
`27a`, so no saved category had to change). `scheduleCLineFor(key, year)` in functions/_lib/db.js gives the line. For a
new form, add its changes there and raise `SCHEDULE_C_LATEST_FORM`.

## Use tax: the "for review" list

Blanks bought tax-free for resale but then used by the shop itself may owe use tax on their cost.
The packet lists them for the accountant to decide:

- resale blanks written off for testing or "other" (damaged and lost stock wasn't used, so it isn't listed)
- blanks kept for testing or shop use that were bought without tax
- written-off transfer sheets, whose reason isn't recorded

The list is **not** added to the use tax that the Sales tax report or the packet show as due.

## Home office

The Home office section appears only when Finance → Shop rate → Home office has **Include in the tax
packet** ticked; otherwise the packet leaves it out, and the Shop rate page says its home office figure
is for the shop rate only ([operations.md](operations.md#home-office)). When it appears it shows:

- the method: actual costs × business share, or the IRS simplified method ($5 per business square foot,
  up to 300);
- the home's total and business square footage and the business share;
- for the actual method, each home cost and each shared home expense for the year with its business
  share; for either method, the yearly amount;
- a note that it is **proposed** for Schedule C line 30 (business use of home). With the actual method
  the accountant normally works it out on Form 8829; the packet gives the figures, not a decision.

## Money owed at the end date

An order counts as owing when it was placed by the end date and payments received by then are less
than what it comes to now. Refunds don't count against it: money given back isn't money the customer
still owes. The figures come from `getTaxPacketExtras` (functions/_lib/db.js), the one action the
packet adds.
