import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";

/**
 * The atomic writers in the state folder (`writePrivateJson`, `gatewayToken` and the status writer) write
 * `<file>.<16 hex>.tmp` first and rename or link it into place; they remove it themselves when a write fails. Only a process
 * killed between the two steps leaves one behind, so they gathered slowly, one every few days. The service start removes
 * those at the top of the state folder that no writer can still be using: plain files of this exact shape, older than an hour.
 */
const leftover = /^[A-Za-z0-9][A-Za-z0-9._-]*\.[0-9a-f]{16}\.tmp$/;
const defaultMaxAgeMs = 60 * 60 * 1000;

/** Removes stale atomic-write leftovers; returns how many it removed. Never throws: a file it cannot read or remove stays. */
export async function sweepStaleStateTemps(stateDirectory: string, now = Date.now(), maxAgeMs = defaultMaxAgeMs): Promise<number> {
  let names: string[];
  try { names = await readdir(stateDirectory); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!leftover.test(name)) continue;
    const path = join(stateDirectory, name);
    try {
      const info = await lstat(path);
      if (!info.isFile() || now - info.mtimeMs < maxAgeMs) continue;
      await unlink(path); removed++;
    } catch { /* Gone already, or not ours to remove. */ }
  }
  return removed;
}
