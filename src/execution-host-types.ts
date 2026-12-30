import type { GatewayConfig } from "./config.js";
import type { ExecutionCapability } from "./execution-host-storage.js";
import type { NativeSdkVerifier } from "./native-execution-host-sdk.js";
import type { GatewaySdkRuntime } from "./gateway-sdk-runtime.js";
import type { PendingGatewaySdk } from "./self-update.js";
import type { InstalledReleaseRuntime } from "./installed-release-runtime.js";

export interface ExecutionHostOptions { config: GatewayConfig; configPath: string; nativeHome: string; codex: string; capabilities?: ExecutionCapability[]; nativeRelayOwnsRegistration?: boolean; nativeSdkVerifier?: NativeSdkVerifier; gatewayRuntime?: () => Promise<GatewaySdkRuntime | undefined>;
  /** Bounded background retirement of empty gateway generations. The seam keeps tests deterministic without process-wide settings. */
  maintenance?: { intervalMs?: number; candidateLimit?: number; probeConcurrency?: number };
  /** The installed release that is newer than this process, with its gateway SDK checksum; defaults to reading the installed release. A stand-in for tests. */
  pendingRelease?: () => Promise<PendingGatewaySdk | undefined>;
  /**
   * Verifies the installed (newer) release's gateway SDK with that release's own verifier, so a newer adapter's generation
   * runs on it instead of being refused (see installed-release-runtime.ts). Defaults to importing the installed release; a
   * stand-in for tests. Returning undefined keeps the release skew refusal.
   */
  installedRuntime?: (release: string) => Promise<InstalledReleaseRuntime | undefined>;
  /**
   * Called with a release made urgent by a refused newer adapter, the moment no turn is running in any engine (and no approval,
   * input or background terminal waits), so the supervisor can try the move before the next turn starts (see execution-host-skew.ts). */
  onSkewIdle?: (release: string) => void }
/** How long after the last turn ended a host with connected adapters still counts as in use (see prepareQuietStop). */
export const defaultQuietMs = 5 * 60_000;
/**
 * How long an unreadable engine or chat status may hold a quiet release move. Unbounded, one chat whose status an engine
 * could no longer read held macbook-server's host on an older release for a day (2026-12-04) while its new chats failed with
 * `sdk_invalid`. After this time, with no readable turn running and no background terminal, the unreadable part no longer
 * counts. `GATEWAY_UNREADABLE_QUIET_MS` changes it, for tests.
 */
export function unreadableQuietLimitMs(): number {
  const value = Number(process.env.GATEWAY_UNREADABLE_QUIET_MS);
  return Number.isFinite(value) && value >= 0 ? value : 30 * 60_000;
}
/** Why a quiet check refused, from a fixed vocabulary (see `self_upgrade_waiting` in docs/diagnostics.md). */
export type QuietWait = "running" | "background_terminal" | "too_many" | "unreadable" | "ephemeral_settling" | "recent_turn";
/** A quiet host that closed its gate (how many chats its engines still had loaded, a count only), or why it is not quiet. */
export type QuietStop = { loadedChats: number } | { wait: QuietWait };
export interface ExecutionHostAttestation {
  hostPid: number;
  startedAtMs: number;
  runningRelease: string;
  sourceCommit: string;
  catalogFingerprint: string;
  sdkSha256: string;
  compatible: boolean;
  activeGenerations: number;
  compatibleGenerations: number;
  incompatibleGenerations: number;
}
