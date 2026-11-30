import { constants } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { writePrivateJson } from "./config.js";

/**
 * `handback.json`, beside a native home's `owner.json`: an open request that every private engine on the home stops so the
 * shared host can take the home back (docs/native-handback.md). It is only read and written under `owner.json`'s lock.
 * `deadlineMs` ends the attempt; `vetoed` records that a holder was busy, which ends it at once.
 */
export interface HandbackRecord { version: 1; id: string; openedAtMs: number; deadlineMs: number; openerPid: number; vetoed?: true }

/** A handback this long past its deadline is a leftover of a crashed opener, and anyone may remove it. */
export const handbackStaleMs = 60_000;

export function handbackPath(ownerFolder: string): string { return resolve(ownerFolder, "handback.json"); }

function valid(value: unknown): value is HandbackRecord {
  const record = value as Partial<HandbackRecord> | undefined;
  return !!record && typeof record === "object" && record.version === 1 && typeof record.id === "string" && /^[a-f0-9-]{36}$/.test(record.id)
    && [record.openedAtMs, record.deadlineMs, record.openerPid].every(field => Number.isSafeInteger(field) && (field as number) >= 0)
    && (record.vetoed === undefined || record.vetoed === true) && Object.keys(record).length <= 6;
}

/** The handback recorded in `ownerFolder`, if any. A file that is not a private, valid record counts as absent. */
export async function readHandbackFile(ownerFolder: string): Promise<HandbackRecord | undefined> {
  const path = handbackPath(ownerFolder); let file;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > 4096) return;
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const value: unknown = JSON.parse(await file.readFile("utf8"));
    return valid(value) ? value : undefined;
  } catch { return; }
  finally { await file?.close(); }
}
export async function writeHandbackFile(ownerFolder: string, record: HandbackRecord): Promise<void> { await writePrivateJson(handbackPath(ownerFolder), record); }
export async function removeHandbackFile(ownerFolder: string): Promise<void> {
  await unlink(handbackPath(ownerFolder)).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
}
/** Whether `record` is a handback in progress at `now`: open, not vetoed and before its deadline. */
export function handbackOpen(record: HandbackRecord | undefined, now: number): record is HandbackRecord {
  return !!record && record.vetoed !== true && now <= record.deadlineMs;
}
