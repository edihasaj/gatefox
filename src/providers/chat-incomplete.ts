import { ProviderError } from "./provider.js";

/**
 * Fixed reasons for an `incomplete` Chat Completions stream. Before these existed, 428 Qwen failures in one
 * week shared one code and could not be told apart. Reasons describe stream shape only, never content.
 */
export const chatIncompleteReasons = ["no_stream", "data_after_completion", "missing_finish", "length", "unsupported_finish",
  "finish_mismatch", "no_answer", "refused_or_malformed", "invalid_usage", "content_after_completion", "repeated_completion",
  "no_completion", "eof_timeout", "empty_completion", "empty_large_context"] as const;
export type ChatIncompleteReason = typeof chatIncompleteReasons[number];

export function chatIncomplete(message: string, reason: ChatIncompleteReason): ProviderError {
  return new ProviderError("incomplete", message, 502, { code: reason, event: "chat.stream" });
}
