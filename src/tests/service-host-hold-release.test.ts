import test from "node:test";
import assert from "node:assert/strict";
import { readFile, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AttachedApps, heldReleaseMarkers, hostRestartSurvivedFrom, releaseAtLeast } from "../service-host-hold.js";
import { ServiceSupervisor, type SupervisorHealing, type NativeProbes } from "../service-supervisor.js";
import { writePrivateJson } from "../config.js";
import type { ServicePlan } from "../service-plan.js";
import { fixtureComponent, killFixtures, killFixturesAfterTests } from "./supervisor-fixture.js";
import { shortFolder } from "./short-folder.js";
import { isolateExecutionRoots } from "./isolated-execution-roots.js";

isolateExecutionRoots();
killFixturesAfterTests();

const node = "/u/.local/share/gatefox/app-runtime/bin/node /u/.local/share/gatefox/current/package/dist/cli.js";
const row = (pid: number, command: string, start = "Mon Nov 30 06:09:12 2026") => `${String(pid).padStart(5)}   501 ${start}     ${command}`;
const adapter = (pid: number, start?: string) => row(pid, `${node} codex-shim --config /c/gateway.json --codex /c/codex -- app-server`, start);
const listener = (pid: number) => row(pid, `${node} codex-shim --ssh --ssh-home /h --config /c/gateway.json -- app-server --listen unix://`);
const proxy = (pid: number) => row(pid, `${node} codex-shim --ssh --config /c/gateway.json -- app-server proxy --sock /tmp/s`);
const holding = (pid: number, ...releases: string[]) => [`p${pid}`, "fcwd", "n/u", "ftxt", "n/u/.local/share/gatefox/app-runtime/bin/node",
  ...releases.flatMap((release, index) => [`f${20 + index}`, `n/u/.local/share/gatefox/releases/${release}/.gateway-release`])].join("\n") + "\n";

test("a process's release is read from the release markers it holds open, never from a mapping or another process", () => {
  assert.deepEqual(heldReleaseMarkers(holding(40333, "2.3.6"), 40333), ["2.3.6"]);
  assert.deepEqual(heldReleaseMarkers(holding(40333, "2.3.6", "2.3.8").replace("p40333", "p1"), 40333), [], "another process's descriptors");
  assert.deepEqual(heldReleaseMarkers("p7\nftxt\nn/u/releases/2.3.6/.gateway-release\nfcwd\nn/u/releases/2.3.7/.gateway-release\n", 7), [], "mappings are not open descriptors");
  assert.deepEqual(heldReleaseMarkers("p7\nf3r\nn/u/releases/2.3.6/package/dist/cli.js\nf4\nn/u/releases/2.3.6/.gateway-release\n", 7), ["2.3.6"]);
});

test("releases compare by number, not by text", () => {
  assert.equal(releaseAtLeast("2.3.6", hostRestartSurvivedFrom), true);
  assert.equal(releaseAtLeast("1.6.2", "1.6.2"), true);
  assert.equal(releaseAtLeast("1.6.1", "1.6.2"), false);
  assert.equal(releaseAtLeast("1.10.0", "1.6.2"), true, "never by text");
  assert.equal(releaseAtLeast("0.9.9", "1.6.2"), false);
});

test("only an app that may not survive a host restart holds the move: an older release, or one whose release cannot be told", async () => {
  let ps = [adapter(40333), listener(14065), proxy(50838)].join("\n"); const asked: number[] = [];
  const files: Record<number, string> = { 40333: holding(40333, "2.3.6"), 14065: holding(14065, "2.3.8") };
  const apps = new AttachedApps(async () => ps, async pid => { asked.push(pid); const out = files[pid]; if (out === undefined) throw Error("lsof timed out"); return out; });
  assert.equal(await apps.atRisk(), false, "2.3.6 and 2.3.8 survive; the outgoing proxy is not an attached app");
  assert.equal(await apps.atRisk(), false); assert.deepEqual(asked, [40333, 14065], "each process is looked up once");
  ps += "\n" + adapter(88822);
  assert.equal(await apps.atRisk(), true, "a release lsof could not read is held, and asked again at the next check");
  files[88822] = holding(88822, "1.6.1", "2.3.8");
  assert.equal(await apps.atRisk(), true, "the oldest code it holds decides: 1.6.1 ended its session at a host restart");
  files[88822] = holding(88822, "2.3.9");
  assert.equal(await apps.atRisk(), true, "a known release stays known for that process");
  ps = [adapter(40333), listener(14065), adapter(88822, "Mon Nov 30 23:00:00 2026")].join("\n");
  assert.equal(await apps.atRisk(), false, "the same pid with another start time is another process and is looked up again");
  ps = [adapter(40333), row(91, `${node.replace("/u/.local/share/gatefox/current/package", "/src/gatefox")} codex-shim --config /c -- app-server`)].join("\n");
  files[91] = "p91\nfcwd\nn/src/gatefox\n";
  assert.equal(await apps.atRisk(), true, "a run from a checkout holds no marker, so it cannot be shown to survive");
  assert.equal(await new AttachedApps(async () => "", async () => { throw Error("not asked"); }).atRisk(), false, "nothing attached");
  assert.equal(await new AttachedApps(async () => { throw Error("ps failed"); }).atRisk(), true, "an unreadable process list holds the move");
});

const unregistered: NativeProbes = { registered: async () => false, fingerprint: async () => "same", appRunning: async () => true };
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let n = 0; n < 500; n++) { if (await check()) return; await delay(10); }
  assert.fail("fixture did not settle");
}
function healing(release: string): Partial<SupervisorHealing> {
  return { releaseState: () => ({ running: release, installed: release }), watchKick: () => () => {}, hostProbeMs: 3_600_000, kickGapMs: 0,
    healthSchedule: () => () => {}, hostQuietGraceMs: 0, hostQuietRetryMs: 0, hostQuietMs: 1234 };
}

/** A live swap to a controller whose process scan finds one desktop adapter of `release`; reports what the host did. */
async function swapWithAttachedApp(release: string) {
  const made = await shortFolder("gwh-"); const root = made.directory; const config = join(root, "gateway.json");
  await writePrivateJson(config, { version: 1, port: 3459, clientOnly: true, stateDirectory: root, providers: [] });
  const stale = join(root, "client-token.0123456789abcdef.tmp");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const relay = fixtureComponent(root, "native", "native", "setInterval(()=>{},1000)");
  relay.args.push("--", "--daemon", "--codex", join(root, "sdk"), "--native-home", join(root, "native"), "--relay-home", join(root, "relay"));
  const plan: ServicePlan = { version: 1, config, sharedExecutors: true, components: [relay] };
  let quietAsked = 0; let newStarts = 0;
  const oldHost = async () => ({ close: async () => {}, prepareStop: async () => false, prepareQuietStop: async () => { quietAsked++; return { loadedChats: 2 }; }, resume: () => {} });
  const newHost = async () => { newStarts++; return { close: async () => {}, prepareStop: async () => false, resume: () => {} }; };
  const previous = new ServiceSupervisor(plan, root, 10, oldHost as never, unregistered, undefined, undefined, { ...healing("2.3.8"), appsAttached: async () => true });
  const next = new ServiceSupervisor(plan, root, 10, newHost as never, unregistered, undefined, undefined, healing("2.4.1"));
  // The new controller's own scan, with no healing override: the default path a live swap takes on a real Mac.
  (next as unknown as { attachedApps: AttachedApps }).attachedApps = new AttachedApps(async () => adapter(40333), async pid => holding(pid, release));
  try {
    await previous.start(); await delay(50);
    // A leftover that appears while the old controller runs, as on a Mac whose service has not restarted since it shipped.
    await writeFile(stale, "x"); await utimes(stale, old, old);
    assert.equal(await previous.handover(next), true);
    const keeper = (next as unknown as { host: { restartHostWhenIdle(): Promise<void> } }).host;
    await until(async () => (await readFile(join(root, "service-status.json"), "utf8").then(JSON.parse)).controllerRelease === "2.4.1");
    for (let attempt = 0; attempt < 20 && newStarts === 0; attempt++) { await keeper.restartHostWhenIdle(); await delay(20); }
    const status = await readFile(join(root, "service-status.json"), "utf8").then(JSON.parse) as { hostMoveHeld?: boolean };
    return { quietAsked, newStarts, held: status.hostMoveHeld === true, staleSwept: !existsSync(stale) };
  } finally { await previous.stop(); await killFixtures(root); await made.remove(); }
}

test("after a live swap the host moves under an attached 2.3.6 app, which survives it, and stale temp files are swept", { timeout: 30000 }, async () => {
  // 2026-11-30: Studio and the Work MacBook kept their hosts on old code for six days, because ChatGPT and SSH listeners
  // stay attached and the hold waited for every app to leave, although every attached app was 2.3.x and survives a host restart.
  const moved = await swapWithAttachedApp("2.3.6");
  assert.equal(moved.newStarts, 1, "the host moved to the new implementation"); assert.ok(moved.quietAsked >= 1);
  assert.equal(moved.held, false); assert.equal(moved.staleSwept, true, "a service that never restarts still sheds atomic-write leftovers");
});

test("after a live swap the host still never moves under an attached app older than 1.6.2", { timeout: 30000 }, async () => {
  const held = await swapWithAttachedApp("1.6.1");
  assert.equal(held.quietAsked, 0); assert.equal(held.newStarts, 0); assert.equal(held.held, true);
});
