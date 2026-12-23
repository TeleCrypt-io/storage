# `telecrypt-io` CLI

A terminal CLI over the `TeleCryptIOStorage` library: log in, set up the Decryption Key Safe, create shared
vaults, invite participants, and upload/download end-to-end encrypted files — all driven
entirely by the library (this CLI does not reimplement crypto or Matrix logic). All commands live
under the `storage` namespace (`telecrypt-io storage ...`).

Crypto state is persisted in the selected profile so separate CLI processes can reopen the same
encrypted session. `TELECRYPT_IO_STORAGE_HOME`, when set, must be an existing or creatable
absolute path (it is resolved before use).

The CLI requires Linux and Node.js `>=24.22.1`. Release verification
uses that exact Node.js version and npm `11.19.0`.

## Profile / state

Every command reads/writes a **profile directory**: an OIDC session (homeserver, userId, deviceId,
issuer and token metadata, access/refresh tokens) and the crypto store snapshot. Default `~/.telecrypt-io/storage`; override
with `TELECRYPT_IO_STORAGE_HOME` for independent accounts/devices. When set, that variable must be
an absolute path. The profile directory and private state files read by the CLI must be owned by the
current user, regular files (not symlinks), and inaccessible to group and other users; the CLI
refuses unsafe state rather than trying to repair it.
Commands hold an exclusive profile lock for their full lifetime, serializing ordinary concurrent
commands that use the same profile directory. A failed local cleanup after a successful
remote logout leaves a private retry marker; rerunning logout completes cleanup without reusing the
revoked token.
The persisted device ID is required and is passed back into the shared refresh adapter, binding every
refreshed OAuth scope to the Matrix device that owns this profile; a missing device identity is rejected
before storage opens.
Matrix auth metadata supplies the OAuth issuer and endpoints, which may be hosted separately from the
homeserver. The CLI binds these values to the saved session and uses the advertised token and revocation
endpoints for refresh and logout; if revocation is omitted, it ends the session through the trusted
homeserver's Matrix logout endpoint. If Matrix reports `M_UNKNOWN_TOKEN`, logout refreshes through the
discovered token endpoint, persists any rotated credentials, and retries native logout. The profile is
retained if the server does not confirm logout. Profiles written by older CLI releases without the issuer
binding are rejected and must be logged in again; the CLI never guesses missing OIDC authority.
The profile is protected by filesystem ownership and mode checks. A same-user process with write
access is inside the trust boundary and must not replace the profile directory while a command is
running. Writes are atomic, and the command-wide lock prevents ordinary simultaneous CLI commands
from replacing one another's session state. Bearer tokens
and cryptographic state are not wrapped in an additional application-level at-rest encryption layer.

```sh
TELECRYPT_IO_STORAGE_HOME="$HOME/.telecrypt-io/storage-alice" telecrypt-io storage login --homeserver https://backend.telecrypt.io --server-name telecrypt.io
TELECRYPT_IO_STORAGE_HOME="$HOME/.telecrypt-io/storage-bob"   telecrypt-io storage login --homeserver https://backend.telecrypt.io --server-name telecrypt.io
```

## `--json`

Every command accepts `--json` (anywhere on the command line): machine-readable output on
stdout on success, or a final `{"error": "..."}` line on stderr with a non-zero exit code on
failure. A partially completed mutation also includes `code: "MUTATION_PARTIAL"` and
`completedIds` so scripts can reconcile the acknowledged work. Without `--json`, commands print human-readable text instead. SDK and command-parser
diagnostic logs are also preserved on stderr, including nonempty warnings from successful internal
checks, and may accompany the final error line; they never corrupt successful machine-readable
stdout. Failure diagnostics retain complete secret-safe exception names, messages, causes,
aggregate children, and stacks without truncation.

## Commands

### Session

```sh
telecrypt-io storage login --homeserver <url> --server-name <name>
telecrypt-io storage login --homeserver <url> --server-name <name> --no-browser
telecrypt-io storage whoami
telecrypt-io storage logout
```

Login opens the verification page through the system browser by default. Use `--no-browser` on
headless or remotely operated machines; the verification URL and code are still printed.

Logout first settles pending encryption key backup, then revokes the server session before removing
local credentials. If backup or revocation fails, the profile is retained so logout can be retried.

### Decryption Key Safe

```sh
telecrypt-io storage key-safe setup
telecrypt-io storage key-safe setup --output <new-private-file>
telecrypt-io storage key-safe confirm-saved
telecrypt-io storage key-safe restore                 # hidden Recovery Key prompt
printf '%s' "$RECOVERY_KEY" | telecrypt-io storage key-safe restore --key-stdin
```

The Decryption Key Safe is required before any vault or file command. An interactive login starts
setup or restoration immediately. A non-interactive login persists the session and reports its
`keySafe.state`; finish the reported step before using Storage. Setup displays the Recovery Key and
requires an explicit confirmation that it has been saved. `--output` writes it to a new mode-0600
file and refuses to overwrite an existing path. In non-interactive use, run `confirm-saved` only
after preserving the key outside the profile. Setup can be resumed in another process and returns
the same pending key until confirmation.

Creating or renaming vaults, folders, and files waits for their encryption keys to reach
the server backup before reporting success. If the mutation commits but backup fails,
the error includes the committed ID. Keep the profile and rerun `key-safe setup` to
finish the pending backup without repeating the mutation.

Keep the Recovery Key somewhere separate from the computer and profile. If both the Recovery Key
and access to every signed-in client login are lost, files may become permanently unreadable; a
password reset cannot recover them. On a new client login for an account with an existing Safe, run
`restore` with that saved key before Storage commands.

### Vaults

```sh
telecrypt-io storage vault create <name>
telecrypt-io storage vault list
telecrypt-io storage vault subfolder create <parentId> <name>
telecrypt-io storage vault subfolder list <parentId>
telecrypt-io storage vault subfolder rename <folderId> <name>
telecrypt-io storage vault subfolder delete <folderId>
telecrypt-io storage vault share <vaultId> <userId> [--role <viewer|editor|owner>]
telecrypt-io storage vault join <vaultId>            # accept a pending invite
telecrypt-io storage vault members <vaultId>         # participants + roles
telecrypt-io storage vault unshare <vaultId> <userId>
telecrypt-io storage vault rename <vaultId> <name>
telecrypt-io storage vault delete <vaultId>
```

Shares default to Viewer. The upstream defaults allow Editors to write encrypted file and tree
events, while Owners manage invitations and role changes. Custom power levels can change each
operation; clients read native Matrix capabilities for action availability and Matrix decides when
an action is attempted. File deletion also requires original uploader ownership and native
redaction permission; the default Viewer settings do not allow redaction, though a custom Matrix
configuration may. Changing a role applies to the vault and its existing folders. New folders
inherit current parent access. Unshare bans the person from the selected vault or folder and its
descendants until an explicit share restores access; previously delivered keys cannot be revoked.
Matrix can deny changes to or removal of Owners, including at a
descendant, leaving a partial result that identifies completed rooms. The `subfolder` commands
manage nested directory nodes within a vault.

### Files

```sh
telecrypt-io storage file upload <treeId> <path> [--name <name>]
telecrypt-io storage file cleanup-upload <treeId> <mediaId> [fileId]
telecrypt-io storage file list <treeId>
telecrypt-io storage file download <treeId> <fileId> <destPath>
telecrypt-io storage file rename <treeId> <fileId> <name>
telecrypt-io storage file delete <treeId> <fileId>
```

Delete files before deleting their containing folder or vault. Folder and vault deletion refuses
nonempty trees, including child folders; remove empty child folders explicitly first.

File uploads are limited to 128 MiB. Downloads use an atomic temporary file and refuse to replace an
existing destination. Download bytes are held in memory and kept inside the command's 120-second
cancellation boundary before installation.

If an upload finishes without an acknowledged attachment event, keep its media receipt.
Use `telecrypt-io storage file cleanup-upload <treeId> <mediaId>` to discard it with your normal Matrix session.

If an upload only partially completes, its error retains acknowledged media/event IDs
and prints the cleanup command. Reconcile or clean up that upload before uploading again.
Cleanup can be retried if interrupted; it uses the same SDK ownership and attachment checks
as ordinary file operations.

## Example: two participants sharing a vault

```sh
export A=~/.telecrypt-io/storage-alice
export B=~/.telecrypt-io/storage-bob
export KEY_BACKUP_PATH=/path/to/a/location-separate-from-these-profiles

TELECRYPT_IO_STORAGE_HOME=$A telecrypt-io storage login --homeserver https://backend.telecrypt.io --server-name telecrypt.io --json
TELECRYPT_IO_STORAGE_HOME=$B telecrypt-io storage login --homeserver https://backend.telecrypt.io --server-name telecrypt.io --json
TELECRYPT_IO_STORAGE_HOME=$A telecrypt-io storage key-safe setup --output "$KEY_BACKUP_PATH/alice-recovery-key" --json
TELECRYPT_IO_STORAGE_HOME=$A telecrypt-io storage key-safe confirm-saved --json
TELECRYPT_IO_STORAGE_HOME=$B telecrypt-io storage key-safe setup --output "$KEY_BACKUP_PATH/bob-recovery-key" --json
TELECRYPT_IO_STORAGE_HOME=$B telecrypt-io storage key-safe confirm-saved --json

VAULT_ID=$(TELECRYPT_IO_STORAGE_HOME=$A telecrypt-io storage vault create "Shared" --json | jq -r .id)

TELECRYPT_IO_STORAGE_HOME=$A telecrypt-io storage vault share "$VAULT_ID" @bob:telecrypt.io --json
# Explicit role changes use the same Matrix permission checks across folders.
TELECRYPT_IO_STORAGE_HOME=$A telecrypt-io storage vault share "$VAULT_ID" @bob:telecrypt.io --role editor --json
TELECRYPT_IO_STORAGE_HOME=$B telecrypt-io storage vault join "$VAULT_ID" --json

TELECRYPT_IO_STORAGE_HOME=$A telecrypt-io storage file upload "$VAULT_ID" ./report.pdf --json
# { "id": "$...", "name": "report.pdf", "mimetype": "application/pdf" }

TELECRYPT_IO_STORAGE_HOME=$B telecrypt-io storage file list "$VAULT_ID" --json
TELECRYPT_IO_STORAGE_HOME=$B telecrypt-io storage file download "$VAULT_ID" '$...' ./report-downloaded.pdf --json
```

## Example: set up the Safe and restore it on a new device

```sh
export KEY_BACKUP_PATH=/path/to/a/location-separate-from-these-profiles
TELECRYPT_IO_STORAGE_HOME=$A telecrypt-io storage key-safe setup --output "$KEY_BACKUP_PATH/alice-recovery-key" --json
# { "state": "confirmation-required", "confirmationRequired": true, "savedTo": "..." }
TELECRYPT_IO_STORAGE_HOME=$A telecrypt-io storage key-safe confirm-saved --json

# Later, on a fresh profile (new device, same account):
export A2=~/.telecrypt-io/storage-alice-newlaptop
TELECRYPT_IO_STORAGE_HOME=$A2 telecrypt-io storage login --homeserver https://backend.telecrypt.io --server-name telecrypt.io --json
cat "$KEY_BACKUP_PATH/alice-recovery-key" | TELECRYPT_IO_STORAGE_HOME=$A2 telecrypt-io storage key-safe restore --key-stdin --json
TELECRYPT_IO_STORAGE_HOME=$A2 telecrypt-io storage file download "$VAULT_ID" '$...' ./recovered.pdf --json
```

## Headless account registration

`telecrypt-io register --homeserver https://backend.telecrypt.io --server-name telecrypt.io --email you@example.com --credentials-file ./account.json`

Creates a service-wide TeleCrypt account directly through MAS public registration and OAuth,
without a browser or administrative credentials. `--username <localpart>` optionally selects a
username; otherwise one is generated. The generated password is saved in a new mode-0600 file
before registration begins. Keep that file if registration fails: the named account may already
exist. The authenticated session uses the normal private CLI profile. `--json` returns only
account/device identifiers and the password-file path. Use `storage login` for an existing account.

Cancelled uploads with only an acknowledged media URI can be discarded with
`telecrypt-io storage file cleanup-upload <treeId> <mediaId>`; include the attachment event ID
when one was acknowledged. Cleanup uses the uploader's ordinary Matrix credential.

TeleCrypt registration requires `--email <address>` and verification of that address. Enter the emailed code at
its prompt, provide `--email-code <code>`, or use `--email-code -` to read the code from stdin.
For unattended use, supply the verification code explicitly; registration is not complete until MAS accepts it. MAS owns verification and rejects
invalid codes; the CLI does not create an alternate registration or email service.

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
