import type { IncomingMessage, ServerResponse } from "node:http";
import { ProviderError } from "./providers/provider.js";
import type { ResponsesRequest } from "./protocol/types.js";

/** Reading a request body and waiting for a response to drain. */

export const waitForDrain = (res: ServerResponse, signal: AbortSignal) => new Promise<void>(resolve => {
  const finished = () => { res.off("drain", finished); res.off("close", finished); signal.removeEventListener("abort", finished); resolve(); };
  res.once("drain", finished); res.once("close", finished); signal.addEventListener("abort", finished, { once: true });
  if (!res.writableNeedDrain || res.destroyed || signal.aborted) finished();
});
/** Whole-request cap: it bounds gateway memory while letting the upstream set its own large limit. */
export const maxRequestBytes = 64 * 1024 * 1024;
/** Names a missing alias with only capped, safe characters. */
export function unknownModelMessage(model: string): string {
  const shown = model.replace(/[^A-Za-z0-9._/:@-]/g, "").slice(0, 80);
  return `Model "${shown}" is not offered by this gateway; it may have been turned off. Choose another model for this chat.`;
}
export async function body(req: IncomingMessage): Promise<ResponsesRequest> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > maxRequestBytes) throw new ProviderError("request_too_large", "Request exceeds 64 MiB", 413); chunks.push(chunk); }
  let value: ResponsesRequest;
  try { value = JSON.parse(Buffer.concat(chunks).toString()) as ResponsesRequest; } catch { throw new ProviderError("invalid_json", "Request must be valid JSON", 400); }
  if (!value || typeof value !== "object" || typeof value.model !== "string" || (value.stream !== undefined && typeof value.stream !== "boolean")) throw new ProviderError("invalid_request", "model must be a string and stream must be a boolean", 400);
  return value;
}
