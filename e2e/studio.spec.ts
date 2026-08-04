import { expect, test } from "@playwright/test";

test("the signed-out studio keeps its authentication gate when generation is paused", async ({
  page,
}) => {
  await page.goto("/chalk");

  await expect(page).toHaveURL(/\/chalk$/);
  await expect(page.getByRole("heading", { level: 1, name: "Chalk" })).toBeVisible();
  await expect(page.getByText("Sign in to open your chats and completed gallery.")).toBeVisible();

  const username = page.getByLabel("Username or email");
  const password = page.getByLabel("Password");
  const signIn = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(username).toBeVisible();
  await expect(password).toBeVisible();
  await expect(signIn).toBeDisabled();

  await username.fill("showcase-reviewer@example.com");
  await password.fill("not-submitted");
  await expect(signIn).toBeEnabled();

  await expect(page.getByRole("heading", { name: "Generated lesson" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "How Chalk works" })).toHaveCount(0);
  await expect(page.locator("video")).toHaveCount(0);
});
