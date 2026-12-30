import { stat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { telemetry } from "./telemetry.js";
import { reportException } from "./error-report.js";
import type { ServiceSupervisor } from "./service-supervisor.js";
import type { PauseReason, Slot } from "./service-supervisor-types.js";

/**
 * The optional native relay's pause, resume and connection bookkeeping for `ServiceSupervisor`.
 * Each function is the body of the `ServiceSupervisor` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

/** Leaves a slot paused, once per reason, with no child, no timer and no further log lines. */
export async function pause(this: ServiceSupervisor, slot: Slot, reason: PauseReason): Promise<void> {
  if (slot.state.state === "paused" && slot.state.pausedReason === reason) return;
  // What is installed right now is what a later restart has to differ from, so it is read
  // before the slot is ever visible as paused.
  const fingerprint = await this.probes.fingerprint(slot.definition, this.state).catch(() => undefined);
  if (this.retired) return this.current().pause(slot, reason);
  if (this.inactive || slot.child) return;
  if (slot.timer) { clearTimeout(slot.timer); slot.timer = undefined; }
  slot.state.state = "paused"; slot.state.pausedReason = reason; slot.state.pausedAt = new Date().toISOString(); slot.fingerprint = fingerprint; slot.pausedAt = Date.now(); slot.resumedOnce = false;
  delete slot.state.nextRestartAt;
  telemetry("component_paused", { component: slot.state.id, kind: slot.state.kind, reason });
  await this.publish();
}
/**
 * Notes the last time the running relay was connected, from its own status file, so a health check can tell a relay that has
 * been down for minutes from one that only flickered. The relay rewrites that file on every status change, so its age says
 * nothing about the connection; and a `connected` left by an earlier run does not count (the file must be newer than this start).
 */
export async function observeRelay(this: ServiceSupervisor): Promise<void> {
  for (const slot of this.slots) {
    if (slot.definition.kind !== "native" || slot.state.state !== "running") continue;
    const flag = slot.definition.args.indexOf("--relay-home"); const home = flag >= 0 ? slot.definition.args[flag + 1] : undefined;
    if (typeof home !== "string") continue;
    try {
      const file = resolve(home, "status.json");
      if ((await stat(file)).mtimeMs < slot.startedAt - 1000) continue;
      if ((JSON.parse(await readFile(file, "utf8")) as { status?: unknown }).status === "connected") slot.state.lastConnectedAt = new Date().toISOString();
    } catch { /* No readable status is not connected. */ }
  }
}
export async function resumeOnRegistration(this: ServiceSupervisor): Promise<void> {
  const slot = this.slots.find(candidate => candidate.definition.kind === "native" && candidate.state.state === "paused");
  if (!slot || this.registrationChecking || this.inactive || this.restarting) return;
  this.registrationChecking = true;
  try {
    // Only a change to what the relay would restart into (its binaries or the registration record) is worth a re-check now;
    // an unchanged answer is left to the five-minute tick, so an open ChatGPT app is not asked about every two seconds.
    const seen = await this.probes.fingerprint(slot.definition, this.state);
    const baseline = this.registrationSeen ?? slot.fingerprint; this.registrationSeen = seen;
    if (seen !== baseline && await this.probes.registered(this.state)) await this.resumePaused();
  } catch { /* A poll that fails is retried by the next poll and the five-minute tick. */ }
  finally { this.registrationChecking = false; }
}
export async function resumePaused(this: ServiceSupervisor): Promise<void> {
  if (this.inactive || this.restarting) return;
  for (const slot of this.slots) {
    if (slot.state.state !== "paused" || slot.definition.kind !== "native") continue;
    try {
      let registered = false;
      try { registered = await this.probes.registered(this.state); } catch { registered = false; }
      // The pause baseline is kept: an unregistered stretch is not a change to restart into.
      if (!registered) continue;
      // Only what was installed when the slot was set aside is the baseline, so a change made
      // while the app was open is still a reason to restart once the app is closed.
      const changed = slot.fingerprint === undefined || slot.fingerprint !== await this.probes.fingerprint(slot.definition, this.state);
      // A relay that was well enough to register but died at once deserves another try once the
      // binaries or the receipt differ, or once every half hour regardless: a start-up problem
      // must not set the relay aside for good.
      if (slot.state.pausedReason === "failing" && !changed && Date.now() - slot.pausedAt < this.blindRetryMs) continue;
      if (await this.probes.appRunning()) continue;
    } catch (error) {
      // The relay's own question went unanswered. Leave it paused and serve everything else.
      reportException(error, "service_relay_recheck");
      await this.pause(slot, "failing");
      continue;
    }
    // Stop or a restart may have happened while one of the probes above was in the air.
    if (this.inactive || this.restarting || slot.state.state !== "paused") return;
    slot.failures = 0; slot.quickFailures = 0; slot.resumedOnce = true; delete slot.state.pausedReason; delete slot.state.pausedAt; delete slot.state.nextRestartAt;
    slot.state.state = "starting";
    telemetry("component_resumed", { component: slot.state.id, kind: slot.state.kind });
    await this.startSlot(slot);
    await this.publish();
  }
}
