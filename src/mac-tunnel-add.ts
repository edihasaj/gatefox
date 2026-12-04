import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { writePrivateJson } from "./config.js";
import { readPlanFile } from "./mac-tunnel-removals.js";
import { lockBusyCode, withPrivateFileLock } from "./private-file-lock.js";
import { withLoginRegistrationLock } from "./login-registration-lock.js";
import { readPendingLoginConsolidation } from "./mac-login-consolidate.js";
import { pendingMessage } from "./mac-tunnel-remove.js";
import { serviceStatusPath, servicePlanPath, validateServicePlan, type ServiceComponent, type ServicePlan } from "./service-plan.js";

/** Test seams: the running service's status, how the plan is written, and how long to wait for the tunnel to start. */
export interface TunnelAddSeams { status?: (state: string) => Promise<ServiceStatus | undefined>; writePlan?: (path: string, plan: ServicePlan) => Promise<void>; waitMs?: number; pollMs?: number }
interface ServiceStatus { pid?: number; planTunnelAdds?: boolean; stopping?: boolean; components?: Array<{ id?: string; state?: string; pid?: number }> }

const tooOld = "The running GateFox service cannot start a tunnel added to its plan; update GateFox on this Mac, wait until `gateway rollout --verify` reports ready, then repeat";

/**
 * Adds one SSH tunnel to a unified service plan. The running supervisor starts it within seconds and adopts the new plan
 * (see addedTunnels), so nothing restarts and no separate LaunchAgent appears. A supervisor that cannot do this would
 * keep refusing live upgrades while the plan differs from the one it runs, so the command refuses instead of writing.
 * Repeating the same install is idempotent; another endpoint under the same id must be removed first.
 */
export async function addTunnelComponent(state: string, plan: ServicePlan, id: string, args: string[], seams: TunnelAddSeams = {}): Promise<Record<string, unknown>> {
  const component: ServiceComponent = { id: `tunnel-${id}`, kind: "tunnel", command: "/usr/bin/ssh", args, log: resolve(state, `tunnel-${id}.log`) };
  const existing = plan.components.find(candidate => candidate.id === component.id);
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(component)) throw new Error(`Tunnel ${id} already exists with another endpoint; remove it with gateway tunnel uninstall first`);
    return { tunnel: id, added: false, alreadyPresent: true, ...await started(state, component.id, seams, 0) };
  }
  const status = await (seams.status ?? readStatus)(state);
  if (!status?.planTunnelAdds || status.stopping || !alive(status.pid)) throw new Error(tooOld);
  const path = servicePlanPath(state); let planLocked = false; let loginLocked = false;
  try {
    await withPrivateFileLock(path, async () => {
      planLocked = true;
      await withLoginRegistrationLock(state, async () => {
        loginLocked = true;
        if (await readPendingLoginConsolidation(state)) throw new Error(pendingMessage);
        const { text } = await readPlanFile(path);
        if (JSON.stringify(validateServicePlan(JSON.parse(text))) !== JSON.stringify(plan)) throw new Error("Gateway service plan changed; repeat the tunnel installation");
        const next = validateServicePlan({ ...plan, components: [...plan.components, component] });
        const backups = resolve(state, "service-backups"); await mkdir(backups, { recursive: true, mode: 0o700 });
        await writeFile(resolve(backups, `tunnel-added-${id}-${new Date().toISOString().replaceAll(":", "-")}.json`), text, { mode: 0o600, flag: "wx" });
        await (seams.writePlan ?? writePrivateJson)(path, next);
      });
    });
  } catch (error) {
    if (loginLocked) throw error;
    const code = (error as NodeJS.ErrnoException)?.code; const target = planLocked ? "registration" : "plan";
    throw new Error(code === lockBusyCode ? `Gateway service ${target} is busy; the tunnel was not added` : `Cannot lock the gateway service ${target}${code ? ` (${code})` : ""}; the tunnel was not added`);
  }
  return { tunnel: id, added: true, ...await started(state, component.id, seams, seams.waitMs ?? 45_000) };
}

/** Waits for the supervisor to report the component running. A slow start is not an error: the plan already holds it. */
async function started(state: string, componentId: string, seams: TunnelAddSeams, waitMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const row = (await (seams.status ?? readStatus)(state))?.components?.find(component => component.id === componentId);
    if (row?.state === "running") return { state: "running", pid: row.pid };
    if (Date.now() >= deadline) return { state: row?.state ?? "pending", note: "Added to the service plan; the running service starts it within seconds. Check `gateway tunnel status`" };
    await new Promise(done => setTimeout(done, seams.pollMs ?? 1000));
  }
}
async function readStatus(state: string): Promise<ServiceStatus | undefined> {
  try { return JSON.parse(await readFile(serviceStatusPath(state), "utf8")) as ServiceStatus; } catch { return undefined; }
}
function alive(pid: number | undefined): boolean {
  if (!Number.isInteger(pid) || Number(pid) <= 0) return false;
  try { process.kill(Number(pid), 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
