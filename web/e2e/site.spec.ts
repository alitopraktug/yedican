import { expect, looksRight, slider, status, test } from "./panel-test";

for (const [name, options] of Object.entries({
  light: { colorScheme: "light" as const },
  dark: { colorScheme: "dark" as const },
  phone: { viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true },
})) {
  test.describe(name, () => {
    test.use(options);
    for (const path of ["./", "./tr/"]) {
      test(`${path} is accessible and fits the screen`, async ({ page }) => {
        await page.goto(path);
        await looksRight(page);
      });
    }
  });
}

test("the Turkish page works from the first click to the recorded run", async ({ page }) => {
  await page.goto("./");
  await page.getByRole("link", { name: "Türkçe" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Yapay zekâ ajanın kaldığı yerden devam etsin");
  const says = page.locator(".experiment").getByRole("status");
  await page.getByRole("button", { name: "Ajanı başlat" }).click();
  await expect(says).toContainText("7 adımdan 3. adımda: Model kod yazıyor");
  await page.getByRole("button", { name: "worker-a’yı öldür" }).click();
  await expect(says).toContainText("(yeniden)");
  await expect(page.locator(".result h3")).toHaveText("Biten 2 adım korundu. Yalnızca “Model kod yazıyor” yeniden çalıştı.",
    { timeout: 30_000 });
  await looksRight(page);
  await page.getByRole("link", { name: "bütün olaylarına bak" }).click();
  await expect(status(page)).toHaveText("Succeeded");
  await page.reload();
  await expect(status(page)).toHaveText("Succeeded");
  await page.getByRole("link", { name: "What is this?" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your AI agent goes on where it stopped");
});

test("every link inside the site works, and it loads nothing from elsewhere", async ({ page, request, baseURL }) => {
  const foreign: string[] = [];
  page.on("request", (r) => r.url().startsWith(baseURL!) || foreign.push(r.url()));
  for (const path of ["./", "./tr/", "./demo/runs/"]) {
    await page.goto(path);
    await expect(page.locator("a").nth(5)).toBeVisible();
    const links = await page.locator("a").evaluateAll((all) => all.map((a) => (a as HTMLAnchorElement).href));
    for (const link of new Set(links.filter((l) => l.startsWith(new URL(baseURL!).origin)))) {
      expect((await request.get(link)).status(), link).toBe(200);
    }
  }
  await page.locator("tbody a").first().click();
  await expect(slider(page)).toBeVisible();
  expect(foreign).toEqual([]);
});

test("a shared link has a title, a text and a picture", async ({ page }) => {
  await page.goto("./tr/");
  const og = (name: string) => page.locator(`meta[property="og:${name}"]`).first().getAttribute("content");
  expect(await og("title")).toContain("kaldığı yerden");
  expect(await og("image")).toBe("https://alitopraktug.github.io/yedican/share-tr.png");
  expect((await page.request.get("./share-tr.png")).status()).toBe(200);
});
