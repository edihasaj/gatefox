import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { installationLockName } from "./app-runtime-lock.js";
import type { Finding } from "./health-types.js";
import { locateInstall } from "./versions.js";

/**
 * The installation lock (`<install root>/.gateway-installation-lock`) is deliberately never broken automatically:
 * `scripts/install.sh` takes it with a bare `mkdir` and records no owner, so an empty lock can belong to a live installer.
 * A killed install leaves it behind, and then every app update fails until someone removes it; on Studio that went unseen
 * from 21:43 to 01:25 (30 Nov 2026). No install or update holds it for anywhere near an hour, so an older lock is reported.
 * The finding names no path: `gateway health --push` sends it to the monitor.
 */
export const installLockStaleMs = 60 * 60_000;

export async function installLockFindings(now: number, roots: string[] = locateInstall().roots,
  stat: (path: string) => Promise<{ isDirectory(): boolean; mtimeMs: number }> = path => lstat(path)): Promise<Finding[]> {
  for (const root of roots) {
    const lock = await stat(resolve(root, installationLockName)).catch(() => undefined);
    if (!lock?.isDirectory()) continue;
    const age = now - lock.mtimeMs;
    if (age < installLockStaleMs) return [];
    return [{ level: "warn", reason: `installation lock held for ${Math.floor(age / 3_600_000)} h, so app updates cannot install: if no gateway install or update is running, remove the empty .gateway-installation-lock folder in the install root with rmdir (docs/macos-updates.md)` }];
  }
  return [];
}
