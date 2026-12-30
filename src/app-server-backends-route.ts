import { resolve } from "node:path";
import { object, type Message } from "./app-server-connection.js";
import { isReleaseSkew } from "./execution-host-engine.js";
import { homedir } from "node:os";
import { sendWithStrictFeatureRetry } from "./gateway-feature-retry.js";
import { trimGatewayFeatureRequest, trimmedGatewayFeatures } from "./gateway-feature-schema.js";
import { nativeThreadAbsent } from "./native-thread-absence.js";
import { withStagedQueueInput } from "./queued-attachments.js";
import { isGatewayProvider, legacyGatewayProvider, type EngineHint } from "./chat-identity.js";
import { NativeRuntimeStatus } from "./native-runtime-status.js";
import { AdapterRuntimeMetadata } from "./adapter-runtime-metadata.js";
import { requestedModel } from "./app-server-request-fields.js";
import type { AppServerBackends } from "./app-server-backends.js";
import type { Engine } from "./app-server-backends-types.js";

/**
 * The request router: which engine serves each desktop request, and the bookkeeping around the answer.
 * Each function is the body of the `AppServerBackends` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

export async function route(this: AppServerBackends, method: string, params: Message, hint?: EngineHint): Promise<Message> {
  if (method === "initialize") {
    const result = await this.native.request(method, params); this.initialized = params;
    if (!this.nativeStatus && !this.closing) {
      try {
        this.runtimeMetadata = new AdapterRuntimeMetadata(
          () => ({ connection: this.native, current: () => !this.closing && !this.native.closed }),
          () => this.runtimeMetadataSources(),
        );
        this.nativeStatus = new NativeRuntimeStatus({
          nativeHome: resolve(process.env.CODEX_HOME || homedir() + "/.codex"),
          // Supplemental snapshots must not reconcile the caller's turn table:
          // metadata-only SDK replies deliberately contain an empty turns list.
          // This deliberately bypasses nativeRequest(), which reconciles an
          // empty includeTurns:false reply with NativeTurnTracker.active.
          readOnlyNativeRequest: (read, input) => this.runtimeMetadata!.request(read, input),
          emitStatus: message => this.closing ? undefined : this.emit(message, "native"),
        });
        await this.nativeStatus.start();
      } catch { /* Supplemental status cannot stop the native connection. */ }
    }
    return result;
  }
  if (method === "thread/list") {
    const native = await this.nativeRequest(method, params);
    const local = this.nativeStatus ? await this.nativeStatus.hydrate(native) : native;
    return this.chatList.hydrate(local);
  }
  if (method === "thread/loaded/list") {
    const native = await this.nativeRequest(method, params);
    return this.loadedList(native, params);
  }
  // A live shared SDK is authoritative for active turns. Native disk metadata
  // may label that same gateway chat notLoaded or interrupted.
  if (method === "thread/read" && typeof params.threadId === "string" && !this.bindings.has(params.threadId)) {
    // While this adapter runs its own native engine because the host is down, a verified native chat never waits for that host.
    const early = this.nativeLease ? await this.verifiedNative(method, params) : undefined; if (early) return early;
    let owner: Engine | undefined;
    // An unavailable optional gateway execution host must not block an original
    // native chat. Only explicit non-gateway metadata permits this fallback.
    try { owner = await this.owner(params.threadId); }
    catch (error) { const result = await this.verifiedNative(method, params); if (result) return result; throw error; }
    if (owner) {
      try { const result = await owner.connection.request(method, params); this.identity.learnReply(method, result); return result; }
      finally { owner.requests--; }
    }
    return this.nativeRequest(method, params);
  }
  let engine: Engine | undefined; let reserved = false;
  if (method === "thread/start" && hint?.engine === "gateway") { engine = await this.gateway(); reserved = true; }
  else if (typeof params.threadId === "string") {
    engine = this.bindings.get(params.threadId);
    if (!engine && this.nativeLease && await this.verifiedNative("thread/read", { threadId: params.threadId, includeTurns: false })) return this.nativeRequest(method, params);
    if (!engine) {
      engine = await this.owner(params.threadId); reserved = !!engine;
      if (!engine) {
        const probe = await this.nativeRequest("thread/read", { threadId: params.threadId, includeTurns: false })
          .catch(error => { if (nativeThreadAbsent(error, String(params.threadId))) return undefined; throw error; });
        // The host's saved-thread store now serves several parents. Require the
        // exact requested row and let the gateway classifier validate its ancestry
        // before either the parent owner or a fresh generation can receive it.
        const found = probe && object(probe.thread).id === params.threadId && await this.verdict(probe.thread, params.threadId, method);
        if (found && found.kind === "gateway") {
          await this.keep(probe!.thread, params.threadId, found.rule);
          // Owner-mediated V2 resumes must stay with the loaded immediate parent's
          // SDK. Prefer that generation over the adapter's current catalog generation.
          const parent = method === "thread/resume" ? await this.parentOwner(probe!.thread) : undefined;
          if (parent) { engine = parent.engine; reserved = parent.reserved; }
          else { engine = await this.gateway(); reserved = true; }
        }
      }
    }
  }
  if (!engine) return this.nativeRequest(method, params);
  if (engine.connection.closed) {
    if (reserved) engine.requests--;
    const threadId = String(params.threadId);
    if (method === "thread/resume") { engine = await this.owner(threadId) || await this.gateway(); reserved = true; }
    else if (method === "thread/unsubscribe") {
      // A re-attach of this chat that is running now would load the chat again after a local answer and undo the unload:
      // wait for it, then unload the chat where it landed. Otherwise the chat is loaded nowhere this connection can reach,
      // and unloading it asks nothing of a host: answer the SDK's own "not loaded" here, with the chat's local records
      // cleared, instead of waking a generation just to unload it.
      const flight = this.reattacher.running(threadId);
      if (flight) await flight.catch(() => undefined);
      const moved = flight ? this.bindings.get(threadId) : undefined;
      if (moved && !moved.connection.closed) { engine = moved; reserved = false; }
      else {
        engine.threads.delete(threadId);
        if (this.bindings.get(threadId) === engine) this.bindings.delete(threadId);
        this.ephemeralThreads.delete(threadId); engine.compaction?.forget(threadId); this.loads.forget(threadId);
        return { status: "notLoaded" };
      }
    }
    else {
      // The chat's executor is gone (its host restarted, or it exited): load the chat again on a live one and then send the
      // request there, as the user would by resuming. A throwaway chat lived only in the engine that is gone.
      const lost = Object.assign(new Error(engine.shared ? "The gateway executor connection was lost; resume this chat to reconnect to its saved or running session." : "The gateway executor exited; resume this chat before continuing. Ephemeral chats must be started again."), { code: -32001 });
      if (this.closing || this.ephemeralThreads.has(threadId)) throw lost;
      // The host's release-skew message is the reason to show: the service runs another release than this app.
      try { await this.reattach(threadId, engine); } catch (error) { throw isReleaseSkew(error) ? error : lost; }
      engine = this.bindings.get(threadId);
      if (!engine) throw lost;
      reserved = false;
    }
  }
  if (!reserved) engine.requests++;
  const creating = method === "thread/start" || method === "thread/fork";
  if (creating) engine.creating = (engine.creating ?? 0) + 1;
  try {
    // The router asks for a new gateway chat with the gateway's own provider id; the chat is recorded with the identity the
    // engine was launched with. An engine this connection did not launch (a shared host's, found by its chat) may run an SDK
    // that cannot serve `openai`, so its new chats keep the legacy id. A resumed chat keeps the provider the router read
    // from its record, so no saved chat is ever rewritten.
    // An engine this connection did not launch may belong to an older release that only registers `subscription_gateway`,
    // so a new chat there keeps that id; engines this connection launched record new chats as `gatefox`.
    if (creating && isGatewayProvider(params.modelProvider)) {
      const provider = engine.provider ?? legacyGatewayProvider;
      if (provider !== params.modelProvider) params = { ...params, modelProvider: provider };
    }
    // Only gateway engines get here; native requests returned above and are forwarded untouched.
    params = trimmedGatewayFeatures("request", stats => trimGatewayFeatureRequest(method, params, stats));
    // The desktop SDK treats config.model as a model override too. Keep this
    // precedence aligned with the router before deciding whether a frozen
    // executor may serve a native child row.
    const model = requestedModel(params);
    const savedNativeChild = typeof params.threadId === "string" && typeof model === "string" && !engine.aliases.has(model)
      && await this.ownsSavedNativeChild(engine, params.threadId, model);
    if (typeof model === "string" && !engine.aliases.has(model) && !savedNativeChild) throw Object.assign(new Error("This loaded gateway chat uses an older catalog. Start a new chat to use a newly added model without interrupting it."), { code: -32001 });
    const compaction = await engine.compaction?.before(method, params);
    if (compaction?.intercepted) return compaction.result || {};
    const loaded = typeof params.threadId === "string" && engine.threads.has(params.threadId);
    const target = engine;
    const send = (sent: Message) => this.trustedRequest(target.connection, method, sent, () => target.shared
      ? withStagedQueueInput(this.config.stateDirectory, method, sent, staged => target.connection.request(method, staged))
      : target.connection.request(method, sent), target.shared ? target.defaultCwd : process.cwd());
    // Retry inside the request accounting and compaction hooks above and below, so each runs once.
    const sent = await sendWithStrictFeatureRetry(method, params, send);
    const result = sent.result; params = sent.params;
    this.identity.learnReply(method, result);
    // A throwaway chat has no compaction row, and a rollback must not write a reset row for it.
    if (!(typeof params.threadId === "string" && this.ephemeralThreads.has(params.threadId))) await engine.compaction?.after(method, params);
    if (["thread/start", "thread/resume", "thread/fork"].includes(method) && typeof object(result.thread).id === "string") {
      const id = String(object(result.thread).id); engine.threads.add(id); this.bindings.set(id, engine);
      const ephemeral = object(result.thread).ephemeral === true || (method === "thread/fork" && params.experimentalPredictionMode === true) || (method !== "thread/resume" && params.ephemeral === true);
      if (ephemeral) this.ephemeralThreads.add(id);
      if (method !== "thread/resume" || !loaded) engine.compaction?.remember(id, params);
      // A new gateway chat is in the registry before its reply reaches the client; a throwaway one, flagged here or by
      // the engine's own announcement, stays memory-only.
      if (!this.ephemeralThreads.has(id) && method !== "thread/resume") await this.identity.record(id, method === "thread/start" ? "start" : "fork");
      // A new chat must carry the provider it was asked for; any other answer comes from an executor that ignored the request.
      if (creating && typeof params.modelProvider === "string" && result.modelProvider !== params.modelProvider) {
        throw new Error("The gateway executor did not record this chat with the requested provider; start a new chat");
      }
      if (!this.ephemeralThreads.has(id)) this.loads.remember(id, params);
    }
    if (["thread/unsubscribe", "thread/delete", "thread/archive"].includes(method) && typeof params.threadId === "string") {
      engine.threads.delete(params.threadId); this.bindings.delete(params.threadId); this.ephemeralThreads.delete(params.threadId); engine.compaction?.forget(params.threadId);
      this.loads.forget(params.threadId);
    }
    return result;
  } finally { engine.requests--; if (creating) engine.creating!--; }
}
