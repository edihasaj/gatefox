import { createHash } from "node:crypto";
import { isId, object, type Message } from "./app-server-connection.js";
import { sameSocketIdentity } from "./execution-host-storage.js";
import { CallbackHistoryFull, CallbackLedger, CallbackReplayed, PROTECTED_CALLBACKS } from "./callback-state.js";
import { canonicalJson } from "./execution-host-engine.js";
import { hasParent, threadFacts } from "./chat-identity.js";
import { replayCompletedDisplayItems } from "./executor-display-replay.js";
import type { AppServerBackends } from "./app-server-backends.js";
import type { RpcConnection } from "./app-server-backends-types.js";

/**
 * Frames an engine sends to the desktop (`forward`), and the desktop's server-request answers (`reply`), with the callback ledgers that keep them consistent across socket loss.
 * Each function is the body of the `AppServerBackends` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

export function forgetConnection(this: AppServerBackends, connection: RpcConnection, preserveApprovals = false): void {
  for (const [id, approval] of this.approvals) if (approval.connection === connection && !preserveApprovals) this.approvals.delete(id);
  for (const [id, approval] of this.uncertainApprovals) if (approval.connection === connection) {
    // A reply queued on a socket that just died is not proof the SDK received
    // it. Let a warm resume expose that approval again instead of hiding it.
    if (preserveApprovals) this.approvals.set(id, approval); else this.uncertainApprovals.delete(id);
  }
  this.ledgers.delete(connection);
}
export async function forward(this: AppServerBackends, connection: RpcConnection, message: Message): Promise<void> {
  const engine = this.engines.find(value => value.connection === connection);
  if (connection === this.native && !this.closing) this.nativeTurns.observe(message);
  if (connection === this.native && message.method === "thread/closed" && !isId(message.id)) this.nativeLoaded.delete(String(object(message.params).threadId));
  // Private gateway SDKs belong to this adapter and publish the same read-only
  // runtime state as native. Host-owned shared SDKs use passive observers.
  if ((connection === this.native || engine && !engine.shared) && !this.closing) this.nativeStatus?.observe(message);
  const params = object(message.params);
  // A borrowed or regular gateway connection is forwarded below, but does not
  // pass through the passive socket observer. Record its status first so a
  // stale in-flight read cannot overwrite the event in a mobile list.
  if (engine && !this.closing) this.chatList.observeStatus(message, engine.revision);
  if (message.method === "thread/started") this.identity.learn(threadFacts(params.thread));
  if (engine) {
    engine.compaction?.observe(message);
    const thread = object(params.thread); const threadId = typeof params.threadId === "string" ? params.threadId : typeof thread.id === "string" ? thread.id : undefined;
    if (message.method === "turn/completed" && threadId && typeof object(params.turn).id === "string" && !isId(message.id)) {
      const key = `${threadId}\0${String(object(params.turn).id)}`;
      if (this.completedTurns.has(key)) return;
      if (this.recoveringTurns.has(key)) {
        await replayCompletedDisplayItems(
          (method, input) => engine.connection.request(method, input, 10_000), notice => this.emit(notice, "gateway"),
          () => !this.closing && this.bindings.get(threadId) === engine, threadId, String(object(params.turn).id), this.completedItems,
        );
        if (this.completedTurns.has(key) || this.closing || this.bindings.get(threadId) !== engine) return;
      }
      this.completedTurns.add(key); this.recoveringTurns.delete(key);
      // A resolved notification can be lost with the old socket. Once this
      // turn is terminal, no retained closed-socket callback can still be
      // legitimately replayed, so release its bounded recovery state.
      for (const [id, approval] of this.approvals) if (approval.threadId === threadId && approval.connection.closed) this.approvals.delete(id);
      // A terminal turn can no longer have a callback replayed, whatever its socket, so its answered entries are released too.
      for (const [id, approval] of this.uncertainApprovals) if (approval.threadId === threadId) this.uncertainApprovals.delete(id);
    }
    if (message.method === "thread/started" && threadId && thread.ephemeral === true) this.ephemeralThreads.add(threadId);
    // Every chat a gateway engine announces, a sub-agent included, is in the registry before the announcement goes on.
    // A chat this connection is still creating is recorded by its request, which alone knows whether it is throwaway.
    const subagent = message.method === "thread/started" && hasParent(thread);
    if (message.method === "thread/started" && threadId && !this.ephemeralThreads.has(threadId) && (subagent || !engine.creating)) {
      await this.identity.record(threadId, subagent ? "subagent" : "started");
    }
    if (!threadId || !this.ephemeralThreads.has(threadId)) await this.compaction.observe(message);
    if (message.method === "thread/started" && threadId) { engine.threads.add(threadId); this.bindings.set(threadId, engine); }
    if (message.method === "thread/closed" && threadId) { engine.threads.delete(threadId); this.ephemeralThreads.delete(threadId); engine.compaction?.forget(threadId); if (this.bindings.get(threadId) === engine) { this.bindings.delete(threadId); this.loads.forget(threadId); } }
    if (message.method === "turn/started" && threadId && typeof object(params.turn).id === "string") engine.active.set(threadId, String(object(params.turn).id));
    if (message.method === "turn/completed" && threadId && engine.active.get(threadId) === object(params.turn).id) engine.active.delete(threadId);
    if (message.method === "item/completed" && threadId && typeof params.turnId === "string" && typeof object(params.item).id === "string") {
      this.completedItems.add(`${threadId}\0${params.turnId}\0${String(object(params.item).id)}`);
    }
    // Executor account discovery is not the desktop's primary account state.
    if (!isId(message.id) && !threadId && message.method !== "serverRequest/resolved") return;
  }
  if (isId(message.id)) {
    let ledger = this.ledgers.get(connection); if (!ledger) { ledger = new CallbackLedger(); this.ledgers.set(connection, ledger); }
    const fingerprint = createHash("sha256").update(canonicalJson(message)).digest("hex");
    const known = ledger.pendingId(message.id);
    if (known !== undefined) {
      if (this.approvals.get(known)?.fingerprint !== fingerprint) throw new Error("Inconsistent pending Codex server request replay");
      await this.emit({ ...message, id: known }); return;
    }
    const answered = ledger.answered(message.id);
    if (answered) {
      if (answered.fingerprint !== fingerprint) throw new Error("Inconsistent pending Codex server request replay");
      // SDK resume can snapshot a callback just before its answer is applied. Its answer is already on the way: show nothing.
      return;
    }
    // A finished callback whose fingerprint has aged out is refused, not run again: no prompt and no tool call.
    if (ledger.completed(message.id)) throw new CallbackReplayed();
    // A same-generation warm resume can replay an approval on a fresh socket
    // before its resume RPC resolves. Retain the desktop id rather than asking
    // the user twice; a different generation never reaches this branch with a
    // closed predecessor because normal reattach drops its old callbacks.
    const replay = [...this.approvals.entries()].find(([, approval]) => approval.connection.closed && approval.fingerprint === fingerprint
      && approval.socket && engine?.socket && sameSocketIdentity(approval.socket, engine.socket));
    if (replay && engine?.shared) {
      const [id, approval] = replay;
      const uncertain = this.uncertainApprovals.has(id);
      approval.connection = connection; approval.id = message.id; ledger.track(message.id, id);
      // A normal pending prompt remains visible in the desktop, so a warm
      // replay only restores the callback routing. An answer that may have
      // been lost with the old socket has no pending UI any more: show the
      // SDK's genuine replay under the original desktop request id.
      if (uncertain) await this.emit({ ...message, id });
      return;
    }
    // Only unanswered callbacks count here; answered ones live in the ledger's own bounded history.
    if (this.approvals.size >= 256) throw new Error("Invalid or excessive pending Codex server requests");
    ledger.admit(message.id);
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const replayable = Boolean(engine?.socket && threadId);
    // Replayable callbacks (threaded approvals and dynamic tool calls) keep a protected slot until their turn ends, because an
    // answer lost with its socket must come back under its own desktop id. When every slot is taken the new callback is refused;
    // pushing an old one out could let its replay run twice.
    if (replayable && this.protectedCallbacks() >= PROTECTED_CALLBACKS) throw new CallbackHistoryFull();
    const id = `gateway-server-${++this.serverSequence}`;
    ledger.track(message.id, id);
    this.approvals.set(id, { connection, id: message.id, fingerprint, replayable,
      ...(engine?.socket ? { socket: engine.socket } : {}), ...(threadId ? { threadId } : {}) });
    await this.emit({ ...message, id });
  } else if (message.method === "serverRequest/resolved") {
    const original = params.requestId; const ledger = this.ledgers.get(connection);
    const pendingId = isId(original) ? ledger?.pendingId(original) : undefined;
    let id = isId(original) ? ledger?.resolve(original, pendingId !== undefined ? this.approvals.get(pendingId)?.fingerprint ?? "" : "") : undefined;
    // A protected answered callback outlives the ledger's bounded fingerprints; its slot is retired here, once, by connection and id.
    if (!id && isId(original)) for (const [key, approval] of this.uncertainApprovals) if (approval.connection === connection && approval.id === original) { id = key; break; }
    if (id) { this.approvals.delete(id); this.uncertainApprovals.delete(id); await this.emit({ ...message, params: { ...params, requestId: id } }); }
  // The engine's kind travels with its notification, so the router never has to read a provider id to place it.
  } else await this.emit(message, engine ? "gateway" : connection === this.native ? "native" : undefined);
}
/** Threaded callbacks that are unanswered or answered-but-unconfirmed: each holds one protected slot until its turn ends or it resolves. */
export function protectedCallbacks(this: AppServerBackends): number {
  let count = this.uncertainApprovals.size;
  for (const [id, approval] of this.approvals) if (approval.replayable && !this.uncertainApprovals.has(id)) count++;
  return count;
}
export function reply(this: AppServerBackends, message: Message): boolean {
  if (typeof message.id !== "string") return false;
  const approval = this.approvals.get(message.id); if (!approval || approval.connection.closed) return false;
  this.approvals.delete(message.id); this.uncertainApprovals.delete(message.id);
  this.ledgers.get(approval.connection)?.complete(approval.id, message.id, approval.fingerprint);
  // An answer that dies with its socket must be routed again on a warm resume, under the same desktop id, never as a new callback.
  // Admission reserved this slot (see protectedCallbacks), so nothing is ever pushed out to make room for it.
  if (approval.replayable) this.uncertainApprovals.set(message.id, approval);
  approval.connection.send({ ...message, id: approval.id }); return true;
}
