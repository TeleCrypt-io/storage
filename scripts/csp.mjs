export function buildContentSecurityPolicy(publicAssetOrigin, connectSources) {
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    `img-src 'self' ${publicAssetOrigin}`,
    "form-action 'self'",
    `connect-src ${connectSources.join(" ")}`,
  ].join("; ");
}
