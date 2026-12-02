// The demo tour end to end against a running app: it plays through every
// chapter on this dataset (the cast route finds its examples, every step's
// "done" check passes), and a real click pauses it and Resume carries on.
// Speeded up with ?speed= (reading pauses shrink; real loads don't).
import { expect, test } from "./fixtures";

test.describe.configure({ mode: "serial" });

test("the main tour plays to the end", async ({ page }) => {
  test.setTimeout(8 * 60_000);
  await page.goto("/?demo=main&speed=10");
  const bar = page.locator(".demo-bar");
  const caption = page.locator(".demo-bubble .demo-caption");
  await expect(bar.getByRole("button", { name: "Pause" })).toBeVisible({ timeout: 60_000 });
  // Each chapter is reached in order (a skipped chapter means its cast role
  // wasn't found on this dataset).
  const titles: string[] = [];
  const deadline = Date.now() + 7 * 60_000;
  for (;;) {
    const title = (await bar.locator(".demo-title").textContent()) ?? "";
    if (title && titles[titles.length - 1] !== title) titles.push(title);
    const text = (await caption.count()) ? ((await caption.textContent()) ?? "") : "";
    expect(text, "the tour stopped with an error").not.toContain("The tour stopped");
    if (text.includes("That's the tour")) break;
    if (Date.now() > deadline) throw new Error(`tour didn't finish; chapters seen: ${titles.join(" | ")}`);
    await page.waitForTimeout(500);
  }
  const chapters = titles.filter((t) => /^\d+\/\d+ · /.test(t)).map((t) => t.replace(/^\d+\/\d+ · /, ""));
  expect(chapters).toEqual([
    "The territory", "Into a hot spot", "Solar nobody registered", "One customer, many sites",
    "The owner", "Build a focus group", "Ask the map", "Your turn",
  ]);
});

test("a click pauses the tour and Resume picks it back up", async ({ page }) => {
  test.setTimeout(4 * 60_000);
  await page.goto("/?demo=main&speed=4");
  const bar = page.locator(".demo-bar");
  await expect(bar.locator(".demo-title")).toContainText("2/8", { timeout: 120_000 });
  // A real click on the map.
  const map = page.locator(".explorer-map-container canvas").first();
  const box = await map.boundingBox();
  await page.mouse.click(box!.x + 40, box!.y + box!.height - 60);
  await expect(bar.locator(".demo-title")).toContainText("Paused");
  await bar.getByRole("button", { name: /Resume/ }).click();
  await expect(bar.locator(".demo-title")).not.toContainText("Paused");
  await expect(bar.locator(".demo-title")).toContainText("3/8", { timeout: 120_000 });
  await bar.getByRole("button", { name: "Close the tour" }).click();
  await expect(page.locator(".demo-ui")).toHaveCount(0);
});
