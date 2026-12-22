// The panel with the real API and real workers, which engine/tests/play.py starts. Needs the database.
import { defineConfig } from "@playwright/test";
import demo from "./playwright.config";

const python = process.platform === "win32" ? "..\\.venv\\Scripts\\python" : "../.venv/bin/python";

export default defineConfig({
  ...demo,
  testMatch: "live.spec.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: { ...demo.use, baseURL: "http://localhost:3101" },
  webServer: [
    {
      command: "npx next start -p 3101",
      url: "http://localhost:3101/demo",
      env: { YEDICAN_API_URL: "http://127.0.0.1:8123" },
    },
    {
      command: `${python} -m tests.play --empty --pace 0.3 --port 8123 --origin http://localhost:3101`,
      cwd: "../engine",
      url: "http://127.0.0.1:8123/runs",
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 }, // it drops its database
    },
  ],
});
