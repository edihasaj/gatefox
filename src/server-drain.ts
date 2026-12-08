import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { InferenceEvent } from "./protocol/types.js";
import { bindServerAdmission } from "./server-admission.js";
import { telemetry } from "./telemetry.js";
import { flushRecords } from "./usage-ledger.js";
import { runShutdownHooks, runtimeBusy, shutdownDrainMs } from "./runtime-activity.js";
import type { GatewayHandler, GatewayServer, HandledServer } from "./server-types.js";

/** Shutdown for a gateway server: the usage drain of a stopped request, the server drain, and adopting a handler on a server. */

/** After a request stops early, how long its provider may take to hand over usage it already received. */
const usageDrainMs = 3000;
/**
 * Reads a stopped provider on, for its usage only, until it ends or `usageDrainMs` passes: a model call that was billed
 * before the caller left still reaches the ledger and telemetry. A provider still running after that is closed.
 */
export async function drainUsage(source: AsyncIterator<InferenceEvent>, take: (event: InferenceEvent) => void): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), usageDrainMs); });
  try {
    for (;;) {
      const step = await Promise.race([source.next(), expired]);
      if (!step) { void Promise.resolve(source.return?.()).catch(() => undefined); return; }
      if (step.done) return;
      take(step.value);
    }
  } catch { /* A stopped provider ends by throwing; the usage it reported is already taken. */ }
  finally { clearTimeout(timer); }
}
const total = (values: Array<number | void>) => values.reduce<number>((sum, value) => sum + (typeof value === "number" ? value : 0), 0);

/**
 * Stops accepting, lets running requests finish for shutdownDrainMs(), fails the rest as
 * retryable, then runs the process shutdown hooks. Resolves when the listener has closed.
 */
async function drain(target: HandledServer, close: Server["close"]): Promise<Error | undefined> {
  for (const handler of target.gatewayHandlers || []) handler.retire?.();
  const closed = new Promise<Error | undefined>(resolve => close(error => resolve(error)));
  const handlers = () => target.gatewayHandlers || [];
  const idle = () => handlers().every(entry => entry.isIdle());
  // A finished keep-alive connection would otherwise hold the close open until its idle timeout.
  const settle = async (until: number) => { while (!idle() && Date.now() < until) { target.closeIdleConnections(); await delay(100); } target.closeIdleConnections(); };
  const startedAt = Date.now(); const active = total(handlers().map(entry => entry.beginDrain?.()));
  await settle(startedAt + shutdownDrainMs());
  const drainedMs = Date.now() - startedAt; const aborted = total(handlers().map(entry => entry.abortAll("shutdown")));
  // An aborted request keeps reading its provider for up to usageDrainMs, for usage only, and then records its ledger row:
  // the final flush waits for that, so the spend of a request that stopped at shutdown is not left out.
  await Promise.all([runShutdownHooks(1000), settle(Date.now() + usageDrainMs)]);
  // A request still running now (its provider stayed silent past the usage drain) is recorded with what it reported so far.
  total(handlers().map(entry => entry.recordPending?.()));
  telemetry("server_drain", { active, drainedMs, aborted });
  // An idle restart exits straight from its callback, so the record is written first.
  await flushRecords();
  return closed;
}

/**
 * Sends new requests on `server` to `handler`. Requests already running finish on the
 * generation that accepted them, so a release can replace the code that serves
 * requests without refusing a connection. Idle, close and restart cover every
 * generation still at work.
 */
export function adoptGatewayHandler(server: Server, handler: GatewayHandler): GatewayServer {
  const target = server as HandledServer;
  const close = target.gatewayClose ??= server.close.bind(server);
  for (const previous of target.gatewayHandlers || []) if (previous !== handler) previous.retire?.();
  const binding = bindServerAdmission(server, handler.admissionState, (target.gatewayHandlers || []).filter(previous => previous !== handler));
  if (binding) handler.adoptAdmissions?.(binding.state, binding.legacyBusy);
  target.gatewayHandlers = [...(target.gatewayHandlers || []).filter(previous => !previous.isIdle()), handler];
  server.removeAllListeners("request"); server.on("request", handler.handle);
  // Upgrades (WebSocket handshakes among them) never reach an inference path; the newest generation still at work refuses them.
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const entry = (target.gatewayHandlers || []).slice().reverse().find(previous => previous.handleUpgrade);
    if (entry?.handleUpgrade) entry.handleUpgrade(req, socket, head); else socket.destroy();
  };
  if (target.gatewayUpgrade) server.off("upgrade", target.gatewayUpgrade);
  server.on("upgrade", onUpgrade); target.gatewayUpgrade = onUpgrade;
  // Includes body uploads, catalog reads and process-wide work such as live provider sessions.
  target.isIdle = () => (target.gatewayHandlers || []).every(entry => entry.isIdle()) && !runtimeBusy();
  // The callback runs after the drain and the shutdown hooks, so an exit cannot cut them short.
  const closing = () => target.gatewayClosing ??= drain(target, close);
  target.close = ((callback?: (error?: Error) => void) => { void closing().then(error => callback?.(error)); return target; }) as HandledServer["close"];
  target.recordPending = () => total((target.gatewayHandlers || []).map(entry => entry.recordPending?.()));
  target.restartWhenIdle = callback => { if (!target.isIdle()) return false; void closing().then(() => callback()); return true; };
  return target;
}
