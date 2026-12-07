import { object } from "./app-server-connection.js";
import { socketIdentity } from "./execution-host-storage.js";
import { SocketAppServerConnection } from "./socket-app-server-connection.js";
import type { ExecutionRecord } from "./execution-host-engine.js";
import { ReconnectingNativeConnection } from "./reconnecting-native-connection.js";
import { hostLossGraceMs } from "./native-host-reconnect.js";
import { setTimeout as delay } from "node:timers/promises";
import { threadFacts } from "./chat-identity.js";
import { parentOf } from "./gateway-chat-classifier.js";
import type { AppServerBackends } from "./app-server-backends.js";
import { type Engine, type CompactionSnapshot, stopConnection } from "./app-server-backends-types.js";

/**
 * Acquiring and retiring shared gateway engines, and finding the engine that owns a chat, for `AppServerBackends`.
 * Each function is the body of the `AppServerBackends` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

export async function releaseIdleShared(this: AppServerBackends, keepRevision: string): Promise<void> {
  const operation = this.creating.then(async () => {
    for (let index = this.engines.length - 1; index >= 0; index--) {
      const old = this.engines[index];
      if (!old.shared || old.revision === keepRevision || old.requests || old.threads.size || old.active.size) continue;
      old.detaching = true; stopConnection(old.connection, "idle"); await old.connection.exited; this.engines.splice(index, 1);
      await (await this.pool())?.release(old.revision);
    }
  });
  this.creating = operation.catch(() => undefined); await operation;
}
export async function shared(this: AppServerBackends, record: ExecutionRecord, snapshot?: CompactionSnapshot, provider?: string): Promise<Engine> {
  const ready = this.engines.find(engine => engine.shared && engine.revision === record.revision && !engine.connection.closed);
  if (ready) { ready.requests++; ready.provider ??= provider; return ready; }
  const operation = this.creating.then(async () => {
    if (this.closing || !this.initialized) throw new Error("Initialize an open adapter before attaching a gateway executor");
    const existing = this.engines.find(engine => engine.shared && engine.revision === record.revision && !engine.connection.closed);
    if (existing) { existing.requests++; existing.provider ??= provider; return existing; }
    for (let index = this.engines.length - 1; index >= 0; index--) {
      const old = this.engines[index];
      if (old.connection.closed || (!old.requests && !old.threads.size && !old.active.size)) {
        old.detaching = true; stopConnection(old.connection, "replaced"); await old.connection.exited; this.engines.splice(index, 1);
        if (old.shared && old.revision !== record.revision) await (await this.pool())?.release(old.revision);
      }
    }
    const socket = await socketIdentity(record.socketPath);
    const engine: Engine = { connection: undefined!, revision: record.revision, aliases: new Set(record.aliases), threads: new Set(), active: new Map(), requests: 1, shared: true, defaultCwd: record.defaultCwd, ...(socket ? { socket } : {}), ...(provider ? { provider } : {}) };
    const connection: SocketAppServerConnection = new SocketAppServerConnection(record.socketPath, message => this.forward(connection, message), () => {
      // Taken at the close, before the drain below: a native reconnect may finish while the drain still waits on the app.
      const lost = { generation: this.native instanceof ReconnectingNativeConnection ? this.native.generation : 0, active: engine.active.size > 0 };
      engine.exitPending = (async () => {
        await Promise.race([connection.drained, this.nativeClosing]);
        const active = [...engine.active];
        // A turn whose start was still buffered at the close counts too.
        if (active.length) lost.active = true;
        const recoverable = !this.closing && !engine.detaching && !this.native.shared;
        await engine.compaction?.close(); this.forgetConnection(connection, !engine.detaching && !this.closing && !this.native.shared);
        // A shared socket is a client transport, not the executor. Rejoin every
        // known turn before telling the desktop it was lost; reattach never
        // repeats a turn or a tool result.
        if (recoverable) for (const [threadId, turnId] of active) {
          let failed = false;
          if (!this.ephemeralThreads.has(threadId)) {
            const outcome = await this.recoverActiveTurn(threadId, turnId, engine);
            if (outcome !== "failed") continue;
            failed = true;
          }
          // An unsubscribe, archive or a newer binding may have won while the
          // recovery was waiting. Its old turn must not surface as an error.
          if (this.closing || (!failed && this.bindings.get(threadId) !== engine) || this.completedTurns.has(`${threadId}\0${turnId}`)) continue;
          const error = { message: "Connection to the gateway executor was lost. Its turn may still be running. Resume this chat to reconnect.", codexErrorInfo: "internalServerError", additionalDetails: null };
          try { await Promise.race([this.emit({ method: "error", params: { threadId, turnId, error, willRetry: false } }), this.nativeClosing]); } catch { /* The client may already be gone. */ }
          if (this.closing) break;
        }
        engine.active.clear();
      })().catch(() => {}).then(() => this.sharedEngineLost(engine, lost));
    }, { drainOnClose: true });
    engine.connection = connection;
    engine.compaction = this.compaction.session({ models: snapshot?.models || [], settings: snapshot?.settings || {}, args: snapshot?.args || [], aliases: engine.aliases,
      shared: true, selectedModelCompaction: record.selectedModelCompaction, isGatewayThread: thread => this.isGatewayThread(thread),
      isActive: id => engine.active.has(id), request: (method, params) => connection.request(method, params) });
    this.engines.push(engine);
    try {
      await connection.request("initialize", { ...this.initialized, capabilities: { ...object(this.initialized.capabilities), experimentalApi: true } });
      connection.send({ method: "initialized", params: {} }); return engine;
    } catch (error) { stopConnection(connection, "spawn_error"); throw error; }
  });
  this.creating = operation.catch(() => undefined); return operation;
}
/**
 * A host-owned gateway engine socket closed. With a shared native engine that used to end the session; a host restart that
 * the native connection survives (see `hostControlLost`) leaves this chat to re-attach on its next request instead.
 */
export async function sharedEngineLost(this: AppServerBackends, engine: Engine, lost: { generation: number; active: boolean }): Promise<void> {
  if (this.closing || engine.detaching || !this.native.shared) return;
  const native = this.native instanceof ReconnectingNativeConnection ? this.native : undefined;
  // A gateway turn cut by the close is not recovered on a shared host (see above), so the session ends for it as before.
  if (native?.reconnect && !lost.active) {
    // The control connection and the native socket close with the host; give them a moment to be noticed.
    if (!native.repairing && native.generation === lost.generation) await delay(hostLossGraceMs + 500, undefined, { ref: false });
    if (this.closing || native.repairing || native.generation !== lost.generation || native.closed) return;
  }
  this.onNativeExit();
}
export async function owner(this: AppServerBackends, threadId: string): Promise<Engine | undefined> {
  const record = await (await this.pool())?.find(threadId);
  return record ? this.shared(record) : undefined;
}
/**
 * The existing executor that owns a child's immediate parent. A V2 child can only
 * resume through the loaded parent's SDK runtime, so selecting the current
 * generation merely because the child itself is unloaded sends the request to the
 * wrong owner. This looks only one parent deep and never loads or resumes it.
 */
export async function parentOwner(this: AppServerBackends, thread: unknown): Promise<{ engine: Engine; reserved: boolean } | undefined> {
  const parentId = parentOf(threadFacts(thread) ?? {});
  if (!parentId) return undefined;
  const bound = this.bindings.get(parentId);
  if (bound && !bound.connection.closed) return { engine: bound, reserved: false };
  const owner = await this.owner(parentId);
  if (!owner) return undefined;
  if (owner.connection.closed) { owner.requests--; return undefined; }
  return { engine: owner, reserved: true };
}
