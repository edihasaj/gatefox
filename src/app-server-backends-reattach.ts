import { object } from "./app-server-connection.js";
import { isReleaseSkew } from "./execution-host-engine.js";
import { ReattachError, isHostFailure, markHostFailure } from "./executor-reattach.js";
import { replayCompletedDisplayItems } from "./executor-display-replay.js";
import type { AppServerBackends } from "./app-server-backends.js";
import type { Engine, ActiveRecovery } from "./app-server-backends-types.js";

/**
 * Loading a chat again on a live executor after its own is gone, and recovering a turn after a shared socket closed.
 * Each function is the body of the `AppServerBackends` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

/**
 * Loads a chat whose gateway executor is gone onto a live one: the host is found again (a kick and its usual wait), the
 * generation that owns the chat or the current one is acquired, and the chat is resumed the way a desktop resume is:
 * with the load parameters the executor cannot restore from the chat's history, the SDK bringing back the model, the
 * provider id the chat is saved with and the approvals the chat last used. Nothing of a turn that died with the executor
 * is sent again. Requests that find the same chat's executor gone meanwhile share this one re-attach; the flight is
 * claimed before anything is awaited. The host's owner and generation rules still decide, so a chat never gets a second
 * writer.
 */
export async function reattach(this: AppServerBackends, threadId: string, closed: Engine, beforeResume?: (target: Engine) => void): Promise<void> {
  // Synchronous state only, and the flight check that follows is synchronous too: awaiting a host lookup here would let
  // a request that arrives mid-lookup miss the running flight and report a reason the host lookup has already changed.
  const host = this.nativeHost?.client ?? this.poolClient;
  const reason = closed.shared && host && !host.closed ? "generation_retired" : "engine_closed";
  await this.reattacher.join(threadId, reason, async () => {
    // Only a failed host lookup (finding the host, or asking it) is "host_unavailable" and arms the fail-fast window; a
    // gateway() that refused for its own reasons (catalog, generation limit, a changed provider) is the chat's own failure.
    let target: Engine;
    try { target = await this.owner(threadId).catch(markHostFailure) ?? await this.gateway(); target.requests--; beforeResume?.(target); }
    catch (error) { throw isReleaseSkew(error) ? error : new ReattachError(isHostFailure(error) ? "host_unavailable" : "resume_failed"); }
    try { await this.request("thread/resume", this.loads.resumeParams(threadId)); }
    catch { throw new ReattachError("resume_failed"); }
  });
}
/**
 * Rejoin a live shared executor after only this adapter's socket closed. The
 * desktop has not sent another request yet, so the turn state is read from the
 * owner before we decide whether it can remain active. A missing, changed or
 * unreadable turn is deliberately not guessed at.
 */
export async function recoverActiveTurn(this: AppServerBackends, threadId: string, turnId: string, closed: Engine): Promise<ActiveRecovery> {
  const key = `${threadId}\0${turnId}`;
  if (this.closing || this.ephemeralThreads.has(threadId) || this.bindings.get(threadId) !== closed) return "superseded";
  // A second loss of the same turn must not begin a retry storm, but it still
  // needs the normal reconnect error instead of silently clearing the turn.
  if (this.recoveringTurns.has(key)) return "failed";
  this.recoveringTurns.add(key);
  let expected: Engine | undefined;
  const failedOrSuperseded = (): ActiveRecovery => {
    const current = this.bindings.get(threadId);
    if (this.closing || !current) return "superseded";
    if (expected && current !== expected) return "superseded";
    if (!expected && current !== closed) return "superseded";
    if (current.active.get(threadId) !== undefined && current.active.get(threadId) !== turnId) return "superseded";
    return "failed";
  };
  try {
    await this.reattach(threadId, closed, target => { expected = target; });
    const rebound = this.bindings.get(threadId);
    if (this.closing) return "superseded";
    // `join` can attach us to a foreground reattach that already owned the
    // flight, so it never invokes this attempt's beforeResume hook. Its live
    // binding is still the authoritative target; a distinct target after our
    // own hook is an independent supersession.
    if (!rebound || expected && rebound !== expected || rebound.connection.closed) return failedOrSuperseded();
    expected ??= rebound;
    const page = await rebound.connection.request("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" }, 10_000);
    const turn = Array.isArray(page.data) ? page.data.map(object).find(value => value.id === turnId) : undefined;
    if (this.completedTurns.has(key)) return "recovered"; // A live terminal frame won the race; it already reached the desktop.
    if (!turn) return failedOrSuperseded();
    if (this.bindings.get(threadId) !== rebound || rebound.connection.closed || this.closing) return failedOrSuperseded();
  // Paginated histories retain exact item-completion timestamps. Replaying
  // only completed display items repairs text delivered during the socket gap;
  // unsupported legacy histories simply keep the normal resumed stream.
    const replayed = await replayCompletedDisplayItems(
      (method, params) => rebound.connection.request(method, params, 10_000), message => this.emit(message, "gateway"),
      () => !this.closing && this.bindings.get(threadId) === rebound, threadId, turnId, this.completedItems,
    );
    if (turn.status === "inProgress") {
      if (this.completedTurns.has(key)) return "recovered";
      if (this.closing || this.bindings.get(threadId) !== rebound) return "superseded";
      if (rebound.connection.closed || rebound.active.get(threadId) !== undefined && rebound.active.get(threadId) !== turnId) return failedOrSuperseded();
      rebound.active.set(threadId, turnId); return "recovered";
    }
    if (!["completed", "failed", "interrupted"].includes(String(turn.status)) || !replayed) return failedOrSuperseded();
  // The saved SDK turn is authoritative. Forwarding it uses the same active
  // table as a live notification, so a raced terminal frame is emitted once.
    await this.forward(rebound.connection, { method: "turn/completed", params: { threadId, turn } });
    return "recovered";
  } catch { return this.completedTurns.has(key) ? "recovered" : failedOrSuperseded(); }
}
