import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { loadConfig, writePrivateJson, type GatewayConfig, type ProviderConfig } from "../config.js";
import { telemetry } from "../telemetry.js";
import { checkAccount, type AccountCheck, type CheckOptions } from "./checks.js";

/**
 * Keeps every account's sign-in alive from the existing service and tells the user, on that Mac, when one is
 * really lost. It runs inside the service tree; it never registers a background item of its own.
 */
export const watchIntervalMs = 30 * 60_000;
/** A lost sign-in that stays lost is announced again at most once a day. */
export const renotifyMs = 24 * 3_600_000;

export interface AccountRecord { state: "ok" | "login_needed"; reason: string; since: string; notifiedAt?: string; suspect?: boolean }
type Records = Record<string, AccountRecord>;

export interface WatchDependencies {
  check?: (config: GatewayConfig, provider: ProviderConfig, options: CheckOptions) => Promise<AccountCheck>;
  notify?: (provider: ProviderConfig, reason: string) => Promise<void>;
  now?: () => number;
}

const statePath = (config: Pick<GatewayConfig, "stateDirectory">) => join(config.stateDirectory, "account-watch.json");

export async function readAccountRecords(config: Pick<GatewayConfig, "stateDirectory">): Promise<Records> {
  try {
    const value: unknown = JSON.parse(await readFile(statePath(config), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Records : {};
  } catch { return {}; }
}

export class AccountWatch {
  private records: Records | undefined;
  private running: Promise<void> | undefined;
  private lastTick = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly configPath: string, private readonly deps: WatchDependencies = {}) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** One pass over every account. The Mac counts as awake when the previous pass ran on schedule. */
  tick(): Promise<void> {
    return this.running ??= (async () => {
      try {
        const now = this.now();
        const awake = this.lastTick > 0 && now - this.lastTick <= watchIntervalMs * 1.5;
        this.lastTick = now;
        const config = await loadConfig(this.configPath);
        if (config.clientOnly) return;
        for (const provider of config.providers) {
          const records = await this.load(config);
          const result = await (this.deps.check ?? checkAccount)(config, provider, { awake, suspect: records[provider.id]?.suspect === true, now });
          if (result.state !== "unknown") await this.update(config, provider, result.state, result.reason, "check");
        }
      } catch { /* The next pass retries; watching never affects serving. */ } finally { this.running = undefined; }
    })();
  }

  /** A real request's outcome: a definite lost sign-in flags the account at once, a success clears it. */
  signal(providerId: string, outcome: "ok" | "login_needed", reason = outcome === "ok" ? "request" : "request_rejected"): void {
    this.queue = this.queue.then(async () => {
      const config = await loadConfig(this.configPath);
      const provider = config.providers.find(item => item.id === providerId);
      if (!provider || config.clientOnly) return;
      const current = (await this.load(config))[providerId];
      if (outcome === "ok" && current?.state !== "login_needed") return;
      await this.update(config, provider, outcome, reason, "request");
    }).catch(() => {});
  }

  private async load(config: GatewayConfig): Promise<Records> { return this.records ??= await readAccountRecords(config); }

  private async update(config: GatewayConfig, provider: ProviderConfig, state: "ok" | "login_needed", reason: string, source: "check" | "request"): Promise<void> {
    const records = await this.load(config); const before = records[provider.id]; const now = this.now();
    const changed = before?.state !== state;
    const due = state === "login_needed" && (changed || !before?.notifiedAt || now - Date.parse(before.notifiedAt) >= renotifyMs);
    const next: AccountRecord = { state, reason, since: changed || !before ? new Date(now).toISOString() : before.since,
      ...(state === "login_needed" ? { suspect: true, ...(before?.notifiedAt && !changed ? { notifiedAt: before.notifiedAt } : {}) } : {}) };
    // A headless server alerts only through the watchdog push (see account-watch/health.ts); nobody sees its screen.
    if (due && config.unattended) next.notifiedAt = new Date(now).toISOString();
    else if (due) {
      try { await (this.deps.notify ?? notifySignInNeeded)(provider, reason); next.notifiedAt = new Date(now).toISOString(); }
      catch { telemetry("account_watch_notify_failed", { provider: provider.id }); }
    }
    records[provider.id] = next;
    if (changed || due) {
      telemetry("account_watch", { provider: provider.id, type: provider.type, state, reason, source, notified: due && Boolean(next.notifiedAt) });
      await writePrivateJson(statePath(config), records);
    }
  }
}

/** GateFox.app beside the service's own Node, or none (development checkouts and other platforms). */
export function gateFoxApp(executable = process.execPath, platform = process.platform): string | undefined {
  const suffix = "/Contents/Resources/backend/runtime/bin/node";
  if (platform !== "darwin" || !executable.endsWith(suffix)) return;
  return resolve(dirname(executable), "../../../../..");
}

export function accountAlertURL(provider: Pick<ProviderConfig, "id" | "label">, reason: string): string {
  const query = new URLSearchParams({ provider: provider.id, label: provider.label || provider.id, reason });
  return `gatefox://account-alert?${query.toString()}`;
}

/** The app posts the notification, so a click returns to it and starts that account's sign-in. */
export async function notifySignInNeeded(provider: ProviderConfig, reason: string): Promise<void> {
  const app = gateFoxApp();
  if (!app) throw new Error("GateFox.app unavailable");
  await new Promise<void>((done, fail) => execFile("/usr/bin/open", ["-g", "-a", app, accountAlertURL(provider, reason)], { timeout: 15_000 },
    error => error ? fail(error) : done()));
}

let active: AccountWatch | undefined;
/** The serving runtime's watcher, for request outcomes. */
export function setActiveAccountWatch(watch: AccountWatch | undefined): void { active = watch; }
export function accountSignal(providerId: string, outcome: "ok" | "login_needed"): void { active?.signal(providerId, outcome); }

/** Only a failure that signing in again fixes; a generic upstream 401 or a locked Keychain is retried instead. */
export function definiteSignInFailure(error: { code: string; upstream?: { reason?: unknown } }): boolean {
  if (error.code !== "authentication") return false;
  const reason = error.upstream?.reason;
  return reason === undefined || reason === "login_unavailable" || reason === "session_expired" || reason === "credential_revoked";
}
