# OpenDecoDesk web (next release)

The notes for the next web release (the Cloudflare version). Before releasing, run `npm run web:version` and
put the version it prints in the heading above, then merge and run Actions → Web release with "Publish a
release" ticked (CONTRIBUTING.md → Releases).

**How to update:** [Upgrading to a newer version](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version).
Back up first, then read below for anything to do by hand.

**New:**

- **Update check.** Once a day the server asks GitHub whether a newer web release is out; Admins then see
  "Version X is available" under the menu, with the release notes and how to update. Global settings →
  Updates shows the version the site runs and has the "Check for updates" switch. It sends nothing about
  your shop.
