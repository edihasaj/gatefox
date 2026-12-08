import { dirname } from "node:path";
import { AppServerConnection } from "./app-server-connection.js";
import { ExecutionHostClient } from "./execution-host-client.js";
import { NativeHandback } from "./native-handback.js";
import { executionHostHome } from "./execution-host-storage.js";
import type { ServicePlan } from "./service-plan.js";
import { privateNativeOwnership } from "./native-fallback.js";
import { nativeArguments } from "./gateway-engine-args.js";
import type { NativeRpcConnection } from "./shared-native-connection.js";
import { ReconnectingNativeConnection } from "./reconnecting-native-connection.js";
import { reconnectNativeHost } from "./native-host-reconnect.js";
import { telemetry } from "./telemetry.js";
import type { AppServerBackends } from "./app-server-backends.js";
import { type RpcConnection, stopConnection, hostControlDrainMs } from "./app-server-backends-types.js";

/**
 * Native engine exit, host control loss, host reconnect and native handback (docs/native-handback.md) for `AppServerBackends`.
 * Each function is the body of the `AppServerBackends` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

/** One engine process always gets exactly one exit record, with the reason it stopped for. */
export function reportEngineExit(this: AppServerBackends, wrapped: RpcConnection, activeTurns: number): void {
  const connection = wrapped instanceof ReconnectingNativeConnection ? wrapped.current : wrapped;
  if (!(connection instanceof AppServerConnection)) return; // A host-owned shared engine has no process to explain here.
  const facts = connection.exitFacts;
  telemetry("engine_exit", { engine: connection.engine, code: facts.code, signal: facts.signal, uptimeMs: facts.uptimeMs,
    activeTurns, initiatedBy: facts.initiatedBy, reason: facts.reason });
}
export async function nativeExited(this: AppServerBackends, connection?: RpcConnection): Promise<void> {
  // Drain before deciding which tasks lost their terminal event. Pending SDK
  // RPCs are already rejected at child close, so forwarding can finish.
  // A lost host control connection bounds this wait and the deliveries below through `hostControlDrain` (see
  // `hostControlLost`), never by resolving `nativeClosing`: that promise also short-circuits the death check.
  await Promise.race([this.native.drained, this.nativeClosing, this.hostControlDrain]);
  // Exactly one record per process, counting the turns that survived its last forwarded frames.
  this.reportEngineExit(connection ?? this.native, this.nativeTurns.active.size);
  this.nativeTurns.close();
  this.forgetConnection(this.native);
  const active = [...this.nativeTurns.active]; this.nativeTurns.clear();
  if (this.closing) return;
  // Socket loss does not prove SDK death. Only the matching host-owned SDK's
  // observed death of this exact SDK launch permits failure of observed turns.
  // The drain bound is deliberately absent from this race: a real death must still be confirmed and reported whenever the
  // app is reading. If the control socket closes during the check, that check ends on its own (a dead connection cannot
  // answer), and the deliveries below are then bounded by the timer `hostControlLost` arms.
  if (this.native.shared) {
    const confirmed = await Promise.race([this.nativeHost?.client.confirmedNativeDeath(this.nativeHost.record), this.nativeClosing.then(() => false)]);
    if (this.closing || !confirmed) return;
  }
  const error = { message: "The Codex engine stopped while this turn was running (the app may have restarted it). The chat's history is saved; send a message to continue, or reconnect this chat's computer if it stays unavailable.", codexErrorInfo: "internalServerError", additionalDetails: null };
  for (const [threadId, turn] of active) {
    if (this.closing) break;
    // Each frame is started before it is awaited, so a bound that has already fired still cannot swallow the report of a
    // confirmed death: the write goes out whenever the app reads again. The bound ends the loop rather than parking on it,
    // because a wedged frontend must not make every remaining turn wait behind it; the reconnecting app finds these chats
    // through their saved history.
    try { await Promise.race([this.emit({ method: "error", params: { threadId, turnId: turn.id, error, willRetry: false } }).catch(() => {}), this.nativeClosing, this.hostControlDrain]); } catch { /* The client may already be gone. */ }
    if (this.closing || this.hostControlDrained) break;
    try { await Promise.race([this.emit({ method: "turn/completed", params: { threadId, turn: { ...turn, items: [], itemsView: "notLoaded", status: "failed", error,
      completedAt: null, durationMs: null } } }).catch(() => {}), this.nativeClosing, this.hostControlDrain]); } catch { /* Shutdown still follows the attempted terminal delivery. */ }
    if (this.closing || this.hostControlDrained) break;
  }
}
/**
 * One loss of an engine connection, whatever its source: release the private native home, then end the session once the
 * exit is recorded. `connection` is the transport that reported it, when one knows.
 */
export function observeEngineExit(this: AppServerBackends, connection?: RpcConnection): void {
  this.leaseReleased = this.nativeLease?.release().catch(() => {}); // The engine is gone, so the native home is free again.
  this.nativeExitPending = this.nativeExited(connection).finally(() => { this.onNativeExit(); });
}
/**
 * The host drops this connection's leases and its record of our native ownership when the control socket closes, and the
 * engine may keep running without us. Nothing else watches that socket, so its close is handled here; a control connection
 * replaced by a reconnect is no longer this session's.
 */
export function watchHostControl(this: AppServerBackends, control: ExecutionHostClient): void {
  void control.exited.then(() => { if (this.nativeHost?.client === control) this.hostControlLost(); }).catch(() => {});
}
/**
 * Watches for the moment every private engine on the native home is idle, so this session's private engine can move to the
 * host's engine in place (docs/native-handback.md). `target` is where the movable native connection points next.
 */
export function startHandback(this: AppServerBackends, target: { socketPath?: string }, nativeHome: string, plan: ServicePlan): void {
  const connection = this.native; const configPath = this.configPath;
  if (!(connection instanceof ReconnectingNativeConnection) || !configPath) return;
  const acquireArgs = nativeArguments(this.args, this.overrides);
  this.handback = new NativeHandback({
    connection, target, nativeHome, hostHome: executionHostHome(configPath, nativeHome), signal: this.stopped.signal,
    lease: () => this.nativeLease,
    idle: () => this.reconnectEligible() && this.nativeInFlight === 0 && ![...this.approvals.values()].some(approval => !approval.connection.closed),
    initialized: () => this.initialized,
    loadedThreads: () => [...this.nativeLoaded],
    discover: async signal => {
      const client = await ExecutionHostClient.discover(configPath, nativeHome, this.executable, "native", false, signal);
      if (client && this.sharedGateway && !client.capabilities.includes("gateway")) { client.close(); return undefined; }
      return client;
    },
    acquire: client => client.acquireNative(acquireArgs, dirname(nativeHome)),
    drained: async engine => {
      this.reportEngineExit(engine, 0);
      const lease = this.nativeLease; this.nativeLease = undefined;
      await lease?.release().catch(() => {});
    },
    adopt: (client, record) => {
      this.nativeHost = { client, record }; this.watchHostControl(client);
      connection.reconnect = replacement => this.reconnectHost(replacement, target, acquireArgs, nativeHome);
    },
    rejoinPrivate: async () => {
      const lease = await privateNativeOwnership(configPath, nativeHome, this.executable, "native_owner", plan);
      if (!lease) throw new Error("A private native engine needs a native-home lease");
      this.nativeLease = lease; return lease;
    },
    enginePid: engine => this.enginePid(engine),
  });
}
/** A host restart is survivable while the app is initialized and no native turn is running: nothing in flight is cut. */
export function reconnectEligible(this: AppServerBackends): boolean {
  return !this.closing && this.initialized !== undefined && this.nativeTurns.active.size === 0
    && this.engines.every(engine => !engine.shared || engine.active.size === 0);
}
/**
 * The host restarted (its control connection closed): when the session is eligible, the native socket is dropped so the
 * reconnecting connection joins the restarted host's engine as the same session (see `reconnectHost`). A repair already
 * running, because the engine socket closed first, decides on its own. Otherwise the session ends (`endForHostLoss`).
 */
export function hostControlLost(this: AppServerBackends): void {
  if (this.closing || this.nativeHost?.client.closedByAdapter) return;
  const native = this.native instanceof ReconnectingNativeConnection ? this.native : undefined;
  if (native?.repairing) return;
  if (native?.reconnect && !native.closed && this.reconnectEligible()) { native.drop(); return; }
  this.endForHostLoss();
}
/**
 * The engine half of a host restart: replay the app's `initialize` and every loaded native chat on the restarted host's
 * engine, then adopt the new control connection. Gateway chats re-attach on their next request, as after any host restart.
 */
export async function reconnectHost(this: AppServerBackends, replacement: () => NativeRpcConnection, target: { socketPath?: string }, acquireArgs: string[], nativeHome: string): Promise<NativeRpcConnection | undefined> {
  const old = this.nativeHost?.client; const configPath = this.configPath;
  if (!old || !configPath || this.closing) return undefined;
  const started = Date.now(); const threads = [...this.nativeLoaded];
  const result = await reconnectNativeHost({
    old, threads, initialized: this.initialized, signal: this.stopped.signal, eligible: () => this.reconnectEligible(),
    discover: async signal => {
      const client = await ExecutionHostClient.discover(configPath, nativeHome, this.executable, "native", true, signal);
      if (!client) throw new Error("Shared native executor host is unavailable");
      if (this.sharedGateway && !client.capabilities.includes("gateway")) { client.close(); throw new Error("The restarted host no longer shares gateway chats"); }
      return client;
    },
    acquire: client => client.acquireNative(acquireArgs, dirname(nativeHome)),
    // Callbacks and their ids belonged to the old engine (with no turn running none is pending); the replacement's own
    // callbacks, which can arrive during its initialize and resumes, start from a clean ledger.
    connect: record => { this.forgetConnection(this.native); target.socketPath = record.socketPath; return replacement(); },
  }).catch(() => undefined);
  if (!result) {
    // Only a lost host is reported and bounded here; an engine socket lost on its own keeps its existing exit path.
    if (old.closed && !this.closing && !old.closedByAdapter) {
      telemetry("execution_host_reconnect_failed", { chats: threads.length, ms: Date.now() - started });
      this.endForHostLoss();
    }
    return undefined;
  }
  if (this.closing) { result.connection.stop(); result.client.close(); return undefined; }
  this.nativeHost = { client: result.client, record: result.record };
  this.watchHostControl(result.client);
  telemetry("execution_host_reconnected", { chats: threads.length, resumed: result.resumed, failed: result.failed, ms: Date.now() - started });
  return result.connection;
}
/**
 * The session cannot continue after the host closed this session's control connection. That connection is what the host
 * keys our native ownership and generation leases to, so the session ends exactly the way a native engine exit ends, and the
 * app reconnects and the new session discovers and acquires a fresh client. Turns already running in the host-owned engine
 * are not reported failed for this, because a lost control socket, like a lost engine socket, is not proof that the SDK
 * died (see `nativeExited`).
 */
export function endForHostLoss(this: AppServerBackends): void {
  telemetry("execution_host_control_lost", { sharedGateway: this.sharedGateway === true });
  // Closing the engine socket takes the existing exit path, which drains what the engine already sent before the session ends.
  if (!this.native.closed) stopConnection(this.native, "session_end");
  // Waiting for the engine's own frames is only half of that path: the exit also parks on the desktop app when the app has
  // stopped reading, whether it is a forwarded notification or the report of a confirmed engine death, and a session that
  // never ends is the failure this method exists to prevent. So every one of those waits is bounded. Resolving `nativeClosing`
  // here (what a deliberate stop does) was rejected on purpose: that promise also ends the `confirmedNativeDeath` check, so
  // cutting it short could lose a genuine death confirmation on an exit that has nothing to do with this connection. A frame
  // already handed to the writer is not cancelled by the grace, only deferred; one the loop never reaches is dropped, and the
  // reconnecting app finds those chats through their saved history. The session ending late is the worse failure, because
  // every chat on this machine waits behind it. The timer is armed whether or not this adapter had to close the engine socket
  // itself: when the socket died first, its exit path is the one that needs bounding.
  setTimeout(() => this.finishHostControlDrain(), hostControlDrainMs).unref();
}
