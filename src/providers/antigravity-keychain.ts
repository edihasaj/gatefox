import { execFile } from "node:child_process";
import { chmodSync, lstatSync } from "node:fs";
import { chmod, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * Antigravity CLI saves a refreshed sign-in to the login keychain first (go-keyring, which runs `/usr/bin/security`) and
 * only falls back to `antigravity-oauth-token` when that fails. The gateway runs it with `HOME` set to a disposable folder,
 * which has no keychain, so macOS showed "A keychain cannot be found to store 'antigravity'" with a Reset To Defaults button
 * every time a token was refreshed, and the save waited five seconds on that dialog before falling back.
 *
 * Each Antigravity home therefore gets its own empty keychain, set as that home's default (macOS keeps the search list
 * under `HOME`, so the user's own keychains are never listed, read or changed), and the keychain and its folder are then
 * made read-only. The CLI's save fails at once without a dialog and the token lands in the file the gateway carries back,
 * exactly as before. A writable keychain would not do: the CLI would move the token into it and delete the file.
 */
export const stubKeychainDirectory = (home: string): string => join(home, "Library", "Keychains");
const stubKeychain = (home: string): string => join(stubKeychainDirectory(home), "login.keychain-db");

export type SecurityRunner = (home: string, args: string[]) => Promise<void>;

const runSecurity: SecurityRunner = (home, args) => new Promise((resolve, reject) => {
  execFile("/usr/bin/security", args, { env: { HOME: home, PATH: "/usr/bin:/bin" }, timeout: 15_000 }, error => error ? reject(error) : resolve());
});

/**
 * Gives `home` its read-only stub keychain and returns whether it has one. Best effort: when it cannot be made, the CLI
 * behaves as it did before, so nothing here throws.
 */
export async function provisionStubKeychain(home: string, options: { platform?: NodeJS.Platform; security?: SecurityRunner } = {}): Promise<boolean> {
  if ((options.platform ?? process.platform) !== "darwin") return false;
  const security = options.security ?? runSecurity;
  const directory = stubKeychainDirectory(home); const keychain = stubKeychain(home);
  if (await stat(keychain).then(() => true, () => false)) return true;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await security(home, ["create-keychain", "-p", "", keychain]);
    // The default must be set while the keychain is still writable: macOS refuses a read-only one as the default.
    await security(home, ["list-keychains", "-d", "user", "-s", keychain]);
    await security(home, ["default-keychain", "-d", "user", "-s", keychain]);
    await chmod(keychain, 0o400);
    await chmod(directory, 0o500);
    return true;
  } catch {
    await chmod(directory, 0o700).catch(() => {});
    return false;
  }
}

/**
 * Makes the stub keychain folders under a scratch root writable again so the root can be removed: the root itself (a
 * sign-in home) and its `home` (a session's disposable CLI home). Synchronous, because process-exit cleanup is.
 */
export function releaseStubKeychains(root: string): void {
  for (const home of [root, join(root, "home")]) {
    const directory = stubKeychainDirectory(home);
    try {
      const info = lstatSync(directory);
      if (info.isDirectory() && !info.isSymbolicLink() && (info.mode & 0o200) === 0) chmodSync(directory, 0o700);
    } catch { /* absent */ }
  }
}
