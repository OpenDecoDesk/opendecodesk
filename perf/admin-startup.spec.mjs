import { test, expect } from "@playwright/test";
import { ADMIN } from "../e2e/fixtures.mjs";

// Fresh signed-in contexts. Include the actual data fetch and render, not just window.load.
for (const rate of [1, 4]) {
  test("Orders board startup at " + rate + "x CPU slowdown", async ({ browser }) => {
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const page = await browser.newPage(rate === 1 ? {} : { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      try {
        const session = await page.context().newCDPSession(page);
        await session.send("Emulation.setCPUThrottlingRate", { rate });
        for (const cache of ["cold", "repeat"]) {
          await page.goto(ADMIN + "/#orders/board");
          await expect(page.locator("#bdUpdated")).toHaveText(/^Updated /);
          samples.push({ cache, ...await page.evaluate(() => {
            const js = performance.getEntriesByType("resource").filter(r => r.initiatorType === "script");
            return { readyMs: Math.round(performance.now()), scripts: js.length,
              bytesTransferred: js.reduce((n, r) => n + r.transferSize, 0) };
          }) });
          await page.goto("about:blank");
        }
      } finally { await page.close(); }
    }
    console.table(samples);
  });
}
