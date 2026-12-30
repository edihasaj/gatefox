import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { writePrivateJson } from "./config.js";
import { AppServerConnection, object } from "./app-server-connection.js";
import { DesktopCatalog } from "./desktop-catalog.js";
import { gatewayEngineHome, gatewayEnvironment } from "./gateway-engine-home.js";
import { mcpCredentialEnvironment } from "./mcp-credential-env.js";
import type { ExecutionDescriptor, ExecutionRecord } from "./execution-host-engine.js";
import { canonicalJson } from "./execution-host-engine.js";
import { normalizeCodexFeatureArgs, normalizeCodexFeatureConfig } from "./codex-feature-compat.js";
import { reportGatewayFeatureTrim, trimGatewayFeatureArgs, trimGatewayFeatureConfig, trimmedGatewayFeatures } from "./gateway-feature-schema.js";
import { gatewayFeatureArgs, offersPriority } from "./gateway-engine-args.js";
import type { GatewaySdkRuntime } from "./gateway-sdk-runtime.js";
import { executorOverrides, executorServesProvider } from "./executor-identity.js";
import { markHostFailure } from "./executor-reattach.js";
import { executableRunsCodeMode } from "./codex-native-rows.js";
import type { AppServerBackends } from "./app-server-backends.js";
import { type Engine, type CompactionSnapshot, stopConnection } from "./app-server-backends-types.js";

/**
 * The gateway generation this connection needs now: its descriptor, and a private engine when no host is shared.
 * Each function is the body of the `AppServerBackends` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

/** The generation this connection needs now, from the catalog it observed and the settings as they are at this moment. */
export async function generationDescriptor(this: AppServerBackends, snapshot: ReturnType<DesktopCatalog["current"]>, runtime: GatewaySdkRuntime | undefined, provider: string, priority: boolean): Promise<{ descriptor: ExecutionDescriptor; compaction: CompactionSnapshot }> {
  if (!this.initialized) throw new Error("Initialize the desktop connection before starting a gateway chat");
  const latest = object((await this.native.request("config/read", {})).config);
  const clientSettings = { ...this.settings, ...(latest.agents ? { agents: latest.agents } : {}) };
  const omitted = new Set(["desktop", "model", "model_provider", "model_catalog_json", "model_reasoning_effort", "model_reasoning_summary", "service_tier", "model_providers", "openai_api_key", "forced_login_method", "forced_chatgpt_workspace_id"]);
  // ChatGPT picks features by the native engine's version; the pinned gateway SDK is older, so trim both to its schema.
  const stats = { count: 0 };
  const settings = trimGatewayFeatureConfig(normalizeCodexFeatureConfig(Object.fromEntries(Object.entries(clientSettings).filter(([key, value]) => !omitted.has(key) && value !== undefined && value !== null))), stats);
  const forwarded: string[] = [];
  for (let index = 0; index < this.args.length; index++) {
    if (["-p", "--profile", "--listen"].includes(this.args[index])) { index++; continue; }
    if (!this.args[index].startsWith("--profile=") && !this.args[index].startsWith("--listen=") && this.args[index] !== "--stdio") forwarded.push(this.args[index]);
  }
  const overrides = { model: snapshot.models[0].slug, ...executorOverrides(provider, this.overrides), "features.step_model_switching": true, ...(priority ? { "features.fast_mode": true } : {}) };
  const args = trimGatewayFeatureArgs(normalizeCodexFeatureArgs([...gatewayFeatureArgs(forwarded, priority), ...Object.entries(overrides).filter(([, value]) => value !== undefined).flatMap(([key, value]) => ["-c", `${key}=${JSON.stringify(value)}`])], settings), stats);
  reportGatewayFeatureTrim("spawn", stats);
  const combined = this.catalog.combined(snapshot);
  const sdk = runtime ? { gatewaySdkSha256: runtime.binarySha256 } : {};
  const sharedRevision = createHash("sha256").update(canonicalJson({ catalog: combined, settings, args, ...sdk })).digest("hex");
  return { descriptor: { revision: sharedRevision, args, settings, catalog: combined, aliases: snapshot.models.map(model => String(model.slug)), ...sdk }, compaction: { models: combined.models, settings, args } };
}
export async function gateway(this: AppServerBackends): Promise<Engine> {
  if (this.closing) throw Object.assign(new Error("Codex desktop connection is closing"), { code: -32001 });
  if (!this.catalog.current().models.length) await this.catalog.refresh(true);
  // Capture the request's catalog before awaiting the runtime. A concurrent start may refresh its own catalog while the
  // first lookup waits, but it must not change the first generation's observed model rows.
  const observed = this.catalog.current();
  const runtime = await this.knownRuntime();
  // An adapter can outlive its original package. The selected runtime, rather than the adapter's module path, decides whether
  // this generation may advertise Code Mode: a gateway SDK only through its verified receipt, the desktop's Codex by its host.
  const snapshot = (this.catalog as DesktopCatalog & { snapshotForExecutor?: (value: typeof observed, codeMode: boolean) => typeof observed })
    .snapshotForExecutor?.(observed, runtime ? runtime.codeModeHost : executableRunsCodeMode(this.executable)) ?? observed;
  const priority = offersPriority(snapshot.models);
  const provider = this.newChatProvider(runtime);
  // The identity is fixed for the connection. A later verified SDK can still serve a legacy connection, but an openai
  // connection never falls through to a stock executor that could send its saved history to OpenAI.
  if (!executorServesProvider(provider, runtime)) throw Object.assign(new Error("The gateway executor changed while this desktop connection was open; reconnect to continue gateway chats"), { code: -32001 });
  const revision = createHash("sha256").update(snapshot.revision + (runtime?.binarySha256 || "") + provider).digest("hex");
  const pool = await this.pool();
  if (pool) {
    const { descriptor, compaction } = await this.generationDescriptor(snapshot, runtime, provider, priority);
    // The app asks about many unloaded chats at once when it reconnects, and each acquire carries the whole catalog (megabytes)
    // over the host's one socket. Callers asking for the same generation on the same host connection share one acquire: the
    // host keeps that connection's leases as a set, so one covers them all, and each caller still reserves the engine itself.
    let flight = this.acquireFlights.get(descriptor.revision);
    if (flight?.pool !== pool) {
      const acquiring: Promise<ExecutionRecord> = this.releaseIdleShared(descriptor.revision).then(() => pool.acquire(descriptor)).catch(markHostFailure)
        .finally(() => { if (this.acquireFlights.get(descriptor.revision)?.acquiring === acquiring) this.acquireFlights.delete(descriptor.revision); });
      this.acquireFlights.set(descriptor.revision, flight = { pool, acquiring });
    }
    return this.shared(await flight.acquiring, compaction, provider);
  }
  if (!snapshot.models.length) throw new Error("No gateway models are currently offered; check the gateway catalog");
  const ready = this.engines.find(engine => engine.revision === revision && !engine.connection.closed);
  if (ready) { ready.requests++; return ready; }
  const operation = this.creating.then(async () => {
    if (this.closing) throw Object.assign(new Error("Codex desktop connection is closing"), { code: -32001 });
    const existing = this.engines.find(engine => engine.revision === revision && !engine.connection.closed);
    if (existing) { existing.requests++; return existing; }
    // This connection is about to spawn the SDK itself, so the bytes are verified now rather than remembered.
    const verified = await this.resolveRuntime();
    if (verified?.binarySha256 !== runtime?.binarySha256 || verified?.executable !== runtime?.executable) throw Object.assign(new Error("The gateway executor changed while this desktop connection was open; reconnect to continue gateway chats"), { code: -32001 });
    for (let index = this.engines.length - 1; index >= 0; index--) {
      const old = this.engines[index];
      if (old.connection.closed || (!old.requests && !old.threads.size && !old.active.size)) { old.detaching = true; stopConnection(old.connection, "replaced"); await old.connection.exited; this.engines.splice(index, 1); }
    }
    if (!this.initialized) throw new Error("Initialize the desktop connection before starting a gateway chat");
    const latest = object((await this.native.request("config/read", {})).config);
    const settings = { ...this.settings, ...(latest.agents ? { agents: latest.agents } : {}) };
    const home = await gatewayEngineHome(resolve(this.config.stateDirectory, "desktop-generations", revision), settings);
    // MCP servers that read a credential from a named variable get it, as they would from the app (see mcp-credential-env.ts).
    const credentials = await mcpCredentialEnvironment(settings);
    const path = resolve(this.config.stateDirectory, `desktop-catalog-${snapshot.revision}.json`);
    await writePrivateJson(path, this.catalog.combined(snapshot));
    const forwarded: string[] = [];
    for (let index = 0; index < this.args.length; index++) {
      if (["-p", "--profile"].includes(this.args[index])) { index++; continue; }
      if (!this.args[index].startsWith("--profile=")) forwarded.push(this.args[index]);
    }
    const overrides = { model: snapshot.models[0].slug, ...executorOverrides(provider, this.overrides), model_catalog_json: path,
      "features.step_model_switching": true, ...(priority ? { "features.fast_mode": true } : {}) };
    const args = trimmedGatewayFeatures("spawn", stats => trimGatewayFeatureArgs([...gatewayFeatureArgs(forwarded, priority), ...Object.entries(overrides).filter(([, value]) => value !== undefined).flatMap(([key, value]) => ["-c", `${key}=${JSON.stringify(value)}`])], stats));
    if (this.closing) throw Object.assign(new Error("Codex desktop connection is closing"), { code: -32001 });
    const engine: Engine = { connection: undefined!, revision, aliases: new Set(snapshot.models.map(model => String(model.slug))), threads: new Set(), active: new Map(), requests: 1, provider };
    engine.connection = new AppServerConnection(runtime?.executable || this.executable, args, message => this.forward(engine.connection, message), connection => {
      this.reportEngineExit(connection, engine.active.size);
      void engine.compaction?.close();
      this.forgetConnection(engine.connection);
      if (!this.closing) for (const [threadId, id] of engine.active) void this.emit({ method: "turn/completed", params: { threadId, turn: { id, items: [], status: "failed", error: { message: "Gateway executor exited. Resume this chat to recover its saved history.", codexErrorInfo: "internalServerError", additionalDetails: null } } } });
      engine.active.clear();
    }, { ...gatewayEnvironment(home), ...credentials }, "gateway");
    engine.compaction = this.compaction.session({ models: snapshot.models, settings, args, aliases: engine.aliases,
      selectedModelCompaction: runtime?.selectedModelCompaction, isGatewayThread: thread => this.isGatewayThread(thread),
      isActive: id => engine.active.has(id), request: (method, params) => engine.connection.request(method, params) });
    this.engines.push(engine);
    try { await engine.connection.request("initialize", { ...this.initialized, capabilities: { ...object(this.initialized.capabilities), experimentalApi: true } }); engine.connection.send({ method: "initialized", params: {} }); }
    catch (error) { stopConnection(engine.connection, "spawn_error"); throw error; }
    return engine;
  });
  this.creating = operation.catch(() => undefined); return operation;
}
