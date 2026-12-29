import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gatewayToken, validateConfig } from "../config.js";
import { createGatewayHandler } from "../server.js";
import type { Provider } from "../providers/provider.js";
import type { ResponsesRequest } from "../protocol/types.js";
import { chatBody, chatGateway, usage } from "./chat-completions-fixture.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const answer: Provider = { async *infer() { yield { type: "text", text: "ok" }; yield { type: "done", usage }; } };
const recording = (seen: ResponsesRequest[]): Provider => ({ async *infer(request) { seen.push(request); yield { type: "text", text: "ok" }; yield { type: "done", usage }; } });

test("authentication is bearer-only, and browser origins are refused", async () => {
  const gateway = await chatGateway(answer);
  try {
    const missing = await fetch(`${gateway.base}/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(chatBody) });
    assert.equal(missing.status, 401); assert.equal(((await missing.json()) as any).error.type, "authentication_error");
    const apiKey = await fetch(`${gateway.base}/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": gateway.token }, body: JSON.stringify(chatBody) });
    assert.equal(apiKey.status, 401, "Chat Completions clients send a bearer token");
    const cross = await gateway.post(chatBody, { "Content-Type": "application/json", Authorization: `Bearer ${gateway.token}`, Origin: "https://example.com" });
    assert.equal(cross.status, 403); assert.equal(((await cross.json()) as any).error.type, "permission_error");
    assert.equal((await gateway.post()).status, 200);
  } finally { await gateway.close(); }
});

test("an unknown model is a 404 in the OpenAI error shape, and GET on the endpoint is unknown", async () => {
  const gateway = await chatGateway(answer);
  try {
    const missing = await gateway.post({ ...chatBody, model: "missing" });
    assert.equal(missing.status, 404);
    const body = await missing.json() as any;
    assert.equal(body.error.code, "model_not_found"); assert.equal(body.error.type, "not_found_error"); assert.equal(body.error.param, null);
    const get = await gateway.get("/v1/chat/completions");
    assert.equal(get.status, 404); assert.equal(((await get.json()) as any).error.type, "not_found_error");
  } finally { await gateway.close(); }
});

test("a client that disconnects cancels the upstream request", async () => {
  let cancelled = false;
  const gateway = await chatGateway({ async *infer(_request, signal) {
    try { yield { type: "text", text: "partial" }; await delay(2000, undefined, { signal }); yield { type: "done", usage }; }
    finally { cancelled = signal.aborted; }
  } });
  try {
    const response = await gateway.post({ ...chatBody, stream: true });
    const reader = response.body!.getReader();
    let seen = ""; while (!seen.includes("partial")) seen += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    for (let i = 0; i < 100 && !cancelled; i++) await delay(10);
    assert.equal(cancelled, true);
  } finally { await gateway.close(); }
});

test("requests beyond the queue get a retryable 429 in the OpenAI shape", { timeout: 20000 }, async () => {
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  const gateway = await chatGateway({ async *infer() { await held; yield { type: "text", text: "ok" }; yield { type: "done", usage }; } },
    "responses-api", { top: { maxConcurrent: 1 }, provider: { maxConcurrent: 1 } });
  try {
    // One running and 32 waiting fill the admission capacity; /health reports how many requests are in flight.
    const pending = Array.from({ length: 33 }, () => gateway.post());
    for (let i = 0; i < 400; i++) { if (((await (await fetch(`${gateway.base}/health`)).json()) as any).active === 33) break; await delay(10); }
    const refused = await gateway.post();
    assert.equal(refused.status, 429); assert.equal(refused.headers.get("retry-after"), "1");
    assert.equal(((await refused.json()) as any).error.type, "rate_limit_error");
    release();
    for (const response of await Promise.all(pending)) assert.equal(response.status, 200);
  } finally { release(); await gateway.close(); }
});

test("a draining gateway refuses new chat requests with a retryable 503 before any inference", async () => {
  const state = await mkdtemp(join(tmpdir(), "gateway-chat-drain-"));
  let calls = 0;
  const config = validateConfig({ version: 1, port: 0, stateDirectory: state, providers: [{ id: "fixture", type: "responses-api", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "TEST_UNUSED_KEY", models: { alias: "upstream" } }] });
  const handler = await createGatewayHandler(config, () => ({ async *infer() { calls++; yield { type: "done", usage }; } }), undefined, { onFailure() {} });
  const server = createServer(handler.handle);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    assert.equal(handler.beginDrain!(), 0);
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/chat/completions`, { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await gatewayToken(state)}` }, body: JSON.stringify(chatBody) });
    assert.equal(response.status, 503); assert.equal(response.headers.get("retry-after"), "1");
    assert.equal(((await response.json()) as any).error.type, "server_error"); assert.equal(calls, 0);
  } finally { server.closeAllConnections(); server.close(); }
});

test("subscription routes drop temperature and top_p, say so in a header, and keep the output limit provider-managed", async () => {
  const seen: ResponsesRequest[] = [];
  const gateway = await chatGateway(recording(seen), "codex-subscription");
  try {
    const response = await gateway.post({ ...chatBody, temperature: 0.3, top_p: 0.9, max_tokens: 64 });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-gateway-ignored-parameters"), "temperature,top_p");
    assert.equal(response.headers.get("x-gateway-output-limit"), "provider-managed");
    assert.equal(seen[0]!.temperature, undefined); assert.equal(seen[0]!.top_p, undefined); assert.equal(seen[0]!.max_output_tokens, undefined);
    const plain = await gateway.post({ ...chatBody, top_p: 0.5 });
    assert.equal(plain.headers.get("x-gateway-ignored-parameters"), "top_p", "only the parameters that were sent are named");
    const stop = await gateway.post({ ...chatBody, stop: ["END"] });
    assert.equal(stop.status, 400); assert.equal(((await stop.json()) as any).error.type, "invalid_request_error");
  } finally { await gateway.close(); }
});

test("sampling routes keep temperature and stop, and report no ignored parameters", async () => {
  const seen: ResponsesRequest[] = [];
  const gateway = await chatGateway(recording(seen), "chat-completions-api");
  try {
    const response = await gateway.post({ ...chatBody, temperature: 0.3, top_p: 0.9, stop: ["END"], max_tokens: 64 });
    assert.equal(response.status, 200); assert.equal(response.headers.get("x-gateway-ignored-parameters"), null); assert.equal(response.headers.get("x-gateway-output-limit"), null);
    assert.equal(seen[0]!.temperature, 0.3); assert.equal(seen[0]!.top_p, 0.9); assert.deepEqual(seen[0]!.stop, ["END"]); assert.equal(seen[0]!.max_output_tokens, 64);
  } finally { await gateway.close(); }
});

test("disabled parallel calls, which Continue sends with every tool list, are dropped and named where a route cannot enforce them", async () => {
  for (const kind of ["claude-subscription", "copilot-subscription"] as const) {
    const seen: ResponsesRequest[] = [];
    const gateway = await chatGateway(recording(seen), kind);
    try {
      const response = await gateway.post({ ...chatBody, parallel_tool_calls: false });
      assert.equal(response.status, 200); assert.equal(response.headers.get("x-gateway-ignored-parameters"), "parallel_tool_calls");
      assert.equal(seen[0]!.parallel_tool_calls, undefined);
    } finally { await gateway.close(); }
  }
});

test("routes that cannot honour a parameter refuse it by name, not silently", async () => {
  const chat = await chatGateway(answer, "chat-completions-api");
  try {
    assert.equal((await chat.post({ ...chatBody, service_tier: "priority" })).status, 400);
    assert.equal((await chat.post({ ...chatBody, service_tier: "default" })).status, 200);
  } finally { await chat.close(); }
});

test("refused fields fail before inference with a 400 that names the field", async () => {
  let calls = 0;
  const gateway = await chatGateway({ async *infer() { calls++; yield { type: "done", usage }; } });
  try {
    const refused = await gateway.post({ ...chatBody, response_format: { type: "json_schema", json_schema: { name: "x" } } });
    assert.equal(refused.status, 400);
    const body = await refused.json() as any;
    assert.equal(body.error.type, "invalid_request_error"); assert.match(body.error.message, /"response_format"/);
    assert.equal(calls, 0);
  } finally { await gateway.close(); }
});

test("inline images reach a vision route, and remote image URLs are refused", async () => {
  const seen: ResponsesRequest[] = [];
  const gateway = await chatGateway(recording(seen));
  try {
    const image = { role: "user", content: [{ type: "text", text: "what is this" }, { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }] };
    assert.equal((await gateway.post({ ...chatBody, messages: [image] })).status, 200);
    assert.deepEqual((seen[0]!.input as any[])[0].content[1], { type: "input_image", image_url: `data:image/png;base64,${png}` });
    const remote = await gateway.post({ ...chatBody, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }] });
    assert.equal(remote.status, 400); assert.match(((await remote.json()) as any).error.message, /inline base64 data URIs/);
  } finally { await gateway.close(); }
});

test("the OpenAI model list adds created and context_length, hides picker-hidden aliases, and detail accepts slashes", async () => {
  const gateway = await chatGateway(answer, "responses-api", {
    models: { alias: "upstream", hidden: "upstream", "team/model": "upstream" },
    provider: { modelMetadata: { alias: { contextWindow: 128000, releasedAt: 1700000000 }, hidden: { pickerHidden: true } } } });
  try {
    const list = await (await gateway.get("/v1/models")).json() as any;
    assert.equal(list.object, "list");
    const byId = Object.fromEntries(list.data.map((row: any) => [row.id, row]));
    assert.deepEqual(Object.keys(byId).sort(), ["alias", "team/model"], "a picker-hidden alias stays out of the list");
    assert.deepEqual(byId.alias, { id: "alias", object: "model", created: 1700000000, owned_by: "test", context_length: 128000 });
    assert.deepEqual(byId["team/model"], { id: "team/model", object: "model", created: 0, owned_by: "test" }, "unknown fields are absent, not placeholders");
    const detail = await gateway.get("/v1/models/alias");
    assert.equal(detail.status, 200); assert.equal(((await detail.json()) as any).object, "model");
    assert.equal((await gateway.get("/v1/models/team%2Fmodel")).status, 200);
    assert.equal((await gateway.get("/v1/models/team/model")).status, 200);
    assert.equal((await gateway.get("/v1/models/hidden")).status, 200, "a hidden alias still resolves when named");
    const missing = await gateway.get("/v1/models/nope");
    assert.equal(missing.status, 404); assert.equal(((await missing.json()) as any).error.code, "model_not_found");
  } finally { await gateway.close(); }
});

test("Anthropic clients keep the Anthropic model shapes", async () => {
  const gateway = await chatGateway(answer);
  try {
    const headers = { "x-api-key": gateway.token };
    const list = await gateway.get("/v1/models", headers);
    const body = await list.json() as any;
    assert.equal(body.type, "list"); assert.equal(body.object, undefined);
    const detail = await gateway.get("/v1/models/alias", { "anthropic-version": "2023-06-01", Authorization: `Bearer ${gateway.token}` });
    assert.equal(detail.status, 404); assert.equal(((await detail.json()) as any).type, "error");
  } finally { await gateway.close(); }
});
