import { afterAll, afterEach, describe, it, expect } from "vitest";
import { createServer } from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupFreshProfiles,
  cliJson,
  freshProfileDir,
  freshProfilePaths,
  markProfileForRemoteCleanup,
  runCli,
} from "../harness/cli";
import { approveDeviceCodeViaHttp } from "../harness/oidcApproval";
import { registerUserInMas } from "../harness/users";
import { waitFor } from "../harness/waitFor";
import type { Session } from "../../src/profile.js";
import { acquireProfileLock, readSession, sessionPath, writeSession } from "../../src/profile.js";

const HOMESERVER = "http://localhost:8008";
const testArtifactDirs = new Set<string>();
let testFailureObserved = false;

function artifactPath(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telecrypt-cli-artifact-"));
  fs.chmodSync(dir, 0o700);
  testArtifactDirs.add(dir);
  return path.join(dir, name);
}

afterEach(({ task }) => {
  // A failed scenario may have created remote MAS state and local media before
  // its assertion or subprocess failed. Leave both available for diagnosis.
  if (task.result?.state === "fail") testFailureObserved = true;
});

// Revoking all real profiles runs several independently bounded CLI logouts.
afterAll(async () => {
  if (testFailureObserved) {
    const profiles = freshProfilePaths();
    const artifacts = [...testArtifactDirs];
    process.stderr.write(
      [
        "CLI functional test failed; retaining profiles and artifacts for investigation.",
        "Profile directories:",
        ...(profiles.length > 0 ? profiles : ["(none)"]),
        "Artifact directories:",
        ...(artifacts.length > 0 ? artifacts : ["(none)"]),
      ].join("\n") + "\n",
    );
    return;
  }

  await cleanupFreshProfiles();
  for (const dir of testArtifactDirs) fs.rmSync(dir, { recursive: true, force: true });
}, 300_000);

function randomUser(prefix: string): string {
  // MAS enforces lowercase Matrix localparts.
  return `${prefix}_${Math.random().toString(36).slice(2, 8)}`.toLowerCase();
}

interface LocalMasUser {
  username: string;
  password: string;
}

/** Drives the product CLI's actual device-code flow. The test password is
 * used only by the local MAS browser-form approval helper. */
async function loginProfile(
  dir: string,
  user: LocalMasUser,
  timeoutMs = 60_000,
): Promise<{ userId: string; username: string; password: string; keySafeState: string }> {
  let approval: Promise<void> | undefined;
  let approvalFailure: Error | undefined;
  const approvalAbort = new AbortController();
  const result = await runCli(
    ["storage", "login", "--homeserver", HOMESERVER, "--server-name", "localhost:8008", "--no-browser", "--json"],
    {
      TELECRYPT_IO_STORAGE_HOME: dir,
    },
    {
      timeoutMs,
      abortSignal: approvalAbort.signal,
      onStderr(stderr) {
        const match = stderr.match(/and enter code: ([^\s]+)/);
        if (!match || approval) return;
        approval = approveDeviceCodeViaHttp(user.username, user.password, match[1], approvalAbort.signal)
          .catch((err) => {
            approvalFailure = new Error(`local MAS device approval failed: ${(err as Error).message}`);
            approvalAbort.abort(approvalFailure);
          });
      },
    },
  );
  if (!approval) throw new Error(`CLI did not print an OIDC device code: ${result.stderr}`);
  await approval;
  if (approvalFailure) throw approvalFailure;
  expect(result.code).toBe(0);
  const json = JSON.parse(result.stdout) as { userId: string; keySafe?: { state?: string } };
  const session = readSession(dir);
  if (!session) throw new Error("CLI login did not persist its OIDC session");
  expect(new URL(session.oidcIssuer).origin).not.toBe(new URL(HOMESERVER).origin);
  expect(new URL(session.oidcTokenEndpoint).origin).toBe(new URL(session.oidcIssuer).origin);
  // A fresh login can have different Safe state from the profile used to
  // create the account. Keep the current CLI response authoritative.
  return { ...user, userId: json.userId, keySafeState: json.keySafe?.state ?? "unknown" };
}

async function registerProfile(
  dir: string,
  prefix: string,
): Promise<{ userId: string; username: string; password: string; recoveryKey: string }> {
  const username = randomUser(prefix);
  const password = "pw_" + Math.random().toString(36).slice(2, 10);
  await registerUserInMas(username, password);
  // Mark the profile before authorization begins: a device grant can issue a
  // bearer session before local persistence completes, leaving only the
  // pending file for post-investigation cleanup to revoke.
  markProfileForRemoteCleanup(dir);
  const profile = await loginProfile(dir, { username, password });
  expect(profile.keySafeState).toBe("setup-required");
  const env = { TELECRYPT_IO_STORAGE_HOME: dir };
  const setup = await cliJson(["storage", "key-safe", "setup"], env);
  expect(setup.code).toBe(0);
  expect(setup.json).toMatchObject({ state: "confirmation-required", confirmationRequired: true });
  const recoveryKey = setup.json.recoveryKey as string;
  expect(recoveryKey).toBeTruthy();
  const confirmed = await cliJson(["storage", "key-safe", "confirm-saved"], env);
  expect(confirmed.code).toBe(0);
  expect(confirmed.json).toMatchObject({ state: "ready" });
  return { ...profile, recoveryKey };
}

describe("CLI", () => {
  it("requires explicit Recovery Key preservation before normal Storage commands", async () => {
    const dir = freshProfileDir("key-safe-gate");
    const username = randomUser("key-safe");
    const password = "pw_" + Math.random().toString(36).slice(2, 10);
    await registerUserInMas(username, password);
    markProfileForRemoteCleanup(dir);
    const login = await loginProfile(dir, { username, password });
    expect(login.keySafeState).toBe("setup-required");
    const env = { TELECRYPT_IO_STORAGE_HOME: dir };

    const blocked = await cliJson(["storage", "vault", "list"], env);
    expect(blocked.code).not.toBe(0);
    expect(blocked.json.error).toContain("Decryption Key Safe is not ready (setup-required)");

    const savedKeyPath = artifactPath("decryption-key-safe.txt");
    const setup = await cliJson(["storage", "key-safe", "setup", "--output", savedKeyPath], env);
    expect(setup.code).toBe(0);
    expect(setup.json).toMatchObject({ state: "confirmation-required", confirmationRequired: true, savedTo: savedKeyPath });
    expect(fs.statSync(savedKeyPath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(savedKeyPath, "utf8").trim()).toBeTruthy();

    const collision = await cliJson(["storage", "key-safe", "setup", "--output", savedKeyPath], env);
    expect(collision.code).not.toBe(0);
    expect(collision.json.error).toContain("already exists");
    const resumed = await cliJson(["storage", "key-safe", "setup"], env);
    expect(resumed.code).toBe(0);
    expect(resumed.json).toMatchObject({ state: "confirmation-required" });
    expect(resumed.json.recoveryKey).toBe(fs.readFileSync(savedKeyPath, "utf8").trim());

    const stillBlocked = await cliJson(["storage", "vault", "list"], env);
    expect(stillBlocked.code).not.toBe(0);
    expect(stillBlocked.json.error).toContain("confirmation-required");

    const confirmed = await cliJson(["storage", "key-safe", "confirm-saved"], env);
    expect(confirmed.code).toBe(0);
    const ready = await cliJson(["storage", "vault", "list"], env);
    expect(ready.code).toBe(0);
  }, 120000);

  it("fences a concurrent read command while a profile transaction owns the lock", async () => {
    const dir = freshProfileDir("concurrent-profile");
    const session: Session = {
      homeserver: HOMESERVER,
      userId: "@concurrent:localhost:8008",
      matrixServerName: "localhost:8008",
      deviceId: "CONCURRENTDEVICE",
      accessToken: "concurrent-access-token",
      oidcIssuer: `${HOMESERVER}/`,
      refreshToken: "concurrent-refresh-token",
      oidcClientId: "concurrent-client",
      oidcTokenEndpoint: `${HOMESERVER}/oauth2/token`,
      oidcRevocationEndpoint: `${HOMESERVER}/oauth2/revoke`,
    };
    writeSession(session, dir);
    const lock = acquireProfileLock(dir);
    try {
      const blocked = await cliJson(["storage", "whoami"], {
        TELECRYPT_IO_STORAGE_HOME: dir,
      });
      expect(blocked.code).not.toBe(0);
      expect(blocked.json).toMatchObject({
        error: expect.stringContaining("Error: profile is busy; retry after the other storage command exits; stack:"),
      });
      expect(blocked.stderr).not.toContain(session.accessToken);
    } finally {
      lock.release();
    }
    const after = await runCli(["storage", "whoami", "--json"], {
      TELECRYPT_IO_STORAGE_HOME: dir,
    });
    expect(after.code).toBe(0);
    expect(JSON.parse(after.stdout)).toMatchObject({ userId: session.userId, deviceId: session.deviceId });
  });

  it("logout exits nonzero and retains the profile when server revocation fails", async () => {
    const dir = freshProfileDir("logout-failure");
    await registerProfile(dir, "logout-failure");
    const originalSession = readSession(dir);
    if (!originalSession) throw new Error("registered session missing");
    const server = createServer((_request, response) => {
      response.writeHead(503);
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test server did not expose a port");
      const session: Session = { ...originalSession, oidcIssuer: `http://127.0.0.1:${address.port}/`, oidcTokenEndpoint: `http://127.0.0.1:${address.port}/oauth2/token`, oidcRevocationEndpoint: `http://127.0.0.1:${address.port}/oauth2/revoke` };
      writeSession(session, dir);

      const result = await cliJson(["storage", "logout"], {
        TELECRYPT_IO_STORAGE_HOME: dir,
      });

      expect(result.code).not.toBe(0);
      expect(String(result.json.error).split("; stack:")[0]).toBe("StorageError: OIDC revocation failed (HTTP 503)");
      expect(result.stderr).not.toContain(session.accessToken);
      expect(fs.existsSync(sessionPath(dir))).toBe(true);
      writeSession(originalSession, dir);
      expect((await cliJson(["storage", "logout"], { TELECRYPT_IO_STORAGE_HOME: dir })).code).toBe(0);
    } finally {
      if (fs.existsSync(sessionPath(dir))) writeSession(originalSession, dir);
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }, 120000);

  it(
    "CLI.1 cross-process persistence: upload in one process, download in a separate one, byte-identical",
    async () => {
      const dir = freshProfileDir("persist");
      const env = { TELECRYPT_IO_STORAGE_HOME: dir };

      // Every step below is its OWN subprocess — this is the mandatory proof
      // that the Matrix session + megolm keys survive across process exits.
      await registerProfile(dir, "persist");

      const vaultRes = await cliJson(["storage", "vault", "create", "PersistVault"], env);
      expect(vaultRes.code).toBe(0);
      const vaultId = vaultRes.json.id as string;
      expect(vaultId).toBeTruthy();

      const srcPath = artifactPath("source.txt");
      const originalBytes = `cross-process proof ${Math.random()}`;
      fs.writeFileSync(srcPath, originalBytes);

      const uploadRes = await cliJson(["storage", "file", "upload", vaultId, srcPath], env);
      expect(uploadRes.code).toBe(0);
      const fileId = uploadRes.json.id as string;
      expect(fileId).toBeTruthy();

      // A completely fresh process, no state shared except the profile dir on
      // disk: this is the actual proof. If crypto persistence failed, this
      // would throw a decryption error (empty megolm store).
      const destPath = artifactPath("downloaded.txt");
      const downloadRes = await cliJson(
        ["storage", "file", "download", vaultId, fileId, destPath],
        env,
      );
      expect(downloadRes.code).toBe(0);

      const downloadedBytes = fs.readFileSync(destPath, "utf8");
      expect(downloadedBytes).toBe(originalBytes);
    },
    180000,
  );

  it(
    "CLI.2 multi-participant shared vault: B uploads, A downloads B's file byte-identical; uninvited C cannot list it",
    async () => {
      const dirA = freshProfileDir("multiA");
      const dirB = freshProfileDir("multiB");
      const dirC = freshProfileDir("multiC");
      const envA = { TELECRYPT_IO_STORAGE_HOME: dirA };
      const envB = { TELECRYPT_IO_STORAGE_HOME: dirB };
      const envC = { TELECRYPT_IO_STORAGE_HOME: dirC };

      await registerProfile(dirA, "multiA");
      const userB = await registerProfile(dirB, "multiB");
      await registerProfile(dirC, "multiC");

      const vaultRes = await cliJson(["storage", "vault", "create", "Shared"], envA);
      expect(vaultRes.code).toBe(0);
      const vaultId = vaultRes.json.id as string;

      const srcPath = artifactPath("from-a.txt");
      const originalBytes = `A's file ${Math.random()}`;
      fs.writeFileSync(srcPath, originalBytes);
      const uploadRes = await cliJson(["storage", "file", "upload", vaultId, srcPath], envA);
      expect(uploadRes.code).toBe(0);
      const fileId = uploadRes.json.id as string;

      const shareRes = await cliJson(["storage", "vault", "share", vaultId, userB.userId], envA);
      expect(shareRes.code).toBe(0);
      expect(shareRes.json).toMatchObject({ vaultId, userId: userB.userId, role: "viewer" });

      const joinRes = await cliJson(["storage", "vault", "join", vaultId], envB);
      expect(joinRes.code).toBe(0);

      // B downloads the owner's existing file using an independent profile.
      const destPath = artifactPath("from-a-downloaded.txt");
      const downloadResult = await waitFor(
        async (attemptSignal) => {
          const res = await cliJson(["storage", "file", "download", vaultId, fileId, destPath], envB, { abortSignal: attemptSignal });
          return res.code === 0 ? res : null;
        },
        { label: "B decrypts the owner's file", timeoutMs: 30000, intervalMs: 1500 },
      );
      expect(downloadResult.code).toBe(0);
      const downloadedBytes = fs.readFileSync(destPath, "utf8");
      expect(downloadedBytes).toBe(originalBytes);

      // C was never invited: cannot see the vault at all.
      const listC = await cliJson(["storage", "vault", "list"], envC);
      expect(listC.code).toBe(0);
      const vaults = listC.json.vaults as { id: string }[];
      expect(vaults.some((f) => f.id === vaultId)).toBe(false);
    },
    180000,
  );

  it(
    "CLI.3 vault members reports the owner and viewer participants",
    async () => {
      const dirA = freshProfileDir("membersA");
      const dirB = freshProfileDir("membersB");
      const envA = { TELECRYPT_IO_STORAGE_HOME: dirA };
      const envB = { TELECRYPT_IO_STORAGE_HOME: dirB };

      const userA = await registerProfile(dirA, "membersA");
      const userB = await registerProfile(dirB, "membersB");

      const vaultRes = await cliJson(["storage", "vault", "create", "Roles"], envA);
      const vaultId = vaultRes.json.id as string;

      await cliJson(["storage", "vault", "share", vaultId, userB.userId], envA);
      await cliJson(["storage", "vault", "join", vaultId], envB);

      const membersRes = await waitFor(
        async (attemptSignal) => {
          const res = await cliJson(["storage", "vault", "members", vaultId], envA, { abortSignal: attemptSignal });
          const members = (res.json.members as { userId: string; role: string }[]) ?? [];
          return members.length >= 2 ? res : null;
        },
        { label: "both members visible", timeoutMs: 20000 },
      );
      expect(membersRes.code).toBe(0);
      const members = membersRes.json.members as { userId: string; role: string; membership: string }[];

      const owner = members.find((m) => m.userId === userA.userId);
      expect(owner?.role).toBe("owner");
      const viewer = members.find((m) => m.userId === userB.userId);
      expect(viewer?.role).toBe("viewer");
      expect(viewer?.membership).toBe("join");
    },
    120000,
  );

  it(
    "cleans up a partial upload from its emitted IDs and permits retrying cleanup",
    async () => {
      const dir = freshProfileDir("partial-upload");
      const env = { TELECRYPT_IO_STORAGE_HOME: dir };
      await registerProfile(dir, "partial-upload");
      const vault = await cliJson(["storage", "vault", "create", "Upload recovery"], env);
      expect(vault.code).toBe(0);
      const vaultId = vault.json.id as string;
      const source = artifactPath("partial-upload.txt");
      fs.writeFileSync(source, "partial upload to remove");
      const outageModule = fileURLToPath(new URL("../harness/uploadOutage.mjs", import.meta.url));
      const upload = await cliJson(["storage", "file", "upload", vaultId, source], {
        ...env,
        NODE_OPTIONS: `--import=${outageModule}`,
      });
      expect(upload.code).not.toBe(0);
      expect(upload.json).toMatchObject({
        code: "MUTATION_PARTIAL",
        completedIds: [expect.stringMatching(/^mxc:\/\//u), expect.stringMatching(/^\$/u)],
      });
      const [mediaId, fileId] = upload.json.completedIds as string[];
      expect(upload.json.error).toContain(`cleanup-upload '${vaultId}' '${mediaId}' '${fileId}'`);
      const listed = await cliJson(["storage", "file", "list", vaultId], env);
      expect(listed.code).toBe(0);
      expect(listed.json.files).toEqual([]);

      const args = ["storage", "file", "cleanup-upload", vaultId, mediaId, fileId];
      const cleanup = await cliJson(args, env);
      expect(cleanup.code).toBe(0);
      expect(cleanup.json).toMatchObject({ cleanedUp: true, treeId: vaultId, mediaId, fileId });
      const retry = await cliJson(args, env);
      expect(retry.code).toBe(0);
      const session = JSON.parse(fs.readFileSync(sessionPath(dir), "utf8")) as Session;
      const [serverName, mediaKey] = mediaId.slice("mxc://".length).split("/");
      const download = await fetch(`${HOMESERVER}/_matrix/client/v1/media/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaKey)}`, {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      });
      expect(download.status).toBe(404);
    },
    180000,
  );

  it(
    "retains a committed encrypted vault across SIGINT and retries its backup without creating it again",
    async () => {
      const dir = freshProfileDir("interrupt-backup");
      const env = { TELECRYPT_IO_STORAGE_HOME: dir };
      await registerProfile(dir, "interrupt-backup");
      const interruptModule = fileURLToPath(new URL("../harness/backupInterrupt.mjs", import.meta.url));
      const interrupted = await cliJson(["storage", "vault", "create", "Interrupted vault"], {
        ...env, NODE_OPTIONS: `--import=${interruptModule}`,
      });
      expect(interrupted.code).not.toBe(0);
      expect(interrupted.json).toMatchObject({ code: "MUTATION_PARTIAL", completedIds: [expect.any(String)] });
      const vaultId = (interrupted.json.completedIds as string[])[0];
      const retry = await cliJson(["storage", "key-safe", "setup"], env);
      expect(retry.code).toBe(0);
      const vaults = await cliJson(["storage", "vault", "list"], env);
      expect(vaults.code).toBe(0);
      expect(vaults.json.vaults).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: vaultId, name: "Interrupted vault" }),
      ]));
    },
    180000,
  );

  it(
    "settles an unlinked creation name before logout without repeating creation",
    async () => {
      const firstDir = freshProfileDir("creation-pointer-first");
      const firstEnv = { TELECRYPT_IO_STORAGE_HOME: firstDir };
      const user = await registerProfile(firstDir, "creation-pointer");
      const failureModule = fileURLToPath(new URL("../harness/creationPointerOutage.mjs", import.meta.url));
      const created = await cliJson(["storage", "vault", "create", "Unlinked vault"], {
        ...firstEnv, NODE_OPTIONS: `--import=${failureModule}`,
      });
      expect(created.code).not.toBe(0);
      expect(created.json).toMatchObject({ code: "MUTATION_PARTIAL", backupTargets: [
        { treeId: expect.any(String), metadataEventId: expect.any(String) },
      ] });
      const target = (created.json.backupTargets as Array<{ treeId: string; metadataEventId: string }>)[0]!;
      const session = JSON.parse(fs.readFileSync(sessionPath(firstDir), "utf8")) as Session;
      const headers = { Authorization: `Bearer ${session.accessToken}` };
      const eventResponse = await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(target.treeId)}/event/${encodeURIComponent(target.metadataEventId)}`, { headers });
      expect(eventResponse.status).toBe(200);
      const event = await eventResponse.json() as { content: { session_id: string } };
      const versionResponse = await fetch(`${HOMESERVER}/_matrix/client/v3/room_keys/version`, { headers });
      const version = (await versionResponse.json() as { version: string }).version;
      const backupUrl = `${HOMESERVER}/_matrix/client/v3/room_keys/keys/${encodeURIComponent(target.treeId)}/${encodeURIComponent(event.content.session_id)}?version=${encodeURIComponent(version)}`;
      expect((await fetch(backupUrl, { headers })).status).toBe(404);
      const outageModule = fileURLToPath(new URL("../harness/backupOutage.mjs", import.meta.url));
      expect((await cliJson(["storage", "logout"], { ...firstEnv, NODE_OPTIONS: `--import=${outageModule}` })).code).not.toBe(0);
      expect((await cliJson(["storage", "logout"], firstEnv)).code).toBe(0);

      const secondDir = freshProfileDir("creation-pointer-second");
      const secondEnv = { TELECRYPT_IO_STORAGE_HOME: secondDir };
      markProfileForRemoteCleanup(secondDir);
      await loginProfile(secondDir, user);
      expect((await cliJson(["storage", "key-safe", "restore", "--key-stdin"], secondEnv, { stdin: user.recoveryKey })).code).toBe(0);
      const secondSession = JSON.parse(fs.readFileSync(sessionPath(secondDir), "utf8")) as Session;
      const secondHeaders = { Authorization: `Bearer ${secondSession.accessToken}` };
      expect((await fetch(backupUrl, { headers: secondHeaders })).status).toBe(200);
      for (const action of ["leave", "forget"]) {
        const response = await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(target.treeId)}/${action}`, {
          method: "POST", headers: { ...secondHeaders, "Content-Type": "application/json" }, body: "{}",
        });
        expect(response.status).toBe(200);
      }
      expect((await cliJson(["storage", "logout"], secondEnv)).code).toBe(0);
    },
    180000,
  );

  it(
    "backs up the exact acknowledged rename metadata after its listing fails",
    async () => {
      const firstDir = freshProfileDir("rename-pointer-first");
      const firstEnv = { TELECRYPT_IO_STORAGE_HOME: firstDir };
      const user = await registerProfile(firstDir, "rename-pointer");
      const created = await cliJson(["storage", "vault", "create", "Pointer vault"], firstEnv);
      expect(created.code).toBe(0);
      const vaultId = created.json.id as string;
      const source = artifactPath("pointer.txt");
      fs.writeFileSync(source, "retained content");
      const uploaded = await cliJson(["storage", "file", "upload", vaultId, source], firstEnv);
      expect(uploaded.code).toBe(0);
      const fileId = uploaded.json.id as string;

      const secondDir = freshProfileDir("rename-pointer-second");
      const secondEnv = { TELECRYPT_IO_STORAGE_HOME: secondDir };
      markProfileForRemoteCleanup(secondDir);
      await loginProfile(secondDir, user);
      const restored = await cliJson(["storage", "key-safe", "restore", "--key-stdin"], secondEnv, { stdin: user.recoveryKey });
      expect(restored.code).toBe(0);
      const module = fileURLToPath(new URL("../harness/renamePointerOutage.mjs", import.meta.url));
      const rename = await cliJson(["storage", "file", "rename", vaultId, fileId, "new-name.txt"], {
        ...secondEnv, NODE_OPTIONS: `--import=${module}`,
      });
      expect(rename.code).not.toBe(0);
      expect(rename.json).toMatchObject({ code: "MUTATION_PARTIAL", backupTargets: [
        { treeId: vaultId, fileId, metadataEventId: expect.any(String) },
      ] });
      const target = (rename.json.backupTargets as Array<{ metadataEventId: string }>)[0]!;
      const session = JSON.parse(fs.readFileSync(sessionPath(secondDir), "utf8")) as Session;
      const headers = { Authorization: `Bearer ${session.accessToken}` };
      const event = await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(vaultId)}/event/${encodeURIComponent(target.metadataEventId)}`, { headers });
      expect(event.status).toBe(200);
      const eventBody = await event.json() as { content: { session_id: string } };
      const versionResponse = await fetch(`${HOMESERVER}/_matrix/client/v3/room_keys/version`, { headers });
      const version = (await versionResponse.json() as { version: string }).version;
      const backupUrl = `${HOMESERVER}/_matrix/client/v3/room_keys/keys/${encodeURIComponent(vaultId)}/${encodeURIComponent(eventBody.content.session_id)}?version=${encodeURIComponent(version)}`;
      expect((await fetch(backupUrl, { headers })).status).toBe(404);
      const retry = await cliJson(["storage", "key-safe", "setup"], secondEnv);
      expect(retry.code).toBe(0);
      expect((await fetch(backupUrl, { headers })).status).toBe(200);
      expect((await cliJson(["storage", "logout"], secondEnv)).code).toBe(0);
      expect((await cliJson(["storage", "file", "delete", vaultId, fileId], firstEnv)).code).toBe(0);
      expect((await cliJson(["storage", "vault", "delete", vaultId], firstEnv)).code).toBe(0);
    },
    180000,
  );

  it(
    "backs up metadata, recovers a committed creation after an outage, and restores names on a fresh login",
    async () => {
      const originalDir = freshProfileDir("metadata-backup");
      const env = { TELECRYPT_IO_STORAGE_HOME: originalDir };
      const user = await registerProfile(originalDir, "metadata-backup");
      const outageModule = fileURLToPath(new URL("../harness/backupOutage.mjs", import.meta.url));

      const failed = await cliJson(["storage", "vault", "create", "Metadata vault"], {
        ...env,
        NODE_OPTIONS: `--import=${outageModule}`,
      });
      expect(failed.code).not.toBe(0);
      expect(failed.json).toMatchObject({ code: "MUTATION_PARTIAL", completedIds: [expect.any(String)] });
      const vaultId = (failed.json.completedIds as string[])[0];
      expect(failed.json.error).toContain(vaultId);
      expect(failed.json.error).toContain("key-safe setup");
      const session = JSON.parse(fs.readFileSync(sessionPath(originalDir), "utf8")) as Session;
      const backup = async () => {
        const response = await fetch(`${HOMESERVER}/_matrix/client/v3/room_keys/version`, {
          headers: { Authorization: `Bearer ${session.accessToken}` },
        });
        expect(response.status).toBe(200);
        return await response.json() as { count: number };
      };
      expect((await backup()).count).toBe(0);

      const failedLogout = await cliJson(["storage", "logout"], {
        ...env, NODE_OPTIONS: `--import=${outageModule}`,
      });
      expect(failedLogout.code).not.toBe(0);
      expect(fs.existsSync(sessionPath(originalDir))).toBe(true);

      const retry = await cliJson(["storage", "key-safe", "setup"], env);
      expect(retry.code).toBe(0);
      expect(retry.json).toMatchObject({ state: "ready", alreadyReady: true });
      expect((await backup()).count).toBeGreaterThan(0);
      const folder = await cliJson(["storage", "vault", "subfolder", "create", vaultId, "Metadata folder"], env);
      expect(folder.code).toBe(0);
      const folderId = folder.json.id as string;
      const renameEnv = {
        ...env,
        NODE_OPTIONS: `--import=${fileURLToPath(new URL("../harness/settledBackup.mjs", import.meta.url))}`,
      };
      const renamedVault = await cliJson(["storage", "vault", "rename", vaultId, "Restored vault name"], renameEnv);
      expect(renamedVault.code).toBe(0);
      const renamedFolder = await cliJson(["storage", "vault", "subfolder", "rename", folderId, "Restored folder name"], renameEnv);
      expect(renamedFolder.code).toBe(0);

      const logout = await cliJson(["storage", "logout"], env);
      expect(logout.code).toBe(0);
      const restoredDir = freshProfileDir("metadata-restore");
      const restoredEnv = { TELECRYPT_IO_STORAGE_HOME: restoredDir };
      markProfileForRemoteCleanup(restoredDir);
      await loginProfile(restoredDir, user);
      const restored = await cliJson(["storage", "key-safe", "restore", "--key-stdin"], restoredEnv, {
        stdin: user.recoveryKey,
      });
      expect(restored.code).toBe(0);
      const vaults = await cliJson(["storage", "vault", "list"], restoredEnv);
      expect(vaults.json.vaults).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: vaultId, name: "Restored vault name" }),
      ]));
      const folders = await cliJson(["storage", "vault", "subfolder", "list", vaultId], restoredEnv);
      expect(folders.json.folders).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: folderId, name: "Restored folder name" }),
      ]));
    },
    240000,
  );

  it(
    "CLI.4 Safe restore on a fresh profile (new client login) recovers a file via the CLI",
    async () => {
      const dir1 = freshProfileDir("recoverDev1");
      const env1 = { TELECRYPT_IO_STORAGE_HOME: dir1 };

      const user = await registerProfile(dir1, "recover");

      const vaultRes = await cliJson(["storage", "vault", "create", "RecoverMe"], env1);
      const vaultId = vaultRes.json.id as string;

      const srcPath = artifactPath("important.txt");
      const originalBytes = `recoverable content ${Math.random()}`;
      fs.writeFileSync(srcPath, originalBytes);
      const uploadRes = await cliJson(["storage", "file", "upload", vaultId, srcPath], env1);
      const fileId = uploadRes.json.id as string;

      const recoveryKey = user.recoveryKey;
      expect(recoveryKey).toBeTruthy();

      // Give the key-backup upload a moment to actually land server-side —
      // poll the raw endpoint rather than assume, mirroring the library's
      // own 5.3 test (`isRecoverySetup` alone only proves the engine
      // believes it's active, not that this session's keys reached the
      // server yet).
      const accessTokenRes = JSON.parse(
        fs.readFileSync(path.join(dir1, "session.json"), "utf8"),
      ) as { accessToken: string };
      await waitFor(
        async (attemptSignal) => {
          const res = await fetch(`${HOMESERVER}/_matrix/client/v3/room_keys/version`, {
            headers: { Authorization: `Bearer ${accessTokenRes.accessToken}` },
            signal: attemptSignal,
          });
          if (!res.ok) return null;
          const info = (await res.json()) as { count?: number };
          return (info.count ?? 0) >= 1 ? true : null;
        },
        { label: "server backup count >= 1", timeoutMs: 20000 },
      );

      // A genuinely new device for the SAME account: fresh profile dir (empty
      // crypto store) + a second MAS OIDC device authorization.
      const dir2 = freshProfileDir("recoverDev2");
      const env2 = { TELECRYPT_IO_STORAGE_HOME: dir2 };
      markProfileForRemoteCleanup(dir2);
      const newDevice = await loginProfile(dir2, user);
      expect(newDevice.userId).toBe(user.userId);
      expect(newDevice.keySafeState).toBe("restore-required");

      // Mandatory onboarding prevents storage requests until the new client
      // login has restored the existing Safe.
      const destPath = artifactPath("recovered.txt");
      const beforeRestore = await cliJson(["storage", "file", "list", vaultId], env2);
      expect(beforeRestore.code).not.toBe(0);
      expect(beforeRestore.json.error).toContain("restore-required");

      // Restore from the Recovery Key and confirm the file recovers,
      // byte-identical to what device 1 originally uploaded.
      const restoreRes = await cliJson(
        ["storage", "key-safe", "restore", "--key-stdin"],
        env2,
        { stdin: recoveryKey },
      );
      expect(restoreRes.code).toBe(0);
      expect(restoreRes.json.imported as number).toBeGreaterThan(0);

      const recovered = await waitFor(
        async (attemptSignal) => {
          const res = await cliJson(["storage", "file", "download", vaultId, fileId, destPath], env2, { abortSignal: attemptSignal });
          return res.code === 0 ? res : null;
        },
        { label: "device 2 decrypts after restore", timeoutMs: 20000 },
      );
      expect(recovered.code).toBe(0);
      expect(fs.readFileSync(destPath, "utf8")).toBe(originalBytes);
    },
    180000,
  );

  it(
    "CLI.5 UI-equivalent tree operations: folders and files can be created, renamed, listed, and deleted",
    async () => {
      const dir = freshProfileDir("tree");
      const env = { TELECRYPT_IO_STORAGE_HOME: dir };
      await registerProfile(dir, "tree");

      const parent = await cliJson(["storage", "vault", "create", "Parent"], env);
      expect(parent.code).toBe(0);
      const parentId = parent.json.id as string;

      const child = await cliJson(
        ["storage", "vault", "subfolder", "create", parentId, "Child"],
        env,
      );
      expect(child.code).toBe(0);
      const childId = child.json.id as string;

      const initialFolders = await cliJson(
        ["storage", "vault", "subfolder", "list", parentId],
        env,
      );
      expect(initialFolders.code).toBe(0);
      expect(initialFolders.json.folders).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: childId, name: "Child" })]),
      );

      const renameChild = await cliJson(
        ["storage", "vault", "subfolder", "rename", childId, "Child Renamed"],
        env,
      );
      expect(renameChild.code).toBe(0);
      expect(renameChild.json).toMatchObject({ id: childId, name: "Child Renamed" });

      const source = artifactPath("before-rename.txt");
      fs.writeFileSync(source, `tree operation proof ${Math.random()}`);
      const upload = await cliJson(["storage", "file", "upload", parentId, source], env);
      expect(upload.code).toBe(0);
      const fileId = upload.json.id as string;

      const renameFile = await cliJson(
        ["storage", "file", "rename", parentId, fileId, "after-rename.txt"],
        env,
      );
      expect(renameFile.code).toBe(0);
      expect(renameFile.json).toMatchObject({ id: fileId, name: "after-rename.txt" });

      const filesAfterRename = await cliJson(["storage", "file", "list", parentId], env);
      expect(filesAfterRename.code).toBe(0);
      expect(filesAfterRename.json.files).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: fileId, name: "after-rename.txt" })]),
      );

      const deleteFile = await cliJson(["storage", "file", "delete", parentId, fileId], env);
      expect(deleteFile.code).toBe(0);
      expect(deleteFile.json).toMatchObject({ id: fileId, deleted: true });

      const filesAfterDelete = await cliJson(["storage", "file", "list", parentId], env);
      expect(filesAfterDelete.code).toBe(0);
      expect(filesAfterDelete.json.files).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: fileId })]),
      );

      const deleteChild = await cliJson(["storage", "vault", "subfolder", "delete", childId], env);
      expect(deleteChild.code).toBe(0);
      expect(deleteChild.json).toMatchObject({ id: childId, deleted: true });

      const renameParent = await cliJson(
        ["storage", "vault", "rename", parentId, "Parent Renamed"],
        env,
      );
      expect(renameParent.code).toBe(0);
      expect(renameParent.json).toMatchObject({ id: parentId, name: "Parent Renamed" });

      const deleteParent = await cliJson(["storage", "vault", "delete", parentId], env);
      expect(deleteParent.code).toBe(0);
      expect(deleteParent.json).toMatchObject({ id: parentId, deleted: true });
    },
    240000,
  );

  describe("CLI.6 error paths: clean non-zero exit + JSON error", () => {
    it("renders commander parse errors as one JSON diagnostic", async () => {
      const dir = freshProfileDir("json-parse-error");
      const res = await cliJson(["storage", "command-that-does-not-exist"], {
        TELECRYPT_IO_STORAGE_HOME: dir,
      });
      expect(res.code).not.toBe(0);
      expect(res.stdout.trim()).toBe("");
      expect(typeof res.json.error).toBe("string");
      expect(res.stderr).toContain(JSON.stringify(res.json));
    });

    it("login rejects a local endpoint without Matrix OIDC discovery", async () => {
      const dir = freshProfileDir("missing-oidc");
      const res = await cliJson(
        ["storage", "login", "--homeserver", `${HOMESERVER}/not-a-homeserver`, "--server-name", "localhost:8008", "--no-browser"],
        {
          TELECRYPT_IO_STORAGE_HOME: dir,
        },
      );
      expect(res.code).not.toBe(0);
      expect(typeof res.json.error).toBe("string");
      expect(res.stdout.trim()).toBe("");
    });

    it(
      "rejects a wrong Recovery Key without changing the existing Safe",
      async () => {
        const ownerDir = freshProfileDir("wrong-key-owner");
        const owner = await registerProfile(ownerDir, "wrongkey");
        const dir = freshProfileDir("wrong-key-device");
        markProfileForRemoteCleanup(dir);
        await loginProfile(dir, owner);

        const res = await cliJson(
          ["storage", "key-safe", "restore", "--key-stdin"],
          { TELECRYPT_IO_STORAGE_HOME: dir },
          { stdin: "not a real recovery key" },
        );
        expect(res.code).not.toBe(0);
        expect(typeof res.json.error).toBe("string");
        expect(res.json.error).not.toContain("setup-required");
        const restored = await cliJson(
          ["storage", "key-safe", "restore", "--key-stdin"],
          { TELECRYPT_IO_STORAGE_HOME: dir },
          { stdin: owner.recoveryKey },
        );
        expect(restored.code).toBe(0);
        expect(restored.json).toMatchObject({ state: "ready" });
        const logout = await cliJson(["storage", "logout"], { TELECRYPT_IO_STORAGE_HOME: dir });
        expect(logout.code).toBe(0);
        expect(fs.existsSync(sessionPath(dir))).toBe(false);
      },
      120000,
    );

    it(
      "download of a nonexistent file",
      async () => {
        const dir = freshProfileDir("missingfile");
        await registerProfile(dir, "missingfile");
        const env = { TELECRYPT_IO_STORAGE_HOME: dir };

        const vaultRes = await cliJson(["storage", "vault", "create", "Empty"], env);
        const vaultId = vaultRes.json.id as string;

        const res = await cliJson(
          ["storage", "file", "download", vaultId, "$doesnotexist12345", artifactPath("out.txt")],
          env,
        );
        expect(res.code).not.toBe(0);
        expect(typeof res.json.error).toBe("string");
      },
      // This starts a registered client, creates a vault in a separate CLI
      // process, then checks a failed lookup in another process. Allow the
      // disposable Matrix server to complete each startup and sync.
      180000,
    );

    it("whoami with no session", async () => {
      const dir = freshProfileDir("nosession");
      const res = await cliJson(["storage", "whoami"], { TELECRYPT_IO_STORAGE_HOME: dir });
      expect(res.code).not.toBe(0);
      expect(res.json.error).toEqual(
        expect.stringContaining("StorageError: not logged in; stack:"),
      );
    });

    it("non-json mode also exits non-zero with a final error line", async () => {
      const dir = freshProfileDir("textmode");
      const result = await runCli(["storage", "whoami"], { TELECRYPT_IO_STORAGE_HOME: dir });
      expect(result.code).not.toBe(0);
      expect(result.stderr.trim().split(/\r?\n/u).at(-1)).toEqual(
        expect.stringContaining("Error: StorageError: not logged in; stack:"),
      );
    });
  });
});
