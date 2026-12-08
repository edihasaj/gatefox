import type { NativePickerPreferences } from "./native-picker-preferences.js";
import { resolve } from "node:path";
import { modelCatalog } from "./catalog.js";
import { writePrivateJson, type GatewayConfig } from "./config.js";
import type { DesktopCatalog } from "./desktop-catalog.js";
import { mergeDesktopPreferences } from "./desktop-preferences.js";
import { gatewayUsage, mergeGatewayUsage } from "./provider-usage.js";
import { recordableTier } from "./app-server-tier-offers.js";
import { dropUnsupportedTier, recordTierDrops, type TierDrop } from "./app-server-tier-requests.js";
import { storableServiceTier, ThreadServiceTiers, type ThreadServiceTier } from "./thread-service-tiers.js";
import { ThreadReasoningStore, isModelName, isReasoningEffort, isReasoningSummary } from "./thread-reasoning.js";
import { ResumeReasoning, type ReasoningChoice, type ThreadReasonSnapshot } from "./resume-reasoning.js";
import { homedir } from "node:os";
import { nativeThreadAbsent } from "./native-thread-absence.js";
import type { ClassifyThread } from "./gateway-chat-classifier.js";
import { ChatIdentity, gatewayOwnProviders, gatewayProvider, hasParent, isGatewayProvider, noSlugs, threadFacts, type ChatKind, type EngineHint, type IdentityCatalogs } from "./chat-identity.js";
import { object, requestedEffort, requestedModel, savedTier, tierId, tierSelection } from "./app-server-request-fields.js";
import { gatewayModelList } from "./app-server-model-list.js";
import { AppServerRoutingError } from "./app-server-routing-error.js";
import { gatewayProviderIds, nativeIdentityProvider } from "./executor-identity.js";
import { translateGatewaySchedulerRoots } from "./app-server-scheduler-roots.js";
import { promoteModelSwitch } from "./app-server-step-promotion.js";
import { readPreferences, writeConfig, planPreferences, commitPreferences } from "./app-server-router-config.js";
import { preferenceRequest, allowsSavedNativeChild, resumeOverride, nativeChildResume, currentAlias, modelRequest, assertSameProvider, forkWithoutForeignDefault, restoredReasoning, routedRequest } from "./app-server-router-requests.js";
import type { ObjectValue, ThreadRoute } from "./app-server-router-types.js";

export { AppServerRoutingError };
/** One engine request. `hint` names the engine a thread/start is for; the backends never infer it from the provider id. */
export type BackendRequest = (method: string, params: ObjectValue, hint?: EngineHint) => Promise<ObjectValue>;
const createsThread = new Set(["thread/start", "thread/resume", "thread/fork"]);
// Throwaway prediction forks are tracked in this order-bounded set while they may still be routed.
const maxEphemeralThreads = 256;
// A fork pushed out of that set may still be subscribed and keep emitting; its id alone is kept longer.
const maxEvictedEphemeralIds = 4096;

/**
 * A prediction fork (the desktop's composer suggestions) starts from the loaded parent's
 * effective settings, and the SDK refuses it with any override, including a config key.
 * It therefore reaches the engine that owns the parent exactly as the desktop sent it.
 */
export const inheritsParentSettings = (method: string, params: ObjectValue): boolean =>
  method === "thread/fork" && params.experimentalPredictionMode === true;

/** Adds gateway routes without replacing the native engine's authentication or defaults. */
export class AppServerRouter {
  /** @internal */ readonly aliases: Set<string>;
  private readonly routes = new Map<string, ThreadRoute>();
  /** @internal */ readonly activeTurns = new Map<string, { turnId: string; route: ThreadRoute }>();
  private readonly threadTiers: ThreadServiceTiers;
  private readonly threadReasoning: ThreadReasoningStore;
  /** @internal */ readonly reasoning: ResumeReasoning;
  private readonly chatSnapshots = new Map<string, ThreadReasonSnapshot>();
  private readonly tierRecords = new Map<string, ThreadServiceTier | undefined>();
  private readonly settingsVersions = new Map<string, number>();
  private readonly ephemeralThreads = new Set<string>();
  private readonly evictedEphemeralIds = new Set<string>();
  /** @internal */ preferences: ObjectValue = {};
  /** @internal */ writes: Promise<unknown> = Promise.resolve();
  /** @internal */ readonly preferencesPath: string;
  readonly catalogPath: string;
  /** @internal */ extraModels: ObjectValue[];
  /** The picker allowlist and placement in force: the connect-time config, replaced only by a valid re-read. */
  private picker: NativePickerPreferences;
  private readonly identity: ChatIdentity;
  private readonly catalogs: IdentityCatalogs = { aliases: () => this.aliases, nativeSlugs: () => this.source?.nativeSlugs ?? noSlugs };
  /**
   * The native engine's default provider, read once per connection for chat lists and read again after a configuration write.
   * @internal
   */
  nativeDefault?: Promise<string>;
  /**
   * `identity` is the connection's, shared with its backends so both classify from one registry read and one set of seen chats.
   * The parameters `config`, `backend` and `nativeHome` are shared with the `app-server-router-*` modules that hold this class's
   * method bodies; they are not part of the adapter's API.
   * @internal
   */
  constructor(readonly config: GatewayConfig, readonly backend: BackendRequest, catalogPath?: string, private readonly source?: DesktopCatalog,
    readonly nativeHome = resolve(process.env.CODEX_HOME || homedir() + "/.codex"), identity?: ChatIdentity,
    /** Re-reads the native picker allowlist and placement on every `model/list`; without it the connect-time values stay. */
    private readonly pickerPreferences?: () => Promise<NativePickerPreferences>) {
    this.identity = identity ?? new ChatIdentity(config.stateDirectory, nativeHome);
    this.aliases = new Set(config.providers.flatMap(provider => Object.keys(provider.models)));
    this.extraModels = modelCatalog(config).models;
    this.picker = { nativeModelPicker: config.nativeModelPicker, nativeModelPickerPlacement: config.nativeModelPickerPlacement };
    this.preferencesPath = resolve(config.stateDirectory, "desktop-preferences.json");
    this.catalogPath = catalogPath || resolve(config.stateDirectory, "codex-models.json");
    this.threadTiers = new ThreadServiceTiers(config.stateDirectory, nativeHome);
    this.threadReasoning = new ThreadReasoningStore(config.stateDirectory, nativeHome);
    this.reasoning = new ResumeReasoning(this.threadReasoning, nativeHome);
  }
  async initialize(): Promise<void> {
    if (this.catalogPath === resolve(this.config.stateDirectory, "codex-models.json")) await writePrivateJson(this.catalogPath, modelCatalog(this.config));
    await this.readPreferences();
  }
  /** @internal */ readPreferences(): Promise<void> { return readPreferences.call(this); }
  /** @internal */ writeConfig(method: string, request: ObjectValue): Promise<ObjectValue> { return writeConfig.call(this, method, request); }
  /** @internal */ planPreferences(params: ObjectValue, edits: ObjectValue[]): ObjectValue { return planPreferences.call(this, params, edits); }
  /** @internal */ commitPreferences(preferences: ObjectValue, forwarded?: ObjectValue): Promise<ObjectValue> { return commitPreferences.call(this, preferences, forwarded); }
  /** @internal */ preferenceRequest(params: ObjectValue, model: string): ObjectValue { return preferenceRequest.call(this, params, model); }
  /** @internal */ allowsSavedNativeChild(route: ThreadRoute, model: unknown): boolean { return allowsSavedNativeChild.call(this, route, model); }
  /** @internal */ resumeOverride(params: ObjectValue): boolean { return resumeOverride.call(this, params); }
  /** @internal */ nativeChildResume(params: ObjectValue, route: ThreadRoute): Promise<ObjectValue> { return nativeChildResume.call(this, params, route); }
  /** @internal */ currentAlias(model: string): string { return currentAlias.call(this, model); }
  /** @internal */ modelRequest(params: ObjectValue, model: string, _newChat = false, restored?: ReasoningChoice | null, provider = gatewayProvider): ObjectValue { return modelRequest.call(this, params, model, _newChat, restored, provider); }
  /** @internal */ assertSameProvider(route: ThreadRoute, model: unknown): void { return assertSameProvider.call(this, route, model); }
  /** @internal */ forkWithoutForeignDefault(route: ThreadRoute, params: ObjectValue): ObjectValue { return forkWithoutForeignDefault.call(this, route, params); }
  /** @internal */ restoredReasoning(threadId: string, model: string, method: string): Promise<ReasoningChoice | null> { return restoredReasoning.call(this, threadId, model, method); }
  /** @internal */ routedRequest(method: string, sent: ObjectValue, threadRoute: ThreadRoute, drops: TierDrop[]): Promise<ObjectValue> { return routedRequest.call(this, method, sent, threadRoute, drops); }
  /**
   * `routed` is the kind of engine the request was sent to: the start hint, or the route of the chat it resumed or forked.
   * A reply the router did not route itself (a resume by path, a prediction fork of a chat it never saw) is classified.
   */
  private async remember(method: string, result: ObjectValue, params: ObjectValue, expected: ThreadServiceTier | undefined, requestStartedAtMs: number,
    inherited: boolean, routed: ChatKind | undefined): Promise<void> {
    const thread = object(result.thread);
    if (typeof thread.id !== "string") return;
    // A prediction fork is throwaway: only its in-memory route is kept, never a durable record.
    const ephemeral = inherited || thread.ephemeral === true || this.evictedEphemeralIds.has(thread.id);
    if (ephemeral) this.trackEphemeral(thread.id);
    // A fork belongs with the chat it came from, so its parent answers when the router has no route for that chat.
    const parent = method === "thread/fork" && typeof params.threadId === "string" ? { parentThreadId: params.threadId } : {};
    const kind = routed ?? await this.classify({ ...parent, ...threadFacts(thread, result), id: thread.id }, method);
    // Only a gateway chat's reasoning is ever read back; a native chat keeps its own in the SDK.
    if (!ephemeral && kind === "gateway") {
      const config = object(params.config);
      await this.recordReasoning(thread.id, { model: typeof result.model === "string" ? result.model : params.model,
        effort: result.reasoningEffort ?? config.model_reasoning_effort, summary: result.reasoningSummary ?? config.model_reasoning_summary }, requestStartedAtMs);
    }
    if (typeof result.modelProvider === "string") {
      const tier = Object.hasOwn(result, "serviceTier") ? result.serviceTier : tierSelection(params)?.value;
      const previous = this.routes.get(thread.id);
      const model = typeof result.model === "string" ? result.model : typeof thread.model === "string" ? thread.model : undefined;
      // A sub-agent may use a native catalog row inside its gateway executor. This fact is
      // authoritative only when the SDK's thread metadata records a parent; later resume
      // replies can omit source, so retain the already-proven row only when it still matches.
      const nativeChildModel = this.nativeChildModel(thread, kind, model) ?? (previous?.nativeChildModel === model ? model : undefined);
      const route: ThreadRoute = { kind, provider: result.modelProvider, ...(typeof result.model === "string" ? { model: result.model } : {}),
        ...(tier === null || (typeof tier === "string" && storableServiceTier(tierId(tier))) ? { serviceTier: tierId(tier) as string | null } : {}),
        ...(nativeChildModel ? { nativeChildModel } : {}) };
      this.routes.set(thread.id, route);
      // SDK snapshots are authoritative; requested values alone cannot establish durable settings.
      if (!ephemeral && route.kind === "gateway" && typeof route.model === "string" && (result.serviceTier === null || typeof result.serviceTier === "string")) {
        const record = { model: route.model, serviceTier: recordableTier(this.extraModels, route.model, savedTier(result.serviceTier)) };
        const against = thread.id === params.threadId ? expected ?? null : null;
        // The SDK accepted a tier the private store cannot hold, so the chat's tier is recorded as unknown. The route above already leaves it out.
        if (storableServiceTier(record.serviceTier)) await this.threadTiers.write(thread.id, record, against, requestStartedAtMs);
        else await this.threadTiers.markUnknown(thread.id, { model: route.model }, against, requestStartedAtMs);
        const current = await this.threadTiers.read(thread.id);
        this.tierRecords.set(thread.id, current);
        // No readable tier means a peer marked it unknown (a failed CAS), so the answer's tier must not be forwarded again.
        if (current) { route.model = current.model; route.serviceTier = current.serviceTier; }
        else delete route.serviceTier;
      }
    }
  }
  /** Classification after one registry read; the parent rule reads only chats this connection has seen. */
  private async classify(thread: ClassifyThread, method: string): Promise<ChatKind> {
    await this.identity.refresh();
    await this.identity.learnAncestors(thread, this.catalogs, async id => (await this.backend("thread/read", { threadId: id, includeTurns: false })).thread);
    return this.identity.classify(thread, this.catalogs, method).kind;
  }
  private async route(threadId: string, method: string): Promise<ThreadRoute | undefined> {
    let route = this.routes.get(threadId);
    if (!route) {
      let probe: ObjectValue;
      try { probe = await this.backend("thread/read", { threadId, includeTurns: false }); }
      catch (error) { if (nativeThreadAbsent(error, threadId)) return undefined; throw error; }
      const thread = object(probe.thread);
      if (typeof thread.modelProvider !== "string") throw new AppServerRoutingError("Cannot determine this chat's provider");
      // A retired alias is read as its replacement, so the chat is still classified as a gateway chat.
      if (typeof thread.model === "string") thread.model = this.currentAlias(thread.model);
      this.identity.learnReply("thread/read", probe);
      // The saved record decides, never the request: a native chat resumed with no model stays native.
      const kind = await this.classify({ ...threadFacts(thread), id: threadId }, method);
      const model = typeof thread.model === "string" ? thread.model : undefined;
      route = { kind, provider: thread.modelProvider, ...(model ? { model } : {}), ...(this.nativeChildModel(thread, kind, model) ? { nativeChildModel: model } : {}) };
      this.routes.set(threadId, route);
      this.chatSnapshots.set(threadId, { path: thread.path, effort: thread.reasoningEffort });
      // A forgotten throwaway fork can still be loaded in the engine; it must stay memory-only.
      if (thread.ephemeral === true || this.evictedEphemeralIds.has(threadId)) this.trackEphemeral(threadId);
    }
    if (route.kind === "gateway" && !this.ephemeralThreads.has(threadId)) {
      const current = await this.threadTiers.read(threadId);
      if (current && (!this.tierRecords.has(threadId) || JSON.stringify(current) !== JSON.stringify(this.tierRecords.get(threadId)))) {
        route.model = current.model; route.serviceTier = current.serviceTier;
      } else if (!current && this.tierRecords.get(threadId)) delete route.serviceTier;
      this.tierRecords.set(threadId, current);
    }
    return route;
  }
  private trackEphemeral(threadId: string): void {
    this.ephemeralThreads.delete(threadId); this.ephemeralThreads.add(threadId);
    while (this.ephemeralThreads.size > maxEphemeralThreads) {
      const oldest = this.ephemeralThreads.values().next().value as string;
      this.forgetEphemeral(oldest);
      // Only the id stays: the fork may still be subscribed, and its notifications must not reach disk.
      this.evictedEphemeralIds.delete(oldest); this.evictedEphemeralIds.add(oldest);
      while (this.evictedEphemeralIds.size > maxEvictedEphemeralIds) this.evictedEphemeralIds.delete(this.evictedEphemeralIds.values().next().value as string);
    }
  }
  private forgetEphemeral(threadId: string): void {
    this.ephemeralThreads.delete(threadId); this.routes.delete(threadId); this.tierRecords.delete(threadId);
    this.activeTurns.delete(threadId); this.settingsVersions.delete(threadId); this.chatSnapshots.delete(threadId);
  }
  /**
   * Engine kind and model for diagnostics; no settings or content. A gateway chat also says which provider id it was saved
   * with: `legacy` for the gateway's own id, `openai` for the native identity.
   */
  describeThread(threadId: string): { provider?: string; model?: string; identity?: string } {
    const route = this.routes.get(threadId);
    if (!route) return {};
    const identity = route.kind === "gateway" && typeof route.provider === "string" ? { identity: isGatewayProvider(route.provider) ? "legacy" : "openai" } : {};
    return { provider: route.kind, ...(typeof route.model === "string" ? { model: route.model } : {}), ...identity };
  }
  /** A notification's chat kind: the engine that sent it, else the chat's route, else its classification. */
  private async notifiedKind(threadId: string, settings: ObjectValue, engine?: ChatKind): Promise<ChatKind> {
    const route = this.routes.get(threadId);
    if (engine || route) return engine ?? route!.kind;
    return this.classify({ id: threadId, ...(typeof settings.modelProvider === "string" ? { modelProvider: settings.modelProvider } : {}),
      ...(typeof settings.model === "string" ? { model: settings.model } : {}) }, "thread/settings/updated");
  }
  /** The provider id a settings notification names, or the one the chat's route already holds. */
  private savedProvider(threadId: string, settings: ObjectValue): { provider?: string } {
    const provider = typeof settings.modelProvider === "string" ? settings.modelProvider : this.routes.get(threadId)?.provider;
    return typeof provider === "string" ? { provider } : {};
  }
  /**
   * Only applied thread settings are durable; active-turn settings remain connection-local. `engine` is the kind of engine
   * that emitted the message, so a gateway chat is recognized whatever provider id it carries.
   */
  async observeNotification(message: ObjectValue, engine?: ChatKind): Promise<void> {
    const params = object(message.params);
    if (message.method === "thread/started") this.identity.learn(threadFacts(params.thread));
    if (message.method === "thread/closed" && typeof params.threadId === "string" && this.ephemeralThreads.has(params.threadId)) this.forgetEphemeral(params.threadId);
    if (message.method === "thread/settings/updated" && typeof params.threadId === "string") {
      // The pinned SDK stamps the envelope before fan-out to clients on this host.
      const emittedAtMs = message.emittedAtMs;
      if (!Number.isSafeInteger(emittedAtMs) || Number(emittedAtMs) <= 0 || Number(emittedAtMs) > Date.now() + 1000) return;
      const settings = object(params.threadSettings);
      // Only settings on a gateway alias are kept: a resume or fork can restore no other model on a gateway chat.
      const servable = typeof settings.model === "string" && this.aliases.has(settings.model);
      if (this.ephemeralThreads.has(params.threadId)) {
        // A throwaway fork's applied settings stay in its route; nothing about it is recorded durably.
        this.settingsVersions.set(params.threadId, (this.settingsVersions.get(params.threadId) || 0) + 1);
        if (servable && typeof settings.model === "string" && (settings.serviceTier === null || typeof settings.serviceTier === "string") && await this.notifiedKind(params.threadId, settings, engine) === "gateway") {
          // Only a tier a later fork or resume can forward is kept; an odd one leaves the route without a tier, as for a durable chat.
          const tier = savedTier(settings.serviceTier);
          this.routes.set(params.threadId, { kind: "gateway", ...this.savedProvider(params.threadId, settings), model: settings.model, ...(storableServiceTier(tier) ? { serviceTier: tier } : {}) });
        }
        return;
      }
      // A fork the cap evicted has no route to update, and nothing about it may be recorded.
      if (this.evictedEphemeralIds.has(params.threadId)) return;
      const gateway = servable && await this.notifiedKind(params.threadId, settings, engine) === "gateway";
      if (gateway) await this.recordReasoning(params.threadId, { model: settings.model, effort: settings.effort, summary: settings.summary }, Number(emittedAtMs));
      if (!gateway || typeof settings.model !== "string" || (settings.serviceTier !== null && typeof settings.serviceTier !== "string")) return;
      const record = { model: settings.model, serviceTier: recordableTier(this.extraModels, settings.model, savedTier(settings.serviceTier)), emittedAtMs: Number(emittedAtMs) };
      this.settingsVersions.set(params.threadId, (this.settingsVersions.get(params.threadId) || 0) + 1);
      // Duplicate notifications from slower shared clients cannot replace newer settings.
      const storable = storableServiceTier(record.serviceTier);
      const applied = storable ? await this.threadTiers.write(params.threadId, record, this.tierRecords.get(params.threadId) ?? null)
        // A tier the private store cannot hold is recorded as unknown, so no session start forwards an older tier.
        : await this.threadTiers.markUnknown(params.threadId, { model: settings.model, emittedAtMs: record.emittedAtMs });
      const current = await this.threadTiers.read(params.threadId);
      const route = this.routes.get(params.threadId);
      if (current) this.routes.set(params.threadId, { kind: "gateway", ...this.savedProvider(params.threadId, settings), ...current });
      // No readable tier: unknown (this notification or a newer one from a peer), so the route must not keep an older tier.
      else if (route) { if (!storable && applied) route.model = settings.model; delete route.serviceTier; }
      this.tierRecords.set(params.threadId, current);
    }
    if (message.method === "turn/completed" && typeof params.threadId === "string" && this.activeTurns.get(params.threadId)?.turnId === object(params.turn).id) this.activeTurns.delete(params.threadId);
  }
  /**
   * A chat list that asks only for the native engine's default provider, by naming it or by naming none, also gets the chats
   * saved with the gateway's own id, so a client that lists the native identity (the phone, through the relay) sees every
   * gateway chat without any saved chat being rewritten. Every other list reaches the engine as it was sent: an empty list
   * already means every provider, a parent or ancestor filter lists every provider, and a chosen set of providers is the
   * caller's choice. The native default is read from the engine's configuration, `openai` when it names none, once per
   * connection and again after a configuration write.
   */
  private async listRequest(params: ObjectValue): Promise<ObjectValue> {
    const requested = params.modelProviders;
    const omitted = requested === undefined || requested === null;
    if (omitted && (typeof params.parentThreadId === "string" || typeof params.ancestorThreadId === "string")) return params;
    if (!omitted && (!Array.isArray(requested) || requested.length !== 1 || typeof requested[0] !== "string")) return params;
    const native = await (this.nativeDefault ??= this.backend("config/read", {}).then(result => {
      const configured = object(result.config).model_provider;
      return typeof configured === "string" && configured ? configured : nativeIdentityProvider;
    }, () => { this.nativeDefault = undefined; return nativeIdentityProvider; }));
    if (isGatewayProvider(native) || (!omitted && (requested as string[])[0] !== native)) return params;
    // Both gateway ids: chats saved before 1.8.0 are `subscription_gateway`, newer ones `gatefox`.
    return { ...params, modelProviders: [native, ...gatewayOwnProviders] };
  }
  /** A native row is servable by a gateway executor only for its own saved, parent-spawned child. */
  private nativeChildModel(thread: ObjectValue, kind: ChatKind, model: string | undefined): string | undefined {
    return kind === "gateway" && typeof model === "string" && this.source?.isNative(model) === true && hasParent(thread) ? model : undefined;
  }
  /** The chat read already needed for routing also carries its rollout path and effort. */
  /** @internal */ async threadSnapshot(threadId: string): Promise<ThreadReasonSnapshot> {
    const cached = this.chatSnapshots.get(threadId);
    if (cached) return cached;
    const thread = object((await this.backend("thread/read", { threadId, includeTurns: false })).thread);
    const snapshot: ThreadReasonSnapshot = { path: thread.path, effort: thread.reasoningEffort };
    this.chatSnapshots.set(threadId, snapshot);
    return snapshot;
  }
  /** Best effort: reasoning must never fail the chat operation that records it. */
  private async recordReasoning(threadId: string, value: { model: unknown; effort?: unknown; summary?: unknown }, atMs: number): Promise<void> {
    if (!isModelName(threadId) || !isModelName(value.model) || !Number.isSafeInteger(atMs) || atMs < 0) return;
    const effort = isReasoningEffort(value.effort) ? value.effort : null;
    const summary = isReasoningSummary(value.summary) ? value.summary : null;
    if (effort === null && summary === null) return;
    await this.threadReasoning.write(threadId, { model: value.model, effort, summary, atMs }).then(() => undefined, () => undefined);
  }
  async request(method: string, params: ObjectValue): Promise<ObjectValue> {
    // Neither gateway defaults nor the catalog apply to a fork that may carry no settings.
    const inherited = inheritsParentSettings(method, params);
    if (!inherited && ["model/list", "thread/start", "thread/resume", "thread/fork"].includes(method)) await this.readPreferences();
    if (this.source && !inherited && ["model/list", "thread/start", "thread/resume", "thread/fork", "turn/start", "thread/settings/update", "turn/settings/update"].includes(method)) {
      const requested = requestedModel(params) ?? (method === "thread/start" ? this.preferences.model : undefined);
      const strict = (typeof requested === "string" && !this.source.isNative(requested)) || isGatewayProvider(params.modelProvider) || (typeof params.threadId === "string" && this.routes.get(params.threadId)?.kind === "gateway");
      this.extraModels = (await this.source.refresh(strict, method === "thread/resume")).models;
      for (const model of this.extraModels) this.aliases.add(String(model.slug));
      if (typeof requested === "string" && !this.source.isNative(requested) && !this.aliases.has(requested)) throw new AppServerRoutingError("This model is absent from both the native and gateway catalogs; select an offered model");
    }
    if (method === "config/write") throw new AppServerRoutingError("Native Codex configuration is managed separately and cannot be changed by this adapter");
    if (method === "model/list") {
      // Only presentation is refreshed, after the gateway catalog and before composing the list. An unreadable or invalid file keeps the last valid values.
      if (this.pickerPreferences) {
        try { const next = await this.pickerPreferences(); this.picker = { nativeModelPicker: next.nativeModelPicker, nativeModelPickerPlacement: next.nativeModelPickerPlacement }; } catch { /* Keep the last valid preferences. */ }
      }
      return gatewayModelList(params, this.backend, this.aliases, this.extraModels, this.preferences.model, this.picker.nativeModelPicker, this.picker.nativeModelPickerPlacement);
    }
    if (method === "thread/list") return this.backend(method, await this.listRequest(params));
    if (method === "config/value/write" || method === "config/batchWrite") return this.writeConfig(method, params);
    let forwarded = params;
    const drops: TierDrop[] = [];
    // The kind of engine this request goes to, when the router decides it: a new chat's, or the routed chat's.
    let routed: ChatKind | undefined;
    if (method === "thread/start") {
      const model = requestedModel(params) ?? this.preferences.model;
      const alias = typeof model === "string" && this.aliases.has(model);
      // The saved new-chat default applies first, so a Fast default the row no longer offers starts Standard.
      if (alias) forwarded = this.modelRequest(dropUnsupportedTier(this.extraModels, this.preferenceRequest(params, model), model, method, drops), model, true);
      else if (typeof model === "string") forwarded = { ...this.preferenceRequest(params, model), model, config: { ...(typeof this.preferences.model_reasoning_effort === "string" && this.preferences.model === model ? { model_reasoning_effort: this.preferences.model_reasoning_effort } : {}), ...object(params.config) } };
      // A gateway alias, or a caller that names the gateway's own provider id, starts a gateway chat; "openai" never does.
      routed = alias || isGatewayProvider(params.modelProvider) ? "gateway" : "native";
    } else if (!inherited && ["thread/resume", "thread/fork", "turn/start", "thread/settings/update", "turn/settings/update"].includes(method) && typeof params.threadId === "string") {
      // No SDK knows this chat: forward the request unchanged so the SDK gives its own answer.
      const threadRoute = await this.route(params.threadId, method);
      if (threadRoute) forwarded = await this.routedRequest(method, params, threadRoute, drops);
      routed = threadRoute?.kind;
    } else if (inherited && typeof params.threadId === "string") routed = this.routes.get(params.threadId)?.kind;
    if (routed === "gateway") forwarded = translateGatewaySchedulerRoots(method, forwarded);
    // Settled before the engine call: a close or cap eviction during the call must not make the chat durable.
    const wasEphemeral = typeof params.threadId === "string" && this.ephemeralThreads.has(params.threadId);
    const expectedTier = typeof params.threadId === "string" ? this.tierRecords.get(params.threadId) : undefined;
    const settingsVersion = typeof params.threadId === "string" ? this.settingsVersions.get(params.threadId) || 0 : 0;
    const requestStartedAtMs = Date.now();
    const result = await this.backend(method, forwarded, method === "thread/start" ? { engine: routed! } : undefined);
    recordTierDrops(this.extraModels, drops, result);
    if (method === "account/rateLimits/read") {
      try { return mergeGatewayUsage(result, await gatewayUsage(this.config)); }
      catch { return result; }
    }
    if (createsThread.has(method)) {
      await this.remember(method, result, forwarded, expectedTier, requestStartedAtMs, inherited, routed);
      // A gateway chat is recorded with one of the ids a gateway executor serves; any other answer came from an engine that ignored the request.
      if (isGatewayProvider(forwarded.modelProvider) && !gatewayProviderIds.has(String(result.modelProvider))) throw new AppServerRoutingError("The native engine did not apply the requested gateway provider; start a new chat");
    }
    // An applied settings change or a turn that carries one is durable from this request on.
    if (typeof params.threadId === "string" && !wasEphemeral && this.routes.get(params.threadId)?.kind === "gateway" && (method === "turn/start" || (method === "thread/settings/update" && result.status === "applied"))) {
      await this.recordReasoning(params.threadId, { model: requestedModel(params) ?? this.routes.get(params.threadId)?.model, effort: requestedEffort(params), summary: params.summary }, requestStartedAtMs);
    }
    const selected = requestedModel(params);
    const settingsUnchanged = typeof params.threadId !== "string" || (this.settingsVersions.get(params.threadId) || 0) === settingsVersion;
    if (settingsUnchanged && method === "turn/start" && typeof selected === "string" && typeof params.threadId === "string") {
      const route = this.routes.get(params.threadId); if (route) route.model = selected;
    }
    // In-memory state follows what the SDK was actually sent, not what the caller asked for.
    const sentTier = tierSelection(forwarded);
    if (settingsUnchanged && method === "turn/start" && typeof params.threadId === "string") {
      const route = this.routes.get(params.threadId);
      if (route && sentTier && (sentTier.value === null || typeof sentTier.value === "string")) {
        const sent = tierId(sentTier.value);
        if (storableServiceTier(sent)) route.serviceTier = sent; else delete route.serviceTier;
      }
    }
    if (method === "turn/start" && typeof params.threadId === "string" && typeof object(result.turn).id === "string") {
      const route = this.routes.get(params.threadId);
      const turnId = String(object(result.turn).id);
      if (route && this.activeTurns.get(params.threadId)?.turnId !== turnId) this.activeTurns.set(params.threadId, { turnId, route: { ...route,
        ...(typeof forwarded.serviceTierForTurn === "string" ? { serviceTier: tierId(forwarded.serviceTierForTurn) as string } : {}) } });
    }
    if (method === "turn/settings/update" && result.status === "applied" && typeof params.threadId === "string" && typeof params.turnId === "string") {
      const active = this.activeTurns.get(params.threadId);
      const route = active?.turnId === params.turnId ? active.route : this.routes.get(params.threadId);
      if (route) this.activeTurns.set(params.threadId, { turnId: params.turnId, route: { ...route,
        ...(typeof selected === "string" ? { model: selected } : {}),
        ...(sentTier && (sentTier.value === null || typeof sentTier.value === "string") ? { serviceTier: tierId(sentTier.value) as string | null } : {}) } });
    }
    if (method === "thread/unsubscribe" && typeof params.threadId === "string" && this.ephemeralThreads.has(params.threadId)) this.forgetEphemeral(params.threadId);
    if (method === "thread/settings/update" && result.status === "applied" && typeof selected === "string" && typeof params.threadId === "string") await this.offerToActiveTurn(params.threadId, selected);
    if (method === "config/read") {
      await this.readPreferences();
      const { desktop, ...modelPreferences } = this.preferences;
      return { ...result, config: { ...mergeDesktopPreferences(object(result.config), object(desktop)), ...modelPreferences, model_catalog_json: this.catalogPath } };
    }
    return result;
  }
  /**
   * Opt-in: the picker changes a model only for the next turn. A running gateway turn on another model is offered the
   * change through the router's own `turn/settings/update`; any refusal keeps today's next-turn behaviour.
   */
  private async offerToActiveTurn(threadId: string, model: string): Promise<void> {
    if (this.config.midTurnModelSwitch !== true || this.ephemeralThreads.has(threadId) || !this.aliases.has(model)) return;
    const active = this.activeTurns.get(threadId);
    if (!active || active.route.kind !== "gateway" || active.route.model === model || this.routes.get(threadId)?.kind !== "gateway") return;
    await promoteModelSwitch(sent => this.request("turn/settings/update", sent), threadId, active.turnId, model);
  }
}
