import { createServer } from "node:http";
import { chmod, lstat, symlink, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { object, isId, type Id, type Message } from "./app-server-connection.js";
import { ExecutionEngine, ReleaseSkewError, type SkewDirection, executionDescriptor, validateExecutionSdk, descriptorFingerprint, type ExecutionRecord } from "./execution-host-engine.js";
import { claimHost, executionCapabilities, executionHostHome, executionHostMarker, listenPrivate, privateDirectory, publishOwner, removeOwnedSocket, sdkIdentity, sdkSocketTarget, socketAnswers, socketIdentity, type HostOwner } from "./execution-host-storage.js";
import { NativeExecutionEngine, compareNativeLaunch, nativeDescriptor, type NativeExecutionDescriptor, type NativeExecutionRecord } from "./native-execution-host-engine.js";
import { claimNativeHome, type NativeHomeLease } from "./native-execution-host-storage.js";
import { nativeUnavailableReason, verifyNativeSdk, type NativeSdkVerifier } from "./native-execution-host-sdk.js";
import { gatewaySdkRuntime, type GatewaySdkRuntime } from "./gateway-sdk-runtime.js";
import { skewWatch } from "./execution-host-skew.js";
import { pendingGatewaySdkReader } from "./self-update.js";
import { telemetry } from "./telemetry.js";
import { configIdentityPath } from "./paths.js";
import { installedReleaseRuntime, type InstalledReleaseRuntime } from "./installed-release-runtime.js";
import type { ReleaseLease } from "./release-retention.js";
import { executableRunsCodeMode } from "./codex-native-rows.js";
import { normalizeExecutionTools } from "./execution-host-tools.js";
import { executionHostIdentity } from "./execution-host-attestation.js";
import { hostAttestation, hostProbe } from "./execution-host-probe.js";
import { quietStop } from "./execution-host-quiet.js";
import { executionErrorMessage, hostFailureReason, nativeIdentityRefusal, sdkCheck } from "./execution-host-failure.js";
import type { ExecutionHostOptions, QuietStop } from "./execution-host-types.js";
export { defaultQuietMs, unreadableQuietLimitMs } from "./execution-host-types.js";
export type { ExecutionHostOptions, ExecutionHostAttestation, QuietWait, QuietStop } from "./execution-host-types.js";
export { executionErrorMessage, hostFailureReason } from "./execution-host-failure.js";
export type { HostFailureReason } from "./execution-host-failure.js";

export { executionHostHome } from "./execution-host-storage.js";
export type { ExecutionDescriptor, ExecutionRecord } from "./execution-host-engine.js";
const maxFrame = 4 * 1024 * 1024;

/** How long `release_skew_refused` is held back after one was recorded (ms); `GATEWAY_RELEASE_SKEW_EVENT_MS` shortens it for tests. */
const skewEventGapMs = (): number => Number(process.env.GATEWAY_RELEASE_SKEW_EVENT_MS) || 60_000;
/** How often an urgent host looks for the moment no turn runs (ms); `GATEWAY_SKEW_WATCH_MS` shortens it for tests. */
const skewWatchMs = (): number => Number(process.env.GATEWAY_SKEW_WATCH_MS) || 1000;

/**
 * One owned SDK writer per gateway generation, independent of adapter clients. A host without `prepareQuietStop` (a stand-in) never stops quietly.
 * `skewRefused(release)`: this host refused an adapter that runs the gateway SDK of the installed `release`, so that newer release is waiting urgently.
 */
export async function startExecutionHost(options: ExecutionHostOptions): Promise<{ close(): Promise<void>; prepareStop(): Promise<boolean>; prepareQuietStop?(quietMs?: number): Promise<QuietStop | undefined>; skewRefused?(release: string): boolean; resume(): void }> {
  options = { ...options, configPath: configIdentityPath(resolve(options.configPath)) };
  const home = executionHostHome(options.configPath, options.nativeHome); const socketPath = resolve(home, "host.sock");
  if (Buffer.byteLength(socketPath) > 103) throw new Error("Execution host Unix socket path exceeds 103 bytes");
  const requested = executionCapabilities(options.capabilities); const resolveRuntime = options.gatewayRuntime ?? gatewaySdkRuntime;
  if (options.nativeRelayOwnsRegistration !== undefined && typeof options.nativeRelayOwnsRegistration !== "boolean" || options.nativeRelayOwnsRegistration && !requested.includes("native")) throw new Error("Execution host native relay ownership is invalid");
  // Generations run this release's pinned gateway SDK, so that is the binary to pin. A release with no SDK component
  // (an older layout) uses the app's Codex; an invalid present component fails closed.
  // A present gateway SDK is a signed, checked component. Its verifier throws
  // when that source is damaged; never substitute the app executable in that
  // case, because that would silently change the generation's tool contract.
  const runtime = requested.includes("gateway") ? await resolveRuntime() : undefined;
  /**
   * The host never adopts a runtime it did not select at start, but each spawn
   * still makes the normal verifier hash and validate that selected artifact.
   */
  const selectedRuntime = async (): Promise<GatewaySdkRuntime | undefined> => {
    if (!runtime) return;
    const fresh = await resolveRuntime();
    if (!fresh || fresh.binarySha256 !== runtime.binarySha256 || fresh.codeModeHost !== runtime.codeModeHost) return;
    // A signed app may be atomically replaced while this host is busy. Its verified same-release CLI remains a safe fallback,
    // and the reverse holds too: an app update that brings a signed derivative of the very SDK this host started on (same
    // original executable, same release hash) is the same runtime, verified again by its signature and receipt.
    const same = (a: string | undefined, b: string | undefined) => !!a && !!b && resolve(a) === resolve(b);
    if (!same(fresh.executable, runtime.executable) && !same(fresh.executable, runtime.identityExecutable)
      && !same(fresh.identityExecutable, runtime.executable) && !same(fresh.identityExecutable, runtime.identityExecutable)) return;
    return fresh;
  };
  // Gateway generations run the checked runtime, independently of the app's
  // native SDK.  This also lets a combined host retain its gateway identity
  // while ChatGPT atomically replaces (or temporarily removes) its bundle.
  // Native sharing is checked separately below against the app executable.
  const sdk = runtime
    ? { codex: runtime.identityExecutable ?? runtime.executable, sdkSha256: runtime.binarySha256 }
    : await sdkCheck(() => sdkIdentity(options.codex));
  // Gateway and native engines have independent pins. A native-only host is
  // verified by the signed native SDK verifier below, not the gateway SDK pin.
  if (requested.includes("gateway")) await sdkCheck(() => validateExecutionSdk(runtime ? runtime.executable : sdk.codex));
  // The verified receipt now pins the companion, so only a verified host enables
  // Code Mode; an adjacent file the receipt never recorded still never does.
  // Legacy app-SDK launches retain their companion check on the selected executable.
  const codeModeAvailable = runtime ? runtime.codeModeHost : executableRunsCodeMode(sdk.codex);
  let capabilities = requested; let nativeSdk: Awaited<ReturnType<NativeSdkVerifier>> | Record<string, never> = {};
  if (requested.includes("native")) {
    // Never use the gateway runtime as a native SDK: only the app's own,
    // separately signed executable may grant native-sharing capability.
    try { nativeSdk = await sdkCheck(() => (options.nativeSdkVerifier ?? verifyNativeSdk)(options.codex)); }
    catch (error) {
      // An app whose engine differs from the verified one cannot be shared, but must not take gateway chats down with it.
      if (!requested.includes("gateway")) throw error;
      telemetry("native_sharing_unavailable", { reason: nativeUnavailableReason(error) });
      capabilities = requested.filter(capability => capability !== "native");
    }
  }
  const nativeRelayOwnsRegistration = options.nativeRelayOwnsRegistration === true && capabilities.includes("native");
  const owner: HostOwner = await claimHost(home, { version: 1, managed: executionHostMarker, configPath: resolve(options.configPath), nativeHome: resolve(options.nativeHome), ...sdk, socketPath,
    capabilities, ...nativeSdk, ...(capabilities.includes("native") ? { nativeRelayOwnsRegistration } : {}) });
  // The release receipt and OS start stamp are read once. `current` must never
  // make a long-running host claim it loaded a newer release.
  const identity = await executionHostIdentity(owner.startedAtMs);
  let native: NativeExecutionEngine | undefined; let richestNative: NativeExecutionDescriptor | undefined; let nativeLease: NativeHomeLease | undefined;
  const engines = new Map<string, ExecutionEngine>(); const leases = new Map<WebSocket, Set<string>>(); let leaseEpoch = 0; let stopping = false; let quiescing = false; let closed: Promise<void> | undefined;
  const maintenanceIntervalMs = options.maintenance?.intervalMs ?? 60_000;
  const maintenanceCandidateLimit = options.maintenance?.candidateLimit ?? 8;
  const maintenanceProbeConcurrency = options.maintenance?.probeConcurrency ?? 2;
  let writes: Promise<void> = Promise.resolve(); let serial: Promise<unknown> = Promise.resolve(); let controlEpoch = 0; let pending = 0;
  // Runs `run` after the work already queued; the queue is how acquires, finds and idle checks are kept from overlapping.
  const queue = <T>(run: () => Promise<T>): Promise<T> => { const operation = serial.then(run); serial = operation.catch(() => undefined); return operation; };
  const runtimeSha256 = runtime?.binarySha256 ?? sdk.sdkSha256;
  const attestation = hostAttestation({ identity, engines: () => engines.values(), codeModeAvailable, runtimeSha256, sdkSha256: sdk.sdkSha256 });
  const probe = hostProbe({ attestation, selectedRuntime, stopping: () => stopping, quiescing: () => quiescing });
  // Release skew: a generation request that names another release's gateway SDK. The adapter is newer when its SDK is the
  // installed (pending) release's, and older otherwise. Each direction is recorded at most once per `skewEventGapMs`, with the
  // refusals since the last record; a newer adapter also marks its release urgent for the supervisor (see `skewRefused`).
  const readPendingRelease = options.pendingRelease ?? pendingGatewaySdkReader();
  const skewRefusals = new Map<string, { count: number; recordedAt: number }>();
  // The urgent releases and the look that tells the supervisor when no turn runs (see execution-host-skew.ts). It also drops a
  // release that is no longer the pending one (a rollback, or a newer install), so `skewRefused` does not outlive its cause.
  const skew = skewWatch({ pending: readPendingRelease, engines: () => [...engines.values(), ...(native ? [native] : [])], onIdle: options.onSkewIdle,
    halted: () => stopping || quiescing, baseMs: skewWatchMs });
  const noteSkew = async (adapterSha256: string): Promise<SkewDirection> => {
    const pendingRelease = await readPendingRelease().catch(() => undefined);
    const direction = pendingRelease?.gatewaySdkSha256 === adapterSha256 ? "adapter_newer" : "adapter_older";
    const entry = skewRefusals.get(direction) ?? { count: 0, recordedAt: Number.NEGATIVE_INFINITY }; entry.count++; skewRefusals.set(direction, entry);
    if (direction === "adapter_newer") skew.mark(pendingRelease!.release);
    if (performance.now() - entry.recordedAt >= skewEventGapMs()) { telemetry("release_skew_refused", { direction, count: entry.count }); entry.count = 0; entry.recordedAt = performance.now(); }
    return direction;
  };
  const publish = () => {
    if (native?.death && !owner.nativeDeaths?.some(death => death.instanceId === native!.death!.instanceId)) owner.nativeDeaths = [...(owner.nativeDeaths || []), native.death].slice(-32);
    const snapshot: HostOwner = { ...owner, generations: [...engines.values()].map(engine => ({ ...engine.owner })), ...(native ? { native: { ...native.owner } } : {}) };
    const sdkState = native ? native.closed ? "exited" : native.owner.pid > 0 ? "running" : "starting" : "idle";
    writes = writes.catch(() => undefined).then(async () => { await nativeLease?.publish(snapshot.native, snapshot.state === "stopped", sdkState); await publishOwner(home, snapshot); }); return writes;
  };
  // Generations that run the installed (newer) release's SDK, and the lease that keeps that release's files while they run.
  const loadInstalled = options.installedRuntime ?? ((release: string) => installedReleaseRuntime(release));
  const forward = new Map<ExecutionEngine, ReleaseLease>();
  const remove = async (engine: ExecutionEngine) => {
    await engine.stop(); if (engines.get(engine.record.revision) === engine) engines.delete(engine.record.revision);
    forward.get(engine)?.release(); forward.delete(engine); await publish();
  };
  /**
   * A descriptor that names the installed release's SDK while this host runs an older one: the per-chat rollout. The newer
   * release verifies its own SDK, and only a match with both the pending release's receipt and the descriptor is used.
   */
  const forwardRuntime = async (sha: string): Promise<InstalledReleaseRuntime | undefined> => {
    if (!runtime || sha === runtime.binarySha256) return;
    const pending = await readPendingRelease().catch(() => undefined);
    if (!pending || pending.gatewaySdkSha256 !== sha) return;
    const loaded = await loadInstalled(pending.release).catch(() => undefined);
    if (!loaded) return;
    // The descriptor was normalized against this host's Code Mode contract; a runtime that differs from it is not offered.
    if (loaded.release !== pending.release || loaded.runtime.binarySha256 !== sha || loaded.runtime.codeModeHost !== runtime.codeModeHost) { loaded.lease.release(); return; }
    return loaded;
  };
  const leased = (engine: ExecutionEngine) => [...leases.values()].some(values => values.has(engine.record.revision));
  let maintenanceTimer: NodeJS.Timeout | undefined; let maintenance: Promise<void> | undefined; let maintenanceRequested = false; let maintenanceCursor = 0;
  const maintenancePass = async (): Promise<void> => {
    // Snapshot only after preceding acquires/releases have settled. The potentially slow SDK probes deliberately run outside
    // that queue: a stopped or broken old generation must never delay a new catalog.
    const snapshot = serial.then(() => {
      if (stopping || quiescing) return [] as ExecutionEngine[];
      const all = [...engines.values()]; if (!all.length) return [] as ExecutionEngine[];
      const selected: ExecutionEngine[] = [];
      for (let offset = 0; offset < all.length && selected.length < maintenanceCandidateLimit; offset++) {
        const engine = all[(maintenanceCursor + offset) % all.length];
        if (!leased(engine)) selected.push(engine);
      }
      maintenanceCursor = (maintenanceCursor + Math.max(1, maintenanceCandidateLimit)) % all.length;
      return selected;
    });
    serial = snapshot.catch(() => undefined);
    const candidates = await snapshot;
    const retireEmpty = async (engine: ExecutionEngine): Promise<void> => {
      // Enter the queue first, then take a fresh proof outside it. This avoids using an empty result that sat behind a slow
      // probe, while never putting an SDK request on the acquisition path.
      const eligible = serial.then(() => !stopping && !quiescing && engines.get(engine.record.revision) === engine && !leased(engine)
        ? { lease: leaseEpoch, control: controlEpoch } : undefined);
      serial = eligible.catch(() => undefined);
      const epoch = await eligible; if (!epoch) return;
      let empty = engine.closed;
      if (!empty) try { empty = !(await engine.loadedThreads()).size; } catch { return; }
      if (!empty) return;
      if (controlEpoch !== epoch.control) { maintenanceRequested ||= !stopping; return; }
      const retire = serial.then(async () => {
        if (stopping || quiescing || engines.get(engine.record.revision) !== engine || leased(engine) || leaseEpoch !== epoch.lease) return;
        if (controlEpoch !== epoch.control) { maintenanceRequested ||= !stopping; return; }
        // Stopping another writer can take seconds. Mark it as queue interference so any proof waiting behind it is retried.
        controlEpoch++;
        await remove(engine);
        maintenanceRequested = true;
      });
      serial = retire.catch(() => undefined); await retire.catch(() => undefined);
    };
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(maintenanceProbeConcurrency, candidates.length) }, async () => {
      for (;;) {
        const index = next++; if (index >= candidates.length) return;
        const engine = candidates[index];
        await retireEmpty(engine);
      }
    }));
  };
  const scheduleMaintenance = () => {
    if (stopping) return;
    maintenanceRequested = true;
    if (maintenance) return;
    maintenance = (async () => {
      try {
        do { maintenanceRequested = false; await maintenancePass(); } while (maintenanceRequested && !stopping);
      } finally {
        maintenance = undefined;
        if (maintenanceRequested && !stopping) scheduleMaintenance();
      }
    })();
    void maintenance.catch(() => undefined);
  };
  const acquire = async (params: Message): Promise<ExecutionRecord> => {
    if (!capabilities.includes("gateway")) throw new Error("Execution host does not offer gateway ownership");
    const descriptor = normalizeExecutionTools(executionDescriptor(Object.hasOwn(params, "descriptor") ? params.descriptor : params), codeModeAvailable);
    const existing = engines.get(descriptor.revision);
    if (existing && !existing.closed) {
      if (existing.fingerprint !== descriptorFingerprint(descriptor)) throw new Error("A gateway generation cannot change its loaded settings");
      return existing.record;
    }
    if (existing) await remove(existing);
    if (stopping) throw new Error("Execution host is closing");
    // Empty generations are retired by bounded background maintenance. Never probe an unrelated old SDK while this caller
    // is loading a new catalog: an old socket can be stopped or wedged while its saved chat remains recoverable.
    // A host's selected SDK is immutable for its lifetime. A repaired or
    // replaced package must arrive through a fresh host, never change an
    // existing host's Code Mode contract between descriptor normalization and
    // spawn.
    // The one exception to that: a descriptor naming the installed release's SDK runs on it, verified by that release.
    const ahead = descriptor.gatewaySdkSha256 ? await forwardRuntime(descriptor.gatewaySdkSha256) : undefined;
    if (stopping) { ahead?.lease.release(); throw new Error("Execution host is closing"); }
    const resolver = ahead ? async () => ahead.runtime : selectedRuntime;
    const engine = new ExecutionEngine(descriptor, owner, home, resolver, !runtime, ahead?.release, ahead?.preparation); engines.set(descriptor.revision, engine);
    if (ahead) forward.set(engine, ahead.lease);
    try {
      await engine.start(options.config, publish); await publish();
      if (ahead) telemetry("execution_generation_forward", { to: ahead.release });
      return engine.record;
    }
    catch (error) { await remove(engine); if (error instanceof ReleaseSkewError) throw new ReleaseSkewError(error.adapterSha256, await noteSkew(error.adapterSha256).catch(() => "adapter_older" as const)); throw error; }
  };
  // The native home is claimed at start, or, while another live owner holds it (a desktop's private native engine that ran
  // while this host was down, say), at the next native request: until then this host refuses native ownership and keeps
  // serving gateway chats, so it never becomes a second native writer and never takes gateway chats down with it. A receipt
  // left under another configuration or spelling of the native home is refused the same way, with its own fixed message.
  const claimNative = async (): Promise<void> => { nativeLease ??= await claimNativeHome(owner, home); };
  const acquireNative = async (params: Message): Promise<NativeExecutionRecord> => {
    if (!capabilities.includes("native")) throw new Error("Execution host does not offer native ownership");
    if (!nativeLease) {
      try { await claimNative(); }
      catch (error) {
        if (hostFailureReason(error) === "identity_changed") throw nativeIdentityRefusal(options.nativeHome);
        if (hostFailureReason(error) !== "live_owner") throw error;
        telemetry("native_acquire", { outcome: "refused_owner" });
        throw new Error("Native execution ownership is held by a live owner; existing ownership was preserved");
      }
    }
    const descriptor = nativeDescriptor(Object.hasOwn(params, "descriptor") ? params.descriptor : params);
    if (native && !native.closed) {
      const relation = compareNativeLaunch(native.descriptor, descriptor);
      if (relation === "same" || relation === "subset") { telemetry("native_acquire", { relation, outcome: "attached" }); return { ...native.record }; }
      if (relation === "conflict") { telemetry("native_acquire", { relation, outcome: "refused" }); throw new Error("Native execution startup settings differ; existing ownership was preserved"); }
      // The desktop is the native launcher. A writer started for a client with
      // fewer settings yields to it, but never while a loaded chat is working.
      const busy = await native.busyThreads();
      telemetry("native_acquire", { relation, outcome: busy ? "refused_busy" : "replaced", busyChats: busy });
      if (busy) throw new Error("Native execution startup settings differ while a chat is running; retry after it finishes");
      if (native.closed || compareNativeLaunch(native.descriptor, descriptor) !== "superset") throw new Error("Native execution launch changed during replacement; retry");
      await native.stop(); await publish();
    }
    if (native) {
      // Only confirmed process death permits replacement. Socket disconnect is
      // never sufficient, and stop validates/removes only its own dead socket.
      if (!native.death) throw new Error("Native execution launch is unconfirmed; existing ownership was preserved");
      await native.stop();
    }
    if (stopping) throw new Error("Execution host is closing");
    // A relay starting the writer first reuses the richest launch this host has seen,
    // so a returning desktop attaches instead of waiting for an idle replacement.
    const launch = richestNative && compareNativeLaunch(richestNative, descriptor) === "subset" ? richestNative : descriptor;
    native = new NativeExecutionEngine(launch, owner, home, nativeRelayOwnsRegistration);
    if (launch === descriptor && (!richestNative || compareNativeLaunch(richestNative, descriptor) === "superset")) richestNative = descriptor;
    // Persist launch intent before spawn: a killed host cannot claim an unknown
    // child was never started merely because its PID publication was interrupted.
    telemetry("native_acquire", { outcome: "launched", richerLaunchReused: launch !== descriptor });
    try { await publish(); await native.start(publish); await publish(); return { ...native.record }; }
    catch (error) { await native.stop(); await publish(); throw error; }
  };
  const dispatch = async (method: string, params: Message, held: Set<string>): Promise<unknown> => {
    if (stopping) throw new Error("Execution host is closing");
    if (quiescing && ["execution/acquire", "execution/find", "native/acquire"].includes(method)) throw new Error("Execution host is quiescing for an idle restart");
    if (method === "execution/acquire") return acquire(params);
    if (method === "native/acquire") return acquireNative(params);
    if (method === "native/death") {
      if (typeof params.revision !== "string" || !/^[a-f0-9]{64}$/.test(params.revision) || !Number.isSafeInteger(params.pid) || Number(params.pid) < 1 ||
        typeof params.instanceId !== "string" || !/^[a-f0-9-]{36}$/.test(params.instanceId)) throw new Error("Invalid native execution death lookup");
      const death = owner.nativeDeaths?.find(value => value.pid === params.pid && value.revision === params.revision && value.instanceId === params.instanceId);
      return { confirmed: !!death, ...(death ? { exitedAtMs: death.exitedAtMs, intentional: death.intentional } : {}) };
    }
    if (method === "native/release") {
      if (typeof params.revision !== "string" || !/^[a-f0-9]{64}$/.test(params.revision)) throw new Error("Invalid native execution release");
      return { released: held.delete(`native:${params.revision}`) };
    }
    if (method === "execution/release") {
      if (typeof params.revision !== "string" || !/^[a-f0-9]{64}$/.test(params.revision)) throw new Error("Invalid execution generation release");
      const released = held.delete(params.revision); if (released) leaseEpoch++; scheduleMaintenance(); return { released };
    }
    if (method === "execution/find") {
      if (!capabilities.includes("gateway")) throw new Error("Execution host does not offer gateway ownership");
      if (typeof params.threadId !== "string" || !params.threadId || params.threadId.length > 128) throw new Error("Invalid loaded-chat lookup");
      let record: ExecutionRecord | null = null;
      for (const engine of engines.values()) if ((await engine.loadedThreads()).has(params.threadId)) {
        if (record) throw new Error("Multiple gateway generations report the same loaded chat; its ownership was preserved");
        record = engine.record;
      }
      return record ?? { found: false };
    }
    if (method === "execution/probe") return probe.run(params);
    if (method === "execution/status") {
      const currentAttestation = attestation(); const lastProbe = probe.last();
      return { version: 1, pid: process.pid, quiescing, capabilities, nativeHomeOwned: capabilities.includes("native") && nativeLease !== undefined,
      ...(currentAttestation ? { attestation: currentAttestation } : {}),
      ...(lastProbe ? { lastProbe } : {}),
      native: native ? { ...native.record, state: native.closed ? "exited" : "running" } : null,
      generations: [...engines.values()].map(engine => ({ ...engine.record, pid: engine.owner.pid, state: engine.closed ? "exited" : "running" })) };
    }
    throw new Error("Unknown execution host method");
  };
  const server = createServer((_req, response) => { response.writeHead(404); response.end(); });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maxFrame, perMessageDeflate: false });
  server.on("upgrade", (request, socket, head) => {
    if (stopping || sockets.clients.size >= 8 || request.headers.origin || request.url !== "/") { socket.destroy(); return; }
    sockets.handleUpgrade(request, socket, head, client => {
      const ids = new Set<Id>(); const held = new Set<string>(); leases.set(client, held);
      client.on("close", () => { if (held.size) leaseEpoch++; leases.delete(client); scheduleMaintenance(); }); client.on("error", () => client.terminate());
      client.on("message", (bytes, binary) => {
        if (binary) { client.close(1003, "Text JSON required"); return; }
        let message: Message;
        try { message = object(JSON.parse(bytes.toString())); } catch { client.close(1007, "Invalid JSON"); return; }
        if (!isId(message.id) || typeof message.method !== "string" || ids.has(message.id)) { client.close(1008, "Invalid control request"); return; }
        if (pending >= 64) {
          // Refuse this one request and keep the connection: closing it would drop every generation lease the adapter holds
          // and fail all of its other waiting requests, which is what made a reconnecting app's sidebar take minutes. The
          // reply is bounded like any other; a peer that floods past it is closed.
          if (client.bufferedAmount > maxFrame) { client.close(1013, "Execution control busy"); return; }
          client.send(JSON.stringify({ id: message.id, error: { code: -32000, message: "Execution control busy; ask again shortly" } }), error => { if (error) client.terminate(); });
          return;
        }
        const id = message.id; ids.add(id); pending++;
        const status = message.method === "execution/status" || message.method === "execution/probe";
        const run = async () => {
          if (!status) controlEpoch++;
          if (message.method === "execution/probe" && (!message.params || typeof message.params !== "object" || Array.isArray(message.params) || Object.keys(message.params).length)) {
            throw new Error("Invalid execution probe");
          }
          const result = await dispatch(message.method as string, object(message.params), held);
          if (["execution/acquire", "execution/find"].includes(message.method as string) && typeof object(result).revision === "string") { held.add((result as ExecutionRecord).revision); leaseEpoch++; }
          if (message.method === "native/acquire") { held.add(`native:${(result as NativeExecutionRecord).revision}`); leaseEpoch++; }
          return result;
        };
        // `execution/status` only reads memory, so it is answered at once rather than behind an acquire or an idle check
        // in the queue: the service's 5 s probe must never read a busy host as a hung one.
        const operation = status ? Promise.resolve().then(run) : serial.then(run);
        if (!status) serial = operation.catch(() => undefined);
        void operation.then(result => ({ id, result }), error => ({ id, error: { code: -32000, message: executionErrorMessage(message.method, error) } }))
          .then(reply => {
            if (client.readyState !== WebSocket.OPEN) return;
            const payload = JSON.stringify(reply);
            if (Buffer.byteLength(payload) > maxFrame || client.bufferedAmount > maxFrame) { client.close(1009, "Execution output queue exceeded"); return; }
            client.send(payload, error => { if (error) client.terminate(); });
          }).finally(() => { ids.delete(id); pending--; });
      });
    });
  });
  const prepareStop = (): Promise<boolean> => {
    const operation = serial.then(async () => {
      controlEpoch++;
      if (stopping) return false;
      if (quiescing) return true;
      if ([...leases.values()].some(held => held.size)) return false;
      try { if (native && (await native.loadedThreads()).size) return false; for (const engine of engines.values()) if ((await engine.loadedThreads()).size) return false; }
      catch { return false; }
      // All queued acquires/finds execute after this gate closes; no owner can
      // appear between this idle check and the supervisor's inference guard.
      quiescing = true; return true;
    });
    serial = operation.catch(() => undefined); return operation;
  };
  const prepareQuietStop = quietStop({ queue, interfere: () => { controlEpoch++; }, stopping: () => stopping, quiescing: () => quiescing, quiesce: () => { quiescing = true; },
    engines: () => engines.values(), native: () => native });
  const close = (): Promise<void> => closed ||= (async () => {
    stopping = true; skew.stop(); if (maintenanceTimer) clearInterval(maintenanceTimer); await probe.close(); for (const socket of sockets.clients) socket.terminate();
    const stoppedServer = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    const stoppedEngines = [...engines.values()];
    const results = await Promise.allSettled(stoppedEngines.map(engine => engine.stop()).concat(native ? [native.stop()] : []));
    // A release is given back only for an engine that really stopped: one whose stop failed may still run that release's code.
    stoppedEngines.forEach((engine, index) => {
      if (results[index].status !== "fulfilled") return;
      forward.get(engine)?.release(); forward.delete(engine);
    });
    await maintenance?.catch(() => undefined);
    await serial.catch(() => undefined); await writes.catch(() => undefined); await stoppedServer; sockets.close();
    if (results.some(result => result.status === "rejected")) throw new Error("An execution generation did not stop; its ownership record was preserved");
    // A host that never claimed the native home (a live owner held it) may find it free now, holding the receipt a fallback
    // put back, such as a crashed host's that still says running: it claims it once, so the publish below writes a clean
    // stopped receipt. An owner that still lives, or any other refusal, keeps the receipt as it is.
    engines.clear(); await removeOwnedSocket(socketPath, owner.socket);
    // After its own control socket is gone, so the claim never finds this host's listener at the home it judges.
    if (capabilities.includes("native") && !nativeLease) await claimNative().catch(() => undefined);
    owner.pid = 0; owner.state = "stopped"; await publish();
  })();
  try {
    if (capabilities.includes("native")) {
      try { await claimNative(); }
      catch (error) {
        // A native-only host has nothing else to offer, so it still fails closed and the service retries it. A receipt that
        // names another configuration or spelling of the native home is not this host's to take either, but it must not take
        // gateway chats down: like a live owner, it leaves native ownership to the next native request.
        const reason = hostFailureReason(error);
        if (reason === "identity_changed" && !capabilities.includes("gateway")) throw nativeIdentityRefusal(options.nativeHome);
        if (!capabilities.includes("gateway") || reason !== "live_owner" && reason !== "identity_changed") throw error;
        telemetry("native_sharing_unavailable", { reason: reason === "live_owner" ? "native_owner" : "native_identity" });
      }
    }
    // Codex sandboxes always hide this SDK-reserved physical directory, including
    // access through links. The generation-control API must share that boundary.
    const physicalPath = await sdkSocketTarget(socketPath);
    await privateDirectory(dirname(physicalPath));
    const occupied = await lstat(physicalPath).catch(error => { if (error.code === "ENOENT") return; throw error; });
    if (occupied) {
      // A host that died between its listen and its link left a socket at this configuration's own hashed path that nothing
      // recorded: it would block every later start until a reboot cleared the folder. Only a socket of this user that refuses
      // a connect, and is still the same file when it goes, is removed, whatever its mode: a host that died before its chmod
      // (releases before 0.4.7 listened with the process umask) left it open to others, yet nothing listens there. A socket
      // that answers is never removed, and anything else is preserved as before.
      const orphan = occupied.isSocket() && occupied.uid === process.getuid?.() && !await socketAnswers(physicalPath);
      const again = orphan ? await lstat(physicalPath).catch(() => undefined) : undefined;
      if (!again || again.ino !== occupied.ino || again.dev !== occupied.dev) throw new Error("Execution control socket target is occupied; its listener was preserved");
      await unlink(physicalPath);
    }
    // Private from its first instant; the chmod stays as a second guard.
    await listenPrivate(server, physicalPath); await chmod(physicalPath, 0o600);
    await symlink(physicalPath, socketPath);
    owner.socket = await socketIdentity(socketPath); await publish();
    maintenanceTimer = setInterval(scheduleMaintenance, maintenanceIntervalMs); maintenanceTimer.unref();
    return { close, prepareStop, prepareQuietStop, skewRefused: release => !stopping && skew.has(release), resume: () => { if (!stopping) quiescing = false; } };
  } catch (error) { await close(); throw error; }
}
