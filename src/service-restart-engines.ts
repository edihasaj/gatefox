import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { executionHostRoot, readOwnerRecord, type EngineOwner } from "./execution-host-storage.js";
import { processAlive } from "./boot-identity.js";
import { requestHostKick } from "./execution-host-kick.js";

/** One engine an execution host had started, as its ownership receipt names it, and the host folder it belongs to. */
export interface RecordedEngine { home: string; pid: number; startedAtMs?: number }

/**
 * The engines (gateway generations and the shared native engine) that the host inside service process `servicePid` had
 * started, read from every host folder's receipt before an interrupting restart. Unreadable folders are skipped.
 */
export async function recordServiceEngines(servicePid: number, root = executionHostRoot()): Promise<RecordedEngine[]> {
  const engines: RecordedEngine[] = [];
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const home = resolve(root, name);
    const { owner } = await readOwnerRecord(resolve(home, "owner.json")).catch(() => ({ owner: undefined }));
    if (!owner || owner.pid !== servicePid || owner.state !== "running") continue;
    for (const engine of [...owner.generations, owner.native] as Array<EngineOwner | undefined>) {
      if (engine && Number.isSafeInteger(engine.pid) && engine.pid > 1 && engine.pid !== servicePid) {
        engines.push({ home, pid: engine.pid, ...(engine.startedAtMs !== undefined ? { startedAtMs: engine.startedAtMs } : {}) });
      }
    }
  }
  return engines;
}

export interface EngineStopTools {
  alive(engine: RecordedEngine): Promise<boolean>;
  signal(pid: number, signal: NodeJS.Signals): void;
  wait(ms: number): Promise<unknown>;
  kick(home: string): Promise<void>;
}
const defaultTools: EngineStopTools = {
  alive: engine => processAlive(engine),
  signal: (pid, signal) => { try { process.kill(pid, signal); } catch { /* Already gone. */ } },
  wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
  kick: home => requestHostKick(home),
};

/**
 * After an interrupting restart stopped the old service, stops the engines it had started that outlived it. launchd ends the
 * service with SIGKILL when its shutdown overruns, and the engines then keep running without a host; the new host refuses to
 * start while a recorded generation lives ("An execution generation is still running"), so on 2026-12-04 macbook-server served
 * no gateway chat until the engine was stopped by hand. Only a process whose start time still matches its receipt is
 * signalled, so a reused pid is never touched: SIGTERM, then SIGKILL after `graceMs`. Each host folder is then kicked, so the
 * new host retries at once instead of after its backoff. Returns how many engines were stopped.
 */
export async function stopOrphanedEngines(engines: RecordedEngine[], tools: EngineStopTools = defaultTools, graceMs = 5000): Promise<number> {
  const live: RecordedEngine[] = [];
  for (const engine of engines) if (await tools.alive(engine)) live.push(engine);
  if (!live.length) return 0;
  for (const engine of live) tools.signal(engine.pid, "SIGTERM");
  const step = 250;
  let remaining = live;
  for (let waited = 0; waited < graceMs && remaining.length; waited += step) {
    await tools.wait(step);
    const next: RecordedEngine[] = [];
    for (const engine of remaining) if (await tools.alive(engine)) next.push(engine);
    remaining = next;
  }
  for (const engine of remaining) tools.signal(engine.pid, "SIGKILL");
  for (const home of new Set(live.map(engine => engine.home))) await tools.kick(home);
  return live.length;
}
