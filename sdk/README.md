# `@telecrypt-io/storage`

TypeScript SDK for TeleCrypt encrypted Matrix vaults, maintained as the `sdk/` workspace package inside [`TeleCrypt-io/storage`](https://github.com/TeleCrypt-io/storage).

## Installation

```bash
npm install @telecrypt-io/storage
```

Requires Node `>=24.22.1` and `matrix-js-sdk` (installed as a dependency).

## Storage model and behavior

Each TeleCrypt vault is a single end-to-end encrypted Matrix room (`m.megolm.v1.aes-sha2`) marked with `org.matrix.msc3088.purpose` (`state_key: org.matrix.msc3089.data_tree`, `org.matrix.msc3088.enabled: true`).

- **Logical paths inside one room:** Relative POSIX paths and filenames live inside encrypted `m.file` event content (`io.telecrypt.path`, `filename`, `body`) with zero multi-room folder hierarchy.
- **Attachments:** File bytes are encrypted client-side with `matrix-encrypt-attachment` (AES-256-CTR + SHA-256) and capped at **128 MiB** (`134,217,728` bytes).
- **Mandatory Decryption Key Safe:** Vault operations require account cross-signing and Matrix server-side room-key backup (`keySafe.requireReady()`) before syncing or writing.
- **Signed-device isolation:** Room keys are shared only with devices signed by their account's own cross-signing identity (`OnlySignedDevicesIsolationMode`), and `MISMATCHED_SENDER` file events are rejected while Safe-restored history (`AUTHENTICITY_NOT_GUARANTEED`) stays readable.
- **Roles & sharing:** Native Matrix power levels define Viewer (`0`), Editor (`50`), and Owner (`100`), with `events.m.room.redaction = 50`. Removing a reader bans them and refreshes room membership before the next encrypted write so Matrix rotates the outbound Megolm session.
- **Physical deletion:** `deleteFile` verifies uploader ownership and Matrix redaction permission before calling `DELETE /_matrix/client/unstable/io.telecrypt/media/<mediaId>`, then redacts the original event followed by any same-sender `m.replace` renames.

## Development & checks

From the repository root:

```bash
npm ci --ignore-scripts
npm -w sdk run build
npm -w sdk run lint
npm -w sdk run test:unit
```

To run functional tests against the local disposable Synapse + MAS stack:

```bash
npm -w sdk run synapse:up
npm -w sdk run test
npm -w sdk run synapse:down
```
