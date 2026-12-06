import { test, expect } from "@playwright/test";

// Exercise the real entry point, browser locks and IndexedDB without a backend.
// This minimal App opens a real database as soon as the entry point imports it.
test("one tab owns initialization; closing it lets retry and subsequent tabs initialize", async ({ context }) => {
  await context.route("**/src/App.tsx", (route) => route.fulfill({ contentType: "application/javascript", body: `
    import React from '/node_modules/.vite/deps/react.js';
    indexedDB.open('tab-lock-startup-probe');
    export default function App() { return React.createElement('p', null, 'Store initialized'); }
  ` }));
  await context.addInitScript(() => {
    const open = indexedDB.open.bind(indexedDB);
    Object.defineProperty(window, "storeOpenCount", { value: { count: 0 } });
    indexedDB.open = (...args) => {
      (window as unknown as { storeOpenCount: { count: number } }).storeOpenCount.count++;
      return open(...args);
    };
  });
  const first = await context.newPage();
  await first.goto("/");
  await expect(first.getByText("Store initialized", { exact: true })).toBeVisible();
  expect(await first.evaluate(() => (window as unknown as { storeOpenCount: { count: number } }).storeOpenCount.count)).toBe(1);
  const second = await context.newPage();
  await second.goto("/");
  await expect(second.getByRole("heading", { name: "TeleCrypt Storage is already open in another tab" })).toBeVisible();
  expect(await second.evaluate(() => (window as unknown as { storeOpenCount: { count: number } }).storeOpenCount.count)).toBe(0);
  await first.close();
  await second.getByRole("button", { name: "Reload / Retry" }).click();
  await expect(second.getByText("Store initialized", { exact: true })).toBeVisible();
  await second.close();
  const third = await context.newPage();
  await third.goto("/");
  await expect(third.getByText("Store initialized", { exact: true })).toBeVisible();
});

test("unsupported Web Locks gives a clear notice before app import or IndexedDB access", async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(navigator, "locks", { value: undefined }); });
  let appImports = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/src/App.tsx") appImports++; });
  await page.goto("/");
  await expect(page.getByText("This browser cannot protect your encryption data across tabs.", { exact: false })).toBeVisible();
  expect(appImports).toBe(0);
});
