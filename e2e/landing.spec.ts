import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("landing page is responsive, captioned, and accessible", async ({ page, request }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Type a prompt");
  const showcaseLink = page.getByRole("link", { name: "Open showcase", exact: true });
  await expect(showcaseLink).toHaveCount(1);
  await expect(showcaseLink).toHaveAttribute("href", "/showcase");
  const navigation = page.getByRole("navigation");
  const studioLink = navigation.getByRole("link", { name: "Open studio", exact: true });
  await expect(studioLink).toHaveCount(1);
  await expect(studioLink).toHaveAttribute("href", "/chalk");
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(/judge showcase|temporarily paused/i);

  const hasHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(hasHorizontalOverflow).toBe(false);

  const demo = page.locator("video").first();
  await expect(demo).toBeVisible();
  const captionTrack = demo.locator('track[kind="captions"]');
  await expect(captionTrack).toHaveCount(1);
  await expect(captionTrack).toHaveAttribute("src", "/landing/water-cycle.vtt");

  const captionResponse = await request.get("/landing/water-cycle.vtt");
  expect(captionResponse.ok()).toBe(true);
  expect(captionResponse.headers()["content-type"]).toContain("text/vtt");
  const captions = await captionResponse.text();
  expect(captions).toContain("WEBVTT");
  expect(captions).toContain("00:02:02.193 --> 00:02:06.750");

  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(
    results.violations,
    results.violations.map((violation) => `${violation.id}: ${violation.help}`).join("\n"),
  ).toEqual([]);

  await showcaseLink.click();
  await expect(page).toHaveURL(/\/showcase$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Explore a complete lesson Chalk already generated.",
  );
});

test("deployment health endpoint is machine-readable", async ({ request }) => {
  const response = await request.get("/health");
  expect(response.ok()).toBe(true);
  await expect(response.json()).resolves.toMatchObject({
    status: "ok",
    service: "chalk-web",
    mode: "generation-paused",
    generationEnabled: false,
    convexConfigured: true,
    showcaseAvailable: true,
    studioReady: true,
  });
});
