import type { ResponsesRequest, InferenceEvent } from "../protocol/types.js";
import type { ProviderNetworkCode, ProviderNetworkStage } from "../provider-network.js";
export interface ProviderStreamDiagnostic { events: number; lastEvent?: string; reasoningItems: number; textDeltas: number; toolCalls: number }
/** A provider's policy decision about one request, as opposed to a broken session or transport. */
export const providerRefusal = (error: unknown): boolean => error instanceof ProviderError && error.upstream?.reason === "reasoning_extraction";
export type ProviderUpstreamReason = "login_unavailable" | "keychain_locked" | "session_expired" | "credential_revoked" | "upstream_rejected" | "reasoning_extraction" | "unknown";
/** Whether a value is a ProviderError of another loaded release: an in-place upgrade keeps live sessions on their own copy of the class. */
function adoptedProviderError(value: unknown): boolean {
  try {
    if (!(value instanceof Error)) return false;
    const own = (key: string): unknown => Object.getOwnPropertyDescriptor(value, key)?.value;
    if (typeof own("code") !== "string" || !Number.isInteger(own("status"))) return false;
    for (let proto: unknown = Object.getPrototypeOf(value); proto && proto !== Error.prototype; proto = Object.getPrototypeOf(proto)) {
      const made: unknown = Object.getOwnPropertyDescriptor(proto, "constructor")?.value;
      if (typeof made === "function" && made.name === "ProviderError" && Object.getPrototypeOf(proto) === Error.prototype) return true;
    }
  } catch { /* A hostile Proxy is an unknown failure. */ }
  return false;
}

export class ProviderError extends Error {
  /** Subclasses keep the ordinary check, so a plain ProviderError never counts as one of them. */
  static [Symbol.hasInstance](value: unknown): boolean {
    if (Function.prototype[Symbol.hasInstance].call(this, value)) return true;
    return this === ProviderError && adoptedProviderError(value);
  }
  constructor(readonly code: string, message: string, readonly status = 502,
    readonly upstream?: { code?: string; event?: string; requestId?: string; retryAfterMs?: number; subtype?: string; httpStatus?: number; stream?: ProviderStreamDiagnostic;
      /** Fixed provider-specific classification; never provider diagnostic text. */
      reason?: ProviderUpstreamReason;
      /** Gateway-constant reason a live CLI conversation could not continue (capacity, session_dead…). */
      continuityReason?: string;
      /** Fixed raw transport boundary; raw exception text and topology never cross it. */
      stage?: ProviderNetworkStage;
      /** Internal retry admission for a known transient network class only. */
      retryableNetwork?: true;
      /** The allowlisted transient codes one connection attempt held, when no single one names the outage. */
      networkCodes?: ProviderNetworkCode[];
      /** Token counts an upstream context overflow reported (numbers only); a Messages client uses them to size its compaction. */
      contextTokens?: { used: number; maximum: number };
      /** Output tokens a prepaid balance can still cover, from an OpenRouter 402 (number only). */
      affordableOutputTokens?: number }) { super(message); }
}
/** `auxiliary` is a Claude Code side request (title, classifier, summary); it comes only from that client's hint header. */
export type InferenceRequestKind = "turn" | "compaction" | "prewarm" | "memory" | "auxiliary";
/** Internal count-only observation; never serialized into provider requests or client metadata. */
export interface ProviderCacheUsage { inputTokens?: number; inputTokensLowerBound?: number; cachedTokens?: number; cacheWriteTokens?: number }
/** Caller routing identifiers and the gateway-selected ingress protocol; never request content. */
export interface InferenceContext {
  /** Legacy SDK capability retained for wire compatibility; never authorizes cache-driven compaction. */
  cacheRecovery?: true;
  /** A pool tries each connection once and decides itself where the next attempt goes. */
  connectOnce?: true;
  observeCacheUsage?: (usage: ProviderCacheUsage) => void;
  /** True once the caller itself cancelled this unfinished request; a timeout or shutdown is not a cancellation. */
  callerCancelled?: () => boolean;
  /** The provider rebuilt its cache because the caller changed tools, instructions, thinking or Fast. Count-only. */
  observeClientRebuild?: () => void;
  sessionId?: string; threadId?: string; turnId?: string; windowId?: string; requestKind?: InferenceRequestKind;
  /** Caller-declared feature source; explicit sampling sources do not own a durable conversation. */
  threadSource?: string;
  clientProtocol?: "responses" | "messages" | "chat"; adaptiveThinking?: boolean;
  /** Opaque sticky-routing token that Codex echoes for the rest of a turn. */
  turnState?: string;
}
export interface Provider {
  /** The provider may yield a `transport` event before any content; the server turns it into response headers. */
  readonly emitsTransport?: boolean;
  infer(request: ResponsesRequest, signal: AbortSignal, context?: InferenceContext): AsyncIterable<InferenceEvent>;
}

/**
 * A client that sends its whole history with every request under its own conversation ID, so a changed history is its own
 * compaction, undo or edit and may start the live session again. Without this the changed chat could never continue.
 */
export const ownsConversationHistory = (request: ResponsesRequest, context: InferenceContext): boolean => !context.threadId && !!context.sessionId
  && (context.clientProtocol === "chat" || context.clientProtocol === "messages"
    && (request.client_metadata as { session_id?: unknown } | undefined)?.session_id === context.sessionId);

/**
 * A client whose reply can end at its output limit, as Messages and Chat Completions do (finish_reason `length`).
 * A Responses client gets the provider's existing incomplete-output error instead.
 */
export const outputLimitClient = (context: InferenceContext): boolean => context.clientProtocol === "messages" || context.clientProtocol === "chat";

/** Existing thread identities stay stable; session-only clients occupy a separate key space. */
export function providerConversationId(context: InferenceContext): string | undefined {
  return context.threadId ?? (context.sessionId ? JSON.stringify(["session", context.sessionId]) : undefined);
}

/** Longest accepted x-codex-turn-state; a wrapped upstream value must fit within it. */
export const maxTurnStateLength = 8192;
type Headers = Record<string, string | string[] | undefined>;
const requestKinds = new Set<unknown>(["turn", "compaction", "prewarm", "memory"]);
const routingId = (value: unknown): string | undefined =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : undefined;
const windowId = (value: unknown): string | undefined =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,256}$/.test(value) ? value : undefined;
const turnState = (value: unknown): string | undefined =>
  typeof value === "string" && value.length <= maxTurnStateLength && /^[\x21-\x7e]+$/.test(value) ? value : undefined;

/** Reads bounded routing fields from Codex's turn metadata JSON, never prompt text. */
function turnMetadata(value: unknown, limit: number): { turnId?: string; requestKind?: InferenceRequestKind; threadSource?: string } {
  if (typeof value !== "string" || Buffer.byteLength(value) > limit) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const { turn_id: turn, request_kind: kind, thread_source: source } = parsed as Record<string, unknown>;
    const turnId = routingId(turn); const requestKind = requestKinds.has(kind) ? kind as InferenceRequestKind : undefined;
    const threadSource = routingId(source);
    return { ...(turnId ? { turnId } : {}), ...(requestKind ? { requestKind } : {}), ...(threadSource ? { threadSource } : {}) };
  } catch { return {}; }
}

const metadataKeys = ["session_id", "thread_id", "turn_id", "x-codex-window-id", "x-codex-turn-metadata"] as const;
function clientMetadata(body: unknown): Partial<Record<typeof metadataKeys[number], unknown>> {
  try {
    const metadata = body && typeof body === "object" ? (body as { client_metadata?: unknown }).client_metadata : undefined;
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
    return Object.fromEntries(metadataKeys.map(key => [key, (metadata as Record<string, unknown>)[key]]));
  } catch { return {}; }
}

/**
 * Reads Codex's routing headers, falling back field by field to the request body's
 * client_metadata. Malformed or repeated values are ignored; it never throws or logs.
 * The body copy of the turn metadata also carries Codex's tool inventory, so it gets a larger bound.
 */
export function inferenceContext(headers: Headers, body?: unknown): InferenceContext {
  try {
    const metadata = clientMetadata(body);
    const header = turnMetadata(headers["x-codex-turn-metadata"], 16 * 1024);
    const fromBody = turnMetadata(metadata["x-codex-turn-metadata"], 1024 * 1024);
    const context: InferenceContext = {
      ...(headers["x-harness-cache-recovery"] === "1" ? { cacheRecovery: true as const } : {}),
      sessionId: routingId(headers["session-id"]) ?? routingId(headers["session_id"]) ?? routingId(headers["x-opencode-session"]) ?? routingId(metadata.session_id),
      threadId: routingId(headers["thread-id"]) ?? routingId(headers["thread_id"]) ?? routingId(metadata.thread_id),
      turnId: header.turnId ?? routingId(metadata.turn_id) ?? fromBody.turnId,
      windowId: windowId(headers["x-codex-window-id"]) ?? windowId(metadata["x-codex-window-id"]),
      requestKind: header.requestKind ?? fromBody.requestKind,
      threadSource: header.threadSource ?? fromBody.threadSource,
      turnState: turnState(headers["x-codex-turn-state"]),
    };
    return Object.fromEntries(Object.entries(context).filter(([, value]) => value !== undefined)) as InferenceContext;
  } catch { return {}; }
}
