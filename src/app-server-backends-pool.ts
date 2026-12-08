import { resolve } from "node:path";
import { ExecutionHostClient } from "./execution-host-client.js";
import type { ExecutionRecord } from "./execution-host-engine.js";
import { homedir } from "node:os";
import { markHostFailure } from "./executor-reattach.js";
import type { ChatListDiscovery, ChatListSource } from "./app-server-chat-list.js";
import type { AppServerBackends } from "./app-server-backends.js";

/**
 * The shared host's control connection and the list-only generation discovery for `AppServerBackends`.
 * Each function is the body of the `AppServerBackends` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

/**
 * The shared host's control connection. A live one clears the re-attach fail-fast window (a host that is answering is not
 * down), and every failure is marked as a host failure so a re-attach can tell it from a gateway or resume failure.
 */
export async function pool(this: AppServerBackends): Promise<ExecutionHostClient | undefined> {
  try {
    const client = await this.lookupPool();
    if (client && !client.closed) this.reattacher.hostAvailable();
    return client;
  } catch (error) { return markHostFailure(error); }
}
/**
 * List-only generation discovery. Unlike pool(), this never kicks or waits for
 * host recovery: a mobile list must remain useful while the host is unavailable.
 */
export async function chatListSources(this: AppServerBackends, signal?: AbortSignal): Promise<ChatListDiscovery | undefined> {
  if (this.closing) return [];
  const normal = new Map<string, ChatListSource>();
  for (const engine of this.engines) if (!engine.connection.closed) {
    normal.set(engine.revision, { record: { revision: engine.revision, socketPath: "", aliases: [...engine.aliases] }, connection: engine.connection });
  }
  const incomplete = (): ChatListDiscovery | undefined => {
    const sources = [...normal.values()].slice(0, 4);
    return sources.length ? { sources, complete: false } : undefined;
  };
  if (this.sharedGateway === false || (this.sharedGateway !== true && !this.nativeHost && !this.poolClient)) return [...normal.values()].slice(0, 4);
  let client = this.nativeHost?.client ?? this.poolClient; let transient = false;
  if (!client || client.closed) {
    if (!this.configPath) return this.sharedGateway === true ? incomplete() : [...normal.values()].slice(0, 4);
    try {
      // Optional discovery is a single receipt/socket inspection. It never asks
      // the service to recover a stopped host and its client is not retained.
      client = await ExecutionHostClient.discover(this.configPath, resolve(process.env.CODEX_HOME || homedir() + "/.codex"), this.executable, "gateway", false, signal);
      transient = !!client;
    } catch { return incomplete(); }
  }
  if (!client || client.closed) return incomplete();
  if (signal?.aborted) { if (transient) client.close(); return incomplete(); }
  let timer: NodeJS.Timeout | undefined; let raw: Promise<ExecutionRecord[]> | undefined;
  try {
    const cancelled = new Promise<undefined>(resolve => signal?.addEventListener("abort", () => {
      resolve(undefined);
    }, { once: true }));
    raw = this.generations(client);
    const records = await Promise.race<ExecutionRecord[] | undefined>([raw, cancelled, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 1500).unref();
    })]);
    if (!records) return incomplete();
    for (const record of records) if (!normal.has(record.revision)) normal.set(record.revision, { record });
    return [...normal.values()].slice(0, 4);
  } catch { return incomplete(); }
  finally {
    clearTimeout(timer);
    // Transient clients own no generation leases. Closing one cancels its
    // pending status read; borrowed host clients keep their coalesced flight.
    if (transient) client.close();
  }
}
export function generations(this: AppServerBackends, client: ExecutionHostClient): Promise<ExecutionRecord[]> {
  const current = this.generationFlights.get(client); if (current) return current;
  const work = client.generations(); this.generationFlights.set(client, work);
  void work.then(
    () => { if (this.generationFlights.get(client) === work) this.generationFlights.delete(client); },
    () => { if (this.generationFlights.get(client) === work) this.generationFlights.delete(client); },
  );
  return work;
}
export async function lookupPool(this: AppServerBackends): Promise<ExecutionHostClient | undefined> {
  if (this.closing || this.sharedGateway === false) return;
  if (this.nativeHost) {
    if (!this.nativeHost.client.capabilities.includes("gateway")) return;
    if (this.nativeHost.client.closed) throw Object.assign(new Error("Shared executor host connection was lost; this chat's computer connection is reconnecting"), { code: -32001 });
    return this.nativeHost.client;
  }
  if (!this.configPath) {
    if (this.sharedGateway === true) throw Object.assign(new Error("Shared gateway execution requires this adapter's configuration path"), { code: -32001 });
    return;
  }
  // One discovery at a time: a caller that finds the settled one gone follows a newer attempt if another caller already
  // started one, and only a caller still seeing that same closed value starts the next. A discovery of its own per closed
  // generation would leak a control connection each, and the host takes at most eight.
  // stop() closes the connection it finds pending; a caller that wakes after it must not start or keep another, so every
  // await below is followed by a check of `closing`.
  const stopped = (client?: ExecutionHostClient): never => {
    if (client && !client.closed) client.close();
    throw Object.assign(new Error("Codex desktop connection is closing"), { code: -32001 });
  };
  for (;;) {
    const waiting = this.poolPending;
    if (!waiting) break;
    const existing = await waiting.catch(() => undefined);
    if (this.closing) return stopped(existing);
    if (existing && !existing.closed) { this.poolClient = existing; return existing; }
    if (this.poolPending !== waiting) continue;
    this.poolPending = undefined;
    break;
  }
  const pending = ExecutionHostClient.discover(this.configPath, resolve(process.env.CODEX_HOME || homedir() + "/.codex"), this.executable, "gateway", this.sharedGateway === true, this.stopped.signal)
    .catch(error => { if (this.sharedGateway === true) Object.assign(error, { code: -32001 }); throw error; });
  this.poolPending = pending;
  const client = await pending;
  if (this.closing) return stopped(client);
  if (client && !client.closed) this.poolClient = client;
  if (!client && this.poolPending === pending) this.poolPending = undefined;
  return client;
}
