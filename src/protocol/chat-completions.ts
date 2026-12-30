import { randomUUID } from "node:crypto";
import type { InferenceEvent, Usage, WireEvent } from "./types.js";

type Call = { id: string; name: string; arguments: string };
type FinishReason = "stop" | "tool_calls" | "length";
const empty: Usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

function contextOverflow(contextTokens?: { used: number; maximum: number }): string {
  return contextTokens ? `This model's maximum context length is ${contextTokens.maximum} tokens. However, your messages resulted in ${contextTokens.used} tokens.`
    : "This model's maximum context length was exceeded: the request exceeds the model's context window.";
}

/**
 * The OpenAI error object a Chat Completions client reads. The code is the gateway's own, so `context_length_exceeded`
 * still matches what harnesses look for.
 */
export function openAIError(code: string, message: string, status?: number, contextTokens?: { used: number; maximum: number }): { error: { message: string; type: string; param: null; code: string } } {
  if (code === "context_length_exceeded") return { error: { message: contextOverflow(contextTokens), type: "invalid_request_error", param: null, code } };
  const type = code === "authentication" || status === 401 ? "authentication_error"
    : code === "cross_origin" || code === "permission" || status === 403 ? "permission_error"
      : code === "model_not_found" || code === "not_found" || status === 404 ? "not_found_error"
        : code === "usage_limit" || code === "busy" || code === "rate_limit_exceeded" || status === 429 ? "rate_limit_error"
          : code === "invalid_request" || code === "invalid_json" || code === "unsupported_protocol" || code === "unsupported_input"
            || code === "request_too_large" || code === "output_too_large" || code === "tooLarge" || status === 400 || status === 413 ? "invalid_request_error"
              : "server_error";
  return { error: { message, type, param: null, code } };
}

function usageFields(usage: Usage, reasoningTokens?: number): Record<string, unknown> {
  const cached = usage.input_tokens_details?.cached_tokens;
  // Cache writes are billing detail the gateway keeps locally; prompt_tokens is the whole input, as Chat Completions reports it.
  return { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.total_tokens,
    ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
    ...(reasoningTokens === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoningTokens } }) };
}

/**
 * Chat Completions writer with the same contract as MessagesWriter: it checks the provider's events, keeps one ledger, and
 * emits chunks (`chunk`), a heartbeat (`keep-alive`) and the end marker (`end`). Sealed reasoning state is never exposed.
 */
export class ChatCompletionsWriter {
  private readonly id: string;
  private readonly created = Math.floor(Date.now() / 1000);
  private status: "in_progress" | "completed" | "failed" = "in_progress";
  private text = "";
  private reasoning = "";
  /** The message or thought that ended, so the next one starts a new paragraph: the wire format has one text per reply. */
  private messageEnded = false;
  private thought: string | undefined;
  private readonly calls: Call[] = [];
  private readonly ids = new Set<string>();
  private finishReason: FinishReason = "stop";
  private usage?: Record<string, unknown>;
  constructor(private readonly model: string, private readonly emit: (event: WireEvent) => void, private readonly options: { id?: string; includeUsage?: boolean } = {}) {
    this.id = options.id ?? `chatcmpl-${randomUUID().replaceAll("-", "")}`;
  }
  get completed(): boolean { return this.status === "completed"; }
  private chunk(delta: Record<string, unknown>, finish: string | null = null): WireEvent {
    return { type: "chunk", data: { id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices: [{ index: 0, delta, finish_reason: finish }] } };
  }
  begin(): void { if (this.status !== "in_progress") throw new Error("Chat Completions response already ended"); this.emit(this.chunk({ role: "assistant", content: "" })); }
  progress(): void { if (this.status === "in_progress") this.emit({ type: "keep-alive" }); }
  result(): Record<string, unknown> {
    const message: Record<string, unknown> = { role: "assistant", content: this.calls.length && !this.text ? null : this.text };
    if (this.reasoning) message.reasoning_content = this.reasoning;
    if (this.calls.length) message.tool_calls = this.calls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }));
    return { id: this.id, object: "chat.completion", created: this.created, model: this.model,
      choices: [{ index: 0, message, finish_reason: this.finishReason }], usage: this.usage ?? usageFields(empty) };
  }
  accept(event: InferenceEvent): void {
    if (this.status !== "in_progress") throw new Error("Provider emitted after the Chat Completions response ended");
    switch (event.type) {
      case "text": this.acceptText(event.text); return;
      case "message-done": this.messageEnded = true; return;
      case "reasoning": this.acceptReasoning(event); return;
      case "tool": this.acceptTool(event); return;
      case "done": this.finish(event); return;
      // Sealed reasoning state, native items and transport metadata are not Chat Completions output.
      default: return;
    }
  }
  private acceptText(value: string): void {
    if (!value) return;
    const text = this.messageEnded && this.text ? `\n\n${value}` : value;
    this.messageEnded = false; this.text += text; this.emit(this.chunk({ content: text }));
  }
  private acceptReasoning(event: Extract<InferenceEvent, { type: "reasoning" }>): void {
    if (!event.text) return;
    const thought = `${event.id ?? ""}:${event.summaryIndex ?? ""}`;
    const text = this.reasoning && this.thought !== thought ? `\n\n${event.text}` : event.text;
    this.thought = thought; this.reasoning += text; this.emit(this.chunk({ reasoning_content: text }));
  }
  private acceptTool(event: Extract<InferenceEvent, { type: "tool" }>): void {
    const { id, function: fn } = event.call;
    if (typeof id !== "string" || !id || this.ids.has(id) || typeof fn.name !== "string" || !fn.name) throw new Error("Provider returned an invalid or duplicate tool call");
    let input: unknown;
    try { input = JSON.parse(fn.arguments); } catch { throw new Error("Provider returned invalid tool arguments"); }
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Provider returned non-object tool input");
    this.ids.add(id);
    const index = this.calls.length;
    this.calls.push({ id, name: fn.name, arguments: fn.arguments });
    this.emit(this.chunk({ tool_calls: [{ index, id, type: "function", function: { name: fn.name, arguments: fn.arguments } }] }));
  }
  private finish(event: Extract<InferenceEvent, { type: "done" }>): void {
    if (event.interrupted) throw new Error("Interrupted inference cannot complete a Chat Completions response");
    if (event.stopReason === "max_tokens" && this.calls.length) throw new Error("Provider reached its output limit while returning tools");
    if (event.endTurn === false && !this.calls.length && event.stopReason !== "max_tokens") throw new Error("Provider continued without a tool or output limit");
    this.finishReason = this.calls.length ? "tool_calls" : event.stopReason === "max_tokens" ? "length" : "stop";
    this.usage = usageFields(event.clientUsage ?? event.usage, event.accounting?.reasoningTokens);
    this.status = "completed";
    this.emit(this.chunk({}, this.finishReason));
    if (this.options.includeUsage) this.emit({ type: "chunk", data: { id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices: [], usage: this.usage } });
    this.emit({ type: "end" });
  }
  /** After the head is sent, the stream carries the error object and ends without `[DONE]`. */
  fail(code: string, message: string, status?: number, contextTokens?: { used: number; maximum: number }): void {
    if (this.status !== "in_progress") return;
    this.status = "failed"; this.emit({ type: "chunk", data: openAIError(code, message, status, contextTokens) });
  }
}

/** SSE bytes for one writer event: data frames with no `event:` line, the heartbeat comment, and the end marker. */
export function chatFrame(event: WireEvent): string {
  if (event.type === "keep-alive") return ": keep-alive\n\n";
  if (event.type === "end") return "data: [DONE]\n\n";
  return `data: ${JSON.stringify(event.data)}\n\n`;
}
