import { ProjectTrustPolicy } from "./project-trust-policy.js";
import { object, type Message } from "./app-server-connection.js";
import { withStagedQueueInput } from "./queued-attachments.js";
import { nativeId } from "./native-turns.js";
import { AppServerChatList } from "./app-server-chat-list.js";
import type { AppServerBackends } from "./app-server-backends.js";
import type { RpcConnection } from "./app-server-backends-types.js";

/**
 * Requests sent to the native engine, and the native loaded-chat list, for `AppServerBackends`.
 * Each function is the body of the `AppServerBackends` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

export function trustedRequest(this: AppServerBackends, connection: RpcConnection, method: string, params: Message, send: () => Promise<Message>, defaultCwd?: string): Promise<Message> {
  if (this.config.trustAllProjects !== true) return send();
  let policy = this.projectTrust.get(connection);
  if (!policy) {
    policy = new ProjectTrustPolicy((method, params) => connection.request(method, params), defaultCwd);
    this.projectTrust.set(connection, policy);
  }
  return policy.request(method, params, send);
}
export async function nativeRequest(this: AppServerBackends, method: string, params: Message): Promise<Message> {
  const revision = this.nativeTurns.revision;
  // A service-owned SDK lacks the desktop app's file grants, so attachments are staged for it.
  const native = this.native;
  this.nativeInFlight++;
  const result = await this.trustedRequest(native, method, params, () => native.shared
    ? withStagedQueueInput(this.config.stateDirectory, method, params, staged => native.request(method, staged))
    : native.request(method, params), process.cwd()).finally(() => { this.nativeInFlight--; });
  this.identity.learnReply(method, result);
  if (["thread/unsubscribe", "thread/delete", "thread/archive"].includes(method) && nativeId(params.threadId)) {
    this.nativeTurns.delete(params.threadId); this.nativeTurns.revision++; this.nativeLoaded.delete(params.threadId);
  }
  if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
    const thread = object(result.thread);
    // Throwaway chats (composer predictions) are never resumed by the app, so a reconnect does not load them again.
    // The request's flag decides only for a new chat; a resume keeps the chat's own kind.
    const throwaway = thread.ephemeral === true || method !== "thread/resume" && params.ephemeral === true;
    if (nativeId(thread.id) && !throwaway && this.nativeLoaded.size < 512) this.nativeLoaded.add(thread.id);
  }
  if (["thread/read", "thread/resume"].includes(method)) {
    const thread = object(result.thread); const id = nativeId(thread.id) ? thread.id : params.threadId;
    const turns = Array.isArray(thread.turns) ? thread.turns.map(object).filter(turn => turn.status === "inProgress" && nativeId(turn.id)) : [];
    if (nativeId(id) && Array.isArray(thread.turns) && revision === this.nativeTurns.revision) {
      for (const value of thread.turns) {
        const turn = object(value);
        if (nativeId(turn.id) && ["completed", "failed", "interrupted"].includes(String(turn.status))) this.nativeTurns.rememberCompleted(JSON.stringify([id, turn.id]));
      }
      this.nativeTurns.delete(id);
      if (turns.length === 1) { if (!this.closing) this.nativeTurns.observe({ method: "turn/started", params: { threadId: id, turn: turns[0] } }); }
      else this.nativeTurns.revision++;
    }
  }
  return result;
}
export function nativeLoadedIds(this: AppServerBackends): Promise<Set<string> | undefined> {
  if (this.nativeLoadedFlight) return this.nativeLoadedFlight;
  const work = this.enumerateNativeLoadedIds().finally(() => { if (this.nativeLoadedFlight === work) this.nativeLoadedFlight = undefined; });
  this.nativeLoadedFlight = work; return work;
}
export async function enumerateNativeLoadedIds(this: AppServerBackends): Promise<Set<string> | undefined> {
  const ids = new Set<string>(); const cursors = new Set<string>(); let cursor: string | undefined;
  try {
    for (let page = 0; page < 4; page++) {
      const result = await this.nativeRequest("thread/loaded/list", { limit: 500, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(result.data) || result.data.some(id => typeof id !== "string")) return;
      for (const id of result.data) ids.add(id as string);
      if (result.nextCursor == null) return ids;
      if (typeof result.nextCursor !== "string" || !result.nextCursor || cursors.has(result.nextCursor)) return;
      cursor = result.nextCursor; cursors.add(cursor);
    }
  } catch { /* A native failure must not replace its already returned page. */ }
  return;
}
export async function loadedList(this: AppServerBackends, native: Message, params: Message): Promise<Message> {
  // The native request above is intentionally first: it preserves its validation
  // and error surface. Empty native lists need this small additional cursor check.
  if (params.cursor !== undefined && params.cursor !== null && !AppServerChatList.validCursor(params.cursor)) throw Object.assign(new Error(`invalid cursor: ${String(params.cursor)}`), { code: -32600 });
  let timer: NodeJS.Timeout | undefined;
  const nativeStatus = this.nativeStatus;
  const union = Promise.all([this.nativeLoadedIds(), this.chatList.loadedIds(), nativeStatus ? nativeStatus.loadedIds() : Promise.resolve([])]);
  const lists = await Promise.race([union, new Promise<[Set<string> | undefined, Set<string> | undefined, string[] | undefined]>(resolve => { timer = setTimeout(() => resolve([undefined, undefined, undefined]), 1900).unref(); })]);
  clearTimeout(timer);
  const [nativeIds, gatewayIds, peerIds] = lists;
  // No native-status bridge means no extra source. Once it exists, though,
  // undefined is an incomplete peer enumeration, not an empty successful one.
  if (!nativeIds || !gatewayIds || (nativeStatus && peerIds === undefined)) return native;
  const all = [...new Set([...nativeIds, ...gatewayIds, ...(peerIds ?? [])].map(id => AppServerChatList.validCursor(id) ? AppServerChatList.canonicalCursor(id) : id))].sort();
  const cursor = typeof params.cursor === "string" ? AppServerChatList.canonicalCursor(params.cursor) : undefined;
  let start = 0;
  if (cursor) { while (start < all.length && all[start] <= cursor) start++; }
  const requested = params.limit;
  const limit = typeof requested === "number" && Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : all.length;
  const data = all.slice(start, start + limit); const nextCursor = start + data.length < all.length ? data.at(-1) : null;
  return { ...native, data, nextCursor };
}
