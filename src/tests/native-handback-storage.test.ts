import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { executionHostHome, livePid } from "../execution-host-storage.js";
import { claimPrivateNativeHome, handbackPending, nativeHomeOwnerPath, readNativeHomeOwner, type PrivateNativeLease } from "../native-execution-host-storage.js";
import { readHandbackFile, writeHandbackFile } from "../native-handback-file.js";
import { closeHandback, openHandback, openHandbackRecord, vetoHandback } from "../native-handback-storage.js";
import { hostRunsInThisProcess } from "./in-process-host.js";
import { isolateExecutionRoots } from "./isolated-execution-roots.js";

isolateExecutionRoots(); // Receipts and host homes stay in this file's folder.
hostRunsInThisProcess(); // A receipt naming this process is a live owner here, as another process's receipt is in production.

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "gw-handback-"));
  const nativeHome = join(directory, "native"); await mkdir(nativeHome, { mode: 0o700 });
  const codex = join(directory, "codex"); await writeFile(codex, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const configPath = join(directory, "gateway.json");
  const home = executionHostHome(configPath, nativeHome); await mkdir(home, { recursive: true, mode: 0o700 });
  const identity = { configPath: resolve(configPath), nativeHome: resolve(nativeHome), codex };
  const engines: ChildProcess[] = []; const leases: PrivateNativeLease[] = [];
  /** A private lease with a running engine, as an adapter holds one right after its spawn. */
  async function holder(joinOnly = false): Promise<PrivateNativeLease> {
    const lease = await claimPrivateNativeHome(identity, home, { joinOnly });
    const engine = spawn("/bin/sleep", ["60"], { stdio: "ignore" }); await once(engine, "spawn"); engines.push(engine);
    await lease.engineStarted(engine.pid!); leases.push(lease); return lease;
  }
  return { nativeHome, home, holder,
    async clean() {
      for (const engine of engines) if (engine.pid && livePid(engine.pid)) { const exited = once(engine, "exit"); engine.kill("SIGKILL"); await exited; }
      for (const lease of leases) await lease.release().catch(() => {});
      await rm(dirname(nativeHomeOwnerPath(nativeHome)), { recursive: true, force: true }); await rm(home, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    } };
}

test("a handback opens only once every private engine has been idle long enough, and holds off joiners until it is vetoed", async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const a = await f.holder(); const b = await f.holder(true);
    assert.equal(await openHandback(f.nativeHome, f.home, now), undefined, "nobody recorded idleness, as an older release never does");
    await a.markIdle(now - 120_000);
    assert.equal(await openHandback(f.nativeHome, f.home, now), undefined, "one holder is still busy");
    await b.markIdle(now - 1_000);
    assert.equal(await openHandback(f.nativeHome, f.home, now), undefined, "one holder has not been idle for a minute");
    await b.markIdle(now - 90_000);
    assert.equal((await readNativeHomeOwner(f.nativeHome))?.handback, undefined, "owner.json, which older releases read, never carries readiness");
    const opened = await openHandback(f.nativeHome, f.home, now);
    assert.equal(opened?.holders, 2);
    assert.equal(await openHandback(f.nativeHome, f.home, now), undefined, "one handback at a time");
    assert.equal((await openHandbackRecord(f.nativeHome, now))?.id, opened!.record.id);
    await assert.rejects(f.holder(true), (error: unknown) => handbackPending(error), "a new adapter waits for the host instead of joining");
    assert.equal(await vetoHandback(f.nativeHome, opened!.record.id), true);
    assert.equal(await openHandbackRecord(f.nativeHome, now), undefined, "a vetoed handback is over");
    await f.holder(true); // Joining works again.
    await closeHandback(f.nativeHome, opened!.record.id);
    assert.equal(await readHandbackFile(dirname(nativeHomeOwnerPath(f.nativeHome))), undefined);
  } finally { await f.clean(); }
});

test("a handback a crashed opener left behind is cleared by the next one", async () => {
  const f = await fixture();
  try {
    const now = Date.now(); const folder = dirname(nativeHomeOwnerPath(f.nativeHome));
    const a = await f.holder(); await a.markIdle(now - 120_000);
    await writeHandbackFile(folder, { version: 1, id: "0b1e3f4a-1111-4222-8333-444455556666", openedAtMs: now - 200_000, deadlineMs: now - 180_000, openerPid: 2 ** 22 + 3 });
    assert.equal(await openHandbackRecord(f.nativeHome, now), undefined, "past its deadline");
    const opened = await openHandback(f.nativeHome, f.home, now);
    assert.ok(opened); assert.notEqual(opened.record.id, "0b1e3f4a-1111-4222-8333-444455556666");
    assert.equal(await vetoHandback(f.nativeHome, "0b1e3f4a-1111-4222-8333-444455556666"), false, "the old one is gone");
    assert.equal(await openHandback(f.nativeHome, f.home, now), undefined, "a fresh one is not cleared");
  } finally { await f.clean(); }
});
