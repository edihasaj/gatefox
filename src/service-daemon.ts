import { resolve } from "node:path";
import { loadConfig } from "./config.js";
import { configureTelemetry } from "./telemetry.js";
import { presetDesktopEnv } from "./mac-desktop.js";
import { recoverDesktopLoginRace } from "./desktop-login-race.js";
import { appPathFromPlan } from "./health-app.js";
import { readServicePlan } from "./service-plan.js";
import { activateLoginConsolidation } from "./mac-login-consolidate.js";
import { activatePendingNativeSharing } from "./service-native-staging.js";
import { activatePendingClaudeConsolidation } from "./service-claude-staging.js";
import { runServiceSupervisor } from "./service-supervisor.js";
import { offerLoginKeychainUnlock } from "./mac-login-keychain.js";
import { sweepStaleStateTemps } from "./state-temp-sweep.js";

export interface ServiceDaemonDependencies {
  /** Sets CODEX_CLI_PATH for the login session; never rejects. It runs before anything else the daemon starts. */
  preset: (stateDirectory: string) => Promise<unknown>;
  /** Reopens a ChatGPT that won the login race against `preset` (see desktop-login-race.ts); never rejects. */
  recover: (stateDirectory: string, preset: unknown) => Promise<unknown>;
  activate: typeof activateLoginConsolidation;
  /** Promotes a staged native-sharing request only in the primary LaunchAgent process. */
  activateNative: typeof activatePendingNativeSharing;
  /** Retires verified legacy Claude jobs only at a primary service start. */
  activateClaude: typeof activatePendingClaudeConsolidation;
  run: typeof runServiceSupervisor;
  /** Holds the process until launchd stops it; see untilStopped. */
  standby: () => Promise<void>;
  notice: (line: string) => void;
  unlockKeychain: typeof offerLoginKeychainUnlock;
}

/**
 * `gateway daemon`, the unified LaunchAgent's process. Its first step is to preset the login session's CODEX_CLI_PATH (see
 * presetDesktopEnv), which is why the gateway needs no separate login environment agent. It then promotes a staged next-login consolidation and runs the plan.
 * When activation had to roll an interrupted staging back instead, it put the original login jobs back and loaded all but
 * the primary one, whose label this job holds. This job then has no plan to run, so it stays up and idle, and so does every
 * relaunch of it in the same boot: exiting would only make launchd's KeepAlive start it again every ten seconds, each start
 * failing the same way. The original primary job starts at the next login (see docs/services.md for doing it sooner).
 */
export async function runServiceDaemon(configPath: string, overrides: Partial<ServiceDaemonDependencies> = {}): Promise<void> {
  const deps: ServiceDaemonDependencies = { preset: stateDirectory => presetDesktopEnv(stateDirectory), recover: recoverLoginRace, activate: activateLoginConsolidation, activateNative: activatePendingNativeSharing, activateClaude: activatePendingClaudeConsolidation, run: runServiceSupervisor, standby: untilStopped,
    notice: line => { process.stderr.write(line + "\n"); }, unlockKeychain: offerLoginKeychainUnlock, ...overrides };
  const path = resolve(configPath); const config = await loadConfig(path);
  // A rollback below records its event before the supervisor configures telemetry for itself.
  configureTelemetry(config.stateDirectory, "service");
  // Leftovers of writes cut by a killed process; in the background, so it never delays the steps below.
  void sweepStaleStateTemps(config.stateDirectory).catch(() => {});
  // First, before consolidation, waits, the network or any child: ChatGPT, a login item, can already be starting.
  // Only a preset that just set this gateway's own wrapper can make a reopened app use it.
  await deps.recover(config.stateDirectory, await deps.preset(config.stateDirectory));
  const { plan, restored } = await deps.activate(path);
  if (plan && plan.config === path) {
    const adopted = await deps.activateClaude(path, await deps.activateNative(path, plan));
    if (adopted.config !== path) throw new Error("Unified service plan is missing or uses another configuration");
    // UI must not hold up native execution, inference or other providers. No new startup job.
    void deps.unlockKeychain(config).catch(() => {});
    await deps.run(adopted, config.stateDirectory); return;
  }
  if (!restored) throw new Error("Unified service plan is missing or uses another configuration");
  deps.notice("gateway: an interrupted next-login consolidation was rolled back; the original login jobs are back and loaded, except the primary one, which starts at the next login; this job stays idle until then");
  await deps.standby();
}

/** The default `recover`: only after `preset` set the variable, for the app the service plan names. */
async function recoverLoginRace(stateDirectory: string, preset: unknown): Promise<void> {
  if (preset !== "set") return;
  try { await recoverDesktopLoginRace(appPathFromPlan(await readServicePlan(stateDirectory))); } catch { /* Health still reports a stock engine. */ }
}

/**
 * Resolves on SIGTERM or SIGINT. An idle restart's SIGUSR2 is taken and dropped: a relaunch would only stand by again, and
 * the signal's default action would end the process. A long timer keeps the process alive meanwhile; it never wakes.
 * `signals` is the process; a test hands in an emitter of its own instead of raising signals in the test process.
 */
export function untilStopped(signals: Pick<NodeJS.EventEmitter, "on" | "once" | "off"> = process): Promise<void> {
  return new Promise(done => {
    const keep = setInterval(() => {}, 2 ** 30);
    const names: NodeJS.Signals[] = ["SIGTERM", "SIGINT"]; const held: NodeJS.Signals[] = process.platform === "win32" ? [] : ["SIGUSR2"];
    const ignore = () => {};
    const finish = () => { clearInterval(keep); for (const name of names) signals.off(name, finish); for (const name of held) signals.off(name, ignore); done(); };
    for (const name of names) signals.once(name, finish);
    for (const name of held) signals.on(name, ignore);
  });
}
