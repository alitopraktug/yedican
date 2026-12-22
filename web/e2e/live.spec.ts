import { createApiClient } from "../lib/api-client";
import { atTheStart, withoutAdded } from "../lib/history";
import { createInitialRunState, reduceEvents } from "../lib/reducer";
import { RunStream } from "../lib/stream";
import type { Run, RunEvent, Step } from "../lib/types";
import { expect, looksRight, slider, status, test } from "./panel-test";

const API = "http://127.0.0.1:8123";
const client = createApiClient(API);

const AGENT = { kind: "llm", name: "agent", cost: 1, input: { goal: "Add up sales.csv by region" } };
const work = (say: string, input: object = {}, approval?: object) =>
  ({ kind: "tool", name: "work", cost: 1, input: { say, ...input }, approval });
const ASK = { risk: "high", summary: "Delete 3 old files", timeout_s: 600 };

async function start(name: string, ...steps: object[]): Promise<Run> {
  const answer = await fetch(`${API}/runs`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, steps }),
  });
  expect(answer.status).toBe(201);
  return (await answer.json()) as Run;
}

test("an agent's run can be followed from the queue to its answer, although its worker dies", async ({ page }) => {
  await page.goto("/");
  await start("follow me", AGENT);
  await page.getByRole("link", { name: "follow me" }).click(); // the list shows it without a reload
  await expect(page.locator(".stream")).toHaveText("Live");
  await expect(page.locator(".log")).toContainText("stopped responding and lost the run");
  await expect(page.locator(".log")).toContainText("continued the run from run_python");

  await expect(page.getByRole("heading", { name: "file report.md" })).toBeVisible();
  await looksRight(page);
  await page.getByRole("button", { name: "Approve…" }).click();
  await page.getByLabel("Your name").fill("Ali");
  await page.getByRole("button", { name: "Approve save_file" }).click();
  await expect(page.getByRole("region", { name: "Answer" })).toContainText("North sold the most");
  await expect(status(page)).toHaveText("Succeeded");
  await expect(page.locator(".summary")).toContainText("1 worker was lost on the way. Only run_python had to run again.");

  // The same run, later: loaded from its history, and played back from there.
  await page.reload();
  await expect(page.getByRole("region", { name: "Answer" })).toBeVisible();
  await slider(page).focus();
  await page.keyboard.press("Home");
  await expect(status(page)).toHaveText("Queued");
  await expect(page.locator(".summary")).toContainText("0 of 1 steps");
});

test("the state built from live events is the one in the database", async () => {
  const run = await start("compare", AGENT);
  const [first, steps] = await Promise.all([client.getRun(run.id), client.getSteps(run.id)]);
  let begin = atTheStart(first, steps);
  let state = createInitialRunState(begin.run, begin.steps);
  const all: RunEvent[] = [];
  await new Promise<void>((finished) => {
    const stream = new RunStream(client, run.id, (events) => {
      all.push(...events);
      begin = { run: begin.run, steps: withoutAdded(begin.steps, events) };
      state = reduceEvents(state, events);
      const waiting = state.steps.find((s) => s.status === "waiting_approval");
      if (waiting) void client.decide(waiting.id, { decision: "approve", decided_by: "Ali" });
    }, (s) => s === "finished" && finished());
    void stream.start();
  });
  expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => i + 1));
  expect(all.map((e) => e.type)).toContain("worker_lost");
  // Events carry no outputs, and their times are a little later than those in the other tables.
  const comparable = (value: Run | Step[]) => JSON.parse(JSON.stringify(value), (key, v: unknown) =>
    key === "output" ? null : key.endsWith("_at") && v !== null ? "a time" : v) as unknown;
  expect(comparable(state.run)).toEqual(comparable(await client.getRun(run.id)));
  expect(comparable(state.steps)).toEqual(comparable(await client.getSteps(run.id)));
});

test("a rejection ends the run for everyone who watches it", async ({ page, context }) => {
  const run = await start("reject me", work("Found"), work("Deleted", {}, ASK));
  await page.goto(`/runs/${run.id}`);
  const other = await context.newPage();
  await other.goto(`/runs/${run.id}`);
  await expect(other.getByRole("button", { name: "Approve…" })).toBeVisible();
  await page.getByRole("button", { name: "Reject…" }).click();
  await page.getByLabel("Your name").fill("Ali");
  await page.getByLabel("Reason").fill("too <b>risky</b>");
  await page.getByRole("button", { name: "Reject work" }).click();
  for (const p of [page, other]) {
    await expect(p.locator(".summary")).toContainText("Ali rejected it: too <b>risky</b>.");
    await expect(p.getByRole("button", { name: "Approve…" })).toBeHidden();
  }
});

test("a running run stops before the next step when it is cancelled", async ({ page }) => {
  const run = await start("cancel me", work("First", { seconds: 2 }), work("Second"));
  await page.goto(`/runs/${run.id}`);
  await expect(status(page)).toHaveText("Running");
  await page.getByRole("button", { name: "Cancel run…" }).click();
  await page.getByRole("button", { name: "Cancel run", exact: true }).click();
  await expect(page.getByText("Stopping before the next step…")).toBeVisible();
  await expect(status(page)).toHaveText("Cancelled");
  await expect(page.locator(".summary")).toContainText("1 of 2 steps");
});

test("texts from a run are never read as HTML", async ({ page }) => {
  const evil = "<img src=x onerror=alert(1)>";
  const run = await start(evil, work(evil));
  await page.goto(`/runs/${run.id}`);
  await expect(page.getByRole("heading", { name: evil })).toBeVisible();
  await expect(page.locator("pre", { hasText: '"said": "<img' })).toBeVisible();
  await expect(page.locator("img")).toHaveCount(0);
});

test("the list loads older runs and stays up to date", async ({ page }) => {
  for (let i = 1; i <= 25; i++) await start(`many ${i}`, work("x", { seconds: 0 }));
  await page.goto("/");
  const rows = page.locator("tbody tr");
  await expect(rows.first()).toBeVisible();
  await expect(rows.filter({ hasText: /^many 1(?!\d)/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Load older runs" }).click();
  await expect(rows.filter({ hasText: /^many 1(?!\d)/ })).toHaveCount(1);
  await start("the newest", work("x"));
  await expect(rows.filter({ hasText: "the newest" })).toContainText("Succeeded");
  await expect(rows.filter({ hasText: /^many 1(?!\d)/ })).toContainText("Succeeded");
});

test.describe("without a connection", () => {
  test.use({ expected: [/net::ERR_/] }); // the browser reports every failed request

  test("the list explains what is wrong and recovers", async ({ page }) => {
    await page.route(`${API}/**`, (route) => route.abort());
    await page.goto("/");
    const alert = page.getByRole("alert").filter({ hasText: "No answer from the API" });
    await expect(alert).toContainText("http://localhost:3101");
    await looksRight(page);
    await page.getByRole("link", { name: "Try the demo instead" }).click();
    await expect(page.getByRole("button", { name: "Start the agent" })).toBeVisible();
    await page.getByRole("link", { name: "All recorded runs" }).click();
    await page.getByRole("link", { name: "Live runs" }).click();
    await expect(alert).toBeVisible();
    await page.unroute(`${API}/**`);
    await start("back again", work("x"));
    await expect(page.getByRole("link", { name: "back again" })).toBeVisible();
    await expect(alert).toBeHidden();
    await page.route(`${API}/**`, (route) => route.abort());
    await expect(alert).toContainText("may be out of date");
    await expect(page.getByRole("link", { name: "back again" })).toBeVisible();
  });

  test("a run catches up with what it missed", async ({ page }) => {
    let cut = () => {};
    await page.routeWebSocket(/\/stream/, (socket) => {
      const server = socket.connectToServer();
      cut = () => {
        void server.close();
        void socket.close();
      };
    });
    const run = await start("cut me off", work("First", { seconds: 1 }), work("Second"), work("Third"));
    await page.goto(`/runs/${run.id}`);
    await expect(page.locator(".stream")).toHaveText("Live");
    await page.route(`${API}/**`, (route) => route.abort());
    cut();
    await expect(page.getByText("Connection lost, trying again…")).toBeVisible();
    await expect.poll(async () => (await client.getRun(run.id)).status).toBe("succeeded");
    await expect(status(page)).not.toHaveText("Succeeded");
    await page.unroute(`${API}/**`);
    await expect(status(page)).toHaveText("Succeeded");
    await expect(page.locator(".log li")).toHaveCount(9);
    await expect(page.locator("pre", { hasText: '"said": "Third"' })).toBeVisible();
  });

  test("an output is never shown wrong, only late", async ({ page }) => {
    const run = await start("late output", work("First", { seconds: 1 }));
    await page.goto(`/runs/${run.id}`);
    await expect(status(page)).toHaveText("Running");
    await page.route("**/steps", (route) => route.abort());
    await expect(status(page)).toHaveText("Succeeded");
    await expect(page.getByText("Loading…")).toBeVisible();
    await page.unroute("**/steps");
    await expect(page.locator("pre", { hasText: '"said": "First"' })).toBeVisible();
  });
});

test.describe("an unknown run", () => {
  test.use({ expected: [/404/] });

  test("is explained", async ({ page }) => {
    for (const id of ["nope", "00000000-0000-0000-0000-000000000000"]) {
      await page.goto(`/runs/${id}`);
      await expect(page.getByRole("alert").filter({ hasText: "there is no run with this id" })).toBeVisible();
    }
    await looksRight(page);
  });
});

test.describe("starting a run", () => {
  test.use({ expected: [/422/] }); // the browser reports the steps that the API refuses

  test("a run can be started in the panel, with a goal or with steps", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "New run" }).click();
    await looksRight(page);
    await page.getByLabel("Name of the run").fill("From the panel");
    await page.getByRole("textbox", { name: "Goal" }).fill("Add up sales.csv by region");
    await page.getByRole("button", { name: "Start the run" }).click();
    await expect(page.getByRole("heading", { name: "From the panel" })).toBeVisible();
    await expect(page.locator(".log")).toContainText("started agent");

    await page.goto("/new");
    await page.getByLabel("I list the steps").check();
    await page.getByLabel("Name of the run").fill("Two steps");
    const steps = page.getByRole("textbox", { name: "Steps" });
    const example = await steps.inputValue();
    await steps.fill("[{");
    await page.getByRole("button", { name: "Start the run" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "not valid JSON" })).toBeVisible();
    await steps.fill('[{ "kind": "magic", "name": "work" }]');
    await page.getByRole("button", { name: "Start the run" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "kind" })).toBeVisible();
    await looksRight(page);
    await steps.fill(example);
    await page.getByRole("button", { name: "Start the run" }).click();
    await expect(page.getByRole("heading", { name: "Send 12 invoices" })).toBeVisible();
  });
});
