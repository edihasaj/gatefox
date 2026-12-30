import { dirname, resolve } from "node:path";
import type { GatewayConfig } from "./config.js";
import { AppServerConnection, EngineUnavailableError, object, RequestTimeoutError, type Message } from "./app-server-connection.js";
import { DesktopCatalog } from "./desktop-catalog.js";
import { ExecutionHostClient, awaitHostNativeOwnership, nativeFallbackReason, privateEnginesHoldNativeHome, type NativeFallbackReason, type NativeLaunchRecord } from "./execution-host-client.js";
import { handbackPending, nothingToJoin } from "./native-execution-host-storage.js";
import { privateNativeOwnership, refusedFallback, underPrivateLease } from "./native-fallback.js";
import { homedir } from "node:os";
import { normalizeCodexFeatureArgs } from "./codex-feature-compat.js";
import { nativeArguments } from "./gateway-engine-args.js";
import { SharedNativeConnection, type NativeConnectionFactory } from "./shared-native-connection.js";
import { ReconnectingNativeConnection } from "./reconnecting-native-connection.js";
import { readServicePlan } from "./service-plan.js";
import type { ChatKind } from "./chat-identity.js";
import { nativeEnvironment } from "./executor-identity.js";
import type { AppServerBackends } from "./app-server-backends.js";
import { handbackWaitMs } from "./app-server-backends-types.js";

/**
 * The body of `AppServerBackends.create`: opens the private native engine, or the shared host's engine, and the fallbacks
 * between them. The class passes its own constructor, so this module never imports the class as a value.
 */
export async function createAppServerBackends(Backends: typeof AppServerBackends, executable: string, args: string[], config: GatewayConfig, settings: Message, overrides: Message,
  catalog: DesktopCatalog, emit: (message: Message, engine?: ChatKind) => Promise<void>, onNativeExit: () => void, configPath?: string, signal?: AbortSignal): Promise<AppServerBackends> {
  const plan = await readServicePlan(config.stateDirectory);
  const nativeHome = resolve(process.env.CODEX_HOME || homedir() + "/.codex");
  // A private native engine, with gateway chats on the shared host only when the plan shares them. A fallback engine runs only
  // under the native-home lease, taken before it is spawned and held until it exits (or given back if the spawn never happens).
  const privateNative = async (fallback?: NativeFallbackReason) => {
    const lease = await privateNativeOwnership(configPath, nativeHome, executable, fallback, plan);
    // A fallback engine on a home the host shares can later move to the host's engine in place (docs/native-handback.md).
    const movable = lease && configPath && plan?.sharedNativeExecutor === true && fallback !== undefined ? { socketPath: undefined as string | undefined } : undefined;
    const factory: NativeConnectionFactory | undefined = movable && ((nativeArgs, onMessage, onExit) => new ReconnectingNativeConnection(exit => movable.socketPath
      ? new SharedNativeConnection(movable.socketPath, onMessage, exit, process.cwd())
      : new AppServerConnection(executable, nativeArgs, onMessage, exit, nativeEnvironment(), "native"), onExit));
    const backend = await underPrivateLease(lease, () => new Backends(executable, args, config, settings, overrides, catalog, emit, onNativeExit, configPath, factory, lease),
      value => value.enginePid(value.native));
    backend.sharedGateway = plan ? plan.sharedExecutors === true : undefined;
    if (movable && plan) backend.startHandback(movable, nativeHome, plan);
    return backend;
  };
  if (object(plan).sharedNativeExecutor !== true) return privateNative();
  let client: ExecutionHostClient | undefined; let backend: AppServerBackends | undefined;
  try {
    if (!configPath || plan?.config !== resolve(configPath)) throw new Error("Shared native executor configuration does not match this adapter");
    try { client = await ExecutionHostClient.discover(configPath, nativeHome, executable, "native", true, signal); }
    catch (error) {
      if (signal?.aborted) throw error; // The session is ending: nothing falls back for it.
      // Only a host that stayed down through the wait, or one that shares gateway chats without native sharing, falls back;
      // a host that does not match, a changed socket and every other failure keep failing closed. A fallback that a live
      // native owner refuses reports the host's own failure, unless the refusal names a cause of its own.
      const fallback = nativeFallbackReason(error, plan.sharedExecutors === true); if (!fallback) throw error;
      return await privateNative(fallback).catch(refusal => { throw refusedFallback(fallback, error, refusal); });
    }
    if (plan.sharedExecutors && !client!.capabilities.includes("gateway")) throw new Error("The configured shared gateway executor is unavailable in this native host");
    const acquireArgs = nativeArguments(normalizeCodexFeatureArgs(args, settings), overrides);
    const acquire = () => client!.acquireNative(acquireArgs, dirname(nativeHome));
    let record: NativeLaunchRecord;
    try { record = await acquire(); }
    catch (error) {
      // A host that came back while private engines hold the native home refuses native ownership until they have all ended:
      // this adapter joins them with an engine of its own. A host writer or an older release's engine still keeps it out.
      const fallback = signal?.aborted ? undefined : nativeFallbackReason(error, plan.sharedExecutors === true); if (!fallback) throw error;
      // A live owner that is not a group of private engines is a host still exiting after a restart: wait for this host to
      // take the home rather than start a private writer that would keep it from the host.
      const hosted = fallback === "native_owner" ? await awaitHostNativeOwnership(acquire, () => privateEnginesHoldNativeHome(nativeHome), signal) : undefined;
      if (hosted) record = hosted;
      else {
        let joined: AppServerBackends | undefined;
        try { joined = await privateNative(fallback); }
        catch (refusal) {
          // No private engine was left to join (they ended, or the refusal came from a busy lock): the host may take the
          // home now, so it is asked once more; a second refusal fails the connection. While the holders hand the home
          // back to the host, this adapter waits for the host instead of joining them (docs/native-handback.md).
          if (!(nothingToJoin(refusal) || handbackPending(refusal)) || signal?.aborted) throw refusedFallback(fallback, error, refusal);
        }
        if (joined) { client!.close(); client = undefined; return joined; }
        record = await awaitHostNativeOwnership(acquire, async () => false, signal, handbackWaitMs) ?? await acquire();
      }
    }
    // The socket follows the engine the host last handed out, so a reconnect after a host restart joins the new one.
    const target = { socketPath: record.socketPath };
    backend = new Backends(executable, args, config, settings, overrides, catalog, emit, onNativeExit, configPath,
      (_args, onMessage, onExit) => new ReconnectingNativeConnection(exit => new SharedNativeConnection(target.socketPath, onMessage, exit, process.cwd()), onExit));
    const shared = backend; const control = client!;
    shared.nativeHost = { client: control, record }; shared.sharedGateway = plan.sharedExecutors === true;
    shared.watchHostControl(control);
    (shared.native as ReconnectingNativeConnection).reconnect = replacement => shared.reconnectHost(replacement, target, acquireArgs, nativeHome);
    await backend.native.ready; return backend;
  } catch (error) {
    await backend?.stop(); client?.close();
    throw sharedStartFailure(error);
  }
}

/**
 * The failure a shared-executor start hands back to the adapter when it never opened. Clients keep the exact text and the
 * `-32001` code they always saw. The two kinds an engine connection already reported keep their type, so the start's own
 * filter (`operationalStartFailure` in shim-session) recognizes them and reports nothing: a restarting engine and a wedged
 * engine were each recorded once by the connection, and re-wrapping them here made the start report the same fault again.
 * Nothing in this mapping reports; it only keeps the type.
 */
export function sharedStartFailure(error: unknown): Error {
  const failure = error instanceof EngineUnavailableError
    ? new EngineUnavailableError(error.errno, error.message)
    : error instanceof RequestTimeoutError
      ? new RequestTimeoutError()
      : new Error(error instanceof Error ? error.message : "Shared native executor connection failed");
  return Object.assign(failure, { code: -32001 });
}
