import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { Recording } from "../lib/demo-client";
import { expect, looksRight, slider, status, test } from "./panel-test";

const RUNS = JSON.parse(readFileSync(new URL("../lib/runs.json", import.meta.url), "utf8")) as Recording[];
const experiment = (page: Page) => page.getByRole("region", { name: "Try it: kill the worker" });
const path = (scenario: string) => `/demo/runs/${RUNS.find((r) => r.scenario === scenario)!.initial.run.id}`;

for (const [name, options] of Object.entries({
  light: { colorScheme: "light" as const },
  dark: { colorScheme: "dark" as const },
  phone: { viewport: { width: 375, height: 760 }, isMobile: true, hasTouch: true },
})) {
  test.describe(name, () => {
    test.use(options);
    test("the start page is accessible and fits the screen, also after a crash", async ({ page }) => {
      await page.goto("/demo");
      await looksRight(page);
      await page.getByRole("button", { name: "Start the agent" }).click();
      await expect(experiment(page).getByRole("status")).toContainText("step 3 of 7");
      await looksRight(page);
      await page.getByRole("button", { name: "Kill worker-a" }).click();
      await expect(experiment(page).getByRole("heading", { level: 3 })).toBeVisible({ timeout: 30_000 });
      await looksRight(page);
    });
    test("pages are accessible and fit the screen", async ({ page }) => {
      await page.goto("/demo/runs");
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

test("a visitor kills the worker and sees what was kept", async ({ page }) => {
  await page.goto("/demo");
  await page.getByRole("button", { name: "Start the agent" }).click();
  const says = experiment(page).getByRole("status");
  await expect(says).toContainText("worker-a works on step 3 of 7: Model writes a script");
  await page.getByRole("button", { name: "Kill worker-a" }).click();
  await expect(says).toContainText("worker-a is dead. Its lease on the run has to end");
  await expect(page.getByRole("button", { name: "worker-a is dead" })).toBeDisabled();
  await expect(says).toContainText("worker-b works on step 3 of 7 again");
  const result = experiment(page).getByRole("heading", { level: 3 });
  await expect(result).toHaveText("2 finished steps were kept. Only “Model writes a script” ran again.", { timeout: 30_000 });
  await expect(experiment(page).locator(".block.lost")).toHaveCount(1);

  await page.getByRole("link", { name: "Look at every event" }).click();
  await expect(status(page)).toHaveText("Succeeded");
  await expect(page.locator(".summary")).toContainText("1 worker was lost on the way. Only agent had to run again.");
});

test("the experiment can be paused, and ends without a crash if nobody causes one", async ({ page }) => {
  await page.goto("/demo");
  await page.getByRole("button", { name: "Start the agent" }).click();
  const clock = experiment(page).locator(".readout .mono");
  await expect(clock).not.toHaveText("0:00");
  await page.getByRole("button", { name: "Pause" }).click();
  const stopped = await clock.textContent();
  await page.waitForTimeout(500);
  expect(await clock.textContent()).toBe(stopped);
  await page.getByRole("button", { name: "Go on" }).click();
  await expect(page.getByText("Nothing went wrong this time.")).toBeVisible({ timeout: 30_000 });
  await expect(experiment(page).locator(".block.lost")).toHaveCount(0);
  await page.getByRole("button", { name: "Start again" }).click();
  await expect(page.getByRole("button", { name: "Kill worker-a" })).toBeEnabled();
});

test("every link of the start page leads to a run", async ({ page }) => {
  await page.goto("/demo");
  const links = await page.locator(".situations a").evaluateAll((all) => all.map((a) => a.getAttribute("href")!));
  expect(links).toHaveLength(6);
  for (const link of links) {
    await page.goto(link);
    await expect(slider(page)).toBeVisible();
  }
});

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
  const send = page.getByRole("button", { name: "Approve pay_refund" });
  await expect(send).toBeDisabled();
  await page.getByLabel("Your name").fill("Ali");
  await send.click();
  await page.getByRole("button", { name: "Cut the connection" }).click();
  await expect(page.getByText("Connection lost, trying again…")).toBeVisible();
  await expect(status(page)).toHaveText("Succeeded", { timeout: 15_000 });
  await expect(page.locator(".log li")).toHaveCount(12);
  await expect(page.getByText("Sorry about the lamp!")).toBeVisible();
  await page.getByRole("link", { name: "All runs", exact: true }).click();
  await expect(page.locator("tbody tr").first()).toContainText("Succeeded");
});

test("a rejection needs a reason, which is shown as plain text", async ({ page }) => {
  await page.goto(path("waiting_approval"));
  await page.getByRole("button", { name: "Reject…" }).click();
  await page.getByLabel("Your name").fill("Ali");
  const send = page.getByRole("button", { name: "Reject pay_refund" });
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
  await page.goto("/demo/runs/nope");
  await expect(page.getByRole("alert").filter({ hasText: "no run with this id" })).toBeVisible();
  await looksRight(page);
});

test("the chosen theme survives a reload", async ({ page }) => {
  await page.goto("/demo");
  await page.getByLabel("Theme").selectOption("dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});
