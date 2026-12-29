import type { ProviderKind } from "../config.js";
import { ProviderError } from "../providers/provider.js";
import { noDisabledParallelRoutes, serviceTierRoutes } from "./messages-routing.js";
import type { ResponsesRequest } from "./types.js";

/**
 * Routes that cannot sample or enforce an output limit. Chat harnesses send temperature by default, so these routes drop
 * temperature and top_p and say so in a header, rather than failing the request. The output limit is provider-managed.
 */
const unsampledRoutes: readonly ProviderKind[] = ["codex-subscription", "claude-subscription", "copilot-subscription", "grok-subscription", "gemini-subscription"];
/** Routes whose transport honours stop sequences. Every other route refuses them, as Messages does. */
const stopRoutes: readonly ProviderKind[] = ["anthropic-api", "chat-completions-api"];

export interface ChatProviderRequest { request: ResponsesRequest; ignored: string[]; outputLimit: boolean }

/** Applies the Chat Completions compatibility rules for one route. Only the parameters named here are dropped; all else is refused or kept. */
export function chatProviderRequest(request: ResponsesRequest, kind: ProviderKind): ChatProviderRequest {
  const result: ResponsesRequest = { ...request };
  if (!serviceTierRoutes.includes(kind) && result.service_tier !== undefined && result.service_tier !== "default") {
    throw new ProviderError("invalid_request", "The selected provider does not support Chat Completions service tiers", 400);
  }
  const unsampled = unsampledRoutes.includes(kind);
  if (unsampled) delete result.max_output_tokens;
  const ignored = unsampled ? ["temperature", "top_p"].filter(key => result[key] !== undefined) : [];
  for (const key of ignored) delete result[key];
  if (result.stop !== undefined && !stopRoutes.includes(kind)) {
    throw new ProviderError("invalid_request", "The selected provider does not support stop sequences", 400);
  }
  if (noDisabledParallelRoutes.includes(kind) && result.parallel_tool_calls === false) {
    throw new ProviderError("invalid_request", "The selected subscription provider cannot enforce disabled parallel tool use", 400);
  }
  return { request: result, ignored, outputLimit: unsampled };
}
