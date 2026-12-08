---
summary: 'How idle desktop adapters hand the native home back to the shared host after a private-engine era, without restarting anything.'
read_when:
  - The host keeps refusing native ownership (`native_acquire` with `refused_owner`) long after it recovered
  - Changing private native-home leases, the native fallback or the adapter's native connection
  - Investigating `native_handback` telemetry
---

# Handing the native home back to the host

## The problem

When the shared execution host is down, a connecting desktop adapter falls back to a private native engine. It takes a
private native-home lease first ([native fallback](app-server-guide-native-relay.md#host-down-fallback)). The host
claims the home again only after every private engine has exited. Until then, it refuses native ownership, and every
new adapter joins the private engines with an engine of its own (`native_sharing_fallback` with `reason: native_owner`).

Private engines therefore never reach zero on a Mac where the app stays open while other connections come and go, such
as an SSH session from another Mac or a phone stream through the relay. On the Mac Studio, the host lost the home on 24
November 2026 and was refused 15 to 33 times a day for the following six days. Each connection then starts a cold engine
of its own, the relay and the host cannot share one writer, and only a reboot ends it.

## Constraints

- Nothing restarts: no app, adapter, service or Mac. Ending an adapter session is visible in ChatGPT ("hit a snag").
- Two kinds of writer never run together. Private engines share the home with each other, and the host's writer runs
  alone. This rule stays as it is.
- A running turn, a pending approval or a request in flight is never cut.
- Each step can fail at any point and leave a working Mac. The worst outcome is the private era continuing.
- Older releases take no part. Their receipts carry no readiness, so they never let a handback start.

## The idea

Every adapter that runs a private engine can already reconnect its native connection in place: a host restart drops the
native socket, and `reconnectNativeHost` replays `initialize` and every loaded native chat on the new engine as the same
session. The handback uses that move on purpose, when every private engine is idle at the same moment:

```
holders idle ──► handback opened ──► each holder stops its engine, releases its lease
                     │                          │
                     │                 last lease gone ──► host claims the home
                     │                          │
                     └── newcomers wait  ◄──────┴──► every holder acquires the host's engine,
                                                     replays its loaded chats, carries on
```

Requests that arrive during the move wait in the reconnecting connection, as they do during a host restart. The move
takes a few seconds and happens only while nothing runs.

## Protocol

All of it lives beside `owner.json` and runs under that file's existing private file lock.

1. **Readiness.** Each private lease records `handback: { idleSinceMs }` in its own receipt while its adapter is idle,
   and removes it when the adapter stops being idle. Idle means the reconnect rule (`reconnectEligible`): the app is
   initialized, no native turn runs, and no shared gateway engine has an active turn. On top of that, no native request
   is in flight and no server request (approval or tool call) waits for an answer. The receipt is written only when the
   state changes, at most once per check.
2. **Trigger.** Every 30 seconds, an adapter with a private lease checks whether the host is up and offers native
   ownership without holding it (`execution/status`: `native` among the capabilities, `nativeHomeOwned: false`). If so,
   under the lock it reads every live holder. When all of them have been idle for at least 60 seconds and none is in a
   handback already, it writes `handback.json` with an id and a deadline 20 seconds away.
3. **Drain.** While its lease exists, every adapter looks for `handback.json` every 2 seconds. On seeing an open
   handback it checks its own idleness again:
   - Still idle: it holds new native requests, stops its private engine, waits for the exit, and releases its lease.
   - Busy: it writes `vetoed: true` into `handback.json` and keeps its engine.
4. **Claim.** Once the last lease is gone, the host claims the home at its next `native/acquire`, as it does today.
5. **Rejoin.** A drained adapter asks the host for its engine (`awaitHostNativeOwnership`) until the deadline, and
   reconnects the native connection to it, replaying the loaded native chats. It then watches the host control connection
   like an adapter that started in shared mode.
6. **Newcomers.** While `handback.json` is open and not vetoed, `claimPrivateNativeHome` with `joinOnly` refuses with
   `handbackPending`. The new adapter then waits for the host (`awaitHostNativeOwnership`) instead of joining.
7. **Close.** The adapter that wrote `handback.json` removes it once the host owns the home, or when the deadline has
   passed. Any adapter removes a `handback.json` whose deadline is 60 seconds past, which covers a crashed writer.

## Failure handling

| What happens | Result |
| --- | --- |
| A holder becomes busy before it drains | It vetoes. Holders that already drained find no host ownership by the deadline, take a new private lease (they join the busy one) and start their engine again, replaying their chats. The private era continues; a later idle moment tries again. |
| A holder crashes mid-drain | Its receipt's liveness rules release it as they do today. |
| The host does not claim by the deadline | Same as a veto: every drained holder starts a private engine again. |
| The host goes down during the move | The host-down fallback applies: a drained holder that cannot reach the host starts a private engine. |
| An older release holds the home | Its receipt has no `handback`, so the trigger never fires. |
| Repeated failures | After a failed handback, the trigger waits 10 minutes, then 30, then one hour. |

## Telemetry

`native_handback` with exactly `outcome` and counts, and never a path or chat id:

| `outcome` | Meaning |
| --- | --- |
| `opened` | This adapter wrote `handback.json`; `holders` is how many private engines were idle. |
| `drained` | This adapter stopped its private engine and released its lease; `chats` is how many loaded chats it will replay. |
| `vetoed` | This adapter was busy and kept its engine. |
| `joined` | This adapter now uses the host's engine; `resumed`, `failed` and `ms` as in `execution_host_reconnected`. |
| `rolled_back` | The host did not take the home in time, and this adapter started a private engine again. |

`gateway diagnostics` lists these events with the host events.

## What changes in the code

- `native-execution-host-storage.ts`: the `handback` field on private receipts, `handback.json` under the lock, and the
  `handbackPending` refusal for joining claims.
- `app-server-backends.ts`: an adapter with a private lease builds its native connection as a `ReconnectingNativeConnection`
  around the private engine, so the same connection can later point at the host's engine. A new `native-handback.ts`
  module holds the watcher, the drain and the rejoin, so the adapter file does not grow. The adapter wires the watcher in
  `app-server-backends-host.ts` (`startHandback`), which also holds native exit and host-loss handling.
- `execution-host-client.ts`: `awaitHostNativeOwnership` also waits while a handback is pending.

## Tests

- Storage: readiness writes, the trigger needs every live holder idle, a veto, newcomers refused while a handback is
  open, a crashed writer's file is cleared, and older receipts never trigger.
- Adapters with the fixture SDK and an in-process host: two idle private adapters hand the home back. The host then owns
  it, both adapters answer native requests through it, and a loaded chat is resumed. A busy adapter vetoes, and the
  drained one starts its engine again with its chat. A newcomer during the handback shares the host's engine.

## Alternatives considered

- **End idle sessions.** This is simple, but visible in ChatGPT, and a reconnecting session joins the private era again.
- **Let the host write beside private engines.** This breaks the one-kind-of-writer rule that native death checks, quiet
  upgrades and the relay rely on.
- **Stop new adapters from joining.** A new connection would then wait for long-lived holders with no native engine at
  all.
