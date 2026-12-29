import type { ProviderKind } from "../config.js";
import { ProviderError } from "../providers/provider.js";
import type { ResponsesRequest } from "./types.js";

/** Routes that take a nonstandard service tier. Chat Completions shares this rule. */
export const serviceTierRoutes: readonly ProviderKind[] = ["claude-subscription", "codex-subscription", "responses-api", "copilot-subscription"];
/** Routes that cannot enforce disabled parallel tool use. Chat Completions shares this rule. */
export const noDisabledParallelRoutes: readonly ProviderKind[] = ["claude-subscription", "copilot-subscription"];

/** Apply only the explicitly documented Messages ingress compatibility rules. */
export function messagesProviderRequest(request: ResponsesRequest, kind: ProviderKind): ResponsesRequest {
  const result = { ...request };
  if (!serviceTierRoutes.includes(kind)
      && result.service_tier !== undefined && result.service_tier !== "default") {
    throw new ProviderError("invalid_request", "The selected provider does not support Messages service tiers", 400);
  }
  const subscription = ["codex-subscription", "claude-subscription", "copilot-subscription"].includes(kind);
  // Messages requires this field. Subscription harnesses own their generation
  // limit; the HTTP response advertises that limitation and never claims a cap.
  if (subscription) delete result.max_output_tokens;
  if (subscription && ["temperature", "top_p", "stop"].some(key => result[key] !== undefined)) {
    throw new ProviderError("invalid_request", "Subscription routes do not support Messages sampling options or stop sequences", 400);
  }
  if (["responses-api", "codex-subscription"].includes(kind) && result.stop !== undefined) {
    throw new ProviderError("invalid_request", "The selected Responses provider does not support stop sequences", 400);
  }
  if (noDisabledParallelRoutes.includes(kind) && result.parallel_tool_calls === false) {
    throw new ProviderError("invalid_request", "The selected subscription provider cannot enforce disabled parallel tool use", 400);
  }
  return result;
}
