import test from "node:test";
import assert from "node:assert/strict";
import { providerFailureDiagnostic } from "../provider-failure.js";
import { ProviderError } from "../providers/provider.js";
import { CliContinuityUnavailable } from "../providers/cli-continuity.js";
import { chatIncomplete, chatIncompleteReasons } from "../providers/chat-incomplete.js";

// These failures were recorded without a code or reason, so 22 Claude refusals and 428 Qwen
// `incomplete` failures in one week could not be told apart from telemetry.
test("continuity refusals record their fixed gateway reason", () => {
  for (const reason of ["capacity", "session_dead", "initialize_timeout"]) {
    const diagnostic = providerFailureDiagnostic({ requestId: "fixture", durationMs: 1, failure: new CliContinuityUnavailable("Claude", reason) });
    assert.equal(diagnostic.upstreamCode, "session_continuity_unavailable");
    assert.equal(diagnostic.upstreamEvent, "gateway.session");
    assert.equal(diagnostic.upstreamReason, reason);
  }
  const foreign = new ProviderError("invalid_request", "x", 400, { code: "session_continuity_unavailable", event: "gateway.session", continuityReason: "Private Text" });
  assert.equal(providerFailureDiagnostic({ requestId: "fixture", durationMs: 1, failure: foreign }).upstreamReason, undefined);
});

test("incomplete Chat Completions streams record which stream defect ended them", () => {
  for (const reason of chatIncompleteReasons) {
    const diagnostic = providerFailureDiagnostic({ requestId: "fixture", durationMs: 1, failure: chatIncomplete("Chat API failed", reason) });
    assert.equal(diagnostic.code, "incomplete");
    assert.equal(diagnostic.upstreamCode, reason);
    assert.equal(diagnostic.upstreamEvent, "chat.stream");
  }
});
