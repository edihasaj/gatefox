import test from "node:test";
import assert from "node:assert/strict";
import { chatCompletionsIncludeUsage, chatCompletionsToResponses } from "../protocol/chat-completions-request.js";
import { CliContinuityUnavailable } from "../providers/cli-continuity.js";
import { ownsConversationHistory, ProviderError } from "../providers/provider.js";

// A 1x1 PNG, the smallest real image the inline-image check accepts.
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const base = { model: "alias", messages: [{ role: "user", content: "hello" }] };

/** The 400 message for a refused body. Every refusal must be an invalid_request, never a crash. */
function refusal(body: unknown): string {
  try { chatCompletionsToResponses(body); } catch (error) {
    assert.ok(error instanceof ProviderError, "a refusal is a ProviderError");
    assert.equal(error.code, "invalid_request"); assert.equal(error.status, 400);
    return error.message;
  }
  throw new Error("expected the request to be refused");
}

test("converts a multi-turn tool conversation in order, keeping text before calls", () => {
  const converted = chatCompletionsToResponses({ model: "alias", stream: true, max_completion_tokens: 50, stop: "END", reasoning_effort: "low",
    messages: [
      { role: "system", content: "rules" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "Checking", tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":1}' } }] },
      { role: "tool", tool_call_id: "call_1", name: "lookup", content: "42" },
      { role: "assistant", content: "It is 42" },
    ],
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" }, strict: true } }] });
  assert.deepEqual(converted.input, [
    { type: "message", role: "system", content: [{ type: "input_text", text: "rules" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking" }] },
    { type: "function_call", call_id: "call_1", name: "lookup", arguments: '{"q":1}' },
    { type: "function_call_output", call_id: "call_1", name: "lookup", output: "42" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "It is 42" }] },
  ]);
  assert.deepEqual(converted.tools, [{ type: "function", name: "lookup", parameters: { type: "object" } }]);
  assert.equal(converted.max_output_tokens, 50); assert.deepEqual(converted.stop, ["END"]);
  assert.deepEqual(converted.reasoning, { effort: "low", summary: "auto" }); assert.equal(converted.stream, true); assert.equal(converted.model, "alias");
});

test("null is the same as absent, neutral values are dropped, and usage is read from stream_options", () => {
  const body = { ...base, user: "u", metadata: { a: 1 }, store: true, seed: 1, verbosity: "low", safety_identifier: "s", prompt_cache_retention: "24h",
    n: 1, logprobs: false, top_logprobs: null, frequency_penalty: 0, presence_penalty: 0, logit_bias: {}, stream_options: { include_usage: true },
    functions: null, function_call: null, audio: null, response_format: { type: "text" }, extra_null: null, tool_choice: null, tools: null, temperature: null,
    modalities: ["text"] };
  assert.deepEqual(chatCompletionsToResponses(body), { model: "alias", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] });
  assert.equal(chatCompletionsIncludeUsage(body), true);
  assert.equal(chatCompletionsIncludeUsage({ ...base, stream_options: null }), false);
});

test("refuses fields it cannot carry, naming only top-level field names", () => {
  assert.match(refusal({ ...base, response_format: { type: "json_schema", json_schema: {} } }), /"response_format"/);
  assert.match(refusal({ ...base, response_format: { type: "json_object" } }), /"response_format"/);
  assert.match(refusal({ ...base, functions: [{ name: "f" }] }), /"functions"/);
  assert.match(refusal({ ...base, function_call: { name: "f" } }), /"function_call"/);
  assert.match(refusal({ ...base, audio: { voice: "alloy" } }), /"audio"/);
  assert.match(refusal({ ...base, modalities: ["text", "audio"] }), /"modalities"/);
  assert.match(refusal({ ...base, n: 2 }), /"n"/);
  assert.match(refusal({ ...base, logprobs: true }), /"logprobs"/);
  assert.match(refusal({ ...base, logit_bias: { "1": 5 } }), /"logit_bias"/);
  assert.match(refusal({ ...base, mystery: 1 }), /"mystery"/);
  assert.match(refusal({ ...base, stream_options: { include_usage: "yes" } }), /"stream_options"/);
  // A name outside the allowed form is not echoed; a value is never echoed either.
  assert.doesNotMatch(refusal({ ...base, "Weird-Field": 1 }), /Weird/);
  assert.doesNotMatch(refusal({ ...base, mystery: "sk-secret-value" }), /sk-secret/);
});

test("reasoning history is accepted, ignored and never becomes message text", () => {
  const converted = chatCompletionsToResponses({ ...base, messages: [
    { role: "user", content: "q" },
    { role: "assistant", content: "Answer", reasoning_content: "PRIVATE THOUGHT", reasoning: "PRIVATE TWO", reasoning_details: [{ text: "PRIVATE THREE" }], annotations: [] },
  ] });
  assert.deepEqual(converted.input.slice(1), [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Answer" }] }]);
  assert.equal(JSON.stringify(converted).includes("PRIVATE"), false);
});

test("tool replay must pair each call with exactly one result", () => {
  const call = (id: string) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "f", arguments: "{}" } }] });
  const result = (id: string) => ({ role: "tool", tool_call_id: id, content: "ok" });
  assert.match(refusal({ ...base, messages: [call("a"), result("a"), result("a")] }), /invalid or unsupported/);
  assert.match(refusal({ ...base, messages: [result("ghost")] }), /invalid or unsupported/);
  assert.match(refusal({ ...base, messages: [call("a"), { role: "user", content: "hi" }] }), /invalid or unsupported/);
  assert.match(refusal({ ...base, messages: [call("a"), result("a"), call("a"), result("a")] }), /invalid or unsupported/);
});

test("empty call arguments mean an empty object, and empty content with calls is valid", () => {
  const converted = chatCompletionsToResponses({ ...base, messages: [
    { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "" } }] },
    { role: "tool", tool_call_id: "c", content: [{ type: "text", text: "ok" }] },
  ] });
  assert.deepEqual(converted.input, [
    { type: "function_call", call_id: "c", name: "f", arguments: "{}" },
    { type: "function_call_output", call_id: "c", name: "f", output: [{ type: "input_text", text: "ok" }] },
  ]);
});

test("a historical call to a tool no longer declared is accepted", () => {
  const converted = chatCompletionsToResponses({ ...base, messages: [
    { role: "assistant", content: null, tool_calls: [{ id: "old", type: "function", function: { name: "gone", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "old", content: "done" },
  ] });
  assert.equal(converted.tools, undefined);
  assert.equal((converted.input as Array<{ name?: string }>)[0]!.name, "gone");
});

test("images: inline data is kept, remote URLs are refused by name of the rule", () => {
  const converted = chatCompletionsToResponses({ ...base, messages: [{ role: "user", content: [
    { type: "text", text: "see" }, { type: "image_url", image_url: { url: `data:image/png;base64,${png}`, detail: "low" } }] }] });
  assert.deepEqual(converted.input, [{ type: "message", role: "user", content: [
    { type: "input_text", text: "see" }, { type: "input_image", image_url: `data:image/png;base64,${png}`, detail: "low" }] }]);
  assert.match(refusal({ ...base, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }] }), /inline base64 data URIs/);
});

test("a tool result keeps its image, as Zed returns one", () => {
  const url = `data:image/png;base64,${png}`;
  const converted = chatCompletionsToResponses({ ...base, messages: [
    { role: "assistant", tool_calls: [{ id: "c", type: "function", function: { name: "shot", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c", content: [{ type: "text", text: "screen" }, { type: "image_url", image_url: { url } }] },
  ] });
  assert.deepEqual((converted.input as unknown[])[1], { type: "function_call_output", call_id: "c", name: "shot",
    output: [{ type: "input_text", text: "screen" }, { type: "input_image", image_url: url }] });
});

test("a chat client that names its conversation may replace its own history", () => {
  const request = chatCompletionsToResponses(base);
  assert.equal(ownsConversationHistory(request, { clientProtocol: "chat", sessionId: "s" }), true);
  assert.equal(ownsConversationHistory(request, { clientProtocol: "chat" }), false);
  assert.equal(ownsConversationHistory(request, { clientProtocol: "chat", sessionId: "s", threadId: "t" }), false);
  assert.equal(ownsConversationHistory(request, { clientProtocol: "messages", sessionId: "s" }), false);
  assert.equal(ownsConversationHistory({ ...request, client_metadata: { session_id: "s" } }, { clientProtocol: "messages", sessionId: "s" }), true);
  assert.equal(ownsConversationHistory(request, { clientProtocol: "responses", sessionId: "s" }), false);
});

test("tools are functions only, and tool_choice names a declared tool", () => {
  assert.match(refusal({ ...base, tools: [{ type: "custom", custom: { name: "x" } }] }), /"tools"/);
  const tools = [{ type: "function", function: { name: "lookup" } }];
  assert.match(refusal({ ...base, tools, tool_choice: { type: "function", function: { name: "missing" } } }), /"tool_choice"/);
  assert.deepEqual(chatCompletionsToResponses({ ...base, tools, tool_choice: { type: "function", function: { name: "lookup" } } }).tool_choice, { type: "function", name: "lookup" });
  assert.equal(chatCompletionsToResponses({ ...base, tools, tool_choice: "required" }).tool_choice, "required");
});

test("numeric controls are range-checked, and pass-through controls keep their values", () => {
  assert.match(refusal({ ...base, temperature: 2.5 }), /"temperature"/);
  assert.match(refusal({ ...base, top_p: 1.5 }), /"top_p"/);
  assert.match(refusal({ ...base, max_tokens: 0 }), /"max_tokens"/);
  assert.match(refusal({ ...base, reasoning_effort: "extreme" }), /"reasoning_effort"/);
  const converted = chatCompletionsToResponses({ ...base, temperature: 0.2, top_p: 0.9, parallel_tool_calls: false, prompt_cache_key: "k", service_tier: "flex" });
  assert.deepEqual([converted.temperature, converted.top_p, converted.parallel_tool_calls, converted.prompt_cache_key, converted.service_tier], [0.2, 0.9, false, "k", "flex"]);
});

test("completion limits prefer max_completion_tokens; stop takes at most four strings", () => {
  assert.equal(chatCompletionsToResponses({ ...base, max_tokens: 10, max_completion_tokens: 20 }).max_output_tokens, 20);
  assert.equal(chatCompletionsToResponses({ ...base, max_tokens: 10 }).max_output_tokens, 10);
  assert.match(refusal({ ...base, stop: ["a", "b", "c", "d", "e"] }), /"stop"/);
  assert.match(refusal({ ...base, stop: [""] }), /"stop"/);
});

test("an assistant turn stopped before any output is skipped, so the chat can go on", () => {
  for (const content of ["", null, undefined, []]) {
    const converted = chatCompletionsToResponses({ ...base, messages: [{ role: "user", content: "a" }, { role: "assistant", content }, { role: "user", content: "b" }] });
    assert.deepEqual((converted.input as Array<{ role: string }>).map(item => item.role), ["user", "user"]);
  }
});

test("cache_control hints are ignored wherever harnesses put them", () => {
  const cache_control = { type: "ephemeral" };
  const plain = { ...base, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [{ type: "function", function: { name: "f" } }] };
  const hinted = { ...base, messages: [{ role: "user", cache_control, content: [{ type: "text", text: "hi", cache_control }] }], tools: [{ type: "function", cache_control, function: { name: "f" } }] };
  assert.deepEqual(chatCompletionsToResponses(hinted), chatCompletionsToResponses(plain));
});

test("a chat without a conversation ID is told what to change", () => {
  assert.match(new CliContinuityUnavailable("Claude", "conversation_id_required").message, /session-id header, or set claudeSessions\.mode to replay/);
  assert.match(new CliContinuityUnavailable("Copilot", "conversation_id_required").message, /copilotSessions\.mode to oneshot/);
});

test("messages are required, and at least one must say something", () => {
  assert.match(refusal({ model: "alias" }), /"messages"/);
  assert.match(refusal({ model: "alias", messages: [] }), /"messages"/);
  assert.match(refusal({ model: "alias", messages: [{ role: "assistant" }] }), /"messages"/);
  assert.match(refusal({ model: "alias", messages: [{ role: "critic", content: "x" }] }), /invalid or unsupported/);
  assert.match(refusal({ model: "" , messages: base.messages }), /"model"/);
});
