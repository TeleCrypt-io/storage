/** Held until this document is destroyed; acquired before importing the app or SDK. */
export function acquireStorageTabLock(locks: LockManager | undefined = navigator.locks): Promise<"acquired" | "blocked" | "unsupported"> {
  if (!locks) return Promise.resolve("unsupported");
  return new Promise((resolve, reject) => {
    void locks.request("telecrypt-storage-tab-lock", { mode: "exclusive", ifAvailable: true }, (lock) => {
      resolve(lock ? "acquired" : "blocked");
      if (lock) return new Promise<void>(() => { /* The browser releases it when the tab closes. */ });
    }).catch(reject);
  });
}

export function showTabLockNotice(root: HTMLElement, state: "blocked" | "unsupported" | "error"): void {
  const heading = document.createElement("h1");
  const message = document.createElement("p");
  const retry = document.createElement("button");
  heading.textContent = state === "blocked" ? "TeleCrypt Storage is already open in another tab" : "TeleCrypt Storage could not open safely";
  message.textContent = state === "blocked"
    ? "Close the other TeleCrypt Storage tab, then reload this tab to continue."
    : state === "unsupported"
      ? "This browser cannot protect your encryption data across tabs. Open TeleCrypt Storage in a browser that supports Web Locks."
      : "The browser could not reserve access to your encryption data. Close other TeleCrypt Storage tabs and retry.";
  retry.textContent = "Reload / Retry";
  retry.addEventListener("click", () => window.location.reload());
  root.style.cssText = "max-width:38rem;margin:10vh auto;padding:2rem;font-family:system-ui;line-height:1.6";
  root.replaceChildren(heading, message, retry);
}
