import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import publicAssets from "./public-assets.json" with { type: "json" };
import { buildContentSecurityPolicy } from "./scripts/csp.mjs";

const deploymentCspPlaceholder = "__TELECRYPT_DEPLOYMENT_CSP__";
const publicAssetOriginPlaceholder = "__TELECRYPT_PUBLIC_ASSET_ORIGIN__";
const developmentConnectSources = ["'self'", "http://localhost:*", "ws://localhost:*"];

export function contentSecurityPolicy(
  connectSources: readonly string[],
): string {
  return buildContentSecurityPolicy(publicAssetOriginPlaceholder, connectSources);
}

function securityPolicyPlugin(): Plugin {
  return {
    name: "storage-security-policy",
    transformIndexHtml(html: string, context: { server?: unknown }) {
      if (!context.server) {
        return html;
      }
      const policy = buildContentSecurityPolicy(publicAssets.origin, developmentConnectSources);
      return html
        .replaceAll(deploymentCspPlaceholder, policy)
        .replaceAll(publicAssetOriginPlaceholder, publicAssets.origin);
    },
  };
}

// The storage SDK's matrix-js-sdk dependency (and its dependency matrix-encrypt-attachment) expect a Node-ish
// `Buffer`/`global` to exist. The browser has neither natively, so we polyfill:
// `global` -> `globalThis` at build/dev time, and `Buffer` via the `buffer`
// package (wired up as an actual global in src/main.tsx). Everything else in
// matrix-js-sdk resolves via its own "browser" package.json field, which Vite
// picks up automatically — no further Node polyfills needed.
export default defineConfig(({ mode }) => ({
  plugins: [react(), securityPolicyPlugin()],
  define: {
    global: "globalThis",
  },
  // Vite's React Fast Refresh preamble is an inline module script. The local
  // E2E server uses the same strict CSP as the app, so disable HMR there and
  // exercise the production React runtime without weakening the policy.
  ...(mode === "e2e" ? {
    server: {
      hmr: false,
      forwardConsole: false,
      fs: {
        allow: ["."],
      },
    },
  } : {}),
}));
