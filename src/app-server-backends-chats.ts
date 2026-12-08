import { object, type Message } from "./app-server-connection.js";
import { nativeId } from "./native-turns.js";
import { ChatIdentity, hasParent, threadFacts, type ChatKind } from "./chat-identity.js";
import type { RuntimeMetadataSource } from "./adapter-runtime-metadata.js";
import type { AppServerBackends } from "./app-server-backends.js";
import type { Engine } from "./app-server-backends-types.js";

/**
 * Chat classification and ownership checks for `AppServerBackends` routing.
 * Each function is the body of the `AppServerBackends` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

/** A chat's kind from the SDK's record of it, after one registry read. */
export async function classify(this: AppServerBackends, thread: unknown, threadId: string, method: string): Promise<ChatKind> {
  return (await this.verdict(thread, threadId, method)).kind;
}
export async function verdict(this: AppServerBackends, thread: unknown, threadId: string, method: string): Promise<ReturnType<ChatIdentity["classify"]>> {
  await this.identity.refresh();
  const facts = { ...threadFacts(thread), id: threadId };
  // Ancestors come from the native engine's saved records: every chat's rollout is in the shared home, gateway ones included.
  await this.identity.learnAncestors(facts, this.catalogs, async id => (await this.nativeRequest("thread/read", { threadId: id, includeTurns: false })).thread);
  return this.identity.classify(facts, this.catalogs, method);
}
/**
 * A gateway chat found only through its parent or its alias is written to the registry when it is routed, so it no longer
 * depends on its parent's record or its model: a sub-agent spawned while no desktop was connected, or a chat whose entry was
 * lost. A throwaway chat stays memory-only.
 */
export async function keep(this: AppServerBackends, thread: unknown, threadId: string, rule: string): Promise<void> {
  if ((rule !== "parent" && rule !== "alias") || object(thread).ephemeral === true || this.ephemeralThreads.has(threadId)) return;
  await this.identity.record(threadId, rule === "parent" ? "subagent" : "started");
}
/** The native engine's read of a chat, when its saved provider is native and the chat's classification agrees. */
export async function verifiedNative(this: AppServerBackends, method: string, params: Message): Promise<Message | undefined> {
  const result = await this.nativeRequest(method, params).catch(() => undefined);
  return result && nativeId(object(result.thread).modelProvider) && await this.classify(result.thread, String(params.threadId), method) === "native" ? result : undefined;
}
/**
 * Gateway executors carry native catalog rows for sub-agents. A typed native model is
 * therefore valid only when this executor's saved child metadata proves it is that
 * child's current row; aliases and arbitrary native rows stay fail-closed.
 */
export async function ownsSavedNativeChild(this: AppServerBackends, engine: Engine, threadId: string, model: string): Promise<boolean> {
  if (!this.catalog.isNative(model)) return false;
  const result = await engine.connection.request("thread/read", { threadId, includeTurns: false }).catch(() => undefined);
  const thread = object(result?.thread);
  // A shared rollout store can answer another child's row. The returned id and
  // this adapter's actual gateway classification are both part of ownership;
  // a parent-shaped native row by itself is never sufficient.
  return thread.id === threadId && thread.model === model && hasParent(thread) && this.isGatewayThread(thread);
}
export function runtimeMetadataSources(this: AppServerBackends): RuntimeMetadataSource[] {
  return this.engines.filter(engine => !engine.shared && !engine.connection.closed).map(engine => {
    const connection = engine.connection;
    return { connection, current: () => !this.closing && this.engines.includes(engine) && engine.connection === connection && !engine.shared && !connection.closed };
  });
}
