import { accessToken, type AccessTokenOptions } from "./auth/chatgpt.js";
import { discoverClaudeModels } from "./providers/claude-models.js";
import { discoverCopilotModels } from "./providers/copilot-models.js";
import { tailnetFetch, type TailnetSeams } from "./tailnet.js";
import { apiCredential, bridgesToolSearch, capContextWindow, type GatewayConfig, type ProviderConfig, type ModelMetadata } from "./config.js";
import { publicServiceTierFields, readPublicServiceTierMetadata, readServiceTierMetadata } from "./model-service-tiers.js";
import { upstreamSlugField } from "./codex-native-rows.js";
import { tokenFamily, tokenizerFamilyField } from "./compaction-switch-guard.js";
import { pickerHidden, releasedAtMetadata } from "./model-auto-latest/metadata.js";
import { managedCatalog } from "./managed-routing-catalog.js";
import { modelDescription, modelLabel, pickerName } from "./model-label.js";

export { modelLabel };

/** The floor a row gets when no window is known; it is a placeholder, not a measured window. */
export const unknownContextWindow = 32768;
/** Aliases with a real window, so one that equals the placeholder is not mistaken for it. Published rows stay unchanged. */
export function knownContextWindows(config: GatewayConfig): Set<string> {
  return new Set([...config.providers.flatMap(provider => Object.keys(provider.models).filter(alias => provider.modelMetadata?.[alias]?.contextWindow)),
    ...Object.keys(config.managedRouting?.routes ?? {})]);
}

/** Honest startup metadata for Codex's native model picker and reasoning control. */
export function modelCatalog(config: GatewayConfig): { models: Array<Record<string, unknown>> } {
  const groups = new Map<string, number>();
  const models = config.providers.flatMap((provider, providerIndex) => Object.keys(provider.models).map((alias, modelIndex) => {
    groups.set(alias, providerIndex);
    const metadata = capContextWindow(provider.modelMetadata?.[alias]);
    const efforts = metadata?.reasoningEfforts || [];
    // The provider's own default (Claude: the CLI's per-model level); otherwise medium.
    const preferred = metadata?.defaultReasoningEffort && efforts.includes(metadata.defaultReasoningEffort) ? metadata.defaultReasoningEffort : "medium";
    // Codex 2 rows default to native Codex's truncation and usable window share.
    const codex = provider.type === "codex-subscription"; const truncation = metadata?.truncationPolicy;
    return {
      slug: alias, display_name: pickerName(provider.label || provider.id, metadata?.displayName ? modelLabel(metadata.displayName) : provider.models[alias]),
      // The provider's own description when its catalog gave one; otherwise the route it runs on.
      description: modelDescription(metadata?.description) ?? `${provider.type}; account route ${provider.id}`, priority: metadata?.priority ?? modelIndex,
      // The desktop adapter copies the native row for this slug; Codex ignores the extra key.
      ...(codex ? { [upstreamSlugField]: provider.models[alias] } : {}),
      // The tokenizer family of the upstream model, which the alias text may not show; the desktop adapter's switch guard
      // reads it (docs/app-server-compaction.md). Codex ignores the extra key.
      [tokenizerFamilyField]: tokenFamily(provider.models[alias]),
      // A superseded automatic model stays routable and in the full catalog, only marked `hide` for the picker.
      visibility: pickerHidden(metadata) ? "hide" : "list", supported_in_api: true, availability_nux: null, upgrade: null,
      // Fast is offered, never preselected: a provider's default tier (OpenAI marks some account models Fast by default)
      // would start new chats Fast without the user choosing it, so every gateway row defaults to Standard.
      ...publicServiceTierFields({ ...readServiceTierMetadata(metadata), defaultServiceTier: null }),
      supported_reasoning_levels: efforts.map(effort => ({ effort, description: `${effort} reasoning effort` })),
      default_reasoning_level: efforts.includes(preferred) ? preferred : efforts[0] || null,
      default_reasoning_summary: efforts.length ? "auto" : "none", supports_reasoning_summary_parameter: efforts.length > 0,
      shell_type: "unified_exec", apply_patch_tool_type: "freeform", tool_mode: "direct",
      // The SDK requires a string template; empty adds no gateway instructions.
      model_messages: { instructions_template: "" },
      include_skills_usage_instructions: true, include_plugin_usage_instructions: true, include_apps_usage_instructions: true,
      support_verbosity: false, default_verbosity: null,
      truncation_policy: truncation ? { mode: truncation.mode, limit: truncation.limit } : { mode: "tokens", limit: codex ? 10000 : 12000 },
      experimental_supported_tools: [], input_modalities: metadata?.inputModalities || ["text"],
      context_window: metadata?.contextWindow || unknownContextWindow, effective_context_window_percent: metadata?.effectiveContextWindowPercent ?? (codex ? 95 : 90),
      // Without its own maximum a row would inherit Codex's global cap (872K), which cuts Claude's 1M.
      max_context_window: metadata?.maxContextWindow ?? (metadata?.contextWindow || unknownContextWindow),
      ...(metadata?.autoCompactTokenLimit !== undefined ? { auto_compact_token_limit: metadata.autoCompactTokenLimit } : {}),
      // Off unless the route bridges it (`toolSearch: "bridge"`): the ChatGPT backend refuses a forwarded tool_search, so a
      // plain Codex 2 row and every other row must not make Codex add the tool. The desktop adapter turns it off again on a
      // bridged row whose native counterpart does not have search on. The hosted web_search tool is separate: no published
      // row carries a web_search_tool_type, because the desktop adapter is what enables it, by copying the native row's
      // field onto a Codex 2 row (and dropping it elsewhere).
      supports_search_tool: codex && bridgesToolSearch(provider), supports_experimental_context: false,
      // The strictest node_repl policy; the desktop adapter replaces it with the native rows' policy.
      node_repl_disabled: true, node_repl_auto_review_required: true,
      ...(metadata?.multiAgentVersion ? { multi_agent_version: metadata.multiAgentVersion } : {}),
      ...(metadata?.multiAgentReasoningEffort ? { multi_agent_reasoning_effort: metadata.multiAgentReasoningEffort } : {}),
      ...(metadata?.useResponsesLite ? { use_responses_lite: true } : {}),
      ...(metadata?.supportsReasoningEffortUpdates ? { supports_reasoning_effort_updates: true } : {}),
    };
  }));
  return { models: [...models.sort((a, b) => groups.get(a.slug)! - groups.get(b.slug)! || a.priority - b.priority || a.slug.localeCompare(b.slug)), ...managedCatalog(config)].map((model, priority) => ({ ...model, priority })) };
}

export interface DiscoveredModel { model: string; metadata: ModelMetadata }
/** `options.refresh: false` lets a Codex login serve discovery only while its access token is still valid. */
export async function discoverModels(provider: ProviderConfig, options: AccessTokenOptions & { tailnet?: TailnetSeams } = {}): Promise<DiscoveredModel[]> {
  if (provider.type === "claude-subscription") return discoverClaudeModels(provider);
  if (provider.type === "copilot-subscription") return discoverCopilotModels(provider);
  if (provider.type !== "codex-subscription" && provider.type !== "responses-api" && provider.type !== "chat-completions-api") throw new Error("This provider does not expose a verified model-discovery endpoint; declare its models explicitly");
  const token = provider.type === "codex-subscription" ? await accessToken(provider.credentialFile!, options) : await apiCredential(provider);
  if (!token) throw new Error("Provider requires login or an API credential");
  const base = provider.type === "codex-subscription" ? "https://api.openai.com/v1" : provider.baseUrl!.replace(/\/$/, "");
  const headers = { Authorization: `Bearer ${token}` }; const signal = AbortSignal.timeout(15000);
  // A tailnet provider's key may only go to a Tailscale address, here as on the inference path.
  const response = provider.tailnet ? await tailnetFetch(provider.id, options.tailnet)(`${base}/models`, { method: "GET", headers, signal }) : await fetch(`${base}/models`, { headers, redirect: "error", signal });
  if (!response.ok) throw new Error(`Model discovery returned HTTP ${response.status}`);
  const body = await response.json() as { models?: Array<Record<string, unknown>>; data?: Array<Record<string, unknown>> };
  const models = body.models || body.data;
  if (!Array.isArray(models)) throw new Error("Provider returned an invalid model catalog");
  return models.filter(model => !model.visibility || model.visibility === "list").map(model => {
    const id = model.slug || model.id;
    if (typeof id !== "string" || !id) throw new Error("Provider returned an invalid model ID");
    const levels = model.supported_reasoning_levels as Array<{ effort: string }> | undefined;
    // DeepSeek publishes its levels as `effort`, not as the Codex catalog's field.
    const effort = model.effort && typeof model.effort === "object" ? model.effort as { supported_levels?: unknown; default_level?: unknown } : undefined;
    const published = Array.isArray(effort?.supported_levels) && effort.supported_levels.every(level => typeof level === "string") ? effort.supported_levels as string[] : undefined;
    // The provider's default tier is validated, then not kept: Standard is the only default (see modelCatalog).
    const { defaultServiceTier: _providerDefault, ...tiers } = readPublicServiceTierMetadata(model);
    const description = modelDescription(model.description);
    return { model: id, metadata: {
      ...tiers,
      ...(typeof model.display_name === "string" ? { displayName: modelLabel(model.display_name) }
        : typeof model.name === "string" ? { displayName: modelLabel(model.name) } : {}),
      ...(description !== undefined ? { description } : {}),
      ...releasedAtMetadata(model),
      ...(typeof (model.context_window ?? model.max_model_len) === "number" ? { contextWindow: (model.context_window ?? model.max_model_len) as number } : {}),
      ...(typeof model.priority === "number" ? { priority: model.priority } : {}),
      ...(Array.isArray(levels) ? { reasoningEfforts: levels.map(level => level.effort) } : published ? { reasoningEfforts: published } : {}),
      ...(published && typeof effort?.default_level === "string" && published.includes(effort.default_level) ? { defaultReasoningEffort: effort.default_level } : {}),
      // Ultra's delegation comes from these catalog fields; the client runs it.
      ...(typeof model.multi_agent_version === "string" && /^v[0-9]{1,3}$/.test(model.multi_agent_version) ? { multiAgentVersion: model.multi_agent_version } : {}),
      ...(typeof model.use_responses_lite === "boolean" ? { useResponsesLite: model.use_responses_lite } : {}),
      ...(typeof model.supports_reasoning_effort_updates === "boolean" ? { supportsReasoningEffortUpdates: model.supports_reasoning_effort_updates } : {}),
      ...(typeof model.multi_agent_reasoning_effort === "string" && ["low", "medium", "high", "xhigh", "max"].includes(model.multi_agent_reasoning_effort) ? { multiAgentReasoningEffort: model.multi_agent_reasoning_effort } : {}),
      ...(Array.isArray(model.input_modalities) ? { inputModalities: ["text" as const, ...(model.input_modalities.includes("image") ? ["image" as const] : [])] } : {}),
      ...parityMetadata(model),
    } };
  });
}

const integerIn = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
/** Codex window and truncation fields, within the configuration bounds. comp_hash is never copied: gateway compaction rejects hashed rows. */
function parityMetadata(model: Record<string, unknown>): ModelMetadata {
  const policy = model.truncation_policy && typeof model.truncation_policy === "object" ? model.truncation_policy as Record<string, unknown> : {};
  const window = model.context_window ?? model.max_model_len;
  return {
    ...((policy.mode === "tokens" || policy.mode === "bytes") && integerIn(policy.limit, 1000, 1000000) ? { truncationPolicy: { mode: policy.mode, limit: policy.limit } } : {}),
    ...(integerIn(model.effective_context_window_percent, 50, 100) ? { effectiveContextWindowPercent: model.effective_context_window_percent } : {}),
    ...(integerIn(model.auto_compact_token_limit, 1024) ? { autoCompactTokenLimit: model.auto_compact_token_limit } : {}),
    ...(integerIn(model.max_context_window, Math.max(1024, typeof window === "number" ? window : 0)) ? { maxContextWindow: model.max_context_window } : {}),
  };
}

/** Retain public aliases so existing chats survive catalog refreshes. */
export function loadDiscoveredModels(provider: ProviderConfig, discovered: DiscoveredModel[]): void {
  const existing = new Map<string, string[]>();
  for (const [alias, model] of Object.entries(provider.models)) existing.set(model, [...(existing.get(model) || []), alias]);
  const entries = discovered.flatMap(entry => (existing.get(entry.model) || [`${provider.id}/${entry.model}`]).map(alias => ({
    alias, model: entry.model, metadata: capContextWindow({ ...provider.modelMetadata?.[alias], ...entry.metadata }),
  })));
  provider.models = Object.fromEntries(entries.map(entry => [entry.alias, entry.model]));
  provider.modelMetadata = Object.fromEntries(entries.map(entry => [entry.alias, entry.metadata]));
}
