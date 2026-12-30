---
summary: 'OpenAI Chat Completions ingress for harnesses such as Cline, Aider, Zed, Continue, OpenCode and Goose.'
read_when:
  - Connecting a Chat Completions harness (Cline, Aider, Zed, Continue, OpenCode, Goose) to the gateway
  - Changing Chat Completions parsing, streaming, error shapes, ignored parameters or the OpenAI model list
---

# Chat Completions clients

GateFox accepts `POST /v1/chat/completions`. A Chat Completions client selects a
public model alias, and the gateway routes it through the same providers as the
Responses and Messages endpoints. The client still owns its instructions, roles,
permissions and tool execution. The gateway translates the request and the reply.

```text
Chat Completions client --+
Codex / Responses client -+-- gateway routing -- GPT / Claude / local API
Claude Code / Messages ---+
```

## Verified harnesses

| Harness | Route and model | Result | Date |
| --- | --- | --- | --- |
| OpenCode 2.5.1 | Chat Completions API, a self-hosted model on vLLM | Fixed two bugs in a small project, ran its test, and answered from the same session in the next turn | 2026-12-30 |
| OpenCode 2.5.1 | Claude subscription, `claude-haiku-5-5`, live session | The same task and result | 2026-12-30 |

On both routes a plain client also got a complete reply, a stream with usage, a tool
call, and an answer from the tool's result. Cline, Aider, Zed, Continue and Goose have
not been run yet. Add a row with the harness, model and result when you verify one.

### OpenCode

Put this in `opencode.json`, and give OpenCode the client token in `GATEFOX_TOKEN`
(`gatefox token --config PATH` prints it; see the [CLI notes](cli.md)).
Replace the alias with one from `GET /v1/models`, in all three places.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "gatefox/qwen/local",
  "small_model": "gatefox/qwen/local",
  "provider": {
    "gatefox": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "GateFox",
      "options": { "baseURL": "http://127.0.0.1:3457/v1", "apiKey": "{env:GATEFOX_TOKEN}" },
      "models": {
        "qwen/local": { "name": "Qwen", "tool_call": true, "limit": { "context": 131072, "output": 8192 } }
      }
    }
  }
}
```

OpenCode names each new chat with a side request at `low` effort. A model with no listed
reasoning levels refuses it, and OpenCode repeats the request without an effort. This
shows as one `request_failed` event per chat and needs no action.

## Endpoints and authentication

| Endpoint | Behavior |
| --- | --- |
| `POST /v1/chat/completions` | Accepts a Chat Completions request and returns JSON, or `text/event-stream` when `stream` is true. |
| `GET /v1/models` | OpenAI list of the aliases the picker shows. Each row has `id`, `object`, `owned_by`, `created` and, when the catalog knows it, `context_length`. |
| `GET /v1/models/{id}` | One OpenAI model object. The ID is the public alias. It may contain `/`, plain or percent-encoded. A hidden alias still resolves when named. |

Send the gateway client token as `Authorization: Bearer <token>`. This endpoint does
not read `x-api-key`. A browser `Origin` header is refused with 403. The token is
a client credential for this gateway only; provider credentials stay on the
inference host.

`created` is the vendor's release time in seconds. It is `0` when the vendor did
not publish one. `context_length` is omitted when the window is unknown. Neither
field is ever a placeholder.

Clients that send `anthropic-version` or `x-api-key` on `GET /v1/models` keep the
Anthropic list described in [Messages clients](messages.md). Without those headers,
`GET /v1/models/{id}` returns the OpenAI object, except for a Claude-safe row ID,
which keeps its Anthropic object for Claude Desktop's direct profile.

## Request fields

| Group | Fields |
| --- | --- |
| Forwarded | `model`, `messages`, `stream`, `stream_options.include_usage`, `tools` (functions only), `tool_choice`, `parallel_tool_calls`, `max_completion_tokens` or `max_tokens` (`max_completion_tokens` wins), `temperature` (0 to 2), `top_p`, `stop` (a string or up to four strings), `reasoning_effort`, `prompt_cache_key`, `service_tier` |
| Accepted and dropped | `user`, `metadata`, `store`, `seed`, `verbosity`, `safety_identifier`, `prompt_cache_retention`, `n: 1`, `logprobs: false`, `top_logprobs: 0`, `frequency_penalty: 0`, `presence_penalty: 0`, `logit_bias: {}`, `modalities: ["text"]`, `response_format: {"type": "text"}`, a tool's `function.strict` |
| Accepted and ignored | In assistant history: `reasoning_content`, `reasoning`, `reasoning_details`, `annotations` |
| Refused with 400 | `response_format` in a JSON mode, `functions`, `function_call`, `audio`, `modalities` naming audio, `n` above 1, `logprobs: true`, non-empty `logit_bias`, non-zero penalties, non-function tools, and any other top-level field |

Every optional field treats `null` as absent. A refusal names the top-level field
only when the name is lowercase letters and underscores. It never repeats a value.

Messages use the roles `system`, `developer`, `user`, `assistant` and `tool`.

- User content is text or `image_url` parts. Images must be inline `data:` URIs of
  PNG, JPEG, GIF or WebP data up to 8 MiB. Remote image URLs are refused, not fetched.
- Assistant content is text or `refusal` parts. A refusal stays visible as text.
- A tool result is text or inline `image_url` parts. It must name a call earlier in the request. Each call needs exactly one
  result. A call to a tool the request no longer declares is accepted, and the route
  decides how to replay it.
- A call with empty arguments is replayed as `{}`.
- An assistant message with no content and no calls, as a stopped turn leaves it, is
  skipped.
- `cache_control` on a message, a content part or a tool is accepted and ignored.

## Reasoning

`reasoning_effort` sets the upstream reasoning effort, with a reasoning summary of
`auto`. A Chat Completions route refuses an effort its catalog does not list.

- Streamed reasoning arrives as `delta.reasoning_content`. A complete reply carries
  `message.reasoning_content`. Reasoning is never added to `content`.
- Reasoning that a client sends back in history is ignored, not replayed.
- Sealed reasoning state, such as DeepSeek's, is never sent to the client.

DeepSeek's direct connection keeps reasoning across tool calls only when the
client returns it. Chat clients cannot return it. When a request declares tools
and replays a tool turn without reasoning, the gateway sets the effort to `none`
for that request (telemetry `reasoning_replay_miss`). So with tools, DeepSeek runs
without thinking after the first tool turn.

## Routes

| Route | `temperature`, `top_p` | `stop` | Output limit |
| --- | --- | --- | --- |
| `chat-completions-api`, `anthropic-api` | Sent | Sent | Enforced |
| `responses-api` | Sent | Refused (400) | Enforced |
| `codex-subscription`, `claude-subscription`, `copilot-subscription`, `grok-subscription`, `gemini-subscription` | Dropped, named in `X-Gateway-Ignored-Parameters` | Refused (400) | Not enforced; `X-Gateway-Output-Limit: provider-managed` |

Subscription routes drop `temperature` and `top_p` instead of failing, because chat
harnesses send them by default. `parallel_tool_calls: false` is dropped the same way on
Claude and Copilot subscriptions, which cannot enforce it, so a reply can hold several
calls although the client asked for one. The header lists only the parameters that were
actually dropped, for example `temperature,top_p`. A non-default `service_tier`
is refused on routes that cannot take one.

## Streaming

Frames are `data: <json>` lines with no `event:` line.

1. The first chunk carries `delta: {"role": "assistant", "content": ""}`.
2. Text arrives as `delta.content`. Reasoning arrives as `delta.reasoning_content`.
3. Each tool call arrives in one chunk as `delta.tool_calls[]` with `index`, `id`,
   `type: "function"` and `function` (`name`, `arguments`). The index is stable for
   the whole answer, and parallel calls take indexes 0, 1 and so on.
4. The final chunk has an empty `delta` and `finish_reason`: `stop`, `tool_calls`,
   or `length` when the output limit ended the reply.
5. With `stream_options.include_usage`, a last chunk has `choices: []` and `usage`.
6. The stream ends with `data: [DONE]`.

A reply with several messages, or several thoughts, separates them with an empty line,
because the format has one `content` and one `reasoning_content` per reply.

A quiet stream sends `: keep-alive` comment lines, which clients ignore. A
non-streamed reply is one `chat.completion` object with the same `message` and
`usage`.

`usage` has `prompt_tokens` (the whole input), `completion_tokens` and
`total_tokens`. It adds `prompt_tokens_details.cached_tokens` and
`completion_tokens_details.reasoning_tokens` only when the provider reported them.

## Errors

Every error body has the OpenAI shape: `{"error": {"message", "type", "param": null, "code"}}`.

| Request | Status | Result |
| --- | --- | --- |
| Refused by the gateway (bad request, sign-in, unknown model, full queue) | 400, 401, 403, 404, 429 or 503 | The error body above. |
| Not streamed, provider fails | The failure's status (400, 401, 403, 429, 502, 503, 504) | The error body above. |
| Streamed, provider fails | Usually 200 | One `data: {"error": ...}` frame, then the stream ends with no `[DONE]`. |

A stream opens before the provider answers, as it does for the other endpoints. A
provider's rate limit, sign-in failure or context overflow then arrives inside the
stream, without a `Retry-After` header, and a client that retries by HTTP status does
not see it. A reply that reaches its output limit in the middle of a tool call is an
error too, never a call with half its arguments.

`type` is one of `authentication_error`, `permission_error`, `not_found_error`,
`rate_limit_error`, `invalid_request_error` or `server_error`. `code` is the
gateway's code, so `context_length_exceeded` still matches what harnesses look for.
For a context overflow the message begins "This model's maximum context length is"
and gives the counts when the provider reported them.

## Limits

- **Claude and Copilot sessions need a conversation ID.** Both subscription routes
  default to live sessions. Chat clients send no conversation ID, and the gateway
  never invents one. A request with earlier turns therefore fails with a 400. Its
  code is `invalid_request`, and its message contains `conversation_id_required`
  and says what to change. This does not happen when the client sends
  `session-id`, `session_id` or `x-opencode-session`, as OpenCode does. The value
  must be different for every chat, so one fixed header in a client's settings is
  not enough. To serve other chat clients, set `claudeSessions.mode: "replay"` or
  `copilotSessions.mode: "oneshot"` on that provider. The whole history is then
  sent to the subscription again with every message, which uses more of its quota.
  A client that sends the ID may change its history, as OpenCode does when it compacts
  or undoes a message: the session then starts again from the new history.
- **Grok and Gemini subscriptions.** Grok refuses a chat with earlier turns when the
  client sends no conversation ID, and has no replay mode. Gemini serves each such
  request with a session of its own that ends with the reply.
- **Pooled routes** pin by `prompt_cache_key` when the client sends one. Without it,
  each request is placed freely.
- **Cache guard.** A chat request has no conversation ID, so all anonymous chat
  requests on one provider binding and model share one large-context cache budget.
  See [large-context cache safety](cache-safety.md).
- **Usage ledger.** Chat replies carry no `resp_gl_` or `msg_gl_` marker, and their
  ledger rows have no response ID. The chat ID is the plain `chatcmpl-` form.
- **Not supported:** JSON response formats, audio output, `n` above 1, logprobs,
  legacy `functions`, non-function tools, remote image URLs, and file, audio or video
  parts. Each is refused with a 400, which names the field when it is a top-level one. Fields listed as accepted and dropped never change the reply.
- The `/health` feature list does not name this ingress. Probe `POST /v1/chat/completions`
  to detect it.
