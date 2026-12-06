# OpenDecoDesk web 2026.12.06.01

The first numbered release of the web (Cloudflare) version. It is the code on `main` as of 6 December 2026.
Earlier installs were made from `main` without a version, and they show `dev`.

**How to update:** [Upgrading to a newer version](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version).
Back up first. For an install made with the Deploy button, see
[Updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates).
Nothing in this release has to be done by hand: `npm run deploy` (or the Deploy-button build) applies the
database changes.

**New:**

- **Your version, and an update check.** Global settings → Updates shows which version the site runs.
  Once a day the server asks GitHub for OpenDecoDesk's list of releases, and when a newer web version
  is out, Admins see "Version X is available" under the menu, with its release notes and how to update.
  The ✕ hides it until an even newer version comes out. It sends nothing about your shop. Untick
  **Check for updates** to turn it off.
