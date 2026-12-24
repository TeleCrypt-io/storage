import { test, expect } from "./fixtures";
import { registerE2eUser } from "./testUsers";
import { createVault, loginViaUI, openVaultByName, uploadFile } from "./uiHelpers";

test("rename and delete a file", async ({ page }) => {
  const user = await registerE2eUser("e2e_rename_file");
  await loginViaUI(page, user);
  await createVault(page, "RenameTest");
  await openVaultByName(page, "RenameTest");

  const original = Buffer.from("rename me");
  await uploadFile(page, "old.txt", "text/plain", original);

  const row = page.locator('[data-testid="file-item"]', { hasText: "old.txt" });
  await row.getByTestId("rename-file").click();
  const input = page.getByTestId("rename-input");
  await input.fill("new.txt");
  await input.press("Enter");
  await expect(page.locator('[data-testid="file-item"]', { hasText: "new.txt" })).toBeVisible({
    timeout: 20000,
  });

  page.once("dialog", (d) => d.accept());
  await page.locator('[data-testid="file-item"]', { hasText: "new.txt" }).getByTestId("delete-file").click();
  await expect(page.getByTestId("no-files")).toBeVisible({ timeout: 20000 });
});
