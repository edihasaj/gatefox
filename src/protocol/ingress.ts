import type { ProviderKind } from "../config.js";
import { ProviderError } from "../providers/provider.js";
import { providerFailureStatus, streamFailureCode } from "../provider-failure.js";
import { ChatCompletionsWriter, chatFrame, openAIError } from "./chat-completions.js";
import { chatCompletionsToResponses } from "./chat-completions-request.js";
import { chatProviderRequest } from "./chat-routing.js";
import { anthropicError, MessagesWriter } from "./messages.js";
import { messagesToResponses } from "./messages-request.js";
import { messagesProviderRequest } from "./messages-routing.js";
import { ResponsesWriter } from "./responses.js";
import type { ResponsesRequest, WireEvent } from "./types.js";

/**
 * Everything that differs between the inference endpoints: which protocol a path speaks, how its request becomes the
 * gateway's Responses request, which writer and SSE framing answer it, and the shape of its error bodies. server.ts
 * calls these instead of branching on the protocol itself.
 */
export type ClientProtocol = "responses" | "messages" | "chat";
export type IngressWriter = ResponsesWriter | MessagesWriter | ChatCompletionsWriter;
/** `gateway` is the native `{error:{code,message}}` shape; `anthropic` and `openai` are the vendors' own envelopes. */
export type ErrorStyle = "gateway" | "anthropic" | "openai";

export function clientProtocolOf(path: string): ClientProtocol {
  return path === "/v1/chat/completions" ? "chat" : path === "/v1/messages" || path === "/v1/messages/count_tokens" ? "messages" : "responses";
}

/** Error body for a failure answered as plain JSON, or before the stream head. */
export function errorBody(style: ErrorStyle, code: string, message: string, status: number, requestId: string, contextTokens?: { used: number; maximum: number }): unknown {
  if (style === "anthropic") return { ...anthropicError(code, message, status, contextTokens), request_id: requestId };
  if (style === "openai") return openAIError(code, message, status, contextTokens);
  return { error: { code, message } };
}

export function translateRequest(protocol: ClientProtocol, wire: unknown, options: { countTokens: boolean; agentId?: string }): ResponsesRequest {
  if (protocol === "chat") return chatCompletionsToResponses(wire);
  if (protocol === "messages") return messagesToResponses(wire, options);
  return wire as ResponsesRequest;
}

export function createWriter(protocol: ClientProtocol, model: string, emit: (event: WireEvent) => void, options: { id?: string; includeUsage?: boolean } = {}): IngressWriter {
  if (protocol === "chat") return new ChatCompletionsWriter(model, emit, options);
  if (protocol === "messages") return new MessagesWriter(model, emit, options);
  return new ResponsesWriter(model, emit, options);
}

/** One SSE frame. Responses and Messages name each frame by its event type; Chat Completions sends data-only frames. */
export function streamFrame(protocol: ClientProtocol, event: WireEvent, requestId: string): string {
  if (protocol === "chat") return chatFrame(event);
  const data = protocol === "messages" && event.type === "error" ? { ...event, request_id: requestId } : event;
  return `event: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Records a failure after the stream head: the error event each protocol uses, with that protocol's code. */
export function failWriter(writer: IngressWriter, failure: ProviderError): void {
  if (writer instanceof ResponsesWriter) { writer.fail(streamFailureCode(failure), failure.message); return; }
  writer.fail(failure.code, failure.message, providerFailureStatus(failure), failure.upstream?.contextTokens);
}

/** Route-specific request rules and the headers that report them. Messages keeps its own rules unchanged. */
export function providerRequestFor(protocol: ClientProtocol, request: ResponsesRequest, kind: ProviderKind): { request: ResponsesRequest; headers: Record<string, string> } {
  if (protocol === "chat") {
    const routed = chatProviderRequest(request, kind);
    return { request: routed.request, headers: {
      ...(routed.outputLimit ? { "X-Gateway-Output-Limit": "provider-managed" } : {}),
      ...(routed.ignored.length ? { "X-Gateway-Ignored-Parameters": routed.ignored.join(",") } : {}) } };
  }
  if (protocol === "messages") {
    const routed = messagesProviderRequest(request, kind);
    return { request: routed, headers: ["codex-subscription", "claude-subscription", "copilot-subscription"].includes(kind) ? { "X-Gateway-Output-Limit": "provider-managed" } : {} };
  }
  return { request, headers: {} };
}
