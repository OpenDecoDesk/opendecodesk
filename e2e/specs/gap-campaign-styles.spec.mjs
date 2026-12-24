// An email pasted as HTML with a <style> block looks the same after saving: many mail programs drop <style>, so its rules
// are put on the tags themselves. Compared with what the browser itself makes of the page as pasted.
import { test, expect, openAdmin } from "../fixtures.mjs";

const PAGE = `<!doctype html><html><head><title>News</title><style type="text/css"><!--
  @import url("https://example.test/x.css");
  body, table { font-family: Georgia, serif; }
  body { color: #222222; margin: 0; }
  td { padding: 4px; color: #111111; }
  .box { padding: 10px 20px; background: #eeeeee url("https://example.test/a;b.png") no-repeat; }
  #top.box { color: rgb(200, 0, 0); }
  td.box { color: #00aa00; padding-left: 30px }
  a[href^="https"] { text-decoration: none; color: #0000ff !important; }
  a:hover { color: red; }
  p.note, h1 { margin: 0; font-weight: 700; }
  .none { color: red; }
  @media (max-width: 600px) { .box { padding: 2px; } }
--></style><style media="print">td { color: white; }</style></head>
<body bgcolor="#fafafa"><!--[if mso]><p>For Outlook</p><![endif]-->
<table><tr><td id="top" class="box">One</td><td class="box" style="padding-left: 5px">Two</td><td>Three</td></tr></table>
<h1 style="font-weight: 400">Head</h1><p class="note">Hello {first name}, <a href="https://example.com/" style="color: #333333">look</a></p></body></html>`;
const LOOK = ["color", "font-family", "font-weight", "padding-top", "padding-left", "padding-right", "background-color", "background-image", "margin-top", "text-decoration-line"];
const looks = (props) => [...document.querySelectorAll("td, h1, p.note, a")].map(e => { const c = getComputedStyle(e); return e.tagName + " " + props.map(p => c.getPropertyValue(p)).join(" | "); });

test("a pasted <style> block: its rules are put on the tags, and the email looks as it did", async ({ page, context }) => {
  await page.route("https://example.test/**", (r) => r.abort());
  await openAdmin(page, "hoops");
  await page.evaluate(async () => { await ensureCampaignsPage_(); location.hash = "#campaigns/new"; _currentAdminHash = "campaigns/new"; await renderCampaigns(document.getElementById("app"), "new"); });
  await page.locator('.cmp-steps [data-step="design"]').click();
  await page.locator('.cmp-seg [data-view="html"]').click();
  await page.locator("#cmpHtml").fill(PAGE);
  await page.locator("#cmpUseHtml").click();
  await page.getByRole("dialog").getByRole("button", { name: "Use this HTML" }).click();
  await expect(page.getByText(/now on the tags themselves\. 3 rules for phones, hovering or other special cases can't go there and were left out\./)).toBeVisible();
  const saved = await page.locator("#cmpHtml").inputValue();
  expect(saved).not.toMatch(/<style/i);
  expect(saved).toContain("<!--[if mso]><p>For Outlook</p><![endif]-->");
  expect(saved).toMatch(/^<body[^>]*bgcolor="#fafafa"/);
  expect(saved).toContain("{first name}");

  // Both drawn by the browser at a desktop's width: as pasted, and what goes out (cleaned as the server cleans it).
  const sent = await page.evaluate((html) => window.OddCampaignRender.render({ theme: "plain", design: { html }, vars: {}, footerHtml: "" }).html, saved);
  const look = async (html) => { const p = await context.newPage(); await p.setViewportSize({ width: 1200, height: 800 }); await p.route("https://example.test/**", (r) => r.abort());
    await p.setContent(html); const all = await p.evaluate(looks, LOOK); await p.close(); return all.filter(x => !/^TD .*Helvetica/.test(x)); };
  const before = await look(PAGE), after = await look(sent);
  expect(before.length).toBe(6);
  for (const one of before) expect(after, one).toContain(one);

  // Saving it again changes nothing.
  await page.locator("#cmpUseHtml").click();
  await expect(page.getByText("HTML saved.", { exact: true })).toBeVisible();
  expect(await page.locator("#cmpHtml").inputValue()).toBe(saved);
});
