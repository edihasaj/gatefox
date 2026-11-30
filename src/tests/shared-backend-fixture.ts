import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";
import { AppServerBackends } from "../app-server-backends.js";
import { DesktopCatalog } from "../desktop-catalog.js";
import { startExecutionHost, executionHostHome } from "../execution-host.js";
import { ExecutionHostClient } from "../execution-host-client.js";
import { SocketAppServerConnection } from "../socket-app-server-connection.js";
import type { Message } from "../app-server-connection.js";
import { writePrivateJson, type GatewayConfig } from "../config.js";
import { SharedNativeConnection } from "../shared-native-connection.js";

/**
 * The shared-executor backend fixture: a fake SDK, a real execution host in this process and one adapter. A test file that
 * uses it calls `isolateExecutionRoots()` and `hostRunsInThisProcess()` itself.
 */
export const alias = "claude/fixture";
export type FeatureVariant = "legacy" | "canonical";
export async function fixture(featureVariant?: FeatureVariant, priority?: boolean, sharedNative = false, gatewayIntent?: boolean) {
  const directory = await mkdtemp(join(tmpdir(), "gw-backends-"));
  const nativeHome = join(directory, "native"); await mkdir(nativeHome, { mode: 0o700 });
  const nativeConfig = 'model = "native-original"\n' + (priority === undefined ? "" : "[features]\nfast_mode = false\n");
  await writeFile(join(nativeHome, "config.toml"), nativeConfig, { mode: 0o600 });
  const sdk = join(directory, "codex");
  await writeFile(sdk, `#!${process.execPath}
import {createServer} from 'node:http';
import {readFileSync,writeFileSync,existsSync,chmodSync,appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
if(process.argv.includes('--version')){console.log('codex-cli 0.162.0-alpha.17.2');process.exit(0);}
const args=process.argv.slice(2);const root=args[args.indexOf('--fixture-root')+1];const saved=root+'/threads.json';const loaded=new Set();const turns=new Map();
const cliFeatures={};for(let i=0;i<args.length;i++)if(args[i]==='-c'){const value=args[++i];const equal=value.indexOf('=');const key=value.slice(0,equal);if(key.startsWith('features.')){try{cliFeatures[key]=JSON.parse(value.slice(equal+1));}catch{}}}
for(let i=0;i<args.length;i++){const arg=args[i];if((arg==='--enable'||arg==='--disable')&&args[i+1]==='fast_mode'){cliFeatures['features.fast_mode']=arg==='--enable';i++;}else if(arg==='--enable=fast_mode'||arg==='--disable=fast_mode')cliFeatures['features.fast_mode']=arg.startsWith('--enable');}
function metadata(){return existsSync(saved)?JSON.parse(readFileSync(saved,'utf8')):{};}
async function rpc(m,send,drop){if(m.id==null)return;let result={};
if(listen.startsWith('unix://'))appendFileSync(root+'/rpc.jsonl',JSON.stringify({pid:process.pid,method:m.method,threadId:m.params?.threadId})+'\\n');
if(m.method==='config/read')result={config:{agents:{max_concurrent_threads_per_session:30}}};
if(m.method==='fixture/features')result={cliFeatures};
if(m.method==='turn/start')result={wireServiceTier:cliFeatures['features.fast_mode']===false?null:m.params.serviceTier??null,effort:m.params.effort,approvalPolicy:m.params.approvalPolicy,sandboxPolicy:m.params.sandboxPolicy};
if(m.method==='turn/start'&&m.params.fixtureActive){const turn={id:'fixture-active-turn',status:'inProgress'};turns.set(m.params.threadId,turn);result.turn=turn;send({method:'turn/started',params:{threadId:m.params.threadId,turn}});}
if(m.method==='turn/interrupt'){const turn=turns.get(m.params.threadId);if(turn?.id!==m.params.turnId){send({id:m.id,error:{code:-32600,message:'Wrong active fixture turn'}});return;}turn.status='interrupted';send({method:'turn/completed',params:{threadId:m.params.threadId,turn}});}
if(m.method==='thread/read'){const thread=metadata()[m.params.threadId];const live=listen.startsWith('unix://')&&loaded.has(m.params.threadId);const turn=turns.get(m.params.threadId);result={executorPid:process.pid,thread:thread?{...thread,status:live?{type:turn?.status==='inProgress'?'active':'idle',activeFlags:[]}:{type:'notLoaded'},turns:live?(turn?[turn]:[]):[{id:'stale-file-turn',status:'interrupted'}]}:{id:m.params.threadId,modelProvider:'openai'}};}
if(m.method==='thread/queue/add'){const item=(m.params.input||[]).find(i=>i.type==='localImage');if(item){if(item.path.includes('/protected/')){send({id:m.id,error:{code:-32600,message:'local queued attachment is invalid: Operation not permitted (os error 1)'}});return;}let size=0;try{size=readFileSync(item.path).length;}catch(e){send({id:m.id,error:{code:-32600,message:'local queued attachment is invalid: '+e.code+' '+item.path}});return;}result={readPath:item.path,size};}else result={readPath:null};}
if(m.method==='thread/loaded/list')result={data:[...loaded],nextCursor:null};
if(m.method==='thread/start'){
if(m.params.delayMs)await new Promise(r=>setTimeout(r,m.params.delayMs));
const id=m.params.fixtureId;const thread={id,modelProvider:m.params.modelProvider||'subscription_gateway',model:m.params.model};
const all=metadata();all[id]=thread;writeFileSync(saved,JSON.stringify(all));loaded.add(id);result={thread,model:m.params.model,modelProvider:thread.modelProvider,executorPid:process.pid,serviceTier:m.params.serviceTier??null};
}
if(m.method==='thread/resume'){const all=metadata();const thread=all[m.params.threadId];if(!thread){send({id:m.id,error:{code:-32600,message:'Unknown fixture thread'}});return;}const parentId=thread.parentThreadId??thread.source?.subAgent?.thread_spawn?.parent_thread_id;if(parentId&&!loaded.has(parentId)){send({id:m.id,error:{code:-32600,message:'cannot resume an unloaded multi-agent v2 sub-agent through its parent; resume the parent first, or use thread/read to inspect it'}});return;}loaded.add(thread.id);result={thread,model:thread.model,modelProvider:m.params.modelProvider||thread.modelProvider,executorPid:process.pid};}
if(m.method==='thread/unsubscribe')loaded.delete(m.params.threadId);
if(m.method==='fixture/disconnect'){drop();return;}
send({id:m.id,result});}
const listen=args.includes('--listen')?args[args.indexOf('--listen')+1]:'stdio://';
if(listen.startsWith('unix://')){
const {WebSocketServer}=await import(${JSON.stringify(pathToFileURL(resolve("node_modules/ws/wrapper.mjs")).href)});
const socket=listen.slice(7);const server=createServer();const ws=new WebSocketServer({server});
ws.on('connection',client=>client.on('message',bytes=>{void rpc(JSON.parse(bytes),m=>client.send(JSON.stringify(m)),()=>client.close(1000));}));
server.listen(socket,()=>{chmodSync(socket,0o600);process.stdout.write('FIXTURE_READY\\n');});
process.on('SIGTERM',()=>{for(const c of ws.clients)c.terminate();server.close(()=>process.exit(0));});
}else{createInterface({input:process.stdin}).on('line',line=>{void rpc(JSON.parse(line),m=>process.stdout.write(JSON.stringify(m)+'\\n'),()=>process.exit(0));});}
`, { mode: 0o700 });
  const configPath = join(directory, "gateway.json");
  const config: GatewayConfig = { version: 1, port: 3457, stateDirectory: join(directory, "state"), providers: [], clientOnly: true };
  if (gatewayIntent !== undefined) await writePrivateJson(join(config.stateDirectory, "service-plan.json"), { version: 1, config: configPath, sharedExecutors: gatewayIntent,
    components: [{ id: "native", kind: "native", command: sdk, args: ["--codex", sdk, "--native-home", nativeHome], log: join(config.stateDirectory, "native.log") }] });
  const previousHome = process.env.CODEX_HOME; process.env.CODEX_HOME = nativeHome;
  const host = await startExecutionHost({ config, configPath, nativeHome, codex: sdk });
  const nativeSocket = join(directory, "original-native.sock");
  const nativeOwner = sharedNative ? spawn(sdk, ["app-server", "--listen", "unix://" + nativeSocket, "--fixture-root", directory], { stdio: ["ignore", "pipe", "ignore"] }) : undefined;
  const nativeOwnerExited = nativeOwner && new Promise<void>(resolve => nativeOwner.once("close", () => resolve()));
  let control: SocketAppServerConnection | undefined;
  const adapters = new Set<AppServerBackends>();
  const clean = async () => {
    const failures: unknown[] = [];
    const collect = (results: PromiseSettledResult<unknown>[]) => { for (const result of results) if (result.status === "rejected") failures.push(result.reason); };
    collect(await Promise.allSettled([...adapters].map(adapter => adapter.stop())));
    control?.stop();
    const stopNative = async () => {
      if (!nativeOwner || !nativeOwnerExited) return;
      nativeOwner.kill("SIGTERM");
      const timer = setTimeout(() => nativeOwner.kill("SIGKILL"), 1500);
      try { await nativeOwnerExited; } finally { clearTimeout(timer); }
    };
    collect(await Promise.allSettled([control?.exited, host.close(), stopNative()]));
    process.env.CODEX_HOME = previousHome; if (previousHome === undefined) delete process.env.CODEX_HOME;
    collect(await Promise.allSettled([rm(directory, { recursive: true, force: true }), rm(executionHostHome(configPath, nativeHome), { recursive: true, force: true })]));
    if (failures.length) throw new AggregateError(failures, "Shared backend fixture cleanup failed");
  };
  try {
  if (nativeOwner) await new Promise<void>((resolve, reject) => {
    // A socket directory entry can precede listen readiness on macOS. Wait for
    // the fake SDK's bound, owner-only listener rather than its path alone.
    let output = "";
    const ready = (chunk: Buffer) => { output += chunk.toString(); if (output.includes("FIXTURE_READY\n")) finish(); };
    const exited = () => finish(new Error("Shared native fixture exited before readiness"));
    const failed = () => finish(new Error("Shared native fixture failed before readiness"));
    const timer = setTimeout(() => finish(new Error("Shared native fixture socket did not start")), 5000);
    const finish = (error?: Error) => {
      clearTimeout(timer); nativeOwner.stdout?.off("data", ready); nativeOwner.off("close", exited); nativeOwner.off("error", failed);
      if (error) reject(error); else resolve();
    };
    nativeOwner.stdout?.on("data", ready); nativeOwner.once("close", exited); nativeOwner.once("error", failed);
  });
  control = new SocketAppServerConnection(join(executionHostHome(configPath, nativeHome), "host.sock"), async () => {}); await control.ready;
  let generation = 0;
  const snapshot = () => ({ revision: String(generation).repeat(64), models: [{ slug: alias, display_name: "Fixture " + generation, ...(priority ? { service_tiers: [{ id: "priority", name: "Fast", description: "Priority route" }], default_service_tier: null } : {}) }] });
  const catalog = { current: snapshot, refresh: async () => snapshot(), combined: (value: ReturnType<typeof snapshot>) => ({ models: value.models }) } as unknown as DesktopCatalog;
  const events: Message[] = [];
  let nativeExits = 0;
  const createBackend = async (reverse = false, variant = featureVariant) => {
    const entries: [string, unknown][] = [["agents", { max_concurrent_threads_per_session: 30 }], ["web_search", "disabled"], ["sandbox_mode", "read-only"]];
    const featureArgs: string[] = [];
    if (variant) {
      const core = { code_mode: { enabled: true, default_exec_yield_time_ms: 1500, experimental_show_cell_overhead: true }, guardianv2: { enabled: true, persist_scores: false, review_threshold: 0.6 } };
      entries.push(["features", variant === "legacy" ? { ...core, codex_hooks: false, code_mode_tool_description_first: true, guardianv2: { ...core.guardianv2, thread_context: false } } : { ...core, hooks: false }]);
      featureArgs.push("-c", variant === "legacy" ? "features.codex_hooks=false" : "features.hooks=false", "-c", "features.code_mode.enabled=true");
      if (variant === "legacy") featureArgs.push("-c", "features.code_mode_tool_description_first=true", "-c", "features.guardianv2.thread_context=false");
    }
    const settings = Object.fromEntries(reverse ? entries.reverse() : entries);
    if (priority !== undefined) { settings.features = { ...(settings.features as Message || {}), fast_mode: false }; featureArgs.push("-c", "features.fast_mode=false", "--disable=fast_mode"); }
    const args = ["app-server", "--listen", "stdio://", "--fixture-root", directory, ...featureArgs];
    const emit = async (message: Message) => { events.push(message); }; const exited = () => { nativeExits++; };
    const adapter = gatewayIntent === undefined ? new AppServerBackends(sdk, args, config, settings, {}, catalog, emit, exited, configPath,
      sharedNative ? (_args, onMessage, onExit) => new SharedNativeConnection(nativeSocket, onMessage, onExit) : undefined)
      : await AppServerBackends.create(sdk, args, config, settings, {}, catalog, emit, exited, configPath);
    adapters.add(adapter); return adapter;
  };
  const backends = await createBackend();
  await backends.request("initialize", { clientInfo: { name: "fixture", version: "1" }, capabilities: { experimentalApi: true } }); backends.notify({ method: "initialized" });
  const rpcLog = async (): Promise<Message[]> => (await readFile(join(directory, "rpc.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { config, directory, nativeHome, nativeConfig, backends, control, events, nativeExits: () => nativeExits, next: () => { generation++; }, rpcLog,
    save(thread: Message) { const path = join(directory, "threads.json"); return readFile(path, "utf8").catch(() => "{}").then(saved => writeFile(path, JSON.stringify({ ...JSON.parse(saved), [String(thread.id)]: thread }), { mode: 0o600 })); },
    async another(variant?: FeatureVariant) { const adapter = await createBackend(true, variant); await adapter.request("initialize", { clientInfo: { name: "second-fixture", version: "1" }, capabilities: { experimentalApi: true } }); adapter.notify({ method: "initialized" }); return adapter; },
    // `provider` is the id the chat is saved with; the gateway hint, not the id, sends the start to the shared executor.
    start: (id: string, delayMs = 0, provider = "subscription_gateway") => backends.request("thread/start", { fixtureId: id, delayMs, model: alias, modelProvider: provider }, { engine: "gateway" }),
    clean,
  };
  } catch (error) {
    try { await clean(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], "Shared backend fixture setup failed"); }
    throw error;
  }
}

// A reconnecting app asks about dozens of unloaded chats at once. Each acquire carries the whole catalog over the host's one
// socket, so one per chat filled its send queue ("send queue is full") and most of the burst failed.
/** Holds every acquire until the test opens it, so a burst's callers have all joined whatever the machine's load. */
export function heldAcquires(t: { after(fn: () => void): void }) {
  const original = ExecutionHostClient.prototype.acquire;
  const held = { revisions: [] as string[], fail: false, gate: Promise.resolve(), open: () => {}, hold() { held.gate = new Promise<void>(resolve => { held.open = resolve; }); } };
  ExecutionHostClient.prototype.acquire = async function (descriptor) {
    held.revisions.push(descriptor.revision); await held.gate;
    if (held.fail) throw new Error("fixture acquire failed");
    return original.call(this, descriptor);
  };
  t.after(() => { ExecutionHostClient.prototype.acquire = original; });
  return held;
}
export const until = async (check: () => boolean) => { for (let i = 0; i < 2000 && !check(); i++) await delay(5); assert.ok(check()); };
