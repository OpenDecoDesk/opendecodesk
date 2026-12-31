// The `shop` project (e2e/playwright.config.mjs): the install has a shop before any spec runs.
// The menu bar's Shop picker is only there with two shops or more (admin.js navShopHtml_), and most specs look for
// their own shop on it. Without this one, whichever spec made the install's first shop failed its first try, and which
// spec that is changes with how the specs are split between jobs.
// Not part of first-run.setup.mjs: that file is skipped once the users exist, so a retry there would skip this too.
import { test, expect } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";

const PREFIX = "zzsetup";   // sorts last (shops are listed by id), so it's never the shop a page starts on when a spec has its own
const shops = async (api) => (await api("listOrgs")).orgs.filter(o => o.orgId.startsWith(PREFIX));

test("the install has a shop already, so a spec's own shop is never the only one", async ({ api }) => {
  // Public checkout only offers payment methods that have instructions. Use fictional
  // destinations on this disposable install, leaving business name and email unset.
  const { business } = await api("getBusinessProfile");
  await api("updateBusinessProfile", { business: { ...business, mailingAddress: "123 Example Street",
    venmo: "ExampleShop", zelle: "payments@example.test" } });
  if (!(await shops(api)).length) await makeShop(api, { prefix: PREFIX, name: "Sample Setup Shop" });   // a retry, or E2E_REUSE: made once
  expect(await shops(api)).toHaveLength(1);
});
