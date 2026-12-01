import test from "node:test";
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { object } from "../app-server-connection.js";
import { startExecutionHost } from "../execution-host.js";
import { sdkIdentity } from "../execution-host-storage.js";
import { nativeHomeOwnerPath, privateNativeHolders, readNativeHomeOwner } from "../native-execution-host-storage.js";
import { readHandbackFile, writeHandbackFile } from "../native-handback-file.js";
import { setHandbackTimingForTests } from "../native-handback.js";
import { configureTelemetry } from "../telemetry.js";
import { fallbackFixture } from "./native-fallback-fixture.js";
import { hostRunsInThisProcess } from "./in-process-host.js";
import { isolateExecutionRoots } from "./isolated-execution-roots.js";

isolateExecutionRoots(); // Receipts, host homes and the SDK rendezvous stay in this file's folder; a down host is waited for 500 ms.
hostRunsInThisProcess(); // The host runs inside this process; a receipt naming this process is a live owner here, as in production.

type Fixture = Awaited<ReturnType<typeof fallbackFixture>>;
async function hostOptions(f: Fixture) {
  const identity = await sdkIdentity(f.sdk);
  return { config: f.config, configPath: f.configPath, nativeHome: f.nativeHome, codex: f.sdk, capabilities: ["native" as const, "gateway" as const],
    nativeSdkVerifier: async () => ({ nativeSdkExecutable: identity.codex, nativeSdkSha256: identity.sdkSha256 }),
    gatewayRuntime: async () => ({ executable: identity.codex, binarySha256: identity.sdkSha256, selectedModelCompaction: true as const, executorIdentity: true as const, codeModeHost: false }) };
}
async function eventually(check: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await check()) return; await delay(25); }
  assert.fail(`${what} did not happen`);
}
const initialize = { clientInfo: { name: "fixture", version: "1" }, capabilities: { experimentalApi: true } };

test("idle private engines hand the native home back to the host in place, and their sessions carry on there", { timeout: 90000 }, async () => {
  // No handback opens until both holders exist: on a loaded Mac the first one handed the home back before the second had
  // started, so the second joined the host directly. Each holder reads idleMs at every check.
  const timing = { checkMs: 100, pollMs: 50, windowMs: 10_000, joinGraceMs: 500, retryMs: 50 };
  setHandbackTimingForTests({ ...timing, idleMs: 3_600_000 });
  const f = await fallbackFixture(); const since = Date.now() - 1000; configureTelemetry(f.config.stateDirectory, "test");
  let host: Awaited<ReturnType<typeof startExecutionHost>> | undefined;
  try {
    // The host is down: the first adapter falls back to a private engine. The host comes back and refuses the home, and the
    // second adapter joins the private engine, as on a Mac that stayed in this state for days.
    const first = await f.create(); await first.adapter.request("initialize", initialize);
    const chat = String(object((await first.adapter.request("thread/start", {})).thread).id);
    host = await startExecutionHost(await hostOptions(f));
    const second = await f.create(); await second.adapter.request("initialize", initialize);
    assert.equal(await privateNativeHolders(f.nativeHome, f.home), 2);
    assert.notEqual(first.adapter.native.shared, true); assert.notEqual(second.adapter.native.shared, true);
    setHandbackTimingForTests({ ...timing, idleMs: 0 });
    // Both are idle: they stop their engines together and move to the host's, with no session ending.
    await eventually(() => first.adapter.native.shared === true && second.adapter.native.shared === true, "both sessions moving to the host's engine", 40_000);
    const owner = await readNativeHomeOwner(f.nativeHome);
    assert.equal(owner?.hostPid, process.pid); assert.equal(owner?.privateOwner, undefined, "the host owns the home");
    assert.equal(first.exits(), 0); assert.equal(second.exits(), 0);
    // Native chats keep working through the host's engine.
    assert.ok(object((await second.adapter.request("thread/start", {})).thread).id);
    const launches = await f.launches();
    assert.equal(launches.filter(launch => launch.kind === "native").length, 1, "one host engine for both sessions");
    const outcomes = (await f.events("native_handback", since)).map(event => event.outcome).sort();
    assert.deepEqual(outcomes, ["drained", "drained", "joined", "joined", "opened"]);
    const joined = (await f.events("native_handback", since)).filter(event => event.outcome === "joined");
    assert.equal(joined.reduce((sum, event) => sum + Number(event.resumed), 0), 1, "the loaded chat was resumed on the host's engine");
    assert.ok(chat);
    const exits = (await f.events("engine_exit", since)).filter(event => event.reason === "handback");
    assert.equal(exits.length, 2, "each stopped private engine records why");
  } finally { await Promise.allSettled([...f.adapters].map(adapter => adapter.stop())); await host?.close(); await f.clean(); setHandbackTimingForTests(); }
});

test("a holder that never answers keeps the home, and the idle one runs a private engine again with its chats", { timeout: 90000 }, async () => {
  // The other holder stands for one of an older release, which never answers a handback, as ChatGPT's 2.3.6 adapter on
  // Studio (1 Dec 2026). It used to be a busy 2.4 holder that vetoes, but the two then raced to the record: when the busy
  // one read it first, the idle one never drained, about two runs in five.
  const timing = { checkMs: 60_000, pollMs: 50, idleMs: 0, windowMs: 5_000, joinGraceMs: 200, retryMs: 50, backoffMs: [60_000] };
  setHandbackTimingForTests(timing);
  const f = await fallbackFixture(); const since = Date.now() - 1000; configureTelemetry(f.config.stateDirectory, "test");
  let host: Awaited<ReturnType<typeof startExecutionHost>> | undefined;
  try {
    const idle = await f.create(); await idle.adapter.request("initialize", initialize);
    await idle.adapter.request("thread/start", {});
    host = await startExecutionHost(await hostOptions(f));
    setHandbackTimingForTests({ ...timing, pollMs: 3_600_000 }); // Each holder reads pollMs once, when it starts.
    const silent = await f.create(); await silent.adapter.request("initialize", initialize);
    const now = Date.now();
    await writeHandbackFile(dirname(nativeHomeOwnerPath(f.nativeHome)), { version: 1, id: "5f0c2d1e-0000-4000-8000-000000000001", openedAtMs: now, deadlineMs: now + 5_000, openerPid: process.pid });
    await eventually(async () => (await f.events("native_handback", since)).some(event => event.outcome === "rolled_back"), "the idle holder starting a private engine again", 40_000);
    const outcomes = (await f.events("native_handback", since)).map(event => event.outcome).sort();
    assert.deepEqual(outcomes, ["drained", "rolled_back"], "the host refused the home while the other holder kept it");
    assert.notEqual(idle.adapter.native.shared, true); assert.notEqual(silent.adapter.native.shared, true);
    assert.equal(await privateNativeHolders(f.nativeHome, f.home), 2, "both run private engines under their leases");
    assert.equal(idle.exits(), 0); assert.equal(silent.exits(), 0);
    assert.ok(object((await idle.adapter.request("thread/start", {})).thread).id, "the rolled-back session answers on its new private engine");
    assert.equal((await f.launches()).filter(launch => launch.kind === "stdio").length, 3);
  } finally { await Promise.allSettled([...f.adapters].map(adapter => adapter.stop())); await host?.close(); await f.clean(); setHandbackTimingForTests(); }
});

test("a busy holder vetoes an open handback and keeps its engine", { timeout: 60000 }, async () => {
  setHandbackTimingForTests({ checkMs: 60_000, pollMs: 50, idleMs: 0, windowMs: 10_000, joinGraceMs: 200, retryMs: 50, backoffMs: [60_000] });
  const f = await fallbackFixture(); const since = Date.now() - 1000; configureTelemetry(f.config.stateDirectory, "test");
  try {
    const busy = await f.create(); await busy.adapter.request("initialize", initialize);
    const running = String(object((await busy.adapter.request("thread/start", {})).thread).id);
    await busy.adapter.request("turn/start", { threadId: running }); // The fixture never ends this turn.
    const now = Date.now(); const folder = dirname(nativeHomeOwnerPath(f.nativeHome));
    await writeHandbackFile(folder, { version: 1, id: "5f0c2d1e-0000-4000-8000-000000000002", openedAtMs: now, deadlineMs: now + 10_000, openerPid: process.pid });
    await eventually(async () => (await f.events("native_handback", since)).some(event => event.outcome === "vetoed"), "the busy holder vetoing", 20_000);
    assert.equal((await readHandbackFile(folder))?.vetoed, true, "the record says so, which ends the attempt for every holder");
    assert.deepEqual((await f.events("native_handback", since)).map(event => event.outcome), ["vetoed"]);
    assert.notEqual(busy.adapter.native.shared, true); assert.equal(busy.exits(), 0);
  } finally { await Promise.allSettled([...f.adapters].map(adapter => adapter.stop())); await f.clean(); setHandbackTimingForTests(); }
});
