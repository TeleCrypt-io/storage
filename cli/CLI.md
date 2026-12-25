# `telecrypt-io`

A single Linux binary using the official upstream Matrix Rust SDK. MAS owns account
registration and OAuth authentication; the SDK owns Matrix E2EE, persistent SQLite
state/crypto stores, cross-signing, Secret Storage, and room-key backup.

## Private profile

The default directory is `~/.telecrypt-io/storage`. Override it with an absolute
`TELECRYPT_IO_STORAGE_HOME` to use an independent account/device. Directories must
be owned by the effective user with mode `0700`; private files must be owned by
that user with mode `0600`. Symlinks and unsafe permissions are rejected without
repair. Profile paths cannot contain symlinked ancestors.

Every command holds an exclusive native POSIX lock on the open `.lock` file until
its runtime has stopped. Acquisition waits at most five seconds. The lockfile is
retained to preserve its inode; no external `flock` executable is used. Private
writes use an atomic temporary file, file fsync, rename, and directory fsync.
SQLite files are created under a private process umask. Tokens and crypto state
are protected by OS ownership and permissions, without an extra at-rest wrapper.
A same-user process with write access is inside this trust boundary.

The Node CLI's fake-indexeddb snapshots are retired. Use a fresh profile and restore
the existing Safe on a new login; do not copy old snapshots into the SQLite directory.

## Output

`--json` is global and may appear anywhere. Success writes one JSON result to
stdout. Failure writes one JSON line to stderr and exits nonzero, including
`error` and, where applicable, `code`, `outcome`, and `uploadReceipt`. Authentication
instructions go to stderr. Tokens, passwords, server-provided error descriptions,
and Recovery Keys are excluded from diagnostics and result JSON. Human results
use readable indented JSON with the same field names.
HTTP failures retain their status code even when a proxy returns a non-JSON body.
If closing the client fails after an acknowledged result, the error includes
`code: "CLOSE_AFTER_COMMIT"` and the complete original result in `committed`,
including its IDs. Reconcile that result before repeating a mutation.

Recovery Keys use exactly one deliberate channel: a new private `--output` file,
or the controlling terminal. They never enter stdout, including redirected stdout.
Commands have bounded network requests and a command deadline (two minutes for
ordinary storage commands; fifteen minutes for registration, login, and large
file upload/download transfers). Logout applies the two-minute limit separately
to preparation and revocation. Both phases handle SIGINT and SIGTERM.
Interruption retains pending local workflow state for reconciliation.

## Registration

```sh
telecrypt-io register --homeserver <url> --server-name <name> \
  --email <address> --credentials-file <new-file> \
  [--username <localpart>] [--email-code <code|->] [--json]
```

Generates a strong random password and durably writes a brand-new mode-`0600`
credentials file before **any network request**. Existing files are never replaced.
Retain this file after failure: the account may already have been created.
Registration submits MAS's public password form with CSRF protection and in-memory
cookies, verifies the required email, skips the optional display-name step, and
approves an OAuth device grant in the authenticated MAS browser session. Redirects
remain on the discovered MAS origin. No administrative credential is used.

Email verification accepts a hidden terminal prompt, `--email-code 123456`, or
`--email-code -` with a code piped on stdin. At the email-verification step,
`--email-code -` writes `Email verification code: ` to stderr and flushes it before
waiting for stdin, so unattended callers can wait for that prompt before supplying
the code and closing stdin. MAS validates the code. JSON returns
only account/device identifiers, homeserver, credentials-file path, and Safe state.
The password stays in the credentials file.

## Session

```sh
telecrypt-io storage login --homeserver <url> --server-name <name> [--no-browser]
telecrypt-io storage whoami
telecrypt-io storage logout [--abandon-unconfirmed-recovery-key] [--abandon-inaccessible-uploads] [--local]
```

Login discovers the OIDC issuer through Matrix auth metadata or Matrix well-known,
then reads that exact issuer's OpenID configuration. Missing authority is rejected;
endpoint hostnames are never guessed. URLs require HTTPS, except explicit loopback
HTTP for local testing. The session binds the Matrix server name, issuer, endpoints,
client ID, device ID, user ID, access token, and refresh token.

Normal login uses dynamic client registration and browser authorization with S256
PKCE and a state-checked loopback callback. If browser opening is unavailable, copy
the printed URL manually. `--no-browser` uses the issuer's advertised device grant:
open the printed verification URL on another device and enter its code. Identity
is checked through Matrix `whoami` against the requested server and device.
A token grant is saved before identity verification so logout can revoke it even
if that verification fails. An existing profile must be logged out before login.

Opening Matrix reuses a token that remains valid for more than 120 seconds without
discovery or token rotation. Within that window, refresh uses the persisted MAS
token endpoint, checks the discovered authority still matches, and saves rotated
tokens atomically. In the legacy Matrix logout fallback without an OIDC revocation
endpoint, an explicit `M_UNKNOWN_TOKEN` response forces refresh even when the saved
expiry is still fresh. MAS refresh tokens are never sent to Matrix's legacy refresh
endpoint. `whoami` returns `userId`, `deviceId`, `homeserver`, and `keySafe.state`.

Logout refuses any unacknowledged pending upload receipt and protects an unconfirmed
Recovery Key. Use `key-safe setup --output <new-file>` and `confirm-saved` first.
The explicit `--abandon-unconfirmed-recovery-key` option permits abandoning that
pending key; `--abandon-inaccessible-uploads` abandons pending upload receipts
for vaults you can no longer access; `--local` clears local CLI profile state
directly without contacting the server when tokens are already revoked, locked,
or offline (still respecting unconfirmed key and upload guards unless explicitly
abandoned). When no room-key backup needs settlement, logout proceeds directly
to revocation without reopening the Matrix SDK. Otherwise logout settles native
key backup (including any `event-acknowledged-backup-pending` receipts),
stops the complete SDK runtime, then reloads the latest persisted session under the
same profile lock. It revokes access and refresh tokens independently at the saved
MAS revocation endpoint. Each confirmed revocation is saved for retries. Without
that endpoint, it uses Matrix logout, refreshing and retrying an unknown token.
Only CLI-owned local state (`session.json`, `key-safe.json`, `backup-pending.json`,
`logout.json`, `upload-*.json`, and `db/`) is removed after confirmed remote logout;
unrelated user files in the profile directory are preserved. A private marker allows
cleanup to resume without presenting revoked tokens. Once revocation has begun,
retrying logout resumes the recorded work directly, without reopening the SDK or
rechecking the initial upload and Recovery Key guards. The private profile and
`.lock` remain available for reuse.

## Decryption Key Safe

```sh
telecrypt-io storage key-safe setup [--output <new-private-file>]
telecrypt-io storage key-safe confirm-saved
telecrypt-io storage key-safe restore [--key-stdin]
```

All vault and file operations require a ready Safe. Login reports which step is
needed. Setup uses native cross-signing, Recovery, Secret Storage, and Secure Backup.
It saves the pending recovery key and its upstream metadata **before** publishing
it; retrying setup resumes that same key. `--output` refuses any existing path on
fresh setup and refuses mismatching files on resume (accepting an already-matching
private file when resuming the same pending key).
Keep the key outside this computer/profile, then explicitly confirm it is saved.
Confirmation verifies recovery and backup before removing the pending local copy.

On an existing account's new device, restore through a hidden terminal prompt or
pipe a key using `--key-stdin`. Native Secret Storage imports signing and backup
secrets. Missing room keys are restored from native backup while reading history.
Setup never silently resets an existing Safe or replaces an unknown backup.

Successful encrypted mutations wait for the SDK backup to settle. If backup fails
after publication, committed identifiers remain in the error/receipt. Keep the
profile and rerun `key-safe setup` to settle backup without repeating mutations.
Losing both the Recovery Key and all signed-in clients may make files permanently
unreadable; a password reset cannot recover E2EE keys.

## Vaults: one room each

```sh
telecrypt-io storage vault create <name>
telecrypt-io storage vault list
telecrypt-io storage vault rename <vaultId> <name>
telecrypt-io storage vault delete <vaultId>
telecrypt-io storage vault share <vaultId> <userId> [--role viewer|editor|owner]
telecrypt-io storage vault join <vaultId>
telecrypt-io storage vault members <vaultId>
telecrypt-io storage vault unshare <vaultId> <userId>
```

Creation uses a private room with `m.room.encryption` algorithm
`m.megolm.v1.aes-sha2` and the existing state event:

- Type: `org.matrix.msc3088.purpose`
- State key: `org.matrix.msc3089.data_tree`
- Content: `{ "org.matrix.msc3088.enabled": true }`

The room's creation type is also `org.matrix.msc3089.data_tree`, allowing an invited
vault to be recognized in stock Synapse's stripped invitation state before joining.
Joined rooms must have the purpose event and encryption. There are no subfolder
commands, child rooms, or room graphs. List includes joined and invited vaults.

Roles map to native Matrix power levels: viewer `0` (default), editor `50`, and
owner `100`. Editors publish files and redact; owners manage room state, roles,
and invitations. Existing custom Matrix power levels remain authoritative.
Share updates that one room's power levels and invites/unbans when needed.
Unshare bans the participant; previously delivered keys cannot be revoked.
Only the media's original uploader can use physical owner deletion, regardless
of room role. File replacements must come from the original sender.

Delete refuses a vault with a pending upload receipt for that vault, even when it
has no visible files; settle or clean up those uploads before leaving/forgetting it.
It also refuses a vault containing any active unredacted file. The client
reads complete paginated room history and fails if encrypted history cannot be
decrypted. Delete the files first, then leave and forget the empty room.

## Files

```sh
telecrypt-io storage file upload <vaultId> <path> [--name <name>]
telecrypt-io storage file pending-uploads
telecrypt-io storage file cleanup-upload <vaultId> <mediaId> [eventId]
telecrypt-io storage file list <vaultId>
telecrypt-io storage file download <vaultId> <fileId> <destPath>
telecrypt-io storage file rename <vaultId> <fileId> <name>
telecrypt-io storage file delete <vaultId> <fileId>
```

Upload checks the regular file's size before reading; the maximum is 128 MiB.
`--name docs/2026/report.pdf` stores a nested path without creating folders or rooms.
The default is the source basename. Names must be clean relative
POSIX paths: no leading/trailing slash, empty or whitespace-only segment, `.` or
`..` segment, backslash, or control character. Spaces within nonempty names are
allowed. These rules apply to upload and rename and to metadata read from history.
Upstream `AttachmentEncryptor` produces a standard Matrix EncryptedFile
(AES-CTR-256 and SHA-256). The SDK preallocates an MXC
URI, a named receipt is saved, ciphertext is uploaded, then the SDK publishes an
encrypted `m.room.message` with `msgtype: m.file`. `body` and `filename` contain the
clean name/path; `io.telecrypt.path` repeats it for TeleCrypt consumers. Media URIs,
attachment keys, names, and MIME metadata travel inside the encrypted room event.
A successful upload waits for native room-key backup and releases its receipt.
If the media PUT fails, the CLI attempts owner deletion of the allocation. Confirmed
absence releases the receipt automatically and returns the upload error. Failed or
unconfirmed cleanup retains the receipt for retry.

List folds same-sender `m.replace` metadata events into the original file ID, ignores
redacted originals/replacements, and skips undecryptable events (whereas `vault delete`
rejects undecryptable history before allowing deletion). Rename publishes
encrypted replacement metadata with the same EncryptedFile and a new filename; it
does not upload another copy. Plaintext attachments are excluded from vault contents.
For originals and replacements, the virtual name comes from `io.telecrypt.path`,
then `filename`, then `body`.

Download obtains ciphertext through authenticated Matrix media, verifies SHA-256
and decrypts through upstream `AttachmentDecryptor`, then installs a private temp
file atomically with file and parent-directory fsync. An existing destination,
including a symlink, is never overwritten. Download bytes are held in memory.

Delete first calls the synchronous owner endpoint
`DELETE /_matrix/client/unstable/io.telecrypt/media/{media_id}`. `200` and
`404 M_NOT_FOUND` confirm absent media. Invalid IDs (`400`), forbidden ownership
(`403`), and retryable storage failure (`503`) retain the event and produce clear
errors. Only after physical deletion succeeds are rename replacement events redacted
first, followed by the original attachment event last, so any partial failure stays
cleanly retryable with the original file ID. An interrupted redaction can also be
retried through cleanup with its event ID.

Receipts are private named `upload-*.json` files with `vaultId`, `mediaId`, optional
`eventId`, transaction ID, and outcome. They survive interrupted uploads and backup
failures. `pending-uploads` lists them under the profile lock without opening the SDK.
An incomplete receipt blocks another upload and logout. Run `key-safe setup` for
acknowledged events waiting on backup; do not repeat the upload. Cleanup checks full
room history, reconciles saved transaction/event IDs, and also finds encrypted
`m.file` publications from this uploader with the same normalized media URI when
historical events omit transaction IDs. It calls owner media deletion first, skips
already-redacted events, redacts verified surviving attachments, and removes the receipt
only after confirmed success. Failure retains it for retry. `mediaId` accepts a
local MXC URI or its media ID component.
