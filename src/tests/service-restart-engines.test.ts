import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { recordServiceEngines, stopOrphanedEngines, type EngineStopTools, type RecordedEngine } from "../service-restart-engines.js";
import { restartUnifiedService, type UnifiedRestartTools } from "../mac-service.js";
import type { ServicePlan } from "../service-plan.js";

function stopTools(survivesTerm: Set<number>, alive: Set<number>) {
  const signals: string[] = []; const kicks: string[] = [];
  const tools: EngineStopTools = {
    alive: async engine => alive.has(engine.pid),
    signal: (pid, signal) => { signals.push(`${signal}:${pid}`); if (signal === "SIGKILL" || !survivesTerm.has(pid)) alive.delete(pid); },
    wait: async () => {},
    kick: async home => { kicks.push(home); },
  };
  return { tools, signals, kicks };
}

test("engines a stopped service left behind are stopped, the stubborn one with SIGKILL, and their host is kicked", async () => {
  const engines: RecordedEngine[] = [{ home: "/h", pid: 11 }, { home: "/h", pid: 12 }, { home: "/h", pid: 13 }];
  const { tools, signals, kicks } = stopTools(new Set([12]), new Set([11, 12]));
  assert.equal(await stopOrphanedEngines(engines, tools, 1000), 2);
  assert.deepEqual(signals, ["SIGTERM:11", "SIGTERM:12", "SIGKILL:12"], "pid 13 had already exited, so it is never signalled");
  assert.deepEqual(kicks, ["/h"]);
});

test("nothing is signalled or kicked when every recorded engine stopped with its service", async () => {
  const { tools, signals, kicks } = stopTools(new Set(), new Set());
  assert.equal(await stopOrphanedEngines([{ home: "/h", pid: 11 }], tools), 0);
  assert.deepEqual([signals, kicks], [[], []]);
});

test("only the running service's own host receipt names engines to stop", async () => {
  const root = await mkdtemp("/tmp/gw-restart-engines-");
  try {
    const receipt = (pid: number, state: string, generations: number[], native?: number) => JSON.stringify({
      version: 1, managed: "subscription-gateway-execution-host", configPath: "/c", nativeHome: "/n", codex: "/x", sdkSha256: "a".repeat(64),
      socketPath: "/s", capabilities: ["native", "gateway"], pid, state, generations: generations.map(p => ({ revision: "b".repeat(64), pid: p, socketPath: "/e", startedAtMs: 5 })),
      ...(native ? { native: { revision: "c".repeat(64), pid: native, socketPath: "/n.sock" } } : {}),
    });
    await mkdir(resolve(root, "mine"), { recursive: true }); await writeFile(resolve(root, "mine/owner.json"), receipt(100, "running", [201], 202), { mode: 0o600 });
    await mkdir(resolve(root, "other"), { recursive: true }); await writeFile(resolve(root, "other/owner.json"), receipt(999, "running", [301]), { mode: 0o600 });
    await mkdir(resolve(root, "broken"), { recursive: true }); await writeFile(resolve(root, "broken/owner.json"), "{", { mode: 0o600 });
    const engines = await recordServiceEngines(100, root);
    assert.deepEqual(engines.map(engine => engine.pid).sort(), [201, 202]);
    assert.equal(engines.find(engine => engine.pid === 201)?.startedAtMs, 5);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const plan: ServicePlan = { version: 1, config: "/tmp/gateway.json", components: [{ id: "inference", kind: "inference", command: "/bin/true", args: [], log: "/tmp/x.log" }] };
function launchd(record: RecordedEngine[]) {
  const calls: string[] = []; let pid = 100;
  const tools: UnifiedRestartTools = {
    status: async () => ({ installed: true, pid }), maintenance: async () => { calls.push("maintenance"); }, signal: () => {},
    kickstart: async () => { calls.push("kickstart"); pid = 200; }, finish: async () => ({ pid }), wait: async () => {}, now: () => 0,
    recordEngines: async servicePid => { calls.push(`record:${servicePid}`); return record; },
    stopEngines: async engines => { calls.push(`stop:${engines.length}`); return engines.length; },
  };
  return { tools, calls };
}

test("--interrupt records the old service's engines before launchd stops it and stops the survivors after", async () => {
  const { tools, calls } = launchd([{ home: "/h", pid: 7 }]);
  assert.deepEqual(await restartUnifiedService(plan, 100, true, tools, true), { pid: 200, restart: "interrupted", stoppedEngines: 1 });
  assert.deepEqual(calls, ["record:100", "kickstart", "stop:1"]);
});

test("a plain --force never stops engines: only an interruption ends running turns by intent", async () => {
  const { tools, calls } = launchd([{ home: "/h", pid: 7 }]);
  assert.deepEqual(await restartUnifiedService(plan, 100, true, tools), { pid: 200, restart: "forced" });
  assert.deepEqual(calls, ["maintenance", "kickstart"]);
});
