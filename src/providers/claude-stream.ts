import type { InferenceEvent, OpenAITool, OpenAIToolCall, Usage } from "../protocol/types.js";
import { ProviderError } from "./provider.js";
import { nativeClaudeCalls, nativeClaudeReasoning } from "./claude-calls.js";
import { claudeToolBindings } from "./claude-tool-names.js";
import { claudeFailure, claudeRateLimit } from "./claude-errors.js";
import { claudeAuthenticationFailure } from "./claude-auth.js";
import { claudeContextFailure } from "./context-errors.js";
import { claudeUsageEvent, type ClaudeLimit } from "./claude-usage.js";
import { claudeCorrectableName, claudeToolNameCategory } from "./claude-tool-rejection.js";
import { claudeNativeToolName } from "./claude-tool-names.js";
import { telemetry } from "../telemetry.js";
import { ClaudeToolCorrection } from "./claude-tool-correction.js";
import { abandonedFrom, cutFailure, failedToResume } from "./claude-cut.js";

/** Native token counts of one API message. */
export interface ClaudeTokens { input?: number; cacheRead?: number; cacheWrite?: number; output: number }
export type ClaudeStreamEnd =
  | { kind: "tool_use"; calls: OpenAIToolCall[]; usage: Usage; tokens: ClaudeTokens; /** The message was cut; these calls had finished. */ cut?: boolean }
  /** A text turn complete at its message_delta (endTurn streams only). */
  | { kind: "end_turn"; usage: Usage; tokens: ClaudeTokens }
  | { kind: "result"; result: Record<string, unknown>; usage: Usage; tokens: ClaudeTokens };
export interface ClaudeStreamStep {
  events: InferenceEvent[];
  limit?: ClaudeLimit;
  fastState?: string;
  contextWindows?: Array<{ model: string; contextWindow: number }>;
  end?: ClaudeStreamEnd;
}

const maxText = 8 * 1024 * 1024;
const fastStates = new Set(["on", "off", "cooldown"]);
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
type NativeUsage = { input_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown; output_tokens?: unknown };
function tokensOf(usage: unknown, base: ClaudeTokens = { output: 0 }): ClaudeTokens {
  const value = (usage && typeof usage === "object" ? usage : {}) as NativeUsage;
  return { input: count(value.input_tokens) ?? base.input, cacheRead: count(value.cache_read_input_tokens) ?? base.cacheRead,
    cacheWrite: count(value.cache_creation_input_tokens) ?? base.cacheWrite, output: count(value.output_tokens) ?? base.output };
}
/** Cache reads are reported the Responses way so callers can see actual cache reuse. */
export function claudeUsage(tokens: ClaudeTokens): Usage {
  const input = (tokens.input ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
  const complete = tokens.input !== undefined && tokens.cacheRead !== undefined && tokens.cacheWrite !== undefined;
  return { input_tokens: input, output_tokens: tokens.output, total_tokens: input + tokens.output, ...(!complete ? {} : { input_tokens_details: {
    cached_tokens: tokens.cacheRead!,
    ...(tokens.cacheWrite ? { cache_creation_tokens: tokens.cacheWrite } : {}),
  } }) };
}

/** Maps an unsuccessful CLI result; private result text is only classified, never returned. */
export function claudeResultFailure(result: Record<string, unknown>, limit?: ClaudeLimit): ProviderError {
  const authentication = claudeAuthenticationFailure(result); if (authentication) return authentication;
  const failure = claudeFailure({ ...result, is_error: true }, limit)!;
  // A structured provider classification wins over explanatory result prose.
  if (typeof result.error_code === "string" && ["rate_limit", "authentication_failed", "billing_error", "server_error", "invalid_request"].includes(result.error_code)) return failure;
  if (failure.code === "insufficient_quota" || failure.upstream?.reason === "reasoning_extraction") return failure;
  const diagnosis = typeof result.result === "string" ? result.result : "";
  // "Server is temporarily limiting requests (not your usage limit)" is the CLI's transient
  // subscriber 429; it stays a throttle even after a rejected event for another window.
  if (/rate.?limit|usage.?limit|limiting requests/i.test(diagnosis)) return claudeRateLimit(/not your usage.?limit/i.test(diagnosis) ? undefined : limit);
  // Older CLI result forms have no structured error_code. Keep their final login outcome,
  // but never permit credential recovery without the native authentication_failed discriminator.
  if (/auth|log.?in|oauth/i.test(diagnosis)) return new ProviderError("authentication", "Claude could not authenticate this request. Retry; if it persists, sign in again.", 401,
    { ...failure.upstream, reason: "unknown" });
  // Keep the CLI's allowlisted end reason (for example max turns) so failures stay diagnosable.
  return failure;
}

/** The context windows a CLI result reports it actually used; the catalog adopts them on refresh. */
export function resultWindows(result: Record<string, unknown>): Array<{ model: string; contextWindow: number }> {
  const used = result.modelUsage;
  return used && typeof used === "object" ? Object.entries(used as Record<string, { contextWindow?: unknown }>).flatMap(([model, value]) =>
    typeof value?.contextWindow === "number" ? [{ model: model.replace(/\[1m\]$/, ""), contextWindow: value.contextWindow }] : []) : [];
}

interface Block { id: string; name: string; json: string; input?: unknown }
interface Message { id?: string; base: ClaudeTokens; tokens?: ClaudeTokens; blocks: Map<number, Block>; stop?: string; ending?: "all" | "complete"; ended?: boolean }

/**
 * Turns the CLI's stream-json lines into inference events for one request.
 * An API message is keyed by its message_start id. Its tool calls end the
 * request only once every call is complete: the CLI emits one `assistant`
 * line per content block, all with the same message id, before message_delta.
 * A message that stops for another reason ends with its complete calls only.
 * Output tokens come only from message_delta. With `endTurn`, a message without
 * calls that stops with end_turn ends the request at its message_delta, since
 * the CLI can print its result seconds later, after a post-turn summary. Any
 * other stop still waits for the result and its error classification.
 * `accept` throws the mapped ProviderError for native failures, foreign tools
 * and inconsistent text.
 */
export class ClaudeMessageStream {
  private readonly tools: OpenAITool[]; private readonly summaryVisible: boolean; private readonly endTurn: boolean;
  private readonly bindings: Map<string, OpenAITool | undefined>;
  private message?: Message; private last?: ClaudeTokens; private limit?: ClaudeLimit; private raw = "";
  private measured?: Partial<ClaudeTokens>;
  private resultTextStart = 0;
  private readonly nativeMcpOnly: boolean;
  private readonly correctionEnabled: boolean;
  private readonly nativeNames: Set<string>;
  private readonly threadKey?: string;
  private rejectionReported = false;
  private readonly correction: ClaudeToolCorrection;
  /** A non-text block started after text was streamed, so the next text begins a new paragraph. */
  private split = false;
  /** The last message was cut and the CLI has not started another one yet. */
  private cutPending = false;
  /** Some message of this request was cut, so the result names only the resumed text. */
  private resumed = false;
  private forwardCut: boolean;
  /** Historical aliases are for replay; live calls must address this CLI's actual registered catalog. */
  private validateName(name: unknown, id?: unknown): void {
    if (this.correction.admit(name, id)) return;
    if (this.nativeMcpOnly && (typeof name !== "string" || !this.nativeNames.has(name))) {
      nativeClaudeCalls([{ name: typeof name === "string" ? name : undefined, id: "rejected", input: {} }], []);
    }
    if (typeof name !== "string" || !this.bindings.get(name))
      nativeClaudeCalls([{ name: typeof name === "string" ? name : undefined, id: "rejected", input: {} }], this.tools);
    this.correction.registered(id);
  }
  constructor({ tools, summaryVisible, endTurn = false, nativeMcpOnly = false, threadKey, allowToolCorrection = false }: {
    tools: OpenAITool[]; summaryVisible: boolean; endTurn?: boolean; nativeMcpOnly?: boolean; threadKey?: string; allowToolCorrection?: boolean;
  }) {
    this.tools = tools; this.summaryVisible = summaryVisible; this.endTurn = endTurn; this.bindings = claudeToolBindings(tools, true);
    this.nativeMcpOnly = nativeMcpOnly; this.forwardCut = !nativeMcpOnly; this.nativeNames = new Set(tools.map(claudeNativeToolName)); this.threadKey = threadKey;
    // A live CLI rejects a caller alias natively; a one-shot run still translates exact aliases directly.
    const bindings = this.bindings;
    this.correctionEnabled = allowToolCorrection;
    this.correction = new ClaudeToolCorrection(allowToolCorrection, this.nativeNames, threadKey,
      name => claudeCorrectableName(name, bindings, nativeMcpOnly));
  }
  /** Text streamed so far, for the final result's consistency check. */
  get text(): string { return this.raw; }
  /** A caller alias the live CLI will reject natively, so the session must not end before it can. */
  correctsAlias(name: string): boolean { return this.correctionEnabled && this.nativeMcpOnly && claudeCorrectableName(name, this.bindings, true); }

  /** Measured input counts remain usable for safety checks even when parsing later fails. */
  get observedTokens(): Partial<ClaudeTokens> | undefined { return this.correction.total(this.measured); }
  waitForNativeFrame<T>(next: Promise<T>): Promise<T> { return this.correction.wait(next); }
  /** A live session passes the calls an earlier request withheld; the CLI must reject each before its next model message. */
  expectRejections(ids: Iterable<string>): void { this.correction.expectRejections(ids); }
  /** Called by a live session that tolerates the CLI's notice after a cut message; an older adopted one would crash on it. */
  forwardFinishedCalls(): void { this.forwardCut = true; }
  /** Unavailable calls this request withheld from the caller while forwarding their declared siblings. */
  get withheldCalls(): string[] { return this.correction.withheld; }

  /** Idempotent, content-free observation before a live transport rejects a foreign tool. */
  observeUsage(message: Record<string, unknown>): void {
    const event = message.type === "stream_event" ? message.event as Record<string, unknown> | undefined : undefined;
    this.observeRejectedName(message, event);
    const native = event?.type === "message_start" ? event.message as Record<string, unknown> | undefined
      : message.type === "assistant" ? message.message as Record<string, unknown> | undefined : undefined;
    const usage = native?.usage ?? (event?.type === "message_delta" ? event.usage : message.type === "result" && !this.measured ? message.usage : undefined);
    if (!usage || typeof usage !== "object") return;
    const base = event?.type === "message_start" ? undefined : this.measured;
    const next = tokensOf(usage, { ...base, output: base?.output ?? 0 });
    const output = count((usage as NativeUsage).output_tokens) ?? base?.output;
    this.measured = { input: next.input, cacheRead: next.cacheRead, cacheWrite: next.cacheWrite, ...(output === undefined ? {} : { output }) };
  }

  /** Runs before even an adopted older CLI reader rejects the frame. Observing never changes validation. */
  private observeRejectedName(message: Record<string, unknown>, event?: Record<string, unknown>): void {
    if (this.rejectionReported) return;
    const content = message.type === "assistant" ? (message.message as { content?: unknown } | undefined)?.content : undefined;
    const candidates = event?.type === "content_block_start" ? [event.content_block] : Array.isArray(content) ? content : [];
    const uses = candidates.filter(block => block && typeof block === "object" && (block as { type?: unknown }).type === "tool_use") as Array<{ name?: unknown }>;
    const rejected = uses.find(block => typeof block.name !== "string" ||
      !(this.nativeMcpOnly ? this.nativeNames.has(block.name) : this.bindings.get(block.name)));
    if (!rejected) return;
    this.rejectionReported = true;
    telemetry("claude_tool_rejected", { reason: claudeToolNameCategory(rejected.name, this.tools),
      transport: this.nativeMcpOnly ? "live" : "oneshot", source: event?.type === "content_block_start" ? "block_start" : "assistant",
      catalogTools: this.tools.length, callCount: uses.length, threadKey: this.threadKey });
  }

  accept(message: Record<string, unknown>): ClaudeStreamStep {
    this.observeUsage(message);
    const step: ClaudeStreamStep = { events: [] };
    // The CLI falls back to standard speed (cooldown) when fast mode credits are refused.
    if (typeof message.fast_mode_state === "string" && fastStates.has(message.fast_mode_state)) step.fastState = message.fast_mode_state;
    const limit = claudeUsageEvent(message); if (limit) { this.limit = limit; step.limit = limit; }
    const context = claudeContextFailure(message); if (context) throw context;
    // Preserve native failures; a refusal, cancellation or auth error never becomes a correction retry.
    if (message.type === "assistant") { const failure = claudeFailure(message, this.limit); if (failure) throw this.unresumed(failure); }
    if (message.type === "result" && (message.is_error || message.subtype !== "success")) throw this.unresumed(claudeResultFailure(message, this.limit));
    this.correction.observe(message);
    if (message.type === "assistant") {
      this.assistant(message.message, step);
    } else if (message.type === "stream_event" && message.event && typeof message.event === "object") this.event(message.event as Record<string, unknown>, step, abandonedFrom(message));
    else if (message.type === "result") this.result(message, step);
    return step;
  }

  private unresumed(failure: ProviderError): ProviderError {
    if (!this.cutPending || !failedToResume(failure)) return failure;
    this.recordCut("failed");
    return cutFailure();
  }

  private event(event: Record<string, unknown>, step: ClaudeStreamStep, abandoned?: number): void {
    const message = this.message;
    if (event.type === "message_start") {
      const native = (event.message || {}) as { id?: unknown; usage?: unknown };
      this.resultTextStart = this.raw.length;
      if (this.cutPending) { this.cutPending = false; this.recordCut("resumed"); }
      // The start snapshot's output count is provisional; the final count arrives in message_delta.
      this.message = { id: typeof native.id === "string" ? native.id : undefined, base: { ...tokensOf(native.usage), output: 0 }, blocks: new Map() };
    } else if (event.type === "content_block_start") {
      const block = (event.content_block || {}) as { type?: unknown; id?: unknown; name?: unknown };
      if (block.type !== "text" && this.raw) this.split = true;
      if (block.type !== "tool_use" || !message || message.ended) return;
      // A foreign tool fails at once, before the CLI can act on it.
      this.validateName(block.name, block.id);
      message.blocks.set(Number(event.index), { id: String(block.id), name: block.name as string, json: "" });
    } else if (event.type === "content_block_delta") {
      const delta = (event.delta || {}) as { type?: unknown; text?: unknown; partial_json?: unknown };
      if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
        // raw stays the native text for the result check; the caller sees one message, so text
        // that resumes after a tool call or thinking block is set off as its own paragraph.
        this.raw += delta.text;
        if (this.raw.length > maxText) throw new ProviderError("output_too_large", "Provider output exceeds 8 MiB");
        step.events.push({ type: "text", text: this.split ? `\n\n${delta.text}` : delta.text }); this.split = false;
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const block = message?.blocks.get(Number(event.index));
        if (block) { block.json += delta.partial_json; if (block.json.length > maxText) throw new ProviderError("output_too_large", "Provider output exceeds 8 MiB"); }
      } else if (this.summaryVisible) {
        const reasoning = nativeClaudeReasoning(event as Parameters<typeof nativeClaudeReasoning>[0]);
        if (reasoning) step.events.push(reasoning);
      }
    } else if (event.type === "message_delta" && message) {
      message.tokens = tokensOf(event.usage, message.base); this.last = message.tokens;
      const stop = (event.delta as { stop_reason?: unknown } | undefined)?.stop_reason;
      if (typeof stop === "string") message.stop = stop;
      // Another stop (max_tokens) still makes the CLI run the complete calls on the gateway MCP server and wait forever.
      if (message.stop !== undefined && message.blocks.size) { message.ending = message.stop === "tool_use" ? "all" : "complete"; this.finish(message, step, message.ending); }
      else if (this.endTurn && message.stop === "end_turn" && !message.ended) { message.ended = true; const tokens = this.correction.finish(message.tokens); step.end = { kind: "end_turn", usage: claudeUsage(tokens), tokens }; }
    } else if (event.type === "message_stop" && message && abandoned !== undefined) {
      if (!message.ended) this.cutShort(message, abandoned, step);
    } else if (event.type === "message_stop" && message && message.blocks.size) {
      this.finish(message, step, message.stop === undefined || message.stop === "tool_use" ? "final" : "complete");
    }
  }

  private assistant(native: unknown, step: ClaudeStreamStep): void {
    const value = (native && typeof native === "object" ? native : {}) as { content?: unknown; usage?: unknown };
    const uses = (Array.isArray(value.content) ? value.content : []).filter(block => block && typeof block === "object" && (block as { type?: unknown }).type === "tool_use") as Array<{ id?: unknown; name?: unknown; input?: unknown }>;
    if (!uses.length) return;
    const message = this.message; const orphans: typeof uses = [];
    for (const use of uses) {
      this.validateName(use.name, use.id);
      const block = message && !message.ended ? [...message.blocks.values()].find(block => block.id === use.id) : undefined;
      if (block) block.input = use.input;
      else if (message && !message.ended) {
        message.blocks.set(Math.max(-1, ...message.blocks.keys()) + 1, { id: String(use.id), name: use.name as string, json: "", input: use.input });
      } else orphans.push(use);
    }
    if (message?.ending && !message.ended) this.finish(message, step, message.ending);
    // Without partial messages a complete assistant line is all there is, so it ends the request itself.
    if (orphans.length && !step.end) {
      const forwarded = this.correction.complete(orphans as Array<{ id: string; name: string; input?: unknown }>, tokensOf(value.usage));
      if (!forwarded.length) { this.measured = undefined; this.last = undefined; return; }
      const calls = nativeClaudeCalls(forwarded, this.tools);
      const tokens = this.correction.finish(tokensOf(value.usage));
      step.end = { kind: "tool_use", calls, usage: claudeUsage(tokens), tokens };
    }
  }

  /**
   * "all" waits until every call has its `assistant` line; "final" takes every call, parsing streamed
   * input where the line is missing; "complete" takes only the calls with an `assistant` line, which
   * are the ones the CLI itself runs, and without one leaves the CLI to continue (max_tokens recovery).
   */
  private finish(message: Message, step: ClaudeStreamStep, mode: "all" | "final" | "complete"): void {
    if (message.ended) return;
    let blocks = [...message.blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block);
    if (mode === "all" && blocks.some(block => block.input === undefined)) return;
    if (mode === "complete" && !(blocks = blocks.filter(block => block.input !== undefined)).length) return;
    const parse = (json: string) => { try { return json.trim() ? JSON.parse(json) as unknown : {}; } catch { return undefined; } };
    message.ended = true;
    const forwarded = this.correction.complete(blocks, message.tokens || message.base);
    if (!forwarded.length) { this.measured = undefined; this.last = undefined; return; }
    const calls = nativeClaudeCalls(forwarded.map(block => ({ id: block.id, name: block.name, input: block.input === undefined ? parse(block.json) : block.input })), this.tools);
    const tokens = this.correction.finish(message.tokens || message.base);
    step.end = { kind: "tool_use", calls, usage: claudeUsage(tokens), tokens };
  }

  /**
   * The connection broke mid-message. A call without its `assistant` line never finished, whatever its streamed input
   * looks like (no input yet would parse as `{}`), so it is dropped. Finished calls are the ones the CLI runs, and end
   * the request. Without one the CLI resumes by itself, so the request keeps reading.
   */
  private cutShort(message: Message, from: number, step: ClaudeStreamStep): void {
    const dropped = [...message.blocks].filter(([index, block]) => index >= from || block.input === undefined);
    for (const [index] of dropped) message.blocks.delete(index);
    this.correction.abandon(dropped.map(([, block]) => block.id));
    this.cutPending = this.resumed = true; if (this.raw) this.split = true;
    const kept = message.blocks.size;
    this.recordCut("cut", { droppedCalls: dropped.length, finishedCalls: kept });
    if (!kept) { message.ended = true; return; }
    if (!this.forwardCut) throw cutFailure();
    this.finish(message, step, "complete");
    if (step.end?.kind === "tool_use") step.end.cut = true;
  }
  private recordCut(outcome: string, counts: Record<string, number> = {}): void { telemetry("claude_stream_cut", { outcome, ...counts, threadKey: this.threadKey }); }

  private result(result: Record<string, unknown>, step: ClaudeStreamStep): void {
    const windows = resultWindows(result); if (windows.length) step.contextWindows = windows;
    if (result.is_error || result.subtype !== "success") throw claudeResultFailure(result, this.limit);
    const text = typeof result.result === "string" ? result.result : this.raw;
    // After native tool rejection or a cut message the CLI reports the final API message's text,
    // while the caller has already seen any text preceding the rejected call.
    const prefix = text.startsWith(this.raw) || !(this.correction.hasCorrections || this.resumed) ? this.raw : this.raw.slice(this.resultTextStart);
    if (!text.startsWith(prefix)) throw new ProviderError("inconsistent_stream", "Claude final text differs from streamed text");
    const suffix = text.slice(prefix.length);
    if (suffix) {
      step.events.push({ type: "text", text: (this.correction.hasCorrections || this.resumed) && this.split ? `\n\n${suffix}` : suffix });
      this.raw += suffix; this.split = false;
    }
    // The last API message is this request's cost; result.usage sums every message of the turn.
    const tokens = this.last ? this.correction.finish(this.last) : tokensOf(result.usage);
    step.end = { kind: "result", result, usage: claudeUsage(tokens), tokens };
  }
}
