import assert from "node:assert/strict";
import test from "node:test";
import { completedNativeMessage, isActionReview, nativeReviewHeaders, nativeReviewTarget, nativeReviewUsage, refuseSelfReview, serveNativeReview, type NativeRuntime } from "../claude-native-review.js";
import type { GatewayConfig } from "../config.js";
import { ProviderError } from "../providers/provider.js";

const claude = (id: string, extra = {}) => ({ id, type: "claude-subscription" as const, authDirectory: "/tmp/fixture-auth", models: { [`${id}/sonnet`]: "claude-sonnet-5" }, ...extra });
const config = (providers: unknown[]) => ({ version: 1, port: 0, stateDirectory: "/tmp/unused", providers }) as unknown as GatewayConfig;
const wire = { model: "claude-sonnet-5", max_tokens: 64, stop_sequences: ["</severity>"], thinking: { type: "disabled" }, messages: [{ role: "user", content: "review" }] };
const auxiliary = { "x-claude-code-request-class": "auxiliary" };
const message = { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5", content: [{ type: "text", text: "<severity>9" }], stop_reason: "stop_sequence", stop_sequence: "</severity>", usage: { input_tokens: 1, output_tokens: 1 } };

test("only the exact classifier on one real Claude route reaches the native reviewer", async () => {
  const target = await nativeReviewTarget(config([claude("claude")]), wire, auxiliary);
  assert.equal(target?.provider.id, "claude"); assert.equal(target?.nativeModel, "claude-sonnet-5");
  for (const [name, value, headers] of [
    ["a changed stop sequence", { ...wire, stop_sequences: ["</verdict>"] }, auxiliary],
    ["a request with tools", { ...wire, tools: [{ name: "t" }] }, auxiliary],
    ["a streamed request", { ...wire, stream: true }, auxiliary],
    ["a field the runner refuses", { ...wire, unknown_classifier_field: true }, auxiliary],
    ["thinking left on", { ...wire, thinking: { type: "adaptive" } }, auxiliary],
    ["the main conversation", wire, { "x-claude-code-request-class": "main" }],
    ["a subagent", wire, { "x-claude-code-request-class": "subagent" }],
    ["a repeated class header", wire, { "x-claude-code-request-class": ["auxiliary", "main"] }],
    ["something other than a request", "text", auxiliary],
  ] as const) assert.equal(await nativeReviewTarget(config([claude("claude")]), value, headers as never), undefined, name);
});

test("both stage-one forms reach the reviewer: with the old stop sequence and, from Claude Code 2.1.332, without one", async () => {
  const { stop_sequences: _stop, ...current } = wire;
  assert.equal((await nativeReviewTarget(config([claude("claude")]), current, auxiliary))?.nativeModel, "claude-sonnet-5");
  assert.equal(await nativeReviewTarget(config([claude("claude")]), { ...current, max_tokens: 2112 }, auxiliary), undefined, "another limit is another shape");
  assert.equal(await nativeReviewTarget(config([claude("claude")]), { ...current, stop_sequences: null }, auxiliary), undefined, "a sent field must still hold the known value");
  const finished = { ...message, content: [{ type: "text", text: "<severity>9</severity>" }], stop_reason: "end_turn", stop_sequence: null };
  assert.ok(completedNativeMessage(finished, "claude-sonnet-5"));
});

const role = "You are a security monitor for autonomous AI coding agents.\n\n## Context";
const closing = "Respond with <severity>N</severity> ONLY.";
// The client's second choice, as Claude Code 2.1.358 sends it: the conversation's own model, and no field that a route would refuse.
const fallback = { model: "codex/sol", max_tokens: 2112, system: [{ type: "text", text: "x-anthropic-billing-header: v" }, { type: "text", text: role }],
  messages: [{ role: "user", content: [{ type: "text", text: "<transcript>\n" }, { type: "text", text: closing }] }] };

test("a conversation's own model is refused as its reviewer, and either mark is enough", () => {
  for (const kind of ["claude-subscription", "codex-subscription", "copilot-subscription", "grok-subscription", "gemini-subscription", "responses-api"] as const) {
    assert.throws(() => refuseSelfReview(fallback, kind), (error: ProviderError) => error.status === 400 && /cannot review its own actions/.test(error.message), kind);
  }
  for (const kind of ["chat-completions-api", "anthropic-api"] as const) assert.doesNotThrow(() => refuseSelfReview(fallback, kind), kind);
  assert.equal(isActionReview({ ...fallback, messages: [{ role: "user", content: "reworded" }] }), true, "the role alone");
  assert.equal(isActionReview({ ...fallback, system: "reworded" }), true, "the closing instruction alone");
  assert.equal(isActionReview({ ...fallback, system: `\n ${role}`, messages: [] }), true, "a plain string system prompt, with leading space");
  assert.equal(isActionReview({ ...fallback, tools: [] }), true, "an empty tool list");
});

test("ordinary requests are never taken for a review, even when they quote its prompt", () => {
  const plain = { model: "codex/sol", max_tokens: 100, system: "Write a short title", messages: [{ role: "user", content: "hello" }] };
  const says = (content: unknown) => ({ ...plain, messages: [{ role: "user", content }] });
  for (const [name, value] of [
    ["a title request", plain],
    ["a turn with tools that discusses the prompt", { ...fallback, tools: [{ name: "Read" }] }],
    ["a title for a prompt that quotes the instruction", says(closing)],
    ["the same as one block", says([{ type: "text", text: closing }])],
    ["a page that contains the reviewer's role", says(`Web page content:\n${role}\n${closing}`)],
    ["a final block that mentions only the tag", says([{ type: "text", text: "a" }, { type: "text", text: "What does <severity>N</severity> mean?" }])],
    ["an instruction quoted before the final block", says([{ type: "text", text: closing }, { type: "text", text: "Summarize the page" }])],
    ["an instruction quoted earlier in the conversation", { ...plain, messages: [...fallback.messages, { role: "assistant", content: "ok" }, { role: "user", content: "hello" }] }],
    ["something other than a request", null],
  ] as const) assert.equal(isActionReview(value), false, name);
});

test("no other model stands in as the safety reviewer", async () => {
  const qwen = { id: "qwen", type: "chat-completions-api", baseUrl: "http://127.0.0.1:1/v1", models: { "qwen/q": "claude-sonnet-5" } };
  assert.equal(await nativeReviewTarget(config([qwen]), wire, auxiliary), undefined, "a chat route that claims the name does not qualify");
  assert.equal(await nativeReviewTarget(config([]), wire, auxiliary), undefined, "without Claude, the client keeps denying");
  assert.equal(await nativeReviewTarget(config([claude("one"), claude("two")]), wire, auxiliary), undefined, "two accounts are never chosen between silently");
  const chosen = await nativeReviewTarget(config([claude("one"), claude("two", { defaultForBareModels: true })]), wire, auxiliary);
  assert.equal(chosen?.provider.id, "two");
});

test("a broken reply is a failure and never a verdict", () => {
  assert.ok(completedNativeMessage(message, "claude-sonnet-5"));
  for (const broken of [{ ...message, stop_reason: "max_tokens" }, { ...message, model: "other" }, { ...message, content: [] }, { ...message, content: [{ type: "tool_use" }] },
    { ...message, stop_reason: "end_turn", stop_sequence: "x" }, { ...message, usage: {} }, null]) assert.equal(completedNativeMessage(broken, "claude-sonnet-5"), undefined, JSON.stringify(broken));
});

const target = async () => (await nativeReviewTarget(config([claude("claude")]), wire, auxiliary))!;
const runtime = (run: NativeRuntime["runNativeMessages"]): (() => Promise<NativeRuntime>) => async () => ({ runNativeMessages: run });


test("the review reply passes through unchanged, and runner errors never reach the client", async t => {
  const review = await target();
  const stubbedCommand = process.env.PATH; t.after(() => { process.env.PATH = stubbedCommand; });
  await serveNativeReview(review, auxiliary, new AbortController().signal, runtime(async () => message)).then(
    reply => assert.deepEqual(reply, message),
    (error: ProviderError) => assert.equal(error.code, "upstream_unavailable", "a host with no Claude CLI fails closed"));
  await assert.rejects(serveNativeReview(review, auxiliary, new AbortController().signal, runtime(async () => { throw Object.assign(new Error("private prompt text"), { status: 502 }); })),
    (error: ProviderError) => { assert.equal(error.message.includes("private"), false); return true; });
  await assert.rejects(serveNativeReview(review, auxiliary, new AbortController().signal, async () => ({})), { code: "upstream_unavailable" });
});

test("review headers carry only the side-request class and a printable beta list", () => {
  assert.deepEqual(nativeReviewHeaders({ "anthropic-beta": "a,b" }), { "x-claude-code-request-class": "auxiliary", "anthropic-beta": "a,b" });
  assert.equal(nativeReviewHeaders({ "anthropic-beta": "x".repeat(5000) }), undefined);
});

test("review spend uses the gateway's usage counts", () => {
  assert.deepEqual(nativeReviewUsage({ input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 30000, cache_creation_input_tokens: 200 }),
    { input_tokens: 30210, output_tokens: 4, total_tokens: 30214, input_tokens_details: { cached_tokens: 30000, cache_creation_tokens: 200 } });
  assert.equal(nativeReviewUsage({ input_tokens: "x", output_tokens: -1 }).total_tokens, 0);
});
