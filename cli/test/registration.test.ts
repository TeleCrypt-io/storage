import { afterEach, describe, expect, it, vi } from "vitest";
import { RegistrationBrowser, csrfToken, registrationCredentials } from "../src/registration.js";

const issuer = "https://mas.example.test/";
const csrf = '<form><input value="csrf&amp;value" type="hidden" name="csrf"></form>';
const redirect = (location: string) => new Response(null, { status: 303, headers: { location } });

afterEach(() => vi.unstubAllGlobals());

describe("public MAS registration", () => {
  it("parses form fields independent of attribute ordering and HTML escaping", () => {
    expect(csrfToken(csrf)).toBe("csrf&value");
    expect(() => csrfToken("<form></form>")).toThrow("CSRF token");
  });

  it("generates distinct account credentials and rejects invalid localparts", () => {
    const first = registrationCredentials();
    const second = registrationCredentials();
    expect(first.username).toMatch(/^agent-[a-f0-9]+$/u);
    expect(first).not.toEqual(second);
    expect(first.password.length).toBeGreaterThanOrEqual(40);
    expect(registrationCredentials("my-agent").username).toBe("my-agent");
    expect(() => registrationCredentials("@bad:example.test")).toThrow("localpart");
  });

  it("registers and approves OAuth using the same private cookie session without fetching the completion root", async () => {
    const requests: { path: string; body: URLSearchParams; cookie: string | null }[] = [];
    const responses = [
      redirect("/register/password"),
      new Response(csrf, { headers: { "set-cookie": "session=browser-session; Path=/; Secure; HttpOnly" } }),
      redirect("/register/steps/id/finish"), redirect("/register/steps/id/display-name"), new Response(csrf),
      redirect("/register/steps/id/finish"), redirect("/"),
      new Response(csrf), redirect("/device/id"), new Response(csrf), new Response("Approved"),
    ];
    vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
      requests.push({ path: url.pathname, body: new URLSearchParams(init.body as string), cookie: new Headers(init.headers).get("cookie") });
      return responses.shift()!;
    }));
    const browser = new RegistrationBrowser(issuer, new AbortController().signal);
    await browser.register("agent", "private-password");
    await browser.approve("DEVICE-CODE");
    expect(requests.map((request) => request.path)).not.toContain("/");
    expect(requests[2].body.get("csrf")).toBe("csrf&value");
    expect(requests[2].body.get("password_confirm")).toBe("private-password");
    expect(requests[2].cookie).toBe("session=browser-session");
    expect(requests.at(-1)?.body.get("action")).toBe("consent");
    expect(requests[8].body.get("code")).toBe("DEVICE-CODE");
    expect(responses).toHaveLength(0);
  });

  it("rejects off-origin redirects before forwarding credentials or cookies", async () => {
    const fetch = vi.fn().mockResolvedValue(redirect("https://other.example.test/register"));
    vi.stubGlobal("fetch", fetch);
    const browser = new RegistrationBrowser(issuer, new AbortController().signal);
    await expect(browser.register("agent", "private-password")).rejects.toThrow("outside its origin");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reports rejected registration without echoing the form or password", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(redirect("/register/password"))
      .mockResolvedValueOnce(new Response(csrf)).mockResolvedValueOnce(new Response("private-password csrf-secret", { status: 429 })));
    const browser = new RegistrationBrowser(issuer, new AbortController().signal);
    await expect(browser.register("agent", "private-password")).rejects.toThrow(/^MAS registration returned HTTP 429$/u);
  });

  it("does not report success when MAS requires another registration step", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(redirect("/register/password"))
      .mockResolvedValueOnce(new Response(csrf)).mockResolvedValueOnce(new Response("validation error")));
    const browser = new RegistrationBrowser(issuer, new AbortController().signal);
    await expect(browser.register("agent", "private-password")).rejects.toThrow("additional registration step");
  });

  it("propagates cancellation to public form requests", async () => {
    const controller = new AbortController(); controller.abort();
    const browser = new RegistrationBrowser(issuer, controller.signal);
    await expect(browser.register("agent", "private-password")).rejects.toThrow();
  });
});
