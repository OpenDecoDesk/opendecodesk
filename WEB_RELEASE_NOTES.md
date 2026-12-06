# OpenDecoDesk web 2026.12.06.02

What's new since 2026.12.06.01.

**How to update:** [Upgrading to a newer version](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version).
Back up first. For an install made with the Deploy button, see
[Updates](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/install-one-click.md#updates).
Nothing in this release has to be done by hand. It has no database changes.

**New:**

- **Update now.** An install made with the Deploy button can update itself from **Global settings →
  Updates → Update now**. It first backs up the database: a Time Travel restore point, and a full
  export saved to R2 (`opendecodesk-db-backups`). Then it commits the new release into your copy on
  GitHub, and Cloudflare's build of that copy deploys it. Files you changed yourself are listed and
  left alone unless you say to replace them. `wrangler.toml` is never touched. It needs a GitHub token
  for your copy (connected once, on the same page), and a Cloudflare key with **Account → D1 → Edit**.
  A key made before this release doesn't have D1: make a new one with the button on Get started →
  Cloudflare. See [Update now](https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#update-now).
- The "Version X is available" banner has an **Update now** link that opens Global settings → Updates.

**Fixed:**

- The daily update check could fail with "GitHub answered 403", because GitHub limits requests that
  aren't signed in and Cloudflare's servers share addresses. When GitHub refuses, the check now reads
  the same list of releases from GitHub's public releases feed. It still sends nothing about your shop.
