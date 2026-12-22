import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test as base } from "@playwright/test";
import type { Recording } from "../lib/demo-client";

const RUNS = JSON.parse(readFileSync(new URL("../lib/runs.json", import.meta.url), "utf8")) as Recording[];
const path = (scenario: string) => `/runs/${RUNS.find((r) => r.scenario === scenario)!.initial.run.id}`;

// Every test fails on an error or warning in the browser console.
const test = base.extend({
  page: async ({ page }, use) => {
    const problems: string[] = [];
    page.on("console", (m) => ["error", "warning"].includes(m.type()) && problems.push(m.text()));
    page.on("pageerror", (e) => problems.push(e.message));
    await use(page);
    expect(problems).toEqual([]);
  },
});

const status = (page: Page) => page.locator(".title-row .status");
const slider = (page: Page) => page.getByRole("slider", { name: "Event to show" });

async function looksRight(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0]!.target}`)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

for (const [name, options] of Object.entries({
  light: { colorScheme: "light" as const },
  dark: { colorScheme: "dark" as const },
  phone: { viewport: { width: 375, height: 760 }, isMobile: true, hasTouch: true },
})) {
  test.describe(name, () => {
    test.use(options);
    test("pages are accessible and fit the screen", async ({ page }) => {
      await page.goto("/");
      await expect(page.locator("tbody tr")).toHaveCount(RUNS.length);
      await looksRight(page);
      for (const scenario of ["worker_crash_limit", "waiting_approval"]) {
        await page.goto(path(scenario));
        await expect(slider(page)).toBeVisible();
        await looksRight(page);
      }
      await page.getByRole("button", { name: "Reject…" }).click();
      await looksRight(page);
    });
  });
}

test("every recorded run shows the final status of the engine", async ({ page }) => {
  const labels: Record<string, string> = { waiting_approval: "Needs approval" };
  for (const { scenario, final } of RUNS) {
    await page.goto(path(scenario));
    await expect(status(page)).toHaveText(new RegExp(labels[final.run.status] ?? final.run.status, "i"));
  }
});

test("replay with the keyboard shows the past without later results", async ({ page }) => {
  await page.goto(path("worker_lost_and_resumed"));
  await slider(page).focus();
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
  await expect(page.locator(".readout")).toContainText("worker-a stopped responding");
  await expect(page.locator(".summary")).toContainText("Its worker was lost");
  await expect(page.getByText("None at this point.")).toBeVisible();
  await looksRight(page);
  await page.getByRole("button", { name: "Back to now" }).click();
  await expect(status(page)).toHaveText("Succeeded");
});

test("an agent's steps appear one decision at a time and end with an answer", async ({ page }) => {
  await page.goto(path("scripted_agent_writes_a_report"));
  await expect(page.getByRole("region", { name: "Answer" })).toContainText("report.md");
  await looksRight(page);
  await slider(page).focus();
  await page.keyboard.press("Home");
  await expect(page.getByRole("region", { name: "Answer" })).toBeHidden();
  await expect(page.locator(".summary")).toContainText("0 of 1 steps");
  await expect(page.getByRole("button", { name: "read_file" }).first()).toBeDisabled();
  await looksRight(page);
});

test("replay plays to the end and returns to the present", async ({ page }) => {
  await page.goto(path("cancelled"));
  await page.getByRole("button", { name: "Replay" }).click();
  await expect(status(page)).toHaveText("Queued");
  await expect(status(page)).toHaveText("Cancelled");
  await expect(page.getByRole("button", { name: "Back to now" })).toBeHidden();
});

test("an approved run continues, also when the connection is cut", async ({ page }) => {
  await page.goto(path("waiting_approval"));
  await page.getByRole("button", { name: "Approve…" }).click();
  const send = page.getByRole("button", { name: "Approve delete_files" });
  await expect(send).toBeDisabled();
  await page.getByLabel("Your name").fill("Ali");
  await send.click();
  await page.getByRole("button", { name: "Cut the connection" }).click();
  await expect(page.getByText("Connection lost, trying again…")).toBeVisible();
  await expect(status(page)).toHaveText("Succeeded", { timeout: 15_000 });
  await expect(page.locator(".log li")).toHaveCount(12);
  await expect(page.getByText('"report done"')).toBeVisible();
  await page.getByRole("link", { name: "All runs", exact: true }).click();
  await expect(page.locator("tbody tr", { hasText: "waiting approval" })).toContainText("Succeeded");
});

test("a rejection needs a reason, which is shown as plain text", async ({ page }) => {
  await page.goto(path("waiting_approval"));
  await page.getByRole("button", { name: "Reject…" }).click();
  await page.getByLabel("Your name").fill("Ali");
  const send = page.getByRole("button", { name: "Reject delete_files" });
  await expect(send).toBeDisabled();
  await page.getByLabel("Reason").fill("too <b>risky</b>");
  await send.click();
  await expect(page.locator(".summary")).toContainText("Ali rejected it: too <b>risky</b>.");
  await expect(status(page)).toHaveText("Failed");
});

test("a run can be cancelled after a second click", async ({ page }) => {
  await page.goto(path("waiting_approval"));
  await page.getByRole("button", { name: "Cancel run…" }).click();
  await page.getByRole("button", { name: "Cancel run", exact: true }).click();
  await expect(status(page)).toHaveText("Cancelled");
});

test("an unknown run is explained", async ({ page }) => {
  await page.goto("/runs/nope");
  await expect(page.getByRole("alert").filter({ hasText: "no run with this id" })).toBeVisible();
  await looksRight(page);
});

test("the chosen theme survives a reload", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Theme").selectOption("dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});
