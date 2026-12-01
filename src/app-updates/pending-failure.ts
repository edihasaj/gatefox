import { lockBusyCode } from "../private-file-lock.js";
import { telemetry } from "../telemetry.js";
import { verificationTimeoutCode } from "./verify.js";

/**
 * Why a staged update could not be applied at a service tick, in a fixed vocabulary. The tick is retried a minute later, so
 * the failure itself stays private; before 2.4.2 it was swallowed whole, and on Studio an installation lock left by a killed
 * install made every tick answer "idle" for hours with nothing recorded (30 Nov 2026). Never an error's text or a path.
 */
export type PendingFailureReason = "installation_busy" | "verify_timeout" | "app_activity" | "other";
export function pendingFailureReason(error: unknown): PendingFailureReason {
  const failure = error as { code?: unknown; message?: unknown } | undefined;
  if (failure?.code === lockBusyCode) return "installation_busy";
  if (failure?.code === verificationTimeoutCode) return "verify_timeout";
  if (failure?.message === appActivityUnavailable) return "app_activity";
  return "other";
}
/** The `pgrep` behind "is GateFox open" could not answer. */
export const appActivityUnavailable = "app activity is unavailable";

const recorded = new Set<PendingFailureReason>();
/** Records `app_update_pending_failed` once per reason per process: the tick repeats every minute. */
export function recordPendingFailure(error: unknown): PendingFailureReason {
  const reason = pendingFailureReason(error);
  if (!recorded.has(reason)) { recorded.add(reason); telemetry("app_update_pending_failed", { reason }); }
  return reason;
}
/** Tests start each case with nothing recorded. */
export function resetPendingFailuresForTests(): void { recorded.clear(); }
