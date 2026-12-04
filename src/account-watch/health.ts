import { join } from "node:path";
import type { Finding } from "../health-types.js";

/**
 * Lost account sign-ins as watchdog findings. They fail the verdict, so the alert push reaches the operator
 * wherever they are: the Macs that serve accounts are usually unattended. Only account IDs from the
 * configuration appear, and only when they look like IDs.
 */
export async function accountFindings(stateDirectory: string, readFile: (path: string) => Promise<string>, unattended = false): Promise<Finding[]> {
  // A headless server without a push URL would lose every alert; say so where the operator looks.
  const silent: Finding[] = unattended && !(await readFile(join(stateDirectory, "alert-push-url")).catch(() => "")).trim()
    ? [{ level: "warn", reason: "unattended host has no alert push url" }] : [];
  return [...silent, ...await lostAccounts(stateDirectory, readFile)];
}

async function lostAccounts(stateDirectory: string, readFile: (path: string) => Promise<string>): Promise<Finding[]> {
  let records: unknown;
  try { records = JSON.parse(await readFile(join(stateDirectory, "account-watch.json")) || "{}"); } catch { return []; }
  if (!records || typeof records !== "object" || Array.isArray(records)) return [];
  return Object.entries(records as Record<string, { state?: unknown }>)
    .filter(([, record]) => record?.state === "login_needed")
    .map(([id]) => ({ level: "fail" as const, reason: `account ${/^[A-Za-z0-9._-]{1,64}$/.test(id) ? id : "unknown"} needs sign-in` }));
}
