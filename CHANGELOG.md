# Changelog

## 2.5.8 — 2026-12-30

- A refused Messages request now says which field is the problem, why, and what to do
  instead, for example `thinking.type: GateFox cannot keep a fixed thinking budget; use
  'adaptive' with output_config.effort`. Until now almost all of them read "Messages request
  contains invalid or unsupported data". Route refusals name the field and the kind of route.
  No value from the request appears in a message. What is accepted has not changed. Claude
  Code reads the named field, so 2.1.358 starts a session with one refused request instead
  of three ([#77](https://github.com/edihasaj/gatefox/issues/77)). See
  [Known request rejections](docs/messages.md#known-request-rejections).
- `POST /v1/chat/completions` accepts OpenAI Chat Completions requests, so harnesses such as
  Cline, Aider, Zed, Continue, OpenCode and Goose can use the gateway
  ([#81](https://github.com/edihasaj/gatefox/issues/81)). It streams text, reasoning and tool
  calls, reports usage on request, and refuses each field it cannot carry by name. Subscription
  routes drop `temperature` and `top_p` and say so in `X-Gateway-Ignored-Parameters`.
  `GET /v1/models` adds `created` and `context_length`, and `GET /v1/models/{id}` answers OpenAI
  clients ([#82](https://github.com/edihasaj/gatefox/issues/82)). See
  [Chat Completions clients](docs/chat-completions.md). OpenCode completed a real coding task
  through a self-hosted model and through a Claude subscription.
- DeepSeek connects directly with an API key, through its Responses API and a preset
  in the app's Add connection wizard. Its reasoning is kept across tool calls: it
  travels inside the reply, the client returns it, and GateFox stores nothing. When
  an earlier turn came from another model, thinking is turned off instead of failing
  the request. This is new and has been tested against a mock server only, not yet
  against the live DeepSeek API.
- Two expected outcomes no longer reach GlitchTip as crashes. A request sent to an
  engine connection that has already closed is now recognized as an engine exit, as
  it already was for socket connections. Choosing a model that a loaded chat's older
  catalog does not have now returns the routing code `-32001`; its message to the
  user is unchanged.
- Adapter start no longer reports an engine request timeout that its connection already reported. The shared-executor start re-wrapped every failure into a plain `Error` with code `-32001`, which dropped the type the start's filter uses, so a host or engine that stopped answering reached GlitchTip twice: once as `engine_timeout` from the connection and again as `adapter_start`. It keeps the type now, with the same text and code for clients. See `docs/engine-exits.md`.
- ChatGPT 26.1120 and later can open Local Work chats again while GateFox is connected. The
  app stored GateFox's launcher as a fixed path for its `node_repl` server and then refused
  the chat with "Local Work cannot use a REPL CLI path set in env". GateFox now lets that
  server inherit the path. The old value goes away the next time ChatGPT starts. See
  [node_repl](docs/node-repl.md#chatgpts-node_repl-configuration-write).
- Updates no longer pile up old rollback copies of the app. Every update left a
  hidden `.Harness-Gateway-Update-<uuid>.app` of about 700 MB beside GateFox and
  never removed it; one Mac had 57 of them (38 GB). After each update the old ones
  are now pruned, keeping the current rollback copy, one spare and any copy still
  in use.
- GateFox is the canonical command in help, setup examples, managed launcher
  migrations and app runtime messages. Historical launchers remain supported.
- `gatefox migrate` previews reversible canonical path aliases for existing
  installations. Explicit application requires stopped clients and services,
  records ownership for rollback, and preserves the original storage, executor
  identity, preferences, saved chats and macOS security identities.

## 2.5.7 — 2026-12-29

- Auto mode works again with Claude Code 2.1.332 and later. That version stopped sending a
  stop sequence with its safety review, and GateFox refused the new form, so Claude never
  reviewed the action. The client then asked the conversation's own model, whose request had
  lost the stop sequence too, and Codex, Copilot, Claude subscription and Responses routes
  answered it: the model could approve its own actions. Grok and Gemini routes did so with
  every client version. GateFox now accepts both review forms and refuses a self-review on
  all of these routes. The update check also runs with the review unavailable, so a change
  like this one blocks the update. See
  [auto mode](docs/messages.md#auto-mode).

## 2.5.6 — 2026-12-06

- Restore the native relay and shared native host after ChatGPT updates to
  engine `0.174.0-alpha.17`. This release also admits the verified
  `0.173.0-alpha.4.1` engine. Gateway chats keep their existing SDK pin.

## 2.5.5 — 2026-12-06

- Shared native startup keeps the original unavailable-engine error when the
  engine drops its socket before the adapter connects. A send that hits a
  known disconnect now records the socket error code. Both paths keep their
  existing client errors, and unexpected transport failures still reach
  GlitchTip. This covers the startup and send reports in issues 679 and 683.

## 2.5.4 — 2026-12-05

- Three more adapter conditions that were reported as exceptions are now recorded instead, and one of them no longer breaks anything. (1) A chat-list connection whose opening was abandoned at its deadline left the start request it had already sent to reject with nobody watching it, and the adapter ended on an unhandled rejection (HARNESS-GATEWAY-4, 206 events since 13 October, the crash named `SocketAppServerConnection.stop`); a bounded operation is now always observed. (2) A local engine that never accepted the connection or never answered its upgrade reported `Codex app-server socket connection timed out` once per connection (HARNESS-GATEWAY-19 and -1A, seen on a loaded Mac); before the handshake completes there is no transport to misbehave, so it is recorded as `engine_socket_unavailable` with `errno: ETIMEDOUT` like a missing socket, with the same text and rejection for clients. (3) A desktop client that stopped reading backed the engine notification queue past 256 and the shared engine connection was failed for it, ending every chat on that engine (HARNESS-GATEWAY-1B); the backlog is now recorded as `engine_message_backlog` and the connection stays up, and because the count no longer ends the connection each queued notification is charged its own bytes plus an allowance for the object and promises it holds, so the 16 MiB queue limit still stops a reader that never returns at about 4000 small notifications instead of letting the adapter's memory grow without bound. Socket errors after the handshake, invalid frames and JSON, and genuine handler failures are still reported. See `docs/engine-exits.md`.
- New gateway chats no longer start in Fast mode on their own. OpenAI's model list marks some models Fast by default for some accounts (on `codex-tertiary`, Terra 6.1 and Astra 6.2), and GateFox copied that default into its catalog and applied it to every new chat on those rows, so a Terra chat on macbook-work ran its first request Fast on 5 December without being asked. Fast stays available in the picker; it is used only when chosen for the chat or saved as your default. See `docs/speed-controls.md`. Thanks to Edi for noticing it.
- `gateway doctor` no longer calls a Claude subscription signed out when you run it over SSH, and the rollout canary no longer blames a healthy host. The macOS login Keychain is locked in an SSH session, so `claude auth status` reported no login even though the account's Keychain entry was there for the service in the desktop session to read; the doctor now looks for that entry by attribute, without reading the secret, and reports the login present. The canary's 30-second deadline had to cover three runtime verifications that each take 9-11 seconds on a busy Mac, so a healthy host was reported `child_timeout`; it now has one 120-second deadline and `gateway rollout` waits 30 seconds longer than that for the reply. See `docs/rollout.md`.

## 2.5.3 — 2026-12-04

- `gateway health` no longer fails a busy server that works. The compatibility smoke waited a fixed 15 seconds for each step, and the inference probe 2 seconds; macbook-server runs CI at a load of 100+ on 12 cores, where the executor host took 23 seconds to start, so the smoke failed (`serve`, `stdio-host`) and the probe reported `inference not serving` while real requests completed. Both now scale with the load per core, between 1x and 8x, and the smoke records the factor as `patience`. With it the smoke passed on macbook-server at load 100 in 314 seconds, inside the watchdog's 10-minute cap. See `docs/health.md#the-compatibility-smoke`.

## 2.5.2 — 2026-12-04

- `gateway tunnel install` works on a Mac whose GateFox runs as the one unified service. The tunnel joins that service's plan and the running service starts it within 15 seconds, without a restart or a separate Login Item. Until now the command refused after consolidation, so the MacBooks could not reach Mission Runtime's shared MCP endpoint on the Studio. An older running service is refused before its plan changes, because a changed plan would hold back its live upgrades. See `docs/services-consolidation.md` and `docs/remote.md`. Thanks to Edi for asking for it.
- MCP servers that read their key from an environment variable (`bearer_token_env_var`, `env_http_headers`) now get it in gateway chats. The service runs with launchd's minimal environment, so Zapfeed connected without `ZAPFEED_API_KEY`. Each engine receives only the variables its MCP servers name, from the service or the user's login session. See `docs/mcp-credentials.md`.

## 2.5.1 — 2026-12-04

- Gemini accounts on the Antigravity CLI can be signed in from the Mac you are using: `gatefox login gemini --host SERVER` opens the Google link here, asks for the code the page shows in this terminal, and sends it to the server's waiting sign-in over the same SSH connection. Until now the code had to be typed on the server. With `--account-email`, another Google account is refused and the previous login is kept. The account watch also keeps idle Antigravity logins alive: a token file untouched for three days gets `agy models`, which renews the Google token without spending model quota, and "Please sign in" from it flags the account. See `docs/account-watch.md`. Thanks to Edi for asking for it.

## 2.5.0 — 2026-12-04

- An engine connection that stops answering no longer sends one GlitchTip exception for every request waiting on it (HARNESS-GATEWAY-6 and -18, 146 events since 13 October). Every request on such a connection expires after the same 120 seconds, so a sidebar of 66 chats produced 44 exceptions in one second from one adapter on 1 December. The request still fails with the same text, and the connection now reports its first timeout once as `engine_timeout` and records each one as `engine_request_timeout`; an adapter start that fails the same way is not reported a second time. Socket connect timeouts (HARNESS-GATEWAY-19 and -1A) stay reported, and "socket is not open" (HARNESS-GATEWAY-17) was already fixed in 2.3.9. See `docs/engine-exits.md`.

## 2.4.9 — 2026-12-04

- The account watch now checks a Gemini account that signs in through the Antigravity CLI (`geminiCli: "antigravity"`) by Antigravity's own token file. 2.4.7 looked for the Gemini CLI's credential file instead, so a signed-in Antigravity account was reported as `account gemini needs sign-in` and failed the watchdog. See `docs/account-watch.md`.

## 2.4.8 — 2026-12-04

- A forced restart no longer leaves the new service unable to run chats, and a release move can no longer wait forever. On 4 December macbook-server stayed on an older release for a day while every new chat failed with "Execution operation failed (`sdk_invalid`)", because one chat status its engine could no longer read held the quiet host move indefinitely. Then `gateway service restart --interrupt` left an engine of the old host running, and the new host refused to start until it was stopped by hand. Now an engine or chat status that stays unreadable for 30 minutes no longer holds the move while no readable turn runs (`execution_host_unreadable_released`), and `--interrupt` stops the old service's engines that outlive it and reports them as `stoppedEngines`. The service also publishes its status every 5 seconds while it starts, so `gateway service status` no longer looks frozen during a slow start. See `docs/services-consolidation.md` and `docs/services-releases.md`. Thanks to Edi for reporting it.

## 2.4.7 — 2026-12-04

- 2.4.6 was tagged but never published: its archive left out `dist/account-watch/`, which the service imports at startup. The release packager now refuses an archive that leaves out any compiled module outside `dist/tests`, and `package.json` lists `dist/account-watch`. 2.4.7 carries everything below.
- A Claude account signed in over SSH now works in the service. With the macOS login Keychain locked, the Claude CLI saves the new sign-in to `.credentials.json` in the account folder and leaves the old Keychain entry in place. The service runs in the desktop session, where the Keychain is readable, so its CLI kept using the stale entry and every request failed with "Claude subscription requires login", although `claude auth status` over SSH said signed in. On macbook-server this blocked `claude-secondary` after a fresh sign-in on 4 December. Before it starts the CLI for an account with its own `authDirectory`, the service now moves a fallback file that is newer than that account's Keychain entry into the entry, written the way the CLI writes it, and deletes the file. A locked Keychain leaves the file for the next attempt. `gatefox login claude-…` says when this happened. Recorded as `claude_keychain_adoption`. See `docs/cli.md`. Thanks to Edi for reporting it.
- GateFox now keeps account sign-ins alive and says when one is lost. Every 30 minutes the service refreshes a GateFox-owned Codex login untouched for three days, gives a Claude account idle for three days one tiny Haiku turn so its CLI refreshes itself, and checks that Grok and Gemini are still signed in. It spends a single-use refresh token only after the Mac has been awake for a whole interval, and it never refreshes a login another app rotates too. A real request that fails with a definite "sign in again" flags the account at once. A flagged account gets a macOS notification from GateFox ("Claude 2 needs you to sign in again"), repeated at most once a day; clicking it opens Connections and starts that account's sign-in. Network failures and a locked Keychain never notify. Recorded as `account_watch`. See `docs/account-watch.md`. Thanks to Edi for asking for it.
- Accounts on unattended servers can be signed in from the Mac you are using: `gatefox login ID --host SERVER`. The server runs the account's own browser sign-in, this Mac forwards its loopback callback port over SSH and opens the link, and approving it in your browser finishes the sign-in on the server. Nothing is pasted and no token leaves the server. Without `--account-email` only the account signed in there before is accepted; a browser holding another account gets that login signed out again. This replaces signing in through a pasted code, which twice saved the wrong account for `claude-primary` on macbook-server on 4 December. A lost sign-in is now also a failing watchdog finding (`account ID needs sign-in`), so the existing alert push reports it on Discord instead of only on the server's own screen. See `docs/account-watch.md`. Thanks to Edi for asking for it.
- `"unattended": true` in `gateway.json` marks a headless server such as Studio or macbook-server. Its account alerts go only through the watchdog push to Discord, never to a notification on a screen nobody watches, and `gateway health` warns when such a Mac has no `alert-push-url`. The setting is per machine and `setup --from-host` does not copy it. See `docs/account-watch.md#unattended-servers`.

## 2.4.5 — 2026-12-04

- Three kinds of expected connection loss no longer reach GlitchTip as errors. (1) A Codex engine that is restarting: the socket connection replaced the socket error with a generic "Codex app-server socket failed", so a missing or refused socket was reported once by the connection and again by the adapter start, whose operational filter already skips `ENOENT` and `ECONNREFUSED` but never saw the code (HARNESS-GATEWAY-S, -P and -14, 143 events). It now fails requests with the same text and records `engine_socket_unavailable` with the `errno`. (2) A desktop client that left before an engine message reached it: "Unix client disconnected" and `write EPIPE` were reported as `engine_message` exceptions (HARNESS-GATEWAY-M and -N); they now only record `engine_message_failed`. (3) "Codex desktop connection is closing" from a request racing the adapter's own close now carries code -32001, like the other closing path, so the request report site skips it (HARNESS-GATEWAY-12). Other socket errors, invalid frames and connect timeouts are still reported. See `docs/engine-exits.md`.

## 2.4.4 — 2026-12-03

- A Claude rate limit, usage limit or temporary outage that arrives after Claude has started answering no longer locks the chat for an hour as `session_dead`. GateFox treated it as a crashed Claude CLI, although the limit judges the account and the CLI is fine; eight chats on Studio and macbook-server were blocked this way in late November. The failed request still reports the limit and is not replayed, and the next message seeds a new live session from the client's history under the cache guard, as after a cut stream. Queued steering still fails finally. See `docs/claude-sessions.md`.
- DeepSeek, GLM and Grok API models no longer fail tool calls with `tool_identity_failure` (`unknown_wire_tool`) because they cannot copy an opaque tool name. OpenRouter and Grok Responses wires named every tool `or_`/`grok_` plus a 43-character hash; Claude-style clients on DeepSeek answered with the familiar name (`Bash`) instead in 7.9% of requests (150 failures on Studio). Ordinary tools now travel under their own names and namespaced tools as `n<length>_<namespace>_<name>`; unsafe, reserved or long names keep the stable hash. See `docs/api-providers.md`.
- Failure telemetry now says why. A live CLI conversation that cannot continue records `session_continuity_unavailable` with its fixed reason (`capacity`, `session_dead`, `initialize_timeout`…) instead of an unexplained `invalid_request`, and an `incomplete` Chat Completions stream records which of fifteen stream defects ended it (event `chat.stream`). 428 Qwen failures between 26 and 30 November could not be diagnosed for lack of this. See `docs/diagnostics-guide-provider-failures.md`.
- Claude models no longer stop a turn with "Claude returned an undeclared tool call (unknown_tool)" when they spell a declared tool by its caller alias, such as `exec_command` or `functions.exec_command` instead of the registered `mcp__gateway__exec_command`. Telemetry showed every such `declared_caller_alias` rejection on a live session failing the request, while every invented `mcp__gateway__…` name was already corrected. A live session now corrects the alias the same way: the Claude CLI answers the call with its own tool error, the call never reaches the client, and the model picks the registered name in the same turn. Only exact, lowercase-initial aliases of a declared tool qualify; Claude CLI built-in spellings such as `Bash` or `Read`, foreign names and undeclared names still end the session before the CLI could run them. See `docs/responses-guide-tools.md`.

## 2.4.3 — 2026-12-02

- Side chats open again from native GPT chats. ChatGPT 26.1120 builds a side chat from the configuration it read through the adapter, and that read carries the gateway default model, so the side chat named `claude-primary/claude-opus-5-5` in `config.model` and the adapter refused it with "cannot change a loaded chat between native and gateway providers". A fork whose only model is such a copied default of the other kind now loses that one key: a native parent's side chat runs the configured native default, as without the gateway, and a gateway parent's side chat keeps the parent's model. A typed or collaboration-mode model of the other kind is still refused. Recorded as `fork_default_model_dropped`. See `docs/app-server-forks.md`. Thanks to Edi for reporting it.
- A Claude CLI that misses its 60-second start now says where it stalled. Before the `initialize_timeout` fallback, the gateway records `claude_start_stalled` with the stage reached (`no_output`, `output_before_tool_server` or `tool_server_connected`), its timings, the Mac's load and fixed stderr labels such as `lock` or `network`, never stderr text. These timeouts came after a laptop disconnected from Studio and could not be reproduced by hand. See `docs/claude-sessions.md`.

## 2.4.2 — 2026-12-01

- A stuck app update is now visible. An install killed partway left `.gateway-installation-lock` behind, and every later update then failed silently: the service's tick answered `idle` and `status` answered `unsafe_installation`. On Studio that lasted from 21:43 to 01:25. A held installation now answers `busy`, the service records `app_update_pending_failed` with a fixed reason, and `gateway health` warns when the lock is more than an hour old and says how to remove it. The lock itself is still never broken automatically, because an installer may hold it without an owner record. The `pgrep` check for an open GateFox now has 30 seconds instead of 2; at load 80 it took up to 2.5 seconds, so about half the ticks failed. See `docs/macos-updates.md`.

## 2.4.1 — 2026-12-01

- Host-side fixes now reach a Mac without reopening ChatGPT. The service held the execution host on its old code for as long as any app or SSH listener stayed connected, a rule from before 1.6.2, when a host restart still ended the app's session; on Studio and the Work MacBook the host ran six-day-old code. Every app of 1.6.2 or later rejoins a restarted host as the same session, so the quiet host move now waits only for an attached app older than that, or one whose release cannot be read from the release marker it holds open. The rule is part of the service controller, which updates in place, so it takes effect at the next install without a restart. Each live controller update now also removes stale `<file>.<hex>.tmp` leftovers, which until now only a service start did. See `docs/services-releases.md`.

## 2.4.0 — 2026-11-30

- A Mac whose shared host came back after an outage no longer keeps every chat on private native engines for days. While any private engine held the native home, each new app or SSH session joined it, so the host refused native ownership indefinitely (`native_acquire` with `refused_owner`, seen on one Mac since 24 November). Now, once every private engine has been idle for a minute, they stop together and each session moves to the host's engine in place, with its chats resumed and no session ended or restarted. A busy session vetoes the move, a move that does not finish starts a private engine again, and new sessions wait briefly for the host meanwhile. Recorded as `native_handback`. See `docs/native-handback.md`.

## 2.3.9 — 2026-11-30

- A shared engine dropping its socket no longer sends one GlitchTip exception for every request that was in flight (HARNESS-GATEWAY-V, -17, -14, -9 and -10). Those requests now fail with the same text as before and are recorded once as engine exit telemetry, as they already were for a child-process engine, and a genuine socket fault such as an invalid frame or an overflowing send queue is reported once per connection as `engine_socket`. Request timeouts are still reported.
- The in-app updater no longer reports a correctly signed app as "not signed" when the Mac is busy. Whole-bundle `codesign --verify --deep` and the Gatekeeper `spctl --assess` were stopped after 30 seconds, and on a Mac at load 77-90 a good signature took 45.6 seconds, so `status` and the 2.3.7 rollout failed with `unsafe_installation`. Those two checks now get 5 minutes and archive extraction 15 minutes, matching the release scripts, while single-binary checks keep 30 seconds and no signature, team, identifier or Gatekeeper check is relaxed. A check stopped by its limit is now answered with the existing `busy` code instead of `unsafe_installation`. See `docs/macos-updates.md`.
- A native relay that accepts a connected-machine control request and never answers, such as the desktop's `remoteControl/client/list` device poll, no longer leaves every later poll waiting another 45 seconds and sending its own GlitchTip exception. After the first timeout the adapter closes that relay connection, fails the requests waiting on it, and reconnects after one second; GlitchTip receives one `NativeControlTimeoutError` per wedged connection, and `rpc_error` records the new rejection `relay_timeout`. The desktop still sees the same `Native connected-machine control timed out` error. See `docs/diagnostics-guide-runtime-events.md`.

## 2.3.8 — 2026-11-30

- Chats load in seconds again when ChatGPT reconnects. The app asks about every chat in its sidebar at once, and each
  unloaded gateway chat needed a host lookup. Past 64 waiting lookups the shared execution host closed the adapter's
  whole control connection, so its generation leases went too and every waiting lookup failed with "Codex app-server
  socket closed". A sidebar of about 80 chats took two to five minutes to settle. The adapter now keeps at most four
  lookups at the host, shares one lookup per chat, and asks again when the host answers "Execution control busy",
  which the host now replies instead of closing the connection. A chat read cut by a closed engine or host connection
  is asked once more and re-attaches (`engine_read_retried`). See `docs/app-server-guide-chat-lifecycle.md`.
- `gateway rollout` no longer stays pending because of gateway processes started with another configuration, such as
  test servers left running under `/tmp`. They are reported as `versions.foreign` and left out of every count.
- The service start removes leftover `<file>.<hex>.tmp` files more than an hour old from the state folder. A process
  killed in the middle of an atomic write left one behind, and they had gathered over weeks.
- The macOS app release no longer fails with "ditto failed" when zipping the app takes longer than 30 seconds on a
  loaded Mac. App ZIPs are written at deflate level 1 with longer per-command limits.

## 2.3.7 — 2026-11-30

- A desktop status poll while the registered relay has no listener stays visible in local diagnostics without sending a GlitchTip exception. Thanks to Edi for reporting the repeated alerts.

## 2.3.6 — 2026-11-29

- The desktop adapter sends device list and revoke requests in the format accepted
  by the installed native relay.
- ChatGPT login recovery recognizes an app-server launched through an Electron
  utility process, including when the engine starts just after the login preset.

## 2.3.5 — 2026-11-29

- Gemini through Antigravity no longer shows macOS's "A keychain cannot be found to store 'antigravity'" dialog. `agy`
  tried to save every refreshed sign-in to a keychain that its disposable home does not have; each Antigravity home now
  gets a read-only stub keychain of its own, so the save fails at once and the token is kept in its file as before. The
  user's own keychains are never touched. See `docs/gemini-sessions.md`.

## 2.3.4 — 2026-11-28

- Treat a caller cancelling shared-executor discovery during adapter startup as an expected stop.
- Report a direct app-server exit once while preserving the failure returned to pending requests.

## 2.3.3 — 2026-11-28

- Gemini chat replay works on a Mac that updated without a restart. The running gateway kept the Gemini session
  registry of the release before, including that release's ended-session store, which lacks the `reopen` that replay
  calls; every Gemini chat was then refused as `ended_store_unavailable`. A store from an earlier release is now replaced.

## 2.3.2 — 2026-11-27

2.3.1 was tagged but never published; its changes ship here.

- A Gemini chat no longer stops working after 30 minutes idle, after a gateway restart, or when a chat that began on
  another model switches to Gemini. By default (`geminiSessions.resume: "replay"`) GateFox starts a new Gemini session
  that receives the whole chat once, instead of refusing with an error the app showed as "overloaded". That turn is as
  slow as a first turn. `resume: "refuse"` keeps the old behaviour, now with a message that says to start a new chat.
  Each new Gemini session records `startMs`, how long Antigravity took to start. See `docs/gemini-sessions.md`.
- A picker row no longer repeats its account: when the model name already starts with the account label, the row shows
  the model alone ("Gemini 4 Neon", not "Gemini · Gemini 4 Neon"; "Qwen 3.8 Flash Next", not "Qwen · Qwen 3.8 Flash
  Next"). A raw model ID keeps its account ("Claude · claude-fable-5-1").

## 2.3.0 — 2026-11-25

- One local model can be served by several self-hosted machines without a separate router: a provider's `pool`
  names the machines, each of which is also its own picker row. GateFox keeps every conversation on the machine
  that holds its prompt cache, starts new ones where there is room, moves them away from a drained, unreachable
  or frozen machine, and never replays a request after output began. See `docs/provider-pool.md`.
- A provider on this Mac that resets a connection at the wrong moment can no longer end the whole gateway. Node
  24's `fetch` throws `setTypeOfService EINVAL` outside the request on macOS in that case; GateFox now ignores it
  as undici's own fix does, and the request fails with the real network error.

## 2.2.9 — 2026-11-25

- An account refused for ChatGPT subscription sharing no longer reports `available` as soon as Spendwatch reads
  its native quota. The sharing limit is separate, so managed routes kept starting workers on a refused account
  that showed quota left. Only a window that began after the refusal, a success or six hours clears it.

## 2.2.8 — 2026-11-25

- Gemini turns now carry the usage-ledger marker (`resp_gl_`/`msg_gl_`), like Claude and Copilot turns. Spend
  tools bill a gateway row only when it is marked, so Spendwatch skipped every Gemini turn and showed no Gemini
  spend. Turns recorded before this release stay unmarked and are not billed.

## 2.2.7 — 2026-11-24

- Hovering a model in the ChatGPT or Codex app picker shows the provider's own description, such as
  "Fast, go-to model for coding and everyday work." for Codex models or "Fastest for quick answers" for
  Claude models. Gemini through Antigravity reports no descriptions, so its rows keep the route text.
  Existing aliases pick up descriptions at the next automatic latest-model check.
- Phone control of a Mac works again after ChatGPT 26.1120. Its engine (0.171.0-alpha.13.2) was not on the
  verified list, so the native relay refused to start, paused as `failing`, and the phone could not reach
  the Mac. Its remote-control transport, processor, sign-in storage and database migrations are unchanged
  from 0.171.0-alpha.13, so the relay accepts it and the native host shares it after the shared-native checks.
- `gateway health --smoke` no longer fails with phase `unknown` against ChatGPT engines from 0.171. They also
  send `GET /models` with no body, and the check's fixture provider parsed every body as JSON, so the check
  crashed even though every phase it had reached passed. The fixture now answers anything other than a
  Responses `POST` with 404.

## 2.2.6 — 2026-11-24

- Managed worker routes can offer a model's full window. A route may advertise up to 1,048,576 tokens (never
  more than its smallest candidate allows) and accept requests up to 16 MiB, and a configuration may hold 16
  routes. Until now routes stopped at 262,144 tokens, 4 MiB and 8 routes, so a Sonnet, Opus, Sol or Terra
  worker behind a route got less than half of its window. Existing routes and worker pins are unchanged.
- A managed route can set `selectBy: "headroom"` to start each new worker on the eligible subscription account
  with the most quota left, instead of the first one in its list. The choice is pinned for that worker.

## 2.2.5 — 2026-11-23

- A Claude chat no longer stops with `malformed_tool_call` when the computer sleeps or the network drops
  while Claude writes a tool call. GateFox drops the unfinished call and lets Claude Code resume the reply
  on the same session; calls that had finished are still forwarded. An unfinished call without any input yet
  could previously be read as `{}`. If Claude Code cannot resume, the request fails with a retryable error
  that names the lost connection, and the chat is not held.
- An overloaded Mac no longer breaks gateway chats as easily. Opening an existing chat uses the saved model list
  when the live one is slow or unreachable, instead of failing with "Gateway model discovery is unavailable";
  starting a chat or turn still checks the host, with one longer try. A queued message gets 30 seconds instead of
  5 before its session is closed, and a Claude process that cannot start in time is a retryable error twice before
  it is final.
- A final failure from a Claude session kept across an update stays final instead of becoming a retryable
  `provider_failed`.

## 2.2.4 — 2026-11-23

- Gemini 4 through Antigravity CLI can no longer run a tool of its own. In 2.2.3 `agy` ran web search and
  subagents without asking GateFox, which could only end the chat afterwards. Each session's private home
  now has a hook that denies every native `agy` tool before it starts, except reading the tool schemas the
  CLI cached from GateFox. If the hook itself fails, `agy` refuses the call.

## 2.2.3 — 2026-11-23

- The Gemini provider can run through Antigravity CLI (`agy`) with `"geminiCli": "antigravity"`, which
  brings Gemini 4 Neon, Carbon, Argon and Hydrogen to a Google AI Pro or Ultra subscription. Google stopped
  serving the Gemini CLI for those plans on 18 June 2026. Each conversation keeps one live `agy acp`
  process with a private, disposable home. The caller runs tools, and GateFox refuses the file and shell
  actions `agy` asks for. Correction: web search and subagents ran without asking; 2.2.4 blocks them.
  Sign in with `gateway login gemini` in a terminal.

## 2.2.2 — 2026-11-23

- A live Claude Desktop chat no longer fails with "Claude's live session was
  preserved" after Claude uses the `Edit` tool. Claude Code replays every `Edit`
  with `"replace_all": false` added, so GateFox now recognizes the CLI's own
  calls by call ID and tool instead of their exact input.
- Claude no longer says "that message came through empty" after each tool step.
  Claude Code sends a system-role token-budget note after every tool result, and
  GateFox delivered it to the live CLI as a new user turn. A waiting CLI now gets
  only the tool results; other system messages are still delivered.

## 2.2.1 — 2026-11-23

- Gemini sign-in no longer ends with "127.0.0.1 refused to connect" in the browser. The
  login helper stopped the Gemini CLI the moment its credential appeared, before the CLI
  cached the Google account and redirected the browser to its success page. It now waits
  for both (at most 15 seconds), so the account is installed with the credential and the
  browser shows Google's success page.

## 2.2.0 — 2026-11-22

- A live Claude chat no longer fails with `unavailable_gateway_tool` when Claude
  sends a parallel batch that mixes a declared tool with a private gateway name
  it invented. GateFox forwards the declared calls, withholds the invented one,
  and requires the CLI's own "No such tool available" error for it before the
  model continues. One-shot mode still refuses such a batch.

## 2.1.9 — 2026-11-22

- Claude Desktop can continue a live chat when it sends revised history with
  the full result batch for the same pending tool calls. GateFox rebuilds once
  under the existing cache budget and keeps the saved chat.

## 2.1.8 — 2026-11-22

- An expired Claude Code session gets one fresh CLI attempt on the same account
  before model output, tool-result delivery, or queued steering. A successful
  refresh lets the original request continue.

## 2.1.7 — 2026-11-21

- A `gemini-subscription` provider spends a Google AI Ultra subscription through the
  official Gemini CLI (`gemini --acp`), one long-lived session per conversation, sharing
  the live-session machinery already used by Grok. API keys are never used: every
  `GEMINI_*`, `GOOGLE_*`, `VERTEX*` and `OTEL_*` variable is removed before the CLI
  starts, because an ambient `GEMINI_API_KEY` otherwise bills the API silently instead of
  the subscription. The CLI signs in once into a private gateway-owned home, the
  credential stays in that home rather than the macOS keychain, and a home that is not
  signed in fails with 401 before any CLI spawns. The CLI keeps no tools of its own: a
  gateway-written policy at the CLI's user tier denies every native tool and tells only
  the caller's `mcp_gateway_*` tools to ask (its bundled default policies otherwise run
  its read-only tools with no permission request), `tools.exclude` drops the same
  built-ins from its registry so the model is never offered them, and both
  system-scope settings paths are pinned to files that do not exist so nothing outside
  the home can outrank the managed settings. Any announcement of a tool the caller never
  offered ends the session, every permission is answered by the gateway with
  `allow_once` at most, and prompts are framed so a caller message beginning with `/`
  can never reach the CLI as one of its own commands. Sign in with
  `gateway login gemini`. See [Gemini sessions](docs/gemini-sessions.md).
- Gemini sessions no longer leave transcripts behind or open a browser. Each CLI process
  runs in its own disposable home (the CLI records every prompt and cannot be told not
  to), a refreshed sign-in is copied back atomically under the home lock, and a request
  with no conversation id closes its session when its turn ends instead of holding a slot
  for thirty minutes. A saved sign-in that can no longer refresh now fails with 401 instead
  of opening a browser tab: the CLI's browser opener is a stand-in during inference.
  Reconnect and `gateway login gemini` answer the CLI's consent question, open the sign-in
  URL themselves and succeed only when the credential file appears, in an empty private
  working directory; a `.env` in the Gemini home is refused. A gateway that exits during a
  sign-in or a session start now kills the CLI and removes its scratch home (with the copied
  credential) at exit, and the next run sweeps scratch homes a killed gateway left behind.

## 2.1.6 — 2026-11-20

- An OpenRouter HTTP 402 that only means the balance cannot cover the request's
  maximum output ("can only afford N tokens") is no longer reported as "no usable
  balance". The failure now names the affordable output, and OpenRouter Responses
  requests retry once with that output limit, so a low but non-empty balance keeps
  serving turns.

## 2.1.5 — 2026-11-20

- Phone control of a Mac works again after ChatGPT 26.1111 and 26.1117. Their
  engines (0.169.0-alpha.11.1 and 0.171.0-alpha.13) were not on the verified list,
  so the native relay refused to start and the app reported that it could not
  control the Mac. Both engines are now accepted by the relay and shared by the
  native host after the remote-control review and shared-native checks.

## 2.1.4 — 2026-11-17

- New Codex models now appear on a Mac where an account is rarely used. The
  five-minute model check skipped any Codex account whose sign-in token had
  expired, so GPT-6.2 showed on some Macs and not others. It now renews such a
  token itself, at most every six hours, only on mains power and while keeping
  the Mac awake.

## 2.1.3 — 2026-11-17

- After the first sign-in on a new Mac, ChatGPT reopens itself once with the
  gateway models, as long as no chat has started yet.
- `gatefox login claude-… --account-email EMAIL` pre-fills the address and signs
  out a login that landed on another account; the app's sign-in checks it too.
- Desktop and SSH registration name the plain ChatGPT chat app (no Codex) instead
  of failing with `ENOENT …/codex-cli/bin/codex`.
- Two timing-sensitive tests no longer fail on a loaded CI runner.
- `gatefox setup --local` takes a signed-in Mac to one Login Item, a connected
  ChatGPT and an installed, verified GateFox.app in one command.
- `gatefox setup --from-host HOST` copies another Mac's accounts, models and
  routing over SSH, without sign-ins or API keys, and lists what to sign in.
- `gatefox login codex… --no-browser` accepts the pasted `127.0.0.1` callback
  address when the browser runs on another device.

## 2.1.2 — 2026-11-17

- The ChatGPT app opens on a Mac where it has never been signed in. The desktop
  adapter used to exit with "The native model catalog is unavailable", which the
  app showed as a quit error; it now runs the original engine until the native
  model cache exists.

## 2.1.1 — 2026-11-17

- `gatefox service install` works again on a Mac that has never had the
  service. It failed with `Value of "this" must be of type Performance`
  because the service clock was passed without its receiver.
- `gatefox service consolidate --apply` waits until launchd has removed the old
  jobs before starting the single service. It could fail with `Bootstrap failed:
  5: Input/output error` and roll back, leaving separate Login Items.

## 2.1.0 — 2026-11-16

- A direct answer after native tool correction keeps earlier streamed text and
  validates the CLI's final-message snapshot without duplicating output.

## 2.0.9 — 2026-11-16

- Claude can correct an unavailable private gateway tool within the same turn,
  using the native CLI's error feedback, with at most two corrections. Caller
  actions and previous results are never replayed. Native tools, mixed batches
  and repeated failures still stop safely, and usage includes every model call.

## 2.0.8 — 2026-11-16

- On macOS Claude hosts, GateFox offers the native login Keychain unlock dialog
  once per GUI login when needed. Other service components start without waiting.
  A Claude login failure with a proven local lock now explains how to unlock the
  Keychain instead of asking for another account login. Passwords remain with macOS.

## 2.0.7 — 2026-11-15

- A Claude usage or rate limit, unavailable billing credit or temporary outage that
  arrives before any output no longer holds the chat for an hour as a crashed session
  (`session_dead`). The request reports the limit, and the next message continues the
  chat in a fresh live session. Limits after output or a tool handoff keep the hold.

## 2.0.6 — 2026-11-14

- After a reboot, a ChatGPT that opened a few seconds before the GateFox service ran its
  stock engine, which could take the phone connection from the native relay so that every
  phone turn failed with "model isn't available". The service now quits and reopens such a
  brand-new app (at most 90 seconds old) through the gateway at startup. Older apps are left
  alone and are never force-killed.

## 2.0.5 — 2026-11-13

- An upstream SSE connection ending mid-frame or mid-character is now a
  recoverable incomplete stream instead of a permanent protocol rejection.
  Responses retries once only before output or measured input usage. Partial
  actions are never repaired or replayed internally; corrupt complete frames
  remain final.
- The real SDK disconnect fixture combines cold reconnection, offline completion
  and a truncated provider stream, and verifies explicit Stop and genuine usage
  limits remain authoritative.

## 2.0.4 — 2026-11-13

- A malformed Claude tool call stops its failed response without imposing a
  crash hold on the chat. This includes sessions adopted from older releases.
  Failed responses are never automatically replayed.
- Crash holds expire against a fixed deadline; blocked retries no longer restart
  the one-hour timer. Explicit local `gatefox claude-sessions recover` can release
  one unchanged, stopped crash hold without starting inference or resetting the
  cache budget. Existing healthy sessions and saved histories stay intact.

## 2.0.3 — 2026-11-12

- Claude's private MCP catalog uses readable, stable tool names for ordinary
  caller actions, with namespace-safe and length-bounded fallback names. Historical
  hashed calls remain translatable in replay; live calls must match the actual
  registration. Undeclared calls still stop before any tool is forwarded.
- Existing live Claude sessions retain their registered naming mode and pending
  tool results during adoption. The new names do not force a session restart.

## 2.0.2 — 2026-11-12

- Claude tool-name failures now record a content-free category before the live
  reader rejects the frame, including on adopted sessions. Diagnostics can
  distinguish caller aliases, native helpers and malformed names without
  recording tool names or arguments. Tool validation and retry behavior remain
  unchanged.

## 2.0.1 — 2026-11-12

- GateFox checks for app updates when opened or activated and every five minutes
  while active. Available updates appear above every page and in the sidebar,
  with an install action and a clear quit-to-finish action after staging. Failed
  checks show a retry action. The existing signed updater preserves running chats.

## 2.0.0 — 2026-11-12

- A deliberately blocked Claude tool name no longer counts as a CLI crash that
  prevents the next caller request for an hour. The failed response still stops
  before forwarding its tool calls, and Gateway never retries it automatically.
  The error identifies the specific rejection instead of combining unknown tools,
  duplicate IDs and malformed calls into one message. Existing unrelated crash
  holds remain intact.

## 1.9.9 — 2026-11-12

- Composer predictions and explicitly marked thread samples no longer park a
  Claude CLI after their temporary client thread closes. Their large inherited
  histories previously bypassed warmup and could fill the pool with abandoned
  sessions for an hour. Normal chats retain their live session and prompt cache.

- Claude live-session pools accept any positive safe integer instead of rejecting
  values above 32. Operators can raise the shared pool to 64 without closing
  active sessions. Capacity errors now identify the local pool and explain that
  finishing a turn or opening another chat does not free a parked slot.

## 1.9.8 — 2026-11-12

- An unused phone connection no longer blocks updates. The native relay kept each remote
  stream's engine running until the stream closed, and while its cloud connection failed with
  `409 Conflict` the SDK's idle sweep never closed it, so one stream on macbook-server held an
  old release for more than eight hours and left the rollout at `process_version_pending`. The
  relay now ends a session after 10 minutes with no traffic, no running turn and no request or
  approval waiting (`idle_released`). The phone reconnects on its next use.

## 1.9.7 — 2026-11-12

- The tailnet listener now works with the App Store build of Tailscale. That build is sandboxed
  and could not write the certificate to the gateway's state directory ("operation not
  permitted"), so the listener stayed closed. The gateway now reads the certificate and key from
  `tailscale cert` output, checks that they match, and keeps them in memory only. The copy that
  1.9.6 wrote is removed.

## 1.9.6 — 2026-11-12

- The tailnet listener serves HTTPS. Claude Desktop accepts a plain `http://` gateway only on
  loopback, and its configuration window drops any other `http://` URL when it saves, so the
  1.9.3 endpoint could not be used. The gateway now serves the tailnet with this Mac's own
  Tailscale certificate (Let's Encrypt, from `tailscale cert`), fetches and renews it itself,
  and stays closed on the tailnet without one. `gateway claude-desktop configure --direct
  --tailnet` writes the `https://NAME.ts.net:PORT` endpoint. The tailnet must allow HTTPS
  certificates. The Mac app's Tailscale binary runs as its command line from the background
  service (`TAILSCALE_BE_CLI=1`); without it, it tried to open its GUI and the certificate was
  never fetched. 1.9.5 was not published.

## 1.9.4 — 2026-11-12

- The phone reaches a Mac again after ChatGPT 26.1106.51428, and that Mac shares its native
  chats again. The update ships the Codex 0.167.0-alpha.4.1 app engine, which the remote relay
  refused ("requires the matching Codex CLI build") and paused as `failing`, while the shared
  host reported native sharing unavailable. Its remote-control transport and processor, state
  migrations and `auth.json` format are byte-identical to the admitted 0.167.0-alpha.3.2. The
  rebuilt relay passed its 47 tests, the upstream `remote_control` suite (165) and the relay
  end-to-end check against the signed engine, and the engine passed every stdio and Unix
  shared-native phase with and without an explicit host engine path.

## 1.9.3 — 2026-11-11

- Claude Desktop Code sessions can run on another machine over SSH while using this Mac's
  gateway. Claude Desktop sends such a session's inference from the remote host and refuses
  a loopback endpoint for it, so the gateway can now also listen on this Mac's own Tailscale
  addresses when the configuration sets `"tailnetListener": true`. Only tailnet peers are
  accepted, and every request still needs the client token. `gateway claude-desktop
  configure --direct --tailnet --ssh-host HOST` points the profile at that address and
  writes the `sshHostAllowlist` that makes the app offer SSH environments. The listener is
  off by default and follows a live configuration edit without a restart.

## 1.9.2 — 2026-11-11

- The gateway can serve Claude Desktop itself. `gateway claude-desktop configure --direct`
  points the app's profile at the gateway's own port and lists one row per catalog model,
  including GPT accounts, local models and API models. The separate adapter process and
  the private inference gateway are no longer needed for a new setup; both stay supported.
  The gateway resolves the same Claude-safe model IDs the adapter used, clamps an effort
  the route does not offer, and answers `GET /v1/models` in Anthropic's shape for a client
  that sends `anthropic-version` or `x-api-key`. Other clients keep the alias list.
- Claude Desktop configuration can opt into native `behavesAs` model metadata
  with `--native-model-metadata`. Secondary reasoning models keep stable opaque
  IDs, while older saved-chat routes remain accepted and explicit effort caps
  survive migration. The existing mapping remains the default.

## 1.9.1 — 2026-11-11

- Claude Fable 5.2 and Mythos 5.1 now advertise a 1M context window instead of 200K.
  Fable 5.2 runs through the Claude CLI's `[1m]` variant, because CLI 2.1.299 does not
  yet recognize the model and runs its plain ID at 200K. Its gateway alias keeps the
  plain ID, so saved chats keep working. Codex previously limited Fable 5.2 chats to
  about 180K, so a chat switched to it after compaction could fail with "ran out of room
  in the model's context window". Sonnet 4.6 and Haiku 4.5 stay at 200K: on a
  subscription, Sonnet's 1M variant needs paid usage credits, and Haiku has none.

## 1.9.0 — 2026-11-10

- Codex app context items that arrive as a `function_call_output` with a name but no
  `call_id` (such as `codex_apps_open_page`) are rewritten once, before any provider,
  as a user context message `<external_NAME>…</external_NAME>`. They previously failed
  every gateway turn on Claude and other translated routes with "Responses request
  contains invalid or unsupported data". Request telemetry counts them as `contextOutputs`.

## 1.8.9 — 2026-11-10

- A provider can set `cacheMissLimit` (3 to 12, default 3) to allow more measured
  large cache misses in a row before the five-minute cache-safety stop. DeepSeek on
  OpenRouter builds its prefix cache asynchronously, so a fresh Flash worker could be
  paused after three cold requests although its cache was still warming. Unknown usage
  and refusals keep the two-miss limit, and other providers are unchanged.

## 1.8.8 — 2026-11-10

- Chat Completions servers (local Qwen through vLLM) now report every context overflow
  as `context_length_exceeded`, including vLLM's "max_tokens must be at least 1, got 0"
  for a prompt that fills the window exactly and overflow wording without the usual token
  counts. Codex then compacts instead of ending the turn with an upstream error.
- A conversation that keeps overflowing a Chat Completions provider stops reaching it
  after 25 consecutive refusals within ten minutes. The client gets one non-retryable
  error that asks for a fresh worker with a compact handoff, instead of trimming one
  history item per request for an hour. Any completed request resets the count.

## 1.8.7 — 2026-11-10

- Large chats get one additional request to recover from two measured cache misses.
  If reuse still fails, the five-minute cooldown has a fixed deadline that retries
  cannot extend. After the cooldown, one recovery request can check whether the
  provider cache is working again. Unknown cache usage and provider refusals retain
  their earlier spending limits. The error reports the remaining wait and preserves
  the chat history.

- Linux rollout checks verify external component executables through procfs,
  so minimal hosts without `lsof` can attest a live tunnel while mismatched
  executables and process start stamps remain pending.

## 1.8.6 — 2026-11-09

- Fixed a rolling-update regression introduced in 1.8.5: changing the gateway auth
  command spelling and deadline made retained native writers reject new desktop and
  SSH connections. New clients can attach using the earlier metadata only after
  proving both command aliases execute identical code for the same managed install.
  Endpoints, credential arguments, client settings and the existing writer stay exact.

## 1.8.5 — 2026-11-09

- Provider token authentication uses a lightweight CLI path instead of importing the
  entire provider/service stack. New auth rows permit a bounded 15-second cold start,
  and new generated command references prefer `gatefox`. Existing `gateway` and
  `harness-gateway` launchers remain compatible. Fresh installs select GateFox config
  and install folders and export the canonical `gatefox` command from all launchers.

- The sidebar brand is only GateFox. The Harness Gateway subtitle and its spoken
  accessibility label have been removed.

- The macOS app includes a **Submit an issue** link in the sidebar that opens
  the GateFox feedback board in the default browser.

## 1.8.4 — 2026-11-09

- Home Linux CI now runs successfully with portable platform checks, bounded test
  memory and deterministic asynchronous test waits. Published release versions and
  changelog entries are connected to the landing page.

- Chat-registry caches invalidate when file permissions or ownership change,
  even when the filesystem reports the same modification and change timestamps.

- `gatefox chats migrate --apply` is blocked only by processes on the same Codex home: an
  engine with another `CODEX_HOME` (such as Mission Runtime's `~/.codex-primary`), a test
  run, or an inference-only `gateway serve` no longer stops it. A process without
  `CODEX_HOME` counts as `~/.codex`.

## 1.8.3 — 2026-11-09

- The app shows GateFox once in the sidebar, with Harness Gateway beneath it.
  The window title text is hidden and the footer shows only the version.

## 1.8.2 — 2026-11-09

- A cancelled Claude turn whose interrupt times out no longer blocks the chat for
  an hour. Gateway deliberately closes that CLI and permits a new session on the
  next caller request, subject to the cache guard. Genuine crashes still keep
  their replay holds, and the cancelled request is never replayed automatically.

## 1.8.1 — 2026-11-09

- The package is `@edihasaj/gatefox`. The installer and app builder still accept a backend
  packaged as `@edihasaj/harness-gateway` or `@edihasaj/subscription-gateway`. The Claude
  Desktop help and errors, the Grok config marker (an old marker is replaced, never
  duplicated), the native app's type and Swift package, and the README now say GateFox.
  The README links the 1.8.0 GateFox download.

- `gatefox chats migrate` moves saved gateway chats from the provider id
  `subscription_gateway` to `gatefox`. Without `--apply` it only reports. With `--apply`
  it needs ChatGPT and the service stopped, rewrites the provider in each rollout's
  first line (including the engine's compressed `.zst` rollouts), copies
  `state_5.sqlite`, then moves the chat rows. `--revert` moves them back. Both ids stay
  registered.

- The app's rename to GateFox.app leaves `Harness Gateway.app` as a link to it. launchd
  keeps the loaded service's old program path until the next login, and the service plan
  stores the old app's Node path for the Claude components; without the link, a service
  restart failed with exit 78 and the Claude adapter could not start until the next login.

## 1.8.0 — 2026-11-09

- A Claude chat whose login fails before any reply, tool result or queued message no
  longer stays blocked behind a crash hold. The next request tries the saved login again.
  A failure after the turn produced output keeps the hold, because the turn may have
  advanced. See `docs/claude-sessions.md`.

- A Claude chat whose login fails before any reply, tool result or queued message no
  longer stays blocked behind a crash hold. The next request tries the saved login again.
  A failure after the turn produced output keeps the hold, because the turn may have
  advanced. See `docs/claude-sessions.md`.

- The app is GateFox.app, published as `GateFox-VERSION-macos-arm64.zip` with
  `gatefox-VERSION-macos-arm64.tar.gz`, under the standard `vVERSION` tag only. A Mac
  updated from 1.7.x first gets the new app at its old `Harness Gateway.app` path; at its
  next launch the app renames itself to `GateFox.app` beside it, relaunches, and moves
  the service and the command-line runtime to the new path. Permissions stay, because
  the bundle identifier and signature are unchanged. The rename waits while an update is
  unfinished. See `docs/macos-updates.md`.

- The installer also writes a `gatefox` command, with the same contents as
  `harness-gateway` and `gateway`, which keep working. An update run by a 1.7.x app adds
  it at the next install, because that updater refuses receipts it does not know.

- Fresh installations use `~/.local/share/gatefox` and
  `~/Library/Application Support/GateFox` (`~/.config/gatefox` on Linux). A Mac installed
  earlier keeps its `subscription-gateway` folders; nothing moves. The signed service
  launcher, the updater, uninstall and the app accept both.

- The Claude Desktop profile and the ChatGPT sign-in agent are named GateFox. A profile
  created as Harness Gateway is still selected.

- After a service restart, a desktop, relay session or SSH listener no longer takes the
  native ChatGPT engine away from the gateway host. The new host's claim could lose to the
  old host that was still exiting; the next client then started its own private engine, and
  every later client joined it, so rollout stayed `native_owner_pending` until every client
  disconnected. While no private engines hold the native home, a refused client now asks
  the host again for up to 20 seconds instead.

- New gateway chats are recorded with the provider id `gatefox`. Chats saved earlier keep
  `subscription_gateway`, which every engine still registers and every list still shows,
  so nothing needs reopening. `gateway desktop register` publishes a native row for both
  ids, so ChatGPT's own engine opens either. The native-config guard refuses both ids.
  Executors carry `GATEFOX_EXECUTOR` (and the older marker). The patched SDK is
  `gateway-executor-v4`. See `docs/harness-identity.md` and `docs/gatefox-rename.md`.

- gatefox.dev has search and sharing metadata on every page: canonical URLs, Open Graph
  and Twitter cards with a share image per page, JSON-LD, `robots.txt`, a sitemap with
  images and a web manifest. The deploy adds the IndexNow key file.

## 1.7.8 — 2026-11-08

- Macs that share the native ChatGPT engine can share the Codex 0.167.0-alpha.3.2 app
  engine again. It passed every stdio and Unix shared-native check, with and without
  an explicit host engine path. Until now such a Mac stayed `native_owner_pending`
  and ran native chats in private engines.

## 1.7.7 — 2026-11-08

- The remote relay accepts the Codex 0.167.0-alpha.3.2 app engine that ChatGPT
  26.1103.41825 shipped on 8 November. The installed relay refused it after a service
  restart and paused as `failing`, so the phone could not reach that Mac. Its
  remote-control transport, state migrations and `auth.json` format are unchanged from
  the admitted 0.166.0-alpha.6. Native sharing on the host still waits for its own check.

## 1.7.6 — 2026-11-08

- The app updater now also accepts standard `vVERSION` release tags and the GateFox
  release names (`GateFox-VERSION-macos-arm64.zip` holding `GateFox.app`, and
  `gatefox-VERSION-macos-arm64.tar.gz`). A release must carry `app-update.json` to
  count as an app update, so command-line-only releases are ignored. This prepares
  the 1.8.0 rename; 1.7.6 itself keeps the Harness Gateway names.

- A public [roadmap](docs/roadmap.md) lists the next steps for contributors: the
  Claude apps, DeepSeek, and a Chat Completions ingress for other harnesses, each
  with a GitHub issue.

- The project is now GateFox (https://gatefox.dev, `edihasaj/gatefox`). The app's
  window, Dock and menu name, permission prompts and update messages say GateFox.
  The app file stays `Harness Gateway.app` for now, and the bundle ID, service
  labels, folders, Codex provider ID and Claude Desktop profile name are unchanged,
  so installed Macs and their updates keep working.

- The README and the guide now start with a single-Mac setup: install, connect your
  accounts, start the service. Adding more Macs is a separate, optional chapter. The
  long README moved to `docs/cli.md`, and `docs/reference.html` is a new searchable
  index of every doc, generated from each page's summary by `npm run docs:site` and
  checked by `npm run check`.

## 1.7.5 — 2026-11-08

- A large chat is no longer paused when its client changes the tool list. Codex can add
  MCP tools a few seconds after a chat resumes, which forces Claude to rebuild its cache.
  The cache guard counted that rebuild as a second cache failure and stopped the next
  request, although that request would have reused the rebuilt session. Such rebuilds
  now use the same four-rebuild allowance as cancelled requests, so a tool list that
  changes on every request still reaches the stop.

- Live Claude sessions now get 60 seconds to start instead of 15. On a heavily loaded
  Mac, the Claude CLI took up to 25 seconds to answer its first request, so chats
  failed with `initialize_timeout`.

## 1.7.4 — 2026-11-06

- Successful client compaction can recover a Claude chat held after its live
  session crashed. Previously compaction left the crash hold in place, so even
  a compacted chat remained blocked. The dead-session error now explains that
  retrying restarts the idle-hour wait. Thanks to Edi Hasaj for the report.

## 1.7.1 — 2026-11-06

- `gateway claude-config` now keeps Claude Code's auto mode working on 2.1.319 and later. That
  release asks the server for its safety review, which this gateway does not offer, so it denied
  every reviewed action. Generated settings turn that off so the client-side classifier is used.
  Regenerate existing Claude settings to pick this up.

- Native Messages requests can now use later system instructions through
  `anthropic-api` routes. These messages retain their position and authority,
  including after tool results. The Claude Code update check now treats a route
  rejection as a compatibility failure instead of allowing this known defect.
  Thanks to Edi Hasaj for reporting the incompatibility.

- Restarting a Claude session no longer races the previous session's cleanup.
  Each generation now owns its working directory and files, so delayed cleanup
  cannot delete the replacement's directory and fail its startup. Thanks to Edi
  Hasaj for reporting the failure.

- Claude Code's auto mode now works through the gateway. Its safety classifier reaches a real Claude
  model through a restricted, tool-free one-turn run. Previously every review was refused, so guarded
  actions never ran. With no unambiguous Claude route the request stays refused, and a changed
  classifier request blocks a Claude Code update.

- A provider account with no balance now fails with a readable message instead of a vague 502.

- Claude Code now works on Qwen and other routes without its default effort. `gateway claude-config`
  starts on an effort the launch model offers. The update check now sends requests through the real
  provider adapters, so a refusal like this one blocks an update.

- Claude Code updates are now checked against the gateway's real Messages parser. Each candidate
  runs real Claude Code through plain, recognized-model, MCP, tool, subagent and auto-mode scenarios
  against a synthetic backend, and a request field the gateway does not recognize blocks the update
  even when the client recovers by retrying. No provider or paid inference is used.

- `gateway claude-config` now gives Claude Code a working setup. GPT and Qwen appear in `/model`,
  where Claude Code's discovery would have hidden them; compaction uses the launch model's real
  context window instead of an assumed 200K; and hint headers are turned on.

- Claude Code side requests and subagents no longer disturb a live session. With hint headers on,
  compaction requests take the compaction path and titles or classifiers run on their own. A subagent
  now has its own conversation instead of sharing its parent's session key.

- Installing a release can no longer move the execution host under an open ChatGPT. The hold on
  that move started open in each new service controller and only closed after its first process
  scan. A release that had waited out the 15-minute grace could therefore move the host in those
  moments, which happened on two Macs at the 1.7.1 install, and ChatGPT restarted on one of them
  within about two minutes. A controller now starts held and releases only once a scan finds no
  app attached.

- `gateway health` no longer warns about a native relay that has nothing to update. Releases reuse
  a built relay, so a running relay can carry an older release label while its binary is
  byte-identical to the installed one. `gateway rollout` already compared the bytes, but health
  compared only the label, so all three Macs reported `lagging native-relay` after every release.
  A relay whose bytes differ still warns.

## 1.7.0 — 2026-11-05

- A Claude refusal no longer holds the chat. Gateway treated a `reasoning_extraction` refusal as a
  crashed CLI, so every later message in that chat failed before reaching Claude until it had been
  quiet for an hour, and each attempt restarted the hour. The next message now starts a new session
  and goes to Claude, which costs one full resend of the chat. The cache stop still limits repeats:
  refused requests always count, including ones that report no usage, so repeated refusals stop
  after two resends. A chat that recovers is not stopped on its next message.

## 1.6.9 — 2026-11-05

- A follow-up message can no longer trip the cache stop. Sending a message during a turn cancels
  that request and can close Claude's live session, so the next request has to rebuild the chat.
  Gateway counted the cancelled rebuild and the finished rebuild as two cache misses, then stopped
  a request that would have continued the rebuilt session cheaply. A 368,000-token chat stayed
  stuck this way on 5 November, and retrying kept it stuck. Requests the caller cancels no longer
  count, and the one rebuild after a cancellation is excused, for up to four rebuilds in a row
  without cache reuse. Timeouts, shutdowns and clients that disconnect in a retry loop still reach
  the stop, whose message now says to wait 5 minutes and that retrying restarts the wait.

## 1.4.8 — 2026-11-02

- Give identified SDK turns one compaction recovery signal after the large-context
  cache guard stops inference. Unchanged retries and cold compactions remain bounded.
- Fix Gateway SDK full-context accounting so the next user turn compacts the same
  chat on its selected model, without rewriting cumulative usage totals. Preserve
  native behavior outside marked Gateway executors.

## 1.4.7 — 2026-11-02

- Classify rejected Copilot tool names using fixed categories and counts, without
  recording names or arguments. Distinguish malformed names, declared aliases
  and undeclared names while preserving strict refusal and no automatic replay.

## 1.4.6 — 2026-11-02

- Preserve warm Copilot sessions across documented title, warning and empty queue
  notifications. Adopt the updated event guard into existing sessions, while
  refusing unattended model starts and retaining client-owned tool execution.
- Stabilize equivalent OpenRouter Responses tool catalogs to avoid needless
  cache-prefix changes. Add content-free diagnostics for large cold requests.
- Recover a stale Claude reverse forward only with a private receipt proving
  its exact process, start time and connection, after its source client exited.

## 1.4.5 — 2026-11-02

- Grant inactive cache histories inherited from the old guard one bounded fresh
  warm-up. Resuming an hour-old or days-old chat no longer combines its cold seed
  with stale pre-upgrade strikes. Tracked active requests retain their history,
  and later module upgrades cannot repeatedly clear a new safety stop.

## 1.4.4 — 2026-11-02

- Copilot public reasoning summaries retain their type during live continuation.
  Tool results and follow-up messages can continue the original session without
  a false history mismatch, restart or full-history replay.

## 1.4.3 — 2026-11-02

- Cache safety starts a fresh warm-up after five minutes without request activity,
  allowing chats to resume after provider cache or session expiry. Repeated large
  uncached requests during active work still stop before another inference.
- Overlapping requests and long inference preserve the active cache history;
  blocked retries cannot reset their own safety stop.

## 1.4.2 — 2026-11-02

- Chat Completions providers now recover known transient connection failures
  within the existing two-minute outage budget. Retries preserve the selected
  account, model and request, keep streaming heartbeats active, and stop when
  cancelled. HTTP replies and partial streams are never replayed by this recovery.
- Tailnet diagnostics retain fixed network error codes, distinguishing temporary
  DNS and dial timeouts from certificate failures without recording addresses.

## 1.3.5 — 2026-11-01

- Fix Claude live-session recovery when tool results arrive with new caller
  messages. Apply a shared large-context cache safety stop across every provider,
  including measured failures, cancellations and repeated missing cache metrics.

## 1.3.4 — 2026-11-01

- Routine worker policies can explicitly prefer paid DeepSeek V4 Flash after
  local models and before subscriptions, while preserving existing policies and
  worker pins. OpenRouter discovery retains published model names as labels.

## 1.3.3 — 2026-10-31

- Managed coding/test profiles can advertise an explicit compaction threshold.
  Bounded 128K role settings avoid repeatedly compacting near a 32K window and
  prevent a newly added worker alias from inheriting a generic SDK context size.

## 1.3.1 — 2026-10-31

- Managed worker policies are hidden from normal model pickers while configured
  roles and existing chats retain their routes. Gateway Activity shows the pinned
  model/account for locally served managed workers without changing their saved
  model, permissions or execution state.

- Internal worker policies can explicitly configure effort for one candidate,
  allowing Qwen implementation at xhigh while subscription fallback keeps medium.
  Existing policies and fixed model requests retain their reasoning behavior.

- The remote relay no longer pauses itself after a gateway restart that coincides
  with the native Codex database being recovered. Its registration read had no busy
  timeout, failed at once with "database is locked" and exited three times in a row,
  which set the relay aside for half an hour and cut the phone off from that Mac. The
  read now waits for the lock and retries briefly, and every relay stop logs its fixed
  reason instead of the same generic line.

## 1.3.0 — 2026-10-31

- Native engine sharing accepts the Codex app engine 0.166.0-alpha.5.1 after the
  shared-native fixture passed against the signed engine over stdio and Unix.
  Macs that share native work report `ready` again instead of
  `native_owner_pending`.

## 1.2.9 — 2026-10-31

- The remote relay accepts the Codex app engine 0.166.0-alpha.5.1, which ChatGPT
  shipped on 30 October. The relay refused it, paused itself after three exits, and
  phones could no longer reach any Mac. The engine's remote-control contract was
  reviewed against 0.165 and is unchanged.

## 1.2.0 — 2026-10-29

- Opt-in managed worker aliases now enforce provider selection, fresh capacity
  checks, subscription reserves, permitted DeepSeek V4 Flash fallback and durable
  provider affinity in Gateway code. Ordinary requests retain a bounded context
  budget; client compaction has a separate capped allowance on the same existing
  provider. Explicit models, permissions and independent reviewer roles retain
  their bindings. Thanks to Edi Hasaj for requesting code-enforced routing and
  identifying the duplicated instruction policy.

- Fixed the cause of Qwen's garbled tool calls. Gateway showed Chat Completions models opaque
  tool names such as `tool_14`, and Qwen had to recall that index token by token. On real
  failure contexts it was unsure at exactly that token, which is where names such as `tool_`
  and `tool=` came from. Tools now keep their real names on the wire. Across 12 replayed
  contexts the chance of an invalid token per call fell from about 6% to about 0.004%, and
  lower temperature did not help. This corrects the 5 November note that real names showed
  no benefit: that test was too small to see the effect. The retry stays as a backstop.

- Cache safety no longer stops a provider declared `selfHosted: true`, such as local Qwen. Two
  large cache misses in a row stopped a worker's next request, which protected no quota or
  credit on a model you run yourself and sent the task to a metered fallback. Qwen lost ten
  turns this way between 1 and 3 November. Gateway still records these misses as `observed`.
  The setting is explicit because a local address can be a proxy to a metered upstream, so
  every other provider keeps the same stop.

- App updates now clean up after themselves. Update transactions skip the installer's
  release pruning, and nothing pruned gateway generations at all, so one Mac held 240
  generations (21 GiB) and eleven releases. After an update finishes, the updater now
  removes old releases and old generations that no running process refers to.

- Local Qwen workers now survive a garbled tool call. Qwen sometimes returns a broken tool
  name such as `tool=` or `tool_1=apply_patch`, and the gateway treated that as a final
  failure, so the worker's turn ended and its parent moved the task to Sonnet. Over the last
  two weeks 83 of 113 failed Qwen turns ended this way, and 83 of 234 Qwen workers lost at
  least one turn. The failure is now retryable, so a Codex client asks again and the model
  samples a new answer. Every call in a batch is checked before any is released, so a retry cannot
  repeat a call that already ran.

- Reconnecting no longer hangs on attachment requests. The app asks about dozens of chats
  when it reconnects, and for each unloaded gateway chat the adapter hashed the whole
  gateway SDK (367 MB) and sent the host its whole catalog (3 MB). Forty at once took about
  35 seconds of hashing, then overflowed the socket's 16 MiB send limit, so most of them
  failed with "send queue is full". Concurrent requests now share one acquire, and the adapter
  does not hash an unchanged SDK again. Anything that spawns the SDK still verifies its bytes.

- An older SSH listener now retires within about two minutes of being asked instead of
  declining indefinitely. A listener declines a request to retire when the connected app
  sent anything in the last 30 seconds, and the proxy's checks fell in step with the app's
  own timer, so on macbook-server every check landed right after the app's traffic. A
  declined request is now repeated after 35 seconds and again after 50 seconds, and the
  regular checks wait a random extra delay of up to 30 seconds.

- A Mac that another Mac's ChatGPT reaches over SSH now finishes an update by itself. The
  app keeps its connection open and reconnects through the running listener, so an older
  listener never became idle and kept the old release until someone signalled it. The
  connection's proxy now checks every 2 minutes whether its listener runs another release
  than the installed one, and if so asks it to retire when idle (the same request `gateway
  native install` sends); the app then reconnects through a listener on the installed
  release. A busy listener declines and is asked again later.

- ChatGPT no longer restarts when the execution host restarts while it is idle. The
  desktop adapter used to end its session when the host's connection closed; it now
  rejoins the restarted host's engine as the same session, replays the app's
  initialization and resumes the native chats it had loaded. A restart during a running
  native turn still ends the session as before.

- Installing a release no longer restarts ChatGPT through the execution host either. The
  host's quiet move to a new release closed every attached app's connection, which
  ChatGPT 26.1029 does not survive; the move now waits while an app is attached, except
  when the host refuses a newer adapter. Rollout accepts a held host on a release with the
  installed SDK, verified against its own release.

- Installing a release no longer crashes ChatGPT. The desktop adapter used to exit under
  the connected app once it was idle, which made ChatGPT 26.1029 restart with "hit a
  snag"; it now moves only for a release that changes the gateway SDK and otherwise
  waits for the app's next launch. Rollout counts that adapter as retained and health no
  longer reports it as lagging. Takes effect from the install after the one that ships it.

- A Claude live-session reseed caused by `fingerprint_changed` now records which part
  changed (`changed`: model, thinking, Fast, instructions or tools, with added, removed
  and edited tool counts, never names), so a burst of uncached reseeds that trips the
  cache-safety stop can be traced to its cause. Behaviour is unchanged.

- The phone reaches Macs whose ChatGPT updated to 26.1029 again. The native relay is
  rebuilt to accept its engine, Codex 0.166.0-alpha.6, whose remote-control transport,
  state migrations and login are unchanged from the admitted 0.166.0-alpha.5.1; the
  installed relay refused it and was paused as `failing`. The engine is also shared by
  the native host after passing the shared-native fixture.

- Releases finish without a restart. `gateway rollout` reports `ready` once a live-moved
  service's controller, execution host, inference and canary run the installed release;
  the service root and a byte-identical native relay keep their older label until a
  natural start and are counted as `retained`. A live controller swap refused only by a
  brief host probe or restart check now retries within seconds instead of every two
  minutes, which could lose every time on a Mac whose host is probed each minute, and
  logs `self_upgrade_waiting: handover_busy` once. `gateway health` no longer blames
  Claude Desktop components for a swap that simply has not happened yet.

- Releases reach every Mac without a restart, and a release that would block chats can no
  longer ship. Each release now carries a versioned forward contract
  (`forward-preparation.js`), so an older execution host prepares newer chats with the new
  release's own code whatever preparation code changed. A pre-publish check
  (`scripts/check-forward-compat.mjs`, also run by the app publisher) runs the deployed
  release's own forwarding code against the candidate and refuses to publish when it
  would refuse it. `gateway rollout` reports `blocked: release_skew` and `gateway health`
  fails while chats of the installed release are refused. `gateway service restart
  --interrupt` restarts at once, ending running turns, for the rare case nothing else covers.

- Fix chats that would not open after a Codex SDK update on a busy Mac. An older
  service refused every newer adapter whenever the release changed the feature
  schema data, which every SDK update does, and the urgent move then waited for a
  moment with no turn running that a Mac with back-to-back agents never has. A
  forwarded generation is now prepared by the installed release's own modules, so a
  schema change alone no longer blocks it. This takes effect from the release after
  the one that ships it.

- Opt-in mid-turn model changes from the desktop picker: with
  `"midTurnModelSwitch": true`, a model change made while a gateway turn runs also
  reaches that turn's next inference step, when the tokenizer recount and the SDK's
  review-group check allow it. Otherwise it applies from the next turn, as before,
  and the desktop sees no error. A running turn's model change, whoever sends it,
  now gets the same context recount as a new turn, so a mid-turn switch to Claude
  can no longer overflow its window.

- Gateway chats run on Codex 0.166.0 (from 0.163.0). Its experimental
  `wake_on_agent_messages` feature lets an idle chat continue on its own when a
  subagent finishes; set it under `[features]` in `~/.codex/config.toml`. The six
  gateway SDK patches were ported, and two 0.166 checks now treat a legacy
  `subscription_gateway` chat and the executor's `openai` alias as one gateway, so
  legacy chats still resume.

- Fix the model-switch guard refusing a switch between two aliases of one upstream
  model family (for example `team/large` to `team/small`): it read the family from
  the alias text. The catalog now publishes each row's `tokenizer_family`, computed
  from the upstream model name.

- Copilot 1.0.103 and later start again: the CLI retired `--no-remote` and exits
  when it is given, which blocked provider maintenance. A verified managed
  installation from 1.0.103 omits it (remote hosting there needs explicit flags
  the gateway never passes); older or unknown versions keep it.

- No forced restart after a release: once a live-updated service's chats drain
  (no running turn for 5 minutes), its execution host moves to the new release by
  itself, without touching inference, tunnels or Claude Desktop components. `gateway
  health` no longer reports a live-moved service as lagging or blocked by Claude.

- `gateway health` says why a lagging service has not moved: with Claude
  Desktop components it warns that only `gateway service restart --force`
  moves it; otherwise it points at `gateway activity` for the turns it waits on.

- Per-chat rollout: after a release is installed, the running service serves
  newer adapters on that release's own verified gateway SDK instead of refusing
  them with "This Mac's gateway service is moving to the newer release". New and
  resumed chats move to the new release one at a time; running chats stay on
  their engine, and old engines retire once empty. No service restart is needed.

- Fix Claude chats locking with "Claude's live session was preserved" when a
  message sent while a tool or subagent ran was recorded before the tool's
  output: the session now relays the results and then the messages.

- Fix new chats failing with "Execution operation failed" after a Harness
  Gateway app update while the service kept running: the service now accepts the
  app's signed copy of the very gateway SDK it started on. Masked execution
  failures now name a fixed reason class and are recorded as
  `execution_request_failed`.

- Fix Claude live-session recovery when tool results arrive with new caller
  messages. Apply a shared large-context cache safety stop across every provider,
  including measured failures, cancellations and repeated missing cache metrics.

- Routine worker policies can explicitly prefer paid DeepSeek V4 Flash after
  local models and before subscriptions, while preserving existing policies and
  worker pins. OpenRouter discovery retains published model names as labels.

- Managed coding/test profiles can advertise an explicit compaction threshold.
  Bounded 128K role settings avoid repeatedly compacting near a 32K window and
  prevent a newly added worker alias from inheriting a generic SDK context size.

- Managed worker policies are hidden from normal model pickers while configured
  roles and existing chats retain their routes. Gateway Activity shows the pinned
  model/account for locally served managed workers without changing their saved
  model, permissions or execution state.

- Internal worker policies can explicitly configure effort for one candidate,
  allowing Qwen implementation at xhigh while subscription fallback keeps medium.
  Existing policies and fixed model requests retain their reasoning behavior.

- The remote relay no longer pauses itself after a gateway restart that coincides
  with the native Codex database being recovered. Its registration read had no busy
  timeout, failed at once with "database is locked" and exited three times in a row,
  which set the relay aside for half an hour and cut the phone off from that Mac. The
  read now waits for the lock and retries briefly, and every relay stop logs its fixed
  reason instead of the same generic line.

- Native engine sharing accepts the Codex app engine 0.166.0-alpha.5.1 after the
  shared-native fixture passed against the signed engine over stdio and Unix.
  Macs that share native work report `ready` again instead of
  `native_owner_pending`.

- The remote relay accepts the Codex app engine 0.166.0-alpha.5.1, which ChatGPT
  shipped on 30 October. The relay refused it, paused itself after three exits, and
  phones could no longer reach any Mac. The engine's remote-control contract was
  reviewed against 0.165 and is unchanged.

- A gateway chat that switches to a model with another tokenizer is checked before
  its turn is sent. Codex decides compaction with the previous model's counters, so a
  chat that GPT-6.1-Terra counted at 591K tokens exceeded Claude Sonnet 5.5's 1M
  window and failed with "ran out of room" on every retry. The adapter now recounts
  the last measurement for the selected model and, when it would not fit, refuses the
  turn with the way out: switch back, run /compact, then switch again. Claude CLI
  overflows also keep their used and maximum token counts in `request_failed`.

- Opt-in managed worker aliases now enforce provider selection, fresh capacity
  checks, subscription reserves, permitted DeepSeek V4 Flash fallback and durable
  provider affinity in Gateway code. Ordinary requests retain a bounded context
  budget; client compaction has a separate capped allowance on the same existing
  provider. Explicit models, permissions and independent reviewer roles retain
  their bindings. Thanks to Edi Hasaj for requesting code-enforced routing and
  identifying the duplicated instruction policy.

- The desktop adapter no longer refuses to start when the native model cache lacks
  a model the engine lists. This happens when another Codex version wrote the cache
  or the engine could not refresh its models. Gateway chats start without native
  metadata for those models, the adapter records `native_catalog_incomplete`, and a
  corrupt cache or a gateway alias that equals an engine model ID is still refused.

## 1.1.1 — 2026-10-27

- SSH proxy output now crosses fresh child pipes with backpressure and complete
  draining. This prevents macOS error 35 from ending otherwise healthy Studio
  connections when the client briefly stops reading a large response.

## 1.1.0 — 2026-10-27

- Native sharing and the remote relay accept the verified Codex app engine
  0.165.0-alpha.1.2 after separate source review and signed-engine checks.

## 1.0.9 — 2026-10-27

- Desktop app distribution now requires both the native relay and gateway
  executor in its verified backend archive, preventing an incomplete desktop
  update from being signed and published.
- The complete desktop bundle restores the signed gateway executor and native
  relay omitted from 1.0.8. That incomplete release was removed from the stable
  update channel. All Copilot and Diagnostics fixes from 1.0.7 remain included.
- Copilot zero-parameter function calls accept omitted arguments as an empty
  object, matching the provider protocol. Explicit invalid arguments still fail
  validation, and custom tools continue to require their declared input.

## 1.0.7 — 2026-10-27

- Copilot tool calls now accept the SDK's documented default function type when
  the optional type field is absent. Exact catalog matching, unique call IDs,
  argument validation, and client-owned execution remain enforced. This fixes a
  compatibility error that could trigger repeated response-stream reconnects.
- The app adds Diagnostics for cache reads, writes and hit coverage, Copilot
  session rebuilds, provider failures and retry signals. Missing cache reports
  stay distinct from measured zero across provider adapters. New Copilot tool
  failures record fixed structural reasons without storing prompts or arguments.
- Loaded gateway chats retain compatible picker aliases after a Codex account
  rename, and the account-name verification checks saved-chat resume behavior.

## 1.0.6 — 2026-10-27

- Managed Macs prefer the verified, Developer ID-signed gateway executor for
  MCP Keychain access. The executor retains release compatibility checks and
  safely falls back to the matching CLI during app updates. Keychain approval
  persistence still requires verification on the target Mac.

## 1.0.5 — 2026-10-27

- The Gateway app and CLI now ship together as version 1.0.5. Selected-machine
  app releases can be published as prereleases, which automatic updaters ignore.
  This rollout targets MacBook and macbook-server; Studio remains unchanged.

- Harness Gateway has a read-only **Activity** screen and `gateway activity
  [--json]` command. They inspect existing executors and saved turns, including
  completions and failures that happened while the viewing app was disconnected.
  Unavailable execution remains **unknown**, and recorded outcomes never imply
  that work is currently running. No Codex application, read receipt, model,
  permission or turn is changed. This does not repair Codex's native unread dots.
  Thanks to Edi Hasaj for reporting the missing outcomes after closing his laptop.

- `GET /v1/availability` and `gateway availability [--json]` report what each
  provider can serve right now: local model server health per router address,
  this Mac's queue load, subscription quota (from Spendwatch when
  `availability.spendwatch` is set, joined by the account email of each local
  login, or from the gateway's own usage counters), the OpenRouter balance, and
  recent quota, throttle, authentication and connection failures. The gateway
  reports facts only and never changes routing. Collection starts on the first
  request and stops after 30 idle minutes. See `docs/availability.md`.

## 1.0.4 — 2026-10-26

- OpenRouter API routes now send their documented session-affinity header using
  the caller's existing session or prompt-cache identity. This enables sticky
  routing before the first cache hit and improves Z.AI/GLM cache affinity while
  preserving caller cache fields, provider order and retention settings. The
  header is restricted to OpenRouter's official HTTPS API endpoint.

## 1.0.3 — 2026-10-26

- Opening an unloaded subagent now reuses the loaded parent's executor, even
  when model or role changes have created a newer catalog generation. This
  prevents a blank subagent page caused by the SDK rejecting a resume on the
  wrong engine. Opening the child preserves its model and permissions and starts
  no inference. Thanks to Edi Hasaj for reporting the missing subagent content.

## 1.0.2 — 2026-10-26

- Unix/SSH sessions no longer disconnect repeatedly when a newer release is
  installed. The containing listener owns upgrade retirement; ending one session
  cannot upgrade that already-running process. Existing sessions keep their
  native executor, while stdio adapters retain their normal idle upgrade path.
  Thanks to Edi Hasaj for reporting frequent connected-machine drops.
- Connection diagnostics now distinguish local session completion or failure,
  listener shutdown, protocol and queue limits, socket errors, and unclassified
  transport closure. `gateway diagnostics` groups close causes and WebSocket codes
  without recording close-reason text, exception messages, or request contents.
- The experimental unread-receipt candidate has additional race and hydration
  guards. It remains outside the installed client; this release does not modify
  the signed ChatGPT app or claim that its unread UI has been verified.

## 1.0.1 — 2026-10-26

- Stock desktop adapters no longer replay a historical completion when a chat resumes.
  The renderer can mark the chat read before that replay arrives, then keep its blue dot
  because its automatic read hook ignores the same completed turn. Live completion
  notifications and saved history remain intact. Offline completions may lack a blue
  dot until the client can reconcile durable read receipts safely. Thanks to Edi Hasaj
  for reporting unread dots that remained after opening a chat.

## 1.0.0 — 2026-10-26

- Desktop SSH app-server proxies now preserve the native HTTP/WebSocket handshake while
  carrying their optional private device pseudonym in the opening Unix-socket upgrade.
  The listener validates it only after the upgrade and keeps malformed, duplicate, absent,
  or oversized headers as ordinary local sessions. Thanks to Edi Hasaj for reporting the
  SSH regression.

- Release versions now roll both minor and patch numbers over at nine, so
  `0.9.9` advances to `1.0.0` and `1.9.9` advances to `2.0.0`.

## 0.9.9 — 2026-10-26

- A secondary route with reasoning levels now appears in Claude Desktop's picker as
  `claude-opus-5[hg-route-<decimal>]`, keeping its real provider and model in the label, so the
  app shows its native reasoning slider for GPT, Qwen and other routed models. The row is capped
  at the route's highest supported level, the adapter clamps a level the route cannot serve
  (including the levels kept in a tool continuation's history) without adding one the client never
  chose, and the old `claude-hg-route-<decimal>` ID stays as a hidden alias so saved chats keep
  working. Routes without reasoning levels keep their opaque IDs, and no route gains a Claude
  account, family tier, or verified context window it does not have.

- Responses routes now wait longer for a ChatGPT throttle before ending a Codex chat. The Codex
  backend often returns HTTP 429 `rate_limit_exceeded` without `Retry-After` and keeps
  throttling for minutes; the gateway retried once after one second and then Codex gave
  up. Responses routes now give throttles their own 120-second budget before any output:
  one, two, four and then eight seconds per retry, jittered, or the provider's
  `Retry-After`. Stream throttles are retried too. A named throttle can use the full
  budget while an otherwise unnamed 429 retains its 60-second header compatibility limit.
  The throttle no longer reports the
  misleading "Provider usage limit reached"; it says "Provider is temporarily rate
  limiting requests; retry shortly", and real usage limits keep their own messages.
  `provider_recovered` now records its recovery `class` (`throttle` or `network`) for a
  request that outlasted an outage. Retry windows are checked again after a sleep, so a
  machine wake or event-loop stall cannot start a late retry; an in-flight attempt remains
  bounded by the caller deadline. `request_failed` now keeps only a bounded numeric
  `retryAfterMs`, and desktop telemetry separates `rate_limit` from usage and quota limits.
  Thanks to Edi Hasaj for reporting frequent rate-limit failures on Codex models.

- A short internet outage no longer ends a Codex chat. The gateway now absorbs a
  transient connection failure before any output with its own backoff — one second,
  then two, four and eight seconds per retry, jittered, for up to 120 seconds — while
  the stream's existing heartbeats keep the client alive, instead of spending the single
  retry it shared with every other temporary failure class. Other classes keep exactly one
  retry as before. `provider_retry` records the real attempt number and how long the outage
  has lasted, a new `provider_recovered` records a request that made it through one, and a
  connection failure whose happy-eyeballs attempts reported different socket codes now names
  them in `networkCodes` rather than losing them.
  Thanks to Edi Hasaj for reporting chats that ended during a short network outage.

- Desktop adapters now replay one verified terminal completion after a chat
  resumes from a sleep-time disconnect, so the current renderer can set its
  unread dot and completion alert. A private bounded ledger proves the adapter
  did not deliver the terminal to an app, and shared live/replay deduplication
  prevents a duplicate event, tool action, or read-state change. The ledger now
  records delivery per device, so each Mac that missed a completion receives one
  replay on its next resume while a device that received it live receives none.

## 0.9.8 — 2026-10-26

- Explicitly selected tools work with Chat Completions providers that end named tool calls with `stop`, including local Qwen through vLLM. Both Responses and Messages clients receive the validated tool call. Tool selection, call IDs, JSON, custom input, truncation, and stream-terminal checks remain enforced.

## 0.9.7 — 2026-10-25

- Restarted desktop clients recover running indicators when their first shared-executor discovery or metadata read is unavailable. The adapter retries saved rows from the client's own chat list and sends verified status snapshots after the executor answers, without requiring a manual refresh or starting another turn. Newer SDK status events, native live rows, and pending approvals retain their authority. Thanks to Edi Hasaj for requesting automatic running-agent discovery after restarting ChatGPT.
- A registered native relay now owns every remote-control request while its private
  socket reconnects. The app engine's startup-only suppression could be undone by a
  later `remoteControl/enable` request after a relay outage, racing the managed relay
  and leaving it at HTTP 409. Unavailable control requests now fail closed and can be
  retried through the same adapter when the relay returns; ordinary app-server requests still
  use their normal engine. Thanks to Edi Hasaj for reporting the loaded chats that
  could not regain control.
- A shared executor host that drops a chat's control connection no longer leaves that machine's chats broken until someone kills the listener. Sessions built on the shared native host now notice the loss, record `execution_host_control_lost`, and end the session the way a native engine exit does — with the engine's frame drain and the report of a confirmed engine death both bounded, so an app that stopped reading cannot hold the teardown open — and the app reconnects to a session that acquires a fresh host connection. Chats that were mid-turn keep their saved history and are not reported failed, because a lost control socket is not proof that the engine died. Thanks to Edi Hasaj for reporting the chats that never loaded again.

## 0.9.6 — 2026-10-25

- `gateway diagnostics` now includes shared-executor outcomes after desktop disconnects. Bounded, short-lived inspections collect persisted terminal turns and fixed error classes from shared gateway and native engines, including failures after a laptop sleeps. The separate `executorTurns` summary avoids adding the same outcome to adapter counts twice. Inspection clients close after each pass, never answer approvals, and never log error text. Thanks to Edi Hasaj for asking why chats stopped.
- `gateway desktop api-mode on|off|status` is a new opt-in desktop mode for macOS. The ChatGPT app starts its own signed Codex engine and uses Harness Gateway only as a plain Responses model provider, which keeps the app's `codex_app` tools (automations, thread management) working on gateway models, because the app only authorizes those tools for an OpenAI-signed engine process chain. API mode changes the native configuration through the app's own engine rather than by editing `config.toml`, remembers what it replaced so `off` can restore it, and holds every adapter path (the daemon's login preset, the service's desktop restore and a hand-run `gateway desktop register`) back while it is on. Every model, GPT included, is served through the gateway provider in this mode; see [API mode](docs/api-mode.md). Thanks to Edi Hasaj for asking for the app tools on gateway models.
- The TCP activity probe no longer mistakes Xcode's unrelated CoreDevice filesystem warning for an unanswered socket inspection. It recognizes only the complete mount-stat warning and fallback block; socket activity, other diagnostics, timeouts, and process identity changes still refuse the check. Thanks to Edi Hasaj for asking to fix the recurring macOS test failure.

## 0.9.5 — 2026-10-25

- `gateway service restart` no longer fails with a misleading "could not restart while idle" on Macs with Claude Desktop components. It now explains that those components hold every idle restart, and `gateway service restart --force` performs the documented operator restart: it still requires ChatGPT to be quit and inference to be idle, then has launchd stop and start the service and waits for the new process. Thanks to Edi Hasaj for asking for a restart that works.

- Chats saved under a retired connection alias open again. After the `claude` connection was split into `claude-primary` and `claude-secondary`, chats saved as `claude/<model>` failed with "This model alias is no longer offered by the gateway". A resume now maps a retired alias to the `-primary` replacement, or to the only matching replacement, before the chat is classified and routed. Offered aliases are unchanged. Thanks to Edi Hasaj for reporting the unopenable chats.

- Client tools that a caller declares as deferred stay reachable on gateway models that lack tool search. The gateway engine now exposes them directly while preserving their schemas, namespaces, permissions and search behavior on models that support it. Thanks to Edi Hasaj for reporting the missing tools.

- Codex scheduled tasks can now run on gateway models. Projectless automations send the home folder as the exact `~` workspace root, which the gateway engine refused as a relative path, so the run never started. Gateway chats now receive the user's home directory for that exact entry; every other path, permission and model choice is forwarded unchanged. Thanks to Edi Hasaj for asking for native scheduling parity.

- ChatGPT startup diagnostics now reach the app's own engine without adapter preflight. App-bundle replacement and native path changes no longer take the independent gateway executor offline, and the verified 0.164.0-alpha.11.1 engine is supported for native sharing and relay transport. Thanks to Edi Hasaj for reporting the update failures.

- Claude Desktop profiles list one picker row per gateway model. Recognized Claude models use the app's native effort control with an accurate `maxEffort` that keeps any lower cap already set, and opaque GPT and Qwen rows gain no Claude identity or invented controls. Explicit effort and speed aliases remain adapter-only so saved chats keep working; configuration fails above 1000 of them instead of dropping any, and also refuses catalogs whose visible rows exceed the app's 200-entry limit.

- Responses providers now recover known transient connection failures through the existing single pre-output retry and retain safe network diagnostics. Partial output, authentication refresh, and permanent connection faults are not replayed. Thanks to Edi Hasaj for reporting the Studio disconnects.

- Existing Claude Desktop adapters, private inference and SSH forwards can move under the single signed app-owned gateway service without changing their isolated settings. Loaded legacy jobs require explicit transaction-scoped force authorization; automatic restarts and wake handling preserve Claude components. Standalone adapter installation no longer creates another background job. Thanks to Edi Hasaj for identifying the extra jobs.

- Metadata maintenance settles stalled policy reads on shutdown while retaining the bounded cleanup wait for reconciliation work.

- Installed desktop-wrapper verification now uses the selected launcher's authentication helper consistently across stdio and Unix clients. Native ownership checks remain strict. Thanks to Edi Hasaj for requiring verification through the normal installed connector.

- Claude replay now preserves public reasoning-summary identity instead of presenting summaries as ordinary assistant speech. The session ledger retains genuine string assistant messages, and adopted sessions safely reseed once. Saved chats and public history stay intact. Thanks to Edi Hasaj for reporting the replay failure.

- Claude request rejections now stop retrying and preserve a safe, specific explanation when Claude refuses a chat under its private-reasoning protection policy. Caller history and model choices remain unchanged. Thanks to Edi Hasaj for reporting the failed chat.

- Subscription accounts can designate a default for bare subagent model names. Account-qualified aliases keep their own routing, and automatic review uses the same designated Codex account. Adding a second account no longer makes these names ambiguous when a default is configured.

- Codex subscription routes can report provider-supplied quota windows alongside Claude observations without changing native account usage. Missing counters remain unavailable, and replacing a credential file invalidates its old observations.

- The gateway now distinguishes unsupported subscription capabilities and policy refusals carried in an error type from generic inference failures. HTTP quota failures retain their safe diagnostic class, and sharing-limit messages identify gateway subscription sharing without claiming the native account is exhausted.

Legacy standalone service installation now confirms that the previous job and
process have stopped before loading a replacement or a restored definition.
Provider maintenance failures retain bounded, scrubbed diagnostic metadata so
failed checks can be investigated without saving private output. Thanks to Edi
Hasaj for identifying the recovery and diagnostic gaps.

The native relay and shared native host now accept ChatGPT engines
`0.163.0-alpha.11` and `0.163.0-alpha.11.1`. Both engines use the same
`app-server-transport` source as the relay's linked `0.163.0-alpha.10.2` SDK and
passed the isolated shared-native checks for disconnect, reconnect, steering,
Stop, pending approvals, and commands that run exactly once. Gateway chats keep
using the gateway SDK pin. Thanks to Edi Hasaj for reporting the startup blocker.

Desktop wrappers now pass ChatGPT's signed Codex engine to app-server sessions, and
the shared-native ownership check recognizes the app's first-party launcher as that
same engine. Older generated wrappers remain compatible, while a different executable
still fails closed. Thanks to Edi Hasaj for identifying the launcher ownership mismatch.

Updates now delete retired gateway releases instead of moving them to the Trash.
The installer still keeps the current release, the previous one and the newest
other one, and still deletes nothing while a running process or LaunchAgent uses a
release. Each retired release is renamed inside the gateway's own folder before it is
removed, so an interrupted deletion is finished by the next install. Every published
release can be downloaded again, so the Trash no longer fills with old versions.
Thanks to @edihasaj for asking for cleanup that happens on its own during updates.

Three search fixes from an independent review. With the tool search bridge on, a
caller's own function named `tool_search` in the default `functions` namespace is
no longer mistaken for the client's search: the bridge name avoids those names, and
calls are intercepted only when the request declares search. On a generic Responses
route, a tool declared in an `additional_tools` item, including one inside the default
`functions` namespace, now wins over an older copy that an earlier search loaded. A `tool_choice` naming `web_search` is accepted on the Codex
route when the request declares the tool, and becomes `auto` on routes that cannot run
hosted search. The bridge, hosted web search and a Claude-to-Codex goal switch also
passed live checks on 22 October 2026.
Thanks to @edihasaj for asking for the live checks and review.

Shared gateway executor connections now rejoin a known active chat after a
client-socket drop. The adapter restores only SDK-recorded state and never
replays prompts, steering requests, tool results or approval decisions. A genuine
pending approval remains available for an explicit answer.
Thanks to @edihasaj for reporting chats that required manual reconnection.

The service now starts the native relay from the installed release even when its plan names an older release folder. A plan written by an older installer could pin `releases/0.5.0/package/native/gateway-native-relay`, so every update and every service restart kept starting that 0.5.0 relay and health kept reporting it as lagging. The supervisor now uses `current/package/native/gateway-native-relay` whenever that relay is installed, and it leaves the plan file unchanged so staged native-sharing receipts still match it.

`gateway tool-search on`, `off` and `status` turn the tool search bridge on or off for every
Codex subscription provider without editing `gateway.json` by hand. The command validates the
file before saving it, changes no other setting, and the running service picks the change up
without a restart. The bridge stays off by default. It now gives the `additional_tools` item it
inserts after a search result the role the backend requires; without it, a Responses lite
request that loaded tools would have failed with HTTP 400. `scripts/probe-tool-search-bridge.mjs`
checks both search rounds offline with `--dry-run`, or against the real backend, where every
bridged request shape passed the backend's request validation.
Thanks to @edihasaj for asking for a dry run and an easy switch.

Codex tool search can work through the gateway as an opt-in. With `"toolSearch": "bridge"`
on a `codex-subscription` provider, the gateway sends Codex's `tool_search` as an ordinary
function, which the shared-subscription backend accepts, and returns the model's search to
Codex, which still runs it. Loaded tools are declared again where the search returned them,
so a Responses lite chat keeps its prompt prefix. The default stays off, and every other
route now drops search items instead of refusing the request, keeping the tools a search
loaded, so a chat can switch away from Codex 2. The Claude session ledger also no longer
counts search and hosted web search items as conversation messages. The bridge has not yet
been checked against the real backend, because the account's sharing usage limit was reached.
Thanks to @edihasaj for asking to keep tool search available even before it is needed.

The rollout readiness probe accepts gateway SDKs that ship the Code Mode host.
Its direct-tools canary previously required a hostless SDK, so every package
carrying the new host failed readiness before it could be installed. The canary
now gives a hosted SDK explicit direct native rows and still proves that child
chats edit files and make commits through direct tools.

Codex 2 chats can use OpenAI's hosted web search. A Codex 2 row now copies the
native model's `web_search_tool_type`, and the Codex subscription route forwards the
`web_search` tool and its replayed `web_search_call` items exactly as native Codex
sends them; the ChatGPT backend accepts this one hosted tool (`tool_search` stays
off, and its refusal names web search as allowed). Claude, Copilot and every API
route drop the tool and its items instead of failing the request, so a chat can
switch models mid-work, and each drop is counted in a `web_search_dropped`
telemetry event. The gateway no longer forces `web_search` off when it starts or
resumes a chat, and the Codex config it generates leaves the setting at Codex's
own default.
Thanks to @edihasaj for asking to make gateway Codex match native web search.

Gateway executors now get native Code Mode. The packaged gateway SDK ships
Codex's `codex-code-mode-host` beside `gateway-codex`, and its build receipt pins the
companion as `codeModeHostSha256`, so an executor only runs Code Mode after the
verifier has matched that file byte for byte. A package whose receipt names no host,
including every release before this one, keeps the explicit `tool_mode: "direct"`
catalog it has today. A host file that the receipt does not name fails the SDK's
verification instead of enabling Code Mode. App signing gives the companion its own identifier and the two JIT
entitlements V8 requires, and the host statically links V8 through Codex's code-mode
runtime, whose license is listed with the other Cargo packages in the SDK's
`dependencies.json`. The SDK build fetches that V8 library from OpenAI's own
`rusty-v8` release, the same way Codex's CI does, and checks it against a checksum
pinned in the verified Codex source. `scripts/e2e-code-mode-host.mjs` runs a Code Mode
cell through the built SDK and a mock provider, and confirms that the same SDK without
the host fails.
Thanks to @edihasaj for asking to make gateway Codex match native Code Mode.

The bundled runtime and release checks use Node 24.22.1, including the security
fixes released on 21 October 2026. Existing signed macOS apps receive the runtime
through the normal signed app update.

Grok models can run on a Grok subscription through the official Grok Build CLI
in a private, gateway-owned Grok home. Grok's own tools, xAI-side tools and
personal MCP servers are switched off; caller tool calls return to the client,
which executes them. Requests that would let Grok act on its own fail closed.
Thanks to @edihasaj for asking to use the Grok allowance from the model picker.

Turn telemetry now records the engine and model of chats that an engine starts
on its own, such as sub-agents and reviews. These turns were previously logged as
`provider: "unknown"` with no model, which hid about three quarters of all turns.
A new real-inference check, `scripts/e2e-goal-switch.mjs`, switches an active
goal's chat from Claude to Codex 2 and requires the next automatic turn to run on
the new model.
Thanks to @edihasaj for asking whether silent model switches really took effect.

A ChatGPT account that has used its shared-subscription allowance now stops
the turn with a usage-limit message. Previously the gateway did not recognize
`subscription_sharing_usage_limit_exceeded`, so Codex retried five times and
reported a stream disconnect.
Thanks to @edihasaj for reporting the misleading message after Codex 2 ran out.

Claude requests can recover one explicit upstream authentication rejection before
any output or tool dispatch. Expired, revoked, missing and unclassified logins
remain final, and a repeated rejection stops with its original error. Diagnostics
record a fixed failure reason without retaining provider text or credentials.
Thanks to @edihasaj for reporting chats that resumed without signing in again.

Native executor sharing can be staged for the service's next natural start,
without quitting applications or changing the active service plan. Adoption
preserves existing gateway sharing and components, rechecks the signed SDK and
old writers, and remains pending while ownership is uncertain. Managed private
native engines reserve the matching native home before starting, preventing a
shared host from racing them. Rollout readiness also requires staged adoption
to finish and the native home to be owned when native sharing is enabled.
The signed native 0.163 engine passed detached completion, single-execution
command recovery, and approval replay checks over stdio and Unix.
Thanks to @edihasaj for reporting interrupted work during travel and disconnects.

Release readiness now requires evidence from loaded processes and the serving
execution host, including an isolated SDK tool canary. Older adapters cannot
create a gateway catalog that requires an unavailable Code Mode host. The live
upgrade regression keeps a chat connection open while replacing its host and
checks that tools and child-agent commits continue without replaying prior work.
Thanks to @edihasaj for reporting the incomplete executor adoption after updates.

Gateway updates preserve the release files that open desktop and SSH connections
still use. A connection whose older release was already removed can recover its
gateway SDK from the installed release after validating it against the loaded
code's compatibility and integrity checks. Saved chat identities stay unchanged.
Executors without the optional Code Mode host keep direct tools available,
including for sub-agents, so file edits and Git commands do not depend on a
missing helper.
Thanks to @edihasaj for reporting the failed chat resume after an update.

Claude billing and extra-usage credit refusals now explain how to check billing
settings and payment methods. These failures stop automatic stream retries and
keep private provider diagnostics out of responses and telemetry.
Thanks to @edihasaj for reporting the unclear billing error.

The service publishes the release it actually loaded, independently of the
installed `current` link and signed app runtime. The watchdog checks that report
against the live service process, so an older JavaScript service cannot appear
updated merely because installation changed the link.

Gateway generation cleanup runs in the background after release or disconnect
and periodically, so an older engine that stops answering cannot block a new
catalog. Loaded chats and live client leases preserve their writers. The
watchdog also fails a service that remains on any older release for more than
one hour after installation, including patch updates.

Gateway chats can load more than four catalog generations without closing older
chats. Loaded chats and client leases keep their original executors, and unused
executors are reclaimed before another generation starts. This fixes the
"Four gateway generations have loaded chats" resume failure.

Claude's private Qwen route can preserve generated no-tools text that the
upstream tool parser silently discarded. A pinned tokenizer decodes complete
raw output, and unsolicited XML remains text rather than an executable call.
The policy requires explicit private opt-in and preserves the existing
tool-enabled path. Thanks to @edihasaj for requesting the root-cause fix.

Claude's private inference service can recover a clean, empty Qwen completion
with one identical request to the same model. A second empty reply becomes an
explicit failure. Retry spend remains in the ledger while Claude receives the
final attempt's context usage. The policy requires explicit private opt-in.
Thanks to @edihasaj for reporting the blank replies.

Both registered GPT accounts passed native automatic compaction at about 193K
input tokens, including exact fact recall after a separate resume. A fresh Qwen
check stopped on empty initial replies before reaching its large-input phase;
an unchanged repeat passed at 193,210 tokens. The failed sample remains a
first-attempt reliability limit.
Thanks to @edihasaj for requesting the additional verification.

Claude Desktop's private inference service can run genuine native Claude Auto
reviews with their original generation controls and protocol metadata. A
Claude-only context proxy also preserves recognized Qwen input-overflow errors,
so scoped reactive compaction can recover beyond the unknown-model estimate.
The private rollout passed native Auto review and mixed-model subagent tasks
on three Macs. Thanks to @edihasaj for the acceptance testing.

Claude's private frontend now refuses to start backend work when a client
disconnects during asynchronous classifier selection. A regression reproduces
the abandoned request before the fix and verifies the listener stays available
after cancellation. Native cancellation and bounded live Qwen manual compaction
also passed their dedicated checks. A rendered Desktop Auto task passed with
the default Fable parent, Qwen reader, and second-account GPT writer.

## 0.8.9 — 2026-10-24

Successful app updates now clean up their verified download and extraction
staging folder after the installation transaction finishes. Pending updates,
rollback app bundles, installed releases and foreign or changed files are
preserved. Cleanup failures do not roll back a completed update. Thanks to
@edihasaj for requesting the remaining cleanup.

## 0.8.8 — 2026-10-24

Automatic model updates now run inside the existing signed app-owned gateway
service instead of registering a separate background job. Migration removes only
the verified legacy metadata job and preserves the app's icon, current models,
accounts and active chats. The app reports live maintenance ownership rather
than assuming that an installed job is running. Thanks to @edihasaj for catching
the duplicate background item.
The older standalone developer provider-build schedule is also retired to keep
one startup item. Provider compatibility builds remain manual; automatic model
discovery continues inside the app-owned service.

## 0.8.7 — 2026-10-24

The macOS app can automatically follow new versions of selected model families.
Enabling the switch preserves the current selection and known disabled models;
metadata checks run every five minutes, unrelated models remain unchecked, and
older picker entries retain their original routes for saved chats. Provider
dates complement numeric versions without inventing release times or switching
accounts. Native picker preferences refresh without restarting active chats.
Thanks to @edihasaj for requesting selected-family automatic updates.

Release packaging now always compiles a clean checkout before packing and
verifies the backend manifest before creating an archive. The incomplete 0.8.6
CLI archive was withdrawn before app deployment; its version is not reused.

## 0.8.4 — 2026-10-23

The macOS app can place native GPT fallback models first, last, or hide them from
the picker. This local execution-host preference preserves the selected native
models, existing chats, explicit native requests, authentication and account
routing. Shared clients can change their own native picker placement without
editing the serving host's providers. Hidden-model discovery remains available.
Thanks to @edihasaj for requesting native fallback picker controls.

## 0.8.2 — 2026-10-23

Connections can be moved up or down in the macOS app or moved directly to the top.
The saved order also determines gateway provider-group order in the model catalog,
without changing authentication, model aliases, or the default subagent account.
The native app updater also accepts safe staging directories below macOS's
root-owned sticky temporary directory; other writable ancestors remain refused.
Thanks to @edihasaj for requesting configurable connection ordering.

## 0.8.1 — 2026-10-23

- Native desktop model lists can be limited to explicit model IDs with `nativeModelPicker`. Older native models remain usable by saved chats and explicit requests, and hidden-model discovery, gateway aliases, authentication and routing remain unchanged. Thanks to @edihasaj for requesting a focused native picker.

## 0.8.0 — 2026-10-23

Completed native callbacks no longer fill the unanswered-request limit and block
later tools. Bounded completed-ID tracking prevents old callbacks from becoming
new tool executions, while shared-socket approvals and dynamic tools retain
their original IDs after ambiguous delivery. Native file-read and process-start
diagnostics distinguish verified missing-path and permission causes without
changing requests or hiding failures. The signed Codex 0.163.0-alpha.11.2 engine
passed the shared-native checks and is accepted by the rebuilt relay. Thanks to
@edihasaj for requesting the runtime and cache audit.

## 0.7.9 — 2026-10-23

The macOS app recognizes existing Grok subscription connections instead of hiding
every connection when one is present. Disabling and re-enabling a Grok model
preserves every alias and its metadata without borrowing another account's
catalog. Hosts identify their local connection scope, while shared clients show
an authenticated, read-only catalog from the serving host and clear it when
unavailable. Obsolete refreshes cannot clear a newer catalog. Thanks to
@edihasaj for reporting the missing connections and asking for clearer
host/client behavior.

## 0.7.8 — 2026-10-23

Subscription accounts can designate a default for bare subagent model names,
including automatic review. Explicit account aliases retain their routes, and
missing models never fall back to another account. The release also improves
subscription refusal diagnostics and records Codex quota counters when the
provider supplies them. Native account usage remains unchanged. Real SDK tests
verified child tools, saved history, queued messages, and follow-up work with
two configured Codex accounts. Thanks to @edihasaj for identifying the account
routing gap and testing phone continuation.

## 0.7.7 — 2026-10-23

SSH listeners and shared executor hosts now recover their managed stale sockets
when a reboot changes the filesystem device number. Recovery recognizes prior
boot ownership, including legacy records, rechecks the current socket identity,
and preserves live listeners and uncertain ownership. Each machine recreates its
own runtime endpoints through the existing connection and service retry paths.
Thanks to @edihasaj for reporting the Studio reconnect failure.

## 0.7.6 — 2026-10-22

Shared app-server connections now keep reading after a message handler fails,
instead of rejecting unrelated pending requests and disconnecting the client.
Failed server callbacks receive a fixed error and safe diagnostics identify the
socket transport. Thanks to Edi Hasaj for reporting the submission failure.

## 0.5.4 — 2026-10-19

Claude Desktop can use an opt-in model catalog with real account labels for
Claude, multiple GPT registrations, and local API models. The separate adapter
preserves native tool and subagent execution, handles optional GPT tool
arguments, and includes explicit configure, serve, install, and status commands.
The existing Codex client and its routing are unchanged.

Thank you to Edi Hasaj for testing the Claude Desktop integration across three Macs.

Harness Gateway now has a native macOS app with the fox icon, a setup wizard,
connection and model management, and a signed background launcher. The app keeps
the existing gateway running when its window closes and preserves its settings.
The signed runtime keeps the app identity stable across installed CLI updates.

Production releases can update the app and gateway together through the existing
background service. Updates verify the signed app and canonical gateway archive
before installation, preserve the previous app for recovery, and wait for the
settings window to close.

GitHub builds require an explicit production-branch dispatch and build opt-in.
Ordinary pushes, pull requests, and default dispatches do not allocate runners.

Thank you to Edi Hasaj for the native macOS app.

## 0.5.3 — 2026-10-18

Codex subscription providers now receive plaintext collaboration message schemas.
This prevents the upstream from encrypting delegated tasks that gateway providers
cannot replay, completing the task-delivery fix for Codex 2.

## 0.5.2 — 2026-10-18

Delegated tasks and follow-up messages now reach Codex sub-agents as plaintext.
The gateway preserves the protocol marker that prevents Codex from treating
these messages as encrypted payloads and dropping their contents.

## 0.5.1 — 2026-10-18

Codex can open sub-agents spawned from gateway chats when the child uses a native
model name. Resuming a child preserves its saved provider and reasoning settings.

## 0.5.0 — 2026-10-18

Connected clients now receive real runtime status from private gateway engines.
Thank you to Edi Hasaj for [#2](https://github.com/edihasaj/harness-gateway/pull/2).

## 0.4.9 — 2026-10-18

Connected clients now preserve live native and gateway chat status without
resuming chats or starting inference.
Thank you to Edi Hasaj for [#1](https://github.com/edihasaj/harness-gateway/pull/1).
