import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  testMatch: "demo.spec.ts",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: "list",
  use: { baseURL: "http://localhost:3100", viewport: { width: 1280, height: 900 } },
  webServer: { command: "npx next start -p 3100", url: "http://localhost:3100/demo" },
});
