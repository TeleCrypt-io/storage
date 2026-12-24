import { test, expect } from "./fixtures";
import { registerE2eUser } from "./testUsers";
import { createVault, loginViaUI } from "./uiHelpers";
import type { PendingUpload } from "../../src/lib/pendingUploads";
import type { Session } from "../../src/lib/session";

const HOMESERVER = "http://localhost:8008";

test("partial upload survives reload and can be cleaned up after an outage", async ({ page }) => {
  const user = await registerE2eUser("e2e_upload_cleanup");
  await loginViaUI(page, user);
  const vaultId = await createVault(page, "Upload recovery");
  const sendAttachment = "**/send/m.room.encrypted/**";
  const mediaDeletion = "**/_matrix/client/unstable/io.telecrypt/media/*";
  const reject = { status: 403, contentType: "application/json", body: JSON.stringify({ errcode: "M_FORBIDDEN", error: "controlled outage" }) };

  let allocatedMediaUri: string | undefined;
  await page.route("**/_matrix/media/v1/create**", async (route) => {
    const response = await route.fetch();
    if (response.ok()) {
      const json = (await response.json()) as { content_uri?: string };
      allocatedMediaUri = json.content_uri;
    }
    await route.fulfill({ response });
  });
  await page.route(sendAttachment, (route) => route.fulfill(reject));
  await page.route(mediaDeletion, (route) => route.fulfill(reject));

  await page.getByTestId("file-input").setInputFiles({ name: "partial.txt", mimeType: "text/plain", buffer: Buffer.from("recover this upload") });
  await expect(page.getByTestId("cleanup-upload")).toBeEnabled();
  const { session, receipt } = await page.evaluate(() => {
    const session = JSON.parse(sessionStorage.getItem("telecrypt-io-ui:session")!) as Session;
    const key = `telecrypt-io-ui:pending-uploads:${JSON.stringify([session.homeserver, session.userId])}`;
    return { session, receipt: (JSON.parse(localStorage.getItem(key)!) as PendingUpload[])[0] };
  });
  expect(receipt.treeId).toBe(vaultId);
  expect(receipt.mediaId).toBe(allocatedMediaUri);
  expect(receipt.fileId).toBeUndefined();
  const media = new URL(receipt.mediaId);
  const mediaUrl = `${HOMESERVER}/_matrix/client/v1/media/download/${media.host}${media.pathname}`;
  const headers = { Authorization: `Bearer ${session.accessToken}` };
  expect((await fetch(mediaUrl, { headers })).status).toBe(200);

  await page.reload();
  await expect(page.getByTestId("nav-vaults")).toBeEnabled({ timeout: 60_000 });
  await page.getByTestId("nav-vaults").click();
  await page.getByTestId("cleanup-upload").click();
  await expect(page.getByTestId("upload-cleanup-error")).toContainText("controlled outage");
  await expect(page.getByTestId("cleanup-upload")).toBeEnabled();

  await page.unroute(sendAttachment);
  await page.unroute(mediaDeletion);
  await page.getByTestId("cleanup-upload").click();
  await expect(page.getByTestId("pending-upload-cleanup")).not.toBeVisible();
  expect((await fetch(mediaUrl, { headers })).status).toBe(404);

  await page.reload();
  await expect(page.getByTestId("nav-vaults")).toBeEnabled({ timeout: 60_000 });
  await page.getByTestId("nav-vaults").click();
  await expect(page.getByTestId("pending-upload-cleanup")).not.toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator(`[data-testid="vault-item"][data-vault-id="${vaultId}"]`).getByTestId("delete-vault").click();
  await expect(page.getByTestId("no-vaults")).toBeVisible();
  await page.getByTestId("logout").click();
  await expect(page.getByTestId("oidc-login")).toBeEnabled({ timeout: 60_000 });
});

test("persists upload receipt before attachment event and lets the user clean up rejected uploads", async ({ page }) => {
  const user = await registerE2eUser("e2e_orphan_cleanup");
  await loginViaUI(page, user);
  const vaultId = await createVault(page, "Orphan recovery");
  let mediaId: string | undefined;
  let receiptBeforeAttach: PendingUpload | undefined;

  await page.route("**/_matrix/media/v1/create**", async (route) => {
    const response = await route.fetch();
    if (response.ok()) {
      const json = (await response.json()) as { content_uri?: string };
      mediaId = json.content_uri;
    }
    await route.fulfill({ response });
  });
  await page.route("**/send/m.room.encrypted/**", async (route) => {
    receiptBeforeAttach = await page.evaluate(() => {
      const session = JSON.parse(sessionStorage.getItem("telecrypt-io-ui:session")!) as Session;
      const key = `telecrypt-io-ui:pending-uploads:${JSON.stringify([session.homeserver, session.userId])}`;
      return (JSON.parse(localStorage.getItem(key)!) as PendingUpload[])[0];
    });
    await route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ errcode: "M_FORBIDDEN", error: "attachment rejected" }) });
  });

  await page.getByTestId("file-input").setInputFiles({ name: "orphan.txt", mimeType: "text/plain", buffer: Buffer.from("orphan upload") });
  await expect(page.getByTestId("vault-detail-error")).toContainText("Retain the receipt");
  expect(receiptBeforeAttach?.treeId).toBe(vaultId);
  expect(receiptBeforeAttach?.fileId).toBeUndefined();
  expect(receiptBeforeAttach?.mediaId).toBe(mediaId);
  expect(mediaId).toBeTruthy();

  await page.unroute("**/send/m.room.encrypted/**");
  await page.getByTestId("cleanup-upload").click();
  await expect(page.getByTestId("pending-upload-cleanup")).not.toBeVisible();
  const session = await page.evaluate(() => JSON.parse(sessionStorage.getItem("telecrypt-io-ui:session")!) as Session);
  const media = new URL(mediaId!);
  const mediaUrl = `${HOMESERVER}/_matrix/client/v1/media/download/${media.host}${media.pathname}`;
  expect((await fetch(mediaUrl, { headers: { Authorization: `Bearer ${session.accessToken}` } })).status).toBe(404);

  page.once("dialog", (dialog) => dialog.accept());
  await page.locator(`[data-testid="vault-item"][data-vault-id="${vaultId}"]`).getByTestId("delete-vault").click();
  await expect(page.getByTestId("no-vaults")).toBeVisible();
  await page.getByTestId("logout").click();
  await expect(page.getByTestId("oidc-login")).toBeEnabled({ timeout: 60_000 });
});
