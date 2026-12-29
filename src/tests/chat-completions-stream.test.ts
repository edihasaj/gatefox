import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ProviderError, type Provider } from "../providers/provider.js";
import type { ResponsesRequest, InferenceEvent } from "../protocol/types.js";
import { chatBody, chatGateway, chatStream, usage } from "./chat-completions-fixture.js";

const text: Provider = { async *infer() { yield { type: "text", text: "Hel" }; yield { type: "text", text: "lo" }; yield { type: "done", usage }; } };

test("streams data-only chunks: role first, content deltas, final stop chunk, then [DONE]", async () => {
  const gateway = await chatGateway(text);
  try {
    const response = await gateway.post({ ...chatBody, stream: true });
    assert.equal(response.status, 200); assert.match(response.headers.get("content-type")!, /text\/event-stream/);
    const { raw, data, done } = await chatStream(response);
    assert.equal(raw.includes("event:"), false, "Chat Completions frames carry no event line");
    assert.equal(done, true); assert.ok(raw.endsWith("data: [DONE]\n\n"));
    assert.deepEqual(data[0].choices[0].delta, { role: "assistant", content: "" });
    assert.equal(data.map(chunk => chunk.choices[0].delta.content ?? "").join(""), "Hello");
    const last = data.at(-1);
    assert.equal(last.choices[0].finish_reason, "stop"); assert.deepEqual(last.choices[0].delta, {});
    assert.match(data[0].id, /^chatcmpl-[0-9a-f]{32}$/);
    assert.ok(data.every(chunk => chunk.id === data[0].id && chunk.object === "chat.completion.chunk" && chunk.model === "alias" && Number.isInteger(chunk.created)));
    assert.equal(data.some(chunk => "usage" in chunk), false, "no usage chunk without include_usage");
  } finally { await gateway.close(); }
});

test("non-streaming answers are chat.completion objects with usage", async () => {
  const gateway = await chatGateway(text);
  try {
    const response = await gateway.post();
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.object, "chat.completion"); assert.equal(body.model, "alias");
    assert.deepEqual(body.choices, [{ index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }]);
    assert.deepEqual(body.usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
  } finally { await gateway.close(); }
});

test("include_usage adds a final chunk with no choices and the usage", async () => {
  const gateway = await chatGateway(text);
  try {
    const { data } = await chatStream(await gateway.post({ ...chatBody, stream: true, stream_options: { include_usage: true } }));
    const usageChunk = data.at(-1);
    assert.deepEqual(usageChunk.choices, []);
    assert.deepEqual(usageChunk.usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
    assert.equal(data.at(-2).choices[0].finish_reason, "stop");
  } finally { await gateway.close(); }
});

test("a two-turn tool loop replays the call and its result to the same route", async () => {
  const requests: ResponsesRequest[] = [];
  const gateway = await chatGateway({ async *infer(request) {
    requests.push(request);
    if (requests.length === 1) yield { type: "tool", call: { type: "function", id: "call_123", function: { name: "lookup", arguments: '{"value":7}' } } };
    else yield { type: "text", text: "Result is 14" };
    yield { type: "done", usage };
  } });
  try {
    const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: { value: { type: "integer" } } } } }];
    const first = await chatStream(await gateway.post({ ...chatBody, tools, stream: true }));
    const call = first.data.find(chunk => chunk.choices[0].delta.tool_calls)!.choices[0].delta.tool_calls[0];
    assert.equal(call.index, 0); assert.equal(call.id, "call_123"); assert.equal(call.type, "function");
    assert.equal(call.function.name, "lookup"); assert.equal(call.function.arguments, '{"value":7}');
    assert.equal(first.data.at(-1).choices[0].finish_reason, "tool_calls");
    const second = await gateway.post({ ...chatBody, tools, messages: [...chatBody.messages,
      { role: "assistant", content: null, tool_calls: [{ id: "call_123", type: "function", function: { name: "lookup", arguments: '{"value":7}' } }] },
      { role: "tool", tool_call_id: "call_123", content: "14" }] });
    assert.equal(second.status, 200);
    assert.equal(((await second.json()) as any).choices[0].message.content, "Result is 14");
    assert.equal(requests.length, 2);
    assert.ok((requests[1]!.input as any[]).some(item => item.type === "function_call_output" && item.call_id === "call_123" && item.output === "14"));
  } finally { await gateway.close(); }
});

test("parallel tool calls keep one stable index per call", async () => {
  const gateway = await chatGateway({ async *infer() {
    yield { type: "tool", call: { type: "function", id: "call_a", function: { name: "one", arguments: "{}" } } };
    yield { type: "tool", call: { type: "function", id: "call_b", function: { name: "two", arguments: '{"x":1}' } } };
    yield { type: "done", usage };
  } });
  try {
    const { data } = await chatStream(await gateway.post({ ...chatBody, stream: true, tools: [{ type: "function", function: { name: "one" } }, { type: "function", function: { name: "two" } }] }));
    const calls = data.flatMap(chunk => chunk.choices[0].delta.tool_calls ?? []);
    assert.deepEqual(calls.map(call => [call.index, call.id, call.function.name]), [[0, "call_a", "one"], [1, "call_b", "two"]]);
    const answer = await (await gateway.post({ ...chatBody, tools: [{ type: "function", function: { name: "one" } }, { type: "function", function: { name: "two" } }] })).json() as any;
    assert.equal(answer.choices[0].message.tool_calls.length, 2); assert.equal(answer.choices[0].finish_reason, "tool_calls");
    assert.equal(answer.choices[0].message.content, null);
  } finally { await gateway.close(); }
});

test("reasoning streams as reasoning_content, and sealed reasoning state is never exposed", async () => {
  const gateway = await chatGateway({ async *infer() {
    yield { type: "reasoning", text: "think it through" };
    yield { type: "reasoning-state", item: { type: "reasoning", id: "rs_1", encrypted_content: "gws1:SECRET-STATE", summary: [] }, deepseekReasoning: true } as InferenceEvent;
    yield { type: "text", text: "answer" };
    yield { type: "done", usage };
  } });
  try {
    const response = await gateway.post({ ...chatBody, stream: true });
    const { raw, data } = await chatStream(response);
    assert.equal(data.find(chunk => chunk.choices[0].delta.reasoning_content)!.choices[0].delta.reasoning_content, "think it through");
    assert.equal(raw.includes("gws1:"), false); assert.equal(raw.includes("SECRET-STATE"), false);
    const json = await (await gateway.post()).json() as any;
    assert.equal(json.choices[0].message.reasoning_content, "think it through");
    assert.equal(JSON.stringify(json).includes("SECRET-STATE"), false);
  } finally { await gateway.close(); }
});

test("two messages and two thoughts in one reply are separate paragraphs, streamed or not", async () => {
  const provider: Provider = { async *infer() {
    yield { type: "reasoning", text: "First ", summaryIndex: 0 }; yield { type: "reasoning", text: "thought", summaryIndex: 0 }; yield { type: "reasoning", text: "Second", summaryIndex: 1 };
    yield { type: "text", text: "Checking " }; yield { type: "text", text: "the file." }; yield { type: "message-done" };
    yield { type: "text", text: "Done." }; yield { type: "message-done" }; yield { type: "done", usage };
  } };
  const gateway = await chatGateway(provider);
  try {
    const { message } = ((await (await gateway.post()).json()) as any).choices[0];
    assert.equal(message.content, "Checking the file.\n\nDone."); assert.equal(message.reasoning_content, "First thought\n\nSecond");
    const { data } = await chatStream(await gateway.post({ ...chatBody, stream: true }));
    const joined = (key: string) => data.map(chunk => chunk.choices[0]?.delta?.[key] ?? "").join("");
    assert.equal(joined("content"), message.content); assert.equal(joined("reasoning_content"), message.reasoning_content);
  } finally { await gateway.close(); }
});

test("an output-limit stop is finish_reason length, and tools with a limit are refused", async () => {
  const limited: Provider = { async *infer() { yield { type: "text", text: "cut" }; yield { type: "done", usage, stopReason: "max_tokens" }; } };
  const gateway = await chatGateway(limited);
  try {
    const body = await (await gateway.post({ ...chatBody, max_tokens: 2 })).json() as any;
    assert.equal(body.choices[0].finish_reason, "length"); assert.equal(body.choices[0].message.content, "cut");
  } finally { await gateway.close(); }
  const tooMany: Provider = { async *infer() { yield { type: "tool", call: { type: "function", id: "c", function: { name: "f", arguments: "{}" } } }; yield { type: "done", usage, stopReason: "max_tokens" }; } };
  const refused = await chatGateway(tooMany);
  try { assert.equal((await refused.post()).status, 502); } finally { await refused.close(); }
});

test("a failure after the head ends the stream with an error object and no [DONE]", async () => {
  const gateway = await chatGateway({ async *infer() { yield { type: "text", text: "partial" }; throw new ProviderError("usage_limit", "Limit reached", 429); } });
  try {
    const { raw, data, done } = await chatStream(await gateway.post({ ...chatBody, stream: true }));
    assert.equal(done, false); assert.equal(raw.includes("[DONE]"), false);
    assert.deepEqual(data.at(-1).error, { message: "Limit reached", type: "rate_limit_error", param: null, code: "usage_limit" });
    assert.equal(data.some(chunk => chunk.choices?.[0]?.finish_reason), false, "a failed answer never reports a finish reason");
  } finally { await gateway.close(); }
});

test("a context overflow before the head is a 400 that keeps the context_length_exceeded code", async () => {
  const overflow = new ProviderError("context_length_exceeded", "Upstream context limit", 400, { contextTokens: { used: 9000, maximum: 8192 } });
  const gateway = await chatGateway({ async *infer(): AsyncGenerator<InferenceEvent> { throw overflow; } });
  try {
    const response = await gateway.post();
    assert.equal(response.status, 400);
    const body = await response.json() as any;
    assert.equal(body.error.code, "context_length_exceeded"); assert.equal(body.error.type, "invalid_request_error");
    assert.match(body.error.message, /maximum context length is 8192 tokens/); assert.match(body.error.message, /9000 tokens/);
  } finally { await gateway.close(); }
});

test("a quiet stream sends the keep-alive comment, not an event", async () => {
  const gateway = await chatGateway({ async *infer(_request, signal) { await delay(120, undefined, { signal }); yield { type: "done", usage }; } }, "responses-api", { heartbeatMs: 5 });
  try {
    const { raw, done } = await chatStream(await gateway.post({ ...chatBody, stream: true }));
    assert.match(raw, /: keep-alive\n\n/); assert.equal(raw.includes("event:"), false); assert.equal(done, true);
  } finally { await gateway.close(); }
});
