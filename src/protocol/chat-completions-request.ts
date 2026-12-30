import { ProviderError } from "../providers/provider.js";
import { inlineImage } from "./images.js";
import type { ResponsesContentPart, ResponsesFunctionTool, ResponsesInputItem, ResponsesRequest } from "./types.js";

/**
 * Converts the supported OpenAI Chat Completions subset into the gateway's Responses request. Anything it cannot carry
 * faithfully is refused by name (top-level fields only); reasoning text from a client is never turned into message text.
 */
type Data = Record<string, unknown>;
const fieldName = /^[a-z_]{1,64}$/;
const efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const roles = ["system", "developer", "user", "assistant", "tool"];
/** Top-level fields that are accepted: forwarded, validated, or dropped as neutral. Anything else is refused. */
const accepted = new Set(["model", "messages", "stream", "stream_options", "tools", "tool_choice", "parallel_tool_calls", "max_completion_tokens", "max_tokens",
  "temperature", "top_p", "stop", "reasoning_effort", "response_format", "n", "logprobs", "top_logprobs", "frequency_penalty", "presence_penalty", "logit_bias",
  "user", "metadata", "store", "seed", "verbosity", "safety_identifier", "prompt_cache_key", "prompt_cache_retention", "service_tier", "modalities"]);
/** Assistant-only history fields the gateway accepts and ignores: readable or opaque reasoning never becomes message text. */
const reasoningHistory = ["reasoning_content", "reasoning", "reasoning_details", "annotations"];

function invalid(field?: string): never {
  const named = field !== undefined && fieldName.test(field);
  throw new ProviderError("invalid_request", named ? `Chat Completions field "${field}" is invalid or unsupported` : "Chat Completions request contains invalid or unsupported data", 400);
}
const object = (value: unknown, field?: string): Data => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : invalid(field);
const textOf = (value: unknown): string => typeof value === "string" ? value : invalid();
const nonempty = (value: unknown): string => {
  const result = textOf(value); if (!result.trim() || result.length > 1024 || result.includes("\0")) invalid(); return result;
};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : invalid();
/** Null and absent mean the same for every optional field. */
const present = (value: Data): Data => Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined));
function only(value: Data, allowed: readonly string[]): void { for (const key of Object.keys(value)) if (!allowed.includes(key)) invalid(); }
/** Caching hints some harnesses add for Claude models. They carry no content, and every route decides its own caching. */
const hints = ["cache_control"];
function required(value: unknown): unknown { return value === undefined ? invalid() : value; }

/** Text parts only, as system and developer messages carry them. A plain string is one text part. */
function textParts(content: unknown): ResponsesContentPart[] {
  if (typeof content === "string") return [{ type: "input_text", text: content }];
  return list(content).map(item => {
    const part = present(object(item));
    if (part.type !== "text") invalid();
    only(part, ["type", "text", ...hints]);
    return { type: "input_text", text: textOf(part.text) };
  });
}

function image(part: Data): ResponsesContentPart {
  only(part, ["type", "image_url", ...hints]);
  const source = present(object(part.image_url)); only(source, ["url", "detail"]);
  const url = textOf(source.url);
  if (!url.startsWith("data:")) throw new ProviderError("invalid_request", "Chat Completions images must be inline base64 data URIs; remote URLs are not fetched", 400);
  let converted: ReturnType<typeof inlineImage>;
  try { converted = inlineImage(url, source.detail === undefined ? undefined : textOf(source.detail)); } catch { invalid(); }
  return { type: "input_image", image_url: `data:${converted.mediaType};base64,${converted.data}`, ...(converted.detail ? { detail: converted.detail } : {}) };
}

/** Text and inline images, as user messages and tool results carry them. */
function userParts(content: unknown): ResponsesContentPart[] {
  if (typeof content === "string") return [{ type: "input_text", text: content }];
  const items = list(content); if (!items.length) invalid();
  return items.map(item => {
    const part = present(object(item));
    if (part.type === "image_url") return image(part);
    if (part.type !== "text") invalid();
    only(part, ["type", "text", ...hints]);
    return { type: "input_text", text: textOf(part.text) };
  });
}

/** Assistant text and refusal parts, both as output text. Refusals stay visible as text; they are never dropped. */
function assistantParts(content: unknown): ResponsesContentPart[] {
  if (typeof content === "string") return content ? [{ type: "output_text", text: content }] : [];
  return list(content).map(item => {
    const part = present(object(item));
    if (part.type === "refusal") { only(part, ["type", "refusal"]); return { type: "output_text", text: textOf(part.refusal) }; }
    if (part.type !== "text") invalid();
    only(part, ["type", "text", ...hints]);
    return { type: "output_text", text: textOf(part.text) };
  });
}

type Call = { id: string; name: string; arguments: string };
function toolCalls(value: unknown): Call[] {
  return list(value).map(item => {
    const call = present(object(item)); only(call, ["id", "type", "function"]);
    if (call.type !== undefined && call.type !== "function") invalid();
    const fn = present(object(call.function)); only(fn, ["name", "arguments"]);
    const args = fn.arguments === undefined ? "" : textOf(fn.arguments);
    // An empty argument string is what a tool with no parameters sends; it is the same call as an empty object.
    return { id: nonempty(call.id), name: nonempty(fn.name), arguments: args.trim() ? args : "{}" };
  });
}

type Replay = { items: ResponsesInputItem[]; names: Map<string, string>; answered: Set<string> };
function replayMessage(source: unknown, replay: Replay): void {
  const message = present(object(source));
  const role = message.role;
  if (typeof role !== "string" || !roles.includes(role)) invalid();
  only(message, ["role", "content", "name", "tool_calls", "tool_call_id", ...reasoningHistory, "audio", "function_call", ...hints]);
  if (message.name !== undefined && typeof message.name !== "string") invalid();
  if (message.audio !== undefined || message.function_call !== undefined) invalid();
  if (role !== "assistant" && (message.tool_calls !== undefined || reasoningHistory.some(key => message[key] !== undefined))) invalid();
  if (role !== "tool" && message.tool_call_id !== undefined) invalid();
  if (role === "system" || role === "developer") { replay.items.push({ type: "message", role, content: textParts(required(message.content)) }); return; }
  if (role === "user") { replay.items.push({ type: "message", role: "user", content: userParts(required(message.content)) }); return; }
  if (role === "tool") {
    const id = nonempty(message.tool_call_id);
    if (!replay.names.has(id) || replay.answered.has(id)) invalid();
    replay.answered.add(id);
    const output = typeof message.content === "string" ? message.content : userParts(required(message.content));
    replay.items.push({ type: "function_call_output", call_id: id, name: replay.names.get(id), output });
    return;
  }
  // Assistant: text (if any) keeps its place before the calls it precedes; empty content with calls is valid.
  const text = message.content === undefined ? [] : assistantParts(message.content);
  const calls = message.tool_calls === undefined ? [] : toolCalls(message.tool_calls);
  // A turn stopped before any output leaves an empty message in the client's history. It says nothing, so it is skipped:
  // refusing it would refuse every later turn of that chat.
  if (text.length) replay.items.push({ type: "message", role: "assistant", content: text });
  for (const call of calls) {
    if (replay.names.has(call.id)) invalid();
    replay.names.set(call.id, call.name);
    replay.items.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.arguments });
  }
}

function tools(value: unknown): ResponsesFunctionTool[] {
  const names = new Set<string>();
  return list(value).map(item => {
    const tool = present(object(item, "tools"));
    if (tool.type !== "function") invalid("tools");
    only(tool, ["type", "function", ...hints]);
    const fn = present(object(tool.function)); only(fn, ["name", "description", "parameters", "strict"]);
    const name = nonempty(fn.name); if (names.has(name)) invalid("tools"); names.add(name);
    if (fn.description !== undefined && typeof fn.description !== "string") invalid("tools");
    if (fn.parameters !== undefined) object(fn.parameters, "tools");
    // `strict` is accepted and not enforced, as the Responses ingress treats it.
    return { type: "function", name, ...(fn.description === undefined ? {} : { description: fn.description as string }), ...(fn.parameters === undefined ? {} : { parameters: fn.parameters as Data }) };
  });
}

function toolChoice(value: unknown, declared: Set<string>): ResponsesRequest["tool_choice"] {
  if (value === undefined) return undefined;
  if (value === "auto" || value === "none" || value === "required") return value;
  const choice = present(object(value, "tool_choice")); only(choice, ["type", "function"]);
  if (choice.type !== "function") invalid("tool_choice");
  const fn = present(object(choice.function, "tool_choice")); only(fn, ["name"]);
  const name = nonempty(fn.name); if (!declared.has(name)) invalid("tool_choice");
  return { type: "function", name };
}

const boundedNumber = (value: unknown, low: number, high: number, field: string): number | undefined =>
  value === undefined ? undefined : typeof value === "number" && Number.isFinite(value) && value >= low && value <= high ? value : invalid(field);
const positive = (value: unknown, field: string): number | undefined =>
  value === undefined ? undefined : Number.isInteger(value) && (value as number) > 0 ? value as number : invalid(field);

/** Neutral values of fields the gateway cannot change are accepted and dropped; any other value is refused by name. */
function neutral(request: Data): void {
  if (request.n !== undefined && request.n !== 1) invalid("n");
  if (request.logprobs !== undefined && request.logprobs !== false) invalid("logprobs");
  if (request.top_logprobs !== undefined && request.top_logprobs !== 0) invalid("top_logprobs");
  if (request.frequency_penalty !== undefined && request.frequency_penalty !== 0) invalid("frequency_penalty");
  if (request.presence_penalty !== undefined && request.presence_penalty !== 0) invalid("presence_penalty");
  if (request.logit_bias !== undefined && Object.keys(object(request.logit_bias, "logit_bias")).length) invalid("logit_bias");
  if (request.modalities !== undefined && list(request.modalities).some(mode => mode !== "text")) invalid("modalities");
  if (request.response_format !== undefined) {
    const format = object(request.response_format, "response_format");
    // Only plain text is the default; JSON modes need text.format, which no route carries yet.
    if (format.type !== "text" || Object.keys(format).length !== 1) invalid("response_format");
  }
  if (request.stream_options !== undefined) {
    const options = present(object(request.stream_options, "stream_options")); only(options, ["include_usage"]);
    if (options.include_usage !== undefined && typeof options.include_usage !== "boolean") invalid("stream_options");
  }
}

/** Whether a Chat Completions request asked for the usage chunk. The request has been validated by chatCompletionsToResponses. */
export function chatCompletionsIncludeUsage(value: unknown): boolean {
  const options = (value as { stream_options?: { include_usage?: unknown } | null } | null)?.stream_options;
  return options !== null && typeof options === "object" && options.include_usage === true;
}

export function chatCompletionsToResponses(value: unknown): ResponsesRequest {
  const request = present(object(value));
  for (const key of Object.keys(request)) if (!accepted.has(key)) invalid(key);
  neutral(request);
  if (typeof request.model !== "string" || !request.model.trim()) invalid("model");
  const model = nonempty(request.model);
  if (request.stream !== undefined && typeof request.stream !== "boolean") invalid("stream");
  if (request.parallel_tool_calls !== undefined && typeof request.parallel_tool_calls !== "boolean") invalid("parallel_tool_calls");
  if (request.prompt_cache_key !== undefined && (typeof request.prompt_cache_key !== "string" || !request.prompt_cache_key || request.prompt_cache_key.length > 256)) invalid("prompt_cache_key");
  if (request.service_tier !== undefined && (typeof request.service_tier !== "string" || !/^[a-z][a-z0-9_-]{0,127}$/.test(request.service_tier))) invalid("service_tier");
  if (request.reasoning_effort !== undefined && (typeof request.reasoning_effort !== "string" || !efforts.includes(request.reasoning_effort))) invalid("reasoning_effort");
  const maxCompletion = positive(request.max_completion_tokens, "max_completion_tokens");
  const maxTokens = positive(request.max_tokens, "max_tokens");
  const stopInput = request.stop === undefined ? undefined : typeof request.stop === "string" ? [request.stop] : request.stop;
  if (stopInput !== undefined && (!Array.isArray(stopInput) || stopInput.length > 4 || stopInput.some(item => typeof item !== "string" || !item))) invalid("stop");
  const stop = stopInput === undefined || !stopInput.length ? undefined : stopInput as string[];
  const catalog = request.tools === undefined ? [] : tools(request.tools);
  const declared = new Set(catalog.map(tool => tool.name));
  const choice = toolChoice(request.tool_choice, declared);
  const replay: Replay = { items: [], names: new Map(), answered: new Set() };
  if (request.messages === undefined) invalid("messages");
  const messages = list(request.messages); if (!messages.length) invalid("messages");
  for (const source of messages) replayMessage(source, replay);
  if (!replay.items.length) invalid("messages");
  for (const id of replay.names.keys()) if (!replay.answered.has(id)) invalid();
  const stream = request.stream as boolean | undefined;
  const maxOutput = maxCompletion ?? maxTokens;
  const temperature = boundedNumber(request.temperature, 0, 2, "temperature");
  const topP = boundedNumber(request.top_p, 0, 1, "top_p");
  return { model, input: replay.items,
    ...(maxOutput === undefined ? {} : { max_output_tokens: maxOutput }),
    ...(stream === undefined ? {} : { stream }),
    ...(catalog.length ? { tools: catalog } : {}),
    ...(choice === undefined ? {} : { tool_choice: choice }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { top_p: topP }),
    ...(request.parallel_tool_calls === undefined ? {} : { parallel_tool_calls: request.parallel_tool_calls }),
    ...(stop === undefined ? {} : { stop }),
    ...(request.reasoning_effort === undefined ? {} : { reasoning: { effort: request.reasoning_effort, summary: "auto" } }),
    ...(request.prompt_cache_key === undefined ? {} : { prompt_cache_key: request.prompt_cache_key }),
    ...(request.service_tier === undefined ? {} : { service_tier: request.service_tier }),
  };
}
