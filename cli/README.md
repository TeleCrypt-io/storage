# TeleCrypt.io CLI

The command-line interface for TeleCrypt.io account registration and end-to-end encrypted Matrix storage.

Current TeleCrypt project facts and product decisions are maintained in the canonical
[`www.telecrypt.io/llms.txt`](https://www.telecrypt.io/llms.txt); this README documents the CLI commands.

This package is maintained in the [`storage`](https://github.com/TeleCrypt-io/storage)
repository under `cli/`. It has an independent lockfile and release tag so CLI checks and
release archives remain isolated from the Web package at the repository root.

The CLI runs on Linux and requires Node.js `>=24.22.1`; release tooling verifies that exact Node.js
version and npm `11.19.0`.

It consumes one exact public `@telecrypt-io/storage` library version and provides the
`telecrypt-io storage` command group: login, mandatory Decryption Key Safe setup or restoration,
shared vaults and nested folders, and file
upload, download, rename, and deletion.

**Distribution:** the standalone CLI is available only as an exact
[GitHub Release](https://github.com/TeleCrypt-io/storage/releases), never from the NPM registry.

## Install

```bash
npm install -g --ignore-scripts https://github.com/TeleCrypt-io/storage/releases/download/storage-cli-vX.Y.Z/storage-cli-vX.Y.Z.tgz
```

Replace `X.Y.Z` with an existing release version. `npm` is used only as the Node installer: the
archive and its bundled runtime dependencies are fetched from GitHub, not from the NPM registry.
This installs the `telecrypt-io` executable. The library source is in
[`TeleCrypt-io/storage-sdk`](https://github.com/TeleCrypt-io/storage-sdk).

## Usage

Create a TeleCrypt account without a browser using
`telecrypt-io register --homeserver https://backend.telecrypt.io --server-name telecrypt.io --email you@example.com --credentials-file ./account.json`.
The generated password stays in that new private file. Registration requires email verification;
enter the emailed code at the prompt, supply `--email-code <code>`, or pipe it with `--email-code -`.
After verification, the authenticated session stays in the CLI profile.
See [the command reference](./CLI.md#headless-account-registration) for registration and recovery options.

Account sessions use MAS/OIDC device authorization; passwords are entered only into MAS registration and authentication flows.
The Decryption Key Safe must be set up and its Recovery Key preserved before using Storage. A new
client login to an existing account must restore the Safe first. See the [canonical CLI reference](./CLI.md)
for commands, profile handling, JSON output, sharing, file operations, and Safe setup/restoration.

See [CLI.md](./CLI.md) for the full command reference.

## Licence

The packaged release contains the [Business Source License 1.1](./LICENSE). In the source
repository, the authoritative copy is the [root license](../LICENSE). Non-commercial use is
permitted; it converts to Apache License 2.0 on 2030-07-20.

For commercial licensing, contact TeleCrypt.io.

## Third-party notices

The CLI bundles exact runtime dependencies. Each release archive includes a generated
`THIRD-PARTY-LICENSES.txt` inventory from the lockfile. Before packing, the release workflow checks
that each bundled package has one license file in the installed dependencies; use the copy inside
the archive as the authoritative dependency notice.

Logout protects an unconfirmed newly generated Recovery Key. Save it with `storage key-safe setup
--output <new-private-file>` and explicitly run `storage key-safe confirm-saved` first. The deliberate
`storage logout --abandon-unconfirmed-recovery-key` action permanently abandons access to the created
Safe if the key was never preserved. It does not bypass unsettled backups or incomplete uploads.

Exact unsettled backup targets and upload receipts persist in the private profile across commands.
`storage key-safe setup` retries those targets without repeating mutations. `storage file pending-uploads`
lists receipts under the profile lock. Incomplete uploads must be reconciled or explicitly cleaned up
before logout. Successful committed-upload backup settlement releases its receipt; cleanup releases an
incomplete receipt only after success. JSON upload errors include `outcome` and `uploadReceipt` with
named media, attachment, metadata and listing identifiers. A published-but-unobserved upload needs a
refresh/backup retry, not another upload. A cleanup failure after an acknowledged mutation retains its
committed identifiers in the error. Recovery Keys go to one deliberate output channel or a private file.

The Linux `flock` utility must be installed. The CLI locks an open profile directory descriptor for
the command lifetime; lock acquisition times out with a busy error, and process exit releases the lock.
Profile writes flush the file and, where supported, its parent directory after atomic replacement.
