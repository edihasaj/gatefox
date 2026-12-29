import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatewayToken, validateConfig, type GatewayConfig, type ProviderConfig, type ProviderKind } from "../config.js";
import { startGateway } from "../server.js";
import type { Provider } from "../providers/provider.js";

/** Shared by the Chat Completions tests: a real HTTP gateway over one mock provider. Nothing here reaches a network. */
export const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
export const chatBody = { model: "alias", messages: [{ role: "user", content: "hello" }] };

export async function chatGateway(provider: Provider, kind: ProviderKind = "responses-api", options: { provider?: Partial<ProviderConfig>; top?: Partial<GatewayConfig>; models?: Record<string, string>; heartbeatMs?: number } = {}) {
  const state = await mkdtemp(join(tmpdir(), "gateway-chat-"));
  const config = validateConfig({ version: 1, port: 0, stateDirectory: state, ...options.top, providers: [{
    id: "test", type: kind, models: options.models ?? { alias: "upstream" },
    ...(["responses-api", "anthropic-api", "chat-completions-api"].includes(kind) ? { baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "TEST_UNUSED_KEY" } : {}),
    ...(kind === "codex-subscription" ? { credentialFile: join(state, "unused") } : {}),
    ...options.provider,
  }] });
  const failures: unknown[] = [];
  const server = await startGateway(config, () => provider, undefined, { onFailure: failure => { failures.push(failure); }, ...(options.heartbeatMs ? { heartbeatMs: options.heartbeatMs } : {}) });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const token = await gatewayToken(state);
  const bearer = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  return {
    server, base, token, failures,
    post: (body: unknown = chatBody, headers: Record<string, string> = bearer) => fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify(body) }),
    get: (path: string, headers: Record<string, string> = bearer) => fetch(base + path, { headers }),
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
export type ChatGateway = Awaited<ReturnType<typeof chatGateway>>;

/** Reads a Chat Completions stream: the JSON data frames, whether `[DONE]` arrived, and the raw text for framing checks. */
export async function chatStream(response: Response): Promise<{ raw: string; data: any[]; done: boolean }> {
  const raw = await response.text();
  const data: any[] = []; let done = false;
  for (const frame of raw.split("\n\n").filter(Boolean)) {
    for (const line of frame.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const body = line.slice("data: ".length);
      if (body === "[DONE]") done = true; else data.push(JSON.parse(body));
    }
  }
  return { raw, data, done };
}
