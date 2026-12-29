import test from "node:test";
import assert from "node:assert/strict";
import { ProviderError } from "../providers/provider.js";
import { messagesToResponses } from "../protocol/messages-request.js";
import { messagesProviderRequest } from "../protocol/messages-routing.js";

test("Messages service tiers reach the selected provider without changing effort", () => {
  const base = { model: "m", max_tokens: 1, messages: [{ role: "user", content: "x" }], output_config: { effort: "max" } };
  for (const service_tier of ["default", "priority", "flex"]) {
    const translated = messagesToResponses({ ...base, service_tier });
    assert.equal(translated.service_tier, service_tier);
    assert.deepEqual(translated.reasoning, { effort: "max" });
    for (const kind of ["claude-subscription", "codex-subscription", "responses-api"] as const) assert.equal(messagesProviderRequest(translated, kind).service_tier, service_tier);
    for (const kind of ["chat-completions-api", "anthropic-api", "grok-subscription"] as const) {
      if (service_tier === "default") assert.equal(messagesProviderRequest(translated, kind).service_tier, "default");
      else assert.throws(() => messagesProviderRequest(translated, kind), /^Error: service_tier: .+ routes do not support service tiers$/);
    }
  }
  for (const service_tier of [null, 1, "Fast", "priority ", "x".repeat(129)]) assert.throws(() => messagesToResponses({ ...base, service_tier }), ProviderError);
});

test("Messages request preserves ordered system blocks and native controls", () => {
  const request = messagesToResponses({
    model: "claude-test", max_tokens: 32, system: [{ type: "text", text: "Attribution", cache_control: { type: "ephemeral" } }, { type: "text", text: "Caller rules" }],
    messages: [{ role: "system", content: "Later rule" }, { role: "user", content: "hello" }],
    metadata: { user_id: "private-caller-id" }, context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
    thinking: { type: "adaptive", display: "omitted" }, output_config: { effort: "high" },
    tools: [{ name: "lookup", description: "Find a record", input_schema: { type: "object" } }],
    tool_choice: { type: "tool", name: "lookup", disable_parallel_tool_use: true },
  });
  assert.deepEqual(request.input, [
    { type: "message", role: "system", content: [{ type: "input_text", text: "Attribution" }] },
    { type: "message", role: "system", content: [{ type: "input_text", text: "Caller rules" }] },
    { type: "message", role: "system", content: [{ type: "input_text", text: "Later rule" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
  ]);
  assert.equal(request.max_output_tokens, 32); assert.deepEqual(request.reasoning, { effort: "high", summary: "none" });
  assert.deepEqual(request.tool_choice, { type: "function", name: "lookup" }); assert.equal(request.parallel_tool_calls, false);
  assert.equal(JSON.stringify(request).includes("private-caller-id"), false);
});

test("Messages request replays tool results and rejects lossy semantics", () => {
  const request = messagesToResponses({ model: "m", max_tokens: 1, cache_control: null, tools: [{ type: "custom", name: "lookup", input_schema: { type: "object" }, cache_control: null }], messages: [
    { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "lookup", input: { q: "x" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", is_error: true, content: "failed" }] },
  ] });
  assert.deepEqual(request.input, [
    { type: "function_call", call_id: "call_1", name: "lookup", arguments: '{"q":"x"}' },
    { type: "function_call_output", call_id: "call_1", name: "lookup", output: "[Tool error] failed" },
  ]);
  for (const value of [
    { model: "m", max_tokens: 1, messages: [{ role: "user", content: [{ type: "document", source: {} }] }] },
    { model: "m", max_tokens: 1, thinking: { type: "enabled", budget_tokens: 10 }, messages: [{ role: "user", content: "x" }] },
    { model: "m", max_tokens: 1, context_management: { edits: [{ type: "clear_thinking_20251015", keep: "none" }] }, messages: [{ role: "user", content: "x" }] },
  ]) assert.throws(() => messagesToResponses(value), ProviderError);
  assert.equal(messagesToResponses({ model: "m", messages: [{ role: "user", content: "x" }] }, { countTokens: true }).model, "m");
});

test("native empty tool results and optional control fields preserve their no-op meaning", () => {
  const request = messagesToResponses({ model: "m", max_tokens: 1, stop_sequences: [], cache_control: null,
    tools: [{ type: null, name: "lookup", input_schema: { type: "object" } }], messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "empty", name: "lookup", input: {} }], cache_control: null },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "empty" }] },
    ] });
  assert.equal(request.stop, undefined);
  assert.equal((request.input as Array<{ output?: unknown }>)[1].output, "");
  const base = { model: "m", max_tokens: 1, messages: [{ role: "user", content: "x" }] };
  assert.throws(() => messagesToResponses({ ...base, thinking: { type: "disabled" } }), ProviderError);
  assert.throws(() => messagesToResponses({ ...base, thinking: { type: "enabled" } }), ProviderError);
  assert.throws(() => messagesToResponses({ ...base, output_config: { format: { type: "json_schema" } } }), ProviderError);
  assert.throws(() => messagesToResponses({ ...base, context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }], unsupported: true } }), ProviderError);
});

test("per-message effort follows new user turns and preserves instruction text", () => {
  const user = { role: "user", content: "New input" };
  const assistant = { role: "assistant", content: "Earlier answer" };
  const override = (effort: string) => ({ role: "system", content: [], output_config: { effort } });
  const cases: Array<{ messages: unknown[]; expected: string }> = [
    { messages: [user], expected: "high" },
    { messages: [override("low"), user], expected: "low" },
    { messages: [user, override("medium")], expected: "medium" },
    { messages: [user, assistant, override("low")], expected: "high" },
    { messages: [user, assistant, override("low"), user], expected: "low" },
    { messages: [user, override("low"), assistant, user], expected: "low" },
    { messages: [user, assistant, override("low"), override("max"), user], expected: "max" },
    { messages: [user, assistant, override("low"), user, override("xhigh")], expected: "xhigh" },
    { messages: [user, override("low"), { role: "system", content: [], output_config: null }, { role: "system", content: [], output_config: {} }], expected: "low" },
  ];
  for (const { messages, expected } of cases) {
    const result = messagesToResponses({ model: "m", max_tokens: 1, output_config: { effort: "high" }, messages });
    assert.deepEqual(result.reasoning, { effort: expected });
  }
  const pending = messagesToResponses({ model: "m", max_tokens: 1, messages: [user, assistant, override("low")] });
  assert.equal(pending.reasoning, undefined);
  const preserved = messagesToResponses({ model: "m", max_tokens: 1, messages: [user,
    { role: "system", content: [{ type: "text", text: "Keep these instructions", cache_control: { type: "ephemeral" } }], output_config: { effort: "medium" } },
  ] });
  assert.deepEqual(preserved.input, [
    { type: "message", role: "user", content: [{ type: "input_text", text: "New input" }] },
    { type: "message", role: "system", content: [{ type: "input_text", text: "Keep these instructions" }] },
  ]);
  assert.deepEqual(preserved.reasoning, { effort: "medium" });
});

test("tool-result-only turns defer effort changes while mixed new input activates them", () => {
  const toolResult = { type: "tool_result", tool_use_id: "call", content: "found" };
  const history = [
    { role: "user", content: "Look it up" },
    { role: "system", content: [], output_config: { effort: "low" } },
    { role: "assistant", content: [{ type: "tool_use", id: "call", name: "lookup", input: {} }] },
    { role: "system", content: [], output_config: { effort: "high" } },
  ];
  const base = { model: "m", max_tokens: 1, tools: [{ name: "lookup", input_schema: { type: "object" } }] };
  const toolOnly = [...history, { role: "user", content: [toolResult] }, { role: "system", content: [], output_config: { effort: "max" } }];
  assert.deepEqual(messagesToResponses({ ...base, messages: toolOnly }).reasoning, { effort: "low" });
  assert.deepEqual(messagesToResponses({ ...base, messages: [...toolOnly, { role: "user", content: "Next task" }] }).reasoning, { effort: "max" });
  assert.deepEqual(messagesToResponses({ ...base, messages: [...history, { role: "user", content: [toolResult, { type: "text", text: "New instruction" }] }] }).reasoning, { effort: "high" });
});

test("display updates are advisory while unsupported effort and safeguards fail closed", () => {
  const base = { model: "m", max_tokens: 1, messages: [{ role: "user", content: "Task" }] };
  const result = messagesToResponses({ ...base, thinking: { type: "adaptive", display: "updates" } });
  assert.deepEqual(result.reasoning, { summary: "none" });
  for (const output_config of [{ effort: "adaptive" }, { effort: 1 }, { effort: null }, { budget: 100 }, { format: { type: "json_schema" } }]) {
    assert.throws(() => messagesToResponses({ ...base, messages: [...base.messages, { role: "system", content: [], output_config }] }), ProviderError);
  }
  for (const role of ["user", "assistant"]) {
    assert.throws(() => messagesToResponses({ ...base, messages: [{ role, content: "Text", output_config: { effort: "low" } }] }), ProviderError);
  }
  assert.throws(() => messagesToResponses({ ...base, thinking: { type: "adaptive", display: "unknown" } }), ProviderError);
  assert.throws(() => messagesToResponses({ ...base, safeguards: { enabled: true } }), ProviderError);
  assert.throws(() => messagesToResponses({ ...base, safeguards: { enabled: false } }), ProviderError);
});

const plain = { model: "m", max_tokens: 1, messages: [{ role: "user", content: "x" }] };
const asked = (part: unknown) => ({ ...plain, messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }, { role: "user", content: [{ type: "text", text: "z" }, part] }] });
const withTool = (tool: unknown) => ({ ...plain, tools: [{ name: "ok", input_schema: {} }, tool] });
const messageOf = (value: unknown): string => { try { messagesToResponses(value); } catch (error) { return (error as Error).message; } return "accepted"; };

test("each unsupported Claude feature is refused by name, with what to do instead", () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ ...plain, safeguards: [] }, /^safeguards: Extra inputs are not permitted\. .*CLAUDE_CODE_AUTO_MODE_SERVER=0/],
    [{ ...plain, mcp_servers: [] }, /^mcp_servers: Extra inputs are not permitted\. .*let the client run them/],
    [{ ...plain, top_k: 5 }, /^top_k: Extra inputs are not permitted\./],
    [{ ...plain, brand_new_field: true }, /^brand_new_field: Extra inputs are not permitted$/],
    [{ ...plain, thinking: { type: "disabled" } }, /^thinking\.type: .*cannot turn thinking off/],
    [{ ...plain, thinking: { type: "enabled", budget_tokens: 1024 } }, /^thinking\.type: .*fixed thinking budget; use 'adaptive' with output_config\.effort/],
    [{ ...plain, output_config: { format: { type: "json_schema" } } }, /^output_config\.format: Extra inputs are not permitted\. .*structured output/],
    [{ ...plain, context_management: { edits: [{ type: "clear_tool_uses_20250919" }] } }, /^context_management\.edits: GateFox does not edit the conversation/],
    [withTool({ name: "t", input_schema: {}, defer_loading: true }), /^tools\.1\.defer_loading: Extra inputs are not permitted\. .*tool search/],
    [withTool({ type: "web_search_20250305", name: "web_search", max_uses: 3 }), /^tools\.1\.type: Anthropic's built-in web_search tool is not available/],
    [withTool({ name: "ok", input_schema: {} }), /^tools\.1\.name: Tool names must be unique$/],
    [asked({ type: "document", source: {} }), /^messages\.2\.content\.1\.type: Documents and PDFs are not supported/],
    [asked({ type: "image", source: { type: "url", url: "https://example.com/private.png" } }), /^messages\.2\.content\.1\.source\.type: Images must be inline base64/],
    [asked({ type: "image", source: { type: "base64", media_type: "image/tiff", data: "AAAA" } }), /^messages\.2\.content\.1\.source: Image input must be PNG/],
    [asked({ type: "tool_use", id: "a", name: "ok", input: {} }), /^messages\.2\.content\.1\.type: tool_use is not allowed in a user message$/],
    [asked({ type: "tool_result", tool_use_id: "gone", content: "r" }), /^messages\.2\.content\.1\.tool_use_id: No earlier tool_use has this id$/],
    [asked({ text: "no type" }), /^messages\.2\.content\.1\.type: Field required$/],
    [asked({ type: "text", text: "t", citations: [{}] }), /^messages\.2\.content\.1\.citations: Citations are not supported/],
    [{ ...plain, tools: [{ name: "ok", input_schema: {} }], messages: [{ role: "assistant", content: [{ type: "tool_use", id: "a", name: "ok", input: {} }] }] }, /^messages\.0\.content\.0: This tool_use has no tool_result/],
    [{ ...plain, messages: [{ role: "assistant", content: [{ type: "tool_use", id: "a", name: "dropped", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "a" }] }] }, /^messages\.0\.content\.0\.name: .*keep declaring it$/],
    [{ ...plain, max_tokens: undefined }, /^max_tokens: Field required$/],
    ["text", /^request: Input should be an object$/],
  ];
  for (const [value, expected] of cases) assert.match(messageOf(value), expected);
});

test("a refusal repeats no value the caller sent, and no key that is not a field name", () => {
  const secret = "sk-private-value"; const id = `web_search_${secret}`;
  for (const value of [
    { ...plain, [secret]: 1 }, { ...plain, [`Bearer ${secret}`]: 1 }, { ...plain, ["a".repeat(65)]: 1 }, { ...plain, model: secret, stream: secret }, { ...plain, service_tier: secret.toUpperCase() },
    { ...plain, thinking: { type: secret } }, { ...plain, output_config: { effort: secret } }, { ...plain, tool_choice: { type: "tool", name: secret } }, { ...plain, metadata: { user_id: { secret } } },
    withTool({ type: id, name: secret }), withTool({ type: secret, name: secret }), asked({ type: secret }), asked({ type: "tool_result", tool_use_id: secret }), asked({ type: "image", source: { type: secret } }),
    asked({ type: "image", source: { type: "base64", media_type: secret, data: secret } }), { ...plain, messages: [{ role: secret, content: secret }] },
  ]) {
    const message = messageOf(value);
    assert.notEqual(message, "accepted"); assert.equal(message.toLowerCase().includes("private"), false, message); assert.equal(message.includes("aaaaa"), false, message);
  }
  assert.equal(messageOf({ ...plain, [secret]: 1 }), "request: Extra inputs are not permitted (one field name is not valid)");
  assert.match(messageOf({ ...plain, constructor: 1 }), /^constructor: Extra inputs are not permitted$/);
  assert.match(messageOf(asked({ type: "constructor" })), /This content type is not supported$/);
});

test("a route refusal names the field the client sent and the kind of route", () => {
  const routed = (extra: object, kind: Parameters<typeof messagesProviderRequest>[1]): string => {
    const request = messagesToResponses({ ...plain, tools: [{ name: "ok", input_schema: {} }], ...extra });
    try { messagesProviderRequest(request, kind); } catch (error) { return (error as Error).message; } return "accepted";
  };
  assert.equal(routed({ service_tier: "priority" }, "chat-completions-api"), "service_tier: Chat Completions API routes do not support service tiers");
  assert.equal(routed({ temperature: 0.2 }, "codex-subscription"), "temperature: Codex subscription routes do not support sampling options");
  assert.equal(routed({ top_p: 0.2 }, "claude-subscription"), "top_p: Claude subscription routes do not support sampling options");
  assert.equal(routed({ stop_sequences: ["x"] }, "copilot-subscription"), "stop_sequences: Copilot subscription routes do not support stop sequences");
  assert.equal(routed({ stop_sequences: ["x"] }, "responses-api"), "stop_sequences: Responses API routes do not support stop sequences");
  assert.equal(routed({ tool_choice: { type: "auto", disable_parallel_tool_use: true } }, "claude-subscription"), "tool_choice.disable_parallel_tool_use: Claude subscription routes cannot enforce it");
  assert.equal(routed({ temperature: 0.2, stop_sequences: ["x"] }, "chat-completions-api"), "accepted");
});
