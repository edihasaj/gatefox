import test from "node:test";
import assert from "node:assert/strict";
import { ClaudeSubscription } from "../providers/claude.js";
import { claudeLive } from "../providers/claude-live.js";
import { sessionRegistry } from "../providers/claude-session-registry.js";
import { ResponsesWriter } from "../protocol/responses.js";
import { installClaudeFixture } from "./claude-cli-fixture.js";
import type { InferenceEvent, OpenAIToolCall, ResponsesInputItem } from "../protocol/types.js";
import { ProviderError } from "../providers/provider.js";

// Regression: a live model that spelled a declared tool by its caller alias (`read`, `functions.read`)
// instead of the registered `mcp__gateway__read` failed the whole request with `unknown_tool`.
const user: ResponsesInputItem = { role: "user", content: "Use the synthetic caller tool" };
const read = { type: "function" as const, name: "read", parameters: { type: "object", properties: {} } };
async function turn(provider: ClaudeSubscription, input: ResponsesInputItem[], tools = [read], events: InferenceEvent[] = []) {
  const writer = new ResponsesWriter("fixture", () => {});
  for await (const event of provider.infer({ model: "fixture", input, tools }, new AbortController().signal, { threadId: "alias-chat" })) {
    events.push(event); writer.accept(event);
  }
  return writer.result().output as ResponsesInputItem[];
}
const output = (items: ResponsesInputItem[]): ResponsesInputItem[] => items.flatMap(item => item.type === "function_call"
  ? [{ type: "function_call_output", call_id: item.call_id, output: "Caller executed once" }] : []);
const toolCalls = (events: InferenceEvent[]) => events.filter((event): event is { type: "tool"; call: OpenAIToolCall } => event.type === "tool");
const provider = (id: string) => new ClaudeSubscription({ id, type: "claude-subscription", models: { fixture: "fixture" }, claudeSessions: { warmup: 0 } });

for (const alias of ["read", "functions.read"]) test(`a live caller alias (${alias}) is corrected natively instead of failing the request`, async () => {
  const fixture = await installClaudeFixture({ replies: [{ calls: [{ tool: alias, input: {}, raw: true }], nativeToolError: true },
    { calls: [{ tool: "read", input: { synthetic: true } }] }, { text: "DONE" }] });
  const subscription = provider(`alias-${alias}`);
  try {
    const events: InferenceEvent[] = [];
    const corrected = await turn(subscription, [user], [read], events);
    assert.deepEqual(toolCalls(events).map(event => event.call.function.name), ["read"]);
    const final = await turn(subscription, [user, ...corrected, ...output(corrected)]);
    assert.ok(JSON.stringify(final).includes("DONE"));
    const capture = await fixture.capture();
    assert.equal(capture.filter(entry => entry.start).length, 1, "the same CLI corrected itself");
    assert.equal(capture.filter(entry => entry.toolResult !== undefined).length, 1, "the caller executed only the registered call");
  } finally { await claudeLive({ max: 6, parkMinutes: 60 }).stop(); await fixture.restore(); }
});

test("a live mixed batch forwards the registered call and withholds its caller-alias sibling", async () => {
  const fixture = await installClaudeFixture({ replies: [{ calls: [{ tool: "read", input: { synthetic: true } },
    { tool: "functions.read", input: {}, raw: true }], unavailable: ["functions.read"] }, { text: "DONE" }] });
  const subscription = provider("alias-mixed");
  try {
    const events: InferenceEvent[] = [];
    const first = await turn(subscription, [user], [read], events);
    assert.deepEqual(toolCalls(events).map(event => event.call.function.name), ["read"]);
    const final = await turn(subscription, [user, ...first, ...output(first)]);
    assert.ok(JSON.stringify(final).includes("DONE"));
    assert.deepEqual((await fixture.capture()).filter(entry => entry.nativeRejection).map(entry => entry.nativeRejection), ["functions.read"]);
  } finally { await claudeLive({ max: 6, parkMinutes: 60 }).stop(); await fixture.restore(); }
});

test("a declared caller tool named like a Claude CLI built-in is never corrected on a live session", async () => {
  const bash = { type: "function" as const, name: "Bash", parameters: { type: "object", properties: {} } };
  const fixture = await installClaudeFixture({ replies: [{ calls: [{ tool: "Bash", input: {}, raw: true }], nativeToolError: true }, { text: "DONE" }] });
  const subscription = provider("alias-builtin");
  try {
    const events: InferenceEvent[] = [];
    await assert.rejects(turn(subscription, [user], [read, bash], events),
      (error: unknown) => error instanceof ProviderError && error.upstream?.code === "native_builtin_tool");
    assert.equal(events.some(event => event.type === "tool"), false);
    assert.equal(sessionRegistry().sessions.size, 0);
  } finally { await claudeLive({ max: 6, parkMinutes: 60 }).stop(); await fixture.restore(); }
});
