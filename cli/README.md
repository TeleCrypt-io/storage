# TeleCrypt.io CLI

`telecrypt-io` is a standalone Linux executable for MAS account registration and
end-to-end encrypted Matrix storage. It uses the official upstream Matrix Rust SDK,
vodozemac, Rustls, and bundled SQLite. No Node runtime, external lock utility,
OpenSSL library, or system SQLite library is required.

Each vault is one private encrypted Matrix room. Folder names are attachment paths,
such as `docs/2026/report.pdf`; folders do not create rooms. Standard Matrix clients
can decrypt and display the standard `m.file` attachments.
Paths must be relative POSIX paths without empty, whitespace-only, `.` or `..`
segments, leading/trailing slashes, backslashes, or control characters. Listing
prefers `io.telecrypt.path`, then `filename`, then `body`, including renamed files.

## Install

Download the `storage-cli-vX.Y.Z-linux-x86_64.tar.gz` archive from this repository's
GitHub Releases, verify its published checksum and artifact attestation, extract it,
and put `telecrypt-io` on your PATH. The archive includes the project `LICENSE`,
Cargo third-party notices, and command documentation.

## Build and test

With Rust and a standard Linux C compiler available:

```sh
export PATH="$HOME/.cargo/bin:$PATH"
cd cli
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked --release
./target/release/telecrypt-io --help
```

SQLite and the Rustls provider's native components compile from bundled upstream
sources; system development packages for SQLite and OpenSSL are unnecessary.
Tests use loopback mock servers and temporary profiles, including real SDK SQLite
and E2EE attachment/message encryption. They do not use your normal profile.

## Start

```sh
telecrypt-io storage login --homeserver https://backend.telecrypt.io --server-name telecrypt.io
telecrypt-io storage key-safe setup --output ./recovery-key
telecrypt-io storage key-safe confirm-saved
telecrypt-io storage vault create Documents --json
```

Use `storage login --no-browser` for device authorization on a headless host. On a
new device for an existing account, use `storage key-safe restore` instead of setup.
Keep the Recovery Key outside the profile and computer before confirming it.
With registration's `--email-code -`, wait for `Email verification code: ` on stderr
before supplying the code on stdin and closing the pipe.

Fresh session tokens are reused; refresh/discovery occurs within 120 seconds of
expiry (and on `M_UNKNOWN_TOKEN` in the legacy Matrix logout fallback). Logout
preparation and revocation each have a two-minute limit and handle SIGINT/SIGTERM,
deleting only CLI-owned profile files while preserving unrelated user files. An
authorized logout retry resumes revocation directly, using its saved progress.

Pending receipts block deleting their vault. Failed media uploads attempt automatic
owner cleanup; confirmed absence releases the receipt. Cleanup also reconciles
encrypted attachments whose historical events omit transaction IDs and skips
already-redacted events. File deletion removes media first, then redacts the original
before its replacements. Close failures preserve acknowledged results and IDs in
the error's `committed` field.

The full contract and commands are in [CLI.md](CLI.md).

## Implementation

`main.rs` defines commands and command deadlines. `profile.rs` and `lock.rs` own
private filesystem state and POSIX locking. `oidc.rs`, `register.rs`, and `session.rs`
own MAS authentication, device identity, refresh, and retryable logout. `keysafe.rs`
uses native SDK recovery, cross-signing, Secret Storage, and key backup. `vault.rs`,
`files.rs`, and `media.rs` implement single-room vaults, standard encrypted files,
and owner-only physical deletion. `output.rs` keeps diagnostics secret-free.

Sessions and small workflow receipts are JSON; all Matrix crypto and room state
live in native SQLite stores. There are no JSON crypto snapshots or custom
cryptographic implementations. The experimental Node CLI profile is not imported;
use a new profile and restore your account's Recovery Key.

## Release and licensing

CLI tags use `storage-cli-vX.Y.Z`. The existing release workflow validates formatting,
Clippy, tests, and a release build, generates notices with pinned `cargo-about`,
packages the stripped binary and license files, and attests the published archive.
Publication belongs to GitHub Actions. Web releases retain their separate flow.
CLI package/tag version mismatches fail before formatting, tests, or compilation.

The root `LICENSE` is authoritative (Business Source License 1.1). Cargo dependencies
retain their upstream licenses, reproduced in the release's `THIRD-PARTY-NOTICES.txt`.
