import { homedir } from "node:os";
import { nativeHomeOwnerPath } from "./native-execution-host-storage.js";
import { telemetry } from "./telemetry.js";

/** Why a host start failed, from a fixed vocabulary; the error's own text and paths are never part of it. */
export type HostFailureReason = "live_owner" | "identity_changed" | "socket_occupied" | "sdk_invalid" | "sdk_dir_missing" | "receipt_invalid" | "io_error" | "other";
/** Errors raised while checking the engine binaries themselves (missing, changed, unsigned or the wrong version), whatever their code. */
const sdkFailures = new WeakSet<object>();
export async function sdkCheck<T>(check: () => Promise<T>): Promise<T> {
  try { return await check(); } catch (error) { if (error && typeof error === "object") sdkFailures.add(error); throw error; }
}
const failureMessages: Array<[HostFailureReason, RegExp]> = [
  ["live_owner", /^(An execution host already owns this configuration|An execution generation is still running|A native execution owner (is still running|already owns this native home)|Native execution launch is unconfirmed|A live execution listener was preserved|Private preferences are busy)/],
  ["identity_changed", /^(Execution host identity changed|Native execution ownership changed|Execution host ownership changed|Execution generation (identity|catalog) changed)/],
  ["socket_occupied", /^(Execution control socket target is occupied|Execution socket (belongs to another listener|changed during recovery|must be private)|Execution SDK socket (rendezvous points to an unrelated target|target must be private)|Native execution socket (is occupied|ownership changed))/],
  ["sdk_invalid", /^(Execution host (SDK |requires the pinned)|Native execution (requires|SDK signature|SDK changed)|Gateway executor artifact does not match|Execution generation requires|Execution SDK did not stop)/],
  ["receipt_invalid", /^(Execution host ownership receipt is (invalid|unreadable)|Native execution ownership receipt is invalid|Execution generation receipt is invalid|Native execution (SDK identity|death metadata) is invalid|Execution host capabilities are invalid|Private preference lock is invalid)/],
];
/**
 * The refusal for a native-home receipt left under another configuration or spelling of the native home: it keeps the fixed
 * prefix the control API passes through and names the receipt to move aside, home-relative, so nothing else is shown.
 */
export function nativeIdentityRefusal(nativeHome: string): Error {
  const receipt = nativeHomeOwnerPath(nativeHome); const home = homedir();
  const shown = receipt.startsWith(home + "/") ? "~" + receipt.slice(home.length) : receipt;
  return new Error(`Native execution ownership changed; existing ownership was preserved. Move ${shown} aside once no other gateway configuration uses this native home, and this host takes it at the next native request`);
}
/** The SDK's fixed socket folder: a missing one was the 2026-10-16 reboot incident, reported as overloaded by the turn classifier. */
const sdkSocketFolder = /(^|\/)codex-daemon-\d+(\/|$)/;
/**
 * Classifies a failed host start for telemetry and retry policy. It reads the error's fixed message, its errno code and,
 * for a missing file, whether the path lies in the SDK's socket folder; none of them is ever returned or logged.
 */
export function hostFailureReason(error: unknown): HostFailureReason {
  if (!error || typeof error !== "object") return "other";
  const { message, code, path } = error as { message?: unknown; code?: unknown; path?: unknown };
  const text = typeof message === "string" ? message : "";
  if (text.startsWith("Execution SDK socket directory is missing") || code === "ENOENT" && typeof path === "string" && sdkSocketFolder.test(path)) return "sdk_dir_missing";
  if (sdkFailures.has(error)) return "sdk_invalid";
  for (const [reason, pattern] of failureMessages) if (pattern.test(text)) return reason;
  if (code === "EADDRINUSE") return "socket_occupied";
  if (typeof code === "string" && /^E[A-Z0-9]+$/.test(code) || /^(Execution (host|SDK socket) directory must be private|Execution ownership archive is full)/.test(text)) return "io_error";
  return "other";
}

/** Refusals whose fixed text the control API passes through unchanged; anything else is masked (see executionErrorMessage). */
const passedThrough = /^(Invalid execution(?: probe)?|Execution descriptor|A gateway generation|Four gateway generations|Execution host (is (closing|quiescing)|does not offer)|Invalid native execution|This (Mac's gateway service is moving to the newer release|app and this Mac's gateway service run different gateway releases)|Native execution (startup settings differ|SDK exited|launch (is unconfirmed|changed during replacement)|remote-control flag conflicts|ownership (is held by a live owner|changed))|Invalid loaded-chat|Multiple gateway generations|Unknown execution host)/;
/**
 * The message a failed control request answers with. A fixed refusal passes through; anything else may carry a path or a
 * value, so it is masked, but the mask names the fixed failure class and the host records `execution_request_failed` with the
 * method and that class, so a masked failure can be diagnosed from telemetry (2026-11-03: hours of "Execution operation
 * failed" whose cause, an SDK selection refusal, was visible nowhere). The text and the class never contain the original message.
 */
export function executionErrorMessage(method: unknown, error: unknown): string {
  if (error instanceof Error && passedThrough.test(error.message)) return error.message;
  const reason = hostFailureReason(error);
  telemetry("execution_request_failed", { method: typeof method === "string" && /^[a-z]+\/[A-Za-z]+$/.test(method) ? method : "other", reason });
  return `Execution operation failed (${reason}); managed chat ownership was preserved`;
}
