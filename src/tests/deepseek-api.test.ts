import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gatewayToken, type ProviderConfig } from "../config.js";
import { discoverModels, loadDiscoveredModels, modelCatalog } from "../catalog.js";
import { deepSeekReasoningInput } from "../providers/deepseek-reasoning.js";
import { isDeepSeekApi } from "../providers/api-routing.js";
import { ResponsesAPI } from "../providers/responses-api.js";
import { MessagesWriter } from "../protocol/messages.js";
import { ResponsesWriter } from "../protocol/responses.js";
import { restoreReasoning, wrapReasoning } from "../protocol/reasoning-state.js";
import { startGateway } from "../server.js";

const env = "GATEWAY_DEEPSEEK_FIXTURE";
const config = (): ProviderConfig => ({ id: "deepseek", type: "responses-api", baseUrl: "https://api.deepseek.com", apiKeyEnv: env,
  models: { "deepseek/deepseek-flash": "deepseek-flash" }, modelMetadata: { "deepseek/deepseek-flash": { reasoningEfforts: ["low", "high", "max"] } } });
const sse = (values: unknown[]) => new Response(values.map(value => `data: ${JSON.stringify(value)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
const reasoning = { type: "reasoning", id: "rs_1", status: "completed", content: [{ type: "reasoning_text", text: "private thought" }] };
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "{}", status: "completed" };
const callReply = () => sse([
  { type: "response.output_item.added", item: { type: "reasoning", id: "rs_1", status: "in_progress", content: [] } },
  { type: "response.reasoning_text.delta", item_id: "rs_1", delta: "private thought" },
  { type: "response.output_item.done", item: reasoning },
  { type: "response.output_item.done", item: call },
  { type: "response.completed", response: { status: "completed", output: [reasoning, call], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 7 } } } },
]);
const textReply = () => sse([
  { type: "response.output_text.delta", delta: "done" },
  { type: "response.completed", response: { status: "completed", usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } },
]);
const tools = [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }];

async function start(t: test.TestContext, state: string) {
  const gateway = await startGateway({ version: 1, port: 0, stateDirectory: state, providers: [config()] });
  t.after(async () => { gateway.closeAllConnections(); await new Promise<void>(done => gateway.close(() => done())); });
  return `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
}

function mockUpstream(t: test.TestContext, original: typeof fetch) {
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.deepseek.com/")) {
      if (url.endsWith("/models")) return Response.json({ data: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576, input_modalities: ["text"], effort: { supported_levels: ["low", "high", "max"], default_level: "high" } }] });
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return bodies.length === 1 ? callReply() : textReply();
    }
    return original(input, init);
  });
  return bodies;
}

async function callGateway(base: string, state: string, payload: unknown, headers: Record<string, string>) {
  const res = await fetch(`${base}/v1/responses`, { method: "POST", headers: { ...headers, Authorization: `Bearer ${await gatewayToken(state)}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 300));
  return JSON.parse(text);
}

test("Responses tool loop keeps reasoning across turns without leaking the seal or summary", async t => {
  const previous = process.env[env]; process.env[env] = "fixture-only"; const state = await mkdtemp(join(tmpdir(), "deepseek-"));
  t.after(async () => { await rm(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  const original = globalThis.fetch; const bodies = mockUpstream(t, original);
  const base = await start(t, state); const headers: Record<string, string> = {};
  const first = await callGateway(base, state, { model: "deepseek/deepseek-flash", tools, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }] }, headers) as { output: Array<Record<string, unknown>>; usage: { input_tokens_details?: { cached_tokens?: number } } };
  const sealed = first.output.find(item => item.type === "reasoning") as Record<string, unknown> | undefined;
  assert.ok(sealed, "reasoning item returned"); assert.equal(typeof sealed.encrypted_content, "string"); assert.ok(String(sealed.encrypted_content).startsWith("gws1:"));
  assert.equal(sealed.content, undefined); assert.equal(first.usage.input_tokens_details?.cached_tokens, 7);
  const second = await callGateway(base, state, { model: "deepseek/deepseek-flash", tools, input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }, ...first.output,
    { type: "function_call_output", call_id: "call_1", output: "ok" }] }, headers) as { output_text: string };
  assert.equal(second.output_text, "done");
  assert.equal(bodies.length, 2);
  const replay = (bodies[1].input as Array<Record<string, unknown>>).find(item => item.type === "reasoning")!;
  assert.deepEqual(replay.content, [{ type: "reasoning_text", text: "private thought" }]);
  assert.equal(replay.encrypted_content, undefined); assert.equal(replay.summary, undefined);
  assert.equal(JSON.stringify(bodies[1]).includes("gws1:"), false);
});

test("Messages tool loop round-trips reasoning through redacted_thinking", async t => {
  const previous = process.env[env]; process.env[env] = "fixture-only"; const state = await mkdtemp(join(tmpdir(), "deepseek-"));
  t.after(async () => { await rm(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  const original = globalThis.fetch; const bodies = mockUpstream(t, original);
  const base = await start(t, state);
  const headers = { Authorization: `Bearer ${await gatewayToken(state)}`, "Content-Type": "application/json", "x-api-key": await gatewayToken(state) };
  const request = async (messages: unknown) => {
    const res = await fetch(`${base}/v1/messages`, { method: "POST", headers, body: JSON.stringify({ model: "deepseek/deepseek-flash", max_tokens: 100, tools: [{ name: "lookup", input_schema: { type: "object", properties: {} } }], messages }) });
    assert.equal(res.status, 200); return res.json() as Promise<{ content: Array<Record<string, unknown>> }>;
  };
  const first = await request([{ role: "user", content: "go" }]);
  assert.equal(first.content.filter(block => block.type === "redacted_thinking").length, 1);
  assert.ok(String((first.content[0] as { data?: string }).data).startsWith("gws1:"));
  assert.equal(first.content[1].type, "tool_use");
  const second = await request([{ role: "user", content: "go" }, { role: "assistant", content: first.content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "ok" }] }]);
  assert.equal(second.content[0].type, "text");
  const replay = (bodies[1].input as Array<Record<string, unknown>>).find(item => item.type === "reasoning")!;
  assert.deepEqual(replay.content, [{ type: "reasoning_text", text: "private thought" }]);
  assert.equal(JSON.stringify(bodies[1]).includes("gws1:"), false);
});

test("a restart between turns still replays reasoning", async t => {
  const previous = process.env[env]; process.env[env] = "fixture-only"; const state = await mkdtemp(join(tmpdir(), "deepseek-"));
  t.after(async () => { await rm(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  const original = globalThis.fetch; const bodies = mockUpstream(t, original);
  const base1 = await start(t, state); const headers: Record<string, string> = {};
  const first = await callGateway(base1, state, { model: "deepseek/deepseek-flash", tools, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }] }, headers) as { output: Array<Record<string, unknown>> };
  // Second gateway instance on the same state directory, after the first is closed by the test teardown order.
  const gateway2 = await startGateway({ version: 1, port: 0, stateDirectory: state, providers: [config()] });
  t.after(async () => { gateway2.closeAllConnections(); await new Promise<void>(done => gateway2.close(() => done())); });
  const base2 = `http://127.0.0.1:${(gateway2.address() as { port: number }).port}`;
  await callGateway(base2, state, { model: "deepseek/deepseek-flash", tools, input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }, ...first.output,
    { type: "function_call_output", call_id: "call_1", output: "ok" }] }, headers);
  assert.deepEqual(((bodies[1].input as Array<Record<string, unknown>>).find(item => item.type === "reasoning") as Record<string, unknown>).content, [{ type: "reasoning_text", text: "private thought" }]);
});

test("state sealed for another route is not sent and effort drops to none", async t => {
  const previous = process.env[env]; process.env[env] = "fixture-only"; const state = await mkdtemp(join(tmpdir(), "deepseek-"));
  t.after(async () => { await rm(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  const original = globalThis.fetch; const bodies = mockUpstream(t, original);
  const base = await start(t, state);
  await callGateway(base, state, { model: "deepseek/deepseek-flash", tools, reasoning: { effort: "high" }, input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "reasoning", encrypted_content: "gws1:deadbeef:AAAA", summary: [] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }] }, {});
  assert.equal((bodies[0].input as Array<Record<string, unknown>>).some(item => item.type === "reasoning"), false);
  assert.equal((bodies[0].reasoning as Record<string, unknown>).effort, "none");
});

test("missing reasoning with tools sets effort none, without tools it does not", async t => {
  const previous = process.env[env]; process.env[env] = "fixture-only";
  t.after(() => { if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input).startsWith("https://api.deepseek.com/")) { bodies.push(JSON.parse(String(init?.body))); return textReply(); }
    throw new Error("unexpected fetch");
  });
  const provider = new ResponsesAPI(config());
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }];
  for await (const _ of provider.infer({ model: "deepseek-flash", tools: tools as never, reasoning: { effort: "high" }, input: input as never }, new AbortController().signal)) { /* drain */ }
  for await (const _ of provider.infer({ model: "deepseek-flash", reasoning: { effort: "high" }, input: input as never }, new AbortController().signal)) { /* drain */ }
  assert.equal((bodies[0].reasoning as Record<string, unknown>).effort, "none");
  assert.equal((bodies[1].reasoning as Record<string, unknown>).effort, "high");
  assert.equal(deepSeekReasoningInput([{ type: "reasoning", encrypted_content: "gws1:x:AAAA" }]).length, 0);
});

test("custom and namespaced tools round-trip through the ds wire names", async t => {
  const previous = process.env[env]; process.env[env] = "fixture-only"; const state = await mkdtemp(join(tmpdir(), "deepseek-"));
  t.after(async () => { await rm(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  const original = globalThis.fetch;
  const namespaceTools = [{ type: "namespace", name: "workspace", tools: [{ type: "custom", name: "patch", format: { type: "text" } }] }];
  const directBodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input).startsWith("https://api.deepseek.com/")) { directBodies.push(JSON.parse(String(init?.body))); return sse([
      { type: "response.output_item.done", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "n9_workspace_patch", arguments: JSON.stringify({ input: "*** patch" }), status: "completed" } },
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]); }
    return original(input, init);
  });
  const events: unknown[] = [];
  for await (const event of new ResponsesAPI(config()).infer({ model: "deepseek-flash", tools: namespaceTools as never, input: "patch" }, new AbortController().signal)) events.push(event);
  const wire = directBodies[0].tools as Array<Record<string, unknown>>;
  assert.equal(wire.length, 1); assert.equal(wire[0].type, "function"); assert.equal(wire[0].name, "n9_workspace_patch");
  const toolEvent = events.find(event => (event as { type?: string }).type === "tool") as { call: { type: string; function: { name: string; arguments: string } } } | undefined;
  assert.ok(toolEvent); assert.equal(toolEvent.call.function.name, "patch"); assert.equal(JSON.parse(toolEvent.call.function.arguments).input, "*** patch");
});

test("catalog reads DeepSeek effort levels and default", async t => {
  const previous = process.env[env]; process.env[env] = "fixture-only";
  t.after(() => { if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576, input_modalities: ["text"], effort: { supported_levels: ["low", "high", "max"], default_level: "high" } }] }));
  const provider = { ...config(), models: {}, modelMetadata: {} };
  const discovered = await discoverModels(provider);
  const [model] = discovered;
  loadDiscoveredModels(provider, discovered);
  assert.deepEqual(model.metadata.reasoningEfforts, ["low", "high", "max"]);
  assert.equal(model.metadata.defaultReasoningEffort, "high");
  assert.equal(modelCatalog({ version: 1, stateDirectory: "/tmp/unused", port: 0, providers: [provider] } as never).models[0].default_reasoning_level, "high");
});

test("isDeepSeekApi rejects lookalike URLs", () => {
  for (const value of ["https://api.deepseek.com.example.com", "http://api.deepseek.com", "https://api.deepseek.com/anthropic", "https://user@api.deepseek.com", "https://api.deepseek.com/v1?x=1", undefined]) assert.equal(isDeepSeekApi({ baseUrl: value }), false, String(value));
  for (const value of ["https://api.deepseek.com", "https://api.deepseek.com/", "https://api.deepseek.com/v1", "https://api.deepseek.com/v1/"]) assert.equal(isDeepSeekApi({ baseUrl: value }), true, value);
});

test("another provider's Messages output has no redacted_thinking", () => {
  const emitted: Array<Record<string, unknown>> = [];
  const writer = new MessagesWriter("m", event => emitted.push(event as Record<string, unknown>));
  writer.begin();
  writer.accept({ type: "reasoning-state", item: { type: "reasoning", id: "rs_1", encrypted_content: "plain-unsealed", summary: [] } });
  writer.accept({ type: "text", text: "hello" });
  writer.accept({ type: "done", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  assert.equal(JSON.stringify(writer.result()).includes("redacted_thinking"), false);
  assert.equal(emitted.some(event => event.type === "content_block_start" && (event.content_block as Record<string, unknown>)?.type === "redacted_thinking"), false);
});

test("tools declared only in additional_tools items still count as tools", async t => {
  const previous = process.env[env]; process.env[env] = "fixture-only";
  t.after(() => { if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return textReply(); });
  const input = [{ type: "additional_tools", tools }, { type: "message", role: "user", content: "go" }, { type: "message", role: "assistant", content: "hi" }, { type: "message", role: "user", content: "more" }];
  for await (const _ of new ResponsesAPI(config()).infer({ model: "deepseek-flash", reasoning: { effort: "high" }, input: input as never }, new AbortController().signal)) { /* drain */ }
  assert.equal((bodies[0].tools as unknown[]).length, 1);
  assert.equal((bodies[0].reasoning as Record<string, unknown>).effort, "none");
});

test("streamed thinking is shown once, and a hidden summary stays hidden while the reasoning still travels", async t => {
  const previous = process.env[env]; process.env[env] = "fixture-only";
  t.after(() => { if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  t.mock.method(globalThis, "fetch", async () => callReply());
  const run = async (summary?: string) => {
    const events: Array<Record<string, unknown>> = [];
    for await (const event of new ResponsesAPI(config()).infer({ model: "deepseek-flash", tools: tools as never, input: "go", ...(summary ? { reasoning: { summary } } : {}) }, new AbortController().signal)) events.push(event as never);
    return { shown: events.filter(event => event.type === "reasoning").map(event => event.text),
      item: events.filter(event => event.type === "reasoning-state").at(-1)!.item as Record<string, unknown> };
  };
  const visible = await run(); const hidden = await run("none");
  assert.deepEqual(visible.shown, ["private thought"]);
  assert.deepEqual(visible.item.summary, [{ type: "summary_text", text: "private thought" }]);
  assert.deepEqual(hidden.shown, []); assert.deepEqual(hidden.item.summary, []);
  assert.equal(hidden.item.encrypted_content, "text:private thought");
});

test("a chat that moves to another route never carries DeepSeek's thoughts as text", () => {
  const home = "a".repeat(64); const other = "b".repeat(64);
  const sealed = wrapReasoning({ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "private thought" }], encrypted_content: "text:private thought" }, home);
  const user = { type: "message", role: "user", content: "go" }; const request = { model: "m", input: [user, sealed] } as never;
  assert.deepEqual(restoreReasoning(request, other).input, [user]);
  assert.deepEqual(restoreReasoning(request, other, { preserveSummaries: true }).input, [user]);
  assert.equal(((restoreReasoning(request, home).input as unknown[])[1] as Record<string, unknown>).encrypted_content, "text:private thought");
  // Any other provider's public summary keeps its present behavior.
  const opaque = wrapReasoning({ type: "reasoning", id: "rs_2", summary: [{ type: "summary_text", text: "public" }], encrypted_content: "opaque" }, home);
  assert.deepEqual(restoreReasoning({ model: "m", input: [opaque] } as never, other).input, [{ type: "message", role: "assistant", content: "public" }]);
});

test("an empty thought is still a returned thought, so thinking stays on", async t => {
  const previous = process.env[env]; process.env[env] = "fixture-only";
  t.after(() => { if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  for (const content of [[], [{ type: "reasoning_text", text: "" }]]) {
    const bodies: Array<Record<string, unknown>> = []; const empty = { ...reasoning, content };
    const mock = t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body)));
      return bodies.length > 1 ? textReply() : sse([{ type: "response.output_item.done", item: empty }, { type: "response.output_item.done", item: call }, { type: "response.completed", response: { status: "completed", output: [empty, call] } }]); });
    const provider = new ResponsesAPI(config()); let state: Record<string, unknown> | undefined;
    for await (const event of provider.infer({ model: "deepseek-flash", tools: tools as never, input: "go" }, new AbortController().signal)) if (event.type === "reasoning-state") state = event.item;
    const input = [{ type: "message", role: "user", content: "go" }, state, call, { type: "function_call_output", call_id: "call_1", output: "ok" }];
    for await (const _ of provider.infer({ model: "deepseek-flash", tools: tools as never, reasoning: { effort: "high" }, input: input as never }, new AbortController().signal)) { /* drain */ }
    assert.equal((bodies[1].reasoning as Record<string, unknown>).effort, "high");
    assert.deepEqual((bodies[1].input as unknown[])[1], { type: "reasoning", content: [{ type: "reasoning_text", text: "" }] });
    mock.mock.restore();
  }
});

test("reasoning reaches a streaming client before the tool call, once, in both protocols", () => {
  const item = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "private thought" }], encrypted_content: "gws1:x:sealed" };
  const events = [
    { type: "reasoning-state", deepseekReasoning: true, item: { type: "reasoning", id: "rs_1", summary: [] } },
    { type: "reasoning", id: "rs_1", summaryIndex: 0, text: "private thought" },
    { type: "reasoning-state", deepseekReasoning: true, item },
    { type: "tool", call: { id: "call_1", type: "function", responseTool: { type: "function", name: "lookup" }, function: { name: "lookup", arguments: "{}" } } },
    { type: "reasoning-state", deepseekReasoning: true, item },
    { type: "done", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
  ];
  const frames: Array<Record<string, unknown>> = [];
  const responses = new ResponsesWriter("m", frame => frames.push(frame as never)); responses.begin(); for (const event of events) responses.accept(event as never);
  const done = frames.filter(frame => frame.type === "response.output_item.done").map(frame => frame.item as Record<string, unknown>);
  assert.deepEqual(done.map(entry => entry.type), ["reasoning", "function_call"]);
  assert.equal(done[0].encrypted_content, "gws1:x:sealed"); assert.deepEqual(done[0].summary, item.summary);
  frames.length = 0;
  const messages = new MessagesWriter("m", frame => frames.push(frame as never)); messages.begin(); for (const event of events) messages.accept(event as never);
  assert.deepEqual(frames.filter(frame => frame.type === "content_block_start").map(frame => [frame.index, (frame.content_block as Record<string, unknown>).type]), [[0, "redacted_thinking"], [1, "tool_use"]]);
  assert.equal(frames.filter(frame => frame.type === "content_block_stop").length, 2);
});
