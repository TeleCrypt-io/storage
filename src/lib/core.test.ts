import { describe, expect, it } from "vitest";
import { getVaultOwnership } from "./core";

describe("ownership boundary", () => {
  it("preserves an ownership-read failure as unknown", () => {
    const failure = new Error("permissions unavailable");
    const room = {
      currentState: {
        getStateEvents: () => ({ getContent: () => ({}) }),
        getMember: () => { throw failure; },
      },
    };
    const storage = {
      getClient: () => ({
        getUserId: () => "@alice:localhost",
        getRoom: () => room,
      }),
      getVaultRoom: () => room,
    };

    expect(getVaultOwnership(storage as never, "!vault:localhost")).toEqual({
      status: "unknown",
      error: failure,
    });
  });

  it("distinguishes a known non-owner from unavailable storage", () => {
    const room = {
      currentState: {
        getStateEvents: () => ({ getContent: () => ({ events_default: 50 }) }),
        getMember: () => ({ powerLevel: 0 }),
      },
    };
    const storage = {
      getClient: () => ({
        getUserId: () => "@alice:localhost",
        getRoom: () => room,
      }),
      getVaultRoom: () => room,
    };

    expect(getVaultOwnership(storage as never, "!vault:localhost")).toEqual({ status: "not-owner" });
    expect(getVaultOwnership(null, "!vault:localhost").status).toBe("unknown");
  });

  it("reports the native v12 creator power as Owner", () => {
    const room = {
      currentState: {
        getStateEvents: () => ({ getContent: () => ({ events_default: 50 }) }),
        getMember: () => ({ powerLevel: Number.POSITIVE_INFINITY }),
      },
    };
    const storage = {
      getClient: () => ({
        getUserId: () => "@alice:localhost",
        getRoom: () => room,
      }),
      getVaultRoom: () => room,
    };

    expect(getVaultOwnership(storage as never, "!vault:localhost")).toEqual({ status: "owner" });
  });
});
