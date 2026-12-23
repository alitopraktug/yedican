import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test as base } from "@playwright/test";

/** Every test fails on an error or warning in the browser console, except those it lists in `expected`. */
export const test = base.extend<{ expected: RegExp[] }>({
  expected: [[], { option: true }],
  page: async ({ page, expected }, use) => {
    const problems: string[] = [];
    page.on("console", (m) => ["error", "warning"].includes(m.type()) && problems.push(m.text()));
    page.on("pageerror", (e) => problems.push(e.message));
    await use(page);
    expect(problems.filter((p) => !expected.some((e) => e.test(p)))).toEqual([]);
  },
});

export const status = (page: Page) => page.locator(".title-row .status");
export const slider = (page: Page) => page.getByRole("slider", { name: "Event to show" });

export async function looksRight(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0]!.target}`)).toEqual([]);
  // Not window.innerWidth: a phone zooms out until everything fits, so that is never too small.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

export { expect };
