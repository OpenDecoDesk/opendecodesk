// The end-to-end suite: a fresh local install (e2e/global-setup.mjs) driven in Playwright's Chromium.
// See e2e/README.md. Run it with `npm run e2e`.
import { defineConfig, devices } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.E2E_PORT || 8897);
// Specs that change a setting for the whole install (the sales tax, a feature switch): each runs alone, one after
// another, once every other spec has finished, so no other test reads that setting while it is changed. Also here:
// specs that write to the local database from a second process (`wrangler d1 execute --local`, gap-comms-problems).
// That process and the server share one SQLite file, and a write in either while the other writes fails at once with
// "database is locked" (SQLITE_BUSY) — in the spec, and in whatever request another spec's server call was making.
// And gap-orders-many, last: it adds hundreds of orders, which would crowd the other specs' off the All shops list.
const ALONE = ["gap-comms-problems", "gap-customers-tax-merge", "gap-quotes-tax", "gap-quotes-switch", "gap-discounts-switch", "gap-decoration-run-order", "gap-decoration-quotes", "gap-giftcards-flow", "gap-multi-codes-flow", "gap-giftcards-roles-reorder", "gap-net30-flow", "gap-unpaid-pos", "gap-own-garments", "gap-sales-profit", "gap-quickbooks", "gap-giftcard-tile", "gap-capacity", "gap-supplies-timeclock", "gap-job-ticket-menu", "gap-shop-access", "gap-pickup-minqty-tax", "gap-shop-rate-home", "gap-get-started-fresh", "gap-get-started-rerun", "gap-service-keys", "gap-board-flow", "gap-board-roles", "gap-board-views", "gap-board-presence", "gap-orders-many"];
const ALONE_RE = (name) => new RegExp("specs[\\\\/]" + name + "\\.spec\\.mjs$");
const AFTER_SPECS = ALONE.map(ALONE_RE);
// E2E_ALONE=1: only the ALONE specs are being run, on an install of their own (one of GitHub's parallel jobs,
// .github/workflows/test.yml). There is nothing to wait for but the setup, so each depends on that alone, and
// `--project="alone-*" --shard=1/2` can split them between jobs. One worker: no two run side by side.
const ALONE_ONLY = process.env.E2E_ALONE === "1";

export default defineConfig({
  testDir: here,
  outputDir: path.join(here, ".results"),
  globalSetup: path.join(here, "global-setup.mjs"),
  globalTeardown: path.join(here, "global-teardown.mjs"),
  // A flaky test is a bug to fix, not to retry into passing. On this computer nothing is retried. On GitHub (CI set),
  // whose slower runner shows timing faults a fast machine hides, a failed test runs once more: one that then passes
  // is listed as "flaky" in the run's summary and report, to be fixed; a real break fails both times and still fails
  // the run.
  retries: process.env.CI ? 1 : 0,
  // The tests share one install (one database). Each makes its own data with unique names, so files can
  // run side by side; tests inside a file run in order.
  workers: ALONE_ONLY ? 1 : Number(process.env.E2E_WORKERS || 3),
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: !!process.env.CI,
  reporter: [["list"], ["html", { outputFolder: path.join(here, ".report"), open: "never" }]],
  use: {
    baseURL: "http://admin.localhost:" + PORT,
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    // First run of the new install, through the real pages: the setup passphrase, the owner's account,
    // the users of every role, two-step sign-in. Saves each user's signed-in browser state in e2e/.auth/.
    { name: "setup", testMatch: /setup[\\/].*\.setup\.mjs$/, use: { ...devices["Desktop Chrome"] } },
    // Then a shop, so that no spec's own shop is the install's only one (see the file).
    { name: "shop", testMatch: /setup[\\/]first-shop\.mjs$/, dependencies: ["setup"], use: { ...devices["Desktop Chrome"] } },
    {
      name: "chromium",
      testMatch: /specs[\\/].*\.spec\.mjs$/,
      testIgnore: AFTER_SPECS,
      dependencies: ["shop"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(here, ".auth", "owner.json") },
    },
    // The specs in ALONE, each its own project, each waiting for the one before it, and on one worker: with
    // --repeat-each, the copies of an ALONE spec run one after another too, not side by side.
    ...ALONE.map((name, i) => ({
      name: "alone-" + name,
      workers: 1,
      testMatch: ALONE_RE(name),
      dependencies: ALONE_ONLY ? ["shop"] : [i === 0 ? "chromium" : "alone-" + ALONE[i - 1]],
      use: { ...devices["Desktop Chrome"], storageState: path.join(here, ".auth", "owner.json") },
    })),
  ],
});
