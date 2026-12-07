import type { ConfigRejection } from "./config-rejection.js";
import type { IncomingMessage, ServerResponse, Server } from "node:http";
import type { Duplex } from "node:stream";
import type { AdmissionRegistry } from "./admission-registry.js";
import type { UpstreamCapacityDeps } from "./upstream-capacity.js";
import type { HandlerAdmissionState } from "./server-admission.js";
import type { AvailabilityService } from "./availability/service.js";

/** Types of the gateway server, its handlers and its start options; `server.ts` re-exports the public ones. */

export type GatewayServer = Server & { restartWhenIdle(callback: () => void): boolean; isIdle(): boolean;
  /** Writes the ledger row and the failure record of every request still running, with the usage it has reported so far; returns how many it wrote. */
  recordPending(): number };
export type AbortCause = "timeout" | "cancelled" | "shutdown";
export interface GatewayFailure {
  event: "request_failed"; requestId: string; providerId?: string; model?: string;
  durationMs: number; code: string; status: number; abortCause?: AbortCause;
}
export interface GatewayStartOptions {
  /** Claude Desktop's private backend turns this off, because its frontend applies its own explicit native configuration. */
  claudeNativeReview?: boolean;
  heartbeatMs?: number; onFailure?: (failure: GatewayFailure) => void;
  /** Test hook for observing one handler's admission lifetime. */
  admissionRegistry?: AdmissionRegistry;
  /** The temp folder whose Copilot parent the startup sweep reads; the OS temp folder by default. Tests pass a private one. */
  copilotTempBase?: string;
  /** Why the newest change to the configuration file is not applied, if it is not; `/health` reports it as `configRejected`. */
  configRejection?: () => ConfigRejection | undefined;
  /** Test hook: the availability collectors this handler reports from. */
  availability?: AvailabilityService;
  /** Test seams for the existing handler's opt-in upstream capacity collector. */
  upstreamCapacity?: UpstreamCapacityDeps;
}
/**
 * One generation of request handling; a server can switch generations without closing its socket.
 * Members added after 0.3 are optional, so a generation adopted by an in-place upgrade still fits.
 */
export interface GatewayHandler {
  readonly admissionState?: HandlerAdmissionState;
  adoptAdmissions?(state: HandlerAdmissionState, legacyBusy: () => boolean): void;
  readonly handle: (req: IncomingMessage, res: ServerResponse) => void; isIdle(): boolean;
  /** Refuses an HTTP upgrade (a WebSocket handshake among them) on its raw socket; no admission, no provider. */
  handleUpgrade?(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Aborts running requests; "shutdown" fails them as retryable. Returns how many it aborted. */
  abortAll(reason?: "shutdown"): number | void;
  /**
   * New inference gets a retryable 503 from now on, and requests not yet admitted fail
   * as retryable before any provider work. Returns how many admitted requests still run.
   */
  beginDrain?(): number;
  /**
   * Records, as failed, every running request that has not been recorded, with the usage its provider reported so far, and
   * returns how many. A process calls this just before it exits, so a request it stops mid-stream still reaches the ledger.
   */
  recordPending?(): number;
  /** Stops this generation's background work for good once a newer generation takes its requests. */
  retire?(): void;
}
export type HandledServer = GatewayServer & { gatewayHandlers?: GatewayHandler[]; gatewayClose?: Server["close"]; gatewayClosing?: Promise<Error | undefined>;
  gatewayUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void };
