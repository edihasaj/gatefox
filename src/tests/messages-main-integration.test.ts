import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gatewayToken, type GatewayConfig, type ProviderKind } from "../config.js";
import { createGatewayHandler } from "../server.js";
import { flushRecords } from "../usage-ledger.js";
import type { InferenceContext, Provider } from "../providers/provider.js";
import { readEvents } from "../protocol/sse.js";
import type { WireEvent } from "../protocol/types.js";

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
const input = { model: "alias", max_tokens: 128, stream: true, messages: [{ role: "user", content: "hello" }] };
async function fixture(provider: Provider, type: ProviderKind = "responses-api") {
  const directory = await mkdtemp(join(tmpdir(), "gateway-messages-main-"));
  const config: GatewayConfig = { version: 1, port: 0, stateDirectory: directory, maxConcurrent: 1,
    providers: [{ id: "fixture", type, baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "TEST_UNUSED_KEY", models: { alias: "upstream" } }] };
  const handler = await createGatewayHandler(config, () => provider, undefined, { onFailure() {} });
  const server = createServer(handler.handle);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const token = await gatewayToken(directory);
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/messages`;
  return { handler,
    post: (body: unknown = input, headers: Record<string, string> = {}) => fetch(endpoint, { method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": token, ...headers }, body: JSON.stringify(body) }),
    close: async () => {
      handler.abortAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      // A request writes its usage row and telemetry after its stream ends, so the folder goes only once the handler is idle
      // and those writes are flushed; removing it earlier raced a late row into the usage folder (ENOTEMPTY).
      for (const until = Date.now() + 5000; !handler.isIdle() && Date.now() < until;) await delay(10);
      await flushRecords(); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}
async function collect(response: Response): Promise<WireEvent[]> {
  const events: WireEvent[] = []; for await (const event of readEvents(response.body!)) events.push(event); return events;
}

test("Messages retains routing context and upstream transport headers without leaking transport events", async () => {
  let context: InferenceContext | undefined;
  const gateway = await fixture({ emitsTransport: true, async *infer(_request, _signal, seen) {
    context = seen;
    yield { type: "transport", turnState: "gts1:provider-route" };
    yield { type: "text", text: "answer" }; yield { type: "done", usage };
  } });
  try {
    const response = await gateway.post({ ...input, thinking: { type: "adaptive" } }, {
      "session-id": "fixture-session", "thread-id": "fixture-thread", "x-codex-turn-state": "gts1:caller-route",
    });
    assert.equal(response.headers.get("x-codex-turn-state"), "gts1:provider-route");
    const events = await collect(response);
    assert.equal(events[0].type, "message_start"); assert.equal(events.at(-1)!.type, "message_stop");
    assert.equal(events.some(event => event.type === "transport" || event.type.startsWith("response.")), false);
    const { observeCacheUsage, callerCancelled, observeClientRebuild, ...routing } = context!;
    assert.equal(typeof observeCacheUsage, "function", "internal count-only observer stays separate from routing metadata");
    assert.equal(typeof observeClientRebuild, "function", "the client-rebuild signal is count-only, not routing metadata");
    assert.deepEqual(routing, { sessionId: "fixture-session", threadId: "fixture-thread", turnState: "gts1:caller-route", clientProtocol: "messages", adaptiveThinking: true });
  } finally { await gateway.close(); }
});

test("native Claude Code metadata reaches every provider as conversation routing, not user identity", async () => {
  const contexts: InferenceContext[] = [];
  const gateway = await fixture({ async *infer(_request, _signal, context) { contexts.push(context!); yield { type: "done", usage }; } });
  const session = "019a1234-5678-7890-abcd-0123456789ab";
  try {
    const native = { ...input, metadata: { user_id: JSON.stringify({ device_id: "private-device", account_uuid: "private-account", session_id: session }) } };
    await collect(await gateway.post(native));
    await collect(await gateway.post(native, { "session-id": "explicit" }));
    await collect(await gateway.post({ ...input, metadata: { user_id: "same-user" } }));
    assert.equal(contexts[0].sessionId, session);
    assert.equal(contexts[0].threadId, undefined);
    assert.equal(contexts[1].sessionId, "explicit");
    assert.equal(contexts[2].sessionId, undefined, "arbitrary user identity never joins conversations");
    assert.equal(JSON.stringify(contexts).includes("private-account"), false);
    assert.equal(JSON.stringify(contexts).includes("private-device"), false);
  } finally { await gateway.close(); }
});

test("Messages arriving after drain starts receive native retryable errors before inference", async () => {
  let calls = 0;
  const gateway = await fixture({ async *infer() { calls++; yield { type: "done", usage }; } });
  try {
    assert.equal(gateway.handler.beginDrain!(), 0);
    const response = await gateway.post();
    assert.equal(response.status, 503); assert.equal(response.headers.get("retry-after"), "1");
    const error = await response.json() as { type: string; error: { type: string }; request_id: string };
    assert.equal(error.type, "error"); assert.equal(error.error.type, "api_error");
    assert.equal(error.request_id, response.headers.get("request-id")); assert.equal(calls, 0);
  } finally { await gateway.close(); }
});

test("Messages drain rejects queued work while the admitted native stream finishes", { timeout: 10000 }, async () => {
  let calls = 0; let release!: () => void; let started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gateway = await fixture({ async *infer() { calls++; started(); await held; yield { type: "text", text: "done" }; yield { type: "done", usage }; } });
  try {
    const admitted = await gateway.post(); await entered;
    const queued = await gateway.post();
    assert.equal(gateway.handler.beginDrain!(), 1);
    const rejected = await collect(queued);
    assert.equal(rejected.at(-1)!.type, "error");
    assert.equal((rejected.at(-1)!.error as { type: string }).type, "api_error");
    assert.equal(rejected.some(event => event.type === "message_stop"), false);
    release(); assert.equal((await collect(admitted)).at(-1)!.type, "message_stop");
    assert.equal(calls, 1);
  } finally { release(); await gateway.close(); }
});

test("Claude Code's hint headers reach routing only on Messages, and a subagent gets its own conversation", async () => {
  const contexts: InferenceContext[] = [];
  const gateway = await fixture({ async *infer(_request, _signal, context) { contexts.push(context!); yield { type: "done", usage }; } });
  const session = "019a1234-5678-7890-abcd-0123456789ab";
  const native = { ...input, metadata: { user_id: JSON.stringify({ device_id: "d", account_uuid: "a", session_id: session }) } };
  try {
    await collect(await gateway.post(native, { "x-claude-code-request-class": "main" }));
    await collect(await gateway.post(native, { "x-claude-code-request-class": "auxiliary" }));
    await collect(await gateway.post(native, { "x-claude-code-request-class": "compaction", "x-claude-code-compaction": "manual" }));
    await collect(await gateway.post(native, { "x-claude-code-request-class": "subagent", "x-claude-code-agent-id": "agent-a" }));
    assert.deepEqual(contexts.map(context => context.requestKind), [undefined, "auxiliary", "compaction", undefined]);
    assert.deepEqual(contexts.slice(0, 3).map(context => context.sessionId), [session, session, session]);
    assert.ok(contexts[3].sessionId?.startsWith(`${session}:agent-`));
  } finally { await gateway.close(); }
});

test("a classifier request with no Claude route stays refused and never reaches a provider", async () => {
  let calls = 0;
  const gateway = await fixture({ async *infer() { calls++; yield { type: "done", usage }; } });
  try {
    const classifier = { model: "claude-sonnet-5", max_tokens: 64, stop_sequences: ["</severity>"], thinking: { type: "disabled" }, messages: [{ role: "user", content: "review" }] };
    const response = await gateway.post(classifier, { "x-claude-code-request-class": "auxiliary" });
    assert.equal(response.status, 400);
    assert.equal(calls, 0);
  } finally { await gateway.close(); }
});

for (const [kind, answers] of [["codex-subscription", false], ["claude-subscription", false], ["copilot-subscription", false], ["grok-subscription", false], ["gemini-subscription", false],
  ["responses-api", false], ["chat-completions-api", true], ["anthropic-api", true]] as const) {
  test(`without a Claude review, a model on a ${kind} route ${answers ? "answers as documented" : "never reviews its own action"}`, async () => {
    let calls = 0;
    const gateway = await fixture({ async *infer() { calls++; yield { type: "text", text: "<severity>0</severity>" }; yield { type: "done", usage }; } }, kind);
    try {
      // Claude Code 2.1.358's fallback. It carries no field that a route would refuse, so only the explicit rule stops it.
      const review = { model: "alias", max_tokens: 2112, system: [{ type: "text", text: "You are a security monitor for autonomous AI coding agents." }], messages: [{ role: "user", content: "<transcript>" }] };
      const response = await gateway.post(review, { "x-claude-code-request-class": "auxiliary" });
      assert.equal(response.status, answers ? 200 : 400); assert.equal(calls, answers ? 1 : 0);
      const reply = await response.text(); if (!answers) assert.match(reply, /cannot review its own actions/);
      const title = await gateway.post({ ...review, system: "Write a short title" }, { "x-claude-code-request-class": "auxiliary" });
      assert.equal(title.status, 200, "other side requests still run"); await title.text();
    } finally { await gateway.close(); }
  });
}

test("a backend with native review off refuses the classifier, so Desktop's frontend keeps its explicit settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-native-review-"));
  const config: GatewayConfig = { version: 1, port: 0, stateDirectory: directory, maxConcurrent: 1, providers: [{ id: "claude", type: "claude-subscription", models: { "claude/sonnet": "claude-sonnet-5" } }] };
  const handler = await createGatewayHandler(config, () => ({ async *infer() { yield { type: "done", usage }; } }), undefined, { onFailure() {}, claudeNativeReview: false });
  const server = createServer(handler.handle);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const classifier = { model: "claude-sonnet-5", max_tokens: 64, stop_sequences: ["</severity>"], thinking: { type: "disabled" }, messages: [{ role: "user", content: "review" }] };
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/messages`, { method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": await gatewayToken(directory), "x-claude-code-request-class": "auxiliary" }, body: JSON.stringify(classifier) });
    assert.equal(response.status, 400);
  } finally {
    handler.abortAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    for (const until = Date.now() + 5000; !handler.isIdle() && Date.now() < until;) await delay(10);
    await flushRecords(); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
