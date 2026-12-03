---
summary: "Read fixed provider failure categories, cache observations and Claude continuity diagnostics."
read_when:
  - Investigating provider failures and cache diagnostics
---

# Provider failures and cache diagnostics

Return to the [diagnostics overview](diagnostics.md).

## Claude output between requests

`claude_session_violation` records unexpected output after a Claude request has
ended: the hashed thread key, session state, pending-call count, and fixed
`messageKind`, `eventKind`, and `nativeError` categories. It also records whether
the frame reports an error and whether an assistant frame matches the completed
message. Unknown categories become `other`. No message text, IDs, tool arguments,
or diagnostic prose are recorded. The session still closes without replay.
Older `unexpected_output` records do not identify the frame that triggered them.

## Responses tool identity failures

`claude_tool_rejected` records a fixed name category before the live CLI reader
can discard the frame. It distinguishes declared caller aliases, ambiguous
aliases, retired numeric names, native file-search/command/agent helpers,
parallel wrappers, missing names and otherwise unrecognised names. It records
transport, block source, catalog/call counts and the existing hashed chat key;
it never records the rejected name, arguments, instructions or response content.
The per-request stream observer also works with adopted older live sessions.
These observations appear in recent CLI problems and do not change validation,
tool execution, permissions or retry behavior. Earlier `unknown_tool` events
cannot be assigned a detailed category after the original frame was discarded.

Claude's `claude.tool_use` failures carry fixed reasons such as `unknown_tool`,
`unavailable_gateway_tool`, `native_builtin_tool`, `duplicate_tool_id` and
`malformed_tool_call`. The client explanation now distinguishes these reasons
instead of combining unknown names, duplicate IDs and malformed calls into one
message. Tool names and arguments remain private. A deliberately blocked tool
name closes its live CLI without treating that controlled stop as a process
crash; the failed response is still final and never replays itself.
`claude_tool_correction` records fixed outcomes and attempt counts for native CLI
correction of an unavailable private gateway tool or a live caller alias
(`claude_tool_rejected` reason `declared_caller_alias`). `native_rejected` confirms the
CLI's error feedback, and `recovered` identifies a later declared tool or completion.
`withheld` marks a live mixed batch whose declared calls were forwarded while its
unavailable calls waited for the CLI's own error in the next request. Missing proof,
a mixed batch outside a live session, a reused ID, a rejection timeout or an
exhausted budget still stops the request (`mixed_calls`, `unconfirmed_rejection`,
`reused_id`, `rejection_timeout`, `exhausted`). These records contain no names, IDs, arguments,
provider error text or caller content. An observed rejection is not necessarily
a failed request when native correction succeeds.

`session_start_timeout` (with `upstream_unavailable` and event `gateway.session`) means
the Claude CLI did not start within its limit, usually on an overloaded Mac.
`catalog_read_failed` records why the desktop adapter could not read the host's model
list (`timeout`, `unreachable` or `refused`) and whether it used the saved rows, retried
or refused the request.

`stream_interrupted` (with `upstream_unavailable` and event `claude.stream`) means the
connection broke mid-response and Claude Code could not resume it. Before this class a
cut call was recorded as `malformed_tool_call`. See
[interrupted connections](claude-sessions.md#recover-after-an-interrupted-connection).

`tool_identity_failure` separates Responses catalog/name matching failures from
malformed arguments and other `invalid_tool_call` errors. Its `upstreamCode` is
one of `missing_tool_name`, `unknown_wire_tool`, `unexpected_tool_namespace` or
`undeclared_tool`; `upstreamLastEvent` and bounded stream counts identify the
actual failure boundary. The client receives a fixed explanation and the same
final refusal behavior as other invalid tool output. No tool is dispatched by
this classification. Names, namespaces, arguments and response content remain
private, and no automatic inference retry is added.

## Chat Completions malformed tool calls

`malformed_tool_call` records a sampled Chat Completions model returning a tool call
the client cannot run. Its `upstreamEvent` is `chat.tool_call` and its `upstreamCode`
is `unknown_tool` or `invalid_tool_arguments`. Unlike `invalid_tool_call`, this failure
is retryable, so one event does not mean a worker stopped. Tool names and arguments
stay out of telemetry.

## Cache and failure screen

`api_cache_cold` records large measured cold OpenRouter Responses requests, with
token counts and flags for changed catalogs, instructions, sampled opening history
or affinity. Idle time runs from the previous measured completion to the next
request. Content and digests never enter telemetry; unchanged sampled fields do
not prove that the full prefix matched or that the provider retained its cache.
`copilot_session_violation` records a fixed event type, guard reason, session
state, pending-call count and whether a request was attached. Unknown event names
become `unknown`; event payloads are never recorded.
`copilot_tool_rejected` distinguishes missing, non-string and empty names,
declared or ambiguous caller aliases, names shaped like retired native tools,
and other undeclared names. It records only that fixed category and catalog/call
counts. The unknown name and arguments remain private. All unknown calls still
fail without execution or an automatic conversation replay.

The native app's **Diagnostics** screen reads local telemetry over the last 1, 6
or 24 hours. It shows input tokens, cache reads and writes, failed requests per
model, Copilot session reuse/rebuild reasons, and the latest provider failures
and reconnect signals. It names the Mac being inspected; a client-only setup
does not silently present another host's usage as local data.

`gateway diagnostics --since HOURS` includes the same `cacheUsage`,
`copilotSessions` and `issues` fields alongside its existing summary. Cache hit
percentages use the input tokens of requests that actually reported cache reads.
Explicit zero means a measured cold cache; absent or incomplete counts remain
unreported. Sample counts show partial coverage. Failed requests retain whatever
usage the provider reported before failing. Copilot requests with multiple model
calls report cache totals only when every call supplied those counts. Claude
cache percentages also require its native input, read and write counts because
native input excludes both kinds of cache tokens.
Historical records from older versions may already have normalized missing
counts to zero; that original observation coverage cannot be recovered.
Copilot session token totals have separate read/write sample counts; a total of
zero with no samples is unreported usage, not a measured cold cache.

Claude, Copilot and Grok `blocked`/`preserved` continuity decisions appear among
diagnostic issues. They indicate that Gateway stopped instead of silently replaying
history. Deterministic tool/protocol failures keep their original diagnostic class
and usage even when the client-facing response is a final HTTP 400 or terminal
stream error. See [provider reuse](provider-reuse.md).

New Copilot failures record fixed discriminants such as `unknown_tool`,
`duplicate_tool_id`, `malformed_tool_call`, `invalid_tool_arguments`,
`nontext_custom_input` and `tool_request_missing`. They preserve the existing
tool checks and retry behavior. No tool names, arguments, prompts or private error
prose are added. Old generic `invalid_tool_call` records cannot be reconstructed;
the app labels those as lacking a detailed reason. Routine filesystem lookup
errors remain in the CLI's existing `recentProblems` rather than burying provider
failures in the app. A retrying turn and a failed provider request are separate
signals; the screen does not claim they are correlated without a shared identifier.

The [native view render](evidence/gateway-diagnostics-2026-10-27.png) uses sampled
server telemetry for visual QA. It does not establish deployment or retrospective
recovery of missing error details.

## Gateway-rule refusals and dropped control items

Two fixed fields describe how the gateway treated a Responses request before any provider ran
([details](responses.md#websocket-refusals-internal-fields-and-control-items)).

| Field | Where | Meaning |
| --- | --- | --- |
| `translation_reason` | `request_failed`, and the stderr `provider_failure` line | The gateway refused the request by its own rule, not because translation failed. The only value is `unsupported_compaction`: the request carried a `compaction_trigger` item. Any other value is dropped. |
| `contextOutputs` | `request_completed`, `request_empty`, `request_failed` | How many call-ID-less client context outputs were rewritten as user context. A count only; absent when it is zero. |
| `droppedControlItems` | `request_completed`, `request_empty`, `request_failed` | How many `configuration_update` items were removed. A count only, never item content; absent when it is zero. |

`gateway diagnostics` counts a refused compaction as `failed:invalid_request:unsupported_compaction`
beside the translation reasons (`failed:invalid_request:<reason>`), so it does not hide among plain
`failed:invalid_request` rows.

## Provider connection diagnostics

Responses transport failures retain only an allowlisted low-level network code
(`upstreamCode`) and a fixed `upstreamStage` of `connect`, `stream`, or `unknown`. Raw
exception messages, socket addresses, URLs, certificate details, stacks,
credentials, and request content are excluded. Unknown faults remain unknown;
the gateway does not infer a DNS or TLS cause from message text.

Known transient Responses connection failures and named temporary throttles have
independent pre-output 120-second budgets. Each uses a jittered one-, two-, four-,
then eight-second schedule (or a throttle's bounded `Retry-After`); all other
retryable failures share one retry. A wait that would reach a class deadline is
not shortened, and the deadline is checked again after the abortable wait before
another upstream request starts. An already-started request may outlast that retry
window but remains bounded by the caller deadline. `request_failed` may include a
descriptor-safe integer `retryAfterMs` only from 0 through 3,600,000. Any inference
output makes the failure final for this provider call so recovery cannot duplicate
visible text or caller tool calls. Certificate, permanent DNS, connection-refused,
unknown, cancellation, and OAuth refresh faults are excluded from this additional
internal retry.

## Claude credential failures

Claude authentication failures carry `upstreamReason` only when a native
`claude.assistant` or `claude.result` failure reports `authentication_failed`.
The value is a fixed reason listed in [Claude sessions](claude-sessions.md#authentication-failures);
provider diagnostic text and credentials are never recorded. A
`claude_credential_recovery` event records only the reason, attempt number and
fixed outcome (`attempted`, `recovered`, `failed`, or `cancelled`). These records
distinguish a bounded recovery from a final login failure without treating local
credential presence as proof of working authentication.

## Claude request rejections

Native Claude `invalid_request` failures are final request errors. JSON clients
receive HTTP 400; Responses streams receive `invalid_prompt`, and Messages
streams receive `invalid_request_error`. Clients must not repeat the unchanged
request as a transient disconnect. Context overflow still uses its separate
`context_length_exceeded` classification so the client can compact normally.

When a bounded native failure diagnostic begins with `API Error:` and carries
the fixed `reasoning_extraction` details marker line, the gateway returns a fixed
explanation of Claude's private-reasoning refusal. Telemetry stores only
`upstreamReason: reasoning_extraction`. It never stores the diagnostic prose,
provider request/message IDs from that prose, caller content or credentials.
The gateway does not rewrite the chat, remove caller instructions, switch
models, or try to bypass the provider's refusal. A refusal is not a crash: the
session ends as `claude_session` `closed` with `missReason: refused` and no replay
hold. The next message goes to Claude, and the cache stop limits repeated resends.

## Continuity refusals and incomplete Chat streams

A live CLI conversation that cannot continue (Claude, Copilot, Grok, Gemini) fails with
`upstreamCode: session_continuity_unavailable` and event `gateway.session`. Its
fixed gateway reason, such as `capacity`, `session_dead` or `initialize_timeout`,
is recorded as `upstreamReason`. Before December 2026 both fields were dropped, so
these refusals appeared only as `invalid_request`.

A Chat Completions stream that ends badly keeps the client-facing `incomplete`
code and records which defect ended it as `upstreamCode` with event `chat.stream`:
`no_stream`, `data_after_completion`, `missing_finish`, `length`,
`unsupported_finish`, `finish_mismatch`, `no_answer`, `refused_or_malformed`,
`invalid_usage`, `content_after_completion`, `repeated_completion`,
`no_completion`, `eof_timeout`, `empty_completion` or `empty_large_context`.
Between 26 and 30 November 428 Qwen requests failed as `incomplete` after 100 to
1000 seconds with no usage, and the old record could not say which defect it was.

## Grok CLI records

Each Grok subscription request writes one `grok_cli` event: `model`, `effort`,
`durationMs`, `result` (`tool_use`, `end_turn`, `result` or `none`), `exitCode`,
`spawnFailed`, `aborted`, `toolCalls`, `inputTokens`, `cacheReadTokens`,
`outputTokens` and `costUsd`, the allowance cost the CLI reported. Failures use
the upstream events `grok.assistant`, `grok.result` and `grok.tool_use`. See
[Grok subscription](grok-sessions.md).

## Gemini CLI records

Each Gemini subscription conversation writes `gemini_session` events: `outcome`
(`spawned`, `continued`, `refused`, `reaped`, `crashed`, `closed`, `interrupted`), a fixed
`missReason`, `liveSessions`, `toolCalls`, `permissionsAllowed`, `permissionsDenied`,
`parkedMs`, `inputTokens` and `outputTokens`. The Gemini CLI reports no cost, so there is
no `costUsd` field to compare with Grok's. Failures use the upstream events
`gemini.assistant`, `gemini.result` and `gemini.tool_use`. A session that crashed is
listed among the report's issues, and its conversation is then refused
`session_continuity_unavailable` rather than replayed. See
[Gemini subscription](gemini-sessions.md).
