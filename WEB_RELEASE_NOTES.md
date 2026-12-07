# OpenDecoDesk web 2026.12.07.01

What's new since 2026.12.06.02.

**How to update:** [Upgrading to a newer version](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version).
Back up first. For an install made with the Deploy button, see
[Updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates).
Nothing in this release has to be done by hand: `npm run deploy` (or the Deploy-button build) applies the
database change (a new column on designs' pictures, `migrations/0130`).

**New:**

- **A filter bar on the shop page.** A shop of 4 or more items gets a row of dropdowns in place of the
  "jump to category" links: Type, Availability (In stock or Made to order), Size, Color, Brand,
  Decoration and Designs. Each opens a checklist with live counts. Several picks in one list match any
  of them, and the lists combine. Color and Brand get a search box when they're long. A status line
  shows what's picked, with a chip to remove each one and **Clear all**. Picks last for the visit.
  - With a size or color picked, "In stock" means in stock in that size or color, and each card's
    size and color menus are set to it.
  - With In stock picked, colors and brands with nothing on hand are left out of the lists.
  - Designs shows a picture of each design, on a light or dark background worked out from the picture.
    To choose it yourself, open the graphic in admin and set **Picture background** to Light or Dark.
- **Products → Apply a design.** Tick products (one by one or a section at a time) and put one design
  on all of them: a printed transfer or an embroidered graphic at a location, or an embroidery design
  at a placement, added to what each has or replacing that kind. A product that can't take it is
  listed with the reason.
- **Global settings → Updates → Check now** asks GitHub at once instead of waiting for the daily check.

**Fixed:**

- **Update now** refuses to update a copy that already has newer code from `main` than the release,
  instead of replacing it with older code.
