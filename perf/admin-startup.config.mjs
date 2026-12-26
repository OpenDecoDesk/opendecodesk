// npx playwright test -c perf/admin-startup.config.mjs
import config from "../e2e/playwright.config.mjs";
import { fileURLToPath } from "node:url";

const [setup, owner] = config.projects;
if (process.env.CHROME_CHANNEL) config.use.channel = process.env.CHROME_CHANNEL;
export default {
  ...config, workers: 1, reporter: "list",
  projects: [setup, { ...owner, name: "profile",
    testDir: fileURLToPath(new URL(".", import.meta.url)), testMatch: /admin-startup\.spec\.mjs$/ }],
};
