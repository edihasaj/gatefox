import { gatewayProvider } from "./chat-identity.js";
import { configEffort, enumEffort, object, requestedEffort, requestedModel, tierSelection } from "./app-server-request-fields.js";
import { AppServerRoutingError } from "./app-server-routing-error.js";
import { dropUnsupportedTier, inheritedTier, type TierDrop } from "./app-server-tier-requests.js";
import { fitEffort, type ReasoningChoice } from "./resume-reasoning.js";
import { telemetry } from "./telemetry.js";
import { savedChatProvider } from "./executor-identity.js";
import type { AppServerRouter } from "./app-server-router.js";
import type { ObjectValue, ThreadRoute } from "./app-server-router-types.js";

/**
 * Request rewriting for `AppServerRouter`: the model, provider and reasoning a gateway chat's request is sent with.
 * Each function is the body of the `AppServerRouter` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

export function preferenceRequest(this: AppServerRouter, params: ObjectValue, model: string): ObjectValue {
  if (tierSelection(params) || this.preferences.model !== model || !Object.hasOwn(this.preferences, "service_tier")) return params;
  return { ...params, serviceTier: this.preferences.service_tier };
}
export function allowsSavedNativeChild(this: AppServerRouter, route: ThreadRoute, model: unknown): boolean {
  return typeof model === "string" && route.nativeChildModel === model;
}
/** Whether the SDK will skip its persisted-session restore for a resume. */
export function resumeOverride(this: AppServerRouter, params: ObjectValue): boolean {
  const config = object(params.config);
  return params.model !== undefined && params.model !== null
    || params.modelProvider !== undefined && params.modelProvider !== null
    || Object.hasOwn(config, "model") || Object.hasOwn(config, "model_reasoning_effort");
}
/**
 * A gateway-owned sub-agent may deliberately run a native catalog row. Its SDK
 * restore has the same gate as every other chat, but the gateway executor can
 * have different launch defaults. When the caller opens that gate without
 * selecting a different model or provider, repeat the child's own saved
 * identity and only recover reasoning we can actually observe.
 */
export async function nativeChildResume(this: AppServerRouter, params: ObjectValue, route: ThreadRoute): Promise<ObjectValue> {
  // The child's own settings are forwarded as the caller saved them. The gateway no longer forces
  // `web_search` off: the Codex 2 route forwards the hosted tool and every other route drops it.
  if (!this.resumeOverride(params)) return params;
  const model = route.nativeChildModel!;
  if (typeof params.modelProvider === "string" && typeof route.provider === "string" && params.modelProvider !== route.provider) {
    throw new AppServerRoutingError("This Codex version cannot change a loaded chat between native and gateway providers. Start a new chat with the selected model. Reset to default selects a model; it does not reload the model list. Your account and existing chat are unchanged.", -32002);
  }
  let forwarded: ObjectValue = params;
  // A null or absent typed model does not select a new child model. The config
  // remains untouched: the SDK receives the caller's explicit config as well.
  if (params.model === undefined || params.model === null) forwarded = { ...forwarded, model };
  // The executor launch provider is not the child's provider. Do not let an
  // otherwise harmless effort/config override turn this child into that default.
  if ((params.modelProvider === undefined || params.modelProvider === null) && typeof route.provider === "string") {
    forwarded = { ...forwarded, modelProvider: route.provider };
  }
  const config = object(params.config);
  if (!Object.hasOwn(config, "model_reasoning_effort") && requestedEffort(params) === undefined) {
    const restored = await this.reasoning.recover(String(params.threadId), model, () => this.threadSnapshot(String(params.threadId)));
    if (restored) {
      const nextConfig: ObjectValue = { ...config, model_reasoning_effort: restored.effort };
      if (!Object.hasOwn(config, "model_reasoning_summary") && params.summary === undefined && restored.summary) nextConfig.model_reasoning_summary = restored.summary;
      forwarded = { ...forwarded, config: nextConfig };
    }
  }
  return forwarded;
}
/**
 * `provider` is the provider id the request names: the gateway's own id asks for a new gateway chat, which the backends record
 * with the connection's identity, and a resumed chat names the id it was saved with.
 */
/**
 * Maps a retired `connection/model` alias to the alias that replaced it after the connection was
 * split or renamed (`claude/x` -> `claude-primary/x`). The `-primary` connection wins; otherwise the
 * single matching replacement does. An offered or unmatched alias is returned unchanged.
 */
export function currentAlias(this: AppServerRouter, model: string): string {
  if (this.aliases.has(model)) return model;
  const slash = model.indexOf("/");
  if (slash <= 0) return model;
  const connection = model.slice(0, slash), rest = model.slice(slash);
  const candidates = [...this.aliases].filter(alias => alias.startsWith(`${connection}-`) && alias.endsWith(rest) && alias.indexOf("/") === alias.length - rest.length);
  return candidates.find(alias => alias === `${connection}-primary${rest}`) ?? (candidates.length === 1 ? candidates[0] : model);
}
export function modelRequest(this: AppServerRouter, params: ObjectValue, model: string, _newChat = false, restored?: ReasoningChoice | null, provider = gatewayProvider): ObjectValue {
  const metadata = this.extraModels.find(entry => entry.slug === model);
  if (!metadata) throw new AppServerRoutingError("This model alias is no longer offered by the gateway; select a current gateway model");
  const levels = (metadata.supported_reasoning_levels as Array<{ effort: string }>).map(level => level.effort);
  const saved = this.preferences.model === model ? this.preferences.model_reasoning_effort : undefined;
  const effort = typeof saved === "string" && levels.includes(saved) ? saved : levels.includes("medium") ? "medium" : levels[0] || "none";
  // The saved new-chat tier was applied, then checked against this row, before this call. A row's declared default
  // tier is not applied: only the user's explicit choice or saved default selects Fast (docs/speed-controls.md).
  const selected = params;
  const summary = this.preferences.model === model && typeof this.preferences.model_reasoning_summary === "string" ? this.preferences.model_reasoning_summary : "auto";
  // A resumed chat keeps the reasoning settings saved with it; injecting a
  // default here would silently reset a Max chat to Medium on reload. A restored
  // choice is the chat's own setting, which the engine cannot recover on its own.
  const reasoning = restored === null ? {} : { model_reasoning_effort: restored?.effort ?? effort, model_reasoning_summary: restored?.summary ?? summary };
  // The caller's `web_search` config passes through untouched: Codex 2 rows offer hosted search and the gateway drops it elsewhere.
  return { ...selected, model, modelProvider: provider,
    config: { ...reasoning, ...object(params.config), model_catalog_json: this.catalogPath } };
}
export function assertSameProvider(this: AppServerRouter, route: ThreadRoute, model: unknown): void {
  if (typeof model === "string") model = this.currentAlias(model);
  if (typeof model !== "string") return;
  if ((route.kind === "gateway") !== this.aliases.has(model) && !this.allowsSavedNativeChild(route, model)) {
    throw new AppServerRoutingError("This Codex version cannot change a loaded chat between native and gateway providers. Start a new chat with the selected model. Reset to default selects a model; it does not reload the model list. Your account and existing chat are unchanged.", -32002);
  }
}
/**
 * ChatGPT 26.1120 builds a side chat from the parent's collaboration mode and from its whole configuration read,
 * and that read carries the default model this adapter's `config/read` answers. When nothing but that copied
 * `config.model` names a model, and it is the other kind than the parent, it is a default, not a selection:
 * dropping it lets the fork start as it would natively (a native parent runs the engine's configured default, a
 * gateway parent keeps its own model) instead of refusing the side chat. A typed or collaboration-mode model is
 * the caller's choice and is still checked unchanged.
 */
export function forkWithoutForeignDefault(this: AppServerRouter, route: ThreadRoute, params: ObjectValue): ObjectValue {
  const config = object(params.config);
  const selected = object(object(params.collaborationMode).settings).model;
  if ((selected !== undefined && selected !== null) || (params.model !== undefined && params.model !== null) || typeof config.model !== "string") return params;
  const model = this.currentAlias(config.model);
  if ((route.kind === "gateway") === this.aliases.has(model) || this.allowsSavedNativeChild(route, model)) return params;
  const { model: _copiedDefault, ...rest } = config;
  telemetry("fork_default_model_dropped", { parent: route.kind });
  return { ...params, config: rest };
}
/** A gateway chat's own reasoning, fitted to the model it resumes with; null keeps what is loaded. */
export async function restoredReasoning(this: AppServerRouter, threadId: string, model: string, method: string): Promise<ReasoningChoice | null> {
  const recovered = await this.reasoning.recover(threadId, model, () => this.threadSnapshot(threadId));
  if (!recovered) return null;
  const metadata = this.extraModels.find(entry => entry.slug === model);
  const levels = ((metadata?.supported_reasoning_levels ?? []) as Array<{ effort: string }>).map(level => level.effort);
  // A model with no reasoning control has nothing to restore to; an effort here would be a guess.
  if (!levels.length) return null;
  const fitted = fitEffort(recovered.effort, levels, typeof metadata?.default_reasoning_level === "string" ? metadata.default_reasoning_level : undefined);
  if (fitted.adjusted) telemetry("reasoning_effort_reset", { from: enumEffort(recovered.effort), to: enumEffort(fitted.effort), model, method });
  telemetry("reasoning_restored", { provider: "gateway", method, source: recovered.source, adjusted: fitted.adjusted });
  return { effort: fitted.effort, ...(recovered.summary ? { summary: recovered.summary } : {}) };
}
/** Provider-specific rewriting for a chat some SDK knows; the SDK still validates the result. */
export async function routedRequest(this: AppServerRouter, method: string, sent: ObjectValue, threadRoute: ThreadRoute, drops: TierDrop[]): Promise<ObjectValue> {
  // A side chat's copied configuration default is not a model change; only a fork can carry one.
  const params = method === "thread/fork" ? this.forkWithoutForeignDefault(threadRoute, sent) : sent;
  let forwarded = params;
  if (typeof params.threadId !== "string") return forwarded;
  const active = this.activeTurns.get(params.threadId);
  const route = method === "turn/settings/update" && active && active.turnId === params.turnId ? active.route : threadRoute;
  this.assertSameProvider(route, requestedModel(params));
  const sessionStart = method === "thread/resume" || method === "thread/fork";
  // Inside a running chat the SDK keeps the chat's chosen tier and leaves it off an outgoing request only
  // while the model lacks it, so the gateway neither clears nor injects a tier here. The SDK also accepts a
  // tier the model does not offer. Its per-turn field reads "priority", so the legacy "fast" alias is mapped.
  if (route.kind === "gateway" && params.serviceTierForTurn === "fast") forwarded = { ...params, serviceTierForTurn: "priority" };
  if (sessionStart && route.kind === "gateway") {
    // A route learned from a settings notification may not know the saved provider; the chat's record does, and a resume must name it.
    if (method === "thread/resume" && typeof route.provider !== "string") {
      const saved = object((await this.backend("thread/read", { threadId: params.threadId, includeTurns: false })).thread).modelProvider;
      if (typeof saved === "string") route.provider = saved;
    }
    // A chat saved under a retired alias (for example `claude/x` after the connection became
    // `claude-primary`) resumes on its current replacement instead of failing to open.
    if (typeof route.model === "string") route.model = this.currentAlias(route.model);
    const model = requestedModel(params) ?? route.model;
    const sameModel = model === route.model;
    // The desktop records sub-agents on native catalog rows. Their own saved metadata
    // proves the executor owns that row, but it is not a gateway alias. A clean resume
    // stays byte-for-byte; an SDK restore override must repeat only that child's state.
    if (this.allowsSavedNativeChild(route, model)) {
      return method === "thread/resume" ? this.nativeChildResume(forwarded, route) : forwarded;
    }
    if (typeof model !== "string" || !this.aliases.has(model)) throw new AppServerRoutingError("This gateway chat needs a currently configured model alias");
    const inherited = inheritedTier(this.extraModels, dropUnsupportedTier(this.extraModels, params, model, method, drops), route.serviceTier, model, method, drops);
    // A typed model override disables the engine's persisted-settings restore,
    // so the gateway supplies the chat's own reasoning for the model it keeps.
    let restored: ReasoningChoice | null | undefined = null;
    if (!sameModel) restored = undefined;
    else if (configEffort(params) === undefined) restored = await this.restoredReasoning(String(params.threadId), model, method);
    // A resume keeps the provider the chat was saved with, so it never rewrites the chat's record; a fork is a new chat.
    forwarded = this.modelRequest(inherited, model, false, restored, method === "thread/resume" ? savedChatProvider(route.provider) : gatewayProvider);
  }
  // A native chat's request reaches the SDK exactly as the caller sent it: the SDK restores the chat's own model,
  // provider and effort, and any model or effort key added here would count as an override and defeat that restore.
  return forwarded;
}
