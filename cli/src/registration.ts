import { randomBytes } from "node:crypto";
import { CookieJar } from "tough-cookie";
import { parseHTML } from "linkedom";
import { discoverOidcIssuer, StorageError, validateOidcEndpoint } from "@telecrypt-io/storage/core";
import { assertTrustedHomeserver } from "./oidc.js";

/** A short-lived browser session for MAS's public forms. Cookies never touch disk. */
export class RegistrationBrowser {
  private readonly cookies = new CookieJar();
  private readonly origin: string;

  constructor(issuer: string, private readonly signal: AbortSignal) {
    this.origin = new URL(validateOidcEndpoint(issuer, "registration issuer")).origin;
  }

  async request(target: string, fields?: Record<string, string>, completion = false): Promise<{ url: URL; html: string }> {
    let url = new URL(target, this.origin);
    let method = fields ? "POST" : "GET";
    let body = fields ? new URLSearchParams(fields).toString() : undefined;
    for (let redirects = 0; redirects < 10; redirects++) {
      if (url.origin !== this.origin || url.username || url.password) throw new StorageError("MAS redirected outside its origin");
      // Registration completes by redirecting to MAS's root. The TeleCrypt front
      // door need not serve that page; do not make a request to an unrelated route.
      if (completion && method === "GET" && ["/", "/welcome"].includes(url.pathname)) return { url, html: "" };
      const cookie = await this.cookies.getCookieString(url.href);
      const response = await fetch(url, {
        method, body, redirect: "manual",
        headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]),
      });
      for (const value of response.headers.getSetCookie()) await this.cookies.setCookie(value, url.href);
      const html = await response.text();
      if ([302, 303].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) throw new StorageError("MAS redirect has no destination");
        url = new URL(location, url);
        method = "GET"; body = undefined;
        continue;
      }
      if (!response.ok) throw new StorageError(`MAS registration returned HTTP ${response.status}`);
      return { url, html };
    }
    throw new StorageError("MAS registration exceeded its redirect limit");
  }

  async register(username: string, password: string, options: {
    email?: string;
    emailCode?: () => Promise<string>;
  } = {}): Promise<void> {
    const form = await this.request("/register");
    if (form.url.pathname !== "/register/password") throw new StorageError("MAS did not offer password registration");
    const { document } = parseHTML(form.html);
    if (document.querySelector('input[name="email"][required]') && !options.email) {
      throw new StorageError("MAS requires an email address; supply --email");
    }
    let step = await this.request(form.url.href, {
      csrf: csrfToken(form.html), username, password, password_confirm: password,
      email: options.email ?? "", accept_terms: "on",
    }, true);
    for (let count = 0; count < 3; count++) {
      if (["/", "/welcome"].includes(step.url.pathname)) return;
      if (/^\/register\/steps\/[^/]+\/verify-email$/u.test(step.url.pathname)) {
        if (!options.emailCode) throw new StorageError("MAS requires email verification; supply an email code");
        const code = (await options.emailCode()).trim();
        if (!/^\d{6}$/u.test(code)) throw new StorageError("MAS email verification code must be six digits");
        const verified = await this.request(step.url.href, { csrf: csrfToken(step.html), code }, true);
        if (verified.url.pathname === step.url.pathname) throw new StorageError("MAS rejected the email verification code");
        step = verified;
      } else if (/^\/register\/steps\/[^/]+\/display-name$/u.test(step.url.pathname)) {
        step = await this.request(step.url.href, { csrf: csrfToken(step.html), action: "skip" }, true);
      } else {
        throw new StorageError("MAS rejected registration or requires an additional registration step");
      }
    }
    if (!["/", "/welcome"].includes(step.url.pathname)) throw new StorageError("MAS registration did not complete");
  }

  async approve(userCode: string): Promise<void> {
    const form = await this.request("/link");
    if (form.url.pathname !== "/link") throw new StorageError("MAS did not offer device linking");
    const consent = await this.request(form.url.href, { csrf: csrfToken(form.html), code: userCode });
    if (!/^\/device\/[^/]+$/u.test(consent.url.pathname)) throw new StorageError("MAS did not offer device consent");
    const result = await this.request(consent.url.href, {
      csrf: csrfToken(consent.html), confirm_device: "on", action: "consent",
    });
    if (result.url.href !== consent.url.href) throw new StorageError("MAS device consent did not complete");
  }
}

export function csrfToken(html: string): string {
  const { document } = parseHTML(html);
  const value = document.querySelector('input[name="csrf"]')?.getAttribute("value");
  if (!value) throw new StorageError("MAS form has no CSRF token");
  return value;
}

export function registrationCredentials(username?: string): { username: string; password: string } {
  const localpart = username ?? `agent-${randomBytes(12).toString("hex")}`;
  if (!/^[a-z0-9][a-z0-9._=-]{0,254}$/u.test(localpart)) throw new StorageError("registration username must be a lowercase Matrix localpart");
  return { username: localpart, password: randomBytes(32).toString("base64url") };
}

export async function registrationBrowser(homeserver: string, serverName: string, signal: AbortSignal): Promise<RegistrationBrowser> {
  assertTrustedHomeserver(homeserver, serverName);
  const metadata = await discoverOidcIssuer(homeserver, signal);
  return new RegistrationBrowser(metadata.issuer, signal);
}
