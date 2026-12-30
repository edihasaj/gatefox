import type { ExecutionEngine } from "./execution-host-engine.js";
import type { NativeExecutionEngine } from "./native-execution-host-engine.js";
import { engineActivity } from "./execution-host-activity.js";
import { engineBusy } from "./execution-host-skew.js";
import { telemetry } from "./telemetry.js";
import { defaultQuietMs, unreadableQuietLimitMs, type QuietStop, type QuietWait } from "./execution-host-types.js";

/** What `quietStop` reads from, and does to, the host. */
export interface QuietHost {
  /** Runs `run` in the host's serial queue, so no acquire or find runs between it and what it does. */
  queue<T>(run: () => Promise<T>): Promise<T>;
  /** Marks queue interference: any maintenance proof waiting behind this check is retried. */
  interfere(): void;
  stopping(): boolean; quiescing(): boolean;
  /** Closes the gate: acquires and finds are refused from now on until the host resumes. */
  quiesce(): void;
  engines(): Iterable<ExecutionEngine>; native(): NativeExecutionEngine | undefined;
}
/** The host's quiet check (`prepareQuietStop`), with the state it keeps between checks. */
export function quietStop(host: QuietHost): (quietMs?: number) => Promise<QuietStop | undefined> {
  // Chats seen running at the last quiet check, when a turn last ended, and since when each settling chat (one whose turns
  // cannot be listed) has been seen settled. A chat that was running then and is not now (its turn ended, it was unloaded, or
  // its engine exited, which clears its turns) ended at the latest now.
  let runningSeen = new Set<string>(); let lastTurnEndedAtMs = Number.NEGATIVE_INFINITY; let settlingSince = new Map<string, number>();
  // Since when every quiet check found something it could not read; undefined after a check that read everything.
  let unreadableSince: number | undefined;
  /**
   * The upgrade's second rule, next to prepareStop: leases and loaded chats do not block it, a turn does. Quiet (the
   * loaded-chat count) only when no engine, gateway or native, has a turn running or waiting for an approval or input, no chat
   * keeps a background terminal, no turn ended within `quietMs`, every chat whose turns cannot be listed has been seen settled
   * for `quietMs`, and every loaded chat could be read; otherwise the first reason it is not. Like prepareStop it runs in the
   * serial queue and closes the gate itself, so no acquire or find runs between this check and the close; resume() reopens it.
   * Turns start on engine sockets, not here, so this host cannot hold one back. A quiet verdict is therefore checked once more,
   * by a status-only look at every engine, just before the gate closes; a turn that starts after that last look (a few
   * milliseconds, in which the host asks each engine only for its chats' status) and before the supervisor stops can still be cut,
   * as at any service restart, and continues from saved history after a resume. Undefined while the host is stopping or its gate
   * is already closed.
   */
  return (quietMs = defaultQuietMs): Promise<QuietStop | undefined> =>
    host.queue(async (): Promise<QuietStop | undefined> => {
      host.interfere();
      if (host.stopping() || host.quiescing()) return;
      const owned: Array<[string, ExecutionEngine | NativeExecutionEngine]> = [...host.engines()].map(engine => [engine.record.revision, engine]);
      const native = host.native();
      if (native) owned.push(["native", native]);
      const running = new Set<string>(); const settling = new Set<string>(); let loadedChats = 0; let unknown = 0; let terminals = 0; let tooMany = false;
      let endedAtMs = Number.NEGATIVE_INFINITY;
      let readFailed = false;
      for (const [key, engine] of owned) {
        if (engine.closed) continue;
        // Each engine on its own: one that cannot be read must not hide a turn running in another.
        let activity: Awaited<ReturnType<typeof engineActivity>>;
        try { activity = await engineActivity(engine.record.socketPath, engine.owner.socket, quietMs); } catch { readFailed = true; continue; }
        loadedChats += activity.loaded.length; unknown += activity.unknown; terminals += activity.terminals; tooMany ||= activity.tooMany;
        for (const threadId of activity.running) running.add(`${key}\0${threadId}`);
        for (const threadId of activity.settling) settling.add(`${key}\0${threadId}`);
        if (activity.lastEndedAtMs !== undefined) endedAtMs = Math.max(endedAtMs, activity.lastEndedAtMs);
      }
      const now = Date.now();
      if (readFailed || unknown) unreadableSince ??= now; else unreadableSince = undefined;
      const unreadableExpired = unreadableSince !== undefined && now - unreadableSince >= unreadableQuietLimitMs();
      // An engine it could not read breaks the settled watch too.
      if (readFailed) { settlingSince = new Map(); if (!unreadableExpired) return { wait: "unreadable" }; }
      if ([...runningSeen].some(chat => !running.has(chat))) endedAtMs = Math.max(endedAtMs, now);
      runningSeen = running; lastTurnEndedAtMs = Math.max(lastTurnEndedAtMs, Math.min(endedAtMs, now));
      settlingSince = new Map([...settling].map(chat => [chat, settlingSince.get(chat) ?? now]));
      const wait: QuietWait | undefined = running.size ? "running" : terminals ? "background_terminal" : tooMany ? "too_many" : unknown && !unreadableExpired ? "unreadable"
        : [...settlingSince.values()].some(since => now - since < quietMs) ? "ephemeral_settling" : now - lastTurnEndedAtMs < quietMs ? "recent_turn" : undefined;
      if (wait) return { wait };
      // The verdict above is as old as the longest read; look at every engine's chats once more, status only, right before the close.
      for (const [, engine] of owned) {
        if (engine.closed) continue;
        const last = await engineBusy(engine.record.socketPath, engine.owner.socket, false).catch(() => "unreadable" as const);
        if (last === "running") return { wait: "running" };
        if (last !== "idle" && !unreadableExpired) return { wait: "unreadable" };
      }
      if (host.stopping()) return;
      if (unreadableExpired) telemetry("execution_host_unreadable_released", { minutes: Math.floor((now - unreadableSince!) / 60_000) });
      host.quiesce(); return { loadedChats };
    });
}
