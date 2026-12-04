import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { telemetry } from "../telemetry.js";

/**
 * Claude Code on macOS keeps its sign-in in the login Keychain. When the Keychain is locked at sign-in
 * (typically an SSH session), the CLI falls back to `.credentials.json` in the config directory and leaves
 * the older Keychain entry in place. The service runs in the desktop session, where the Keychain is
 * readable, so the CLI there keeps reading that stale entry and reports "Not logged in" or an expired
 * session. Before starting the CLI for a gateway account, a newer fallback file is moved into the
 * account's own Keychain entry, written the same way the CLI writes it, and the plain file is removed.
 */
export type ClaudeKeychainAdoption = "absent" | "current" | "adopted" | "keychain_unavailable" | "invalid" | "unsupported";

export interface SecurityRunner {
  (args: string[], input?: string): Promise<{ code: number; stdout: string }>;
}

const maxCredentialBytes = 64 * 1024;

/** The service name the CLI derives from CLAUDE_CONFIG_DIR. */
export function claudeKeychainService(authDirectory: string): string {
  return `Claude Code-credentials-${createHash("sha256").update(authDirectory).digest("hex").slice(0, 8)}`;
}

export const runSecurity: SecurityRunner = (args, input) => new Promise(resolve => {
  // Secrets travel on stdin only, never in argv, and output is never logged.
  const child = execFile("/usr/bin/security", args, { timeout: 10_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
    const status = (error as { code?: unknown } | null)?.code;
    resolve({ code: error ? (typeof status === "number" ? status : 1) : 0, stdout: String(stdout ?? "") });
  });
  if (input !== undefined) child.stdin?.end(input); else child.stdin?.end();
});

/** Keychain `mdat` as epoch milliseconds, `null` when no entry exists, `undefined` when unreadable. */
function modified(stdout: string): number | undefined {
  const match = /"mdat"<timedate>=(?:0x[0-9A-F]+\s+)?"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/.exec(stdout);
  if (!match) return;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

const inflight = new Map<string, Promise<ClaudeKeychainAdoption>>();

/** At most one adoption per directory at a time; concurrent starts share it. Never throws. */
export function adoptClaudeFallbackCredentials(authDirectory: string | undefined,
  options: { platform?: NodeJS.Platform; security?: SecurityRunner; account?: string } = {}): Promise<ClaudeKeychainAdoption> {
  if (!authDirectory || (options.platform ?? process.platform) !== "darwin") return Promise.resolve("unsupported");
  const running = inflight.get(authDirectory);
  if (running) return running;
  const work = adopt(authDirectory, options.security ?? runSecurity, options.account ?? userInfo().username)
    .catch((): ClaudeKeychainAdoption => "keychain_unavailable")
    .finally(() => inflight.delete(authDirectory));
  inflight.set(authDirectory, work);
  return work;
}

async function adopt(authDirectory: string, security: SecurityRunner, account: string): Promise<ClaudeKeychainAdoption> {
  const file = join(authDirectory, ".credentials.json");
  const info = await lstat(file).catch(() => undefined);
  if (!info) return "absent";
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxCredentialBytes ||
    (typeof process.getuid === "function" && info.uid !== process.getuid())) return record("invalid");
  const text = await readFile(file, "utf8");
  let oauth: Record<string, unknown> | undefined;
  try { oauth = (JSON.parse(text) as { claudeAiOauth?: Record<string, unknown> }).claudeAiOauth; } catch { /* Below. */ }
  if (!oauth || typeof oauth.accessToken !== "string" || typeof oauth.refreshToken !== "string") return record("invalid");
  const service = claudeKeychainService(authDirectory);
  const found = await security(["find-generic-password", "-a", account, "-s", service]);
  // Exit 44 means no entry; anything else unreadable means the Keychain is not usable from here.
  const existing = found.code === 0 ? modified(found.stdout) : found.code === 44 ? null : undefined;
  if (existing === undefined) return record("keychain_unavailable");
  // Keychain times have second precision; the CLI removes the file itself after a successful Keychain write.
  const fileTime = Math.floor(info.mtimeMs / 1000) * 1000;
  if (existing !== null && existing >= fileTime) return record("current");
  const hex = Buffer.from(text, "utf8").toString("hex");
  const written = await security(["-i"], `add-generic-password -U -a "${account.replace(/["\\]/g, "")}" -s "${service}" -X "${hex}"\n`);
  if (written.code !== 0) return record("keychain_unavailable");
  // `security -i` can exit 0 after a failed command, so only a fresher entry proves the write.
  const check = await security(["find-generic-password", "-a", account, "-s", service]);
  const after = check.code === 0 ? modified(check.stdout) : undefined;
  if (after === undefined || after < fileTime) return record("keychain_unavailable");
  await rm(file, { force: true });
  return record("adopted");
}

function record(outcome: ClaudeKeychainAdoption): ClaudeKeychainAdoption {
  if (outcome !== "current") telemetry("claude_keychain_adoption", { outcome });
  return outcome;
}
