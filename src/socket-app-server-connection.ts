import { isAbsolute } from "node:path";
import { connect } from "node:net";
import WebSocket, { type RawData } from "ws";
import { AppServerExitedError, EngineUnavailableError, clientDeparted, isId, object, requestTimedOut, type Id, type Message } from "./app-server-connection.js";
import { telemetry } from "./telemetry.js";
import { reportException } from "./error-report.js";

const FRAME_LIMIT = 16 * 1024 * 1024;
const PENDING_LIMIT = 256;
/**
 * What one queued notification is charged beyond its own bytes. A queued notification is not its frame: it keeps the
 * parsed object, the dispatch closure, and the promise chain it joins, which is far more than a small frame weighs —
 * measured at roughly 50 times the wire size for 17-byte notifications. Without the count limit the queue would hold
 * a hundred thousand of them inside the byte limit and grow the adapter's heap into the hundreds of megabytes, so the
 * queue is charged for what it retains. At this allowance the queue still absorbs about 4000 notifications behind a
 * slow reader — sixteen times the backlog that used to break the connection — and then ends it.
 */
const QUEUE_ENTRY_OVERHEAD = 4096;
/** How long the local engine gets to accept the connection and answer the upgrade. */
const CONNECT_TIMEOUT_MS = 10000;
type Pending = { resolve: (value: Message) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type Exit = { code: number | null; signal: NodeJS.Signals | null };

/** An independent RPC client of an already-owned engine. Closing it never stops the engine. */
export class SocketAppServerConnection {
  private readonly socket: WebSocket;
  private sequence = 0;
  private stopping = false;
  private failed = false;
  /** An abnormal transport fault is reported once per connection, never once per in-flight request. */
  private reported = false;
  /** Likewise a request timeout: one exception per connection, however many requests were waiting on it. */
  private readonly timeouts = { reported: false };
  private connectTimer?: NodeJS.Timeout;
  private closeTimer?: NodeJS.Timeout;
  /** Whether the websocket handshake completed; until then the transport was never established. */
  private opened = false;
  /** A notification backlog is recorded once while the handler catches up, and again if a new one forms. */
  private backlogged = false;
  private readonly requests = new Map<Id, Pending>();
  private readonly queued: string[] = [];
  private queuedBytes = 0;
  private incomingCount = 0;
  private incomingBytes = 0;
  private dispatch = Promise.resolve();
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private resolveExit!: (value: Exit) => void;
  readonly ready: Promise<void>;
  readonly exited: Promise<Exit>;
  closed = false;

  constructor(socketPath: string, private readonly onMessage: (message: Message) => Promise<void>, private readonly onExit: (connection: SocketAppServerConnection) => void = () => {},
    private readonly options: { drainOnClose?: boolean; connectTimeoutMs?: number } = {}) {
    if (!isAbsolute(socketPath) || /[:\0]/u.test(socketPath)) throw new Error("Codex app-server socket path must be absolute and contain no colon or NUL");
    const connectTimeoutMs = this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    // A caller may use request() without awaiting ready; transport failure must still be handled.
    void this.ready.catch(() => {});
    this.exited = new Promise(resolve => { this.resolveExit = resolve; });
    const urlPath = socketPath.split("/").map(part => encodeURIComponent(part)).join("/");
    this.socket = new WebSocket(`ws+unix://${urlPath}:/`, {
      maxPayload: FRAME_LIMIT, perMessageDeflate: false, handshakeTimeout: connectTimeoutMs,
      // URL parsing escapes spaces/non-ASCII; the actual Unix path must retain its bytes.
      createConnection: () => connect(socketPath),
    });
    // A local socket that never accepts is an engine that is not answering, the same expected condition as one that
    // refuses the connection, so it is recorded rather than reported. Clients keep the exact text they saw before.
    this.connectTimer = setTimeout(() => this.fail("Codex app-server socket connection timed out",
      new EngineUnavailableError("ETIMEDOUT", "Codex app-server socket connection timed out")), connectTimeoutMs).unref();
    this.socket.once("open", () => {
      clearTimeout(this.connectTimer);
      this.opened = true;
      if (this.stopping) { this.socket.close(); return; }
      this.resolveReady();
      const queued = this.queued.splice(0); this.queuedBytes = 0;
      try { for (const frame of queued) this.write(frame); }
      catch (error) { this.failSend(error); }
    });
    this.socket.on("message", (data, binary) => this.receive(data, binary));
    this.socket.on("error", error => this.fail("Codex app-server socket failed", EngineUnavailableError.fromSocketError(error, this.opened ? undefined : "connect")));
    this.socket.once("close", code => this.finish(code));
  }
  /** Natural close may precede forwarding of already-received terminal events. */
  get drained(): Promise<void> { return this.exited.then(() => this.dispatch).catch(() => {}); }

  send(message: Message): void {
    if (this.stopping || this.closed) return;
    const frame = JSON.stringify(message);
    const bytes = Buffer.byteLength(frame);
    if (bytes > FRAME_LIMIT) throw new Error("App-server frame exceeds 16 MiB");
    if (this.socket.readyState === WebSocket.CONNECTING) {
      if (this.queued.length >= PENDING_LIMIT || this.queuedBytes + bytes > FRAME_LIMIT) throw this.queueFull();
      this.queued.push(frame); this.queuedBytes += bytes;
    } else this.write(frame);
  }

  request(method: string, params: Message, timeoutMs = 120_000): Promise<Message> {
    return new Promise((resolve, reject) => {
      if (this.stopping || this.closed) { reject(new AppServerExitedError("Codex app-server is closed")); return; }
      if (this.requests.size >= PENDING_LIMIT) { reject(new Error("Too many pending Codex requests")); return; }
      const id = ++this.sequence;
      const timer = setTimeout(() => { this.requests.delete(id); reject(requestTimedOut(this.timeouts, method, { transport: "socket" })); }, timeoutMs).unref();
      this.requests.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (error) { this.requests.delete(id); clearTimeout(timer); reject(error); }
    });
  }

  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    if (this.closed) return;
    this.rejectOutstanding(new AppServerExitedError("Codex app-server is closed"));
    clearTimeout(this.connectTimer);
    if (this.socket.readyState === WebSocket.CONNECTING) this.socket.terminate();
    else if (this.socket.readyState === WebSocket.OPEN) this.socket.close(1000);
    this.closeTimer = setTimeout(() => this.socket.terminate(), 1500).unref();
  }

  private write(frame: string): void {
    if (this.stopping || this.closed) return;
    if (this.socket.readyState !== WebSocket.OPEN) throw new AppServerExitedError("Codex app-server socket is not open");
    if (this.socket.bufferedAmount + Buffer.byteLength(frame) > FRAME_LIMIT) throw this.queueFull();
    this.socket.send(frame, error => { if (error) this.failSend(error); });
  }

  private failSend(error: unknown): void {
    const message = "Codex app-server socket send failed";
    this.fail(message, EngineUnavailableError.fromSocketError(error, undefined, message));
  }

  private receive(data: RawData, binary: boolean): void {
    if (this.stopping || this.closed) return;
    const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (binary || buffer.length > FRAME_LIMIT) { this.fail("Codex app-server returned an invalid frame"); return; }
    let message: Message;
    try {
      const value: unknown = JSON.parse(buffer.toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      message = object(value);
    } catch { this.fail("Codex app-server returned invalid JSON"); return; }
    if (typeof message.method === "string") {
      // The byte limit is memory safety and still ends the connection. The 256-notification limit only says the
      // handler is behind — usually a desktop client that stopped reading — and tearing down the shared engine
      // connection for it failed every chat on that engine, so a backlog is recorded while the queue drains. What the
      // queue may hold is still bounded, because each entry is charged what it retains and not only what it weighed.
      const charge = buffer.length + QUEUE_ENTRY_OVERHEAD;
      if (this.incomingBytes + charge > FRAME_LIMIT) { this.fail("Codex app-server message queue is full"); return; }
      if (this.incomingCount >= PENDING_LIMIT && !this.backlogged) {
        this.backlogged = true;
        telemetry("engine_message_backlog", { transport: "socket", queued: this.incomingCount, bytes: this.incomingBytes });
      }
      this.incomingCount++; this.incomingBytes += charge;
      this.dispatch = this.dispatch.then(async () => { if (!this.stopping && (!this.closed || this.options.drainOnClose)) await this.onMessage(message); })
        .catch(error => {
          // A callback failure does not establish that the shared transport or engine failed, and a client that left
          // before the message reached it is not a failure at all.
          if (!clientDeparted(error)) reportException(error, "engine_message");
          const method = message.method as string;
          telemetry("engine_message_failed", { transport: "socket", ...(method.length <= 64 && /^[A-Za-z]+(\/[A-Za-z]+)*$/.test(method) ? { method } : {}) });
          if (isId(message.id)) {
            try { this.send({ id: message.id, error: { code: -32603, message: "The adapter could not deliver this request" } }); }
            catch (sendError) { this.failSend(sendError); }
          }
        })
        .finally(() => {
          this.incomingCount--; this.incomingBytes -= charge;
          if (this.incomingCount < PENDING_LIMIT) this.backlogged = false;
        });
    } else if (isId(message.id)) {
      // Responses bypass notification dispatch: a handler may itself await an RPC request.
      const pending = this.requests.get(message.id);
      if (!pending) return;
      this.requests.delete(message.id); clearTimeout(pending.timer);
      if (message.error) {
        const details = object(message.error);
        pending.reject(Object.assign(new Error(String(details.message || "Codex request failed")), { code: details.code, data: details.data }));
      } else pending.resolve(object(message.result));
    }
  }

  private rejectOutstanding(error: Error): void {
    this.rejectReady(error);
    for (const request of this.requests.values()) { clearTimeout(request.timer); request.reject(error); }
    this.requests.clear(); this.queued.length = 0; this.queuedBytes = 0;
  }

  /** `unavailable` is an engine that is not listening or went away: it ends the connection like a fault but is not reported. */
  private fail(message: string, unavailable?: EngineUnavailableError): void {
    if (this.closed || this.stopping) return;
    this.failed = true;
    const error = unavailable ?? new AppServerExitedError(message);
    if (unavailable) telemetry("engine_socket_unavailable", { errno: unavailable.errno });
    else this.report(error);
    this.rejectOutstanding(error);
    this.stop();
  }

  /** The send queue overflowed: the request fails like any other lost send, and the connection reports it once. */
  private queueFull(): AppServerExitedError {
    const error = new AppServerExitedError("Codex app-server socket send queue is full");
    this.report(error);
    return error;
  }

  /**
   * One exception per connection for an abnormal transport fault (invalid frame or JSON, failed or overflowing send,
   * socket error, connect timeout). A normal close, or a stop the adapter started, never reaches here; an engine
   * that goes away is recorded once as `engine_exit` by the owner. Requests that fail because of it carry
   * `AppServerExitedError`, which the request report site does not report.
   */
  private report(error: Error): void {
    if (this.reported) return;
    this.reported = true;
    reportException(error, "engine_socket");
  }

  private finish(code: number): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.connectTimer); clearTimeout(this.closeTimer);
    this.rejectOutstanding(new AppServerExitedError("Codex app-server socket closed"));
    this.resolveExit({ code: this.failed || code !== 1000 ? 1 : 0, signal: null });
    try { this.onExit(this); } catch { /* The socket is closed even if its owner's cleanup fails. */ }
  }
}
