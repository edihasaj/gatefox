import type { ResponsesInputItem, ResponsesRequest } from "../protocol/types.js";

type Item = Record<string, unknown>;

/** A DeepSeek reasoning item carries its text in `content`, not in `summary` or `encrypted_content`. */
function reasoningText(item: Item): string | undefined {
  if (!Array.isArray(item.content)) return;
  const parts: string[] = [];
  for (const part of item.content) {
    if (!part || typeof part !== "object" || Array.isArray(part)) return;
    const value = part as Item;
    if (value.type !== "reasoning_text" || typeof value.text !== "string") return;
    parts.push(value.text);
  }
  return parts.length ? parts.join("") : undefined;
}

/** Seal a completed reasoning item for the gateway: the text goes into `encrypted_content` (the server wraps it), never into raw `content`. */
export function sealDeepSeekReasoningItem(item: Item, hideSummary: boolean): Item {
  const text = reasoningText(item);
  if (text === undefined) return item;
  return {
    type: "reasoning",
    ...(typeof item.id === "string" && item.id ? { id: item.id } : {}),
    summary: hideSummary ? [] : [{ type: "summary_text", text }],
    encrypted_content: text,
  };
}

/**
 * Restore reasoning for a DeepSeek request. Only gateway-unsealed `encrypted_content` (the server
 * unwraps `gws1:` values for this route) becomes `reasoning_text`; anything else, including a seal
 * for another route, is dropped so foreign state never reaches DeepSeek.
 */
export function deepSeekReasoningInput(input: readonly ResponsesInputItem[]): ResponsesInputItem[] {
  return input.flatMap((item): ResponsesInputItem[] => {
    if (item.type !== "reasoning") return [item];
    const encrypted = (item as Item).encrypted_content;
    if (typeof encrypted === "string" && encrypted && !encrypted.startsWith("gws1:")) {
      return [{ type: "reasoning", content: [{ type: "reasoning_text", text: encrypted }] } as ResponsesInputItem];
    }
    return [];
  });
}

function isAssistantItem(item: Item): boolean {
  return item.type === "function_call" || item.type === "custom_tool_call" || item.type === "reasoning"
    || (item.type === "message" && item.role === "assistant");
}

/** True when a previous assistant turn (a consecutive run of assistant items) lacks reasoning content. */
export function deepSeekReasoningMiss(input: readonly unknown[], hasTools: boolean): boolean {
  if (!hasTools) return false;
  let inRun = false; let runHasReasoning = false; let missed = false;
  const close = () => { if (inRun && !runHasReasoning) missed = true; };
  for (const source of input) {
    const item = source as Item;
    if (!item || typeof item !== "object" || Array.isArray(item)) { close(); inRun = false; continue; }
    if (isAssistantItem(item)) {
      if (!inRun) { inRun = true; runHasReasoning = false; }
      if (item.type === "reasoning" && reasoningText(item) !== undefined) runHasReasoning = true;
    } else { close(); inRun = false; }
  }
  close();
  return missed;
}

/** Set effort to `none` when the request cannot replay reasoning; returns the (possibly new) request. */
export function deepSeekReasoningFallback(request: ResponsesRequest): ResponsesRequest {
  const input = Array.isArray(request.input) ? request.input : [];
  const hasTools = Array.isArray(request.tools) && request.tools.length > 0;
  if (!deepSeekReasoningMiss(input, hasTools)) return request;
  return { ...request, reasoning: { ...(request.reasoning as Item | undefined), effort: "none" } };
}
