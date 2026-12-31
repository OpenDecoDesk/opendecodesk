# OpenDecoDesk web 2026.12.30.01

## Changes since 2026.12.29.02

These changes reduce database reads as your order history grows.

- **Home** reuses financial totals from earlier months. When an older order or payment changes, Home recalculates the affected history on the next refresh.
- **Payments** now look up payment status and the date paid for just the order you're working on.
- **Checkout** finds email addresses from merged customer records faster, especially in larger customer lists.

## Before updating

Back up the web database and files. If you use Website connection, finish or cancel any migration in progress, then update desktop first and web second.

This release includes database migrations **0154** (Home totals) and **0156** (customer email lookup). If you deploy manually, apply pending migrations before deploying the new code.

Website connection remains experimental. Try it on disposable copies first.

[Website connection guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/hybrid.md) · [Website recovery](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/website-recovery.md) · [Web upgrade guide](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version) · [Deploy button updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates)
