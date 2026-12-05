import { userInfo } from "node:os";
import { claudeKeychainService, runSecurity, type SecurityRunner } from "./providers/claude-keychain.js";

export interface ClaudeAuthStatus { loggedIn?: boolean; authMethod?: string }
export interface ClaudeDoctorRow { ready: boolean; detail: string }

/**
 * Doctor verdict for one Claude subscription account. Over SSH the macOS login Keychain is locked, so
 * `claude auth status` reports a signed-out CLI even though the account's Keychain entry exists and the
 * service (which runs in the desktop session) can read it. That is not a lost login, so say so instead.
 */
export async function claudeDoctorRow(status: ClaudeAuthStatus | undefined, authDirectory: string | undefined,
  options: { platform?: NodeJS.Platform; security?: SecurityRunner } = {}): Promise<ClaudeDoctorRow> {
  if (status?.loggedIn === true && status.authMethod === "claude.ai") return { ready: true, detail: "Claude subscription login" };
  if ((options.platform ?? process.platform) === "darwin" && authDirectory) {
    // Without -w the lookup reads only attributes, which works while the Keychain is locked; the secret is never read.
    const found = await (options.security ?? runSecurity)(["find-generic-password", "-a", userInfo().username, "-s", claudeKeychainService(authDirectory)]);
    if (found.code === 0) return { ready: true, detail: "Claude Keychain login present; Keychain locked in this session, inference verifies access" };
  }
  return { ready: false, detail: status ? "Claude subscription login unavailable" : "Claude CLI or subscription login unavailable" };
}
