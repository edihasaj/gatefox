import { ProviderError } from "../providers/provider.js";

/**
 * Refusals of a Messages request, written as the Anthropic API writes them: the field's path, then the reason. Claude Code reads some of
 * these texts and retries without the named field, so the opening words are part of the contract. A path holds field names and positions
 * only. A value the caller sent never appears, and a key that does not look like a field name is not repeated.
 */
type Data = Record<string, unknown>;
const fieldName = /^[a-z][a-z0-9_]{0,63}$/;
const extra = "Extra inputs are not permitted";

export function refuse(path: string, reason: string): never { throw new ProviderError("invalid_request", `${path}: ${reason}`, 400); }
export const at = (path: string, key: string | number): string => path ? `${path}.${key}` : String(key);

/** What to do instead, for the fields callers really send. */
const requestHints: Record<string, string> = {
  safeguards: "GateFox does not run Anthropic's server-side review; set CLAUDE_CODE_AUTO_MODE_SERVER=0 to review in the client",
  mcp_servers: "GateFox does not connect to MCP servers; let the client run them and send their tools",
  container: "GateFox routes have no Anthropic code execution container",
  top_k: "GateFox does not carry it to any route",
  speed: "Leave it out; GateFox takes the speed from service_tier",
};
const toolHints: Record<string, string> = {
  defer_loading: "GateFox does not support tool search; send every tool in full",
};
const outputHints: Record<string, string> = {
  format: "GateFox cannot enforce structured output on this endpoint; ask for the format in the prompt",
};
export const hints = { request: requestHints, tool: toolHints, output: outputHints };

/** Refuses the first field outside the supported ones, by name. */
export function only(value: Data, allowed: readonly string[], path: string, advice: Record<string, string> = {}): void {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    if (!fieldName.test(key)) refuse(path || "request", `${extra} (one field name is not valid)`);
    refuse(at(path, key), Object.hasOwn(advice, key) ? `${extra}. ${advice[key]}` : extra);
  }
}

/** Anthropic's own tools, by the part of their type before the date. Only these fixed names are ever repeated. */
const anthropicTools = ["web_search", "web_fetch", "code_execution", "computer", "text_editor", "bash", "memory", "tool_search_tool", "mcp_toolset", "advisor"];
export function refuseToolType(type: unknown, path: string): never {
  const known = typeof type === "string" ? anthropicTools.find(name => type === name || type.startsWith(`${name}_`)) : undefined;
  return refuse(at(path, "type"), known ? `Anthropic's built-in ${known} tool is not available through GateFox; declare a custom tool that the client runs` : "Only custom tools are supported");
}

const supportedContent = ["text", "image", "tool_use", "tool_result", "thinking", "redacted_thinking"];
const otherContent: Record<string, string> = {
  document: "Documents and PDFs are not supported; send their text or inline images",
  search_result: "Search result blocks are not supported; send their text",
  container_upload: "Uploaded files are not supported; send their text or inline images",
  server_tool_use: "Anthropic's built-in tools are not available through GateFox, so their history cannot be continued here; start a new conversation",
  web_search_tool_result: "Anthropic's built-in tools are not available through GateFox, so their history cannot be continued here; start a new conversation",
  tool_reference: "GateFox does not support tool search; send every tool in full",
  compaction: "Anthropic's server-side compaction is not supported; let the client compact the conversation",
};
export function refuseContentType(type: unknown, path: string, place: string): never {
  if (type === undefined) return refuse(at(path, "type"), "Field required");
  const known = typeof type === "string" ? type : "";
  return refuse(at(path, "type"), Object.hasOwn(otherContent, known) ? otherContent[known]
    : supportedContent.includes(known) ? `${known} is not allowed in ${place}` : "This content type is not supported");
}
