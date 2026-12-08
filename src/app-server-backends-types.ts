import { AppServerConnection, type EngineStopReason, type Id, type Message } from "./app-server-connection.js";
import type { SocketIdentity } from "./execution-host-storage.js";
import { SocketAppServerConnection } from "./socket-app-server-connection.js";
import type { GatewayCompactionSession } from "./gateway-compaction.js";
import type { NativeRpcConnection } from "./shared-native-connection.js";

/** Types, constants and the engine-stop helper shared by `AppServerBackends` and its sibling modules. */

export type RpcConnection = AppServerConnection | SocketAppServerConnection | NativeRpcConnection;
/**
 * `creating` counts this connection's thread/start and thread/fork requests the engine has not finished answering. `provider` is
 * the provider id the engine was launched to record new chats with, when this connection launched or acquired it.
 */
export interface Engine { connection: RpcConnection; revision: string; aliases: Set<string>; threads: Set<string>; active: Map<string, string>; requests: number; creating?: number; shared?: boolean; detaching?: boolean; compaction?: GatewayCompactionSession; exitPending?: Promise<void>; provider?: string; socket?: SocketIdentity; defaultCwd?: string }
/** A server request awaiting (or recently given) an answer. `replayable` marks a threaded callback (approval or dynamic tool call) a warm resume may replay. */
export interface Approval { connection: RpcConnection; id: Id; fingerprint: string; replayable: boolean; socket?: SocketIdentity; threadId?: string }
export interface CompactionSnapshot { models: Message[]; settings: Message; args: string[] }
export type ActiveRecovery = "recovered" | "superseded" | "failed";

/** Socket clients of host-owned engines ignore the reason: only a process the adapter spawned can say why it stopped. */
export function stopConnection(connection: RpcConnection, reason: EngineStopReason): void {
  if (connection instanceof AppServerConnection) connection.stop(reason); else connection.stop();
}
/**
 * How long a lost host control connection still waits for frames the engine had already sent to reach the desktop app before
 * teardown stops waiting. It is only reached when the app has stopped reading: an engine socket that closes normally drains in
 * milliseconds, so this bounds the wedged case rather than delaying the normal one.
 */
export const hostControlDrainMs = 250;
/** How long a new adapter waits for the host while the private engines hand the native home back (docs/native-handback.md). */
export const handbackWaitMs = 25_000;
/** Chat reads that change nothing, so one cut by a closed engine or host connection may be asked again (see `request`). */
export const retriedReads: ReadonlySet<string> = new Set(["thread/read", "thread/attachment/list", "thread/queue/list", "thread/turns/list"]);
