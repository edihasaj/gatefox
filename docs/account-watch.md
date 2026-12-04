---
summary: 'Keeping account sign-ins alive from the service, and the clickable notification when one is really lost.'
read_when:
  - An account says it needs sign-in, or a sign-in notification appeared
  - Changing background token refresh, keep-alive checks or the gatefox:// account alert
  - Adding a provider type that signs in
---

# Account sign-in watch

The service keeps every subscription account signed in and tells you, on that
Mac, when one cannot be kept. It runs inside the existing service tree; it never
adds a LaunchAgent, Login Item or cron job.

```
every 30 minutes (first pass 2 minutes after start)
  Codex, GateFox-owned login  untouched for 3 days → refresh once
  Claude                      newer .credentials.json → moved into the Keychain
                              access token expired 3+ days ago → one tiny Haiku turn
  Gemini (Antigravity)        token untouched for 3 days → `agy models` (no model quota)
  Grok, Gemini CLI            sign-in present in GateFox's private home?
  Copilot, API keys           no background signal; real requests only
any real request              definite "sign in again" failure → flagged at once
                              a later success → cleared
```

## When it may spend a token

A Codex refresh token is single-use, and a refresh interrupted by sleep can lose
it (see [login refresh](responses-guide-providers.md#codex-subscription-login-refresh)).
The watch therefore refreshes only when the previous pass ran on schedule, so the
Mac has been awake for a whole interval. A pass after sleep only reads. A Codex
credential outside the gateway state, such as the native Codex login, is never
refreshed from here, because its other holder rotates it too.

Claude's CLI refreshes its own login whenever it runs. An account whose access
token expired more than three days ago has not been used. The watch runs one
Haiku turn with no tools, settings, MCP servers or session, so the CLI refreshes
it. The same turn verifies an account a real request flagged. A healthy account
in use never gets this turn.

Antigravity renews its Google token whenever it talks to Google. `agy models`
lists the account's models, which renews and saves the token without spending
model quota; an account whose token file nobody touched for three days, or one a
real request flagged, gets that call. "Please sign in" or `invalid_grant` means
the login is lost; anything else is `unknown`.

## What counts as lost

Only a definite answer changes an account to "needs sign-in": a rejected Codex
refresh, a missing login, or a Claude CLI reporting `login_unavailable`,
`session_expired` or `credential_revoked`. Network failures, a locked Keychain, a
generic upstream 401 and an unreadable answer are `unknown`. They never notify
and are checked again next pass.

State lives in `<state>/account-watch.json`: per account, `state`, `reason`,
`since`, `notifiedAt` and `suspect`. No tokens, emails or paths. Changes are
recorded as `account_watch` telemetry.

## Unattended servers

Macs that serve accounts, such as macbook-server and Studio, have nobody at the
screen. Mark each one with `"unattended": true` in its `gateway.json`. That setting
belongs to the machine, so `setup --from-host` never copies it. On such a Mac nothing
waits for a person:

- No notification is posted on its own screen. The watchdog push is the only alert,
  and it still repeats at most once a day per account.
- A missing `<state>/alert-push-url` makes `gateway health` warn
  `unattended host has no alert push url`, because every alert would reach nobody.


1. **Alert.** A lost sign-in is a failing watchdog finding, `account ID needs
   sign-in`. The in-process [health watchdog](health.md#the-alert-push) pushes
   it to the Uptime Kuma monitor in `<state>/alert-push-url`, which posts to
   Discord. It clears by itself once the account works again.
2. **Sign in from the Mac you are using.** Run
   `gatefox login ID --host SERVER [--account-email EMAIL]`. The server runs the
   account's own browser sign-in and reports its link. This Mac forwards the
   link's loopback callback port over SSH (`ssh -L PORT:localhost:PORT`) and
   opens the link in your browser. When you approve, the redirect travels
   through the tunnel to the waiting sign-in on the server. Nothing is pasted,
   and no token reaches this Mac; only the one-time authorization code passes
   through the tunnel. Claude and Codex accounts work this way. A Gemini account
   on the Antigravity CLI sends the browser to Google's page, which shows a code
   instead of returning to this Mac. For it the command opens the link, asks for
   that code in this terminal and sends it to the server over the same SSH
   connection; nothing is tunnelled. Grok, the Gemini CLI and Copilot still sign
   in with `gatefox login ID` on the server.
3. **Right account only.** Without `--account-email`, the server accepts only the
   account that was signed in there before. A browser holding another account
   gets that login signed out again, and the command fails naming both addresses.
4. **No Keychain unlock.** Over SSH the login Keychain is locked, so the Claude
   CLI saves the sign-in to a file. The service runs in the desktop session and
   moves that file into the account's Keychain entry before it next runs Claude.

The server half is `gatefox login ID --remote`, which prints one JSON line per
step (`open` with `url` and `port`, or `paste` with `url`, then `done` with
`email`, or `error`). After `paste` it reads exactly one line, the code, from its
standard input. A Gemini sign-in with `--account-email` that lands on another
Google account puts the previous login back and fails. The
laptop half validates that the link is HTTPS and sends the browser back to a
loopback port of 1024 or higher, or that a `paste` link is an
`https://accounts.google.com/o/oauth2/` link, before opening anything.

## The notification

When an account becomes "needs sign-in", the service runs
`open -g -a GateFox.app "gatefox://account-alert?provider=ID&label=LABEL&reason=REASON"`.
The app posts a macOS notification: "LABEL needs you to sign in again", with a
**Sign In** action. The same account notifies again at most once a day while it
stays lost, and a new loss after recovery notifies at once. Clicking it brings
GateFox forward on **Connections** and starts that account's normal sign-in. For
Claude, Codex, Grok and Gemini the browser sign-in saves the new login by itself.
API accounts open Connections so you can replace the key.

The first notification asks macOS for permission to show alerts. The URL accepts
only an account ID of letters, digits, `.`, `_` and `-`; any other `gatefox://`
URL is ignored. Development checkouts have no app beside their Node and record
`account_watch_notify_failed` instead.
