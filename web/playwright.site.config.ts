import { defineConfig } from "@playwright/test";

/** The public site as plain files, below a folder as on GitHub Pages. */
export default defineConfig({
  testDir: "e2e",
  testMatch: "site.spec.ts",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: "list",
  use: { baseURL: "http://127.0.0.1:3102/yedican/", viewport: { width: 1280, height: 900 } },
  webServer: {
    command: "npx next build && node e2e/serve.mjs",
    url: "http://127.0.0.1:3102/yedican/",
    timeout: 120_000,
    env: { YEDICAN_SITE: "https://alitopraktug.github.io/yedican" },
  },
});
