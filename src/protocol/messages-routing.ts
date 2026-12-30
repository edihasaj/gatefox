import type { ProviderKind } from "../config.js";
import { refuse } from "./messages-refusal.js";
import type { ResponsesRequest } from "./types.js";

/** Routes that take a nonstandard service tier. Chat Completions shares this rule. */
export const serviceTierRoutes: readonly ProviderKind[] = ["claude-subscription", "codex-subscription", "responses-api", "copilot-subscription"];
/** Routes that cannot enforce disabled parallel tool use. Chat Completions shares this rule. */
export const noDisabledParallelRoutes: readonly ProviderKind[] = ["claude-subscription", "copilot-subscription"];

const routeNames: Record<ProviderKind, string> = {
  "claude-subscription": "Claude subscription", "codex-subscription": "Codex subscription", "copilot-subscription": "Copilot subscription", "grok-subscription": "Grok subscription",
  "gemini-subscription": "Gemini subscription", "responses-api": "Responses API", "anthropic-api": "Anthropic API", "chat-completions-api": "Chat Completions API",
};

/** Apply only the explicitly documented Messages ingress compatibility rules. */
export function messagesProviderRequest(request: ResponsesRequest, kind: ProviderKind): ResponsesRequest {
  const result = { ...request };
  if (!serviceTierRoutes.includes(kind)
      && result.service_tier !== undefined && result.service_tier !== "default") {
    refuse("service_tier", `${routeNames[kind]} routes do not support service tiers`);
  }
  const subscription = ["codex-subscription", "claude-subscription", "copilot-subscription"].includes(kind);
  // Messages requires this field. Subscription harnesses own their generation
  // limit; the HTTP response advertises that limitation and never claims a cap.
  if (subscription) delete result.max_output_tokens;
  for (const field of ["temperature", "top_p"]) if (subscription && result[field] !== undefined) refuse(field, `${routeNames[kind]} routes do not support sampling options`);
  if ((subscription || kind === "responses-api") && result.stop !== undefined) refuse("stop_sequences", `${routeNames[kind]} routes do not support stop sequences`);
  if (noDisabledParallelRoutes.includes(kind) && result.parallel_tool_calls === false) {
    refuse("tool_choice.disable_parallel_tool_use", `${routeNames[kind]} routes cannot enforce it`);
  }
  return result;
}
