# TeleCrypt Storage

The TeleCrypt encrypted-storage web application. The browser client uses the public
[`@telecrypt-io/storage`](./sdk/) workspace SDK; the companion command-line
client and its user guide live in [`cli/`](./cli/).

See [`LICENSE`](./LICENSE) for licensing.

Storage Web development supports Node.js `>=24.22.1`; release tooling pins Node.js `24.22.1` and
npm `11.19.0`.

In the deployed TeleCrypt topology, Matrix and MAS OAuth endpoints share the backend origin
(`backend.telecrypt.io`, or its Stage counterpart). Storage Web is served separately on the
Storage origin. Matrix auth metadata supplies the OAuth endpoint paths; the saved session binds
tokens to that issuer, and a changed issuer is never substituted for revocation or refresh.
Restore the original issuer to finish an old login, or end its session in the original account
settings before operator-assisted recovery. Arbitrary third-party issuer topology is not a
deployment guarantee.

Logout settles exact backups and protects newly generated, unconfirmed Recovery Keys. The dialog
first offers saving and confirmation; deliberate abandonment requires a separate checkbox explaining
that it permanently locks access to the created Safe. Incomplete upload receipts must be cleaned up
before logout. Receipts and exact backup targets survive reload and tab closure in localStorage.
Tokens remain tab-scoped in sessionStorage; logout stops the Matrix client, revokes tokens at the
issuer, clears session state, and wipes the local IndexedDB encryption database. If revocation
fails, the session is retained so the user can retry. Replacement login settles and clears the old
session before establishing the new one.

Storage Web reserves one browser tab per origin before importing the application or
opening its encryption database. Close the other tab and reload if Storage is already open.
Browsers without Web Locks show an unsupported-browser notice before initialization.

The `Release Storage clients` workflow validates and publishes annotated Web and CLI tags
to GitHub Releases using the shared release scripts, and publishes `storage-sdk-v*` tags to npm
and GitHub Releases via manual `workflow_dispatch`. It does not deploy the Web application.

The `Deploy Storage Web` workflow publishes Storage to UpCloud Object Storage.
Pushes to `stage` build and publish that exact commit. Manual dispatches run from `main`; Stage
defaults to the current `stage` head, while Production requires a `storage-web-vX.Y.Z` release tag.
When a release tag is supplied, the workflow publishes its verified `.tar.gz` archive without
building it again.

Release workflows prepare and test with read-only permissions, then publish prepared artifacts in
separate jobs. UI tags resolve to a commit once; checkout and toolchain selection use that commit.
`prepare-storage-release.sh` verifies and renders without destination credentials;
`publish-storage-release.sh` uploads the prepared directory with credentials supplied only to that step.
