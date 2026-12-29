import type { ResponsesContentPart, ResponsesFunctionTool, ResponsesInputItem, ResponsesRequest } from "./types.js";
import { inlineImage } from "./images.js";
import { ResponsesTranslationError } from "./request.js";
import { at, hints, only, refuse, refuseContentType, refuseToolType } from "./messages-refusal.js";
import { messagesSessionId } from "./messages-session.js";

type Data = Record<string, unknown>;
const object = (value: unknown, path: string): Data => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : refuse(path, value === undefined ? "Field required" : "Input should be an object");
const list = (value: unknown, path: string): unknown[] => Array.isArray(value) ? value : refuse(path, value === undefined ? "Field required" : "Input should be a list");
const text = (value: unknown, path: string): string => typeof value === "string" ? value : refuse(path, value === undefined ? "Field required" : "Input should be a string");
const nonempty = (value: unknown, path: string): string => {
  const result = text(value, path);
  if (!result.trim() || result.length > 1024 || result.includes("\0")) refuse(path, "Input should be 1 to 1024 characters, not blank, and without NUL characters");
  return result;
};
const positiveInteger = (value: unknown, path: string): number => Number.isInteger(value) && Number(value) > 0 ? Number(value) : refuse(path, value === undefined ? "Field required" : "Input should be a positive integer");
const finiteProbability = (value: unknown, path: string): number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : refuse(path, "Input should be a number from 0 to 1");

function cacheControl(value: unknown, owner: string): void {
  if (value === undefined || value === null) return;
  const path = at(owner, "cache_control"); const control = object(value, path);
  if (control.type !== "ephemeral") refuse(at(path, "type"), "Input should be 'ephemeral'");
  if (control.ttl !== undefined && control.ttl !== "5m" && control.ttl !== "1h") refuse(at(path, "ttl"), "Input should be '5m' or '1h'");
  only(control, ["type", "ttl"], path);
}

function image(part: Data, path: string): ResponsesContentPart {
  only(part, ["type", "source", "cache_control"], path);
  const from = at(path, "source"); const source = object(part.source, from);
  if (source.type !== "base64") refuse(at(from, "type"), "Images must be inline base64; GateFox does not fetch URLs or uploaded files");
  only(source, ["type", "media_type", "data"], from);
  const encoded = `data:${text(source.media_type, at(from, "media_type"))};base64,${text(source.data, at(from, "data"))}`;
  let converted: ReturnType<typeof inlineImage>;
  try { converted = inlineImage(encoded); } catch (error) {
    if (!(error instanceof ResponsesTranslationError)) throw error;
    const message = `${from}: ${error.message}`;
    throw new ResponsesTranslationError(message, error.reason, undefined, message);
  }
  return { type: "input_image", image_url: `data:${converted.mediaType};base64,${converted.data}`, ...(converted.detail ? { detail: converted.detail } : {}) };
}

function textPart(part: Data, path: string, output = false): ResponsesContentPart {
  if (part.type !== "text") refuseContentType(part.type, path, "a system prompt");
  cacheControl(part.cache_control, path);
  if (part.citations !== undefined && (!Array.isArray(part.citations) || part.citations.length)) refuse(at(path, "citations"), "Citations are not supported; send the text without them");
  only(part, ["type", "text", "cache_control", "citations"], path);
  return { type: output ? "output_text" : "input_text", text: text(part.text, at(path, "text")) };
}

function resultContent(value: unknown, error: boolean, path: string): string | ResponsesContentPart[] {
  const prefix = "[Tool error] ";
  if (value === undefined) return error ? prefix : "";
  if (typeof value === "string") return error ? prefix + value : value;
  const content: ResponsesContentPart[] = error ? [{ type: "input_text", text: prefix }] : [];
  for (const [index, source] of list(value, path).entries()) {
    const here = at(path, index); const part = object(source, here);
    if (part.type === "text") content.push(textPart(part, here));
    else if (part.type === "image") { cacheControl(part.cache_control, here); content.push(image(part, here)); }
    else refuseContentType(part.type, here, "a tool result");
  }
  return content;
}

type Replay = { items: ResponsesInputItem[]; calls: Map<string, { name: string; path: string }>; results: Set<string> };
function messageContent(role: string, value: unknown, replay: Replay, path: string): void {
  const blocks = typeof value === "string" ? [{ type: "text", text: value }] : list(value, path);
  const normal: ResponsesContentPart[] = [];
  const flush = () => {
    if (normal.length) {
      replay.items.push({ type: "message", role: role as "system" | "user" | "assistant", content: normal.splice(0) });
    }
  };
  for (const [index, source] of blocks.entries()) {
    const here = typeof value === "string" ? path : at(path, index); const part = object(source, here);
    if (part.type === "text") { normal.push(textPart(part, here, role === "assistant")); continue; }
    if (part.type === "image" && role === "user") { cacheControl(part.cache_control, here); normal.push(image(part, here)); continue; }
    if (part.type === "tool_use" && role === "assistant") {
      flush(); cacheControl(part.cache_control, here);
      const id = nonempty(part.id, at(here, "id")); const name = nonempty(part.name, at(here, "name"));
      if (replay.calls.has(id)) refuse(at(here, "id"), "tool_use ids must be unique");
      const input = object(part.input, at(here, "input"));
      only(part, ["type", "id", "name", "input", "cache_control"], here);
      replay.calls.set(id, { name, path: here });
      replay.items.push({ type: "function_call", call_id: id, name, arguments: JSON.stringify(input) });
      continue;
    }
    if (part.type === "tool_result" && role === "user") {
      flush(); cacheControl(part.cache_control, here);
      const id = nonempty(part.tool_use_id, at(here, "tool_use_id"));
      const call = replay.calls.get(id);
      if (!call) return refuse(at(here, "tool_use_id"), "No earlier tool_use has this id");
      if (replay.results.has(id)) refuse(at(here, "tool_use_id"), "This tool_use already has a tool_result");
      if (part.is_error !== undefined && typeof part.is_error !== "boolean") refuse(at(here, "is_error"), "Input should be a boolean");
      only(part, ["type", "tool_use_id", "content", "is_error", "cache_control"], here);
      replay.results.add(id);
      replay.items.push({ type: "function_call_output", call_id: id, name: call.name, output: resultContent(part.content, part.is_error === true, at(here, "content")) });
      continue;
    }
    // A readable prior thought is semantic history; signatures and redactions are opaque state.
    if (part.type === "thinking" && role === "assistant") {
      flush(); const thinking = text(part.thinking, at(here, "thinking"));
      if (part.signature !== undefined) text(part.signature, at(here, "signature"));
      only(part, ["type", "thinking", "signature"], here);
      replay.items.push({ type: "reasoning", summary: thinking ? [{ type: "summary_text", text: thinking }] : [] });
      continue;
    }
    if (part.type === "redacted_thinking" && role === "assistant") {
      flush(); const data = text(part.data, at(here, "data"));
      only(part, ["type", "data"], here);
      // Never turn opaque native state into invented readable reasoning.
      replay.items.push({ type: "reasoning", encrypted_content: data, summary: [] });
      continue;
    }
    refuseContentType(part.type, here, role === "assistant" ? "an assistant message" : `a ${role} message`);
  }
  flush();
}

function system(value: unknown, replay: Replay): void {
  if (typeof value === "string") { replay.items.push({ type: "message", role: "system", content: [{ type: "input_text", text: value }] }); return; }
  // Keep every block separate: Claude's first attribution block has a distinct boundary.
  for (const [index, source] of list(value, "system").entries()) {
    const here = at("system", index); const content = textPart(object(source, here), here);
    replay.items.push({ type: "message", role: "system", content: [content] });
  }
}

function tools(value: unknown): ResponsesFunctionTool[] | undefined {
  if (value === undefined) return;
  const names = new Set<string>();
  return list(value, "tools").map((source, index) => {
    const here = at("tools", index); const tool = object(source, here);
    // The type comes first: a built-in tool also carries fields of its own, which would hide the real reason.
    if (tool.type !== undefined && tool.type !== null && tool.type !== "custom") refuseToolType(tool.type, here);
    cacheControl(tool.cache_control, here);
    only(tool, ["type", "name", "description", "input_schema", "cache_control"], here, hints.tool);
    const name = nonempty(tool.name, at(here, "name"));
    if (names.has(name)) refuse(at(here, "name"), "Tool names must be unique"); names.add(name);
    if (tool.description !== undefined) text(tool.description, at(here, "description"));
    const parameters = object(tool.input_schema, at(here, "input_schema"));
    return { type: "function", name, ...(tool.description === undefined ? {} : { description: tool.description as string }), parameters };
  });
}

function outputEffort(value: unknown, path: string): string | undefined {
  if (value === undefined) return;
  const config = object(value, path);
  only(config, ["effort"], path, hints.output);
  if (config.effort === undefined) return;
  if (typeof config.effort !== "string" || !["low", "medium", "high", "xhigh", "max"].includes(config.effort)) return refuse(at(path, "effort"), "Input should be 'low', 'medium', 'high', 'xhigh' or 'max'");
  return config.effort;
}

function controls(value: Data, catalog: Set<string>, effort: string | undefined): Pick<ResponsesRequest, "tool_choice"> & Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (value.service_tier !== undefined) {
    if (typeof value.service_tier !== "string" || !/^[a-z][a-z0-9_-]{0,127}$/.test(value.service_tier)) refuse("service_tier", "Input should be a lowercase service tier name");
    result.service_tier = value.service_tier;
  }
  if (value.temperature !== undefined) result.temperature = finiteProbability(value.temperature, "temperature");
  if (value.top_p !== undefined) result.top_p = finiteProbability(value.top_p, "top_p");
  if (value.stop_sequences !== undefined) {
    const stops = list(value.stop_sequences, "stop_sequences");
    if (stops.some(entry => typeof entry !== "string" || !entry)) refuse("stop_sequences", "Each stop sequence should be a non-empty string");
    if (stops.length) result.stop = stops;
  }
  if (value.tool_choice !== undefined && value.tool_choice !== null) {
    const choice = object(value.tool_choice, "tool_choice");
    if (choice.type === "auto" || choice.type === "none" || choice.type === "any") {
      only(choice, ["type", "disable_parallel_tool_use"], "tool_choice");
      result.tool_choice = choice.type === "any" ? "required" : choice.type;
    } else if (choice.type === "tool") {
      only(choice, ["type", "name", "disable_parallel_tool_use"], "tool_choice");
      const name = nonempty(choice.name, "tool_choice.name");
      if (!catalog.has(name)) refuse("tool_choice.name", "This tool is not declared in tools");
      result.tool_choice = { type: "function", name };
    } else refuse("tool_choice.type", "Input should be 'auto', 'any', 'tool' or 'none'");
    if (choice.disable_parallel_tool_use !== undefined) {
      if (typeof choice.disable_parallel_tool_use !== "boolean") refuse("tool_choice.disable_parallel_tool_use", "Input should be a boolean");
      if (choice.disable_parallel_tool_use) result.parallel_tool_calls = false;
    }
  }
  const thinking = value.thinking;
  let summary: "none" | "auto" | undefined;
  if (thinking !== undefined) {
    const setting = object(thinking, "thinking");
    if (setting.type === "disabled") refuse("thinking.type", "GateFox cannot turn thinking off on its routes; use 'adaptive' or leave thinking out");
    // Fixed thinking budgets cannot be preserved by this gateway.
    if (setting.type === "enabled") refuse("thinking.type", "GateFox cannot keep a fixed thinking budget; use 'adaptive' with output_config.effort");
    if (setting.type !== "adaptive") refuse("thinking.type", "Input should be 'adaptive'");
    only(setting, ["type", "display"], "thinking");
    if (setting.display !== undefined && setting.display !== "omitted" && setting.display !== "summarized" && setting.display !== "updates") refuse("thinking.display", "Input should be 'omitted', 'summarized' or 'updates'");
    summary = setting.display === "summarized" ? "auto" : "none";
  }
  if (summary !== undefined || effort !== undefined) result.reasoning = { ...(effort === undefined ? {} : { effort }), ...(summary === undefined ? {} : { summary }) };
  return result as Pick<ResponsesRequest, "tool_choice"> & Record<string, unknown>;
}

const requestFields = ["model", "max_tokens", "messages", "system", "tools", "tool_choice", "temperature", "top_p", "stop_sequences", "stream", "thinking", "output_config", "context_management", "metadata", "cache_control", "service_tier"];

function contextManagement(value: unknown): void {
  if (value === undefined) return;
  const path = "context_management"; const context = object(value, path);
  only(context, ["edits"], path);
  const edits = list(context.edits, at(path, "edits"));
  const edit = edits.length === 1 ? object(edits[0], at(path, "edits.0")) : undefined;
  if (!edit || edit.type !== "clear_thinking_20251015" || edit.keep !== "all" || Object.keys(edit).length !== 2) {
    refuse(at(path, "edits"), "GateFox does not edit the conversation on the server; only one clear_thinking_20251015 edit with keep 'all' is accepted");
  }
}

/** Converts the supported native Anthropic Messages subset without weakening caller semantics. */
export function messagesToResponses(value: unknown, options: { countTokens?: boolean; agentId?: string } = {}): ResponsesRequest {
  const request = object(value, "request");
  only(request, requestFields, "", hints.request);
  const model = nonempty(request.model, "model");
  cacheControl(request.cache_control, "");
  if (!options.countTokens || request.max_tokens !== undefined) positiveInteger(request.max_tokens, "max_tokens");
  const messages = list(request.messages, "messages");
  if (!messages.length) refuse("messages", "At least one message is required");
  if (request.stream !== undefined && typeof request.stream !== "boolean") refuse("stream", "Input should be a boolean");
  if (request.metadata !== undefined) {
    const metadata = object(request.metadata, "metadata");
    only(metadata, ["user_id"], "metadata");
    if (metadata.user_id !== undefined) text(metadata.user_id, "metadata.user_id");
  }
  contextManagement(request.context_management);
  const catalog = tools(request.tools) || [];
  const replay: Replay = { items: [], calls: new Map(), results: new Set() };
  let effort = outputEffort(request.output_config, "output_config");
  let pendingEffort: string | undefined;
  let awaitingReply = false;
  if (request.system !== undefined) system(request.system, replay);
  for (const [index, source] of messages.entries()) {
    const here = at("messages", index); const message = object(source, here);
    if (!["user", "assistant", "system"].includes(String(message.role))) refuse(at(here, "role"), "Input should be 'user', 'assistant' or 'system'");
    only(message, message.role === "system" ? ["role", "content", "cache_control", "output_config"] : ["role", "content", "cache_control"], here);
    cacheControl(message.cache_control, here);
    messageContent(String(message.role), message.content, replay, at(here, "content"));
    if (message.role === "user") {
      // Tool results continue the same turn; only new user input activates a
      // deferred effort change and opens the current reply's override window.
      awaitingReply = typeof message.content === "string" || (message.content as Data[]).some(part => part.type !== "tool_result");
      if (awaitingReply && pendingEffort !== undefined) { effort = pendingEffort; pendingEffort = undefined; }
    } else if (message.role === "assistant") awaitingReply = false;
    else {
      const override = outputEffort(message.output_config ?? undefined, at(here, "output_config"));
      if (override !== undefined) {
        if (awaitingReply) effort = override;
        else pendingEffort = override;
      }
    }
  }
  const declared = new Set(catalog.map(tool => tool.name));
  for (const [id, call] of replay.calls) {
    if (!declared.has(call.name)) refuse(at(call.path, "name"), "This earlier tool call names a tool that tools no longer declares; keep declaring it");
    if (!replay.results.has(id)) refuse(call.path, "This tool_use has no tool_result in a later user message");
  }
  const control = controls(request, declared, effort);
  const stream = request.stream;
  const sessionId = messagesSessionId(request.metadata, options.agentId);
  return { model, input: replay.items, ...(request.max_tokens === undefined ? {} : { max_output_tokens: positiveInteger(request.max_tokens, "max_tokens") }), ...(stream === undefined ? {} : { stream: stream as boolean }),
    ...(sessionId ? { client_metadata: { session_id: sessionId } } : {}),
    ...(catalog.length ? { tools: catalog } : {}), ...control };
}
