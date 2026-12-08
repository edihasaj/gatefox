import type { ChildProcess } from "node:child_process";
import type { QuietWait } from "./execution-host.js";
import type { ServiceComponent } from "./service-plan.js";

/** Types shared by `ServiceSupervisor` and its sibling `service-supervisor-*` modules. */

/** Why a quiet upgrade waited: the host's reason, inference that refused its idle guard, or Claude sockets that were still established. */
export type UpgradeWait = QuietWait | "inference_busy" | "claude_busy";
/** A restart that stopped the service (with the host's loaded-chat count), or one that was refused, with why when known. */
export type RestartResult = { loadedChats: number } | { wait?: UpgradeWait };
export interface ComponentState { id: string; kind: string; state: "starting" | "running" | "waiting" | "complete" | "stopped" | "paused"; pid?: number; restarts: number; nextRestartAt?: string; pausedReason?: PauseReason; pausedAt?: string; startedAt?: string; lastConnectedAt?: string }
export type PauseReason = "not_registered" | "failing";
export interface Slot { definition: ServiceComponent; state: ComponentState; child?: ChildProcess; exited?: Promise<void>; timer?: NodeJS.Timeout; starting?: boolean; failures: number; startedAt: number; quickFailures: number; quickExits: number; fingerprint?: string; pausedAt: number; resumedOnce: boolean }
