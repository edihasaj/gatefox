import { setTimeout as delay } from "node:timers/promises";
import { telemetry } from "./telemetry.js";
import { upgradeGraceMs, upgradeQuietMs } from "./service-heal.js";
import { isClaudeComponent } from "./service-claude-activity.js";
import type { ExecutionHost } from "./service-host-keeper.js";
import type { PendingRelease, UpgradeOutcome } from "./self-update.js";
import type { ServiceSupervisor } from "./service-supervisor.js";
import type { RestartResult } from "./service-supervisor-types.js";

/**
 * The idle and quiet restarts, and the upgrade policy that chooses between them, for `ServiceSupervisor`.
 * Each function is the body of the `ServiceSupervisor` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

/**
 * The strict idle restart: `gateway service restart` (SIGUSR2), a failed host close and the first try of every upgrade. The
 * host must have no adapter lease and no loaded chat, any running Claude component must hold no established TCP connection
 * (their pinned runtimes answer no idle signal of their own), then inference must accept its own idle guard.
 */
export async function restartWhenIdle(this: ServiceSupervisor): Promise<boolean> { return "loadedChats" in await this.restartAfter(async (host): Promise<RestartResult> => await host.prepareStop() ? { loadedChats: 0 } : {}); }
/** Installed services swap compatible controllers. Legacy direct instances retain their old idle/quiet restart policy. */
export async function upgrade(this: ServiceSupervisor, pending: PendingRelease): Promise<UpgradeOutcome | false> {
  if (this.controlUpdate) return await this.controlUpdate(pending) ? { mode: "live" } : false;
  // An urgent move (a newer adapter is refused by this host) is the quiet check without its waits: no grace, and a turn that
  // ended moments ago does not hold it back, because that adapter cannot run anything until the service has moved. The strict
  // idle check is a subset of it, so it is not tried first.
  if (!pending.urgent && await this.restartWhenIdle()) return { mode: "idle" };
  if (this.inactive || !pending.urgent && pending.pendingMs < upgradeGraceMs()) return false;
  const quietMs = pending.urgent ? 0 : upgradeQuietMs();
  const result = await this.restartAfter(async host => await host.prepareQuietStop?.(quietMs) ?? {});
  if ("loadedChats" in result) return { mode: pending.urgent ? "skew" : "quiet", loadedChats: result.loadedChats };
  const key = `${pending.to}\0${result.wait}`;
  if (result.wait && !this.inactive && !this.upgradeWaits.has(key)) {
    this.upgradeWaits.add(key); telemetry("self_upgrade_waiting", { component: "service", from: pending.from, to: pending.to, reason: result.wait });
  }
  return false;
}
/** Whether the running host has refused an adapter of the installed release `to` (release skew), which makes moving to it urgent. */
export async function skewWaiting(this: ServiceSupervisor, to: string): Promise<boolean> {
  if (this.inactive || this.host.hostCloseFailed) return false;
  const host: ExecutionHost | undefined = await this.host.executionStarting?.catch(() => undefined);
  return host?.skewRefused?.(to) === true;
}
/**
 * One restart at a time, never while stopping: `hostReady` closes the host's gate (an idle or quiet check, returning the
 * loaded-chat count, or why it refused), then inference must accept SIGUSR2 and exit, and the service stops for launchd
 * to start it again. A configured Claude component makes every automatic restart refuse before it quiesces the host: its
 * pinned runtime has no atomic admission close, so an idle socket snapshot cannot make this safe. An explicitly requested
 * stop never comes through here and remains available for an authorized cutover.
 */
export async function restartAfter(this: ServiceSupervisor, hostReady: (host: ExecutionHost) => Promise<RestartResult>): Promise<RestartResult> {
  // A host-only restart in progress is finished first; the service restart is asked again later.
  if (this.inactive || this.restarting || this.host.hostRestarting) return {};
  // This checks definitions rather than process state. A Claude child that is spawning, retrying, or has no pid can still
  // admit work before a later stop, and neither lsof nor a second pid check closes that race.
  if (this.slots.some(slot => isClaudeComponent(slot.definition))) return { wait: "claude_busy" };
  const inference = this.slots.find(slot => slot.definition.kind === "inference");
  if (inference && !inference.child) return {};
  this.restarting = true;
  let executionHost: ExecutionHost | undefined; let loadedChats = 0;
  try {
    // A host whose close failed has already dropped every adapter and refuses any idle check, so it is not asked.
    executionHost = this.host.hostCloseFailed ? undefined : await this.host.executionStarting;
    if (executionHost) {
      const ready = await hostReady(executionHost);
      if (!("loadedChats" in ready)) { this.restarting = false; return ready; }
      loadedChats = ready.loadedChats;
    }
  } catch { executionHost?.resume(); this.restarting = false; return {}; }
  if (!inference) { await this.stop(); return { loadedChats }; }
  if (!inference.child) { executionHost?.resume(); this.restarting = false; return {}; }
  inference.child.kill("SIGUSR2");
  let exited = false;
  await Promise.race([inference.exited!.then(() => { exited = true; }), delay(3000)]);
  if (exited) { await this.stop(); return { loadedChats }; }
  executionHost?.resume(); this.restarting = false; return { wait: "inference_busy" };
}
