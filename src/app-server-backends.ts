import { resolve } from "node:path";
import { ProjectTrustPolicy } from "./project-trust-policy.js";
import type { GatewayConfig } from "./config.js";
import { AppServerConnection, type EngineStopReason, type Message } from "./app-server-connection.js";
import { DesktopCatalog } from "./desktop-catalog.js";
import { ExecutionHostClient, type NativeLaunchRecord } from "./execution-host-client.js";
import type { PrivateNativeLease } from "./native-execution-host-storage.js";
import { NativeHandback } from "./native-handback.js";
import type { ServicePlan } from "./service-plan.js";
import type { ExecutionDescriptor, ExecutionRecord } from "./execution-host-engine.js";
import { CallbackLedger } from "./callback-state.js";
import { homedir } from "node:os";
import { normalizeCodexFeatureArgs, normalizeCodexFeatureConfig } from "./codex-feature-compat.js";
import { nativeArguments } from "./gateway-engine-args.js";
import { GatewayCompaction } from "./gateway-compaction.js";
import type { NativeConnectionFactory, NativeRpcConnection } from "./shared-native-connection.js";
import { ReconnectingNativeConnection } from "./reconnecting-native-connection.js";
import { gatewaySdkRuntime, type GatewaySdkRuntime } from "./gateway-sdk-runtime.js";
import { memoizedRuntime } from "./gateway-runtime-memo.js";
import { BoundedIdSet } from "./bounded-id-set.js";
import { telemetry } from "./telemetry.js";
import { NativeTurnTracker } from "./native-turns.js";
import { ChatIdentity, noSlugs, threadFacts, type ChatKind, type EngineHint, type IdentityCatalogs } from "./chat-identity.js";
import { nativeEnvironment, newChatProvider } from "./executor-identity.js";
import { ChatLoads, Reattacher } from "./executor-reattach.js";
import { AppServerChatList, type ChatListDiscovery } from "./app-server-chat-list.js";
import { NativeRuntimeStatus } from "./native-runtime-status.js";
import { AdapterRuntimeMetadata, type RuntimeMetadataSource } from "./adapter-runtime-metadata.js";
import { rpcRejection } from "./rpc-rejection.js";
import { stopConnection, retriedReads, type RpcConnection, type Engine, type Approval, type CompactionSnapshot, type ActiveRecovery } from "./app-server-backends-types.js";
import { reportEngineExit, nativeExited, observeEngineExit, watchHostControl, startHandback, reconnectEligible, hostControlLost, reconnectHost, endForHostLoss } from "./app-server-backends-host.js";
import { trustedRequest, nativeRequest, nativeLoadedIds, enumerateNativeLoadedIds, loadedList } from "./app-server-backends-native.js";
import { forgetConnection, forward, protectedCallbacks, reply } from "./app-server-backends-callbacks.js";
import { pool, chatListSources, generations, lookupPool } from "./app-server-backends-pool.js";
import { releaseIdleShared, shared, sharedEngineLost, owner, parentOwner } from "./app-server-backends-engines.js";
import { generationDescriptor, gateway } from "./app-server-backends-gateway.js";
import { reattach, recoverActiveTurn } from "./app-server-backends-reattach.js";
import { classify, verdict, keep, verifiedNative, ownsSavedNativeChild, runtimeMetadataSources } from "./app-server-backends-chats.js";
import { route } from "./app-server-backends-route.js";
import { createAppServerBackends } from "./app-server-backends-create.js";

/**
 * A stable native connection plus gateway generations pinned to loaded chats.
 *
 * The method bodies live in the sibling `app-server-backends-*.ts` modules, grouped by concern, as functions that take
 * `this: AppServerBackends`; the methods here delegate to them, so every call still goes through the instance and a test or
 * caller that replaces one keeps its effect. Members marked `@internal` are shared with those modules, not adapter API.
 */
export class AppServerBackends {
  readonly native: NativeRpcConnection;
  /** @internal */ readonly engines: Engine[] = [];
  /** @internal */ readonly bindings = new Map<string, Engine>();
  /** @internal */ readonly approvals = new Map<string, Approval>();
  /**
   * A response can leave before the socket discovers it died; retain enough to expose the same approval on replay. Replayable approvals only.
   * @internal
   */
  readonly uncertainApprovals = new Map<string, Approval>();
  /**
   * Each connection's server-request ids: pending ones, bounded answered fingerprints and exact completed ids.
   * @internal
   */
  readonly ledgers = new Map<RpcConnection, CallbackLedger>();
  /** @internal */ serverSequence = 0;
  /** @internal */ initialized?: Message;
  /** @internal */ closing = false;
  /** @internal */ creating: Promise<unknown> = Promise.resolve();
  /** @internal */ poolPending?: Promise<ExecutionHostClient | undefined>;
  /**
   * The acquire running for each generation, and the host connection it runs on; see `gateway()`.
   * @internal
   */
  readonly acquireFlights = new Map<string, { pool: ExecutionHostClient; acquiring: Promise<ExecutionRecord> }>();
  /**
   * The last live host connection `pool()` handed out; a re-attach reads it, synchronously, for its reason.
   * @internal
   */
  poolClient?: ExecutionHostClient;
  /** @internal */ nativeHost?: { client: ExecutionHostClient; record: NativeLaunchRecord };
  /** @internal */ sharedGateway?: boolean;
  /** @internal */ readonly compaction: GatewayCompaction;
  // Throwaway chats (composer prediction forks): their turns never write to the on-disk compaction store.
  /** @internal */ readonly ephemeralThreads = new BoundedIdSet(4096);
  /**
   * Completed display items already delivered to this desktop connection.
   * @internal
   */
  readonly completedItems = new BoundedIdSet(8192);
  /**
   * Terminal turns forwarded to this desktop connection, keyed by chat and turn.
   * @internal
   */
  readonly completedTurns = new BoundedIdSet(4096);
  /**
   * One automatic recovery per turn/socket loss; a second loss reports normally instead of retrying in a loop.
   * @internal
   */
  readonly recoveringTurns = new BoundedIdSet(4096);
  /** @internal */ readonly nativeTurns = new NativeTurnTracker();
  /**
   * Native chats this session started, resumed or forked and still has loaded; a host reconnect resumes them on the new engine.
   * @internal
   */
  readonly nativeLoaded = new Set<string>();
  /**
   * Native requests this session has sent and not yet seen answered; a handback waits for none.
   * @internal
   */
  nativeInFlight = 0;
  /** @internal */ handback?: NativeHandback;
  /** @internal */ readonly projectTrust = new WeakMap<RpcConnection, ProjectTrustPolicy>();
  /** @internal */ nativeExitPending?: Promise<void>;
  /** @internal */ leaseReleased?: Promise<void>;
  private finishNativeClosing!: () => void;
  /** @internal */ readonly nativeClosing = new Promise<void>(resolve => { this.finishNativeClosing = resolve; });
  /**
   * Resolved once a lost host control connection has had its bounded drain, so teardown cannot wedge on frontend output.
   * @internal
   */
  finishHostControlDrain!: () => void;
  /** @internal */ hostControlDrained = false;
  /** @internal */ readonly hostControlDrain = new Promise<void>(resolve => { this.finishHostControlDrain = () => { this.hostControlDrained = true; resolve(); }; });
  /**
   * Aborted by stop(), so a host wait this adapter started (a kick and up to 20 s of looking) ends with it.
   * @internal
   */
  readonly stopped = new AbortController();
  /** This connection's chat classification; the router shares it, so both read one registry and one set of seen chats. */
  readonly identity: ChatIdentity;
  /** @internal */ readonly catalogs: IdentityCatalogs = { aliases: () => this.gatewayAliases(), nativeSlugs: () => this.catalog.nativeSlugs ?? noSlugs };
  /** Finds and verifies the package's gateway SDK; a test can stand in for it. */
  resolveRuntime: () => Promise<GatewaySdkRuntime | undefined> = () => gatewaySdkRuntime();
  /**
   * The same answer without hashing the SDK again while its files are unchanged. It names the SDK; every spawn still verifies.
   * @internal
   */
  readonly knownRuntime = memoizedRuntime(() => this.resolveRuntime());
  private chatProvider?: string;
  /**
   * How each gateway chat was loaded, and the one re-attach per chat at a time when its executor is gone.
   * @internal
   */
  readonly loads = new ChatLoads();
  /** @internal */ readonly reattacher = new Reattacher();
  /**
   * Read-only status bridge for mobile/native chat lists. It owns no gateway engine or chat binding.
   * @internal
   */
  readonly chatList: AppServerChatList;
  /** @internal */ nativeStatus?: NativeRuntimeStatus;
  /** @internal */ runtimeMetadata?: AdapterRuntimeMetadata;
  /**
   * A timed-out list caller must leave the host's single raw control RPC joinable.
   * @internal
   */
  readonly generationFlights = new WeakMap<ExecutionHostClient, Promise<ExecutionRecord[]>>();
  static create(executable: string, args: string[], config: GatewayConfig, settings: Message, overrides: Message,
    catalog: DesktopCatalog, emit: (message: Message, engine?: ChatKind) => Promise<void>, onNativeExit: () => void, configPath?: string, signal?: AbortSignal): Promise<AppServerBackends> {
    return createAppServerBackends(AppServerBackends, executable, args, config, settings, overrides, catalog, emit, onNativeExit, configPath, signal);
  }
  /**
   * The constructor parameters below that are not `private` are shared with the `app-server-backends-*` modules that hold this
   * class's method bodies (see `app-server-backends-types.ts`); they are not part of the adapter's API.
   * @internal
   */
  constructor(readonly executable: string, readonly args: string[], readonly config: GatewayConfig,
    readonly settings: Message, readonly overrides: Message, readonly catalog: DesktopCatalog,
    readonly emit: (message: Message, engine?: ChatKind) => Promise<void>, readonly onNativeExit: () => void, readonly configPath?: string,
    nativeFactory?: NativeConnectionFactory, public nativeLease?: PrivateNativeLease) {
    this.identity = new ChatIdentity(config.stateDirectory, resolve(process.env.CODEX_HOME || homedir() + "/.codex"));
    this.args = normalizeCodexFeatureArgs(args, settings);
    this.settings = normalizeCodexFeatureConfig(settings);
    this.compaction = new GatewayCompaction(config.stateDirectory);
    this.chatList = new AppServerChatList({
      sources: signal => this.chatListSources(signal), initialized: () => this.initialized,
      emit: message => this.emit(message, "gateway"),
    });
    // Register only the added provider at runtime. Native account/model defaults stay intact.
    // The native exit record waits for the drain, because only then is the turn table final.
    const exited = (connection?: RpcConnection) => this.observeEngineExit(connection);
    const nativeArgs = nativeArguments(this.args, overrides);
    this.native = nativeFactory ? nativeFactory(nativeArgs, message => this.forward(this.native, message), exited)
      : new AppServerConnection(executable, nativeArgs, message => this.forward(this.native, message), exited, nativeEnvironment(), "native");
  }
  /** @internal */ reportEngineExit(wrapped: RpcConnection, activeTurns: number): void { return reportEngineExit.call(this, wrapped, activeTurns); }
  /** @internal */ nativeExited(connection?: RpcConnection): Promise<void> { return nativeExited.call(this, connection); }
  private observeEngineExit(connection?: RpcConnection): void { return observeEngineExit.call(this, connection); }
  /** @internal */ watchHostControl(control: ExecutionHostClient): void { return watchHostControl.call(this, control); }
  /** The pid of a private native engine process (also inside a movable connection), or 0 for a socket to the host's engine. */
  enginePid(connection: RpcConnection): number {
    const engine = connection instanceof ReconnectingNativeConnection ? connection.current : connection;
    return engine instanceof AppServerConnection ? engine.pid ?? 0 : 0;
  }
  /** @internal */ startHandback(target: { socketPath?: string }, nativeHome: string, plan: ServicePlan): void { return startHandback.call(this, target, nativeHome, plan); }
  /** @internal */ reconnectEligible(): boolean { return reconnectEligible.call(this); }
  /** @internal */ hostControlLost(): void { return hostControlLost.call(this); }
  /** @internal */ reconnectHost(replacement: () => NativeRpcConnection, target: { socketPath?: string }, acquireArgs: string[], nativeHome: string): Promise<NativeRpcConnection | undefined> { return reconnectHost.call(this, replacement, target, acquireArgs, nativeHome); }
  /** @internal */ endForHostLoss(): void { return endForHostLoss.call(this); }
  /** @internal */ trustedRequest(connection: RpcConnection, method: string, params: Message, send: () => Promise<Message>, defaultCwd?: string): Promise<Message> { return trustedRequest.call(this, connection, method, params, send, defaultCwd); }
  /** @internal */ nativeRequest(method: string, params: Message): Promise<Message> { return nativeRequest.call(this, method, params); }
  /** @internal */ forgetConnection(connection: RpcConnection, preserveApprovals = false): void { return forgetConnection.call(this, connection, preserveApprovals); }
  /** @internal */ forward(connection: RpcConnection, message: Message): Promise<void> { return forward.call(this, connection, message); }
  /** @internal */ protectedCallbacks(): number { return protectedCallbacks.call(this); }
  reply(message: Message): boolean { return reply.call(this, message); }
  notify(message: Message): void { this.native.send(message); }
  /** @internal */ pool(): Promise<ExecutionHostClient | undefined> { return pool.call(this); }
  private chatListSources(signal?: AbortSignal): Promise<ChatListDiscovery | undefined> { return chatListSources.call(this, signal); }
  /** @internal */ generations(client: ExecutionHostClient): Promise<ExecutionRecord[]> { return generations.call(this, client); }
  /** Fetch all native loaded ids only for an exact, complete union; failure uses the native page unchanged. */
  /** @internal */ nativeLoadedFlight?: Promise<Set<string> | undefined>;
  /** @internal */ nativeLoadedIds(): Promise<Set<string> | undefined> { return nativeLoadedIds.call(this); }
  /** @internal */ enumerateNativeLoadedIds(): Promise<Set<string> | undefined> { return enumerateNativeLoadedIds.call(this); }
  /** @internal */ loadedList(native: Message, params: Message): Promise<Message> { return loadedList.call(this, native, params); }
  /** @internal */ lookupPool(): Promise<ExecutionHostClient | undefined> { return lookupPool.call(this); }
  /** @internal */ releaseIdleShared(keepRevision: string): Promise<void> { return releaseIdleShared.call(this, keepRevision); }
  /** @internal */ shared(record: ExecutionRecord, snapshot?: CompactionSnapshot, provider?: string): Promise<Engine> { return shared.call(this, record, snapshot, provider); }
  /** @internal */ sharedEngineLost(engine: Engine, lost: { generation: number; active: boolean }): Promise<void> { return sharedEngineLost.call(this, engine, lost); }
  /** @internal */ owner(threadId: string): Promise<Engine | undefined> { return owner.call(this, threadId); }
  /** @internal */ parentOwner(thread: unknown): Promise<{ engine: Engine; reserved: boolean } | undefined> { return parentOwner.call(this, thread); }
  /** @internal */ generationDescriptor(snapshot: ReturnType<DesktopCatalog["current"]>, runtime: GatewaySdkRuntime | undefined, provider: string, priority: boolean): Promise<{ descriptor: ExecutionDescriptor; compaction: CompactionSnapshot }> { return generationDescriptor.call(this, snapshot, runtime, provider, priority); }
  /** @internal */ gateway(): Promise<Engine> { return gateway.call(this); }
  /** The provider id this connection records new gateway chats with, decided once from the configuration and the gateway SDK (docs/harness-identity.md). */
  /** @internal */ newChatProvider(runtime: GatewaySdkRuntime | undefined): string {
    return this.chatProvider ??= newChatProvider(this.config, runtime);
  }
  /** @internal */ reattach(threadId: string, closed: Engine, beforeResume?: (target: Engine) => void): Promise<void> { return reattach.call(this, threadId, closed, beforeResume); }
  /** @internal */ recoverActiveTurn(threadId: string, turnId: string, closed: Engine): Promise<ActiveRecovery> { return recoverActiveTurn.call(this, threadId, turnId, closed); }
  /** Gateway aliases this connection knows: the current catalog and every generation it still has loaded. */
  private gatewayAliases(): ReadonlySet<string> {
    const aliases = new Set(this.catalog.current().models.map(model => String(model.slug)));
    for (const engine of this.engines) for (const alias of engine.aliases) aliases.add(alias);
    return aliases;
  }
  /** @internal */ classify(thread: unknown, threadId: string, method: string): Promise<ChatKind> { return classify.call(this, thread, threadId, method); }
  /** @internal */ verdict(thread: unknown, threadId: string, method: string): Promise<ReturnType<ChatIdentity["classify"]>> { return verdict.call(this, thread, threadId, method); }
  /** @internal */ keep(thread: unknown, threadId: string, rule: string): Promise<void> { return keep.call(this, thread, threadId, rule); }
  /** @internal */ verifiedNative(method: string, params: Message): Promise<Message | undefined> { return verifiedNative.call(this, method, params); }
  /** Synchronous, for compaction checks inside a request: the registry as of the connection's latest read. */
  /** @internal */ isGatewayThread(thread: Message): boolean {
    return this.identity.classify({ ...threadFacts(thread) }, this.catalogs, "compaction").kind === "gateway";
  }
  /** @internal */ ownsSavedNativeChild(engine: Engine, threadId: string, model: string): Promise<boolean> { return ownsSavedNativeChild.call(this, engine, threadId, model); }
  /** @internal */ runtimeMetadataSources(): RuntimeMetadataSource[] { return runtimeMetadataSources.call(this); }
  /** `hint` decides a thread/start; every other request follows the chat's binding, owner or classification. */
  /**
   * A read of a chat whose engine or host connection closed while the read was waiting is asked once more: the second
   * attempt finds the chat's executor gone and re-attaches it, or looks it up again on a live host connection. Only reads
   * are asked again; anything that may have changed a chat already reached its engine and keeps its error. Before this,
   * a reconnecting app's sidebar reads that were cut this way failed (`rpc_error` engine_closed) without a re-attach.
   */
  async request(method: string, params: Message, hint?: EngineHint): Promise<Message> {
    try { return await this.route(method, params, hint); }
    catch (error) {
      if (this.closing || !retriedReads.has(method) || typeof params.threadId !== "string" || this.ephemeralThreads.has(params.threadId)
        || rpcRejection(method, error) !== "engine_closed") throw error;
      telemetry("engine_read_retried", { method });
      return this.route(method, params, hint);
    }
  }
  private route(method: string, params: Message, hint?: EngineHint): Promise<Message> { return route.call(this, method, params, hint); }
  /** Why the session ends travels to every owned engine; a plain call stays "session_end" for the adapter's own shutdown. */
  async stop(reason: EngineStopReason = "session_end"): Promise<void> {
    this.closing = true; this.stopped.abort(); this.handback?.stop(); this.finishNativeClosing(); stopConnection(this.native, reason);
    await this.nativeStatus?.stop();
    await this.chatList.stop();
    this.nativeHost?.client.close();
    const poolClosing = this.poolPending?.then(client => client?.close()).catch(() => {});
    await Promise.allSettled(this.engines.map(engine => engine.compaction?.close()));
    for (const engine of this.engines) stopConnection(engine.connection, reason);
    await this.creating;
    await Promise.allSettled([this.native.exited, ...this.engines.map(engine => engine.connection.exited)]);
    await Promise.allSettled(this.engines.map(engine => engine.exitPending));
    await this.nativeExitPending; await this.leaseReleased;
    // A release that failed when the engine exited (a busy lock, say) gets one more try; a finished one returns at once.
    if (this.leaseReleased) await this.nativeLease?.release().catch(() => {});
    // Dropping control connections releases leases and rejects stuck host RPCs;
    // the SDK retains loaded-chat ownership throughout client shutdown.
    await poolClosing;
  }
}

