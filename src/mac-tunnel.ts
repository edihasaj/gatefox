import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { readServicePlan, type ServicePlan } from "./service-plan.js";
import { readPendingLoginConsolidation } from "./mac-login-consolidate.js";
import { withLoginRegistrationLock } from "./login-registration-lock.js";
import { consolidatedStatus } from "./mac-consolidate.js";
import { ensureLaunchAgent } from "./mac-launch-agent.js";
import { removeTunnelComponent, pendingMessage, type TunnelRemoveSeams } from "./mac-tunnel-remove.js";
import { addTunnelComponent, type TunnelAddSeams } from "./mac-tunnel-add.js";
import { createServer } from "node:net";

const exec = promisify(execFile); const marker = "<!-- Managed by subscription-gateway tunnel -->";
const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
export interface TunnelOptions { id: string; host?: string; port?: number; remotePort?: number; reverse?: boolean; sshConfig?: string }
export function tunnelArguments(options: TunnelOptions): string[] {
  if (!options.host || !/^(?:[a-zA-Z0-9_.-]+@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(options.host)) throw new Error("Tunnel host must be an SSH alias or user@hostname");
  for (const port of [options.port, options.remotePort]) if (!Number.isInteger(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("Tunnel ports must be 1 through 65535");
  return ["/usr/bin/ssh", "-N", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ConnectionAttempts=1", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "RequestTTY=no", "-o", "RemoteCommand=none",
    ...(options.sshConfig ? ["-F", resolve(options.sshConfig)] : []), options.reverse ? "-R" : "-L", `127.0.0.1:${options.port}:127.0.0.1:${options.remotePort}`, options.host];
}
/** Returned inside the login lock when a unified plan appeared, so the removal retries without holding that lock. */
const unifiedPlan: Record<string, unknown> = {};
export async function macTunnel(action: string | undefined, options: TunnelOptions, state: string, listProcesses?: Parameters<typeof removeTunnelComponent>[3], seams?: TunnelRemoveSeams, addSeams?: TunnelAddSeams): Promise<Record<string, unknown>> {
  validate(action, options);
  if (action === "status") return tunnelOperation(action, options, state);
  // One lock order everywhere: the plan lock first, then the login lock, as shared-executors, shared-native
  // and shared-disable take them. A unified-plan removal never holds the login lock: removeTunnelComponent
  // takes the plan lock and re-checks the pending login consolidation inside it.
  const remove = async (plan: ServicePlan) => {
    if (await readPendingLoginConsolidation(state)) throw new Error(pendingMessage);
    return removeTunnelComponent(state, plan, options.id, listProcesses, seams);
  };
  // Adding takes the same locks in the same order as removing (see addTunnelComponent).
  const add = async (plan: ServicePlan) => {
    if (await readPendingLoginConsolidation(state)) throw new Error(pendingMessage);
    const args = tunnelArguments(options);
    if (!options.reverse && !plan.components.some(component => component.id === "tunnel-" + options.id) && !await portFree(Number(options.port))) throw new Error(`Local port ${options.port} is already in use on this Mac; choose another --port`);
    return addTunnelComponent(state, plan, options.id, args.slice(1), addSeams);
  };
  const plan = await readServicePlan(state);
  if (action === "uninstall" && plan) return remove(plan);
  if (action === "install" && plan) return add(plan);
  const result = await withLoginRegistrationLock(state, () => tunnelOperation(action, options, state));
  if (result !== unifiedPlan) return result;
  // A unified plan appeared while waiting for the login lock, which is released now.
  await seams?.planAppeared?.();
  const appeared = await readServicePlan(state);
  if (!appeared) throw new Error(`Gateway service plan changed; repeat the tunnel ${action === "install" ? "installation" : "removal"}`);
  return action === "install" ? add(appeared) : remove(appeared);
}
/** Whether nothing listens on this loopback port, so an `-L` forward can bind it. */
function portFree(port: number): Promise<boolean> {
  return new Promise(done => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}
function validate(action: string | undefined, options: TunnelOptions): void {
  if (process.platform !== "darwin") throw new Error("Managed SSH tunnels currently support macOS");
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(options.id) || !["install", "status", "uninstall"].includes(action || "")) throw new Error("Choose tunnel install/status/uninstall and a lowercase --tunnel-id");
}
/** Runs one tunnel action with the login lock held. A unified plan's removal is deferred to `macTunnel`'s retry, which takes the plan lock without this one. */
async function tunnelOperation(action: string | undefined, options: TunnelOptions, state: string): Promise<Record<string, unknown>> {
  const plan = await readServicePlan(state);
  if (action !== "status" && await readPendingLoginConsolidation(state)) throw new Error(pendingMessage);
  if (plan) {
    if (action === "status") return { ...await consolidatedStatus(state), component: plan.components.find(component => component.id === "tunnel-" + options.id)?.id || null };
    // Both changes are made by macTunnel without the login lock, which they take after the plan lock.
    return unifiedPlan;
  }
  const label = `com.edihasaj.subscription-gateway.tunnel.${options.id}`; const domain = `gui/${process.getuid!()}`; const target = `${domain}/${label}`;
  const path = resolve(homedir(), "Library/LaunchAgents", label + ".plist");
  const status = async () => { try { const { stdout } = await exec("/bin/launchctl", ["print", target]); return { installed: true, pid: Number(stdout.match(/^\s*pid = (\d+)$/m)?.[1]) || undefined }; } catch { return { installed: false }; } };
  if (action === "status") return { service: label, ...await status() };
  let existing: string | undefined;
  try { existing = await readFile(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (existing && !existing.includes(marker)) throw new Error("Refusing to change an unmanaged tunnel LaunchAgent");
  if (action === "uninstall") {
    if ((await status()).installed) await exec("/bin/launchctl", ["bootout", target]);
    if (existing) { const trash = resolve(homedir(), ".Trash"); await mkdir(trash, { recursive: true }); await rename(path, resolve(trash, label + "." + Date.now() + ".plist")); }
    return { service: label, installed: false };
  }
  const args = tunnelArguments(options);
  const contents = `<?xml version="1.0" encoding="UTF-8"?>\n${marker}\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join("")}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer><key>StandardErrorPath</key><string>${xml(resolve(state, `tunnel-${options.id}.log`))}</string></dict></plist>\n`;
  const current = await status();
  if (current.installed && existing !== contents) throw new Error("An active tunnel differs; uninstall it before changing its endpoint");
  if (existing !== contents) { await mkdir(dirname(path), { recursive: true }); await mkdir(state, { recursive: true, mode: 0o700 }); const temporary = path + `.${process.pid}.tmp`; await writeFile(temporary, contents, { mode: 0o600 }); await rename(temporary, path); }
  await ensureLaunchAgent(domain, label, path, current.installed);
  return { service: label, ...await status(), port: options.port, reverse: !!options.reverse };
}
