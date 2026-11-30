import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Message } from "./app-server-connection.js";
import type { ExecutionHostClient, NativeLaunchRecord } from "./execution-host-client.js";
import { nativeHomeOwnerPath, type PrivateNativeLease } from "./native-execution-host-storage.js";
import { readHandbackFile } from "./native-handback-file.js";
import { closeHandback, handbackIdleMs, handbackWindowMs, openHandback, openHandbackRecord, vetoHandback } from "./native-handback-storage.js";
import { joinNativeEngine } from "./native-host-reconnect.js";
import type { ReconnectingNativeConnection } from "./reconnecting-native-connection.js";
import type { NativeRpcConnection } from "./shared-native-connection.js";
import { telemetry } from "./telemetry.js";

/** What the handback needs from the adapter session it runs in (docs/native-handback.md). */
export interface HandbackSession {
  /** The session's native connection: it wraps the private engine and can point at the host's engine instead. */
  readonly connection: ReconnectingNativeConnection;
  /** Where the connection's next socket goes: the host's engine once `socketPath` is set, a new private engine otherwise. */
  readonly target: { socketPath?: string };
  readonly nativeHome: string;
  readonly hostHome: string;
  readonly signal: AbortSignal;
  lease(): PrivateNativeLease | undefined;
  /** Idle enough to stop the private engine: nothing runs, nothing is in flight and nothing waits for an answer. */
  idle(): boolean;
  initialized(): Message | undefined;
  loadedThreads(): string[];
  /** A control connection to a host that offers native ownership, without waking or waiting for one. */
  discover(signal: AbortSignal): Promise<ExecutionHostClient | undefined>;
  acquire(client: ExecutionHostClient): Promise<NativeLaunchRecord>;
  /** The private engine `engine` has exited: record its exit and give up the lease. */
  drained(engine: NativeRpcConnection): Promise<void>;
  /** The session now runs on the host's engine, under `client`. */
  adopt(client: ExecutionHostClient, record: NativeLaunchRecord): void;
  /** A new private lease for a private engine again, joining the holders that kept theirs; it becomes the session's lease. */
  rejoinPrivate(): Promise<PrivateNativeLease>;
  /** The pid of a private engine process, 0 when `connection` is not one. */
  enginePid(connection: NativeRpcConnection): number;
}

export interface HandbackTiming { checkMs: number; pollMs: number; idleMs: number; windowMs: number; joinGraceMs: number; retryMs: number; replayMs: number; backoffMs: number[] }
const defaultTiming: HandbackTiming = { checkMs: 30_000, pollMs: 2_000, idleMs: handbackIdleMs, windowMs: handbackWindowMs, joinGraceMs: 5_000, retryMs: 250, replayMs: 30_000,
  backoffMs: [10 * 60_000, 30 * 60_000, 60 * 60_000] };
let timing = defaultTiming;
/** Tests run the handback on short timers. Undefined restores the production values. */
export function setHandbackTimingForTests(value?: Partial<HandbackTiming>): void { timing = value ? { ...defaultTiming, ...value } : defaultTiming; }

/** Bounds every wait of one replay by the same deadline. */
function within(ms: number): <T>(work: Promise<T>) => Promise<T> {
  const deadline = Date.now() + ms;
  return <T>(work: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The native engine did not answer in time")), Math.max(0, deadline - Date.now())); timer.unref(); });
    return Promise.race([work, limit]).finally(() => clearTimeout(timer));
  };
}

/**
 * Runs in an adapter whose native engine is private while the shared host could own the native home. When every private
 * engine on the home is idle, they all stop at once and move to the host's engine in place, without ending any session.
 * If the move cannot finish, each starts a private engine again (docs/native-handback.md).
 */
export class NativeHandback {
  private readonly checkTimer: NodeJS.Timeout;
  private readonly pollTimer: NodeJS.Timeout;
  private idleSince?: number;
  private moving = false;
  private checking = false;
  private handled?: string;
  private failures = 0;
  private notBefore = 0;
  private finished = false;

  constructor(private readonly session: HandbackSession) {
    this.checkTimer = setInterval(() => { void this.check(); }, timing.checkMs).unref();
    this.pollTimer = setInterval(() => { void this.poll(); }, timing.pollMs).unref();
  }
  /** Ends the watch: the session stops, or now runs on the host's engine. */
  stop(): void { this.finished = true; clearInterval(this.checkTimer); clearInterval(this.pollTimer); }

  /** Records this holder's readiness and, when the host could take the home and every holder is idle, opens a handback. */
  private async check(): Promise<void> {
    const lease = this.session.lease();
    if (this.finished || this.moving || this.checking || !lease || this.session.signal.aborted) return;
    this.checking = true;
    try {
      const now = Date.now();
      this.idleSince = this.session.idle() ? this.idleSince ?? now : undefined;
      await lease.markIdle(this.idleSince);
      if (this.idleSince === undefined || now < this.notBefore) return;
      const client = await this.session.discover(this.session.signal).catch(() => undefined);
      if (!client) return;
      try { if (!client.capabilities.includes("native") || await client.nativeHomeOwned()) return; }
      finally { client.close(); }
      const opened = await openHandback(this.session.nativeHome, this.session.hostHome, Date.now(), timing.idleMs, timing.windowMs);
      if (opened) telemetry("native_handback", { outcome: "opened", holders: opened.holders });
    } catch { /* A busy lock or an unreadable receipt is tried again at the next check. */ }
    finally { this.checking = false; }
  }

  /** Answers an open handback: a busy holder vetoes it, an idle one stops its engine and moves to the host. */
  private async poll(): Promise<void> {
    if (this.finished || this.moving || !this.session.lease() || this.session.signal.aborted) return;
    const record = await openHandbackRecord(this.session.nativeHome).catch(() => undefined);
    if (!record || record.id === this.handled) return;
    this.handled = record.id;
    if (!this.session.idle()) {
      if (await vetoHandback(this.session.nativeHome, record.id).catch(() => false)) telemetry("native_handback", { outcome: "vetoed" });
      return;
    }
    this.moving = true;
    const connection = this.session.connection; const engine = connection.current;
    // The connection calls this when the stopped engine's exit reaches it; requests wait meanwhile, as during a host restart.
    connection.reconnect = replacement => this.move(replacement, engine, record.id, record.deadlineMs, record.openerPid === process.pid);
    connection.drop("handback");
  }

  private async move(replacement: () => NativeRpcConnection, engine: NativeRpcConnection, id: string, deadlineMs: number, opener: boolean): Promise<NativeRpcConnection | undefined> {
    const connection = this.session.connection; let joined = false;
    try {
      const started = Date.now(); const threads = this.session.loadedThreads(); const initialized = this.session.initialized();
      await engine.exited.catch(() => undefined);
      await this.session.drained(engine);
      telemetry("native_handback", { outcome: "drained", chats: threads.length });
      if (!initialized) return undefined;
      // Wait for the other holders to stop and the host to take the home, until the deadline or a veto.
      const until = deadlineMs + timing.joinGraceMs;
      while (Date.now() < until && !this.session.signal.aborted) {
        const client = await this.session.discover(this.session.signal).catch(() => undefined);
        if (client) {
          let next: NativeRpcConnection | undefined;
          try {
            const record = await this.session.acquire(client);
            this.session.target.socketPath = record.socketPath;
            next = replacement();
            const result = await joinNativeEngine(next, initialized, threads, within(timing.replayMs), this.session.signal, Date.now() + timing.replayMs);
            this.session.adopt(client, record); joined = true;
            this.failures = 0; this.notBefore = 0; this.stop();
            telemetry("native_handback", { outcome: "joined", resumed: result.resumed, failed: result.failed, ms: Date.now() - started });
            if (opener) await closeHandback(this.session.nativeHome, id).catch(() => {});
            return next;
          } catch { next?.stop(); client.close(); this.session.target.socketPath = undefined; } // Not the host's yet: asked again below.
        }
        const current = await readHandbackFile(dirname(nativeHomeOwnerPath(this.session.nativeHome))).catch(() => undefined);
        if (current?.id === id && current.vetoed) break;
        await delay(timing.retryMs, undefined, { ref: false });
      }
      if (opener) await closeHandback(this.session.nativeHome, id).catch(() => {});
      return await this.rollBack(replacement, initialized, threads);
    } finally {
      // A session that moved to the host keeps the host-restart reconnect `adopt` set; a private one has none.
      if (!joined) connection.reconnect = undefined;
      this.moving = false;
    }
  }

  /** The host did not take the home: run a private engine again under a new lease, with the session's chats loaded. */
  private async rollBack(replacement: () => NativeRpcConnection, initialized: Message, threads: string[]): Promise<NativeRpcConnection | undefined> {
    this.failures++; this.notBefore = Date.now() + timing.backoffMs[Math.min(this.failures, timing.backoffMs.length) - 1]!;
    let lease: PrivateNativeLease;
    try { lease = await this.session.rejoinPrivate(); } catch { return undefined; }
    this.session.target.socketPath = undefined;
    const next = replacement();
    try {
      await lease.engineStarted(this.session.enginePid(next));
      await joinNativeEngine(next, initialized, threads, within(timing.replayMs), this.session.signal, Date.now() + timing.replayMs);
    } catch { next.stop(); await lease.release().catch(() => {}); return undefined; }
    telemetry("native_handback", { outcome: "rolled_back" });
    return next;
  }
}
