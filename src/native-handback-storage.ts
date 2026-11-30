import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { livePrivateHolders, nativeHomeOwnerPath, withNativeHomeLock } from "./native-execution-host-storage.js";
import { handbackOpen, handbackStaleMs, readHandbackFile, removeHandbackFile, writeHandbackFile, type HandbackRecord } from "./native-handback-file.js";

/** How long every holder must have been idle before a handback opens, and how long one may take (docs/native-handback.md). */
export const handbackIdleMs = 60_000;
export const handbackWindowMs = 20_000;

const folder = (nativeHome: string) => dirname(nativeHomeOwnerPath(nativeHome));

/**
 * Opens a handback when every private engine that holds the home has recorded that it is idle, for at least `idleMs`,
 * and none is open already. A holder of an older release records nothing, so it never lets one open. Returns the open
 * record and how many holders it covers, or `undefined`. A record left by a crashed opener is cleared on the way.
 */
export async function openHandback(nativeHome: string, hostHome: string, now = Date.now(), idleMs = handbackIdleMs, windowMs = handbackWindowMs): Promise<{ record: HandbackRecord; holders: number } | undefined> {
  return withNativeHomeLock(nativeHome, async () => {
    const current = await readHandbackFile(folder(nativeHome));
    if (current && now <= current.deadlineMs + handbackStaleMs) return;
    if (current) await removeHandbackFile(folder(nativeHome));
    const holders = await livePrivateHolders(nativeHome, hostHome);
    if (!holders.length || holders.some(holder => !holder.handback || now - holder.handback.idleSinceMs < idleMs)) return;
    const record: HandbackRecord = { version: 1, id: randomUUID(), openedAtMs: now, deadlineMs: now + windowMs, openerPid: process.pid };
    await writeHandbackFile(folder(nativeHome), record);
    return { record, holders: holders.length };
  });
}
/** The handback in progress, if one is open and neither vetoed nor past its deadline. */
export async function openHandbackRecord(nativeHome: string, now = Date.now()): Promise<HandbackRecord | undefined> {
  const record = await readHandbackFile(folder(nativeHome));
  return handbackOpen(record, now) ? record : undefined;
}
/** A busy holder ends the handback `id` at once. Returns whether it was still that handback. */
export async function vetoHandback(nativeHome: string, id: string): Promise<boolean> {
  return withNativeHomeLock(nativeHome, async () => {
    const current = await readHandbackFile(folder(nativeHome));
    if (current?.id !== id) return false;
    if (current.vetoed !== true) await writeHandbackFile(folder(nativeHome), { ...current, vetoed: true });
    return true;
  });
}
/** Removes the handback `id`, if it is still the recorded one. */
export async function closeHandback(nativeHome: string, id: string): Promise<void> {
  await withNativeHomeLock(nativeHome, async () => {
    if ((await readHandbackFile(folder(nativeHome)))?.id === id) await removeHandbackFile(folder(nativeHome));
  });
}
