import { capContextWindow, type GatewayConfig, type ModelMetadata } from "./config.js";
import { claudeDirectModelDetail, claudeDirectSurface } from "./claude-direct.js";

type Data = Record<string, unknown>;
type Routes = ReadonlyMap<string, { id: string }>;

/** The metadata a public alias publishes, read from the provider row that serves it. Managed aliases have none. */
function metadataOf(config: GatewayConfig): Map<string, ModelMetadata | undefined> {
  return new Map(config.providers.flatMap(provider => Object.keys(provider.models).map(alias => [alias, capContextWindow(provider.modelMetadata?.[alias])] as const)));
}

/**
 * One OpenAI model object. `created` is the vendor's release time in seconds, or 0 when the vendor did not publish one.
 * `context_length` appears only when the catalog knows the window; it is never a placeholder.
 */
function modelObject(metadata: ModelMetadata | undefined, alias: string, owner: string): Data {
  return { id: alias, object: "model", created: metadata?.releasedAt ?? 0, owned_by: owner,
    ...(metadata?.contextWindow ? { context_length: metadata.contextWindow } : {}) };
}

/** `GET /v1/models` for OpenAI clients: the same rows as before, plus `created` and `context_length`. Hidden picker aliases stay out. */
export function openAIModelList(config: GatewayConfig, routes: Routes, hidden: ReadonlySet<string>): Data {
  const metadata = metadataOf(config);
  return { object: "list", data: [...routes].filter(([alias]) => !hidden.has(alias)).map(([alias, route]) => modelObject(metadata.get(alias), alias, route.id)) };
}

/** An OpenAI model object for an alias the gateway routes. A hidden alias still resolves: the picker hides it, a named request routes to it. */
function openAIModelDetail(config: GatewayConfig, routes: Routes, alias: string): Data | undefined {
  const route = routes.get(alias);
  return route ? modelObject(metadataOf(config).get(alias), alias, route.id) : undefined;
}

/**
 * `GET /v1/models/{id}` without an Anthropic header. A Claude-safe row keeps the Anthropic object that Claude Desktop's
 * direct profile reads with a bearer token; every other ID is answered in the OpenAI shape. The ID may contain `/`, percent-encoded or not.
 */
export function modelById(config: GatewayConfig, routes: Routes, rawId: string): Data | undefined {
  let id: string | undefined;
  try { id = decodeURIComponent(rawId); } catch { /* A malformed ID names no model. */ }
  const claude = id && !id.includes("/") ? claudeDirectModelDetail(claudeDirectSurface(config), id) : undefined;
  return claude ?? (id === undefined ? undefined : openAIModelDetail(config, routes, id));
}
