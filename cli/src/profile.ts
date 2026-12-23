import fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { validateCanonicalMatrixUserId, validateMatrixDeviceId, validateOidcEndpoint } from "@telecrypt-io/storage/core";
import { expectedMatrixServerName } from "./topology.js";

export { expectedMatrixServerName } from "./topology.js";

export interface Session {
  expiresIn?: number;
  homeserver: string;
  userId: string;
  /** Canonical Matrix server-name binding for the persisted user identity. */
  matrixServerName: string;
  deviceId: string;
  accessToken: string;
  /** OIDC/MAS device-code grant fields. The token endpoint is persisted so
   * refresh never needs discovery after login. */
  oidcIssuer: string;
  refreshToken: string;
  oidcClientId: string;
  oidcTokenEndpoint: string;
  oidcRevocationEndpoint?: string;
}

/** Secret-bearing state retained when a device grant has issued tokens but
 * identity verification or local session persistence has not completed. */
export interface PendingSession {
  homeserver: string;
  deviceId: string;
  accessToken: string;
  oidcIssuer: string;
  refreshToken?: string;
  oidcClientId?: string;
  oidcTokenEndpoint?: string;
  oidcRevocationEndpoint?: string;
  userId?: string;
  matrixServerName?: string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isPersistedOidcBinding(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  try {
    validateOidcEndpoint(value, "OIDC endpoint");
    return true;
  } catch {
    return false;
  }
}

export function isOpaqueValue(value: unknown): value is string {
  return (
    isNonEmptyString(value) &&
    !/[\s\u0000-\u001f\u007f-\u009f]/u.test(value)
  );
}

function isMatrixUserId(value: unknown, serverName: unknown): value is string {
  try {
    validateCanonicalMatrixUserId(value, serverName);
    return true;
  } catch {
    return false;
  }
}

function isMatrixDeviceId(value: unknown): value is string {
  try {
    validateMatrixDeviceId(value);
    return true;
  } catch {
    return false;
  }
}

function isValidSession(value: unknown): value is Session {
  if (!value || typeof value !== "object") return false;
  const session = value as Partial<Session>;
  return (
    isNonEmptyString(session.homeserver) &&
    isMatrixUserId(session.userId, session.matrixServerName) &&
    isOpaqueValue(session.matrixServerName) &&
    expectedMatrixServerName(session.homeserver, session.matrixServerName) === session.matrixServerName &&
    isMatrixDeviceId(session.deviceId) &&
    isOpaqueValue(session.accessToken) &&
    isPersistedOidcBinding(session.oidcIssuer) &&
    isOpaqueValue(session.refreshToken) &&
    isOpaqueValue(session.oidcClientId) &&
    isPersistedOidcBinding(session.oidcTokenEndpoint) &&
    (session.oidcRevocationEndpoint === undefined ||
      isPersistedOidcBinding(session.oidcRevocationEndpoint))
  );
}

export function isValidPendingSession(value: unknown): value is PendingSession {
  if (!value || typeof value !== "object") return false;
  const pending = value as Partial<PendingSession>;
  return (
    isNonEmptyString(pending.homeserver) &&
    isMatrixDeviceId(pending.deviceId) &&
    isOpaqueValue(pending.accessToken) &&
    isPersistedOidcBinding(pending.oidcIssuer) &&
    (pending.refreshToken === undefined ||
      (isOpaqueValue(pending.refreshToken) &&
        isOpaqueValue(pending.oidcClientId) &&
        isPersistedOidcBinding(pending.oidcTokenEndpoint))) &&
    (pending.oidcClientId === undefined || isOpaqueValue(pending.oidcClientId)) &&
    (pending.oidcTokenEndpoint === undefined ||
      isPersistedOidcBinding(pending.oidcTokenEndpoint)) &&
    (pending.oidcRevocationEndpoint === undefined ||
      isPersistedOidcBinding(pending.oidcRevocationEndpoint)) &&
    isNonEmptyString(pending.matrixServerName) &&
    expectedMatrixServerName(pending.homeserver, pending.matrixServerName) === pending.matrixServerName &&
    (pending.userId === undefined ||
      (isMatrixUserId(pending.userId, pending.matrixServerName) &&
        isOpaqueValue(pending.matrixServerName)))
  );
}

/**
 * Resolves the profile directory: everything this CLI persists (session,
 * crypto store) lives here. Overridable via TELECRYPT_IO_STORAGE_HOME so
 * tests can give each simulated user/device its own isolated profile.
 * Defaults to ~/.telecrypt-io/storage for normal interactive use.
 */
export function profileDir(): string {
  const home = process.env.TELECRYPT_IO_STORAGE_HOME;
  if (home !== undefined) {
    if (
      home.length === 0 ||
      home !== home.trim() ||
      !path.isAbsolute(home) ||
      path.parse(path.resolve(home)).root === path.resolve(home)
    ) {
      throw new Error("TELECRYPT_IO_STORAGE_HOME must be a non-root absolute profile path");
    }
    return path.resolve(home);
  }
  return path.join(os.homedir(), ".telecrypt-io", "storage");
}

export function sessionPath(dir: string = profileDir()): string {
  return path.join(dir, "session.json");
}

export function pendingSessionPath(dir: string = profileDir()): string {
  return path.join(dir, "login-pending.json");
}

export function uploadReceiptsPath(dir: string = profileDir()): string {
  return path.join(dir, "pending-uploads.json");
}

export function backupTargetsPath(dir: string = profileDir()): string { return path.join(dir, "pending-key-backups.json"); }

export function cryptoSnapshotPath(dir: string = profileDir()): string {
  return path.join(dir, "crypto.snapshot");
}

export function logoutMarkerPath(dir: string = profileDir()): string {
  return path.join(dir, "logout-complete");
}

function serializeSession(value: Session | PendingSession, label: string): string {
  const serialized = JSON.stringify(value, null, 2);
  if (typeof serialized !== "string") {
    throw new Error(`${label} is not serializable`);
  }
  return serialized;
}

function profilePath(directory: string, name: string): string {
  if (!name || name === "." || name === ".." || name.includes("/")) {
    throw new Error("profile file name is invalid");
  }
  return path.join(directory, name);
}

function profileSecurityError(target: string, reason: string): Error {
  return new Error(`refusing insecure profile state at ${target}: ${reason}`);
}

function currentUid(): number {
  if (typeof process.getuid !== "function") {
    throw new Error("cannot verify profile ownership on this platform");
  }
  return process.getuid();
}

/** Keep the profile directory private; do not silently change existing modes. */
export function assertSecureProfileDir(dir: string = profileDir()): void {
  const resolved = path.resolve(dir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) throw profileSecurityError(dir, "profile directory must not be a symlink");
  if (!stat.isDirectory()) throw profileSecurityError(dir, "profile path is not a directory");
  if (stat.uid !== currentUid()) throw profileSecurityError(dir, "profile directory has a different owner");
  if ((stat.mode & 0o077) !== 0) {
    throw profileSecurityError(dir, "profile directory is accessible by group or other users");
  }
}

export function ensureProfileDir(dir: string = profileDir()): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSecureProfileDir(dir);
}

export interface ProfileLock {
  /** Resolved directory holding the lock file. */
  readonly directory: string;
  release(): void;
}

export function throwWithLockReleaseFailure(lock: ProfileLock, primary: unknown): never {
  try {
    lock.release();
  } catch (releaseError) {
    throw new AggregateError(
      [primary, releaseError],
      "operation and profile lock cleanup failed",
    );
  }
  throw primary;
}

/** Linux flock locks the inherited open file description, not the helper PID.
 * The short-lived helper exits after acquisition; our directory descriptor
 * keeps the lock until close (or process death). No removable lock pathname,
 * waiting child, polling, or stale-owner recovery is involved. */
export function acquireProfileLock(dir: string = profileDir(), timeoutSeconds = 1): ProfileLock {
  ensureProfileDir(dir);
  const directory = path.resolve(dir);
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const result = spawnSync("flock", ["--exclusive", "--wait", String(timeoutSeconds), "3"], {
      stdio: ["ignore", "ignore", "pipe", fd], timeout: (timeoutSeconds + 1) * 1000,
    });
    if (result.error) throw new Error("profile locking requires the Linux flock utility", { cause: result.error });
    if (result.status !== 0) throw new Error("profile is busy; retry after the other storage command exits");
  } catch (error) { fs.closeSync(fd); throw error; }
  let released = false;
  return { directory, release() {
    if (released) return;
    fs.closeSync(fd);
    released = true;
  } };
}

function profileDirectoryFor(dir: string, heldLock?: ProfileLock): string {
  const resolved = path.resolve(dir);
  if (heldLock) {
    if (heldLock.directory !== resolved) {
      throw new Error("profile lock does not match the requested profile directory");
    }
    return resolved;
  }
  assertSecureProfileDir(resolved);
  return resolved;
}

function readPrivateFileAt(directory: string, name: string): Buffer | null {
  const filePath = profilePath(directory, name);
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw profileSecurityError(filePath, "secret file must be a regular file");
    if (stat.uid !== currentUid()) throw profileSecurityError(filePath, "secret file has a different owner");
    if ((stat.mode & 0o077) !== 0) {
      throw profileSecurityError(filePath, "secret file is accessible by group or other users");
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function readPrivateFile(filePath: string, heldLock?: ProfileLock): Buffer | null {
  const directory = path.dirname(filePath);
  return readPrivateFileAt(profileDirectoryFor(directory, heldLock), path.basename(filePath));
}

export function readSession(
  dir: string = profileDir(),
  heldLock?: ProfileLock,
): Session | null {
  const p = sessionPath(dir);
  const bytes = readPrivateFile(p, heldLock);
  if (!bytes) return null;
  let parsed: Partial<Session>;
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as Partial<Session>;
  } catch (error) {
    throw new Error("profile session is not valid JSON; log in again", { cause: error });
  }
  if (!isValidSession(parsed)) {
    throw new Error("profile session is not a valid OIDC/MAS session; log in again");
  }
  return parsed;
}

export function readPendingSession(
  dir: string = profileDir(),
  heldLock?: ProfileLock,
): PendingSession | null {
  const bytes = readPrivateFile(pendingSessionPath(dir), heldLock);
  if (!bytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error("pending login state is not valid JSON; inspect it before retrying", { cause: error });
  }
  if (!isValidPendingSession(parsed)) {
    throw new Error("pending login state is invalid; inspect it before retrying");
  }
  return parsed;
}

/** Refuses a new login when any previous profile state remains. The caller
 * must already hold the profile directory lock. */
export function assertFreshProfileUnlocked(dir: string = profileDir(), heldLock?: ProfileLock): void {
  if (!heldLock) ensureProfileDir(dir);
  const directory = profileDirectoryFor(dir, heldLock);
  const entries = fs.readdirSync(directory);
  if (entries.length > 0) {
    throw new Error("profile is not empty; run `telecrypt-io storage logout` before logging in again");
  }
}

/** Atomically replaces a private profile file without exposing partial state. */
export function writePrivateFile(
  destination: string,
  contents: string | NodeJS.ArrayBufferView,
  heldLock?: ProfileLock,
): void {
  const parent = path.dirname(destination);
  if (!heldLock) ensureProfileDir(parent);
  const directory = profileDirectoryFor(parent, heldLock);
  const name = path.basename(destination);
  const target = profilePath(directory, name);
  const temporary = profilePath(directory, `.${name}-${process.pid}-${randomUUID()}.tmp`);

  try {
    const fd = fs.openSync(
      temporary,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fs.writeFileSync(fd, contents);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, target);
    const directoryFd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(directoryFd); }
    catch (error) { if (!["EINVAL", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    finally { fs.closeSync(directoryFd); }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function writeSession(
  session: Session,
  dir: string = profileDir(),
): void {
  const lock = acquireProfileLock(dir);
  try {
    writeSessionUnlocked(session, dir, lock);
  } catch (error) {
    throwWithLockReleaseFailure(lock, error);
  }
  lock.release();
}

/** Writes session state while the caller already holds the profile lock. */
export function writeSessionUnlocked(
  session: Session,
  dir: string = profileDir(),
  heldLock?: ProfileLock,
): void {
  if (!isValidSession(session)) {
    throw new Error("profile session is not a valid OIDC/MAS session; log in again");
  }
  writePrivateFile(sessionPath(dir), serializeSession(session, "profile session"), heldLock);
}

export function writePendingSessionUnlocked(
  pending: PendingSession,
  dir: string = profileDir(),
  heldLock?: ProfileLock,
): void {
  if (!isValidPendingSession(pending)) {
    throw new Error("pending login state is invalid; refusing to persist credentials");
  }
  writePrivateFile(
    pendingSessionPath(dir),
    serializeSession(pending, "pending login state"),
    heldLock,
  );
}

export function writeLogoutMarkerUnlocked(dir: string = profileDir(), heldLock?: ProfileLock): void {
  writePrivateFile(logoutMarkerPath(dir), "server-revoked\n", heldLock);
}

export function hasLogoutMarker(dir: string = profileDir(), heldLock?: ProfileLock): boolean {
  const marker = readPrivateFile(logoutMarkerPath(dir), heldLock);
  if (!marker) return false;
  if (marker.toString("utf8") !== "server-revoked\n") {
    throw new Error("logout cleanup marker is invalid; inspect the profile before retrying");
  }
  return true;
}

/** Clears all local state for this profile (session + crypto store). */
export function clearProfileUnlocked(
  dir: string = profileDir(),
  heldLock?: ProfileLock,
): void {
  const directory = profileDirectoryFor(dir, heldLock);
  const marker = path.basename(logoutMarkerPath(dir));
  const files = [
    path.basename(sessionPath(dir)),
    path.basename(pendingSessionPath(dir)),
    path.basename(cryptoSnapshotPath(dir)),
    path.basename(uploadReceiptsPath(dir)),
    path.basename(backupTargetsPath(dir)),
  ];
  for (const file of [...files, marker]) {
    try {
      if (!fs.lstatSync(profilePath(directory, file)).isFile()) {
        throw new Error("profile cleanup is incomplete; inspect remaining private state before retrying");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  for (const file of files) {
    fs.rmSync(profilePath(directory, file), { force: true });
  }
  const remaining = fs.readdirSync(directory)
    .filter((entry) => entry !== marker);
  if (remaining.length > 0) {
    throw new Error("profile cleanup is incomplete; inspect remaining private state before retrying");
  }
  fs.rmSync(profilePath(directory, marker), { force: true });
}
