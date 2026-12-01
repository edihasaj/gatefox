import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { handleAppUpdate, processPendingAppUpdate, type AppUpdateDependencies } from "../app-updates.js";
import type { ConfigSnapshot } from "../app-management/storage.js";
import { appActivityUnavailable, pendingFailureReason, resetPendingFailuresForTests } from "../app-updates/pending-failure.js";
import { updateLockName } from "../app-updates/types.js";
import { verificationTimeoutCode } from "../app-updates/verify.js";
import { installLockFindings, installLockStaleMs } from "../health-install-lock.js";
import { withPrivateFileLock } from "../private-file-lock.js";
import { configureTelemetry, flushTelemetry, readTelemetry } from "../telemetry.js";

const source = "a".repeat(40); const digest = "b".repeat(64);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "gateway-app-busy-"));
  const install = join(root, "install"); const app = join(root, "Applications", "GateFox.app"); const config = join(root, "gateway.json"); const state = join(root, "state");
  await mkdir(join(app, "Contents", "Resources"), { recursive: true, mode: 0o700 }); await mkdir(install, { mode: 0o700 }); await mkdir(state, { mode: 0o700 });
  await writeFile(join(app, "Contents", "Resources", "app-build.json"), JSON.stringify({ appVersion: "2.4.1", backendVersion: "2.4.1", source,
    sourceBranch: "production", sourceModified: false, production: true, backendSha256: digest }), { mode: 0o600 });
  const snapshot = { raw: {}, revision: "fixture", config: { stateDirectory: state } } as ConfigSnapshot;
  const deps: AppUpdateDependencies = {
    readSnapshot: async () => snapshot, appPath: async () => app, verifyApp: async () => "T8J48M4QVY", serviceBinding: async () => true,
    installation: async () => ({ prefix: root, root: install, commandPath: join(root, "bin", "harness-gateway") }),
    servicePlan: async () => ({ version: 1, config, components: [] }), releases: async () => [],
  };
  return { root, install, config, state, deps, remove: () => rm(root, { recursive: true, force: true }) };
}

test("an update asked while another holds the installation answers busy, not unsafe_installation", { timeout: 30000 }, async () => {
  const f = await fixture(); let release: (() => void) | undefined;
  try {
    const held = withPrivateFileLock(join(f.install, updateLockName), () => new Promise<void>(resolve => { release = resolve; }));
    await delay(20);
    const status = await handleAppUpdate({ operation: "status", configPath: f.config }, f.deps);
    assert.equal(status.ok, false); assert.equal(!status.ok && status.error.code, "busy");
    release?.(); await held;
    assert.equal((await handleAppUpdate({ operation: "status", configPath: f.config }, f.deps)).ok, true, "once it is free the same call answers");
  } finally { release?.(); await f.remove(); }
});

test("a staged update the service could not apply records why, once per reason, never as silence", async () => {
  // 30 Nov 2026: an installation lock left by a killed install made every service tick answer "idle" for hours.
  const f = await fixture(); resetPendingFailuresForTests(); const since = Date.now() - 1000;
  try {
    configureTelemetry(f.state, "service");
    await writeFile(join(f.install, "app-update.json"), JSON.stringify({ schemaVersion: 1, automatic: true, pending: { version: "2.4.2", source,
      backendSha256: digest, appStage: join(f.root, "Applications", ".GateFox-Update.app"), backendArchive: join(f.install, "a.tar.gz"), requestedAt: new Date().toISOString() } }), { mode: 0o600 });
    // The pgrep behind "is GateFox open" times out, as it did at load 80.
    const deps = { ...f.deps, appRunning: async () => { throw new Error(appActivityUnavailable); } };
    assert.equal(await processPendingAppUpdate(f.config, deps), false);
    assert.equal(await processPendingAppUpdate(f.config, deps), false, "the next tick tries again");
    await flushTelemetry();
    const events = (await readTelemetry(f.state, since)).filter(event => event.event === "app_update_pending_failed");
    assert.deepEqual(events.map(event => event.reason), ["app_activity"], "once, with a fixed reason");
    assert.deepEqual(Object.keys(events[0]!).sort(), ["at", "component", "event", "host", "pid", "reason"]);
  } finally { await flushTelemetry(); await f.remove(); }
});

test("pending failures map to a fixed vocabulary", () => {
  assert.equal(pendingFailureReason(Object.assign(new Error("The gateway installation is busy; retry."), { code: "ELOCKBUSY" })), "installation_busy");
  assert.equal(pendingFailureReason(Object.assign(new Error("x"), { code: verificationTimeoutCode })), "verify_timeout");
  assert.equal(pendingFailureReason(new Error(appActivityUnavailable)), "app_activity");
  assert.equal(pendingFailureReason(new Error("/Users/someone/secret path")), "other");
  assert.equal(pendingFailureReason(undefined), "other");
});

test("gateway health warns about an installation lock older than an hour, without naming its path", async () => {
  const root = await mkdtemp(join(tmpdir(), "gateway-install-lock-")); const now = Date.now();
  try {
    assert.deepEqual(await installLockFindings(now, [root]), [], "no lock");
    const lock = join(root, ".gateway-installation-lock"); await mkdir(lock);
    assert.deepEqual(await installLockFindings(now, [root]), [], "an install in progress");
    const old = new Date(now - installLockStaleMs - 3 * 3_600_000); await utimes(lock, old, old);
    const [finding, ...rest] = await installLockFindings(now, [root]);
    assert.equal(rest.length, 0); assert.equal(finding?.level, "warn");
    assert.match(finding!.reason, /^installation lock held for 4 h, so app updates cannot install: .*rmdir/);
    assert.equal(finding!.reason.includes(root), false, "the monitor never receives a path");
  } finally { await rm(root, { recursive: true, force: true }); }
});
